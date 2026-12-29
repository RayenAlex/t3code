import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedPushRegisterInput } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";

import {
  createUnifiedPushMultiSynchronizer,
  decodeUnifiedPushNativeState,
  isUnifiedPushNativeUnavailable,
  migrateUnifiedPushPreferences,
  moveUnifiedPushBindingsToPending,
  planUnifiedPushEnvironmentSync,
  reconcileMigratedUnifiedPushPreferences,
  type UnifiedPushBinding,
  type UnifiedPushEnvSyncState,
  type UnifiedPushExecutableAction,
  type UnifiedPushMultiSyncInput,
  type UnifiedPushNativeRegistrationV2,
  type UnifiedPushNativeStateV2,
} from "./unifiedPush.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_C = EnvironmentId.make("env-c");
const ENV_D = EnvironmentId.make("env-d");

const DEV_A = "a".repeat(32);
const DEV_B = "b".repeat(32);
const DEV_C = "c".repeat(32);
const DEV_D = "d".repeat(32);
const SECRET_A = "1".repeat(64);
const SECRET_B = "2".repeat(64);
const SECRET_C = "3".repeat(64);
const SECRET_D = "4".repeat(64);
const SUB_A = "5".repeat(32);
const SUB_B = "6".repeat(32);

const makeReg = (
  overrides: Partial<UnifiedPushNativeRegistrationV2> & {
    readonly environmentId: EnvironmentId;
    readonly deviceId: string;
  },
): UnifiedPushNativeRegistrationV2 => ({
  instanceId: `t3-${overrides.environmentId}-0000000000000001`,
  phase: "ready",
  endpoint: `https://ntfy.example.test/${overrides.environmentId}`,
  secret: SECRET_A,
  activitySubscriptionId: SUB_A,
  revision: 1,
  lastReceivedAt: null,
  error: null,
  ...overrides,
});

const makeNative = (
  overrides: Partial<UnifiedPushNativeStateV2> = {},
): UnifiedPushNativeStateV2 => ({
  version: 2,
  enabled: true,
  liveUpdates: false,
  distributor: "io.heckel.ntfy",
  scheme: "t3code",
  revision: 1,
  error: null,
  registrations: [],
  ...overrides,
});

const makeInput = (
  overrides: Partial<UnifiedPushMultiSyncInput> = {},
): UnifiedPushMultiSyncInput => ({
  targetEnvironmentIds: [],
  bindings: [],
  pendingUnregisters: [],
  native: makeNative(),
  connectedEnvironmentIds: new Set([ENV_A, ENV_B, ENV_C, ENV_D]),
  permittedEnvironmentIds: new Set([ENV_A, ENV_B, ENV_C, ENV_D]),
  liveUpdateEnvironmentIds: new Set(),
  catalogEnvironmentIds: new Set([ENV_A, ENV_B, ENV_C, ENV_D]),
  envStates: new Map<EnvironmentId, UnifiedPushEnvSyncState>(),
  ...overrides,
});

