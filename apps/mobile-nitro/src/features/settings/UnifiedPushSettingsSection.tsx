import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type {
  UnifiedPushNativeError,
  UnifiedPushNativePhase,
  UnifiedPushNativeRegistrationV2,
} from "@t3tools/client-runtime/state/server";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UnifiedPushError,
  type UnifiedPushDeliveryErrorCode,
  type UnifiedPushStatus,
} from "@t3tools/contracts/rpc";
import { msg } from "gt-i18n";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, m as mNow, useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentServerConfigsAtom,
} from "../../state/threadList.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { pushRegistrationAtom } from "../notifications/pushRegistration.ts";
import {
  readUnifiedPushDistributors,
  readUnifiedPushStatus,
  refreshUnifiedPushNativeState,
  reregisterUnifiedPush,
  sendUnifiedPushTest,
  setUnifiedPushDistributor,
  setUnifiedPushEnvironmentEnabled,
  setUnifiedPushLiveUpdates,
  setUnifiedPushMasterEnabled,
  unifiedPushNativeStateAtom,
  unifiedPushSyncStateAtom,
  unifiedPushTestProblem,
} from "../notifications/unifiedPushRegistration.ts";
import { ActionRow, StatusRow, TextBlock, ToggleRow, ValueRow } from "./controls.tsx";

const NTFY = "io.heckel.ntfy";
const isUnifiedPushError = Schema.is(UnifiedPushError);

type BadgeTone = "success" | "warning" | "danger" | "muted";

function isAndroidLiveUpdateSettingsSupported(): boolean {
  if (Platform.OS !== "android") return false;
  try {
    const version = t3Platform().getAppBuild().systemVersion;
    const major = Number.parseInt(version.split(".")[0] ?? "", 10);
    return Number.isFinite(major) && major >= 36;
  } catch {
    return false;
  }
}

function phaseLabel(phase: UnifiedPushNativePhase, m: MessageResolver): string {
  switch (phase) {
    case "disabled":
      return m(msg("Off"));
    case "registering":
      return m(msg("Waiting for an endpoint"));
    case "ready":
      return m(msg("Ready"));
    case "temporarily_unavailable":
      return m(msg("Temporarily unavailable"));
    case "unregistered":
      return m(msg("Unregistered by the push app"));
    case "error":
      return m(msg("Needs attention"));
    case "unsupported":
      return m(msg("Not supported on this device"));
  }
}

function nativeErrorLabel(error: UnifiedPushNativeError, m: MessageResolver): string {
  switch (error) {
    case "no_distributor":
      return m(msg("No UnifiedPush app is installed."));
    case "permission_denied":
      return m(msg("Notifications are off for this app."));
    case "channel_blocked":
      return m(msg("The agent alerts channel is blocked."));
    case "registration_failed":
      return m(
        msg("The push app could not create an endpoint. Open it and check that UnifiedPush is on."),
      );
    case "invalid_endpoint":
      return m(msg("The push app returned an unusable endpoint."));
    case "storage_error":
      return m(msg("The registration could not be saved on this phone."));
    case "unsupported":
      return m(msg("UnifiedPush is not available on this phone."));
  }
}

function deliveryErrorLabel(code: UnifiedPushDeliveryErrorCode, m: MessageResolver): string {
  switch (code) {
    case "invalid_endpoint":
      return m(msg("The push app rejected this phone's endpoint."));
    case "endpoint_not_allowed":
      return m(msg("The server is not allowed to push to this push server."));
    case "not_registered":
      return m(msg("This phone is not registered with the server yet."));
    case "endpoint_expired":
      return m(
        msg("The push server no longer knows this phone. Re-register to get a new endpoint."),
      );
    case "unauthorized":
      return m(msg("The push server rejected the delivery."));
    case "rate_limited":
      return m(msg("The push server is limiting how fast notifications arrive."));
    case "timeout":
      return m(msg("The push server did not answer in time."));
    case "network_error":
      return m(msg("The server could not reach the push server."));
    case "http_error":
      return m(msg("The push server answered with an error."));
    case "storage_error":
      return m(msg("The server could not save this registration."));
    case "registration_limit":
      return m(msg("This account has too many registered phones."));
  }
}

function distributorName(packageName: string): string {
  return packageName === NTFY ? "ntfy" : packageName;
}

function timeOf(at: string | number): string {
  return new Date(at).toLocaleString();
}

