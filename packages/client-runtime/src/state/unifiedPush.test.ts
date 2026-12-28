import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import {
  createUnifiedPushSynchronizer,
  decodeUnifiedPushNativeState,
  planUnifiedPushSync,
  type UnifiedPushBinding,
  type UnifiedPushNativeState,
  type UnifiedPushSyncAction,
  type UnifiedPushSyncDriver,
  type UnifiedPushSyncInput,
  type UnifiedPushSynchronizer,
} from "./server.ts";

const ENVIRONMENT_A = EnvironmentId.make("environment-a");
const ENVIRONMENT_B = EnvironmentId.make("environment-b");
const DEVICE_ID = "0123456789abcdef0123456789abcdef";
const NEXT_DEVICE_ID = "fedcba9876543210fedcba9876543210";
const SECRET = "a".repeat(64);
const ENDPOINT = "https://ntfy.example.test/t3-device";
const BINDING_A: UnifiedPushBinding = { environmentId: ENVIRONMENT_A, deviceId: DEVICE_ID };
const WAIT_ENDPOINT: UnifiedPushSyncAction = { type: "wait", reason: "endpoint" };
const WAIT_ENVIRONMENT: UnifiedPushSyncAction = { type: "wait", reason: "environment" };
const REGISTER_A: UnifiedPushSyncAction = {
  type: "register",
  environmentId: ENVIRONMENT_A,
  input: { deviceId: DEVICE_ID, endpoint: ENDPOINT, secret: SECRET },
  revision: 1,
};
const UNSUPPORTED: UnifiedPushNativeState = {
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

type Executable = Extract<UnifiedPushSyncAction, { readonly type: "register" | "unregister" }>;

const nativeState = (overrides: Partial<UnifiedPushNativeState> = {}): UnifiedPushNativeState => ({
  enabled: true,
  phase: "ready",
  environmentId: ENVIRONMENT_A,
  deviceId: DEVICE_ID,
  endpoint: ENDPOINT,
  secret: SECRET,
  distributor: "ntfy",
  error: null,
  revision: 1,
  lastReceivedAt: null,
  liveUpdates: false,
  ...overrides,
});

const syncInput = (overrides: Partial<UnifiedPushSyncInput> = {}): UnifiedPushSyncInput => ({
  targetEnvironmentId: ENVIRONMENT_A,
  previousBinding: null,
  native: nativeState(),
  connectedEnvironmentIds: new Set([ENVIRONMENT_A, ENVIRONMENT_B]),
  permittedEnvironmentIds: new Set([ENVIRONMENT_A, ENVIRONMENT_B]),
  lastSyncedRevision: null,
  force: false,
  serverSupportsLiveUpdates: true,
  ...overrides,
});

const collectFailures = () => {
  const failures: unknown[] = [];
  return {
    failures,
    onFailure: (error: unknown) => {
      failures.push(error);
    },
  };
};

const failingFirstRegistration = () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const rpcError = new Error("rpc down");
  const { failures, onFailure } = collectFailures();
  const executed: Executable[] = [];
  const state: {
    binding: UnifiedPushBinding | null;
    syncedRevision: number | null;
    revision: number;
    reads: number;
  } = { binding: null, syncedRevision: null, revision: 1, reads: 0 };
  const driver: UnifiedPushSyncDriver = {
    read: async () => {
      state.reads += 1;
      return syncInput({
        previousBinding: state.binding,
        lastSyncedRevision: state.syncedRevision,
        native: nativeState({ revision: state.revision }),
      });
    },
    execute: async (action) => {
      executed.push(action);
      if (action.type !== "register") return;
      if (action.revision === 1) {
        started.resolve();
        await gate.promise;
      }
      state.binding = { environmentId: action.environmentId, deviceId: action.input.deviceId };
      state.syncedRevision = action.revision;
    },
    onFailure,
  };
  return {
    gate,
    started,
    rpcError,
    executed,
    failures,
    state,
    synchronizer: createUnifiedPushSynchronizer(driver),
  };
};

const gatedRead = () => ({
  started: Promise.withResolvers<void>(),
  gate: Promise.withResolvers<UnifiedPushSyncInput>(),
});

type GatedRead = ReturnType<typeof gatedRead>;

