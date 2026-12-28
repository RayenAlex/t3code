import {
  createUnifiedPushSynchronizer,
  decodeUnifiedPushNativeState,
  unifiedPushLiveUpdateEnvironmentIds,
  type UnifiedPushBinding,
  type UnifiedPushNativeState,
  type UnifiedPushSyncAction,
  type UnifiedPushSyncDriver,
  type UnifiedPushSyncInput,
} from "@t3tools/client-runtime/state/server";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  enableUnifiedPush(
    scheme: string,
    environmentId: string,
    distributorPackage: string,
  ): Promise<string>;
  disableUnifiedPush(): Promise<string>;
  setUnifiedPushLiveUpdates?(enabled: boolean): Promise<string>;
  refreshUnifiedPush(): Promise<string>;
  getUnifiedPushDistributors(): Promise<string[]>;
  setUnifiedPushStateListener(listener: (() => void) | undefined): void;
}

export interface UnifiedPushNativeBridge {
  readonly getState: () => Promise<string>;
  readonly enable: (environmentId: EnvironmentId, distributorPackage: string) => Promise<string>;
  readonly disable: () => Promise<string>;
  readonly setLiveUpdates: (enabled: boolean) => Promise<string>;
  readonly refresh: () => Promise<string>;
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
      return host === undefined ? withoutHost() : host.getUnifiedPushState();
    },
    enable: (environmentId, distributorPackage) => {
      const host = options.host();
      return host === undefined
        ? withoutHost()
        : host.enableUnifiedPush(options.scheme(), environmentId, distributorPackage);
    },
    disable: () => {
      const host = options.host();
      return host === undefined ? withoutHost() : host.disableUnifiedPush();
    },
    setLiveUpdates: (enabled) =>
      options.host()?.setUnifiedPushLiveUpdates?.(enabled) ?? withoutHost(),
    refresh: () => {
      const host = options.host();
      return host === undefined ? withoutHost() : host.refreshUnifiedPush();
    },
    distributors: async () => options.host()?.getUnifiedPushDistributors() ?? [],
    subscribe: (listener) => {
      listeners.add(listener);
      const host = options.host();
      if (host !== undefined && listeners.size === 1) {
        host.setUnifiedPushStateListener(() => {
          const snapshot = Array.from(listeners);
          for (const each of snapshot) {
            if (listeners.has(each)) each();
          }
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) options.host()?.setUnifiedPushStateListener(undefined);
      };
    },
  };
}

export type StoredUnifiedPushRegistration = Pick<
  Preferences,
  "unifiedPushEnvironmentId" | "unifiedPushBinding"
>;
export type UnifiedPushRegistrationUpdate = (
  current: StoredUnifiedPushRegistration,
) => StoredUnifiedPushRegistration;

const pick = (preferences: Preferences): StoredUnifiedPushRegistration => ({
  unifiedPushEnvironmentId: preferences.unifiedPushEnvironmentId,
  unifiedPushBinding: preferences.unifiedPushBinding,
});

export interface UnifiedPushRegistrationStore {
  /** The saved target and binding; throws while the saved preferences cannot be read. */
  readonly read: () => StoredUnifiedPushRegistration;
  /** Saves through an update that sees the saved preferences as they are when its turn comes. */
  readonly update: (update: UnifiedPushRegistrationUpdate) => Promise<void>;
}

export function createUnifiedPushRegistrationStore(deps: {
  /** Reads the saved preferences again; `false` while they stay unreadable. */
  readonly ensureLoaded: () => boolean;
  readonly preferences: () => Preferences;
  readonly save: (update: PreferencesUpdate) => Promise<void>;
}): UnifiedPushRegistrationStore {
  return {
    read: () => {
      if (!deps.ensureLoaded()) throw new Error("The saved preferences could not be read.");
      return pick(deps.preferences());
    },
    update: (update) => deps.save((current) => ({ ...current, ...update(pick(current)) })),
  };
}

export const unifiedPushNativeStateAtom = Atom.make<UnifiedPushNativeState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:unified-push-native-state"),
);

export type UnifiedPushSyncOutcome =
  | { readonly type: "registered"; readonly revision: number }
  | { readonly type: "unregistered" }
  | { readonly type: "failed"; readonly error: unknown };

export interface UnifiedPushSyncState {
  readonly running: boolean;
  /** The native revision whose credentials the target server last accepted. */
  readonly syncedRevision: number | null;
  readonly failure: unknown;
}

const IDLE_SYNC_STATE: UnifiedPushSyncState = {
  running: false,
  syncedRevision: null,
  failure: null,
};

