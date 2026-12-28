import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UnifiedPushError, type UnifiedPushStatus } from "@t3tools/contracts/rpc";
import type {
  UnifiedPushBinding,
  UnifiedPushNativeState,
} from "@t3tools/client-runtime/state/server";
import { describe, expect, it } from "@effect/vitest";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import { selectUnifiedPushServer } from "../settings/unifiedPushSettingsLogic";
import {
  createUnifiedPushNativeBridge,
  getUnifiedPushSyncStatus,
  startUnifiedPushSync,
  UNSUPPORTED_UNIFIED_PUSH_STATE,
  type UnifiedPushNativeBridge,
  type UnifiedPushNativeModule,
  type UnifiedPushRegisterCommand,
  type UnifiedPushSyncSession,
  type UnifiedPushUnregisterCommand,
} from "./unifiedPushRegistration";

const ENVIRONMENT_A = EnvironmentId.make("environment-a");
const ENVIRONMENT_B = EnvironmentId.make("environment-b");
const ENVIRONMENT_C = EnvironmentId.make("environment-c");
const DEVICE_ID = "0123456789abcdef".repeat(2);
const SECRET_A = "0123456789abcdef".repeat(4);
const SECRET_B = "b".repeat(64);
const SECRET_C = "c".repeat(64);
const DISTRIBUTOR = "io.heckel.ntfy";
const ENDPOINT = "https://ntfy.example.test/t3-device";
const REGISTERED: UnifiedPushStatus = {
  registered: true,
  registeredAt: "2026-12-27T00:00:00.000Z",
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastHttpStatus: null,
};

const nativeState = (overrides: Partial<UnifiedPushNativeState> = {}): UnifiedPushNativeState => ({
  enabled: true,
  phase: "ready",
  environmentId: ENVIRONMENT_A,
  deviceId: DEVICE_ID,
  endpoint: ENDPOINT,
  secret: SECRET_A,
  distributor: DISTRIBUTOR,
  error: null,
  revision: 1,
  lastReceivedAt: null,
  liveUpdates: false,
  ...overrides,
});

const TURNED_OFF = nativeState({ enabled: false, phase: "disabled", secret: null, endpoint: null });
const secretFor = (environmentId: string): string =>
  ({ [ENVIRONMENT_A]: SECRET_A, [ENVIRONMENT_B]: SECRET_B, [ENVIRONMENT_C]: SECRET_C })[
    environmentId
  ] ?? "d".repeat(64);

type PreferencesAtom = Atom.Atom<AsyncResult.AsyncResult<Preferences, unknown>>;
type ConnectedAtom = Atom.Atom<ReadonlyArray<EnvironmentId>>;
type RegisterInput = Parameters<UnifiedPushRegisterCommand["run"]>[1];
/** The server's answer: a status, or the error it refused with. */
type AnswerRegister = (
  registry: AtomRegistry.AtomRegistry,
  input: RegisterInput,
) => Effect.Effect<UnifiedPushStatus, UnifiedPushError>;
type RegisterRun = ReturnType<typeof vi.fn<UnifiedPushRegisterCommand["run"]>>;
type UnregisterRun = ReturnType<typeof vi.fn<UnifiedPushUnregisterCommand["run"]>>;

const secretLabel = (secret: string): string =>
  secret === SECRET_A ? "A" : secret === SECRET_B ? "B" : "C";

function makeRegistry() {
  const values = new Map<unknown, unknown>();
  const listeners = new Map<unknown, Set<() => void>>();
  const registry = {
    get: (atom: unknown) => values.get(atom),
    subscribe: (atom: unknown, listener: () => void) => {
      const set = listeners.get(atom) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(atom, set);
      return () => {
        set.delete(listener);
      };
    },
  } as unknown as AtomRegistry.AtomRegistry;
  return {
    registry,
    set: (atom: unknown, value: unknown) => {
      values.set(atom, value);
    },
    emit: (atom: unknown) => {
      for (const listener of listeners.get(atom) ?? []) listener();
    },
    listenersOf: (atom: unknown) => listeners.get(atom)?.size ?? 0,
  };
}