describe("decodeUnifiedPushNativeState", () => {
  it("decodes v2 snapshots verbatim", () => {
    const raw = JSON.stringify(
      makeNative({
        liveUpdates: true,
        registrations: [
          makeReg({ environmentId: ENV_A, deviceId: DEV_A, needsActivityRefresh: true }),
        ],
      }),
    );
    const decoded = decodeUnifiedPushNativeState(raw);
    expect(isUnifiedPushNativeUnavailable(decoded)).toBe(false);
    expect(decoded.version).toBe(2);
    expect(decoded.liveUpdates).toBe(true);
    expect(decoded.registrations).toHaveLength(1);
    expect(decoded.registrations[0]?.needsActivityRefresh).toBe(true);
  });

  it("maps malformed JSON or unknown versions to unavailable without enabling unregister", () => {
    for (const raw of [
      "",
      "{not-json",
      JSON.stringify({ version: 3, enabled: false, registrations: [] }),
      JSON.stringify({ version: 1, enabled: false }),
      JSON.stringify({ version: 2, enabled: true, registrations: [{ bad: true }] }),
    ]) {
      const decoded = decodeUnifiedPushNativeState(raw);
      expect(isUnifiedPushNativeUnavailable(decoded)).toBe(true);
      expect(decoded.enabled).toBe(false);
      expect(decoded.registrations).toEqual([]);
    }
  });

  it("upgrades valid legacy v1 snapshots as instance 'default'", () => {
    const legacy = JSON.stringify({
      enabled: true,
      phase: "ready",
      environmentId: ENV_A,
      deviceId: DEV_A,
      endpoint: "https://ntfy.example.test/legacy",
      secret: SECRET_A,
      distributor: "io.heckel.ntfy",
      error: null,
      revision: 4,
      lastReceivedAt: 1234,
      liveUpdates: true,
      activitySubscriptionId: SUB_A,
    });
    const decoded = decodeUnifiedPushNativeState(legacy);
    expect(isUnifiedPushNativeUnavailable(decoded)).toBe(false);
    expect(decoded.enabled).toBe(true);
    expect(decoded.liveUpdates).toBe(true);
    expect(decoded.registrations).toEqual([
      {
        environmentId: ENV_A,
        instanceId: "default",
        deviceId: DEV_A,
        phase: "ready",
        endpoint: "https://ntfy.example.test/legacy",
        secret: SECRET_A,
        activitySubscriptionId: SUB_A,
        revision: 4,
        lastReceivedAt: 1234,
        error: null,
      },
    ]);
  });
});

describe("preference migration and reconciliation", () => {
  it("migrates legacy single-server preferences to deduplicated v2 arrays", () => {
    const migrated = migrateUnifiedPushPreferences({
      unifiedPushEnvironmentId: ENV_A,
      unifiedPushBinding: { environmentId: ENV_A, deviceId: DEV_A },
    });
    expect(migrated).toEqual({
      unifiedPushEnvironmentIds: [ENV_A],
      unifiedPushBindings: [{ environmentId: ENV_A, deviceId: DEV_A }],
      unifiedPushPendingUnregisters: [],
    });
  });

  it("prefers a migrated live native 'default' registration and queues mismatched legacy binding", () => {
    const native = makeNative({
      registrations: [makeReg({ environmentId: ENV_A, instanceId: "default", deviceId: DEV_A })],
    });
    const result = reconcileMigratedUnifiedPushPreferences(
      {
        unifiedPushEnvironmentIds: [ENV_B],
        unifiedPushBindings: [{ environmentId: ENV_B, deviceId: DEV_B }],
        unifiedPushPendingUnregisters: [],
      },
      native,
    );
    expect(result.changed).toBe(true);
    expect(result.next).toEqual({
      unifiedPushEnvironmentIds: [ENV_A],
      unifiedPushBindings: [],
      unifiedPushPendingUnregisters: [{ environmentId: ENV_B, deviceId: DEV_B }],
    });
  });

  it("moves matching bindings to pendingUnregisters for single-env and master-off disables", () => {
    const bindings: ReadonlyArray<UnifiedPushBinding> = [
      { environmentId: ENV_A, deviceId: DEV_A },
      { environmentId: ENV_B, deviceId: DEV_B },
    ];
    expect(
      moveUnifiedPushBindingsToPending(
        bindings,
        [{ environmentId: ENV_A, deviceId: DEV_A }],
        new Set([ENV_A]),
      ),
    ).toEqual({
      unifiedPushBindings: [{ environmentId: ENV_B, deviceId: DEV_B }],
      unifiedPushPendingUnregisters: [{ environmentId: ENV_A, deviceId: DEV_A }],
    });
    expect(moveUnifiedPushBindingsToPending(bindings, [])).toEqual({
      unifiedPushBindings: [],
      unifiedPushPendingUnregisters: bindings,
    });
  });
});

