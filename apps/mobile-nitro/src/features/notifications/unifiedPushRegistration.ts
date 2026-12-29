import {
  createUnifiedPushMultiSynchronizer,
  decodeUnifiedPushNativeState,
  dedupeEnvironmentIds,
  dedupeUnifiedPushBindings,
  isUnifiedPushNativeUnavailable,
  moveUnifiedPushBindingsToPending,
  reconcileMigratedUnifiedPushPreferences,
  unifiedPushLiveUpdateEnvironmentIds,
  type UnifiedPushBinding,
  type UnifiedPushEnvSyncState,
  type UnifiedPushExecutableAction,
  type UnifiedPushMultiSyncDriver,
  type UnifiedPushMultiSyncInput,
  type UnifiedPushNativeStateV2,
} from "@t3tools/client-runtime/state/server";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UnifiedPushDeliveryErrorCode,
  UnifiedPushDeviceInput,
  UnifiedPushRegisterInput,
  UnifiedPushStatus,
} from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";

import type { Preferences, PreferencesUpdate } from "../../state/preferences.logic.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export function appUrlScheme(bundleId: string): string {
  return bundleId.endsWith(".dev") ? "t3nitro-dev" : "t3nitro";
}

export interface UnifiedPushNativeHost {
  getUnifiedPushState(): Promise<string>;
  configureUnifiedPush(
    scheme: string,
    enabled: boolean,
    distributorPackage: string,
    environmentIdsJson: string,
  ): Promise<string>;
  setUnifiedPushLiveUpdates?(enabled: boolean): Promise<string>;
  refreshUnifiedPush(environmentId: string): Promise<string>;
  setUnifiedPushEnvironmentLabels?(labelsJson: string): Promise<string>;
  getUnifiedPushDistributors(): Promise<string[]>;
  setUnifiedPushStateListener(listener: (() => void) | undefined): void;
}

export interface UnifiedPushNativeBridge {
  readonly getState: () => Promise<string>;
  readonly configure: (
    enabled: boolean,
    distributorPackage: string,
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) => Promise<string>;
  readonly setLiveUpdates: (enabled: boolean) => Promise<string>;
  readonly refresh: (environmentId: EnvironmentId) => Promise<string>;
  readonly setEnvironmentLabels: (labels: Readonly<Record<string, string>>) => Promise<string>;
  readonly distributors: () => Promise<ReadonlyArray<string>>;
  readonly subscribe: (listener: () => void) => () => void;
}

const UNSUPPORTED_NATIVE_STATE = JSON.stringify(decodeUnifiedPushNativeState(""));

export function createUnifiedPushNativeBridge(options: {
  readonly host: () => UnifiedPushNativeHost | undefined;
  readonly scheme: () => string;
}): UnifiedPushNativeBridge {
  const listeners = new Set<() => void>();
  const withoutHost = () => Promise.resolve(UNSUPPORTED_NATIVE_STATE);
  return {
    getState: () => {
      const host = options.host();
      return typeof host?.getUnifiedPushState === "function"
        ? host.getUnifiedPushState()
        : withoutHost();
    },
    configure: (enabled, distributorPackage, environmentIds) => {
      const host = options.host();
      return typeof host?.configureUnifiedPush === "function"
        ? host.configureUnifiedPush(
            options.scheme(),
            enabled,
            distributorPackage,
            JSON.stringify([...new Set(environmentIds)]),
          )
        : withoutHost();
    },
    setLiveUpdates: (enabled) => {
      const host = options.host();
      return typeof host?.setUnifiedPushLiveUpdates === "function"
        ? host.setUnifiedPushLiveUpdates(enabled)
        : withoutHost();
    },
    refresh: (environmentId) => {
      const host = options.host();
      return typeof host?.refreshUnifiedPush === "function"
        ? host.refreshUnifiedPush(environmentId)
        : withoutHost();
    },
    setEnvironmentLabels: (labels) => {
      const host = options.host();
      return typeof host?.setUnifiedPushEnvironmentLabels === "function"
        ? host.setUnifiedPushEnvironmentLabels(JSON.stringify(labels))
        : withoutHost();
    },
    distributors: async () => {
      const host = options.host();
      return typeof host?.getUnifiedPushDistributors === "function"
        ? host.getUnifiedPushDistributors()
        : [];
    },
    subscribe: (listener) => {
      listeners.add(listener);
      const host = options.host();
      if (typeof host?.setUnifiedPushStateListener === "function" && listeners.size === 1) {
        host.setUnifiedPushStateListener(() => {
          const snapshot = Array.from(listeners);
          for (const each of snapshot) {
            if (listeners.has(each)) each();
          }
        });
      }
      return () => {
        listeners.delete(listener);
        const current = options.host();
        if (listeners.size === 0 && typeof current?.setUnifiedPushStateListener === "function") {
          current.setUnifiedPushStateListener(undefined);
        }
      };
    },
  };
}

