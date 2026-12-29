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
  dedupeEnvironmentIds,
  moveUnifiedPushBindingsToPending,
  type UnifiedPushNativeError,
  type UnifiedPushNativePhase,
  type UnifiedPushNativeRegistrationV2,
  type UnifiedPushNativeStateV2,
} from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedPushStatus } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMemo, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { useEnvironmentServerConfig } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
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
  nextUnifiedPushEnvironmentIds,
  UNIFIED_PUSH_TEST_NOT_SENT_TITLE,
  unifiedPushTestOutcome,
} from "./unifiedPushSettingsLogic";
import { ProviderStatusDot } from "./components/ProviderStatusDot";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const PHASE_STATUS: Record<UnifiedPushNativePhase, string | Msg> = {
  disabled: msg`Off`,
  registering: msg`Waiting for the push app…`,
  ready: msg`Ready`,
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

function timeOf(at: string | number): string {
  return new Date(at).toLocaleString();
}

interface UnifiedPushSnapshot {
  readonly native: UnifiedPushNativeStateV2 | null;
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
  stopNative ??= bridge.subscribe(() => void refreshUnifiedPushSnapshot(bridge));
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

function createDeliveryStore(environmentId: EnvironmentId, deviceId: string) {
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
        { environmentId, input: { deviceId } },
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

function ServerAccordionItem(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selected: boolean;
  readonly masterEnabled: boolean;
  readonly liveUpdatesEnabled: boolean;
  readonly online: boolean;
  readonly registration: UnifiedPushNativeRegistrationV2 | null;
  readonly hasBinding: boolean;
  readonly hasPendingUnregister: boolean;
  readonly syncFailure: unknown | null;
  readonly syncedRevision: number | null;
  readonly syncedDeviceId: string | null;
  readonly expanded: boolean;
  readonly working: boolean;
  readonly testBusy: boolean;
  readonly onToggleExpand: () => void;
  readonly onToggleServer: (value: boolean) => void;
  readonly onSendTest: (deviceId: string) => void;
  readonly onReregister: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useEnvironmentServerConfig(props.environmentId);
  const serverSupportsLiveUpdates =
    config?.environment.capabilities.unifiedPushLiveUpdates === true;
  const permitted = useAtomValue(
    serverEnvironment.unifiedPushRegister.permissionAtom(props.environmentId),
  );
  const reg = props.registration;
  const activeHere = props.masterEnabled && props.selected;
  const syncedHere =
    activeHere &&
    reg !== null &&
    reg.phase === "ready" &&
    props.syncedDeviceId === reg.deviceId &&
    props.syncedRevision === reg.revision;

  const delivery = useMemo(
    () =>
      props.expanded && syncedHere && props.online && permitted && reg !== null
        ? createDeliveryStore(props.environmentId, reg.deviceId)
        : null,
    [props.expanded, syncedHere, props.online, permitted, props.environmentId, reg],
  );
  const subscribeDelivery = delivery?.subscribe ?? (() => () => undefined);
  const readDelivery = delivery?.getSnapshot ?? (() => null);
  const deliveryStatus = useSyncExternalStore(subscribeDelivery, readDelivery, () => null);

  const badge = ((): {
    readonly label: string;
    readonly tone: "success" | "warning" | "danger" | "muted";
  } => {
    if (props.hasPendingUnregister && !activeHere) {
      return { label: gt`Pending removal`, tone: "warning" };
    }
    if (!props.masterEnabled) {
      return props.selected
        ? { label: gt`Saved`, tone: "muted" }
        : { label: gt`Off`, tone: "muted" };
    }
    if (!props.selected) return { label: gt`Off`, tone: "muted" };
    if (
      reg?.error != null ||
      reg?.phase === "error" ||
      reg?.phase === "unregistered" ||
      props.syncFailure !== null
    ) {
      return { label: gt`Needs attention`, tone: "danger" };
    }
    if (!props.online) return { label: gt`Waiting to connect`, tone: "warning" };
    if (!permitted) return { label: gt`Needs attention`, tone: "danger" };
    if (reg === null || reg.phase === "registering" || !syncedHere) {
      return { label: gt`Syncing…`, tone: "warning" };
    }
    if (props.liveUpdatesEnabled && !serverSupportsLiveUpdates) {
      return { label: gt`Alerts only`, tone: "warning" };
    }
    return { label: gt`Registered`, tone: "success" };
  })();

  const subtitle = props.online
    ? serverSupportsLiveUpdates
      ? gt`Online · Live Updates`
      : gt`Online · Alerts only`
    : gt`Offline`;

  const detailLines = [
    reg !== null ? gt`Endpoint status: ${{ status: m(PHASE_STATUS[reg.phase]) }}.` : null,
    reg?.error != null ? m(NATIVE_ERROR[reg.error]) : null,
    props.syncFailure !== null
      ? gt`Could not update the server: ${{ reason: errorDisplayMessage(props.syncFailure, m) ?? String(props.syncFailure) }}`
      : null,
    activeHere && !props.online
      ? gt`The server is offline. The registration is sent once it is back.`
      : null,
    activeHere && props.online && !permitted
      ? gt`This sign-in may not change the server's settings.`
      : null,
    props.hasPendingUnregister && !activeHere
      ? gt`This device is removed from the server as soon as the server is back online.`
      : null,
    activeHere && props.liveUpdatesEnabled && props.online && !serverSupportsLiveUpdates
      ? gt`The ${{ server: "Android" }} app needs a newer ${{ product: "T3 Code" }} server on this environment. Update the server to use it.`
      : null,
    deliveryStatus?.lastError != null
      ? gt`Last delivery: ${{ reason: m(DELIVERY_ERROR[deliveryStatus.lastError]) }}`
      : null,
    deliveryStatus?.lastSuccessAt != null
      ? gt`Last delivery time: ${{ time: timeOf(deliveryStatus.lastSuccessAt) }}.`
      : null,
    reg?.lastReceivedAt != null
      ? gt`Last received: ${{ time: timeOf(reg.lastReceivedAt) }}.`
      : null,
    !activeHere && props.hasBinding && !props.hasPendingUnregister
      ? gt`Waiting to remove this device from the server.`
      : null,
  ].filter((line): line is string => line !== null);

  const badgeClass =
    badge.tone === "success"
      ? "text-foreground-secondary"
      : badge.tone === "warning"
        ? "text-warning-foreground"
        : badge.tone === "danger"
          ? "text-danger-foreground"
          : "text-foreground-muted";

  const canSendTest =
    activeHere &&
    reg !== null &&
    reg.phase === "ready" &&
    syncedHere &&
    props.online &&
    permitted &&
    !props.working &&
    !props.testBusy;

  return (
    <View>
      <View className="flex-row items-center gap-3 px-4 py-3">
        <Pressable
          accessibilityRole="button"
          className="flex-1 flex-row items-center gap-3"
          onPress={props.onToggleExpand}
        >
          <ProviderStatusDot tone={badge.tone} />
          <View className="flex-1 gap-0.5">
            <View className="flex-row items-center gap-2">
              <AppText
                className="shrink text-base font-t3-medium text-foreground"
                numberOfLines={1}
              >
                {props.label}
              </AppText>
              <AppText className={`text-xs font-t3-medium ${badgeClass}`} numberOfLines={1}>
                {badge.label}
              </AppText>
            </View>
            <AppText className="text-sm text-foreground-muted" numberOfLines={1}>
              {subtitle}
            </AppText>
          </View>
          <SymbolView
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={14}
            tintColor="#888888"
          />
        </Pressable>
        <ThemedSwitch
          accessibilityLabel={props.label}
          disabled={props.working}
          value={activeHere}
          onValueChange={props.onToggleServer}
        />
      </View>
      {props.expanded ? (
        <View className="bg-subtle">
          {detailLines.length > 0 ? (
            <View className="gap-1 px-4 pt-3 pb-1">
              {detailLines.map((line) => (
                <AppText key={line} className="text-sm text-foreground-secondary">
                  {line}
                </AppText>
              ))}
            </View>
          ) : null}
          <SettingsRow
            icon="bell.badge"
            label={gt`Send a test notification`}
            disabled={!canSendTest}
            onPress={() => {
              if (reg !== null) props.onSendTest(reg.deviceId);
            }}
          />
          <SettingsRow
            icon="arrow.clockwise"
            label={gt`Register again`}
            disabled={!activeHere || props.working}
            onPress={props.onReregister}
          />
        </View>
      ) : null}
    </View>
  );
}

function AndroidUnifiedPushSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const { savedConnectionsById } = useSavedRemoteConnections();
  const labels = useSavedEnvironmentLabels();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const sendTest = useAtomCommand(serverEnvironment.unifiedPushTest);
  const [pickedDistributor, setPickedDistributor] = useState<string | null>(null);
  const [choosingDistributor, setChoosingDistributor] = useState(false);
  const [expandedEnvId, setExpandedEnvId] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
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
  const environmentOptions = [
    ...new Set<EnvironmentId>([
      ...Object.values(savedConnectionsById).map((connection) => connection.environmentId),
      ...connectedEnvironmentIds,
    ]),
  ];
  const knownSet = new Set(environmentOptions);
  const connectedSet = new Set(connectedEnvironmentIds);
  const storedTargetIds = preferences?.unifiedPushEnvironmentIds ?? [];
  const bindings = preferences?.unifiedPushBindings ?? [];
  const pendingUnregisters = preferences?.unifiedPushPendingUnregisters ?? [];
  const selectedIds = dedupeEnvironmentIds(storedTargetIds.filter((id) => knownSet.has(id)));
  const selectedSet = new Set(selectedIds);
  const orphanPending = pendingUnregisters.filter((item) => !knownSet.has(item.environmentId));

  const masterEnabled = native?.enabled === true;
  const unsupported = native?.error === "unsupported" && !masterEnabled;
  const liveUpdates = native?.liveUpdates === true;
  const distributor = pickedDistributor ?? native?.distributor ?? "";
  const working = busy !== null || syncStatus.pending;
  const offlineSelectedCount = selectedIds.filter((id) => !connectedSet.has(id)).length;
  const liveSupportedSelectedCount = selectedIds.filter(
    (id) => serverConfigs.get(id)?.environment.capabilities.unifiedPushLiveUpdates === true,
  ).length;
  const regByEnv = new Map(
    (native?.registrations ?? []).map((reg) => [reg.environmentId as EnvironmentId, reg]),
  );

  const reportUnsaved = () =>
    Dialog.alert(
      gt`Couldn't change UnifiedPush`,
      gt`It could not be updated on this device. Try again.`,
    );

  const withBusy = async (slot: string, action: () => Promise<void>) => {
    setBusy(slot);
    try {
      await action();
    } catch {
      reportUnsaved();
    } finally {
      setBusy(null);
    }
  };

  const saveTargets = async (ids: ReadonlyArray<EnvironmentId>): Promise<boolean> =>
    AsyncResult.isSuccess(
      await savePreferences({
        transform: () => ({ unifiedPushEnvironmentIds: dedupeEnvironmentIds(ids) }),
      }),
    );

  const configureAndSync = async (
    enabled: boolean,
    distributorPackage: string,
    targetIds: ReadonlyArray<EnvironmentId>,
  ) => {
    const bridge = androidUnifiedPushBridge;
    if (bridge === null) return;
    if (enabled) {
      await settleAsyncResult(() => runtime.runPromiseExit(requestAgentNotificationPermission));
    }
    const raw = await bridge.configure(enabled, distributorPackage, targetIds);
    const state = decodeUnifiedPushNativeState(raw);
    if (state.error === "no_distributor") {
      Dialog.alert(gt`No push app found`, m(NATIVE_ERROR.no_distributor));
    }
    await requestUnifiedPushSync();
  };

  const handleMasterChange = async (value: boolean) => {
    if (androidUnifiedPushBridge === null) return;
    if (!value) {
      await withBusy("master", async () => {
        // Keep unifiedPushEnvironmentIds so turning master back on restores the selection.
        await savePreferences({
          transform: (current) =>
            moveUnifiedPushBindingsToPending(
              current.unifiedPushBindings ?? [],
              current.unifiedPushPendingUnregisters ?? [],
            ),
        });
        await configureAndSync(false, "", []);
      });
      return;
    }
    if (distributors.length === 0) {
      Dialog.alert(gt`No push app found`, m(NATIVE_ERROR.no_distributor));
      return;
    }
    if (environmentOptions.length === 0) {
      Dialog.alert(gt`No server yet`, gt`Add a server before turning on UnifiedPush.`);
      return;
    }
    const targetIds =
      selectedIds.length > 0
        ? selectedIds
        : environmentOptions.length === 1
          ? [environmentOptions[0]!]
          : [];
    if (targetIds.length === 0) {
      Dialog.alert(
        gt`Choose a server`,
        gt`Turn on one or more servers in the Servers section below.`,
      );
      return;
    }
    await withBusy("master", async () => {
      if (selectedIds.length === 0 && !(await saveTargets(targetIds))) {
        reportUnsaved();
        return;
      }
      if (environmentOptions.length === 1 && environmentOptions[0] !== undefined) {
        setExpandedEnvId(environmentOptions[0]);
      }
      await configureAndSync(true, distributor, targetIds);
    });
  };

  const handleServerToggle = (environmentId: EnvironmentId, value: boolean) =>
    void withBusy(`toggle:${environmentId}`, async () => {
      if (value && distributors.length === 0) {
        Dialog.alert(gt`No push app found`, m(NATIVE_ERROR.no_distributor));
        return;
      }
      const nextIds = nextUnifiedPushEnvironmentIds({
        masterEnabled,
        currentIds: selectedIds,
        environmentId,
        enabled: value,
      });
      const saved = await savePreferences({
        transform: (current) => ({
          unifiedPushEnvironmentIds: dedupeEnvironmentIds(nextIds),
          ...(value
            ? {}
            : moveUnifiedPushBindingsToPending(
                current.unifiedPushBindings ?? [],
                current.unifiedPushPendingUnregisters ?? [],
                new Set([environmentId]),
              )),
        }),
      });
      if (!AsyncResult.isSuccess(saved)) {
        reportUnsaved();
        return;
      }
      if (nextIds.length === 0) {
        await configureAndSync(false, "", []);
      } else {
        await configureAndSync(true, distributor, nextIds);
      }
    });

  const applyDistributorChange = async (packageName: string) => {
    setChoosingDistributor(false);
    setPickedDistributor(packageName);
    if (!masterEnabled || selectedIds.length === 0) return;
    await withBusy("distributor", async () => {
      await configureAndSync(true, packageName, selectedIds);
    });
  };

  const handleDistributorChange = (packageName: string) => {
    if (packageName === distributor) {
      setChoosingDistributor(false);
      return;
    }
    if (masterEnabled && selectedIds.length > 0) {
      void Dialog.confirm({
        title: gt`Switch push app?`,
        message: gt`Switching to ${{ app: distributorLabel(packageName) }} will re-register ${{ count: String(selectedIds.length) }} enabled server(s).`,
        confirmText: gt`Switch`,
        onConfirm: () => {
          void applyDistributorChange(packageName);
        },
      });
      return;
    }
    void applyDistributorChange(packageName);
  };

  const handleReregister = (environmentId: EnvironmentId) =>
    void withBusy(`refresh:${environmentId}`, async () => {
      await androidUnifiedPushBridge?.refresh(environmentId);
      await requestUnifiedPushSync({ forceEnvironmentId: environmentId });
    });

  const handleSendTest = async (environmentId: EnvironmentId, deviceId: string) => {
    setBusy(`test:${environmentId}`);
    let result: Awaited<ReturnType<typeof sendTest>> | null = null;
    try {
      result = await sendTest({
        environmentId,
        input: { deviceId },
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

  const masterSubtitle = ((): string => {
    if (native === null) return gt`Checking…`;
    if (environmentOptions.length === 0) return gt`Add a server before turning on UnifiedPush.`;
    if (masterEnabled) {
      const base = gt`Enabled on ${{ enabled: String(selectedIds.length) }} / ${{ total: String(environmentOptions.length) }} servers`;
      return offlineSelectedCount > 0
        ? `${base} · ${gt`${{ count: String(offlineSelectedCount) }} waiting to connect`}`
        : base;
    }
    if (selectedIds.length > 0) {
      const paused = gt`Paused · ${{ count: String(selectedIds.length) }} server(s) restore when turned back on`;
      return pendingUnregisters.length > 0
        ? `${paused} · ${gt`${{ count: String(pendingUnregisters.length) }} pending removal`}`
        : paused;
    }
    return gt`Agent alerts through a push app you choose, without T3 Connect`;
  })();

  const footerHints = [
    native?.error != null ? m(NATIVE_ERROR[native.error]) : null,
    syncStatus.failure !== null
      ? gt`Could not update the server: ${{ reason: errorDisplayMessage(syncStatus.failure, m) ?? String(syncStatus.failure) }}`
      : null,
    gt`Newly paired servers start off until you enable them. Each server registers independently.`,
  ].filter((line): line is string => line !== null);

  const setLiveUpdates = androidUnifiedPushBridge.setLiveUpdates;
  const serversTitle =
    environmentOptions.length > 0
      ? gt`Servers · ${{ enabled: String(masterEnabled ? selectedIds.length : 0) }} / ${{ total: String(environmentOptions.length) }}`
      : gt`Servers`;

  return (
    <>
      <SettingsSection title={gt`UnifiedPush`}>
        <SettingsSwitchRow
          icon="envelope.badge"
          label={gt`Use UnifiedPush notifications`}
          subtitle={masterSubtitle}
          value={masterEnabled}
          disabled={unsupported || native === null || working || environmentOptions.length === 0}
          onValueChange={(value) => void handleMasterChange(value)}
        />
        {masterEnabled && setLiveUpdates !== undefined ? (
          <SettingsSwitchRow
            icon="bolt.circle"
            label={gt`Agent Live Updates`}
            subtitle={
              liveSupportedSelectedCount === 0
                ? gt`None of the enabled servers support Live Updates yet. Update the server to enable merged activity cards.`
                : gt`Merge running agents and pending approvals across all enabled servers`
            }
            value={liveUpdates}
            disabled={working || (!liveUpdates && liveSupportedSelectedCount === 0)}
            onValueChange={(value) =>
              void withBusy("live-updates", async () => {
                await setLiveUpdates(value);
                await requestUnifiedPushSync();
              })
            }
          />
        ) : null}
        {masterEnabled && liveUpdates && supportsAndroidLiveUpdateSettings() ? (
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
        {distributors.length === 0 ? (
          <ListRowLayout
            icon="envelope.badge"
            label={gt`Push app`}
            detail={gt`None installed`}
            description={m(NATIVE_ERROR.no_distributor)}
          />
        ) : distributors.length === 1 ? (
          <ListRowLayout
            icon="envelope.badge"
            label={gt`Push app`}
            detail={distributorLabel(distributors[0] ?? "")}
          />
        ) : (
          <SettingsRow
            icon="envelope.badge"
            label={gt`Push app`}
            value={distributor ? distributorLabel(distributor) : gt`Not chosen yet`}
            disabled={working}
            onPress={() => setChoosingDistributor((current) => !current)}
          />
        )}
        {choosingDistributor && distributors.length > 1
          ? distributors.map((packageName) => (
              <ListChoiceRow
                key={packageName}
                label={distributorLabel(packageName)}
                description={packageName}
                selected={packageName === distributor}
                disabled={working}
                onPress={() => handleDistributorChange(packageName)}
              />
            ))
          : null}
      </SettingsSection>
      <SettingsSection title={serversTitle} footer={footerHints.join("\n")}>
        {environmentOptions.length === 0 ? (
          <ListRowLayout
            icon="server.rack"
            label={gt`No servers yet`}
            description={gt`Pair or connect a server to enable UnifiedPush alerts.`}
          />
        ) : (
          environmentOptions.map((environmentId) => {
            const reg = regByEnv.get(environmentId) ?? null;
            const envSync = syncStatus.byEnvironment[environmentId];
            const isExpanded =
              environmentOptions.length === 1 ? masterEnabled : expandedEnvId === environmentId;
            return (
              <ServerAccordionItem
                key={environmentId}
                environmentId={environmentId}
                label={labels.get(environmentId) ?? environmentId}
                selected={selectedSet.has(environmentId)}
                masterEnabled={masterEnabled}
                liveUpdatesEnabled={liveUpdates}
                online={connectedSet.has(environmentId)}
                registration={reg}
                hasBinding={bindings.some((item) => item.environmentId === environmentId)}
                hasPendingUnregister={pendingUnregisters.some(
                  (item) => item.environmentId === environmentId,
                )}
                syncFailure={envSync?.failure ?? null}
                syncedRevision={envSync?.syncedRevision ?? null}
                syncedDeviceId={envSync?.syncedDeviceId ?? null}
                expanded={isExpanded}
                working={working}
                testBusy={busy === `test:${environmentId}`}
                onToggleExpand={() =>
                  setExpandedEnvId((current) => (current === environmentId ? null : environmentId))
                }
                onToggleServer={(value) => handleServerToggle(environmentId, value)}
                onSendTest={(deviceId) => void handleSendTest(environmentId, deviceId)}
                onReregister={() => handleReregister(environmentId)}
              />
            );
          })
        )}
        {orphanPending.map((pending) => (
          <ListRowLayout
            key={`orphan:${pending.environmentId}:${pending.deviceId}`}
            label={pending.environmentId}
            detail={gt`Pending removal`}
            description={gt`Removed server awaiting remote unregister when reachable.`}
          />
        ))}
      </SettingsSection>
    </>
  );
}
