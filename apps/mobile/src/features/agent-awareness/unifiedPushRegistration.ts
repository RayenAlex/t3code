import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import {
  enabledEnvironmentIds,
  type EnvironmentCatalogState,
} from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UnifiedPushDeviceInput,
  UnifiedPushRegisterInput,
  UnifiedPushStatus,
} from "@t3tools/contracts/rpc";
import {
  createUnifiedPushMultiSynchronizer,
  decodeUnifiedPushNativeState,
  dedupeEnvironmentIds,
  dedupeUnifiedPushBindings,
  isUnifiedPushNativeUnavailable,
  reconcileMigratedUnifiedPushPreferences,
  UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE,
  type UnifiedPushBinding,
  type UnifiedPushEnvSyncState,
  type UnifiedPushExecutableAction,
  type UnifiedPushMultiSyncDriver,
  type UnifiedPushNativeStateV2,
} from "@t3tools/client-runtime/state/server";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { Preferences } from "../../persistence/mobile-preferences";

/** What a platform or build without UnifiedPush reports, in the shared decoder's shape. */
export const UNSUPPORTED_UNIFIED_PUSH_STATE: UnifiedPushNativeStateV2 =
  UNSUPPORTED_UNIFIED_PUSH_NATIVE_STATE;

/** The Expo module's UnifiedPush functions; absent on a native build that predates them. */
export interface UnifiedPushNativeModule {
  getUnifiedPushState?(): Promise<string>;
  configureUnifiedPush?(
    scheme: string,
    enabled: boolean,
    distributorPackage: string,
    environmentIdsJson: string,
  ): Promise<string>;
  setUnifiedPushLiveUpdates?(enabled: boolean): Promise<string>;
  refreshUnifiedPush?(environmentId: string): Promise<string>;
  setUnifiedPushEnvironmentLabels?(labelsJson: string): Promise<string>;
  getUnifiedPushDistributors?(): Promise<string[]>;
  addListener?(eventName: string, listener: () => void): { remove(): void };
}

/** Each call returns the v2 state as JSON. It carries secrets, so callers decode and never show them. */
export interface UnifiedPushNativeBridge {
  readonly getState: () => Promise<string>;
  readonly configure: (
    enabled: boolean,
    distributorPackage: string,
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) => Promise<string>;
  readonly setLiveUpdates?: (enabled: boolean) => Promise<string>;
  readonly refresh: (environmentId: EnvironmentId) => Promise<string>;
  readonly setEnvironmentLabels?: (labels: Readonly<Record<string, string>>) => Promise<string>;
  readonly distributors: () => Promise<string[]>;
  readonly subscribe: (listener: () => void) => () => void;
}

type UnifiedPushModule = UnifiedPushNativeModule &
  Required<
    Pick<
      UnifiedPushNativeModule,
      "getUnifiedPushState" | "configureUnifiedPush" | "refreshUnifiedPush"
    >
  >;

function hasUnifiedPush(module: UnifiedPushNativeModule): module is UnifiedPushModule {
  return (
    typeof module.getUnifiedPushState === "function" &&
    typeof module.configureUnifiedPush === "function" &&
    typeof module.refreshUnifiedPush === "function"
  );
}

/** Null without a module that implements the v2 UnifiedPush API. Older native builds stay disabled cleanly. */
export function createUnifiedPushNativeBridge(
  module: UnifiedPushNativeModule | null,
  scheme: string,
): UnifiedPushNativeBridge | null {
  if (module === null || !hasUnifiedPush(module)) return null;
  const setLiveUpdates = module.setUnifiedPushLiveUpdates?.bind(module);
  const setEnvironmentLabels = module.setUnifiedPushEnvironmentLabels?.bind(module);
  return {
    ...(setLiveUpdates === undefined ? {} : { setLiveUpdates }),
    ...(setEnvironmentLabels === undefined
      ? {}
      : {
          setEnvironmentLabels: (labels: Readonly<Record<string, string>>) =>
            setEnvironmentLabels(JSON.stringify(labels)),
        }),
    getState: () => module.getUnifiedPushState(),
    configure: (enabled, distributorPackage, environmentIds) =>
      module.configureUnifiedPush(
        scheme,
        enabled,
        distributorPackage,
        JSON.stringify([...new Set(environmentIds)]),
      ),
    refresh: (environmentId) => module.refreshUnifiedPush(environmentId),
    distributors: async () => (await module.getUnifiedPushDistributors?.()) ?? [],
    subscribe: (listener) => {
      const subscription = module.addListener?.("onUnifiedPushStateChanged", listener);
      return () => subscription?.remove();
    },
  };
}