export const unifiedPushSyncStateAtom = Atom.make<UnifiedPushSyncState>(IDLE_SYNC_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:unified-push-sync-state"),
);

export interface UnifiedPushSyncDependencies {
  readonly native: UnifiedPushNativeBridge;
  readonly registration: UnifiedPushRegistrationStore;
  readonly connectedEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly hasSettingsWrite: (environmentId: EnvironmentId) => boolean;
  readonly serverSupportsLiveUpdates: (environmentId: EnvironmentId) => boolean;
  readonly register: (
    environmentId: EnvironmentId,
    input: UnifiedPushRegisterInput,
  ) => Promise<UnifiedPushStatus>;
  readonly unregister: (environmentId: EnvironmentId, deviceId: string) => Promise<void>;
  readonly onSyncSettled: (outcome: UnifiedPushSyncOutcome) => void;
}

export interface UnifiedPushDriver extends UnifiedPushSyncDriver {
  readonly forceNextSync: () => void;
}

export function createUnifiedPushDriver(deps: UnifiedPushSyncDependencies): UnifiedPushDriver {
  let force = false;
  let lastSyncedRevision: number | null = null;
  let lastSyncedLiveUpdates = false;
  return {
    forceNextSync: () => {
      force = true;
    },
    read: async (): Promise<UnifiedPushSyncInput> => {
      const connected = deps.connectedEnvironmentIds();
      const { unifiedPushEnvironmentId: target, unifiedPushBinding: previousBinding } =
        deps.registration.read();
      let native = decodeUnifiedPushNativeState(await deps.native.getState());
      if (native.enabled && target !== null && native.environmentId !== target) {
        native = decodeUnifiedPushNativeState(
          await deps.native.enable(target, native.distributor ?? ""),
        );
      }
      return {
        targetEnvironmentId: target,
        previousBinding,
        native,
        connectedEnvironmentIds: new Set(connected),
        permittedEnvironmentIds: new Set(connected.filter((id) => deps.hasSettingsWrite(id))),
        lastSyncedRevision,
        lastSyncedLiveUpdates,
        serverSupportsLiveUpdates: target !== null && deps.serverSupportsLiveUpdates(target),
        force,
      };
    },
    execute: async (
      action: Extract<UnifiedPushSyncAction, { readonly type: "register" | "unregister" }>,
    ) => {
      try {
        if (action.type === "register") {
          const binding: UnifiedPushBinding = {
            environmentId: action.environmentId,
            deviceId: action.input.deviceId,
          };
          await deps.registration.update((current) => ({
            ...current,
            unifiedPushBinding: binding,
          }));
          const status = await deps.register(action.environmentId, action.input);
          if (
            !status.registered ||
            (action.input.liveUpdates === true && status.liveUpdates !== true)
          ) {
            throw new Error(`UnifiedPush registration was not kept (${action.environmentId})`);
          }
          lastSyncedRevision = action.revision;
          lastSyncedLiveUpdates = status.liveUpdates === true;
          deps.onSyncSettled({ type: "registered", revision: action.revision });
        } else {
          await deps.unregister(action.binding.environmentId, action.binding.deviceId);
          await deps.registration.update((current) =>
            current.unifiedPushBinding?.environmentId === action.binding.environmentId &&
            current.unifiedPushBinding.deviceId === action.binding.deviceId
              ? { ...current, unifiedPushBinding: null }
              : current,
          );
          lastSyncedRevision = null;
          lastSyncedLiveUpdates = false;
          deps.onSyncSettled({ type: "unregistered" });
        }
      } finally {
        force = false;
      }
    },
    onFailure: (error) => {
      deps.onSyncSettled({ type: "failed", error });
    },
  };
}

function settled<A>(result: AtomCommandResult<A, unknown>): A {
  if (result._tag === "Failure") throw Cause.squash(result.cause);
  return result.value;
}

async function readNativeState(bridge: UnifiedPushNativeBridge): Promise<UnifiedPushNativeState> {
  const state = decodeUnifiedPushNativeState(await bridge.getState());
  appAtomRegistry.set(unifiedPushNativeStateAtom, state);
  return state;
}

function registrationKey(preferences: Preferences): string {
  return JSON.stringify([preferences.unifiedPushEnvironmentId, preferences.unifiedPushBinding]);
}

function applySyncOutcome(
  current: UnifiedPushSyncState,
  outcome: UnifiedPushSyncOutcome,
): UnifiedPushSyncState {
  if (outcome.type === "failed") return { ...current, failure: outcome.error };
  if (outcome.type === "registered") {
    return { ...current, failure: null, syncedRevision: outcome.revision };
  }
  return { ...current, failure: null, syncedRevision: null };
}

