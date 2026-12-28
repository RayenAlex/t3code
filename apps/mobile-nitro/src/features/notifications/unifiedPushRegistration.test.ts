import { describe, expect, it } from "@effect/vitest";
import {
  createUnifiedPushSynchronizer,
  type UnifiedPushNativeState,
} from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedPushStatus } from "@t3tools/contracts/rpc";

import {
  createPreferencesStore,
  DEFAULT_PREFERENCES,
  decodePreferences,
  encodePreferences,
  type Preferences,
} from "../../state/preferences.logic.ts";
import {
  appUrlScheme,
  createUnifiedPushActions,
  createUnifiedPushDriver,
  createUnifiedPushNativeBridge,
  createUnifiedPushRegistrationStore,
  type StoredUnifiedPushRegistration,
  type UnifiedPushNativeHost,
  type UnifiedPushSyncOutcome,
  unifiedPushTestProblem,
} from "./unifiedPushRegistration.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_C = EnvironmentId.make("env-c");
const DEVICE = "a".repeat(32);
const SECRET_A = "b".repeat(64);
const SECRET_B = "c".repeat(64);
const ENDPOINT = "https://ntfy.example.test/up";
const REGISTERED: UnifiedPushStatus = {
  registered: true,
  registeredAt: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastHttpStatus: null,
};

const disabledState: UnifiedPushNativeState = {
  enabled: false,
  phase: "disabled",
  environmentId: null,
  deviceId: null,
  endpoint: null,
  secret: null,
  distributor: null,
  error: null,
  revision: 0,
  lastReceivedAt: null,
  liveUpdates: false,
};
const readyFor = (
  environmentId: string,
  secret: string,
  revision: number,
): UnifiedPushNativeState => ({
  enabled: true,
  phase: "ready",
  environmentId,
  deviceId: DEVICE,
  endpoint: `${ENDPOINT}/${environmentId}`,
  secret,
  distributor: "io.heckel.ntfy",
  error: null,
  revision,
  lastReceivedAt: null,
  liveUpdates: false,
});

/** The connector's behaviour: enabling starts a registration for one environment with a new secret. */
class FakeNativeHost implements UnifiedPushNativeHost {
  state: UnifiedPushNativeState = disabledState;
  readonly calls: Array<string> = [];
  private registrations = 0;
  private listener: (() => void) | undefined;

  getUnifiedPushState(): Promise<string> {
    return Promise.resolve(JSON.stringify(this.state));
  }

  enableUnifiedPush(
    scheme: string,
    environmentId: string,
    distributorPackage: string,
  ): Promise<string> {
    this.calls.push(`enable:${scheme}:${environmentId}:${distributorPackage}`);
    this.registrations += 1;
    this.state = {
      ...this.state,
      enabled: true,
      phase: "registering",
      environmentId,
      deviceId: this.state.deviceId ?? DEVICE,
      endpoint: null,
      secret: String(this.registrations).padStart(64, "0"),
      distributor: distributorPackage || "io.heckel.ntfy",
      error: null,
      revision: this.state.revision + 1,
      lastReceivedAt: null,
      liveUpdates: false,
    };
    this.emit();
    return Promise.resolve(JSON.stringify(this.state));
  }

  disableUnifiedPush(): Promise<string> {
    this.calls.push("disable");
    this.state = {
      ...disabledState,
      deviceId: this.state.deviceId,
      revision: this.state.revision + 1,
    };
    this.emit();
    return Promise.resolve(JSON.stringify(this.state));
  }

  refreshUnifiedPush(): Promise<string> {
    this.calls.push("refresh");
    return Promise.resolve(JSON.stringify(this.state));
  }

  getUnifiedPushDistributors(): Promise<string[]> {
    return Promise.resolve(["io.heckel.ntfy"]);
  }

  setUnifiedPushStateListener(listener: (() => void) | undefined): void {
    this.listener = listener;
  }