export type UnifiedPushRegisterCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: UnifiedPushRegisterInput },
  UnifiedPushStatus,
  unknown
> & {
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
};

export type UnifiedPushUnregisterCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: UnifiedPushDeviceInput },
  UnifiedPushStatus,
  unknown
>;

export type UnifiedPushPreferencesPatch = {
  readonly unifiedPushEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly unifiedPushBindings: ReadonlyArray<UnifiedPushBinding>;
  readonly unifiedPushPendingUnregisters: ReadonlyArray<UnifiedPushBinding>;
  readonly unifiedPushNeedsLegacyReconcile?: boolean;
};

export interface UnifiedPushSyncDependencies {
  readonly bridge: UnifiedPushNativeBridge | null;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly register: UnifiedPushRegisterCommand;
  readonly unregister: UnifiedPushUnregisterCommand;
  readonly sources: {
    readonly preferencesAtom: Atom.Atom<AsyncResult.AsyncResult<Preferences, unknown>>;
    readonly catalogAtom: Atom.Atom<EnvironmentCatalogState>;
    readonly labelsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, string>>;
    readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
    readonly liveUpdateEnvironmentsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
  };
  readonly updatePreferences: (
    transform: (current: Preferences) => Partial<Preferences>,
  ) => Promise<void>;
  readonly subscribeForeground: (onActive: () => void) => () => void;
}

export interface UnifiedPushSyncSession {
  readonly requestSync: (options?: {
    readonly forceEnvironmentId?: EnvironmentId;
  }) => Promise<void>;
  readonly dispose: () => void;
}

export interface UnifiedPushEnvSyncStatus {
  readonly failure: unknown | null;
  readonly syncedRevision: number | null;
  readonly syncedInstanceId: string | null;
  readonly syncedDeviceId: string | null;
  readonly syncedLiveUpdates: boolean;
}

export interface UnifiedPushSyncStatus {
  readonly failure: unknown | null;
  readonly pending: boolean;
  readonly byEnvironment: Readonly<Record<string, UnifiedPushEnvSyncStatus>>;
}

export const IDLE_UNIFIED_PUSH_SYNC_STATUS: UnifiedPushSyncStatus = {
  failure: null,
  pending: false,
  byEnvironment: {},
};

const sameBinding = (a: UnifiedPushBinding, b: UnifiedPushBinding): boolean =>
  a.environmentId === b.environmentId && a.deviceId === b.deviceId;

async function settle(result: Promise<AtomCommandResult<UnifiedPushStatus, unknown>>) {
  const settled = await result;
  if (AsyncResult.isFailure(settled)) throw squashAtomCommandFailure(settled);
  return settled.value;
}

let currentSession: UnifiedPushSyncSession | null = null;
let syncStatus: UnifiedPushSyncStatus = IDLE_UNIFIED_PUSH_SYNC_STATUS;
const syncStatusListeners = new Set<() => void>();

export function requestUnifiedPushSync(options?: {
  readonly forceEnvironmentId?: EnvironmentId;
}): Promise<void> {
  return currentSession?.requestSync(options) ?? Promise.resolve();
}

export function getUnifiedPushSyncStatus(): UnifiedPushSyncStatus {
  return syncStatus;
}

export function subscribeUnifiedPushSyncStatus(listener: () => void): () => void {
  syncStatusListeners.add(listener);
  return () => {
    syncStatusListeners.delete(listener);
  };
}