describe("planUnifiedPushEnvironmentSync", () => {
  it("never plans unregisters when native state is unavailable or corrupt", () => {
    const action = planUnifiedPushEnvironmentSync(
      ENV_A,
      makeInput({
        bindings: [{ environmentId: ENV_A, deviceId: DEV_A }],
        pendingUnregisters: [{ environmentId: ENV_A, deviceId: DEV_B }],
        native: decodeUnifiedPushNativeState("corrupt"),
      }),
    );
    expect(action).toEqual({ type: "none" });
  });

  it("registers only matching credentials and gates liveUpdates by server capability", () => {
    const input = makeInput({
      targetEnvironmentIds: [ENV_A, ENV_B],
      native: makeNative({
        liveUpdates: true,
        registrations: [
          makeReg({
            environmentId: ENV_A,
            deviceId: DEV_A,
            secret: SECRET_A,
            activitySubscriptionId: SUB_A,
          }),
          makeReg({
            environmentId: ENV_B,
            deviceId: DEV_B,
            secret: SECRET_B,
            activitySubscriptionId: SUB_B,
          }),
        ],
      }),
      liveUpdateEnvironmentIds: new Set([ENV_A]),
    });

    const actionA = planUnifiedPushEnvironmentSync(ENV_A, input);
    const actionB = planUnifiedPushEnvironmentSync(ENV_B, input);

    expect(actionA).toMatchObject({
      type: "register",
      environmentId: ENV_A,
      input: {
        deviceId: DEV_A,
        secret: SECRET_A,
        liveUpdates: true,
        activitySubscriptionId: SUB_A,
      } satisfies Partial<UnifiedPushRegisterInput>,
    });
    expect(actionB).toMatchObject({
      type: "register",
      environmentId: ENV_B,
      input: {
        deviceId: DEV_B,
        secret: SECRET_B,
      },
    });
    if (actionB.type === "register") {
      expect(actionB.input.liveUpdates).toBeUndefined();
      expect(actionB.input.activitySubscriptionId).toBeUndefined();
    }
  });

  it("reuses a pending unregister with the same deviceId on re-enable instead of wiping it", () => {
    const action = planUnifiedPushEnvironmentSync(
      ENV_A,
      makeInput({
        targetEnvironmentIds: [ENV_A],
        pendingUnregisters: [{ environmentId: ENV_A, deviceId: DEV_A }],
        native: makeNative({
          registrations: [makeReg({ environmentId: ENV_A, deviceId: DEV_A })],
        }),
      }),
    );
    expect(action.type).toBe("register");
  });

  it("unregisters removed catalog environments once reachable and permitted", () => {
    const binding: UnifiedPushBinding = { environmentId: ENV_B, deviceId: DEV_B };
    const offline = planUnifiedPushEnvironmentSync(
      ENV_B,
      makeInput({
        targetEnvironmentIds: [ENV_B],
        bindings: [binding],
        catalogEnvironmentIds: new Set([ENV_A]),
        connectedEnvironmentIds: new Set([ENV_A]),
      }),
    );
    expect(offline).toEqual({ type: "wait", reason: "offline" });

    const online = planUnifiedPushEnvironmentSync(
      ENV_B,
      makeInput({
        targetEnvironmentIds: [ENV_B],
        bindings: [binding],
        catalogEnvironmentIds: new Set([ENV_A]),
        connectedEnvironmentIds: new Set([ENV_A, ENV_B]),
      }),
    );
    expect(online).toEqual({ type: "unregister", binding });
  });
});