export type StoredUnifiedPushRegistration = Pick<
  Preferences,
  | "unifiedPushEnvironmentIds"
  | "unifiedPushBindings"
  | "unifiedPushPendingUnregisters"
  | "unifiedPushNeedsLegacyReconcile"
>;
export type UnifiedPushRegistrationUpdate = (
  current: StoredUnifiedPushRegistration,
) => StoredUnifiedPushRegistration;

const pick = (preferences: Preferences): StoredUnifiedPushRegistration => ({
  unifiedPushEnvironmentIds: preferences.unifiedPushEnvironmentIds,
  unifiedPushBindings: preferences.unifiedPushBindings,
  unifiedPushPendingUnregisters: preferences.unifiedPushPendingUnregisters,
  ...(preferences.unifiedPushNeedsLegacyReconcile === true
    ? { unifiedPushNeedsLegacyReconcile: true }
    : {}),
});

export interface UnifiedPushRegistrationStore {
  readonly read: () => StoredUnifiedPushRegistration;
  readonly update: (update: UnifiedPushRegistrationUpdate) => Promise<void>;
}

export function createUnifiedPushRegistrationStore(deps: {
  readonly ensureLoaded: () => boolean;
  readonly preferences: () => Preferences;
  readonly save: (update: PreferencesUpdate) => Promise<void>;
}): UnifiedPushRegistrationStore {
  return {
    read: () => {
      if (!deps.ensureLoaded()) throw new Error("The saved preferences could not be read.");
      return pick(deps.preferences());
    },
    update: (update) =>
      deps.save((current) => {
        const next = update(pick(current));
        const { unifiedPushNeedsLegacyReconcile: _legacy, ...rest } = current;
        return {
          ...rest,
          unifiedPushEnvironmentIds: next.unifiedPushEnvironmentIds,
          unifiedPushBindings: next.unifiedPushBindings,
          unifiedPushPendingUnregisters: next.unifiedPushPendingUnregisters,
          ...(next.unifiedPushNeedsLegacyReconcile === true
            ? { unifiedPushNeedsLegacyReconcile: true }
            : {}),
        };
      }),
  };
}

export const unifiedPushNativeStateAtom = Atom.make<UnifiedPushNativeStateV2 | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:unified-push-native-state"),
);

export interface UnifiedPushEnvSyncStatus {
  readonly syncedRevision: number | null;
  readonly syncedInstanceId: string | null;
  readonly syncedDeviceId: string | null;
  readonly syncedLiveUpdates: boolean;
  readonly failure: unknown;
}

export type UnifiedPushSyncOutcome =
  | {
      readonly type: "registered";
      readonly environmentId: EnvironmentId;
      readonly instanceId: string;
      readonly deviceId: string;
      readonly revision: number;
      readonly liveUpdates: boolean;
    }
  | {
      readonly type: "unregistered";
      readonly environmentId: EnvironmentId;
      readonly deviceId: string;
    }
  | {
      readonly type: "failed";
      readonly environmentId: EnvironmentId | null;
      readonly error: unknown;
    };

export interface UnifiedPushSyncState {
  readonly running: boolean;
  readonly failure: unknown;
  readonly byEnvironment: Readonly<Record<string, UnifiedPushEnvSyncStatus>>;
}

const IDLE_SYNC_STATE: UnifiedPushSyncState = {
  running: false,
  failure: null,
  byEnvironment: {},
};

export const unifiedPushSyncStateAtom = Atom.make<UnifiedPushSyncState>(IDLE_SYNC_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:unified-push-sync-state"),
);

const sameBinding = (a: UnifiedPushBinding, b: UnifiedPushBinding): boolean =>
  a.environmentId === b.environmentId && a.deviceId === b.deviceId;

