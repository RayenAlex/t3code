import { useGT, useMessages, msg, type Msg } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  decodeUnifiedPushNativeState,
  type UnifiedPushBinding,
  type UnifiedPushNativeError,
  type UnifiedPushNativePhase,
  type UnifiedPushNativeState,
} from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedPushStatus } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMemo, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform } from "react-native";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { useEnvironmentServerConfig } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useSavedEnvironmentLabels,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import {
  androidUnifiedPushBridge,
  openAndroidLiveUpdateSettings,
  supportsAndroidLiveUpdateSettings,
} from "../agent-awareness/androidNotifications";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  getUnifiedPushSyncStatus,
  IDLE_UNIFIED_PUSH_SYNC_STATUS,
  requestUnifiedPushSync,
  subscribeUnifiedPushSyncStatus,
} from "../agent-awareness/unifiedPushRegistration";
import {
  DELIVERY_ERROR,
  selectUnifiedPushServer,
  UNIFIED_PUSH_TEST_NOT_SENT_TITLE,
  unifiedPushTestOutcome,
} from "./unifiedPushSettingsLogic";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const PHASE_STATUS: Record<UnifiedPushNativePhase, string | Msg> = {
  disabled: msg`Off`,
  registering: msg`Waiting for the push app…`,
  ready: msg`On`,
  temporarily_unavailable: msg`The push server is temporarily unavailable`,
  unregistered: msg`Unregistered by the push app`,
  error: msg`Needs attention`,
  unsupported: msg`Not available in this build`,
};

const NATIVE_ERROR: Record<UnifiedPushNativeError, string | Msg> = {
  no_distributor: msg`No push app found. Install ntfy and turn on UnifiedPush in it.`,
  permission_denied: msg`Notification permission is turned off for this app.`,
  channel_blocked: msg`The agent alerts channel is muted in the system notification settings.`,
  registration_failed: msg`The push app could not register this device.`,
  invalid_endpoint: msg`The push app returned an endpoint the server cannot use.`,
  storage_error: msg`The registration could not be saved on this device.`,
  unsupported: msg`UnifiedPush is not available in this build.`,
};

const NTFY_PACKAGE = "io.heckel.ntfy";

const distributorLabel = (packageName: string) =>
  packageName === NTFY_PACKAGE ? "ntfy" : packageName;

interface UnifiedPushSnapshot {
  readonly native: UnifiedPushNativeState | null;
  readonly distributors: ReadonlyArray<string>;
}

const UNKNOWN_SNAPSHOT: UnifiedPushSnapshot = { native: null, distributors: [] };
let unifiedPushSnapshot = UNKNOWN_SNAPSHOT;
let latestRefresh = 0;
const unifiedPushListeners = new Set<() => void>();
let stopNative: (() => void) | null = null;
let stopForeground: (() => void) | null = null;

async function refreshUnifiedPushSnapshot(bridge: NonNullable<typeof androidUnifiedPushBridge>) {
  const refresh = ++latestRefresh;
  // Settled, not thrown: a failed read keeps the last snapshot for the next change to replace.
  const [state, installed] = await Promise.allSettled([bridge.getState(), bridge.distributors()]);
  if (
    refresh !== latestRefresh ||
    state.status !== "fulfilled" ||
    installed.status !== "fulfilled"
  ) {
    return;
  }
  unifiedPushSnapshot = {
    native: decodeUnifiedPushNativeState(state.value),
    distributors: installed.value,
  };
  for (const listener of unifiedPushListeners) listener();
}

function stopReadingUnifiedPush() {
  stopNative?.();
  stopNative = null;
  stopForeground?.();
  stopForeground = null;
  unifiedPushSnapshot = UNKNOWN_SNAPSHOT;
}

function subscribeUnifiedPush(listener: () => void): () => void {
  const bridge = androidUnifiedPushBridge;
  if (bridge === null) return () => undefined;
  unifiedPushListeners.add(listener);
  // One native subscription serves every mounted section; it ends with the last one.
  stopNative ??= bridge.subscribe(() => void refreshUnifiedPushSnapshot(bridge));
  // A channel mute is only visible by reading, as after a visit to the system notification settings.
  stopForeground ??= (() => {
    let backgrounded = false;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") backgrounded = true;
      if (state !== "active" || !backgrounded) return;
      backgrounded = false;
      void refreshUnifiedPushSnapshot(bridge);
    });
    return () => subscription.remove();
  })();
  void refreshUnifiedPushSnapshot(bridge);
  return () => {
    unifiedPushListeners.delete(listener);
    if (unifiedPushListeners.size > 0) return;
    stopReadingUnifiedPush();
  };
}