interface Harness {
  readonly registry: ReturnType<typeof makeRegistry>;
  readonly preferencesAtom: PreferencesAtom;
  readonly connectedEnvironmentIdsAtom: ConnectedAtom;
  readonly session: UnifiedPushSyncSession;
  readonly runRegister: RegisterRun;
  readonly runUnregister: UnregisterRun;
  readonly preferences: () => Preferences;
  readonly disableNative: () => Promise<string>;
  readonly enableNative: (environmentId: string, distributorPackage: string) => Promise<string>;
  readonly unsubscribeNative: ReturnType<typeof vi.fn<() => void>>;
  readonly nativeSnapshot: () => UnifiedPushNativeState | null;
  readonly setNative: (state: UnifiedPushNativeState) => void;
  readonly nativeChanged: () => void;
  readonly foreground: () => void;
  readonly failSaves: (failing: boolean) => void;
  readonly events: string[];
}

async function start(options: {
  /** `legacy` is a snapshot from before environments were tracked. */
  readonly native?: UnifiedPushNativeState | "unreadable" | "legacy";
  readonly target?: EnvironmentId | null;
  readonly binding?: UnifiedPushBinding | null;
  readonly connected?: readonly EnvironmentId[];
  readonly permitted?: readonly EnvironmentId[];
  readonly registerRun?: AnswerRegister;
  readonly bridge?: UnifiedPushNativeBridge | null;
  readonly enableFails?: boolean;
  readonly savesFail?: boolean;
  readonly registerFails?: boolean;
}): Promise<Harness> {
  const registry = makeRegistry();
  const events: string[] = [];
  const initial: Preferences = {
    unifiedPushEnvironmentId: options.target ?? null,
    unifiedPushBinding: options.binding ?? null,
  };
  const preferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences, unknown>>(
    AsyncResult.success(initial),
  );
  const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
  const liveUpdateEnvironmentsAtom = Atom.make(new Set<EnvironmentId>());
  registry.set(liveUpdateEnvironmentsAtom, new Set<EnvironmentId>());
  const permissionAtoms = new Map<EnvironmentId, Atom.Atom<boolean>>();
  const permissionAtom = (environmentId: EnvironmentId | null) => {
    if (environmentId === null) return Atom.make(false);
    let atom = permissionAtoms.get(environmentId);
    if (atom === undefined) {
      atom = Atom.make(false);
      permissionAtoms.set(environmentId, atom);
    }
    return atom;
  };
  for (const environmentId of options.permitted ?? []) {
    registry.set(permissionAtom(environmentId), true);
  }
  const refusing = options.registerFails
    ? new UnifiedPushError({ code: "network_error", message: "server unreachable" })
    : null;
  const answerRegister: AnswerRegister =
    options.registerRun ??
    (() => (refusing === null ? Effect.succeed(REGISTERED) : Effect.fail(refusing)));
  // Every attempt is on the record, whatever the server then answered.
  const runRegister = vi.fn<UnifiedPushRegisterCommand["run"]>((registry, input) => {
    events.push(`register:${input.environmentId}:${secretLabel(input.input.secret)}`);
    return answerRegister(registry, input);
  });
  const runUnregister = vi.fn<UnifiedPushUnregisterCommand["run"]>((_registry, input) => {
    events.push(`unregister:${input.environmentId}`);
    return Effect.succeed({ ...REGISTERED, registered: false });
  });
  const register: UnifiedPushRegisterCommand = {
    label: "unifiedPush.register",
    run: runRegister,
    permissionAtom,
  };
  const unregister: UnifiedPushUnregisterCommand = {
    label: "unifiedPush.unregister",
    run: runUnregister,
  };

  const readPreferences = (): Preferences => {
    const result = registry.registry.get(preferencesAtom);
    return result !== undefined && AsyncResult.isSuccess(result) ? result.value : initial;
  };
  registry.set(preferencesAtom, AsyncResult.success(readPreferences()));
  registry.set(connectedEnvironmentIdsAtom, options.connected ?? []);

  let current: UnifiedPushNativeState | "unreadable" =
    options.native === "unreadable"
      ? "unreadable"
      : options.native && typeof options.native === "object"
        ? options.native
        : nativeState();
  const legacy = options.native === "legacy";
  const stateJson = () => {
    if (current === "unreadable") return "{not json";
    return JSON.stringify(legacy ? { ...current, environmentId: undefined } : current);
  };
  let nativeListener: (() => void) | null = null;
  let foregroundListener: (() => void) | null = null;
  let savesFail = options.savesFail ?? false;
  const unsubscribeNative = vi.fn(() => {
    nativeListener = null;
  });
  const bridge: UnifiedPushNativeBridge = {
    getState: () => Promise.resolve(stateJson()),
    enable: (environmentId, distributorPackage) => {
      events.push(`enable:${environmentId}`);
      if (options.enableFails) return Promise.reject(new Error("native enable failed"));
      const previous = current === "unreadable" ? nativeState() : current;
      setNative({
        ...previous,
        enabled: true,
        phase: "registering",
        environmentId,
        secret: secretFor(environmentId),
        endpoint: null,
        distributor: distributorPackage || previous.distributor || DISTRIBUTOR,
        revision: previous.revision + 1,
      });
      nativeListener?.();
      return Promise.resolve(stateJson());
    },
    disable: () => {
      setNative(TURNED_OFF);
      nativeListener?.();
      return Promise.resolve(stateJson());
    },
    refresh: () => Promise.resolve(stateJson()),
    distributors: () => Promise.resolve([DISTRIBUTOR]),
    subscribe: (listener: () => void) => {
      nativeListener = listener;
      return unsubscribeNative;
    },
  };
  const saveBinding = vi.fn(async (binding: UnifiedPushBinding | null) => {
    if (savesFail) {
      events.push("save:failed");
      throw new Error("preferences unavailable");
    }
    events.push(`save:${binding === null ? "null" : binding.environmentId}`);
    registry.set(
      preferencesAtom,
      AsyncResult.success({ ...readPreferences(), unifiedPushBinding: binding }),
    );
  });
  const session = startUnifiedPushSync({
    bridge: options.bridge === undefined ? bridge : options.bridge,
    registry: registry.registry,
    register,
    unregister,
    sources: {
      preferencesAtom,
      connectedEnvironmentIdsAtom,
      liveUpdateEnvironmentsAtom,
    },
    saveBinding,
    subscribeForeground: (onActive) => {
      foregroundListener = onActive;
      return () => {
        foregroundListener = null;
      };
    },
  });
  await session.requestSync();

  function setNative(state: UnifiedPushNativeState) {
    current = state;
  }

  return {
    registry,
    preferencesAtom,
    connectedEnvironmentIdsAtom,
    session,
    runRegister,
    runUnregister,
    preferences: readPreferences,
    disableNative: bridge.disable,
    enableNative: bridge.enable,
    unsubscribeNative,
    nativeSnapshot: () => (current === "unreadable" ? null : current),
    setNative,
    nativeChanged: () => nativeListener?.(),
    foreground: () => foregroundListener?.(),
    failSaves: (failing: boolean) => {
      savesFail = failing;
    },
    events,
  };
}