  deliverEndpoint(): void {
    this.state = {
      ...this.state,
      phase: "ready",
      endpoint: `${ENDPOINT}/${this.state.environmentId}`,
      revision: this.state.revision + 1,
    };
    this.emit();
  }

  private emit(): void {
    this.listener?.();
  }
}

const EMPTY_REGISTRATION: StoredUnifiedPushRegistration = {
  unifiedPushEnvironmentId: null,
  unifiedPushBinding: null,
};

const savedWith = (registration: StoredUnifiedPushRegistration): string =>
  encodePreferences({
    ...DEFAULT_PREFERENCES,
    theme: "dark",
    ...registration,
  });

interface HeldWrite {
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * The preferences file in memory, able to fail to be read or written, or to hold a write until the
 * test lets it land, as a disk can.
 */
function memoryFile(initial?: string) {
  let contents = initial;
  let unreadable = false;
  let refusingWrites = false;
  let holding = false;
  const writes: Array<string> = [];
  const held: Array<HeldWrite> = [];
  const waiting: Array<(write: HeldWrite) => void> = [];
  return {
    read: (): string | undefined => {
      if (unreadable) throw new Error("EIO");
      return contents;
    },
    write: (next: string): Promise<void> => {
      if (refusingWrites) return Promise.reject(new Error("ENOSPC"));
      if (!holding) {
        writes.push(next);
        contents = next;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const write: HeldWrite = {
          resolve: () => {
            writes.push(next);
            contents = next;
            resolve();
          },
          reject,
        };
        const waitingForNext = waiting.shift();
        if (waitingForNext === undefined) held.push(write);
        else waitingForNext(write);
      });
    },
    failReads: (next: boolean) => {
      unreadable = next;
    },
    failWrites: (next: boolean) => {
      refusingWrites = next;
    },
    holdWrites: () => {
      holding = true;
    },
    releaseWrites: () => {
      holding = false;
    },
    nextHeldWrite: (): Promise<HeldWrite> =>
      held.length > 0
        ? Promise.resolve(held.shift() as HeldWrite)
        : new Promise<HeldWrite>((resolve) => waiting.push(resolve)),
    contents: () => contents,
    writes,
  };
}
type MemoryFile = ReturnType<typeof memoryFile>;

/** One app process over the file: the real preferences store, and the registration store on it. */
function process(file: MemoryFile, onChange: () => void = () => {}) {
  const preferences = createPreferencesStore({ file, onChange });
  const registration = createUnifiedPushRegistrationStore({
    ensureLoaded: preferences.load,
    preferences: preferences.read,
    save: preferences.save,
  });
  return { file, preferences, registration };
}