const gatedReader = () => {
  const attempts = [gatedRead(), gatedRead(), gatedRead(), gatedRead(), gatedRead()] as const;
  let reads = 0;
  return {
    attempts,
    readCount: () => reads,
    read: (): Promise<UnifiedPushSyncInput> => {
      const attempt = attempts[reads];
      reads += 1;
      if (attempt === undefined) throw new Error("no gated read left");
      attempt.started.resolve();
      return attempt.gate.promise;
    },
  };
};

const failWithPendingRequest = async (
  synchronizer: UnifiedPushSynchronizer,
  read: GatedRead,
  error: unknown,
) => {
  await read.started.promise;
  synchronizer.requestSync();
  read.gate.reject(error);
};

describe("decodeUnifiedPushNativeState", () => {
  it("round-trips a stored native state", () => {
    const ready = nativeState();
    expect(decodeUnifiedPushNativeState(JSON.stringify(ready))).toEqual(ready);
    const unavailable = nativeState({
      enabled: false,
      phase: "temporarily_unavailable",
      deviceId: null,
      endpoint: null,
      secret: null,
      error: "channel_blocked",
      revision: 7,
      lastReceivedAt: 1_769_000_000_000,
    });
    expect(decodeUnifiedPushNativeState(JSON.stringify(unavailable))).toEqual(unavailable);
  });

  it("reads a snapshot written before environments were tracked as bound to no environment", () => {
    const { environmentId: _tracked, ...legacy } = nativeState();
    const decoded = decodeUnifiedPushNativeState(JSON.stringify(legacy));

    expect(decoded).toEqual({ ...nativeState(), environmentId: null });
    const { liveUpdates: _untouched, ...preLiveUpdates } = nativeState();
    expect(decodeUnifiedPushNativeState(JSON.stringify(preLiveUpdates)).liveUpdates).toBe(false);
    expect(planUnifiedPushSync(syncInput({ native: decoded }))).toEqual(WAIT_ENVIRONMENT);
    expect(planUnifiedPushSync(syncInput({ native: decoded, force: true }))).toEqual(
      WAIT_ENVIRONMENT,
    );
  });

  it.each([
    "not json",
    "",
    "null",
    "[1,2]",
    ...[
      { enabled: "yes" },
      { enabled: 1 },
      { phase: "zombie" },
      { environmentId: 42 },
      { error: "exploded" },
      { revision: -1 },
      { revision: 1.5 },
      { revision: "3" },
      { lastReceivedAt: "soon" },
      { secret: 42 },
      { liveUpdates: "yes" },
    ].map((override) => JSON.stringify({ ...nativeState(), ...override })),
  ])("reads %j as unsupported", (raw) => {
    expect(decodeUnifiedPushNativeState(raw)).toEqual(UNSUPPORTED);
  });
});