function publishSyncStatus(next: UnifiedPushSyncStatus): void {
  syncStatus = next;
  for (const listener of syncStatusListeners) listener();
}

function patchGlobalStatus(
  patch: Partial<Pick<UnifiedPushSyncStatus, "failure" | "pending">>,
): void {
  const failure = patch.failure === undefined ? syncStatus.failure : patch.failure;
  const pending = patch.pending === undefined ? syncStatus.pending : patch.pending;
  if (failure === syncStatus.failure && pending === syncStatus.pending) return;
  publishSyncStatus({ ...syncStatus, failure, pending });
}

function patchEnvStatus(
  environmentId: EnvironmentId,
  patch: Partial<UnifiedPushEnvSyncStatus>,
): void {
  const existing = syncStatus.byEnvironment[environmentId];
  const next: UnifiedPushEnvSyncStatus = {
    failure: patch.failure === undefined ? (existing?.failure ?? null) : patch.failure,
    syncedRevision:
      patch.syncedRevision === undefined
        ? (existing?.syncedRevision ?? null)
        : patch.syncedRevision,
    syncedInstanceId:
      patch.syncedInstanceId === undefined
        ? (existing?.syncedInstanceId ?? null)
        : patch.syncedInstanceId,
    syncedDeviceId:
      patch.syncedDeviceId === undefined
        ? (existing?.syncedDeviceId ?? null)
        : patch.syncedDeviceId,
    syncedLiveUpdates:
      patch.syncedLiveUpdates === undefined
        ? (existing?.syncedLiveUpdates ?? false)
        : patch.syncedLiveUpdates,
  };
  publishSyncStatus({
    ...syncStatus,
    byEnvironment: {
      ...syncStatus.byEnvironment,
      [environmentId]: next,
    },
  });
}

function readStoredUnifiedPush(preferences: Preferences): UnifiedPushPreferencesPatch {
  return {
    unifiedPushEnvironmentIds: preferences.unifiedPushEnvironmentIds ?? [],
    unifiedPushBindings: preferences.unifiedPushBindings ?? [],
    unifiedPushPendingUnregisters: preferences.unifiedPushPendingUnregisters ?? [],
    ...(preferences.unifiedPushNeedsLegacyReconcile === true
      ? { unifiedPushNeedsLegacyReconcile: true }
      : {}),
  };
}