function makeHarness(
  input: {
    readonly file?: MemoryFile;
    readonly host?: FakeNativeHost;
    readonly connected?: ReadonlyArray<EnvironmentId>;
    readonly writable?: ReadonlyArray<EnvironmentId>;
    readonly registerFails?: boolean;
    readonly registerDropped?: boolean;
    readonly unregisterFails?: boolean;
    /** The install's two wake-ups: a native state change and a saved preference. */
    readonly followNative?: boolean;
    readonly wakeOnSave?: boolean;
  } = {},
) {
  const host = input.host ?? new FakeNativeHost();
  const connected = [...(input.connected ?? [ENV_A, ENV_B, ENV_C])];
  const writable = input.writable ?? connected;
  const rpcs: Array<string> = [];
  const secrets: Array<string> = [];
  const outcomes: Array<UnifiedPushSyncOutcome> = [];
  const inflight = new Set<Promise<void>>();
  let requestSync: () => Promise<void> = () => Promise.resolve();
  const wake = (): void => {
    void requestSync();
  };
  const app = process(
    input.file ?? memoryFile(savedWith(EMPTY_REGISTRATION)),
    input.wakeOnSave === true ? wake : () => {},
  );
  const bridge = createUnifiedPushNativeBridge({ host: () => host, scheme: () => "t3nitro-dev" });
  const driver = createUnifiedPushDriver({
    native: bridge,
    registration: app.registration,
    connectedEnvironmentIds: () => connected,
    serverSupportsLiveUpdates: () => false,
    hasSettingsWrite: (environmentId) => writable.includes(environmentId),
    register: async (environmentId, payload) => {
      rpcs.push(`register:${environmentId}`);
      secrets.push(payload.secret);
      if (input.registerFails === true) throw new Error("offline");
      return { ...REGISTERED, registered: input.registerDropped !== true };
    },
    unregister: async (environmentId) => {
      rpcs.push(`unregister:${environmentId}`);
      if (input.unregisterFails === true) throw new Error("offline");
    },
    onSyncSettled: (outcome) => {
      outcomes.push(outcome);
    },
  });
  const synchronizer = createUnifiedPushSynchronizer(driver);
  requestSync = (): Promise<void> => {
    const pending = synchronizer.requestSync();
    inflight.add(pending);
    void pending.then(
      () => inflight.delete(pending),
      () => inflight.delete(pending),
    );
    return pending;
  };
  const stopFollowing = input.followNative === true ? bridge.subscribe(wake) : () => {};
  const actions = createUnifiedPushActions({
    bridge,
    registration: app.registration,
    requestSync,
    forceNextSync: driver.forceNextSync,
  });
  const saved = (): Preferences => decodePreferences(app.file.contents() ?? "");
  return {
    app,
    host,
    rpcs,
    secrets,
    outcomes,
    driver,
    actions,
    requestSync,
    connected,
    saved,
    settle: async (): Promise<void> => {
      while (inflight.size > 0) await Promise.all(Array.from(inflight));
    },
    dispose: () => stopFollowing(),
  };
}

describe("UnifiedPush native bridge", () => {
  it("adapts the T3Platform methods and the app scheme", async () => {
    const host = new FakeNativeHost();
    const bridge = createUnifiedPushNativeBridge({
      host: () => host,
      scheme: () => appUrlScheme("a.dev"),
    });
    expect(await bridge.getState()).toBe(JSON.stringify(disabledState));
    expect(await bridge.disable()).toBe(JSON.stringify(host.state));
    expect(await bridge.refresh()).toBe(JSON.stringify(host.state));
    expect(await bridge.distributors()).toEqual(["io.heckel.ntfy"]);
    await bridge.enable(ENV_A, "io.heckel.ntfy");
    expect(host.calls.slice(0, 3)).toEqual([
      "disable",
      "refresh",
      "enable:t3nitro-dev:env-a:io.heckel.ntfy",
    ]);
  });

  it("computes the dev scheme only for dev builds", () => {
    expect(appUrlScheme("com.t3tools.nitrotrial.dev")).toBe("t3nitro-dev");
    expect(appUrlScheme("com.t3tools.nitrotrial")).toBe("t3nitro");
  });

  it("fans one native listener out and releases it with the last subscriber", () => {
    const host = new FakeNativeHost();
    const bridge = createUnifiedPushNativeBridge({ host: () => host, scheme: () => "t3nitro" });
    const seen: Array<string> = [];
    const stopFirst = bridge.subscribe(() => seen.push("first"));
    const stopSecond = bridge.subscribe(() => seen.push("second"));
    host.deliverEndpoint();
    expect(seen).toEqual(["first", "second"]);
    stopFirst();
    host.deliverEndpoint();
    expect(seen).toEqual(["first", "second", "second"]);
    stopSecond();
    host.deliverEndpoint();
    expect(seen).toEqual(["first", "second", "second"]);
  });

  it("reads as unsupported where no native host exists", async () => {
    const bridge = createUnifiedPushNativeBridge({
      host: () => undefined,
      scheme: () => "t3nitro",
    });
    const state = JSON.parse(await bridge.enable(ENV_A, ""));
    expect(state.phase).toBe("unsupported");
    expect(state.environmentId).toBeNull();
    expect(JSON.parse(await bridge.getState()).enabled).toBe(false);
    expect(await bridge.distributors()).toEqual([]);
  });
});