describe("planUnifiedPushSync", () => {
  it("sends liveUpdates only when the phone opts in and the server advertises support", () => {
    const activitySubscriptionId = "a".repeat(32);
    const optedIn = syncInput({
      native: nativeState({ liveUpdates: true, activitySubscriptionId }),
    });
    expect(planUnifiedPushSync(optedIn)).toEqual({
      type: "register",
      environmentId: ENVIRONMENT_A,
      input: {
        deviceId: DEVICE_ID,
        endpoint: ENDPOINT,
        secret: SECRET,
        liveUpdates: true,
        activitySubscriptionId,
      },
      revision: 1,
    });
    expect(planUnifiedPushSync({ ...optedIn, serverSupportsLiveUpdates: false })).toEqual(
      REGISTER_A,
    );
    expect(
      planUnifiedPushSync({
        ...optedIn,
        native: nativeState({ liveUpdates: false, activitySubscriptionId }),
      }),
    ).toEqual({
      ...REGISTER_A,
      input: { deviceId: DEVICE_ID, endpoint: ENDPOINT, secret: SECRET, activitySubscriptionId },
    });
    const synced: UnifiedPushSyncInput = {
      ...optedIn,
      previousBinding: BINDING_A,
      lastSyncedRevision: optedIn.native.revision,
      lastSyncedLiveUpdates: false,
    };
    expect(planUnifiedPushSync(synced)).toEqual(planUnifiedPushSync(optedIn));
    expect(planUnifiedPushSync({ ...synced, lastSyncedLiveUpdates: true })).toEqual({
      type: "none",
    });
  });

  it("registers the selected environment only and leaves its input untouched", () => {
    const native = Object.freeze(nativeState({ environmentId: ENVIRONMENT_B }));
    const input = Object.freeze(syncInput({ targetEnvironmentId: ENVIRONMENT_B, native }));

    const action = planUnifiedPushSync(input);

    expect(action).toEqual({ ...REGISTER_A, environmentId: ENVIRONMENT_B });
    expect(native).toEqual(nativeState({ environmentId: ENVIRONMENT_B }));
  });

  it("never registers credentials that belong to another environment", () => {
    const switched = syncInput({ targetEnvironmentId: ENVIRONMENT_B, native: nativeState() });

    expect(planUnifiedPushSync({ ...switched, previousBinding: BINDING_A })).toEqual({
      type: "unregister",
      binding: BINDING_A,
    });
    expect(planUnifiedPushSync(switched)).toEqual(WAIT_ENVIRONMENT);
    expect(planUnifiedPushSync({ ...switched, force: true })).toEqual(WAIT_ENVIRONMENT);
    expect(
      planUnifiedPushSync({
        ...switched,
        previousBinding: BINDING_A,
        lastSyncedRevision: 1,
        force: true,
      }),
    ).toEqual({ type: "unregister", binding: BINDING_A });
  });

  it("unregisters the previous environment before registering a new target", () => {
    const input = syncInput({ targetEnvironmentId: ENVIRONMENT_B, previousBinding: BINDING_A });

    expect(planUnifiedPushSync(input)).toEqual({ type: "unregister", binding: BINDING_A });
    expect(
      planUnifiedPushSync({ ...input, connectedEnvironmentIds: new Set([ENVIRONMENT_B]) }),
    ).toEqual({ type: "wait", reason: "offline" });
    expect(
      planUnifiedPushSync({ ...input, permittedEnvironmentIds: new Set([ENVIRONMENT_B]) }),
    ).toEqual({ type: "wait", reason: "permission" });
  });

  it("unregisters a binding that another native device id or phase left behind", () => {
    expect(
      planUnifiedPushSync(
        syncInput({
          previousBinding: BINDING_A,
          native: nativeState({ deviceId: NEXT_DEVICE_ID }),
        }),
      ),
    ).toEqual({ type: "unregister", binding: BINDING_A });
    expect(
      planUnifiedPushSync(
        syncInput({ previousBinding: BINDING_A, native: nativeState({ phase: "unregistered" }) }),
      ),
    ).toEqual({ type: "unregister", binding: BINDING_A });
  });

  it("unregisters when native push is switched off", () => {
    const native = nativeState({ enabled: false, phase: "disabled" });

    expect(planUnifiedPushSync(syncInput({ previousBinding: BINDING_A, native }))).toEqual({
      type: "unregister",
      binding: BINDING_A,
    });
    expect(
      planUnifiedPushSync(
        syncInput({ previousBinding: BINDING_A, native, connectedEnvironmentIds: new Set() }),
      ),
    ).toEqual({ type: "wait", reason: "offline" });
    expect(planUnifiedPushSync(syncInput({ native }))).toEqual({ type: "none" });
  });

  it("skips an unchanged revision unless forced or the native state moved on", () => {
    const synced = syncInput({ previousBinding: BINDING_A, lastSyncedRevision: 1 });

    expect(planUnifiedPushSync(synced)).toEqual({ type: "none" });
    expect(planUnifiedPushSync({ ...synced, force: true })).toEqual(REGISTER_A);
    expect(planUnifiedPushSync({ ...synced, lastSyncedRevision: 0 })).toEqual(REGISTER_A);
    expect(
      planUnifiedPushSync({
        ...synced,
        native: nativeState({ revision: 2, endpoint: "https://ntfy.example.test/rotated" }),
      }),
    ).toEqual({
      ...REGISTER_A,
      input: { deviceId: DEVICE_ID, endpoint: "https://ntfy.example.test/rotated", secret: SECRET },
      revision: 2,
    });
  });

  it("registers again when the recorded binding is gone but the revision was synced", () => {
    expect(planUnifiedPushSync(syncInput({ lastSyncedRevision: 1 }))).toEqual(REGISTER_A);
  });

  it("waits while the target is unselected, offline or not permitted", () => {
    expect(planUnifiedPushSync(syncInput({ targetEnvironmentId: null }))).toEqual({
      type: "wait",
      reason: "environment",
    });
    expect(planUnifiedPushSync(syncInput({ connectedEnvironmentIds: new Set() }))).toEqual({
      type: "wait",
      reason: "offline",
    });
    expect(
      planUnifiedPushSync(
        syncInput({
          targetEnvironmentId: ENVIRONMENT_B,
          permittedEnvironmentIds: new Set([ENVIRONMENT_A]),
        }),
      ),
    ).toEqual({ type: "wait", reason: "permission" });
  });

  it("waits for a usable endpoint instead of registering what native has", () => {
    const waiting: Array<Partial<UnifiedPushNativeState>> = [
      { endpoint: null },
      { secret: null },
      { deviceId: null },
      { phase: "registering" },
      { phase: "temporarily_unavailable" },
      { phase: "error", error: "registration_failed" },
      { phase: "unregistered" },
      { phase: "unsupported" },
    ];
    for (const override of waiting) {
      expect(planUnifiedPushSync(syncInput({ native: nativeState(override) }))).toEqual(
        WAIT_ENDPOINT,
      );
    }
  });
});