function ServerStatusDot(props: { readonly tone: BadgeTone }) {
  const theme = useTheme();
  const color =
    props.tone === "success"
      ? theme.switchActiveTrack
      : props.tone === "warning"
        ? theme.warningForeground
        : props.tone === "danger"
          ? theme.danger
          : theme.tertiary;
  return (
    <View
      layout={{ width: 8, height: 8, flexShrink: 0 }}
      style={{ background: color, cornerRadius: 4 }}
    />
  );
}

function ServerAccordionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly selected: boolean;
  readonly masterEnabled: boolean;
  readonly liveUpdatesEnabled: boolean;
  readonly serverSupportsLiveUpdates: boolean;
  readonly connected: boolean;
  readonly registration: UnifiedPushNativeRegistrationV2 | null;
  readonly hasBinding: boolean;
  readonly hasPendingUnregister: boolean;
  readonly syncFailure: unknown;
  readonly syncedRevision: number | null;
  readonly syncedDeviceId: string | null;
  readonly expanded: boolean;
  readonly working: boolean;
  readonly testBusy: boolean;
  readonly reregisterBusy: boolean;
  readonly testLine: { readonly text: string; readonly problem: boolean } | null;
  readonly statusCache: { readonly key: string; readonly status: UnifiedPushStatus } | null;
  readonly onStatusLoaded: (
    environmentId: EnvironmentId,
    key: string,
    status: UnifiedPushStatus,
  ) => void;
  readonly onToggleExpand: () => void;
  readonly onToggleServer: (value: boolean) => void;
  readonly onSendTest: (deviceId: string) => void;
  readonly onReregister: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const canWrite = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const reg = props.registration;
  const activeHere = props.masterEnabled && props.selected;
  const syncedHere =
    activeHere &&
    reg !== null &&
    reg.phase === "ready" &&
    props.syncedDeviceId === reg.deviceId &&
    props.syncedRevision === reg.revision;
  const statusKey =
    syncedHere && reg !== null && props.connected && canWrite
      ? `${props.environmentId}:${reg.deviceId}`
      : null;
  const serverStatus =
    props.statusCache !== null && props.statusCache.key === statusKey
      ? props.statusCache.status
      : null;

  const { expanded, environmentId, onStatusLoaded } = props;
  useEffect(() => {
    if (!expanded || statusKey === null || reg === null) return;
    let current = true;
    void readUnifiedPushStatus(environmentId, reg.deviceId).then(
      (status) => {
        if (current) onStatusLoaded(environmentId, statusKey, status);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [expanded, statusKey, environmentId, reg, onStatusLoaded]);

  const badge = ((): { readonly label: string; readonly tone: BadgeTone } => {
    if (props.hasPendingUnregister && !activeHere) {
      return { label: m(msg("Pending removal")), tone: "warning" };
    }
    if (!props.masterEnabled) {
      return props.selected
        ? { label: m(msg("Saved")), tone: "muted" }
        : { label: m(msg("Off")), tone: "muted" };
    }
    if (!props.selected) return { label: m(msg("Off")), tone: "muted" };
    if (
      reg?.error != null ||
      reg?.phase === "error" ||
      reg?.phase === "unregistered" ||
      props.syncFailure !== null
    ) {
      return { label: m(msg("Needs attention")), tone: "danger" };
    }
    if (!props.connected) return { label: m(msg("Waiting to connect")), tone: "warning" };
    if (!canWrite) return { label: m(msg("Needs attention")), tone: "danger" };
    if (reg === null || reg.phase === "registering" || !syncedHere) {
      return { label: m(msg("Syncing…")), tone: "warning" };
    }
    if (props.liveUpdatesEnabled && !props.serverSupportsLiveUpdates) {
      return { label: m(msg("Alerts only")), tone: "warning" };
    }
    return { label: m(msg("Registered")), tone: "success" };
  })();

  const subtitleParts = [
    props.connected ? m(msg("Online")) : m(msg("Offline")),
    props.connected
      ? props.serverSupportsLiveUpdates
        ? m(msg("Live Updates"))
        : m(msg("Alerts only"))
      : null,
  ].filter((part): part is string => part !== null);

  const detailLines = [
    reg !== null ? m(msg`Endpoint status: ${{ status: phaseLabel(reg.phase, m) }}.`) : null,
    reg?.error != null ? nativeErrorLabel(reg.error, m) : null,
    props.syncFailure !== null
      ? (errorDisplayMessage(props.syncFailure, m) ?? m(msg("The server could not be reached.")))
      : null,
    activeHere && !props.connected
      ? m(msg`Waiting for ${{ server: props.name }} to come online.`)
      : null,
    activeHere && props.connected && !canWrite
      ? m(msg("This session cannot change settings on that server."))
      : null,
    props.hasPendingUnregister && !activeHere
      ? m(msg("Pending remote removal the next time this server is reachable."))
      : null,
    activeHere && props.liveUpdatesEnabled && props.connected && !props.serverSupportsLiveUpdates
      ? m(
          msg`The ${{ server: "Android" }} app needs a newer ${{ product: "T3 Code" }} server on this environment. Update the server to use it.`,
        )
      : null,
    serverStatus?.lastError != null ? deliveryErrorLabel(serverStatus.lastError, m) : null,
    serverStatus?.lastSuccessAt != null
      ? m(msg`Last delivery: ${{ time: timeOf(serverStatus.lastSuccessAt) }}.`)
      : null,
    reg?.lastReceivedAt != null
      ? m(msg`Last received: ${{ time: timeOf(reg.lastReceivedAt) }}.`)
      : null,
    !activeHere && props.hasBinding && !props.hasPendingUnregister
      ? m(msg("Waiting to remove this device from the server."))
      : null,
  ].filter((line): line is string => line !== null);

  const badgeColor =
    badge.tone === "success"
      ? theme.secondary
      : badge.tone === "warning"
        ? theme.warningForeground
        : badge.tone === "danger"
          ? theme.danger
          : theme.muted;

  const canSendTest =
    activeHere &&
    reg !== null &&
    reg.phase === "ready" &&
    syncedHere &&
    props.connected &&
    canWrite &&
    !props.working;

  return (
    <View layout={{ flexDirection: "column" }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: 56,
          paddingLeft: 18,
          paddingRight: 18,
        }}
      >
        <Pressable
          onPress={props.onToggleExpand}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <ServerStatusDot tone={badge.tone} />
          <View layout={{ flex: 1, gap: 2 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                fontSize={16}
                color={theme.foreground}
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {props.name}
              </Text>
              <Text fontSize={12} color={badgeColor} numberOfLines={1}>
                {badge.label}
              </Text>
            </View>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {subtitleParts.join(" · ")}
            </Text>
          </View>
          <Icon
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={13}
            color={theme.tertiary}
          />
        </Pressable>
        <Switch
          inRow
          value={activeHere}
          disabled={props.working}
          accessibilityTitle={props.name}
          onChange={props.onToggleServer}
        />
      </View>
      {props.expanded ? (
        <View
          layout={{ flexDirection: "column", paddingBottom: 6 }}
          style={{ background: theme.subtle }}
        >
          {detailLines.length > 0 ? <TextBlock lines={detailLines} /> : null}
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Send Test Notification"))}
            busy={props.testBusy}
            disabled={!canSendTest}
            {...(props.testLine === null || props.testLine.problem
              ? {}
              : { line: props.testLine.text })}
            {...(props.testLine === null || !props.testLine.problem
              ? {}
              : { problem: props.testLine.text })}
            onPress={() => {
              if (reg !== null) props.onSendTest(reg.deviceId);
            }}
          />
          <ActionRow
            icon="arrow.clockwise"
            title={m(msg("Re-register"))}
            busy={props.reregisterBusy}
            disabled={!activeHere || props.working}
            onPress={props.onReregister}
          />
        </View>
      ) : null}
    </View>
  );
}

export function UnifiedPushSettingsSection() {
  const m = useMessages();
  const targetIds = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.unifiedPushEnvironmentIds,
  );
  const bindings = useAtomValue(preferencesAtom, (preferences) => preferences.unifiedPushBindings);
  const pendingUnregisters = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.unifiedPushPendingUnregisters,
  );
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const native = useAtomValue(unifiedPushNativeStateAtom);
  const sync = useAtomValue(unifiedPushSyncStateAtom);
  const official = useAtomValue(pushRegistrationAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const connectedIds = useAtomValue(connectedEnvironmentIdsAtom);

  const [distributors, setDistributors] = useState<ReadonlyArray<string> | null>(null);
  const [pickedDistributor, setPickedDistributor] = useState<string | null>(null);
  const [expandedEnvId, setExpandedEnvId] = useState<EnvironmentId | null>(null);
  const [statusCacheByEnv, setStatusCacheByEnv] = useState<
    Readonly<Record<string, { readonly key: string; readonly status: UnifiedPushStatus }>>
  >({});
  const [testLines, setTestLines] = useState<
    Readonly<Record<string, { readonly text: string; readonly problem: boolean }>>
  >({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionProblem, setActionProblem] = useState<string | null>(null);
  const working = busyAction !== null || sync.running;
  const handleStatusLoaded = useCallback(
    (environmentId: EnvironmentId, key: string, status: UnifiedPushStatus) => {
      setStatusCacheByEnv((prev) => ({
        ...prev,
        [environmentId]: { key, status },
      }));
    },
    [],
  );

  useEffect(() => {
    if (Platform.OS !== "android") return;
    let current = true;
    const refresh = () => {
      void readUnifiedPushDistributors()
        .then((next) => {
          if (current) setDistributors(next);
        })
        .catch(() => undefined);
      void refreshUnifiedPushNativeState().catch(() => undefined);
    };
    refresh();
    const stop = onAppStateChange((state) => {
      if (state === "active") refresh();
    });
    return () => {
      current = false;
      stop();
    };
  }, []);

  if (Platform.OS !== "android") return null;

  const known = [...enabledEnvironmentIds(catalog)];
  const knownSet = new Set(known);
  const connectedSet = new Set(connectedIds);
  const nameOf = (environmentId: EnvironmentId): string =>
    catalog.entries.get(environmentId)?.target.label || environmentId;
  const masterEnabled = native !== null && native.enabled;
  const liveUpdates = native?.liveUpdates === true;
  const officialOn = official.status === "registered" && official.withPushToken;
  const selectedIds = targetIds.filter((id) => knownSet.has(id));
  const selectedSet = new Set(selectedIds);
  const offlineSelectedCount = selectedIds.filter((id) => !connectedSet.has(id)).length;
  const liveSupportedSelectedCount = selectedIds.filter(
    (id) => serverConfigs.get(id)?.environment.capabilities.unifiedPushLiveUpdates === true,
  ).length;
  const shownDistributor = pickedDistributor ?? (native === null ? null : native.distributor);
  const severalDistributors = distributors !== null && distributors.length > 1;
  const orphanPending = pendingUnregisters.filter((item) => !knownSet.has(item.environmentId));
  const regByEnv = new Map(
    (native?.registrations ?? []).map((reg) => [reg.environmentId as EnvironmentId, reg]),
  );

  const installedDistributor = (): string => {
    if (pickedDistributor !== null && distributors?.includes(pickedDistributor)) {
      return pickedDistributor;
    }
    const current = native?.distributor ?? null;
    return current !== null && distributors !== null && distributors.includes(current)
      ? current
      : "";
  };

  const run = async (key: string, action: () => Promise<void>): Promise<void> => {
    setActionProblem(null);
    setBusyAction(key);
    try {
      await action();
    } catch {
      setActionProblem(mNow(msg("The registration could not be saved on this phone.")));
    } finally {
      setBusyAction(null);
    }
  };

  const ensurePermission = async (): Promise<boolean> => {
    if ((await t3Platform().requestNotificationPermission()) === "granted") return true;
    const choice = await showAlert(
      mNow(msg("Notifications disabled")),
      mNow(msg("Notifications were not enabled for this app. Open Settings to turn them on.")),
      [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Open Settings")) }],
    ).catch(() => -1);
    if (choice === 1) t3Platform().openAppSettings();
    return false;
  };

  const checkNoDistributor = (nextNativeError: UnifiedPushNativeError | null) => {
    if (nextNativeError !== "no_distributor") return;
    void showAlert(
      mNow(msg("No UnifiedPush app installed")),
      mNow(
        msg("Install ntfy or another UnifiedPush app, turn UnifiedPush on in it, then try again."),
      ),
    ).catch(() => undefined);
  };

  const onMasterToggle = (value: boolean) =>
    void run("master", async () => {
      if (!value) {
        await setUnifiedPushMasterEnabled(false, "");
        await refreshUnifiedPushNativeState();
        return;
      }
      if (known.length === 0) {
        void showAlert(
          mNow(msg("Add a server first")),
          mNow(msg("Add an environment before turning on UnifiedPush.")),
        ).catch(() => undefined);
        return;
      }
      if (selectedIds.length === 0 && known.length > 1) {
        void showAlert(
          mNow(msg("Turn on a server below")),
          mNow(msg("Choose one or more servers in the Servers section to enable UnifiedPush.")),
        ).catch(() => undefined);
        return;
      }
      if (!(await ensurePermission())) return;
      await setUnifiedPushMasterEnabled(true, installedDistributor());
      const state = await refreshUnifiedPushNativeState();
      if (known.length === 1 && known[0] !== undefined) setExpandedEnvId(known[0]);
      checkNoDistributor(state.error);
    });

  const onServerToggle = (environmentId: EnvironmentId, value: boolean) =>
    void run(`toggle:${environmentId}`, async () => {
      if (value && !masterEnabled && !(await ensurePermission())) return;
      await setUnifiedPushEnvironmentEnabled(environmentId, value, installedDistributor());
      const state = await refreshUnifiedPushNativeState();
      checkNoDistributor(state.error);
    });

  const pickDistributor = () => {
    if (working || distributors === null || distributors.length < 2) return;
    void run("distributor", async () => {
      const index = await chooseOption(
        mNow(msg("Push app")),
        distributors.map((id) => ({
          title: distributorName(id),
          selected: id === shownDistributor,
        })),
      );
      const packageName = distributors[index];
      if (packageName === undefined || packageName === shownDistributor) return;
      if (masterEnabled && selectedIds.length > 0) {
        const choice = await showAlert(
          mNow(msg("Switch push app?")),
          mNow(
            msg`Switching to ${{ app: distributorName(packageName) }} will re-register ${{ count: String(selectedIds.length) }} enabled server(s).`,
          ),
          [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Switch")) }],
        ).catch(() => -1);
        if (choice !== 1) return;
      }
      setPickedDistributor(packageName);
      if (!masterEnabled) return;
      await setUnifiedPushDistributor(packageName);
      await refreshUnifiedPushNativeState();
    });
  };

  const onSendTest = (environmentId: EnvironmentId, deviceId: string) =>
    void run(`test:${environmentId}`, async () => {
      setTestLines((prev) => {
        const next = { ...prev };
        delete next[environmentId];
        return next;
      });
      try {
        const status = await sendUnifiedPushTest(environmentId, deviceId);
        const key = `${environmentId}:${deviceId}`;
        setStatusCacheByEnv((prev) => ({ ...prev, [environmentId]: { key, status } }));
        const problem = unifiedPushTestProblem(status);
        setTestLines((prev) => ({
          ...prev,
          [environmentId]:
            problem === null
              ? {
                  text: mNow(msg("Sent. Check this phone for a test notification.")),
                  problem: false,
                }
              : { text: deliveryErrorLabel(problem, mNow), problem: true },
        }));
      } catch (error) {
        setTestLines((prev) => ({
          ...prev,
          [environmentId]: {
            text: isUnifiedPushError(error)
              ? deliveryErrorLabel(error.code, mNow)
              : (errorDisplayMessage(error, mNow) ??
                mNow(msg("The test notification could not be sent."))),
            problem: true,
          },
        }));
      }
    });

  const onReregister = (environmentId: EnvironmentId) =>
    void run(`refresh:${environmentId}`, async () => {
      await reregisterUnifiedPush(environmentId);
      await refreshUnifiedPushNativeState();
    });

  const masterDescription = ((): string => {
    if (known.length === 0) return m(msg("Add a server before turning on UnifiedPush."));
    if (masterEnabled) {
      const base = m(
        msg`Enabled on ${{ enabled: String(selectedIds.length) }} / ${{ total: String(known.length) }} servers`,
      );
      return offlineSelectedCount > 0
        ? `${base} · ${m(msg`${{ count: String(offlineSelectedCount) }} waiting to connect`)}`
        : base;
    }
    if (selectedIds.length > 0) {
      const paused = m(
        msg`Paused · ${{ count: String(selectedIds.length) }} server(s) restore when turned back on`,
      );
      return pendingUnregisters.length > 0
        ? `${paused} · ${m(msg`${{ count: String(pendingUnregisters.length) }} pending removal`)}`
        : paused;
    }
    return m(msg("Agent alerts through a push app you choose, without T3 Connect"));
  })();

  const pushAppRow =
    distributors !== null && distributors.length === 0 ? (
      <StatusRow
        key="push-app"
        title={m(msg("Push app"))}
        value={m(msg("None installed"))}
        line={m(msg("Install ntfy from F-Droid or Google Play and turn on UnifiedPush in it."))}
      />
    ) : (
      <ValueRow
        key="push-app"
        label={m(msg("Push app"))}
        value={
          shownDistributor === null ? m(msg("Not chosen yet")) : distributorName(shownDistributor)
        }
        chevron={severalDistributors ? "down" : "right"}
        disabled={working || !severalDistributors}
        onPress={pickDistributor}
      />
    );

  const footerParts = [
    actionProblem,
    native?.error != null ? nativeErrorLabel(native.error, m) : null,
    sync.failure !== null
      ? (errorDisplayMessage(sync.failure, m) ?? m(msg("The server could not be reached.")))
      : null,
    m(
      msg(
        "Newly paired servers start off until you enable them. Each server registers independently.",
      ),
    ),
    officialOn && masterEnabled
      ? m(
          msg(
            "Device Notifications and UnifiedPush are both on, so one event can alert twice. Turn off Device Notifications above to hear from UnifiedPush alone.",
          ),
        )
      : null,
  ].filter((line): line is string => line !== null);

  const serversTitle =
    known.length > 0
      ? m(
          msg`Servers · ${{ enabled: String(masterEnabled ? selectedIds.length : 0) }} / ${{ total: String(known.length) }}`,
        )
      : m(msg("Servers"));

  return (
    <>
      <GroupedSection title={m(msg("UnifiedPush"))}>
        <ToggleRow
          title={m(msg("Use UnifiedPush notifications"))}
          description={masterDescription}
          value={native === null ? null : masterEnabled}
          disabled={working || known.length === 0}
          onChange={onMasterToggle}
        />
        {masterEnabled && typeof t3Platform().setUnifiedPushLiveUpdates === "function" ? (
          <ToggleRow
            title={m(msg("Agent Live Updates"))}
            description={
              liveSupportedSelectedCount === 0
                ? m(
                    msg(
                      "None of the enabled servers support Live Updates yet. Update the server to enable merged activity cards.",
                    ),
                  )
                : m(msg("Merge running agents and pending approvals across all enabled servers"))
            }
            value={liveUpdates}
            disabled={working || (!liveUpdates && liveSupportedSelectedCount === 0)}
            onChange={(value) =>
              void run("live-updates", async () => {
                await setUnifiedPushLiveUpdates(value);
                await refreshUnifiedPushNativeState();
              })
            }
          />
        ) : null}
        {masterEnabled && liveUpdates && isAndroidLiveUpdateSettingsSupported() ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Live Update Settings"))}
            onPress={() => {
              if (!t3Platform().openAndroidLiveUpdateSettings()) {
                void showAlert(
                  mNow(msg("Couldn't open Settings")),
                  mNow(
                    msg`Open Android Settings, select ${{ product: "T3 Code" }}, then enable Live Updates in Notifications.`,
                  ),
                );
              }
            }}
          />
        ) : null}
        {pushAppRow}
      </GroupedSection>
      <GroupedSection title={serversTitle} footer={footerParts.join("\n")}>
        {known.length === 0 ? (
          <StatusRow
            title={m(msg("No servers yet"))}
            line={m(msg("Pair or connect a server to enable UnifiedPush alerts."))}
          />
        ) : (
          known.map((environmentId) => {
            const reg = regByEnv.get(environmentId) ?? null;
            const envSync = sync.byEnvironment[environmentId];
            const isExpanded = known.length === 1 ? masterEnabled : expandedEnvId === environmentId;
            return (
              <ServerAccordionRow
                key={environmentId}
                environmentId={environmentId}
                name={nameOf(environmentId)}
                selected={selectedSet.has(environmentId)}
                masterEnabled={masterEnabled}
                liveUpdatesEnabled={liveUpdates}
                serverSupportsLiveUpdates={
                  serverConfigs.get(environmentId)?.environment.capabilities
                    .unifiedPushLiveUpdates === true
                }
                connected={connectedSet.has(environmentId)}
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
                testBusy={busyAction === `test:${environmentId}`}
                reregisterBusy={busyAction === `refresh:${environmentId}`}
                testLine={testLines[environmentId] ?? null}
                statusCache={statusCacheByEnv[environmentId] ?? null}
                onStatusLoaded={handleStatusLoaded}
                onToggleExpand={() =>
                  setExpandedEnvId((current) => (current === environmentId ? null : environmentId))
                }
                onToggleServer={(value) => onServerToggle(environmentId, value)}
                onSendTest={(deviceId) => onSendTest(environmentId, deviceId)}
                onReregister={() => onReregister(environmentId)}
              />
            );
          })
        )}
        {orphanPending.map((pending) => (
          <StatusRow
            key={`orphan:${pending.environmentId}:${pending.deviceId}`}
            mark={<ServerStatusDot tone="warning" />}
            title={pending.environmentId}
            value={m(msg("Pending removal"))}
            line={m(msg("Removed server awaiting remote unregister when reachable."))}
          />
        ))}
      </GroupedSection>
    </>
  );
}
