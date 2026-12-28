import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UnifiedPushDeviceInput,
  UnifiedPushRegisterInput,
  UnifiedPushStatus,
} from "@t3tools/contracts/rpc";
import {
  createUnifiedPushSynchronizer,
  decodeUnifiedPushNativeState,
  type UnifiedPushBinding,
  type UnifiedPushNativeState,
  type UnifiedPushSyncDriver,
} from "@t3tools/client-runtime/state/server";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { Preferences } from "../../persistence/mobile-preferences";

/** What a platform or build without UnifiedPush reports, in the shared decoder's shape. */
export const UNSUPPORTED_UNIFIED_PUSH_STATE: UnifiedPushNativeState = {
  enabled: false,
  phase: "unsupported",
  environmentId: null,
  deviceId: null,
  endpoint: null,
  secret: null,
  distributor: null,
  error: "unsupported",
  revision: 0,
  lastReceivedAt: null,
  liveUpdates: false,
};

/** The Expo module's UnifiedPush functions; absent on a native build that predates them. */
export interface UnifiedPushNativeModule {
  getUnifiedPushState?(): Promise<string>;
  enableUnifiedPush?(
    scheme: string,
    environmentId: string,
    distributorPackage: string,
  ): Promise<string>;
  disableUnifiedPush?(): Promise<string>;
  setUnifiedPushLiveUpdates?(enabled: boolean): Promise<string>;
  refreshUnifiedPush?(): Promise<string>;
  getUnifiedPushDistributors?(): Promise<string[]>;
  addListener?(eventName: string, listener: () => void): { remove(): void };
}

/** Each call returns the state as a JSON string. It carries the secret, so callers decode and never show it. */
export interface UnifiedPushNativeBridge {
  readonly getState: () => Promise<string>;
  readonly enable: (environmentId: string, distributorPackage: string) => Promise<string>;
  readonly disable: () => Promise<string>;
  readonly setLiveUpdates?: (enabled: boolean) => Promise<string>;
  readonly refresh: () => Promise<string>;
  readonly distributors: () => Promise<string[]>;
  readonly subscribe: (listener: () => void) => () => void;
}

type UnifiedPushModule = UnifiedPushNativeModule &
  Required<
    Pick<
      UnifiedPushNativeModule,
      "getUnifiedPushState" | "enableUnifiedPush" | "disableUnifiedPush" | "refreshUnifiedPush"
    >
  >;

function hasUnifiedPush(module: UnifiedPushNativeModule): module is UnifiedPushModule {
  return (
    typeof module.getUnifiedPushState === "function" &&
    typeof module.enableUnifiedPush === "function" &&
    typeof module.disableUnifiedPush === "function" &&
    typeof module.refreshUnifiedPush === "function"
  );
}