export interface UnifiedPushSyncDependencies {
  readonly native: UnifiedPushNativeBridge;
  readonly registration: UnifiedPushRegistrationStore;
  readonly isCatalogReady: () => boolean;
  readonly catalogEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly environmentLabels: () => Readonly<Record<string, string>>;
  readonly connectedEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly hasSettingsWrite: (environmentId: EnvironmentId) => boolean;
  readonly serverSupportsLiveUpdates: (environmentId: EnvironmentId) => boolean;
  readonly register: (
    environmentId: EnvironmentId,
    input: UnifiedPushRegisterInput,
  ) => Promise<UnifiedPushStatus>;
  readonly unregister: (environmentId: EnvironmentId, deviceId: string) => Promise<void>;
  readonly onNativeState?: (state: UnifiedPushNativeStateV2) => void;
  readonly onSyncSettled: (outcome: UnifiedPushSyncOutcome) => void;
}

export interface UnifiedPushDriver extends UnifiedPushMultiSyncDriver {
  readonly forceNextSync: (environmentId: EnvironmentId) => void;
}

export function createUnifiedPushDriver(deps: UnifiedPushSyncDependencies): UnifiedPushDriver {
  const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();
  const legacyRefreshRequested = new Set<string>();
  let lastLabelsJson: string | null = null;
  let lastExtraPruneKey: string | null = null;

  const ensureEnvState = (environmentId: EnvironmentId): UnifiedPushEnvSyncState => {
    const existing = envStates.get(environmentId);
    if (existing !== undefined) return existing;
    const initial: UnifiedPushEnvSyncState = {
      lastSyncedRevision: null,
      lastSyncedLiveUpdates: false,
      lastSyncedInstanceId: null,
      lastSyncedDeviceId: null,
      force: false,
    };
    envStates.set(environmentId, initial);
    return initial;
  };

  return {
    forceNextSync: (environmentId) => {
      envStates.set(environmentId, { ...ensureEnvState(environmentId), force: true });
    },
    read: async (): Promise<UnifiedPushMultiSyncInput | null> => {
      if (!deps.isCatalogReady()) return null;
      let stored = deps.registration.read();
      let native = decodeUnifiedPushNativeState(await deps.native.getState());
      deps.onNativeState?.(native);
      if (isUnifiedPushNativeUnavailable(native)) return null;

      const labels = deps.environmentLabels();
      const labelsJson = JSON.stringify(labels);
      if (labelsJson !== lastLabelsJson) {
        lastLabelsJson = labelsJson;
        await deps.native.setEnvironmentLabels(labels).catch(() => undefined);
      }

      if (stored.unifiedPushNeedsLegacyReconcile === true) {
        const reconciled = reconcileMigratedUnifiedPushPreferences(stored, native);
        stored = { ...reconciled.next };
        await deps.registration.update(() => ({
          unifiedPushEnvironmentIds: reconciled.next.unifiedPushEnvironmentIds,
          unifiedPushBindings: reconciled.next.unifiedPushBindings,
          unifiedPushPendingUnregisters: reconciled.next.unifiedPushPendingUnregisters,
        }));
      }

      const catalogIds = new Set(deps.catalogEnvironmentIds());
      const keptTargets = dedupeEnvironmentIds(
        stored.unifiedPushEnvironmentIds.filter((id) => catalogIds.has(id)),
      );
      const droppedBindings = stored.unifiedPushBindings.filter(
        (binding) => !catalogIds.has(binding.environmentId),
      );
      const keptBindings = stored.unifiedPushBindings.filter((binding) =>
        catalogIds.has(binding.environmentId),
      );
      if (
        keptTargets.length !== stored.unifiedPushEnvironmentIds.length ||
        droppedBindings.length > 0
      ) {
        const nextPending = dedupeUnifiedPushBindings([
          ...stored.unifiedPushPendingUnregisters,
          ...droppedBindings,
        ]);
        stored = {
          unifiedPushEnvironmentIds: keptTargets,
          unifiedPushBindings: keptBindings,
          unifiedPushPendingUnregisters: nextPending,
        };
        await deps.registration.update(() => stored);
      }

      const nativeEnvIds = new Set(native.registrations.map((reg) => reg.environmentId));
      const targetEnvIds = new Set<string>(keptTargets);
      const hasExtraNative = [...nativeEnvIds].some((id) => !targetEnvIds.has(id));
      const hasMissingTargets = [...targetEnvIds].some((id) => !nativeEnvIds.has(id));
      const extraPruneKey = `${[...nativeEnvIds].sort().join(",")}=>${[...targetEnvIds].sort().join(",")}`;
      if (!hasExtraNative) lastExtraPruneKey = null;
      const shouldPruneExtra =
        native.enabled && hasExtraNative && lastExtraPruneKey !== extraPruneKey;
      const shouldAddMissing =
        native.enabled &&
        hasMissingTargets &&
        native.error !== "permission_denied" &&
        native.error !== "no_distributor";
      if (shouldPruneExtra || shouldAddMissing) {
        if (shouldPruneExtra) lastExtraPruneKey = extraPruneKey;
        native = decodeUnifiedPushNativeState(
          await deps.native.configure(
            keptTargets.length > 0,
            native.distributor ?? "",
            keptTargets,
          ),
        );
        deps.onNativeState?.(native);
      }

      const connected = deps.connectedEnvironmentIds();
      const connectedSet = new Set(connected);
      const liveUpdateIds = new Set(
        [...catalogIds].filter((id) => deps.serverSupportsLiveUpdates(id)),
      );
      if (
        native.enabled &&
        native.liveUpdates &&
        native.registrations.some((reg) => {
          const envId = reg.environmentId as EnvironmentId;
          return (
            reg.needsActivityRefresh === true &&
            connectedSet.has(envId) &&
            liveUpdateIds.has(envId) &&
            !legacyRefreshRequested.has(reg.instanceId)
          );
        })
      ) {
        for (const reg of native.registrations) {
          if (reg.needsActivityRefresh === true) legacyRefreshRequested.add(reg.instanceId);
        }
        native = decodeUnifiedPushNativeState(
          await deps.native.configure(true, native.distributor ?? "", keptTargets),
        );
        deps.onNativeState?.(native);
      }

      return {
        targetEnvironmentIds: keptTargets,
        bindings: stored.unifiedPushBindings,
        pendingUnregisters: stored.unifiedPushPendingUnregisters,
        native,
        connectedEnvironmentIds: connectedSet,
        permittedEnvironmentIds: new Set(connected.filter((id) => deps.hasSettingsWrite(id))),
        liveUpdateEnvironmentIds: liveUpdateIds,
        catalogEnvironmentIds: catalogIds,
        envStates: new Map(envStates),
      };
    },
    execute: async (action: UnifiedPushExecutableAction) => {
      if (action.type === "register") {
        const binding: UnifiedPushBinding = {
          environmentId: action.environmentId,
          deviceId: action.input.deviceId,
        };
        await deps.registration.update((current) => ({
          ...current,
          unifiedPushBindings: dedupeUnifiedPushBindings([...current.unifiedPushBindings, binding]),
        }));
        const status = await deps.register(action.environmentId, action.input);
        const freshStored = deps.registration.read();
        const freshNative = decodeUnifiedPushNativeState(await deps.native.getState());
        deps.onNativeState?.(freshNative);
        const freshCatalog = new Set(deps.catalogEnvironmentIds());
        const freshReg = freshNative.registrations.find(
          (item) => item.environmentId === action.environmentId,
        );
        const stillCurrent =
          !isUnifiedPushNativeUnavailable(freshNative) &&
          freshNative.enabled &&
          freshCatalog.has(action.environmentId) &&
          freshStored.unifiedPushEnvironmentIds.includes(action.environmentId) &&
          freshReg?.instanceId === action.instanceId &&
          freshReg.deviceId === action.input.deviceId &&
          freshReg.revision === action.revision;
        if (!stillCurrent) {
          if (status.registered && freshReg?.deviceId !== action.input.deviceId) {
            await deps.registration.update((current) => ({
              ...current,
              unifiedPushBindings: current.unifiedPushBindings.filter(
                (item) => !sameBinding(item, binding),
              ),
              unifiedPushPendingUnregisters: dedupeUnifiedPushBindings([
                ...current.unifiedPushPendingUnregisters,
                binding,
              ]),
            }));
          }
          envStates.set(action.environmentId, {
            ...ensureEnvState(action.environmentId),
            force: false,
          });
          return;
        }
        if (
          !status.registered ||
          (action.input.liveUpdates === true && status.liveUpdates !== true)
        ) {
          envStates.set(action.environmentId, {
            ...ensureEnvState(action.environmentId),
            force: false,
          });
          throw new Error(`UnifiedPush registration was not kept (${action.environmentId})`);
        }
        const liveUpdates = action.input.liveUpdates === true && status.liveUpdates === true;
        // Record synced state before updating preferences so reactive sync listeners see it immediately.
        envStates.set(action.environmentId, {
          lastSyncedRevision: action.revision,
          lastSyncedInstanceId: action.instanceId,
          lastSyncedDeviceId: action.input.deviceId,
          lastSyncedLiveUpdates: liveUpdates,
          force: false,
        });
        await deps.registration.update((current) => ({
          ...current,
          unifiedPushBindings: dedupeUnifiedPushBindings([...current.unifiedPushBindings, binding]),
          unifiedPushPendingUnregisters: current.unifiedPushPendingUnregisters.filter(
            (item) => !sameBinding(item, binding),
          ),
        }));
        deps.onSyncSettled({
          type: "registered",
          environmentId: action.environmentId,
          instanceId: action.instanceId,
          deviceId: action.input.deviceId,
          revision: action.revision,
          liveUpdates,
        });
      } else {
        await deps.unregister(action.binding.environmentId, action.binding.deviceId);
        await deps.registration.update((current) => ({
          ...current,
          unifiedPushBindings: current.unifiedPushBindings.filter(
            (item) => !sameBinding(item, action.binding),
          ),
          unifiedPushPendingUnregisters: current.unifiedPushPendingUnregisters.filter(
            (item) => !sameBinding(item, action.binding),
          ),
        }));
        const prev = ensureEnvState(action.binding.environmentId);
        if (prev.lastSyncedDeviceId === action.binding.deviceId) {
          envStates.set(action.binding.environmentId, {
            lastSyncedRevision: null,
            lastSyncedLiveUpdates: false,
            lastSyncedInstanceId: null,
            lastSyncedDeviceId: null,
            force: false,
          });
        }
        deps.onSyncSettled({
          type: "unregistered",
          environmentId: action.binding.environmentId,
          deviceId: action.binding.deviceId,
        });
      }
    },
    onFailure: (environmentId, error) => {
      if (environmentId !== null) {
        envStates.set(environmentId, { ...ensureEnvState(environmentId), force: false });
      }
      deps.onSyncSettled({ type: "failed", environmentId, error });
    },
  };
}