const getUnifiedPushSnapshot = () => unifiedPushSnapshot;

/** The server's delivery record for one registered device, read once per subscriber. */
function createDeliveryStore(binding: UnifiedPushBinding) {
  let status: UnifiedPushStatus | null = null;
  let pending = false;
  const listeners = new Set<() => void>();
  const reload = async () => {
    if (pending) return;
    pending = true;
    try {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.unifiedPushStatus,
        { environmentId: binding.environmentId, input: { deviceId: binding.deviceId } },
        { reportFailure: false },
      );
      status = AsyncResult.isSuccess(result) ? result.value : null;
    } catch {
      status = null;
    } finally {
      pending = false;
    }
    for (const listener of listeners) listener();
  };
  return {
    reload,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      void reload();
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => status,
  };
}

/** Self-hosted push for builds without T3 Connect; Android only, and never through a Clerk hook. */
export function UnifiedPushSettingsSection() {
  if (Platform.OS !== "android") return null;
  return <AndroidUnifiedPushSettingsSection />;
}

function AndroidUnifiedPushSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  const { savedConnectionsById } = useSavedRemoteConnections();
  const labels = useSavedEnvironmentLabels();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const sendTest = useAtomCommand(serverEnvironment.unifiedPushTest);
  const [pickedDistributor, setPickedDistributor] = useState<string | null>(null);
  const [choosingServer, setChoosingServer] = useState(false);
  const [enableAfterChoice, setEnableAfterChoice] = useState(false);
  const [busy, setBusy] = useState<"toggle" | "test" | null>(null);
  const { native, distributors } = useSyncExternalStore(
    subscribeUnifiedPush,
    getUnifiedPushSnapshot,
    () => UNKNOWN_SNAPSHOT,
  );
  const syncStatus = useSyncExternalStore(
    subscribeUnifiedPushSyncStatus,
    getUnifiedPushSyncStatus,
    () => IDLE_UNIFIED_PUSH_SYNC_STATUS,
  );

  const preferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : undefined;
  const targetEnvironmentId = preferences?.unifiedPushEnvironmentId ?? null;
  const targetConfig = useEnvironmentServerConfig(targetEnvironmentId);
  const serverSupportsLiveUpdates =
    targetConfig?.environment.capabilities.unifiedPushLiveUpdates === true;
  const binding = preferences?.unifiedPushBinding ?? null;
  const targetOnline =
    targetEnvironmentId !== null && connectedEnvironmentIds.includes(targetEnvironmentId);
  const bindingOnline = binding !== null && connectedEnvironmentIds.includes(binding.environmentId);
  const targetPermitted = useAtomValue(
    serverEnvironment.unifiedPushRegister.permissionAtom(targetEnvironmentId),
  );
  const bindingPermitted = useAtomValue(
    serverEnvironment.unifiedPushRegister.permissionAtom(binding?.environmentId ?? null),
  );
  const delivery = useMemo(
    () => (bindingOnline && binding !== null ? createDeliveryStore(binding) : null),
    [binding, bindingOnline],
  );
  const subscribeDelivery = delivery?.subscribe ?? (() => () => undefined);
  const readDelivery = delivery?.getSnapshot ?? (() => null);
  const deliveryStatus = useSyncExternalStore(subscribeDelivery, readDelivery, () => null);
  const lastDeliveryError =
    binding !== null && bindingOnline && deliveryStatus !== null ? deliveryStatus.lastError : null;

  const environmentOptions = [
    ...new Set<EnvironmentId>([
      ...Object.values(savedConnectionsById).map((connection) => connection.environmentId),
      ...connectedEnvironmentIds,
    ]),
  ];
  const enabled = native?.enabled === true;
  const unsupported = native?.phase === "unsupported";
  const liveUpdates = native?.liveUpdates === true;
  const distributor = pickedDistributor ?? native?.distributor ?? "";
  // A registration still on the server for another environment, or for one switched off.
  const removalPending =
    binding !== null &&
    ((native !== null && !enabled) || binding.environmentId !== targetEnvironmentId);
  // The server confirmed this very native registration, so a test cannot ride an older one.
  const registrationConfirmed =
    binding !== null &&
    binding.environmentId === targetEnvironmentId &&
    syncStatus.syncedRevision === native?.revision;
  // Nothing may start a second registration or removal while one is on its way.
  const working = busy !== null || syncStatus.pending;
  const statusLine =
    native === null
      ? gt`Checking…`
      : native.error !== null
        ? m(NATIVE_ERROR[native.error])
        : m(PHASE_STATUS[native.phase]);
  const hints = [
    removalPending && !bindingOnline
      ? gt`This device is removed from the server as soon as the server is back online.`
      : null,
    removalPending && bindingOnline && !bindingPermitted
      ? gt`This sign-in may not change the server's settings.`
      : null,
    enabled && targetEnvironmentId !== null && !targetOnline
      ? gt`The server is offline. The registration is sent once it is back.`
      : null,
    enabled && targetOnline && !targetPermitted
      ? gt`This sign-in may not change the server's settings.`
      : null,
    syncStatus.failure === null
      ? null
      : gt`Could not update the server: ${{ reason: errorDisplayMessage(syncStatus.failure, m) ?? String(syncStatus.failure) }}`,
    lastDeliveryError == null
      ? null
      : gt`Last delivery: ${{ reason: m(DELIVERY_ERROR[lastDeliveryError]) }}`,
  ].filter((line): line is string => line !== null);

  const reportUnsaved = () =>
    Dialog.alert(
      gt`Couldn't change UnifiedPush`,
      gt`It could not be updated on this device. Try again.`,
    );

  const withBusy = async (slot: "toggle" | "test", action: () => Promise<void>) => {
    setBusy(slot);
    try {
      await action();
    } catch {
      // The registration is whatever native last reported; only the user needs telling.
      reportUnsaved();
    } finally {
      setBusy(null);
    }
  };

  const enable = (environmentId: EnvironmentId, distributorPackage: string) =>
    withBusy("toggle", async () => {
      // A refusal is not a reason to stop: the registration then reports the missing permission.
      await settleAsyncResult(() => runtime.runPromiseExit(requestAgentNotificationPermission));
      await androidUnifiedPushBridge?.enable(environmentId, distributorPackage);
      await requestUnifiedPushSync();
    });

  // The choice must be on disk before anything follows it; a failed save leaves everything as it was.
  const saveTarget = async (environmentId: EnvironmentId) =>
    AsyncResult.isSuccess(await savePreferences({ unifiedPushEnvironmentId: environmentId }));

  const handleEnabledChange = async (value: boolean) => {
    if (androidUnifiedPushBridge === null) return;
    if (!value) {
      await withBusy("toggle", async () => {
        await androidUnifiedPushBridge?.disable();
        await requestUnifiedPushSync();
      });
      return;
    }
    if (distributors.length === 0) {
      Dialog.alert(gt`No push app found`, m(NATIVE_ERROR.no_distributor));
      return;
    }
    if (targetEnvironmentId !== null) {
      await enable(targetEnvironmentId, distributor);
      return;
    }
    if (environmentOptions.length === 0) {
      Dialog.alert(gt`No server yet`, gt`Add a server before turning on UnifiedPush.`);
      return;
    }
    const [onlyServer, ...otherServers] = environmentOptions;
    if (onlyServer === undefined || otherServers.length > 0) {
      setEnableAfterChoice(true);
      setChoosingServer(true);
      return;
    }
    if (!(await selectUnifiedPushServer(onlyServer, { saveTarget }))) {
      reportUnsaved();
      return;
    }
    await enable(onlyServer, distributor);
  };

  const handleServerChange = async (environmentId: EnvironmentId) => {
    // Turning on with no server chosen yet: native is off, so the sync alone would not start it.
    const turningOn = enableAfterChoice;
    const chosenDistributor = distributor;
    setChoosingServer(false);
    setEnableAfterChoice(false);
    // While already on, the sync moves the registration to this server once it reads the choice.
    if (!(await selectUnifiedPushServer(environmentId, { saveTarget }))) {
      reportUnsaved();
      return;
    }
    if (turningOn) await enable(environmentId, chosenDistributor);
  };

  const handleDistributorChange = async (packageName: string) => {
    setPickedDistributor(packageName);
    if (androidUnifiedPushBridge !== null && enabled && targetEnvironmentId !== null) {
      await enable(targetEnvironmentId, packageName);
    }
  };

  const handleRegisterAgain = () =>
    withBusy("toggle", async () => {
      await androidUnifiedPushBridge?.refresh();
      await requestUnifiedPushSync({ force: true });
      void delivery?.reload();
    });

  const handleSendTest = async () => {
    if (binding === null || !registrationConfirmed) return;
    setBusy("test");
    let result: Awaited<ReturnType<typeof sendTest>> | null = null;
    try {
      result = await sendTest({
        environmentId: binding.environmentId,
        input: { deviceId: binding.deviceId },
      });
    } finally {
      setBusy(null);
    }
    if (AsyncResult.isFailure(result)) {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          m(UNIFIED_PUSH_TEST_NOT_SENT_TITLE),
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`The server could not be reached.`,
        );
      }
      return;
    }
    void delivery?.reload();
    const outcome = unifiedPushTestOutcome(result.value);
    Dialog.alert(m(outcome.title), m(outcome.body));
  };

  if (androidUnifiedPushBridge === null) {
    return (
      <SettingsSection title={gt`UnifiedPush`}>
        <ListRowLayout
          icon="envelope.badge"
          label={gt`UnifiedPush notifications`}
          description={gt`Install a newer app build to use UnifiedPush.`}
        />
      </SettingsSection>
    );
  }

  const setLiveUpdates = androidUnifiedPushBridge.setLiveUpdates;
  return (
    <SettingsSection
      title={gt`UnifiedPush`}
      footer={hints.length > 0 ? [...new Set(hints)].join("\n") : undefined}
    >
      <SettingsSwitchRow
        icon="envelope.badge"
        label={gt`UnifiedPush notifications`}
        subtitle={statusLine}
        value={enabled}
        disabled={unsupported || native === null || working}
        onValueChange={(value) => void handleEnabledChange(value)}
      />
      {enabled && setLiveUpdates !== undefined ? (
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Agent Live Updates`}
          subtitle={
            targetOnline && targetConfig !== null && !serverSupportsLiveUpdates
              ? gt`The ${{ server: "Android" }} app needs a newer ${{ product: "T3 Code" }} server on this environment. Update the server to use it.`
              : gt`Show running agents and pending approvals in an ongoing notification`
          }
          value={liveUpdates}
          disabled={working || (!liveUpdates && !serverSupportsLiveUpdates)}
          onValueChange={(value) =>
            void withBusy("toggle", async () => {
              await setLiveUpdates(value);
              await requestUnifiedPushSync();
            })
          }
        />
      ) : null}
      {enabled && liveUpdates && supportsAndroidLiveUpdateSettings() ? (
        <SettingsRow
          icon="bolt.circle"
          label={gt`Live Update Settings`}
          onPress={() => void openAndroidLiveUpdateSettings()}
        />
      ) : null}
      {native?.error === "permission_denied" ? (
        <SettingsRow
          icon="bell.badge"
          label={gt`Open notification settings`}
          onPress={() => void Linking.openSettings()}
        />
      ) : null}
      {environmentOptions.length > 0 ? (
        <SettingsRow
          icon="server.rack"
          label={gt`Server`}
          value={
            targetEnvironmentId === null
              ? gt`Choose a server`
              : (labels.get(targetEnvironmentId) ?? targetEnvironmentId)
          }
          disabled={busy !== null || syncStatus.pending}
          onPress={() => setChoosingServer((current) => !current)}
        />
      ) : null}
      {choosingServer
        ? environmentOptions.map((environmentId) => (
            <ListChoiceRow
              key={environmentId}
              label={labels.get(environmentId) ?? environmentId}
              description={
                connectedEnvironmentIds.includes(environmentId) ? gt`Connected` : gt`Offline`
              }
              selected={environmentId === targetEnvironmentId}
              disabled={working}
              onPress={() => void handleServerChange(environmentId)}
            />
          ))
        : null}
      {distributors.length === 1 ? (
        <ListRowLayout
          icon="envelope.badge"
          label={gt`Push app`}
          detail={distributorLabel(distributors[0] ?? "")}
        />
      ) : distributors.length > 1 ? (
        distributors.map((packageName) => (
          <ListChoiceRow
            key={packageName}
            label={distributorLabel(packageName)}
            description={packageName}
            selected={packageName === distributor}
            disabled={working}
            onPress={() => void handleDistributorChange(packageName)}
          />
        ))
      ) : null}
      <SettingsRow
        icon="bell.badge"
        label={gt`Send a test notification`}
        disabled={
          native?.phase !== "ready" ||
          !registrationConfirmed ||
          !bindingOnline ||
          !targetPermitted ||
          busy !== null
        }
        onPress={() => void handleSendTest()}
      />
      <SettingsRow
        icon="arrow.clockwise"
        label={gt`Register again`}
        disabled={!enabled || working}
        onPress={() => void handleRegisterAgain()}
      />
    </SettingsSection>
  );
}