/** Waits for the cycle an event started; the shared synchronizer coalesces the rest. */
const settleSync = (harness: Harness) => harness.session.requestSync();
const inputsOf = (run: RegisterRun | UnregisterRun) => run.mock.calls.map((call) => call[1]);

function switchTarget(harness: Harness, environmentId: EnvironmentId) {
  harness.registry.set(
    harness.preferencesAtom,
    AsyncResult.success({
      ...harness.preferences(),
      unifiedPushEnvironmentId: environmentId,
    } satisfies Preferences),
  );
  harness.registry.emit(harness.preferencesAtom);
  return settleSync(harness);
}

/** The distributor answers the pending registration with an endpoint for the current secret. */
async function endpointArrives(harness: Harness) {
  const current = harness.nativeSnapshot();
  if (current === null) throw new Error("no native registration to answer");
  harness.setNative({ ...current, phase: "ready", endpoint: ENDPOINT });
  harness.nativeChanged();
  await settleSync(harness);
}

describe("UnifiedPush native bridge", () => {
  it("is null without a module that has every UnifiedPush function", () => {
    const olderBuild = {
      getUnifiedPushState: () => Promise.resolve("{}"),
      disableUnifiedPush: () => Promise.resolve("{}"),
    };

    expect(createUnifiedPushNativeBridge(null, "t3code-test")).toBeNull();
    expect(
      createUnifiedPushNativeBridge(olderBuild satisfies UnifiedPushNativeModule, "t3code-test"),
    ).toBeNull();
    expect(UNSUPPORTED_UNIFIED_PUSH_STATE).toEqual({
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
    });
  });

  it("fills in the app scheme and tolerates a module without a distributor list", async () => {
    const remove = vi.fn();
    const module = {
      getUnifiedPushState: vi.fn(() => Promise.resolve("{}")),
      enableUnifiedPush: vi.fn(() => Promise.resolve("{}")),
      disableUnifiedPush: vi.fn(() => Promise.resolve("{}")),
      refreshUnifiedPush: vi.fn(() => Promise.resolve("{}")),
      addListener: vi.fn(() => ({ remove })),
    };
    const bridge = createUnifiedPushNativeBridge(module, "t3code-test");
    if (bridge === null) throw new Error("expected a bridge");

    await bridge.enable("environment-a", "");
    const listener = vi.fn();
    const unsubscribe = bridge.subscribe(listener);

    expect(module.enableUnifiedPush).toHaveBeenCalledWith("t3code-test", "environment-a", "");
    expect(module.addListener).toHaveBeenCalledWith("onUnifiedPushStateChanged", listener);
    expect(await bridge.distributors()).toEqual([]);
    unsubscribe();
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("UnifiedPush sync", () => {
  it("registers the ready registration with the selected environment only", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });

    expect(harness.runRegister).toHaveBeenCalledOnce();
    expect(inputsOf(harness.runRegister)).toEqual([
      {
        environmentId: ENVIRONMENT_A,
        input: { deviceId: DEVICE_ID, endpoint: ENDPOINT, secret: SECRET_A },
      },
    ]);
    expect(harness.runUnregister).not.toHaveBeenCalled();
    expect(harness.preferences().unifiedPushBinding).toEqual({
      environmentId: ENVIRONMENT_A,
      deviceId: DEVICE_ID,
    });
    expect(getUnifiedPushSyncStatus().syncedRevision).toBe(1);
    // On record before the server is asked, so whatever it then does can be undone from here.
    expect(harness.events).toEqual(["save:environment-a", "register:environment-a:A"]);

    await settleSync(harness);

    expect(harness.runRegister).toHaveBeenCalledOnce();
  });

  it("waits while the server is offline or not permitted, then registers once it is", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A],
    });
    expect(harness.runRegister).not.toHaveBeenCalled();
    expect(getUnifiedPushSyncStatus().failure).toBeNull();

    harness.registry.set(harness.connectedEnvironmentIdsAtom, [ENVIRONMENT_A]);
    harness.registry.emit(harness.connectedEnvironmentIdsAtom);
    await settleSync(harness);
    expect(harness.runRegister).toHaveBeenCalledOnce();

    // The same registration read again is owed nothing.
    harness.nativeChanged();
    await settleSync(harness);
    expect(harness.runRegister).toHaveBeenCalledOnce();

    harness.setNative(nativeState({ revision: 2, endpoint: `${ENDPOINT}/next` }));
    harness.nativeChanged();
    await settleSync(harness);
    expect(harness.runRegister).toHaveBeenCalledTimes(2);
    expect(inputsOf(harness.runRegister)[1]).toEqual({
      environmentId: ENVIRONMENT_A,
      input: { deviceId: DEVICE_ID, endpoint: `${ENDPOINT}/next`, secret: SECRET_A },
    });
  });

  it("waits for permission before contacting that server", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [],
    });

    expect(harness.runRegister).not.toHaveBeenCalled();
  });

  it("waits for an endpoint before registering", async () => {
    const harness = await start({
      native: nativeState({ phase: "registering", endpoint: null }),
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    expect(harness.runRegister).not.toHaveBeenCalled();

    await endpointArrives(harness);

    expect(harness.runRegister).toHaveBeenCalledOnce();
  });

  it("a launch confirms the saved registration once", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });

    expect(harness.runRegister).toHaveBeenCalledOnce();
    await settleSync(harness);
    expect(harness.runRegister).toHaveBeenCalledOnce();
    expect(harness.runUnregister).not.toHaveBeenCalled();
  });

  it("turning it off removes the device from the server as soon as the server is reachable", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    harness.runRegister.mockClear();

    await harness.disableNative();
    await settleSync(harness);

    expect(harness.runRegister).not.toHaveBeenCalled();
    expect(inputsOf(harness.runUnregister)).toEqual([
      { environmentId: ENVIRONMENT_A, input: { deviceId: DEVICE_ID } },
    ]);
    expect(harness.preferences().unifiedPushBinding).toBeNull();
    expect(getUnifiedPushSyncStatus().syncedRevision).toBeNull();
  });

  it("turning it off never waits for an offline server, which is told once back online", async () => {
    const harness = await start({
      native: TURNED_OFF,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [],
      permitted: [ENVIRONMENT_A],
    });

    await harness.disableNative();
    await settleSync(harness);
    expect(harness.runUnregister).not.toHaveBeenCalled();
    expect(getUnifiedPushSyncStatus().failure).toBeNull();
    expect(harness.preferences().unifiedPushBinding).toEqual({
      environmentId: ENVIRONMENT_A,
      deviceId: DEVICE_ID,
    });

    harness.registry.set(harness.connectedEnvironmentIdsAtom, [ENVIRONMENT_A]);
    harness.registry.emit(harness.connectedEnvironmentIdsAtom);
    await settleSync(harness);

    expect(harness.runUnregister).toHaveBeenCalledOnce();
    expect(harness.preferences().unifiedPushBinding).toBeNull();
  });

  it("a return to the foreground retries what the server still owes", async () => {
    const harness = await start({
      native: TURNED_OFF,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [],
      permitted: [ENVIRONMENT_A],
    });
    harness.registry.set(harness.connectedEnvironmentIdsAtom, [ENVIRONMENT_A]);

    harness.foreground();
    await settleSync(harness);

    expect(harness.runUnregister).toHaveBeenCalledOnce();
  });

  it("switching servers drops the old one first and only ever sends the new one its own secret", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });
    harness.events.length = 0;
    harness.runRegister.mockClear();

    await switchTarget(harness, ENVIRONMENT_B);

    // The registration moved to B before the planner saw it, so A's secret was never offered to B.
    expect(harness.events).toEqual([
      "enable:environment-b",
      "unregister:environment-a",
      "save:null",
    ]);
    expect(harness.runRegister).not.toHaveBeenCalled();
    expect(harness.nativeSnapshot()?.environmentId).toBe(ENVIRONMENT_B);

    await endpointArrives(harness);

    expect(harness.events).toEqual([
      "enable:environment-b",
      "unregister:environment-a",
      "save:null",
      "save:environment-b",
      "register:environment-b:B",
    ]);
    expect(harness.preferences().unifiedPushBinding).toEqual({
      environmentId: ENVIRONMENT_B,
      deviceId: DEVICE_ID,
    });
  });

  it("an interrupted switch still ends on the new server with that server's own secret", async () => {
    // A was removed and the choice saved, but the process ended before native moved.
    const harness = await start({
      native: nativeState(),
      target: ENVIRONMENT_B,
      binding: null,
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });

    expect(harness.events).toEqual(["enable:environment-b"]);
    expect(harness.runRegister).not.toHaveBeenCalled();

    await endpointArrives(harness);

    expect(harness.events).toEqual([
      "enable:environment-b",
      "save:environment-b",
      "register:environment-b:B",
    ]);
    expect(harness.runUnregister).not.toHaveBeenCalled();
  });

  it("a registration that cannot move never offers the previous server's secret either", async () => {
    const harness = await start({
      target: ENVIRONMENT_B,
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
      enableFails: true,
    });
    await settleSync(harness);

    expect(harness.runRegister).not.toHaveBeenCalled();
    expect(getUnifiedPushSyncStatus().failure).toEqual(expect.any(Error));
  });

  it("two quick switches end on the last server, with nothing sent in between", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A, ENVIRONMENT_B, ENVIRONMENT_C],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B, ENVIRONMENT_C],
    });
    harness.events.length = 0;

    await switchTarget(harness, ENVIRONMENT_B);
    await switchTarget(harness, ENVIRONMENT_C);
    await endpointArrives(harness);

    expect(harness.events).toEqual([
      "enable:environment-b",
      "unregister:environment-a",
      "save:null",
      "enable:environment-c",
      "save:environment-c",
      "register:environment-c:C",
    ]);
  });

  it("switching while the previous server is offline waits for it before registering", async () => {
    const harness = await start({
      target: ENVIRONMENT_B,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });

    expect(harness.events).toEqual(["enable:environment-b"]);
    await endpointArrives(harness);
    expect(harness.runRegister).not.toHaveBeenCalled();

    harness.registry.set(harness.connectedEnvironmentIdsAtom, [ENVIRONMENT_A, ENVIRONMENT_B]);
    harness.registry.emit(harness.connectedEnvironmentIdsAtom);
    await settleSync(harness);

    expect(harness.events).toEqual([
      "enable:environment-b",
      "unregister:environment-a",
      "save:null",
      "save:environment-b",
      "register:environment-b:B",
    ]);
  });

  it("a snapshot without an environment never hands over its credentials, however often it is read", async () => {
    const harness = await start({
      native: "legacy",
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    await settleSync(harness);
    harness.nativeChanged();
    await settleSync(harness);

    expect(harness.runRegister).not.toHaveBeenCalled();
    // One request to move, then the connector's own report is what may change the picture.
    expect(harness.events).toEqual(["enable:environment-a"]);
  });

  it("a refused registration is reported and retried on the next sync", async () => {
    const refusal = new UnifiedPushError({ code: "invalid_endpoint", message: "blocked" });
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
      registerRun: () => Effect.fail(refusal),
    });

    expect(getUnifiedPushSyncStatus().failure).toBe(refusal);
    expect(getUnifiedPushSyncStatus().syncedRevision).toBeNull();

    await settleSync(harness);

    expect(harness.runRegister).toHaveBeenCalledTimes(2);
  });

  it("a registration the server did not keep is a failure, not a synced binding", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
      registerRun: () => Effect.succeed({ ...REGISTERED, registered: false }),
    });

    expect(getUnifiedPushSyncStatus().failure).toEqual(expect.any(Error));
    expect(getUnifiedPushSyncStatus().syncedRevision).toBeNull();
    // Still on record: the server may be asked again, or told to forget this device.
    expect(harness.events).toEqual(["save:environment-a", "register:environment-a:A"]);
  });

  it("a forced sync registers again although nothing changed", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    harness.runRegister.mockClear();

    await harness.session.requestSync({ force: true });

    expect(harness.runRegister).toHaveBeenCalledOnce();
    expect(getUnifiedPushSyncStatus().failure).toBeNull();
  });

  it("a binding that cannot be saved sends nothing to the server", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
      savesFail: true,
    });

    expect(harness.events).toEqual(["save:failed"]);
    expect(harness.runRegister).not.toHaveBeenCalled();
    expect(getUnifiedPushSyncStatus().failure).toEqual(expect.any(Error));
    expect(getUnifiedPushSyncStatus().syncedRevision).toBeNull();
    expect(harness.preferences().unifiedPushBinding).toBeNull();

    await settleSync(harness);

    expect(harness.runRegister).not.toHaveBeenCalled();
  });

  it("a registration the server never confirmed stays on record, so turning off still removes it", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
      registerFails: true,
    });
    expect(harness.events).toEqual(["save:environment-a", "register:environment-a:A"]);
    expect(harness.preferences().unifiedPushBinding).toEqual({
      environmentId: ENVIRONMENT_A,
      deviceId: DEVICE_ID,
    });
    harness.events.length = 0;

    await harness.disableNative();
    await settleSync(harness);

    expect(harness.events).toEqual(["unregister:environment-a", "save:null"]);
    expect(harness.preferences().unifiedPushBinding).toBeNull();
  });

  it("a registration the server never confirmed stays on record, so switching removes the old server first", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
      registerFails: true,
    });
    harness.events.length = 0;

    await switchTarget(harness, ENVIRONMENT_B);
    await endpointArrives(harness);

    expect(harness.events).toEqual([
      "enable:environment-b",
      "unregister:environment-a",
      "save:null",
      "save:environment-b",
      "register:environment-b:B",
    ]);
  });

  it("a launch with a saved binding registers again when on, and removes it when off", async () => {
    // Both launches start with nothing confirmed, as after the process ended mid-registration.
    const on = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    expect(on.events).toEqual(["save:environment-a", "register:environment-a:A"]);
    expect(getUnifiedPushSyncStatus().syncedRevision).toBe(1);

    const off = await start({
      native: TURNED_OFF,
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    expect(off.events).toEqual(["unregister:environment-a", "save:null"]);
    expect(off.preferences().unifiedPushBinding).toBeNull();
  });

  it("after a restart a registration the server took is still removed, and a switch leaves nothing behind", async () => {
    // The first launch registered A; the process then ended before it confirmed the revision.
    const first = await start({
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });
    expect(first.events).toEqual(["save:environment-a", "register:environment-a:A"]);

    const restarted = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });
    restarted.events.length = 0;

    await restarted.disableNative();
    await settleSync(restarted);
    // Off, the choice alone moves nothing; turning on for B is the settings' own call.
    await switchTarget(restarted, ENVIRONMENT_B);
    await restarted.enableNative(ENVIRONMENT_B, DISTRIBUTOR);
    await endpointArrives(restarted);

    expect(restarted.events).toEqual([
      "unregister:environment-a",
      "save:null",
      "enable:environment-b",
      "save:environment-b",
      "register:environment-b:B",
    ]);
  });

  it("the settings' server switch asks native for the move exactly once", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });
    harness.events.length = 0;

    const switched = await selectUnifiedPushServer(ENVIRONMENT_B, {
      saveTarget: async (environmentId) => {
        await switchTarget(harness, environmentId);
        return true;
      },
    });
    await endpointArrives(harness);

    expect(switched).toBe(true);
    expect(harness.events).toEqual([
      "enable:environment-b",
      "unregister:environment-a",
      "save:null",
      "save:environment-b",
      "register:environment-b:B",
    ]);
    expect(harness.events.filter((event) => event.startsWith("enable:"))).toEqual([
      "enable:environment-b",
    ]);
  });

  it("a server choice that cannot be saved moves nothing", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A, ENVIRONMENT_B],
      permitted: [ENVIRONMENT_A, ENVIRONMENT_B],
    });
    harness.events.length = 0;
    const requestSync = vi.fn(() => Promise.resolve());

    const switched = await selectUnifiedPushServer(ENVIRONMENT_B, {
      saveTarget: async () => false,
      requestSync,
    });
    await settleSync(harness);

    expect(switched).toBe(false);
    expect(requestSync).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
    expect(harness.preferences().unifiedPushEnvironmentId).toBe(ENVIRONMENT_A);
  });

  it("a removal whose binding cannot be saved stays owed to the server", async () => {
    const harness = await start({
      target: ENVIRONMENT_A,
      binding: { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID },
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    expect(getUnifiedPushSyncStatus().syncedRevision).toBe(1);
    harness.failSaves(true);
    harness.events.length = 0;

    await harness.disableNative();
    await settleSync(harness);

    expect(harness.events).toEqual(["unregister:environment-a", "save:failed"]);
    expect(getUnifiedPushSyncStatus().failure).toEqual(expect.any(Error));
    expect(getUnifiedPushSyncStatus().syncedRevision).toBe(1);
    expect(harness.preferences().unifiedPushBinding).toEqual({
      environmentId: ENVIRONMENT_A,
      deviceId: DEVICE_ID,
    });

    harness.failSaves(false);
    await settleSync(harness);

    expect(harness.runUnregister).toHaveBeenCalledTimes(2);
    expect(harness.preferences().unifiedPushBinding).toBeNull();
    expect(getUnifiedPushSyncStatus().syncedRevision).toBeNull();
  });

  it("an unsupported or unreadable native state never reaches the server", async () => {
    const unsupported = await start({
      bridge: null,
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });
    const unreadable = await start({
      native: "unreadable",
      target: ENVIRONMENT_A,
      connected: [ENVIRONMENT_A],
      permitted: [ENVIRONMENT_A],
    });

    for (const harness of [unsupported, unreadable]) {
      expect(harness.runRegister).not.toHaveBeenCalled();
      expect(harness.runUnregister).not.toHaveBeenCalled();
      expect(getUnifiedPushSyncStatus().failure).toBeNull();
      expect(harness.events).not.toContain("save:null");
    }
  });

  it("the status says while a sync is on its way, and not after", async () => {
    const harness = await start({ target: ENVIRONMENT_A, connected: [ENVIRONMENT_A] });
    expect(getUnifiedPushSyncStatus().pending).toBe(false);

    const sync = harness.session.requestSync();
    expect(getUnifiedPushSyncStatus().pending).toBe(true);
    await sync;

    expect(getUnifiedPushSyncStatus().pending).toBe(false);
  });

  it("dispose removes every trigger", async () => {
    const harness = await start({ target: ENVIRONMENT_A, connected: [ENVIRONMENT_A] });
    expect(harness.registry.listenersOf(harness.preferencesAtom)).toBe(1);
    expect(harness.registry.listenersOf(harness.connectedEnvironmentIdsAtom)).toBe(1);

    harness.session.dispose();

    expect(harness.registry.listenersOf(harness.preferencesAtom)).toBe(0);
    expect(harness.registry.listenersOf(harness.connectedEnvironmentIdsAtom)).toBe(0);
    expect(harness.unsubscribeNative).toHaveBeenCalledOnce();
    expect(harness.foreground()).toBeUndefined();
  });
});