function settled<A>(result: AtomCommandResult<A, unknown>): A {
  if (result._tag === "Failure") throw Cause.squash(result.cause);
  return result.value;
}

async function readNativeState(bridge: UnifiedPushNativeBridge): Promise<UnifiedPushNativeStateV2> {
  const state = decodeUnifiedPushNativeState(await bridge.getState());
  appAtomRegistry.set(unifiedPushNativeStateAtom, state);
  return state;
}

function registrationKey(preferences: Preferences): string {
  return JSON.stringify([
    preferences.unifiedPushEnvironmentIds,
    preferences.unifiedPushBindings,
    preferences.unifiedPushPendingUnregisters,
  ]);
}

function applySyncOutcome(
  current: UnifiedPushSyncState,
  outcome: UnifiedPushSyncOutcome,
): UnifiedPushSyncState {
  if (outcome.type === "failed") {
    if (outcome.environmentId === null) return { ...current, failure: outcome.error };
    const existing = current.byEnvironment[outcome.environmentId];
    return {
      ...current,
      byEnvironment: {
        ...current.byEnvironment,
        [outcome.environmentId]: {
          syncedRevision: existing?.syncedRevision ?? null,
          syncedInstanceId: existing?.syncedInstanceId ?? null,
          syncedDeviceId: existing?.syncedDeviceId ?? null,
          syncedLiveUpdates: existing?.syncedLiveUpdates ?? false,
          failure: outcome.error,
        },
      },
    };
  }
  if (outcome.type === "registered") {
    return {
      ...current,
      failure: null,
      byEnvironment: {
        ...current.byEnvironment,
        [outcome.environmentId]: {
          syncedRevision: outcome.revision,
          syncedInstanceId: outcome.instanceId,
          syncedDeviceId: outcome.deviceId,
          syncedLiveUpdates: outcome.liveUpdates,
          failure: null,
        },
      },
    };
  }
  const existing = current.byEnvironment[outcome.environmentId];
  return {
    ...current,
    failure: null,
    byEnvironment: {
      ...current.byEnvironment,
      [outcome.environmentId]: {
        syncedRevision:
          existing?.syncedDeviceId === outcome.deviceId ? null : (existing?.syncedRevision ?? null),
        syncedInstanceId:
          existing?.syncedDeviceId === outcome.deviceId
            ? null
            : (existing?.syncedInstanceId ?? null),
        syncedDeviceId:
          existing?.syncedDeviceId === outcome.deviceId ? null : (existing?.syncedDeviceId ?? null),
        syncedLiveUpdates:
          existing?.syncedDeviceId === outcome.deviceId
            ? false
            : (existing?.syncedLiveUpdates ?? false),
        failure: null,
      },
    },
  };
}