export function startUnifiedPushSync(deps: UnifiedPushSyncDependencies): UnifiedPushSyncSession {
  const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();
  const legacyRefreshRequested = new Set<string>();
  let lastLabelsJson: string | null = null;
  let lastExtraPruneKey: string | null = null;
  let inFlight = 0;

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

  const readNative = async (): Promise<UnifiedPushNativeStateV2> =>
    deps.bridge === null
      ? UNSUPPORTED_UNIFIED_PUSH_STATE
      : decodeUnifiedPushNativeState(await deps.bridge.getState());

  publishSyncStatus(IDLE_UNIFIED_PUSH_SYNC_STATUS);

  const driver: UnifiedPushMultiSyncDriver = {
    read: async () => {
      const bridge = deps.bridge;
      if (bridge === null) return null;
      const prefsResult = deps.registry.get(deps.sources.preferencesAtom);
      if (!AsyncResult.isSuccess(prefsResult)) return null;
      const catalog = deps.registry.get(deps.sources.catalogAtom);
      if (!catalog.isReady) return null;

      let native = await readNative();
      if (isUnifiedPushNativeUnavailable(native)) return null;

      const labelMap = deps.registry.get(deps.sources.labelsAtom);
      const labelsObject: Record<string, string> = {};
      for (const id of enabledEnvironmentIds(catalog)) {
        const label = labelMap.get(id);
        if (label !== undefined && label.trim().length > 0) labelsObject[id] = label.trim();
      }
      const labelsJson = JSON.stringify(labelsObject);
      if (labelsJson !== lastLabelsJson && bridge.setEnvironmentLabels !== undefined) {
        lastLabelsJson = labelsJson;
        await bridge.setEnvironmentLabels(labelsObject).catch(() => undefined);
      }

      let stored = readStoredUnifiedPush(prefsResult.value);
      if (stored.unifiedPushNeedsLegacyReconcile === true) {
        const reconciled = reconcileMigratedUnifiedPushPreferences(stored, native);
        stored = { ...reconciled.next };
        await deps.updatePreferences(() => ({
          unifiedPushEnvironmentIds: reconciled.next.unifiedPushEnvironmentIds,
          unifiedPushBindings: reconciled.next.unifiedPushBindings,
          unifiedPushPendingUnregisters: reconciled.next.unifiedPushPendingUnregisters,
          unifiedPushNeedsLegacyReconcile: false,
        }));
      }

      const catalogIds = new Set(enabledEnvironmentIds(catalog));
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
        await deps.updatePreferences(() => stored);
      }

      const nativeEnvIds = new Set(native.registrations.map((reg) => reg.environmentId));
      const targetSet = new Set<string>(keptTargets);
      const hasExtraNative = [...nativeEnvIds].some((id) => !targetSet.has(id));
      const hasMissingTargets = [...targetSet].some((id) => !nativeEnvIds.has(id));
      const extraPruneKey = `${[...nativeEnvIds].sort().join(",")}=>${[...targetSet].sort().join(",")}`;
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
          await bridge.configure(keptTargets.length > 0, native.distributor ?? "", keptTargets),
        );
      }

      const connected = deps.registry.get(deps.sources.connectedEnvironmentIdsAtom);
      const connectedSet = new Set(connected);
      const liveUpdateIds = deps.registry.get(deps.sources.liveUpdateEnvironmentsAtom);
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
          await bridge.configure(true, native.distributor ?? "", keptTargets),
        );
      }

      return {
        targetEnvironmentIds: keptTargets,
        bindings: stored.unifiedPushBindings,
        pendingUnregisters: stored.unifiedPushPendingUnregisters,
        native,
        connectedEnvironmentIds: connectedSet,
        permittedEnvironmentIds: new Set(
          connected.filter((environmentId) =>
            deps.registry.get(deps.register.permissionAtom(environmentId)),
          ),
        ),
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
        await deps.updatePreferences((current) => ({
          unifiedPushBindings: dedupeUnifiedPushBindings([
            ...(current.unifiedPushBindings ?? []),
            binding,
          ]),
        }));
        const status = await settle(
          runAtomCommand(
            deps.registry,
            deps.register,
            { environmentId: action.environmentId, input: action.input },
            { reportFailure: false },
          ),
        );
        const freshPrefsResult = deps.registry.get(deps.sources.preferencesAtom);
        const freshPrefs = AsyncResult.isSuccess(freshPrefsResult)
          ? readStoredUnifiedPush(freshPrefsResult.value)
          : {
              unifiedPushEnvironmentIds: [],
              unifiedPushBindings: [],
              unifiedPushPendingUnregisters: [],
            };
        const freshNative = await readNative();
        const freshCatalog = new Set(
          enabledEnvironmentIds(deps.registry.get(deps.sources.catalogAtom)),
        );
        const freshReg = freshNative.registrations.find(
          (item) => item.environmentId === action.environmentId,
        );
        const stillCurrent =
          !isUnifiedPushNativeUnavailable(freshNative) &&
          freshNative.enabled &&
          freshCatalog.has(action.environmentId) &&
          freshPrefs.unifiedPushEnvironmentIds.includes(action.environmentId) &&
          freshReg?.instanceId === action.instanceId &&
          freshReg.deviceId === action.input.deviceId &&
          freshReg.revision === action.revision;
        if (!stillCurrent) {
          if (status.registered && freshReg?.deviceId !== action.input.deviceId) {
            await deps.updatePreferences((current) => ({
              unifiedPushBindings: (current.unifiedPushBindings ?? []).filter(
                (item) => !sameBinding(item, binding),
              ),
              unifiedPushPendingUnregisters: dedupeUnifiedPushBindings([
                ...(current.unifiedPushPendingUnregisters ?? []),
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
        await deps.updatePreferences((current) => ({
          unifiedPushBindings: dedupeUnifiedPushBindings([
            ...(current.unifiedPushBindings ?? []),
            binding,
          ]),
          unifiedPushPendingUnregisters: (current.unifiedPushPendingUnregisters ?? []).filter(
            (item) => !sameBinding(item, binding),
          ),
        }));
        patchGlobalStatus({ failure: null });
        patchEnvStatus(action.environmentId, {
          failure: null,
          syncedRevision: action.revision,
          syncedInstanceId: action.instanceId,
          syncedDeviceId: action.input.deviceId,
          syncedLiveUpdates: liveUpdates,
        });
      } else {
        await settle(
          runAtomCommand(
            deps.registry,
            deps.unregister,
            {
              environmentId: action.binding.environmentId,
              input: { deviceId: action.binding.deviceId },
            },
            { reportFailure: false },
          ),
        );
        await deps.updatePreferences((current) => ({
          unifiedPushBindings: (current.unifiedPushBindings ?? []).filter(
            (item) => !sameBinding(item, action.binding),
          ),
          unifiedPushPendingUnregisters: (current.unifiedPushPendingUnregisters ?? []).filter(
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
          patchEnvStatus(action.binding.environmentId, {
            failure: null,
            syncedRevision: null,
            syncedInstanceId: null,
            syncedDeviceId: null,
            syncedLiveUpdates: false,
          });
        } else {
          patchEnvStatus(action.binding.environmentId, { failure: null });
        }
        patchGlobalStatus({ failure: null });
      }
    },
    onFailure: (environmentId, error) => {
      if (environmentId === null) {
        patchGlobalStatus({ failure: error });
        return;
      }
      envStates.set(environmentId, { ...ensureEnvState(environmentId), force: false });
      patchEnvStatus(environmentId, { failure: error });
    },
  };

  const synchronizer = createUnifiedPushMultiSynchronizer(driver);
  const requestSync = (options?: {
    readonly forceEnvironmentId?: EnvironmentId;
  }): Promise<void> => {
    if (options?.forceEnvironmentId !== undefined) {
      envStates.set(options.forceEnvironmentId, {
        ...ensureEnvState(options.forceEnvironmentId),
        force: true,
      });
    }
    inFlight += 1;
    patchGlobalStatus({ pending: true });
    return synchronizer.requestSync().finally(() => {
      inFlight -= 1;
      if (inFlight === 0) patchGlobalStatus({ pending: false });
    });
  };
  const kick = () => {
    void requestSync().catch(() => undefined);
  };

  const unsubscribeForeground = deps.subscribeForeground(kick);
  const unsubscribeBridge = deps.bridge?.subscribe(kick);
  const unsubscribePreferences = deps.registry.subscribe(deps.sources.preferencesAtom, kick);
  const unsubscribeCatalog = deps.registry.subscribe(deps.sources.catalogAtom, kick);
  const unsubscribeLabels = deps.registry.subscribe(deps.sources.labelsAtom, kick);
  const unsubscribeConnections = deps.registry.subscribe(
    deps.sources.connectedEnvironmentIdsAtom,
    kick,
  );
  const unsubscribeCapabilities = deps.registry.subscribe(
    deps.sources.liveUpdateEnvironmentsAtom,
    kick,
  );
  kick();

  const session: UnifiedPushSyncSession = {
    requestSync,
    dispose: () => {
      synchronizer.dispose();
      unsubscribeForeground();
      unsubscribeBridge?.();
      unsubscribePreferences();
      unsubscribeCatalog();
      unsubscribeLabels();
      unsubscribeConnections();
      unsubscribeCapabilities();
      if (currentSession === session) currentSession = null;
    },
  };
  currentSession = session;
  return session;
}