describe("UnifiedPush registration store", () => {
  it("reads the saved target and binding only once the preferences could be read", async () => {
    const file = memoryFile(
      savedWith({
        unifiedPushEnvironmentId: ENV_A,
        unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
      }),
    );
    file.failReads(true);
    const { registration } = process(file);
    expect(() => registration.read()).toThrow("could not be read");

    file.failReads(false);
    expect(registration.read()).toEqual({
      unifiedPushEnvironmentId: ENV_A,
      unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
    });
  });

  it("saves through an update that sees the preferences as reloaded", async () => {
    const file = memoryFile(savedWith(EMPTY_REGISTRATION));
    file.failReads(true);
    const { registration } = process(file);
    await expect(
      registration.update((current) => ({
        ...current,
        unifiedPushBinding: { environmentId: ENV_B, deviceId: DEVICE },
      })),
    ).rejects.toThrow("could not be read");
    expect(file.writes).toEqual([]);

    file.failReads(false);
    await registration.update((current) => ({
      ...current,
      unifiedPushBinding: { environmentId: ENV_B, deviceId: DEVICE },
    }));
    const saved = decodePreferences(file.contents() ?? "");
    expect(saved.theme).toBe("dark");
    expect(saved.unifiedPushBinding).toEqual({ environmentId: ENV_B, deviceId: DEVICE });
  });
});

describe("UnifiedPush test result", () => {
  it("reports success only for a registration the server did send to", () => {
    expect(unifiedPushTestProblem(REGISTERED)).toBeNull();
    expect(unifiedPushTestProblem({ ...REGISTERED, registered: false })).toBe("not_registered");
    expect(unifiedPushTestProblem({ ...REGISTERED, lastError: "timeout" })).toBe("timeout");
    expect(
      unifiedPushTestProblem({ ...REGISTERED, registered: false, lastError: "endpoint_expired" }),
    ).toBe("endpoint_expired");
  });
});