export interface UnifiedPushRuntime {
  readonly bridge: UnifiedPushNativeBridge;
  readonly registration: UnifiedPushRegistrationStore;
  readonly catalogEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly requestSync: () => Promise<void>;
  readonly forceNextSync: (environmentId: EnvironmentId) => void;
}

export function createUnifiedPushActions(runtime: UnifiedPushRuntime) {
  const validIds = (ids: ReadonlyArray<EnvironmentId>): ReadonlyArray<EnvironmentId> => {
    const known = new Set(runtime.catalogEnvironmentIds());
    return dedupeEnvironmentIds(ids.filter((id) => known.has(id)));
  };

  return {
    setMasterEnabled: async (enabled: boolean, distributorPackage: string): Promise<void> => {
      if (!enabled) {
        // Keep unifiedPushEnvironmentIds so toggling master back on restores the selected set.
        await runtime.registration.update((current) => ({
          ...current,
          ...moveUnifiedPushBindingsToPending(
            current.unifiedPushBindings,
            current.unifiedPushPendingUnregisters,
          ),
        }));
        await runtime.bridge.configure(false, "", []);
        await runtime.requestSync();
        return;
      }
      const currentIds = validIds(runtime.registration.read().unifiedPushEnvironmentIds);
      const catalogIds = runtime.catalogEnvironmentIds();
      const targetIds =
        currentIds.length > 0 ? currentIds : catalogIds.length === 1 ? [...catalogIds] : [];
      if (targetIds.length === 0) return;
      if (currentIds.length === 0) {
        await runtime.registration.update((current) => ({
          ...current,
          unifiedPushEnvironmentIds: targetIds,
        }));
      }
      await runtime.bridge.configure(true, distributorPackage, targetIds);
      await runtime.requestSync();
    },
    setEnvironmentEnabled: async (
      environmentId: EnvironmentId,
      enabled: boolean,
      distributorPackage: string,
    ): Promise<void> => {
      const native = decodeUnifiedPushNativeState(await runtime.bridge.getState());
      const currentIds = validIds(runtime.registration.read().unifiedPushEnvironmentIds);
      if (enabled) {
        const nextIds = native.enabled
          ? dedupeEnvironmentIds([...currentIds, environmentId])
          : [environmentId];
        await runtime.registration.update((current) => ({
          ...current,
          unifiedPushEnvironmentIds: nextIds,
        }));
        await runtime.bridge.configure(
          true,
          native.enabled ? (native.distributor ?? distributorPackage) : distributorPackage,
          nextIds,
        );
      } else {
        const nextIds = currentIds.filter((id) => id !== environmentId);
        await runtime.registration.update((current) => ({
          ...current,
          unifiedPushEnvironmentIds: nextIds,
          ...moveUnifiedPushBindingsToPending(
            current.unifiedPushBindings,
            current.unifiedPushPendingUnregisters,
            new Set([environmentId]),
          ),
        }));
        if (nextIds.length === 0) {
          await runtime.bridge.configure(false, "", []);
        } else if (native.enabled) {
          await runtime.bridge.configure(true, native.distributor ?? distributorPackage, nextIds);
        }
      }
      await runtime.requestSync();
    },
    setLiveUpdates: async (enabled: boolean): Promise<void> => {
      const state = decodeUnifiedPushNativeState(await runtime.bridge.setLiveUpdates(enabled));
      if (isUnifiedPushNativeUnavailable(state)) {
        throw new Error("UnifiedPush Live Updates unavailable");
      }
      await runtime.requestSync();
    },
    setDistributor: async (distributorPackage: string): Promise<void> => {
      const native = decodeUnifiedPushNativeState(await runtime.bridge.getState());
      const targetIds = validIds(runtime.registration.read().unifiedPushEnvironmentIds);
      if (!native.enabled || targetIds.length === 0) return;
      await runtime.bridge.configure(true, distributorPackage, targetIds);
      await runtime.requestSync();
    },
    reregister: async (environmentId: EnvironmentId): Promise<void> => {
      await runtime.bridge.refresh(environmentId);
      runtime.forceNextSync(environmentId);
      await runtime.requestSync();
    },
  };
}