/** Null without a module that has every UnifiedPush function. The app scheme opens deep links. */
export function createUnifiedPushNativeBridge(
  module: UnifiedPushNativeModule | null,
  scheme: string,
): UnifiedPushNativeBridge | null {
  if (module === null || !hasUnifiedPush(module)) return null;
  const setLiveUpdates = module.setUnifiedPushLiveUpdates?.bind(module);
  return {
    ...(setLiveUpdates === undefined ? {} : { setLiveUpdates }),
    getState: () => module.getUnifiedPushState(),
    enable: (environmentId, distributorPackage) =>
      module.enableUnifiedPush(scheme, environmentId, distributorPackage),
    disable: () => module.disableUnifiedPush(),
    refresh: () => module.refreshUnifiedPush(),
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

export interface UnifiedPushSyncDependencies {
  /** Null where the platform or native build has no UnifiedPush. */
  readonly bridge: UnifiedPushNativeBridge | null;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly register: UnifiedPushRegisterCommand;
  readonly unregister: UnifiedPushUnregisterCommand;
  /** Where the chosen environment, the confirmed binding and the online servers are read. */
  readonly sources: {
    readonly preferencesAtom: Atom.Atom<AsyncResult.AsyncResult<Preferences, unknown>>;
    readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
    readonly liveUpdateEnvironmentsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
  };
  /** Rejects unless the binding is durably saved; a rejection leaves the server's work unconfirmed. */
  readonly saveBinding: (binding: UnifiedPushBinding | null) => Promise<void>;
  /** Calls back when the app returns to the foreground; returns the unsubscribe. */
  readonly subscribeForeground: (onActive: () => void) => () => void;
}

export interface UnifiedPushSyncSession {
  /** `force` registers again even when nothing changed, as after a manual refresh. */
  readonly requestSync: (options?: { readonly force?: boolean }) => Promise<void>;
  readonly dispose: () => void;
}

/** What the settings show about the server catching up with the phone. */
export interface UnifiedPushSyncStatus {
  /** The error of the last failed sync; the server is behind until it clears. */
  readonly failure: unknown | null;
  /** A sync is running, so a registration or a removal may still be on its way. */
  readonly pending: boolean;
  /** The native revision the server last confirmed, or null once it confirmed a removal. */
  readonly syncedRevision: number | null;
}

export const IDLE_UNIFIED_PUSH_SYNC_STATUS: UnifiedPushSyncStatus = {
  failure: null,
  pending: false,
  syncedRevision: null,
};

type Executable = Parameters<UnifiedPushSyncDriver["execute"]>[0];

const readPreferences = (result: AsyncResult.AsyncResult<Preferences, unknown>): Preferences =>
  AsyncResult.isSuccess(result) ? result.value : ({} satisfies Preferences);

async function settle(result: Promise<AtomCommandResult<UnifiedPushStatus, unknown>>) {
  const settled = await result;
  if (AsyncResult.isFailure(settled)) throw squashAtomCommandFailure(settled);
  return settled.value;
}

let currentSession: UnifiedPushSyncSession | null = null;
let syncStatus: UnifiedPushSyncStatus = IDLE_UNIFIED_PUSH_SYNC_STATUS;
const syncStatusListeners = new Set<() => void>();

/** Asks the installed sync to run now; `force` registers again after a manual refresh. */
export function requestUnifiedPushSync(options?: { readonly force?: boolean }): Promise<void> {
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

function publishSyncStatus(patch: Partial<UnifiedPushSyncStatus>): void {
  // Only an absent key keeps its value: null is itself the message that a failure cleared.
  const failure = patch.failure === undefined ? syncStatus.failure : patch.failure;
  const pending = patch.pending === undefined ? syncStatus.pending : patch.pending;
  const syncedRevision =
    patch.syncedRevision === undefined ? syncStatus.syncedRevision : patch.syncedRevision;
  if (
    failure === syncStatus.failure &&
    pending === syncStatus.pending &&
    syncedRevision === syncStatus.syncedRevision
  ) {
    return;
  }
  syncStatus = { failure, pending, syncedRevision };
  for (const listener of syncStatusListeners) listener();
}

/**
 * Keeps the server's device registration equal to the native one. Every trigger asks the shared
 * planner what is owed; nothing is sent until the server is reachable and this client may
 * configure it, so turning UnifiedPush off on the phone never waits for the server.
 */
export function startUnifiedPushSync(deps: UnifiedPushSyncDependencies): UnifiedPushSyncSession {
  // Null after a launch, so the first sync confirms the saved registration once.
  let lastSyncedRevision: number | null = null;
  let lastSyncedLiveUpdates = false;
  let force = false;
  let switchRequestedFor: EnvironmentId | null = null;
  let inFlight = 0;

  const readNative = async (): Promise<UnifiedPushNativeState> =>
    deps.bridge === null
      ? UNSUPPORTED_UNIFIED_PUSH_STATE
      : decodeUnifiedPushNativeState(await deps.bridge.getState());

  /**
   * The secret native holds was issued for the environment it registered with, so it may only
   * be sent there. A registration still on another environment starts over on the target
   * before the planner sees it; the previous server is dropped from the binding after that.
   */
  const alignNativeEnvironment = async (
    target: EnvironmentId | null,
    native: UnifiedPushNativeState,
  ): Promise<UnifiedPushNativeState> => {
    if (native.environmentId === target) {
      switchRequestedFor = null;
      return native;
    }
    if (deps.bridge === null || target === null || !native.enabled) return native;
    // One request per target: the connector reports how it went as a state change.
    if (switchRequestedFor === target) return native;
    switchRequestedFor = target;
    try {
      return decodeUnifiedPushNativeState(
        await deps.bridge.enable(target, native.distributor ?? ""),
      );
    } catch (error) {
      switchRequestedFor = null;
      throw error;
    }
  };

  publishSyncStatus({ failure: null, pending: false, syncedRevision: null });
  const driver: UnifiedPushSyncDriver = {
    read: async () => {
      const registry = deps.registry;
      const preferences = readPreferences(registry.get(deps.sources.preferencesAtom));
      const target = preferences.unifiedPushEnvironmentId ?? null;
      const connected = registry.get(deps.sources.connectedEnvironmentIdsAtom);
      const native = await alignNativeEnvironment(target, await readNative());
      return {
        targetEnvironmentId: target,
        previousBinding: preferences.unifiedPushBinding ?? null,
        native,
        connectedEnvironmentIds: new Set(connected),
        permittedEnvironmentIds: new Set(
          connected.filter((environmentId) =>
            registry.get(deps.register.permissionAtom(environmentId)),
          ),
        ),
        lastSyncedRevision,
        lastSyncedLiveUpdates,
        serverSupportsLiveUpdates:
          target !== null && registry.get(deps.sources.liveUpdateEnvironmentsAtom).has(target),
        force,
      };
    },
    execute: async (action: Executable) => {
      if (action.type === "register") {
        // The binding goes on disk before the server is asked, so a registration that exists
        // remotely can always be found and removed here. A save that fails sends nothing, and
        // a server that then refuses leaves the record in place for the next sync to settle.
        await deps.saveBinding({
          environmentId: action.environmentId,
          deviceId: action.input.deviceId,
        });
        const status = await settle(
          runAtomCommand(
            deps.registry,
            deps.register,
            { environmentId: action.environmentId, input: action.input },
            { reportFailure: false },
          ),
        );
        if (
          !status.registered ||
          (action.input.liveUpdates === true && status.liveUpdates !== true)
        ) {
          throw new Error(`UnifiedPush registration was not kept (${action.environmentId})`);
        }
        lastSyncedRevision = action.revision;
        lastSyncedLiveUpdates = status.liveUpdates === true;
        publishSyncStatus({ syncedRevision: action.revision });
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
        await deps.saveBinding(null);
        lastSyncedRevision = null;
        lastSyncedLiveUpdates = false;
        publishSyncStatus({ syncedRevision: null });
      }
      force = false;
      publishSyncStatus({ failure: null });
    },
    onFailure: (error: unknown) => publishSyncStatus({ failure: error }),
  };
  const synchronizer = createUnifiedPushSynchronizer(driver);
  const requestSync = (options?: { readonly force?: boolean }): Promise<void> => {
    if (options?.force) force = true;
    inFlight += 1;
    publishSyncStatus({ pending: true });
    return synchronizer.requestSync().finally(() => {
      inFlight -= 1;
      if (inFlight === 0) publishSyncStatus({ pending: false });
    });
  };
  // Triggers have no caller to report to; the status already carries the failure.
  const kick = () => {
    void requestSync().catch(() => undefined);
  };

  const unsubscribeForeground = deps.subscribeForeground(kick);
  const unsubscribeBridge = deps.bridge?.subscribe(kick);
  const unsubscribePreferences = deps.registry.subscribe(deps.sources.preferencesAtom, kick);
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
      unsubscribeConnections();
      unsubscribeCapabilities();
      if (currentSession === session) currentSession = null;
    },
  };
  currentSession = session;
  return session;
}