describe("createUnifiedPushSynchronizer", () => {
  it("joins concurrent requests into one run that re-reads after its action", async () => {
    const pendingRead = Promise.withResolvers<UnifiedPushSyncInput>();
    const started = Promise.withResolvers<void>();
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let reads = 0;
    const driver: UnifiedPushSyncDriver = {
      read: () => {
        reads += 1;
        return reads === 1
          ? pendingRead.promise
          : Promise.resolve(syncInput({ previousBinding: BINDING_A, lastSyncedRevision: 1 }));
      },
      execute: async (action) => {
        executed.push(action);
        started.resolve();
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const first = synchronizer.requestSync();
    expect(reads).toBe(1);
    const second = synchronizer.requestSync();
    expect(second).toBe(first);
    pendingRead.resolve(syncInput());
    await started.promise;
    await first;

    expect(executed).toEqual([REGISTER_A]);
    expect(reads).toBe(2);
    expect(failures).toEqual([]);
  });

  it("plans again for a request that arrives while the current plan can only wait", async () => {
    const pendingRead = Promise.withResolvers<UnifiedPushSyncInput>();
    const started = Promise.withResolvers<void>();
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let binding: UnifiedPushBinding | null = null;
    let reads = 0;
    const driver: UnifiedPushSyncDriver = {
      read: () => {
        reads += 1;
        return reads === 1
          ? pendingRead.promise
          : Promise.resolve(syncInput({ previousBinding: binding }));
      },
      execute: async (action) => {
        executed.push(action);
        binding = BINDING_A;
        started.resolve();
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const first = synchronizer.requestSync();
    synchronizer.requestSync();
    pendingRead.resolve(syncInput({ connectedEnvironmentIds: new Set() }));
    await started.promise;
    await first;

    expect(reads).toBe(3);
    expect(executed).toEqual([REGISTER_A]);
    expect(failures).toEqual([]);
  });

  it("unregisters the old environment and registers the new one in one run", async () => {
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let binding: UnifiedPushBinding | null = BINDING_A;
    let syncedRevision: number | null = null;
    const driver: UnifiedPushSyncDriver = {
      read: async () =>
        syncInput({
          targetEnvironmentId: ENVIRONMENT_B,
          previousBinding: binding,
          lastSyncedRevision: syncedRevision,
          native: nativeState({ environmentId: ENVIRONMENT_B }),
        }),
      execute: async (action) => {
        executed.push(action);
        if (action.type === "unregister") {
          binding = null;
          syncedRevision = null;
          return;
        }
        binding = { environmentId: action.environmentId, deviceId: action.input.deviceId };
        syncedRevision = action.revision;
      },
      onFailure,
    };

    await createUnifiedPushSynchronizer(driver).requestSync();

    expect(executed).toEqual([
      { type: "unregister", binding: BINDING_A },
      { ...REGISTER_A, environmentId: ENVIRONMENT_B },
    ]);
    expect(failures).toEqual([]);
  });

  it("stops after unregistering instead of registering another environment's credentials", async () => {
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let binding: UnifiedPushBinding | null = BINDING_A;
    let reads = 0;
    const driver: UnifiedPushSyncDriver = {
      read: async () => {
        reads += 1;
        return syncInput({ targetEnvironmentId: ENVIRONMENT_B, previousBinding: binding });
      },
      execute: async (action) => {
        executed.push(action);
        binding = null;
      },
      onFailure,
    };

    await createUnifiedPushSynchronizer(driver).requestSync();

    expect(executed).toEqual([{ type: "unregister", binding: BINDING_A }]);
    expect(reads).toBe(2);
    expect(failures).toEqual([]);
  });

  it("stops after unregistering once native push is switched off", async () => {
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let binding: UnifiedPushBinding | null = BINDING_A;
    const driver: UnifiedPushSyncDriver = {
      read: async () =>
        syncInput({
          previousBinding: binding,
          native: nativeState({ enabled: false, phase: "disabled" }),
        }),
      execute: async (action) => {
        executed.push(action);
        binding = null;
      },
      onFailure,
    };

    await createUnifiedPushSynchronizer(driver).requestSync();

    expect(executed).toEqual([{ type: "unregister", binding: BINDING_A }]);
    expect(failures).toEqual([]);
  });

  it("stops instead of resending an action once the driver repeats its plan", async () => {
    const { failures, onFailure } = collectFailures();
    const repeated = [
      syncInput({ force: true }),
      syncInput({
        previousBinding: BINDING_A,
        native: nativeState({ enabled: false, phase: "disabled" }),
      }),
    ];
    for (const input of repeated) {
      let executed = 0;
      let reads = 0;
      const driver: UnifiedPushSyncDriver = {
        read: async () => {
          reads += 1;
          return input;
        },
        execute: async () => {
          executed += 1;
        },
        onFailure,
      };

      await createUnifiedPushSynchronizer(driver).requestSync();

      expect(executed).toBe(1);
      expect(reads).toBe(2);
    }
    expect(failures).toEqual([]);
  });

  it("reports a failed step once and retries only on the next request", async () => {
    const readError = new Error("storage locked");
    const rpcError = new Error("rpc down");
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let binding: UnifiedPushBinding | null = null;
    let syncedRevision: number | null = null;
    let reads = 0;
    let readFails = true;
    let executeFails = true;
    const driver: UnifiedPushSyncDriver = {
      read: async () => {
        reads += 1;
        if (readFails) throw readError;
        return syncInput({ previousBinding: binding, lastSyncedRevision: syncedRevision });
      },
      execute: async (action) => {
        executed.push(action);
        if (executeFails) throw rpcError;
        if (action.type !== "register") return;
        binding = { environmentId: action.environmentId, deviceId: action.input.deviceId };
        syncedRevision = action.revision;
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    await expect(synchronizer.requestSync()).resolves.toBeUndefined();
    expect(failures).toEqual([readError]);
    expect(executed).toEqual([]);

    readFails = false;
    await expect(synchronizer.requestSync()).resolves.toBeUndefined();
    expect(failures).toEqual([readError, rpcError]);
    expect(executed).toHaveLength(1);
    expect(reads).toBe(2);

    executeFails = false;
    await synchronizer.requestSync();
    expect(failures).toHaveLength(2);
    expect(executed).toHaveLength(2);
    expect(binding).toEqual(BINDING_A);
  });

  it("plans again after a failed action when a request arrived while it was in flight", async () => {
    const run = failingFirstRegistration();
    const pending = run.synchronizer.requestSync();
    await run.started.promise;
    run.synchronizer.requestSync();
    run.state.revision = 2;
    run.gate.reject(run.rpcError);

    await expect(pending).resolves.toBeUndefined();

    expect(run.failures).toEqual([run.rpcError]);
    expect(run.executed).toEqual([REGISTER_A, { ...REGISTER_A, revision: 2 }]);
    expect(run.state.reads).toBe(3);
    expect(run.state.binding).toEqual(BINDING_A);
  });

  it("stops when the plan after a failed action repeats that action", async () => {
    const run = failingFirstRegistration();
    const pending = run.synchronizer.requestSync();
    await run.started.promise;
    run.synchronizer.requestSync();
    run.gate.reject(run.rpcError);

    await expect(pending).resolves.toBeUndefined();

    expect(run.failures).toEqual([run.rpcError]);
    expect(run.executed).toEqual([REGISTER_A]);
    expect(run.state.reads).toBe(2);
  });

  it("reads again after a failed read when a request arrived while it was pending", async () => {
    const pendingRead = Promise.withResolvers<UnifiedPushSyncInput>();
    const started = Promise.withResolvers<void>();
    const readError = new Error("storage locked");
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let binding: UnifiedPushBinding | null = BINDING_A;
    let reads = 0;
    let enabled = true;
    const driver: UnifiedPushSyncDriver = {
      read: () => {
        reads += 1;
        if (reads === 1) {
          started.resolve();
          return pendingRead.promise;
        }
        return Promise.resolve(
          syncInput({
            previousBinding: binding,
            lastSyncedRevision: 1,
            native: enabled ? nativeState() : nativeState({ enabled: false, phase: "disabled" }),
          }),
        );
      },
      execute: async (action) => {
        executed.push(action);
        binding = null;
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const run = synchronizer.requestSync();
    await started.promise;
    synchronizer.requestSync();
    enabled = false;
    pendingRead.reject(readError);

    await expect(run).resolves.toBeUndefined();

    expect(failures).toEqual([readError]);
    expect(reads).toBe(3);
    expect(executed).toEqual([{ type: "unregister", binding: BINDING_A }]);
  });

  it("does not read again after a failed read when no request is pending", async () => {
    const readError = new Error("storage locked");
    const { failures, onFailure } = collectFailures();
    let reads = 0;
    const driver: UnifiedPushSyncDriver = {
      read: async () => {
        reads += 1;
        throw readError;
      },
      execute: async () => {},
      onFailure,
    };

    await expect(createUnifiedPushSynchronizer(driver).requestSync()).resolves.toBeUndefined();

    expect(reads).toBe(1);
    expect(failures).toEqual([readError]);
  });

  it("stops after three consecutive failed reads even while requests keep arriving", async () => {
    const readError = new Error("storage locked");
    const reader = gatedReader();
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    const driver: UnifiedPushSyncDriver = {
      read: reader.read,
      execute: async (action) => {
        executed.push(action);
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const [first, second, third, fourth, fifth] = reader.attempts;
    const run = synchronizer.requestSync();
    for (const read of [first, second, third]) {
      await failWithPendingRequest(synchronizer, read, readError);
    }

    await expect(run).resolves.toBeUndefined();

    expect(reader.readCount()).toBe(3);
    expect(failures).toEqual([readError, readError, readError]);

    fourth.gate.resolve(syncInput());
    fifth.gate.resolve(syncInput({ previousBinding: BINDING_A, lastSyncedRevision: 1 }));
    await synchronizer.requestSync();

    expect(reader.readCount()).toBe(5);
    expect(failures).toHaveLength(3);
    expect(executed).toEqual([REGISTER_A]);
  });

  it("counts read retries per consecutive failures, not per run", async () => {
    const readError = new Error("storage locked");
    const reader = gatedReader();
    const { failures, onFailure } = collectFailures();
    const driver: UnifiedPushSyncDriver = { read: reader.read, execute: async () => {}, onFailure };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const [first, second, third, fourth, fifth] = reader.attempts;
    const run = synchronizer.requestSync();
    await failWithPendingRequest(synchronizer, first, readError);
    await second.started.promise;
    synchronizer.requestSync();
    second.gate.resolve(syncInput({ connectedEnvironmentIds: new Set() }));
    await failWithPendingRequest(synchronizer, third, readError);
    await failWithPendingRequest(synchronizer, fourth, readError);
    await failWithPendingRequest(synchronizer, fifth, readError);

    await expect(run).resolves.toBeUndefined();

    expect(reader.readCount()).toBe(5);
    expect(failures).toEqual([readError, readError, readError, readError]);
  });

  it("starts no action after dispose", async () => {
    const pendingRead = Promise.withResolvers<UnifiedPushSyncInput>();
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let reads = 0;
    const driver: UnifiedPushSyncDriver = {
      read: () => {
        reads += 1;
        return pendingRead.promise;
      },
      execute: async (action) => {
        executed.push(action);
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const pending = synchronizer.requestSync();
    synchronizer.dispose();
    synchronizer.dispose();
    pendingRead.resolve(syncInput());
    await pending;
    await synchronizer.requestSync();

    expect(reads).toBe(1);
    expect(executed).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("finishes the action in flight at dispose without planning another", async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const { failures, onFailure } = collectFailures();
    const executed: Executable[] = [];
    let reads = 0;
    const driver: UnifiedPushSyncDriver = {
      read: async () => {
        reads += 1;
        return syncInput();
      },
      execute: async (action) => {
        executed.push(action);
        started.resolve();
        await gate.promise;
      },
      onFailure,
    };
    const synchronizer = createUnifiedPushSynchronizer(driver);

    const pending = synchronizer.requestSync();
    await started.promise;
    synchronizer.dispose();
    gate.resolve();
    await pending;
    await synchronizer.requestSync();

    expect(reads).toBe(1);
    expect(executed).toEqual([REGISTER_A]);
    expect(failures).toEqual([]);
  });
});