/** What kept a test notification from arriving, or `null` when the server did send it. */
export function unifiedPushTestProblem(
  status: UnifiedPushStatus,
): UnifiedPushDeliveryErrorCode | null {
  if (status.registered && status.lastError === null) return null;
  return status.lastError ?? "not_registered";
}

interface Production {
  readonly isAndroid: boolean;
  readonly bridge: UnifiedPushNativeBridge;
  readonly actions: ReturnType<typeof createUnifiedPushActions>;
  readonly requestSync: () => Promise<void>;
  readonly registrationKeyAtom: Atom.Atom<string>;
  readonly catalogKeyAtom: Atom.Atom<string>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly liveUpdateEnvironmentsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
  readonly onAppStateChange: (listener: (state: string) => void) => () => void;
  readonly status: (environmentId: EnvironmentId, deviceId: string) => Promise<UnifiedPushStatus>;
  readonly test: (environmentId: EnvironmentId, deviceId: string) => Promise<UnifiedPushStatus>;
}

let production: Promise<Production> | null = null;

const loadProduction = (): Promise<Production> => (production ??= createProduction());

async function createProduction(): Promise<Production> {
  const [native, core, signals, server, threadList, environments, preferences] = await Promise.all([
    import("../../platform/native.ts"),
    import("nitro-ui-core"),
    import("../../platform/deviceSignals.ts"),
    import("../../state/server.ts"),
    import("../../state/threadList.ts"),
    import("../../state/environments.ts"),
    import("../../state/preferences.ts"),
  ]);
  preferences.loadPreferences();
  const isAndroid = core.Platform.OS === "android";
  const bridge = createUnifiedPushNativeBridge({
    host: () => (isAndroid ? native.t3Platform() : undefined),
    scheme: () => appUrlScheme(native.t3Platform().getAppBuild().bundleId),
  });
  const store = createUnifiedPushRegistrationStore({
    ensureLoaded: () => {
      preferences.loadPreferences();
      return preferences.preferencesAreLoaded();
    },
    preferences: preferences.readPreferences,
    save: preferences.savePreferences,
  });
  const readCatalog = () => appAtomRegistry.get(environments.environmentCatalog.catalogValueAtom);
  const readCatalogIds = () => [...enabledEnvironmentIds(readCatalog())];
  const readLabels = (): Readonly<Record<string, string>> => {
    const catalog = readCatalog();
    const out: Record<string, string> = {};
    for (const id of enabledEnvironmentIds(catalog)) {
      const label = catalog.entries.get(id)?.target.label;
      if (label !== undefined && label.trim().length > 0) out[id] = label.trim();
    }
    return out;
  };
  const setSyncState = (next: UnifiedPushSyncState) =>
    appAtomRegistry.set(unifiedPushSyncStateAtom, next);
  const quiet = { reportFailure: false } as const;
  const statusRpc = (
    command: typeof server.serverEnvironment.unifiedPushStatus,
    environmentId: EnvironmentId,
    deviceId: string,
  ): Promise<UnifiedPushStatus> => {
    const input: UnifiedPushDeviceInput = { deviceId };
    return runAtomCommand(appAtomRegistry, command, { environmentId, input }, quiet).then(settled);
  };
  const liveUpdateEnvironmentsAtom = Atom.map(
    threadList.environmentServerConfigsAtom,
    unifiedPushLiveUpdateEnvironmentIds,
  );
  const catalogKeyAtom = Atom.map(environments.environmentCatalog.catalogValueAtom, (catalog) =>
    JSON.stringify({
      ready: catalog.isReady,
      entries: [...enabledEnvironmentIds(catalog)].map((id) => [
        id,
        catalog.entries.get(id)?.target.label ?? "",
      ]),
    }),
  );
  const driver = createUnifiedPushDriver({
    native: bridge,
    registration: store,
    isCatalogReady: () => readCatalog().isReady,
    catalogEnvironmentIds: readCatalogIds,
    environmentLabels: readLabels,
    connectedEnvironmentIds: () => appAtomRegistry.get(threadList.connectedEnvironmentIdsAtom),
    serverSupportsLiveUpdates: (environmentId) =>
      appAtomRegistry.get(liveUpdateEnvironmentsAtom).has(environmentId),
    hasSettingsWrite: (environmentId) =>
      server.readEnvironmentScope(environmentId, AuthSettingsWriteScope),
    register: (environmentId, input) =>
      runAtomCommand(
        appAtomRegistry,
        server.serverEnvironment.unifiedPushRegister,
        { environmentId, input },
        quiet,
      ).then(settled),
    unregister: async (environmentId, deviceId) => {
      await statusRpc(server.serverEnvironment.unifiedPushUnregister, environmentId, deviceId);
    },
    onNativeState: (state) => {
      appAtomRegistry.set(unifiedPushNativeStateAtom, state);
    },
    onSyncSettled: (outcome) =>
      setSyncState(applySyncOutcome(appAtomRegistry.get(unifiedPushSyncStateAtom), outcome)),
  });
  const synchronizer = createUnifiedPushMultiSynchronizer(driver);
  const requestSync = (): Promise<void> => {
    setSyncState({ ...appAtomRegistry.get(unifiedPushSyncStateAtom), running: true });
    return synchronizer
      .requestSync()
      .finally(() =>
        setSyncState({ ...appAtomRegistry.get(unifiedPushSyncStateAtom), running: false }),
      )
      .catch(() => undefined);
  };
  return {
    isAndroid,
    bridge,
    actions: createUnifiedPushActions({
      bridge,
      registration: store,
      catalogEnvironmentIds: readCatalogIds,
      requestSync,
      forceNextSync: driver.forceNextSync,
    }),
    requestSync,
    registrationKeyAtom: Atom.map(preferences.preferencesAtom, registrationKey),
    catalogKeyAtom,
    connectedEnvironmentIdsAtom: threadList.connectedEnvironmentIdsAtom,
    liveUpdateEnvironmentsAtom,
    onAppStateChange: signals.onAppStateChange,
    status: (environmentId, deviceId) =>
      statusRpc(server.serverEnvironment.unifiedPushStatus, environmentId, deviceId),
    test: (environmentId, deviceId) =>
      statusRpc(server.serverEnvironment.unifiedPushTest, environmentId, deviceId),
  };
}