describe("UnifiedPush driver", () => {
  it("assembles the planner input from native state, the saved registration and the session", async () => {
    const harness = makeHarness({
      file: memoryFile(
        savedWith({
          unifiedPushEnvironmentId: ENV_B,
          unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
        }),
      ),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_B, SECRET_A, 3) }),
      writable: [ENV_B],
    });
    harness.driver.forceNextSync();
    const input = await harness.driver.read();
    expect(input).toEqual({
      targetEnvironmentId: ENV_B,
      previousBinding: { environmentId: ENV_A, deviceId: DEVICE },
      native: readyFor(ENV_B, SECRET_A, 3),
      connectedEnvironmentIds: new Set([ENV_A, ENV_B, ENV_C]),
      permittedEnvironmentIds: new Set([ENV_B]),
      lastSyncedRevision: null,
      lastSyncedLiveUpdates: false,
      serverSupportsLiveUpdates: false,
      force: true,
    });
  });

  it("moves native to the new target with a new secret before the old server is unregistered", async () => {
    const harness = makeHarness({
      file: memoryFile(
        savedWith({
          unifiedPushEnvironmentId: ENV_B,
          unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
        }),
      ),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    await harness.requestSync();
    expect(harness.host.calls).toEqual(["enable:t3nitro-dev:env-b:io.heckel.ntfy"]);
    expect(harness.rpcs).toEqual(["unregister:env-a"]);
    expect(harness.saved().unifiedPushBinding).toBeNull();
    expect(harness.host.state).toMatchObject({ phase: "registering", environmentId: ENV_B });
    expect(harness.host.state.secret).not.toBe(SECRET_A);

    harness.host.deliverEndpoint();
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["unregister:env-a", "register:env-b"]);
    expect(harness.secrets).toEqual([harness.host.state.secret]);
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_B, deviceId: DEVICE });
  });

  it("resumes a switch that stopped before native moved to the new target", async () => {
    const file = memoryFile(
      savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null }),
    );
    const host = new FakeNativeHost();
    host.state = readyFor(ENV_A, SECRET_A, 3);
    const before = makeHarness({ file, host });
    await before.requestSync();
    expect(before.rpcs).toEqual(["register:env-a"]);
    await before.app.registration.update((current) => ({
      ...current,
      unifiedPushEnvironmentId: ENV_B,
    }));

    const after = makeHarness({ file, host });
    await after.requestSync();
    expect(host.calls).toEqual(["enable:t3nitro-dev:env-b:io.heckel.ntfy"]);
    expect(after.rpcs).toEqual(["unregister:env-a"]);
    host.deliverEndpoint();
    await after.requestSync();
    expect(after.rpcs).toEqual(["unregister:env-a", "register:env-b"]);
    expect(after.secrets).toEqual([host.state.secret]);
    expect(host.state.secret).not.toBe(SECRET_A);
  });

  it("follows two quick switches and only registers the last target", async () => {
    const harness = makeHarness({
      file: memoryFile(
        savedWith({
          unifiedPushEnvironmentId: ENV_A,
          unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
        }),
      ),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    await harness.actions.setTarget(ENV_B);
    await harness.actions.setTarget(ENV_C);
    expect(harness.host.calls).toEqual([
      "enable:t3nitro-dev:env-b:io.heckel.ntfy",
      "enable:t3nitro-dev:env-c:io.heckel.ntfy",
    ]);
    expect(harness.rpcs).toEqual(["unregister:env-a"]);
    harness.host.deliverEndpoint();
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["unregister:env-a", "register:env-c"]);
    expect(harness.secrets).toEqual([harness.host.state.secret]);
    expect(harness.app.registration.read()).toEqual({
      unifiedPushEnvironmentId: ENV_C,
      unifiedPushBinding: { environmentId: ENV_C, deviceId: DEVICE },
    });
  });

  it("switches the target with a single native enable, unregistering the old server first", async () => {
    const harness = makeHarness({
      file: memoryFile(
        savedWith({
          unifiedPushEnvironmentId: ENV_A,
          unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
        }),
      ),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
      followNative: true,
      wakeOnSave: true,
    });
    await harness.requestSync();
    await harness.settle();
    expect(harness.rpcs).toEqual(["register:env-a"]);

    await harness.actions.setTarget(ENV_B);
    await harness.settle();
    expect(harness.host.calls).toEqual(["enable:t3nitro-dev:env-b:io.heckel.ntfy"]);
    harness.host.deliverEndpoint();
    await harness.settle();
    harness.dispose();
    expect(harness.rpcs).toEqual(["register:env-a", "unregister:env-a", "register:env-b"]);
  });

  it("sends nothing while the old server is offline, then finishes the switch when it returns", async () => {
    const harness = makeHarness({
      file: memoryFile(
        savedWith({
          unifiedPushEnvironmentId: ENV_B,
          unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
        }),
      ),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
      connected: [ENV_B, ENV_C],
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual([]);
    expect(harness.host.state.secret).not.toBe(SECRET_A);
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });

    harness.connected.push(ENV_A);
    await harness.requestSync();
    harness.host.deliverEndpoint();
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["unregister:env-a", "register:env-b"]);
    expect(harness.secrets).toEqual([harness.host.state.secret]);
  });

  it("follows native changes without enabling in a loop", async () => {
    const harness = makeHarness({
      file: memoryFile(
        savedWith({
          unifiedPushEnvironmentId: ENV_B,
          unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
        }),
      ),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
      followNative: true,
    });
    await harness.requestSync();
    await harness.settle();
    expect(harness.host.calls.filter((call) => call.startsWith("enable:"))).toHaveLength(1);
    harness.host.deliverEndpoint();
    await harness.settle();
    harness.dispose();
    expect(harness.rpcs).toEqual(["unregister:env-a", "register:env-b"]);
    expect(harness.host.calls.filter((call) => call.startsWith("enable:"))).toHaveLength(1);
  });

  it("records the synced registration so the next plan is none", async () => {
    const harness = makeHarness({
      file: memoryFile(savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null })),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a"]);
    expect(harness.app.registration.read()).toEqual({
      unifiedPushEnvironmentId: ENV_A,
      unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
    });
    expect(harness.outcomes).toEqual([{ type: "registered", revision: 3 }]);
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a"]);
    harness.driver.forceNextSync();
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a", "register:env-a"]);
    expect((await harness.driver.read()).force).toBe(false);
  });

  it("clears the binding after an unregister and restores it from the saved file after a restart", async () => {
    const file = memoryFile(
      savedWith({
        unifiedPushEnvironmentId: null,
        unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
      }),
    );
    const harness = makeHarness({ file, connected: [ENV_B] });
    expect((await harness.driver.read()).previousBinding).toEqual({
      environmentId: ENV_A,
      deviceId: DEVICE,
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual([]);
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });

    harness.connected.push(ENV_A);
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["unregister:env-a"]);
    expect(harness.saved().unifiedPushBinding).toBeNull();
    expect((await harness.driver.read()).lastSyncedRevision).toBeNull();
  });

  it("never registers without the settings scope", async () => {
    const harness = makeHarness({
      file: memoryFile(savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null })),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
      writable: [],
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual([]);
  });

  it("reports a failed action once instead of retrying in a loop", async () => {
    const harness = makeHarness({
      file: memoryFile(savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null })),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
      registerFails: true,
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a"]);
    expect(harness.outcomes).toHaveLength(1);
    expect(harness.outcomes[0]?.type).toBe("failed");
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });
  });

  it("keeps the registration saved before the server was asked, so stopping later still unregisters", async () => {
    const file = memoryFile(
      savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null }),
    );
    const host = new FakeNativeHost();
    host.state = readyFor(ENV_A, SECRET_A, 3);
    const first = makeHarness({ file, host, registerFails: true });
    await first.requestSync();
    expect(first.rpcs).toEqual(["register:env-a"]);
    expect(first.outcomes.at(-1)?.type).toBe("failed");
    expect(first.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });
    expect((await first.driver.read()).lastSyncedRevision).toBeNull();

    await host.disableUnifiedPush();
    const restarted = makeHarness({ file, host });
    await restarted.requestSync();
    expect(restarted.rpcs).toEqual(["unregister:env-a"]);
    expect(decodePreferences(file.contents() ?? "").unifiedPushBinding).toBeNull();
  });

  it("unregisters that kept registration before the server a later switch registers", async () => {
    const file = memoryFile(
      savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null }),
    );
    const host = new FakeNativeHost();
    host.state = readyFor(ENV_A, SECRET_A, 3);
    const first = makeHarness({ file, host, registerFails: true });
    await first.requestSync();

    host.state = readyFor(ENV_B, SECRET_B, 7);
    const restarted = makeHarness({ file, host });
    await restarted.actions.setTarget(ENV_B);
    expect(restarted.rpcs).toEqual(["unregister:env-a", "register:env-b"]);
    expect(restarted.secrets).toEqual([SECRET_B]);
    expect(decodePreferences(file.contents() ?? "").unifiedPushBinding).toEqual({
      environmentId: ENV_B,
      deviceId: DEVICE,
    });
  });

  it("asks the server nothing when the registration cannot be saved first", async () => {
    const harness = makeHarness({
      file: memoryFile(savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null })),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    harness.app.file.failWrites(true);
    await harness.requestSync();
    expect(harness.rpcs).toEqual([]);
    expect(harness.outcomes.at(-1)?.type).toBe("failed");
    expect(harness.saved().unifiedPushBinding).toBeNull();
    expect((await harness.driver.read()).lastSyncedRevision).toBeNull();
  });

  it("treats a registration the server did not keep as unconfirmed", async () => {
    const harness = makeHarness({
      file: memoryFile(savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null })),
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
      registerDropped: true,
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a"]);
    expect(harness.outcomes.at(-1)?.type).toBe("failed");
    expect((await harness.driver.read()).lastSyncedRevision).toBeNull();
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });
  });

  it("plans nothing while the saved preferences cannot be read", async () => {
    const file = memoryFile(
      savedWith({
        unifiedPushEnvironmentId: ENV_B,
        unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
      }),
    );
    file.failReads(true);
    const harness = makeHarness({
      file,
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual([]);
    expect(harness.host.calls).toEqual([]);
    expect(harness.outcomes.at(-1)?.type).toBe("failed");
    expect(file.writes).toEqual([]);

    file.failReads(false);
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["unregister:env-a"]);
    expect(harness.host.calls).toEqual(["enable:t3nitro-dev:env-b:io.heckel.ntfy"]);
  });

  it("merges the registration into the preferences as reloaded", async () => {
    const file = memoryFile(
      savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null }),
    );
    file.failReads(true);
    const harness = makeHarness({
      file,
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    await harness.requestSync();
    expect(harness.rpcs).toEqual([]);
    expect(file.writes).toEqual([]);

    file.failReads(false);
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a"]);
    expect(harness.saved().theme).toBe("dark");
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });
  });

  it("keeps the synced revision and the binding when the save after an unregister fails", async () => {
    const file = memoryFile(
      savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null }),
    );
    const host = new FakeNativeHost();
    host.state = readyFor(ENV_A, SECRET_A, 3);
    const harness = makeHarness({ file, host });
    await harness.requestSync();
    expect((await harness.driver.read()).lastSyncedRevision).toBe(3);

    await host.disableUnifiedPush();
    file.failWrites(true);
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a", "unregister:env-a"]);
    expect(harness.outcomes.at(-1)?.type).toBe("failed");
    expect((await harness.driver.read()).lastSyncedRevision).toBe(3);
    expect(harness.saved().unifiedPushBinding).toEqual({ environmentId: ENV_A, deviceId: DEVICE });

    file.failWrites(false);
    await harness.requestSync();
    expect(harness.rpcs).toEqual(["register:env-a", "unregister:env-a", "unregister:env-a"]);
    expect(harness.saved().unifiedPushBinding).toBeNull();
    expect((await harness.driver.read()).lastSyncedRevision).toBeNull();
  });

  it("keeps a switch flipped on the same page while the registration is being saved", async () => {
    const file = memoryFile(
      savedWith({ unifiedPushEnvironmentId: ENV_A, unifiedPushBinding: null }),
    );
    const harness = makeHarness({
      file,
      host: Object.assign(new FakeNativeHost(), { state: readyFor(ENV_A, SECRET_A, 3) }),
    });
    file.holdWrites();
    const syncing = harness.requestSync();
    const prewrite = await file.nextHeldWrite();
    expect(harness.rpcs).toEqual([]);

    const toggled = harness.app.preferences.save({ notificationsOnlyWhenNeeded: true });
    file.releaseWrites();
    prewrite.resolve();
    await Promise.all([syncing, toggled]);

    expect(harness.rpcs).toEqual(["register:env-a"]);
    const expected = {
      notificationsOnlyWhenNeeded: true,
      unifiedPushBinding: { environmentId: ENV_A, deviceId: DEVICE },
    };
    expect(harness.app.preferences.read()).toMatchObject(expected);
    expect(harness.saved()).toMatchObject(expected);
  });
});