export interface UnifiedPushRuntime {
  readonly bridge: UnifiedPushNativeBridge;
  readonly registration: UnifiedPushRegistrationStore;
  readonly requestSync: () => Promise<void>;
  readonly forceNextSync: () => void;
}

export function createUnifiedPushActions(runtime: UnifiedPushRuntime) {
  return {
    setTarget: async (environmentId: EnvironmentId): Promise<void> => {
      await runtime.registration.update((current) => ({
        ...current,
        unifiedPushEnvironmentId: environmentId,
      }));
      await runtime.requestSync();
    },
    enable: async (environmentId: EnvironmentId, distributorPackage: string): Promise<void> => {
      await runtime.registration.update((current) => ({
        ...current,
        unifiedPushEnvironmentId: environmentId,
      }));
      await runtime.bridge.enable(environmentId, distributorPackage);
      await runtime.requestSync();
    },
    disable: async (): Promise<void> => {
      await runtime.bridge.disable();
      await runtime.requestSync();
    },
    setLiveUpdates: async (enabled: boolean): Promise<void> => {
      const state = decodeUnifiedPushNativeState(await runtime.bridge.setLiveUpdates(enabled));
      if (state.phase === "unsupported") throw new Error("UnifiedPush Live Updates unavailable");
      await runtime.requestSync();
    },
    setDistributor: async (distributorPackage: string): Promise<void> => {
      const native = decodeUnifiedPushNativeState(await runtime.bridge.getState());
      const target = runtime.registration.read().unifiedPushEnvironmentId;
      if (!native.enabled || target === null) return;
      await runtime.bridge.enable(target, distributorPackage);
      await runtime.requestSync();
    },
    reregister: async (): Promise<void> => {
      await runtime.bridge.refresh();
      runtime.forceNextSync();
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
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly liveUpdateEnvironmentsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
  readonly onAppStateChange: (listener: (state: string) => void) => () => void;
  readonly status: (environmentId: EnvironmentId, deviceId: string) => Promise<UnifiedPushStatus>;
  readonly test: (environmentId: EnvironmentId, deviceId: string) => Promise<UnifiedPushStatus>;
}

let production: Promise<Production> | null = null;

const loadProduction = (): Promise<Production> => (production ??= createProduction());

async function createProduction(): Promise<Production> {
  const [native, core, signals, server, threadList, preferences] = await Promise.all([
    import("../../platform/native.ts"),
    import("nitro-ui-core"),
    import("../../platform/deviceSignals.ts"),
    import("../../state/server.ts"),
    import("../../state/threadList.ts"),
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
  const driver = createUnifiedPushDriver({
    native: bridge,
    registration: store,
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
    onSyncSettled: (outcome) =>
      setSyncState(applySyncOutcome(appAtomRegistry.get(unifiedPushSyncStateAtom), outcome)),
  });
  const synchronizer = createUnifiedPushSynchronizer(driver);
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
      requestSync,
      forceNextSync: driver.forceNextSync,
    }),
    requestSync,
    registrationKeyAtom: Atom.map(preferences.preferencesAtom, registrationKey),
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

export function refreshUnifiedPushNativeState(): Promise<UnifiedPushNativeState> {
  return loadProduction().then((app) => readNativeState(app.bridge));
}

export function readUnifiedPushDistributors(): Promise<ReadonlyArray<string>> {
  return loadProduction().then((app) => app.bridge.distributors());
}

export function setUnifiedPushTarget(environmentId: EnvironmentId): Promise<void> {
  return loadProduction().then((app) => app.actions.setTarget(environmentId));
}

export function enableUnifiedPush(
  environmentId: EnvironmentId,
  distributorPackage: string,
): Promise<void> {
  return loadProduction().then((app) => app.actions.enable(environmentId, distributorPackage));
}

export function disableUnifiedPush(): Promise<void> {
  return loadProduction().then((app) => app.actions.disable());
}

export function setUnifiedPushLiveUpdates(enabled: boolean): Promise<void> {
  return loadProduction().then((app) => app.actions.setLiveUpdates(enabled));
}

export function setUnifiedPushDistributor(distributorPackage: string): Promise<void> {
  return loadProduction().then((app) => app.actions.setDistributor(distributorPackage));
}

export function reregisterUnifiedPush(): Promise<void> {
  return loadProduction().then((app) => app.actions.reregister());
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