describe("createUnifiedPushMultiSynchronizer", () => {
  it("caps concurrency at 3, isolates failures, and retries on the next requestSync", async () => {
    const regs = [
      makeReg({ environmentId: ENV_A, deviceId: DEV_A, secret: SECRET_A }),
      makeReg({ environmentId: ENV_B, deviceId: DEV_B, secret: SECRET_B }),
      makeReg({ environmentId: ENV_C, deviceId: DEV_C, secret: SECRET_C }),
      makeReg({ environmentId: ENV_D, deviceId: DEV_D, secret: SECRET_D }),
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    let failA = true;
    const synced = new Set<EnvironmentId>();
    const failures: Array<EnvironmentId | null> = [];
    const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();
    const bindings: UnifiedPushBinding[] = [];
    const firstWaveStarted = Promise.withResolvers<void>();
    const releaseFirstWave = Promise.withResolvers<void>();

    const sync = createUnifiedPushMultiSynchronizer({
      read: async () =>
        makeInput({
          targetEnvironmentIds: [ENV_A, ENV_B, ENV_C, ENV_D],
          bindings: [...bindings],
          native: makeNative({ registrations: regs }),
          envStates: new Map(envStates),
        }),
      execute: async (action: UnifiedPushExecutableAction) => {
        if (action.type !== "register") return;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 3) firstWaveStarted.resolve();
        if (failA) await releaseFirstWave.promise;
        inFlight -= 1;
        if (action.environmentId === ENV_A && failA) {
          throw new Error("Server A offline");
        }
        bindings.push({ environmentId: action.environmentId, deviceId: action.input.deviceId });
        envStates.set(action.environmentId, {
          lastSyncedRevision: action.revision,
          lastSyncedLiveUpdates: false,
          lastSyncedInstanceId: action.instanceId,
          lastSyncedDeviceId: action.input.deviceId,
          force: false,
        });
        synced.add(action.environmentId);
      },
      onFailure: (envId) => {
        failures.push(envId);
      },
    });

    const firstSync = sync.requestSync();
    await firstWaveStarted.promise;
    expect(inFlight).toBe(3);
    releaseFirstWave.resolve();
    await firstSync;
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(synced.has(ENV_B)).toBe(true);
    expect(synced.has(ENV_C)).toBe(true);
    expect(synced.has(ENV_D)).toBe(true);
    expect(synced.has(ENV_A)).toBe(false);
    expect(failures).toEqual([ENV_A]);

    failA = false;
    await sync.requestSync();
    expect(synced.has(ENV_A)).toBe(true);
    sync.dispose();
  });

  it("does not start queued env D from a stale snapshot while a fresh read is pending", async () => {
    const regs = [
      makeReg({ environmentId: ENV_A, deviceId: DEV_A, secret: SECRET_A }),
      makeReg({ environmentId: ENV_B, deviceId: DEV_B, secret: SECRET_B }),
      makeReg({ environmentId: ENV_C, deviceId: DEV_C, secret: SECRET_C }),
      makeReg({ environmentId: ENV_D, deviceId: DEV_D, secret: SECRET_D }),
    ];
    let targetIds: ReadonlyArray<EnvironmentId> = [ENV_A, ENV_B, ENV_C, ENV_D];
    let readCount = 0;
    let completed = 0;
    const waveStarted = Promise.withResolvers<void>();
    const releaseWave = Promise.withResolvers<void>();
    const waveFinished = Promise.withResolvers<void>();
    const freshReadStarted = Promise.withResolvers<void>();
    const releaseFreshRead = Promise.withResolvers<void>();
    const executed: EnvironmentId[] = [];
    const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();

    const sync = createUnifiedPushMultiSynchronizer({
      read: async () => {
        readCount += 1;
        if (readCount === 2) {
          freshReadStarted.resolve();
          await releaseFreshRead.promise;
        }
        return makeInput({
          targetEnvironmentIds: targetIds,
          native: makeNative({
            registrations: regs.filter((reg) =>
              targetIds.includes(EnvironmentId.make(reg.environmentId)),
            ),
          }),
          envStates: new Map(envStates),
        });
      },
      execute: async (action) => {
        if (action.type !== "register") return;
        executed.push(action.environmentId);
        if (executed.length === 3) waveStarted.resolve();
        await releaseWave.promise;
        envStates.set(action.environmentId, {
          lastSyncedRevision: action.revision,
          lastSyncedLiveUpdates: false,
          lastSyncedInstanceId: action.instanceId,
          lastSyncedDeviceId: action.input.deviceId,
          force: false,
        });
        completed += 1;
        if (completed === 3) waveFinished.resolve();
      },
      onFailure: () => undefined,
    });

    const firstSync = sync.requestSync();
    await waveStarted.promise;

    targetIds = [ENV_A, ENV_B, ENV_C];
    const secondSync = sync.requestSync();
    await freshReadStarted.promise;

    releaseWave.resolve();
    await waveFinished.promise;
    // Yield so finally -> pumpQueue() runs for all 3 finished slots before the fresh read resolves.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(executed).not.toContain(ENV_D);

    releaseFreshRead.resolve();
    await Promise.all([firstSync, secondSync]);
    expect(executed).not.toContain(ENV_D);
    sync.dispose();
  });

  it("resolves activeDrain cleanly when a refresh read fails with 8 queued servers", async () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envC = EnvironmentId.make("env-c");
    const envD = EnvironmentId.make("env-d");
    const envE = EnvironmentId.make("env-e");
    const envF = EnvironmentId.make("env-f");
    const envG = EnvironmentId.make("env-g");
    const envH = EnvironmentId.make("env-h");
    const allEnvs = [envA, envB, envC, envD, envE, envF, envG, envH];
    const allRegs = allEnvs.map((environmentId, index) =>
      makeReg({
        environmentId,
        deviceId: String(index + 1)
          .repeat(32)
          .slice(0, 32),
        secret: String(index + 1)
          .repeat(64)
          .slice(0, 64),
      }),
    );
    let readCount = 0;
    const waveStarted = Promise.withResolvers<void>();
    const releaseWave = Promise.withResolvers<void>();
    const refreshFailed = Promise.withResolvers<void>();
    const executed: EnvironmentId[] = [];
    const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();

    const sync = createUnifiedPushMultiSynchronizer({
      read: async () => {
        readCount += 1;
        if (readCount === 2) {
          refreshFailed.resolve();
          throw new Error("transient refresh read failure");
        }
        return makeInput({
          targetEnvironmentIds: allEnvs,
          native: makeNative({ registrations: allRegs }),
          envStates: new Map(envStates),
        });
      },
      execute: async (action) => {
        if (action.type !== "register") return;
        executed.push(action.environmentId);
        if (executed.length === 3) waveStarted.resolve();
        await releaseWave.promise;
        envStates.set(action.environmentId, {
          lastSyncedRevision: action.revision,
          lastSyncedLiveUpdates: false,
          lastSyncedInstanceId: action.instanceId,
          lastSyncedDeviceId: action.input.deviceId,
          force: false,
        });
      },
      onFailure: () => undefined,
    });

    const firstSync = sync.requestSync();
    await waveStarted.promise;

    const refreshSync = sync.requestSync();
    await refreshFailed.promise;
    releaseWave.resolve();

    await Promise.all([firstSync, refreshSync]);
    expect(readCount).toBeLessThanOrEqual(8);
    expect(executed).toHaveLength(3);
    sync.dispose();
  });

  it("discards an in-flight env A read that finishes after a newer epoch disables A", async () => {
    const oldBinding: UnifiedPushBinding = { environmentId: ENV_A, deviceId: DEV_B };
    const envAReg = makeReg({ environmentId: ENV_A, deviceId: DEV_A, secret: SECRET_A });
    let envAEnabled = true;
    let readCount = 0;
    const envASecondReadStarted = Promise.withResolvers<void>();
    const releaseEnvASecondRead = Promise.withResolvers<void>();
    const globalReadDone = Promise.withResolvers<void>();
    const actions: UnifiedPushExecutableAction[] = [];
    const bindings: UnifiedPushBinding[] = [oldBinding];

    const sync = createUnifiedPushMultiSynchronizer({
      read: async () => {
        readCount += 1;
        if (readCount === 2) {
          // Suspended read still sees A enabled while the global refresh sees A disabled.
          envASecondReadStarted.resolve();
          await releaseEnvASecondRead.promise;
          return makeInput({
            targetEnvironmentIds: [ENV_A],
            bindings: [],
            native: makeNative({ registrations: [envAReg] }),
          });
        }
        const snap = makeInput({
          targetEnvironmentIds: envAEnabled ? [ENV_A] : [],
          bindings: [...bindings],
          native: makeNative({ registrations: envAEnabled ? [envAReg] : [] }),
        });
        if (readCount === 3) globalReadDone.resolve();
        return snap;
      },
      execute: async (action) => {
        actions.push(action);
        if (action.type === "unregister") {
          bindings.length = 0;
        }
      },
      onFailure: () => undefined,
    });

    const firstSync = sync.requestSync();
    await envASecondReadStarted.promise;

    envAEnabled = false;
    const disableSync = sync.requestSync();
    await globalReadDone.promise;

    releaseEnvASecondRead.resolve();
    await Promise.all([firstSync, disableSync]);
    expect(actions.map((action) => action.type)).toEqual(["unregister"]);
    sync.dispose();
  });

  it.each(["null", "throw"] as const)(
    "adopts a newer valid global snapshot when a stale env read resolves with %s",
    async (staleOutcome) => {
      const oldBinding: UnifiedPushBinding = { environmentId: ENV_A, deviceId: DEV_B };
      const envAReg = makeReg({ environmentId: ENV_A, deviceId: DEV_A, secret: SECRET_A });
      let readCount = 0;
      const staleReadStarted = Promise.withResolvers<void>();
      const releaseStaleRead = Promise.withResolvers<void>();
      const globalReadDone = Promise.withResolvers<void>();
      const actions: UnifiedPushExecutableAction[] = [];
      const bindings: UnifiedPushBinding[] = [oldBinding];
      const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();

      const sync = createUnifiedPushMultiSynchronizer({
        read: async () => {
          readCount += 1;
          if (readCount === 2) {
            staleReadStarted.resolve();
            await releaseStaleRead.promise;
            if (staleOutcome === "throw") throw new Error("stale env read error");
            return null;
          }
          const snap = makeInput({
            targetEnvironmentIds: [ENV_A],
            bindings: [...bindings],
            native: makeNative({ registrations: [envAReg] }),
            envStates: new Map(envStates),
          });
          if (readCount === 3) globalReadDone.resolve();
          return snap;
        },
        execute: async (action) => {
          actions.push(action);
          if (action.type === "unregister") {
            bindings.length = 0;
          } else {
            bindings.push({ environmentId: action.environmentId, deviceId: action.input.deviceId });
            envStates.set(action.environmentId, {
              lastSyncedRevision: action.revision,
              lastSyncedLiveUpdates: false,
              lastSyncedInstanceId: action.instanceId,
              lastSyncedDeviceId: action.input.deviceId,
              force: false,
            });
          }
        },
        onFailure: () => undefined,
      });

      const firstSync = sync.requestSync();
      await staleReadStarted.promise;

      const refreshSync = sync.requestSync();
      await globalReadDone.promise;

      releaseStaleRead.resolve();
      await Promise.all([firstSync, refreshSync]);
      expect(actions.map((action) => action.type)).toEqual(["unregister", "register"]);
      sync.dispose();
    },
  );

  it("re-reads when a newer requestSync arrives while an earlier global read resolves null", async () => {
    const envAReg = makeReg({ environmentId: ENV_A, deviceId: DEV_A, secret: SECRET_A });
    let readCount = 0;
    const firstReadStarted = Promise.withResolvers<void>();
    const releaseFirstRead = Promise.withResolvers<void>();
    const actions: UnifiedPushExecutableAction[] = [];
    const bindings: UnifiedPushBinding[] = [];
    const envStates = new Map<EnvironmentId, UnifiedPushEnvSyncState>();

    const sync = createUnifiedPushMultiSynchronizer({
      read: async () => {
        readCount += 1;
        if (readCount === 1) {
          firstReadStarted.resolve();
          await releaseFirstRead.promise;
          return null;
        }
        return makeInput({
          targetEnvironmentIds: [ENV_A],
          bindings: [...bindings],
          native: makeNative({ registrations: [envAReg] }),
          envStates: new Map(envStates),
        });
      },
      execute: async (action) => {
        actions.push(action);
        if (action.type === "register") {
          bindings.push({ environmentId: action.environmentId, deviceId: action.input.deviceId });
          envStates.set(action.environmentId, {
            lastSyncedRevision: action.revision,
            lastSyncedLiveUpdates: false,
            lastSyncedInstanceId: action.instanceId,
            lastSyncedDeviceId: action.input.deviceId,
            force: false,
          });
        }
      },
      onFailure: () => undefined,
    });

    const firstSync = sync.requestSync();
    await firstReadStarted.promise;

    const secondSync = sync.requestSync();
    releaseFirstRead.resolve();

    await Promise.all([firstSync, secondSync]);
    expect(readCount).toBeGreaterThanOrEqual(2);
    expect(actions.map((action) => action.type)).toEqual(["register"]);
    sync.dispose();
  });
});
