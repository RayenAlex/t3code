import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type {
  UnifiedPushNativeError,
  UnifiedPushNativePhase,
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
import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";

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
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { pushRegistrationAtom } from "../notifications/pushRegistration.ts";
import {
  disableUnifiedPush,
  enableUnifiedPush,
  readUnifiedPushDistributors,
  readUnifiedPushStatus,
  refreshUnifiedPushNativeState,
  reregisterUnifiedPush,
  sendUnifiedPushTest,
  setUnifiedPushDistributor,
  setUnifiedPushLiveUpdates,
  setUnifiedPushTarget,
  unifiedPushNativeStateAtom,
  unifiedPushSyncStateAtom,
  unifiedPushTestProblem,
} from "../notifications/unifiedPushRegistration.ts";
import { ActionRow, StatusRow, TextBlock, ToggleRow, ValueRow } from "./controls.tsx";

const NTFY = "io.heckel.ntfy";
const isUnifiedPushError = Schema.is(UnifiedPushError);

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

export function UnifiedPushSettingsSection() {
  const m = useMessages();
  const target = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.unifiedPushEnvironmentId,
  );
  const binding = useAtomValue(preferencesAtom, (preferences) => preferences.unifiedPushBinding);
  const targetConfig = useAtomValue(environmentServerConfigsAtom, (configs) =>
    target === null ? null : (configs.get(target) ?? null),
  );
  const serverSupportsLiveUpdates =
    targetConfig?.environment.capabilities.unifiedPushLiveUpdates === true;
  const native = useAtomValue(unifiedPushNativeStateAtom);
  const sync = useAtomValue(unifiedPushSyncStateAtom);
  const official = useAtomValue(pushRegistrationAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const targetConnected = useAtomValue(connectedEnvironmentIdsAtom, (ids) =>
    target !== null ? ids.includes(target) : false,
  );
  const bindingConnected = useAtomValue(connectedEnvironmentIdsAtom, (ids) =>
    binding !== null ? ids.includes(binding.environmentId) : false,
  );
  const canWrite = useEnvironmentScope(target, AuthSettingsWriteScope);
  const bindingWritable = useEnvironmentScope(
    binding === null ? null : binding.environmentId,
    AuthSettingsWriteScope,
  );
  const [distributors, setDistributors] = useState<ReadonlyArray<string> | null>(null);
  const [pickedDistributor, setPickedDistributor] = useState<string | null>(null);
  const [fetchedStatus, setFetchedStatus] = useState<{
    readonly key: string;
    readonly status: UnifiedPushStatus;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionProblem, setActionProblem] = useState<string | null>(null);
  const working = busy || sync.running;
  const [testLine, setTestLine] = useState<{
    readonly text: string;
    readonly problem: boolean;
  } | null>(null);

  const boundHere = binding !== null && binding.environmentId === target;
  const registeredHere = boundHere && native !== null && sync.syncedRevision === native.revision;
  const statusKey =
    boundHere && binding !== null && target !== null && targetConnected && canWrite
      ? `${target}:${binding.deviceId}`
      : null;
  const serverStatus =
    fetchedStatus !== null && fetchedStatus.key === statusKey ? fetchedStatus.status : null;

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

  useEffect(() => {
    if (statusKey === null || target === null || !boundHere || binding === null) return;
    let current = true;
    void readUnifiedPushStatus(target, binding.deviceId).then(
      (status) => {
        if (current) setFetchedStatus({ key: statusKey, status });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [statusKey, target, boundHere, binding]);

  const known = [...enabledEnvironmentIds(catalog)];
  const onlyEnvironment = known.length === 1 ? (known[0] ?? null) : null;
  const nameOf = (environmentId: EnvironmentId): string =>
    catalog.entries.get(environmentId)?.target.label || environmentId;
  const resolveTarget = (): EnvironmentId | null =>
    target !== null && known.includes(target) ? target : onlyEnvironment;
  const installedDistributor = (): string => {
    const current = native === null ? null : native.distributor;
    return current !== null && distributors !== null && distributors.includes(current)
      ? current
      : "";
  };

  /** Runs one change, and names it in the status row when this phone could not save it. */
  const run = async (action: () => Promise<void>): Promise<void> => {
    setActionProblem(null);
    setBusy(true);
    try {
      await action();
    } catch {
      setActionProblem(mNow(msg("The registration could not be saved on this phone.")));
    } finally {
      setBusy(false);
    }
  };
  const inform = (title: string, message: string): void => {
    void showAlert(title, message).catch(() => undefined);
  };
  const onToggle = (value: boolean) =>
    void run(async () => {
      if (!value) {
        const waitsForServer = binding !== null && (!bindingConnected || !bindingWritable);
        await disableUnifiedPush();
        await refreshUnifiedPushNativeState();
        if (waitsForServer) {
          inform(
            mNow(msg("Stopped on this phone")),
            mNow(
              msg(
                "This phone stopped receiving right away. The server removes this device the next time it is reachable.",
              ),
            ),
          );
        }
        return;
      }
      const environmentId = resolveTarget();
      if (environmentId === null) {
        inform(
          mNow(msg("Choose a server first")),
          known.length === 0
            ? mNow(msg("Add an environment before turning on UnifiedPush."))
            : mNow(msg("Pick the server whose agents should alert this phone, then try again.")),
        );
        return;
      }
      if ((await t3Platform().requestNotificationPermission()) !== "granted") {
        const choice = await showAlert(
          mNow(msg("Notifications disabled")),
          mNow(msg("Notifications were not enabled for this app. Open Settings to turn them on.")),
          [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Open Settings")) }],
        ).catch(() => -1);
        if (choice === 1) t3Platform().openAppSettings();
        return;
      }
      await enableUnifiedPush(environmentId, pickedDistributor ?? installedDistributor());
      const state = await refreshUnifiedPushNativeState();
      if (state.error === "no_distributor") {
        inform(
          mNow(msg("No UnifiedPush app installed")),
          mNow(
            msg(
              "Install ntfy or another UnifiedPush app, turn UnifiedPush on in it, then try again.",
            ),
          ),
        );
      }
    });

  const pickTarget = () => {
    if (working || known.length < 2) return;
    void run(async () => {
      const index = await chooseOption(
        mNow(msg("Server")),
        known.map((id) => ({ title: nameOf(id), selected: id === target })),
      );
      const environmentId = known[index];
      if (environmentId === undefined) return;
      await setUnifiedPushTarget(environmentId);
      await refreshUnifiedPushNativeState();
    });
  };

  const pickDistributor = () => {
    if (working || distributors === null || distributors.length < 2) return;
    void run(async () => {
      const index = await chooseOption(
        mNow(msg("Push app")),
        distributors.map((id) => ({
          title: distributorName(id),
          selected: id === shownDistributor,
        })),
      );
      const packageName = distributors[index];
      if (packageName === undefined) return;
      setPickedDistributor(packageName);
      if (native === null || !native.enabled) return;
      await setUnifiedPushDistributor(packageName);
      await refreshUnifiedPushNativeState();
    });
  };

  const onTest = () => {
    if (target === null || !boundHere || binding === null || working) return;
    void run(async () => {
      setTestLine(null);
      try {
        const status = await sendUnifiedPushTest(target, binding.deviceId);
        setFetchedStatus({ key: `${target}:${binding.deviceId}`, status });
        const problem = unifiedPushTestProblem(status);
        setTestLine(
          problem === null
            ? { text: mNow(msg("Sent. Check this phone for a test notification.")), problem: false }
            : { text: deliveryErrorLabel(problem, mNow), problem: true },
        );
      } catch (error) {
        setTestLine({
          text: isUnifiedPushError(error)
            ? deliveryErrorLabel(error.code, mNow)
            : (errorDisplayMessage(error, mNow) ??
              mNow(msg("The test notification could not be sent."))),
          problem: true,
        });
      }
    });
  };

  const onReregister = () => {
    if (working) return;
    void run(async () => {
      await reregisterUnifiedPush();
      await refreshUnifiedPushNativeState();
    });
  };

  if (Platform.OS !== "android") return null;

  const enabled = native !== null && native.enabled;
  const liveUpdates = native?.liveUpdates === true;
  const officialOn = official.status === "registered" && official.withPushToken;
  const shownDistributor = pickedDistributor ?? (native === null ? null : native.distributor);
  const severalDistributors = distributors !== null && distributors.length > 1;
  const inTrouble =
    actionProblem !== null || (native !== null && native.error !== null) || sync.failure !== null;
  const targetName = target === null ? null : nameOf(target);
  const staleBinding = binding !== null && (!enabled || binding.environmentId !== target);
  const statusLines = [
    actionProblem,
    native !== null && native.error !== null ? nativeErrorLabel(native.error, m) : null,
    sync.failure === null
      ? null
      : (errorDisplayMessage(sync.failure, m) ?? m(msg("The server could not be reached."))),
    enabled && target !== null && !targetConnected
      ? m(msg`Waiting for ${{ server: targetName ?? target }} to come online.`)
      : null,
    enabled && targetConnected && !canWrite
      ? m(msg("This session cannot change settings on that server."))
      : null,
    staleBinding && !bindingConnected
      ? m(
          msg`Waiting for ${{ server: binding === null ? "" : nameOf(binding.environmentId) }} to come online.`,
        )
      : null,
    staleBinding && bindingConnected && !bindingWritable
      ? m(msg("This session cannot change settings on that server."))
      : null,
    enabled && native?.phase === "ready" && !registeredHere
      ? m(msg("Registering with the server."))
      : null,
    serverStatus !== null && serverStatus.lastError !== null
      ? deliveryErrorLabel(serverStatus.lastError, m)
      : null,
    serverStatus !== null && serverStatus.lastSuccessAt !== null
      ? m(msg`Last delivery: ${{ time: timeOf(serverStatus.lastSuccessAt) }}.`)
      : null,
    enabled && native !== null && native.lastReceivedAt !== null
      ? m(msg`Last received: ${{ time: timeOf(native.lastReceivedAt) }}.`)
      : null,
  ].filter((line): line is string => line !== null);
  const troubleTone = inTrouble ? { tone: "danger" as const, lineTone: "danger" as const } : {};
  const bothOn =
    officialOn && enabled
      ? m(
          msg(
            "Device Notifications and UnifiedPush are both on, so one event can alert twice. Turn off Device Notifications above to hear from UnifiedPush alone.",
          ),
        )
      : undefined;
  const serverRow =
    known.length > 1 ? (
      <ValueRow
        key="server"
        label={m(msg("Server"))}
        value={targetName === null ? m(msg("None selected")) : targetName}
        chevron="down"
        disabled={working}
        onPress={pickTarget}
      />
    ) : onlyEnvironment === null ? null : (
      <ValueRow
        key="server"
        label={m(msg("Server"))}
        value={nameOf(onlyEnvironment)}
        chevron="right"
      />
    );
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

  return (
    <GroupedSection
      title={m(msg("UnifiedPush"))}
      {...(bothOn === undefined ? {} : { footer: bothOn })}
    >
      <ToggleRow
        title={m(msg("Use UnifiedPush notifications"))}
        description={m(msg("Agent alerts through a push app you choose, without T3 Connect"))}
        value={native === null ? null : enabled}
        disabled={working}
        onChange={onToggle}
      />
      {enabled && typeof t3Platform().setUnifiedPushLiveUpdates === "function" ? (
        <ToggleRow
          title={m(msg("Agent Live Updates"))}
          description={
            targetConnected && targetConfig !== null && !serverSupportsLiveUpdates
              ? m(
                  msg`The ${{ server: "Android" }} app needs a newer ${{ product: "T3 Code" }} server on this environment. Update the server to use it.`,
                )
              : m(msg("Show running agents and pending approvals in an ongoing notification"))
          }
          value={liveUpdates}
          disabled={working || (!liveUpdates && !serverSupportsLiveUpdates)}
          onChange={(value) =>
            void run(async () => {
              await setUnifiedPushLiveUpdates(value);
              await refreshUnifiedPushNativeState();
            })
          }
        />
      ) : null}
      {serverRow}
      {pushAppRow}
      <StatusRow
        title={native === null ? m(msg("Status")) : phaseLabel(native.phase, m)}
        {...troubleTone}
        {...(statusLines[0] === undefined ? {} : { line: statusLines[0] })}
      />
      {statusLines.length > 1 ? <TextBlock lines={statusLines.slice(1)} /> : null}
      <ActionRow
        icon="bolt.circle"
        title={m(msg("Send Test Notification"))}
        busy={busy}
        disabled={!(native?.phase === "ready" && registeredHere && targetConnected && canWrite)}
        {...(testLine === null || testLine.problem ? {} : { line: testLine.text })}
        {...(testLine === null || !testLine.problem ? {} : { problem: testLine.text })}
        onPress={onTest}
      />
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Re-register"))}
        busy={busy}
        disabled={working}
        onPress={onReregister}
      />
    </GroupedSection>
  );
}