export function installUnifiedPushSync(): () => void {
  const stops: Array<() => void> = [];
  let active = true;
  void loadProduction()
    .then((app) => {
      if (!active || !app.isAndroid) return;
      const sync = () => void app.requestSync();
      stops.push(
        app.bridge.subscribe(() => {
          void readNativeState(app.bridge).catch(() => undefined);
          sync();
        }),
        app.onAppStateChange((state) => {
          if (state === "active") sync();
        }),
        appAtomRegistry.subscribe(app.connectedEnvironmentIdsAtom, sync),
        appAtomRegistry.subscribe(app.registrationKeyAtom, sync),
        appAtomRegistry.subscribe(app.catalogKeyAtom, sync),
        appAtomRegistry.subscribe(app.liveUpdateEnvironmentsAtom, sync),
      );
      sync();
    })
    .catch(() => undefined);
  return () => {
    active = false;
    for (const stop of stops) stop();
  };
}

export function refreshUnifiedPushNativeState(): Promise<UnifiedPushNativeStateV2> {
  return loadProduction().then((app) => readNativeState(app.bridge));
}

export function readUnifiedPushDistributors(): Promise<ReadonlyArray<string>> {
  return loadProduction().then((app) => app.bridge.distributors());
}

export function setUnifiedPushMasterEnabled(
  enabled: boolean,
  distributorPackage: string,
): Promise<void> {
  return loadProduction().then((app) => app.actions.setMasterEnabled(enabled, distributorPackage));
}

export function setUnifiedPushEnvironmentEnabled(
  environmentId: EnvironmentId,
  enabled: boolean,
  distributorPackage: string,
): Promise<void> {
  return loadProduction().then((app) =>
    app.actions.setEnvironmentEnabled(environmentId, enabled, distributorPackage),
  );
}

export function setUnifiedPushLiveUpdates(enabled: boolean): Promise<void> {
  return loadProduction().then((app) => app.actions.setLiveUpdates(enabled));
}

export function setUnifiedPushDistributor(distributorPackage: string): Promise<void> {
  return loadProduction().then((app) => app.actions.setDistributor(distributorPackage));
}

export function reregisterUnifiedPush(environmentId: EnvironmentId): Promise<void> {
  return loadProduction().then((app) => app.actions.reregister(environmentId));
}

export function readUnifiedPushStatus(
  environmentId: EnvironmentId,
  deviceId: string,
): Promise<UnifiedPushStatus> {
  return loadProduction().then((app) => app.status(environmentId, deviceId));
}

export function sendUnifiedPushTest(
  environmentId: EnvironmentId,
  deviceId: string,
): Promise<UnifiedPushStatus> {
  return loadProduction().then((app) => app.test(environmentId, deviceId));
}
