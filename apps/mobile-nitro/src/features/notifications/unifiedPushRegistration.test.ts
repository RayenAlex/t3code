import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedPushRegisterInput, UnifiedPushStatus } from "@t3tools/contracts/rpc";
import type {
  UnifiedPushBinding,
  UnifiedPushNativeStateV2,
} from "@t3tools/client-runtime/state/server";
import { describe, expect, it, vi } from "@effect/vitest";

import { DEFAULT_PREFERENCES, type Preferences } from "../../state/preferences.logic.ts";
import {
  createUnifiedPushActions,
  createUnifiedPushDriver,
  createUnifiedPushNativeBridge,
  createUnifiedPushRegistrationStore,
  unifiedPushTestProblem,
  type UnifiedPushNativeHost,
} from "./unifiedPushRegistration.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const DEV_A = "a".repeat(32);
const DEV_B = "b".repeat(32);
const SECRET_A = "1".repeat(64);
const SECRET_B = "2".repeat(64);
const SUB_A = "3".repeat(32);
const REGISTERED: UnifiedPushStatus = {
  registered: true,
  registeredAt: "2026-12-27T00:00:00.000Z",
  lastAttemptAt: "2026-12-27T00:01:00.000Z",
  lastSuccessAt: "2026-12-27T00:01:00.000Z",
  lastError: null,
  lastHttpStatus: 200,
  liveUpdates: true,
};

function makeState(overrides: Partial<UnifiedPushNativeStateV2> = {}): UnifiedPushNativeStateV2 {
  return {
    version: 2,
    enabled: false,
    liveUpdates: false,
    distributor: "io.heckel.ntfy",
    scheme: "t3nitro-dev",
    revision: 0,
    error: null,
    registrations: [],
    ...overrides,
  };
}

function makeHost(initial: UnifiedPushNativeStateV2) {
  let state = initial;
  const configure = vi.fn(
    async (_scheme: string, enabled: boolean, distributor: string, envIdsJson: string) => {
      const ids = JSON.parse(envIdsJson) as string[];
      state = makeState({
        ...state,
        enabled: enabled && ids.length > 0,
        distributor: distributor || state.distributor,
        revision: state.revision + 1,
        registrations: enabled
          ? ids.map((id) => ({
              environmentId: id,
              instanceId: `inst-${id}`,
              deviceId: id === ENV_A ? DEV_A : DEV_B,
              phase: "ready" as const,
              endpoint: `https://ntfy.example.test/${id}`,
              secret: id === ENV_A ? SECRET_A : SECRET_B,
              activitySubscriptionId: SUB_A,
              revision: 1,
              lastReceivedAt: null,
              error: null,
            }))
          : [],
      });
      return JSON.stringify(state);
    },
  );
  const refresh = vi.fn(async (_envId: string) => JSON.stringify(state));
  const setLiveUpdates = vi.fn(async (enabled: boolean) => {
    state = { ...state, liveUpdates: enabled, revision: state.revision + 1 };
    return JSON.stringify(state);
  });
  const setEnvironmentLabels = vi.fn(async () => JSON.stringify(state));
  const host: UnifiedPushNativeHost = {
    getUnifiedPushState: vi.fn(async () => JSON.stringify(state)),
    configureUnifiedPush: configure,
    setUnifiedPushLiveUpdates: setLiveUpdates,
    refreshUnifiedPush: refresh,
    setUnifiedPushEnvironmentLabels: setEnvironmentLabels,
    getUnifiedPushDistributors: vi.fn(async () => ["io.heckel.ntfy", "org.example.push"]),
    setUnifiedPushStateListener: vi.fn(),
  };
  return {
    host,
    configure,
    refresh,
    setLiveUpdates,
    setEnvironmentLabels,
    setState: (next: UnifiedPushNativeStateV2) => {
      state = next;
    },
    getState: () => state,
  };
}

function makeStore(initial: Partial<Preferences> = {}) {
  let prefs: Preferences = { ...DEFAULT_PREFERENCES, ...initial };
  return {
    store: createUnifiedPushRegistrationStore({
      ensureLoaded: () => true,
      preferences: () => prefs,
      save: async (update) => {
        prefs = update(prefs);
      },
    }),
    read: () => prefs,
  };
}

describe("unifiedPushRegistration (Nitro)", () => {
  it("reports delivery test problems accurately", () => {
    expect(unifiedPushTestProblem(REGISTERED)).toBeNull();
    expect(unifiedPushTestProblem({ ...REGISTERED, registered: false })).toBe("not_registered");
    expect(unifiedPushTestProblem({ ...REGISTERED, lastError: "timeout" })).toBe("timeout");
  });

  it("defers sync until catalog is ready and reconciles legacy preferences against live default instance", async () => {
    const nativeMock = makeHost(
      makeState({
        enabled: true,
        registrations: [
          {
            environmentId: ENV_A,
            instanceId: "default",
            deviceId: DEV_A,
            phase: "ready",
            endpoint: "https://ntfy.example.test/a",
            secret: SECRET_A,
            activitySubscriptionId: SUB_A,
            revision: 2,
            lastReceivedAt: null,
            error: null,
          },
        ],
      }),
    );
    const bridge = createUnifiedPushNativeBridge({
      host: () => nativeMock.host,
      scheme: () => "t3nitro-dev",
    });
    const prefs = makeStore({
      unifiedPushEnvironmentIds: [ENV_B],
      unifiedPushBindings: [{ environmentId: ENV_B, deviceId: DEV_B }],
      unifiedPushNeedsLegacyReconcile: true,
    });
    let catalogReady = false;
    const driver = createUnifiedPushDriver({
      native: bridge,
      registration: prefs.store,
      isCatalogReady: () => catalogReady,
      catalogEnvironmentIds: () => [ENV_A, ENV_B],
      environmentLabels: () => ({ [ENV_A]: "Mac Studio", [ENV_B]: "NAS" }),
      connectedEnvironmentIds: () => [ENV_A, ENV_B],
      hasSettingsWrite: () => true,
      serverSupportsLiveUpdates: () => true,
      register: async () => REGISTERED,
      unregister: async () => undefined,
      onSyncSettled: () => undefined,
    });

    expect(await driver.read()).toBeNull();

    catalogReady = true;
    const snapshot = await driver.read();
    expect(snapshot).not.toBeNull();
    expect(prefs.read().unifiedPushEnvironmentIds).toEqual([ENV_A]);
    expect(prefs.read().unifiedPushPendingUnregisters).toEqual([
      { environmentId: ENV_B, deviceId: DEV_B },
    ]);
    expect(prefs.read().unifiedPushNeedsLegacyReconcile).toBeUndefined();
    expect(nativeMock.setEnvironmentLabels).toHaveBeenCalledWith(
      JSON.stringify({ [ENV_A]: "Mac Studio", [ENV_B]: "NAS" }),
    );
  });

  it("queues late register success for a since-removed server into pendingUnregisters", async () => {
    const nativeMock = makeHost(
      makeState({
        enabled: true,
        registrations: [
          {
            environmentId: ENV_A,
            instanceId: "inst-a",
            deviceId: DEV_A,
            phase: "ready",
            endpoint: "https://ntfy.example.test/a",
            secret: SECRET_A,
            activitySubscriptionId: SUB_A,
            revision: 1,
            lastReceivedAt: null,
            error: null,
          },
        ],
      }),
    );
    const bridge = createUnifiedPushNativeBridge({
      host: () => nativeMock.host,
      scheme: () => "t3nitro-dev",
    });
    const prefs = makeStore({ unifiedPushEnvironmentIds: [ENV_A] });
    const outcomes: unknown[] = [];
    const driver = createUnifiedPushDriver({
      native: bridge,
      registration: prefs.store,
      isCatalogReady: () => true,
      catalogEnvironmentIds: () => [ENV_A],
      environmentLabels: () => ({}),
      connectedEnvironmentIds: () => [ENV_A],
      hasSettingsWrite: () => true,
      serverSupportsLiveUpdates: () => false,
      register: async (_envId, _input: UnifiedPushRegisterInput) => {
        await prefs.store.update((current) => ({ ...current, unifiedPushEnvironmentIds: [] }));
        nativeMock.setState(makeState({ enabled: false, registrations: [] }));
        return REGISTERED;
      },
      unregister: async () => undefined,
      onSyncSettled: (outcome) => outcomes.push(outcome),
    });

    await driver.execute({
      type: "register",
      environmentId: ENV_A,
      instanceId: "inst-a",
      input: { deviceId: DEV_A, endpoint: "https://ntfy.example.test/a", secret: SECRET_A },
      revision: 1,
    });

    expect(prefs.read().unifiedPushBindings).toEqual([]);
    expect(prefs.read().unifiedPushPendingUnregisters).toEqual([
      { environmentId: ENV_A, deviceId: DEV_A } satisfies UnifiedPushBinding,
    ]);
    expect(outcomes).toEqual([]);
  });

  it("preserves selection when disabling master, enables single server from paused state, and turns master off when last server turns off", async () => {
    const nativeMock = makeHost(makeState({ enabled: false }));
    const bridge = createUnifiedPushNativeBridge({
      host: () => nativeMock.host,
      scheme: () => "t3nitro-dev",
    });
    const prefs = makeStore({ unifiedPushEnvironmentIds: [ENV_A, ENV_B] });
    const requestSync = vi.fn(async () => undefined);
    const forceNextSync = vi.fn();
    const actions = createUnifiedPushActions({
      bridge,
      registration: prefs.store,
      catalogEnvironmentIds: () => [ENV_A, ENV_B],
      requestSync,
      forceNextSync,
    });

    await actions.setMasterEnabled(true, "io.heckel.ntfy");
    expect(nativeMock.configure).toHaveBeenLastCalledWith(
      "t3nitro-dev",
      true,
      "io.heckel.ntfy",
      JSON.stringify([ENV_A, ENV_B]),
    );

    await actions.setMasterEnabled(false, "");
    expect(prefs.read().unifiedPushEnvironmentIds).toEqual([ENV_A, ENV_B]);
    expect(nativeMock.getState().enabled).toBe(false);

    await actions.setEnvironmentEnabled(ENV_B, true, "io.heckel.ntfy");
    expect(prefs.read().unifiedPushEnvironmentIds).toEqual([ENV_B]);
    expect(nativeMock.getState().enabled).toBe(true);

    await actions.setEnvironmentEnabled(ENV_B, false, "io.heckel.ntfy");
    expect(prefs.read().unifiedPushEnvironmentIds).toEqual([]);
    expect(nativeMock.getState().enabled).toBe(false);

    await actions.reregister(ENV_A);
    expect(nativeMock.refresh).toHaveBeenCalledWith(ENV_A);
    expect(forceNextSync).toHaveBeenCalledWith(ENV_A);
  });

  it("moves bindings to pendingUnregisters when disabling offline (single server and master off)", async () => {
    const nativeMock = makeHost(makeState({ enabled: true }));
    const bridge = createUnifiedPushNativeBridge({
      host: () => nativeMock.host,
      scheme: () => "t3nitro-dev",
    });
    const prefs = makeStore({
      unifiedPushEnvironmentIds: [ENV_A, ENV_B],
      unifiedPushBindings: [
        { environmentId: ENV_A, deviceId: DEV_A },
        { environmentId: ENV_B, deviceId: DEV_B },
      ],
      unifiedPushPendingUnregisters: [],
    });
    const actions = createUnifiedPushActions({
      bridge,
      registration: prefs.store,
      catalogEnvironmentIds: () => [ENV_A, ENV_B],
      requestSync: vi.fn(async () => undefined),
      forceNextSync: vi.fn(),
    });

    await actions.setEnvironmentEnabled(ENV_A, false, "io.heckel.ntfy");
    expect(prefs.read().unifiedPushEnvironmentIds).toEqual([ENV_B]);
    expect(prefs.read().unifiedPushBindings).toEqual([{ environmentId: ENV_B, deviceId: DEV_B }]);
    expect(prefs.read().unifiedPushPendingUnregisters).toEqual([
      { environmentId: ENV_A, deviceId: DEV_A },
    ]);

    await actions.setMasterEnabled(false, "");
    expect(prefs.read().unifiedPushEnvironmentIds).toEqual([ENV_B]);
    expect(prefs.read().unifiedPushBindings).toEqual([]);
    expect(prefs.read().unifiedPushPendingUnregisters).toEqual([
      { environmentId: ENV_A, deviceId: DEV_A },
      { environmentId: ENV_B, deviceId: DEV_B },
    ]);
  });

  it("reconciles catalog-present target drift against native registrations on read", async () => {
    const nativeMock = makeHost(
      makeState({
        enabled: true,
        registrations: [
          {
            environmentId: ENV_A,
            instanceId: "inst-a",
            deviceId: DEV_A,
            phase: "ready",
            endpoint: "https://ntfy.example.test/a",
            secret: SECRET_A,
            activitySubscriptionId: SUB_A,
            revision: 1,
            lastReceivedAt: null,
            error: null,
          },
        ],
      }),
    );
    const bridge = createUnifiedPushNativeBridge({
      host: () => nativeMock.host,
      scheme: () => "t3nitro-dev",
    });
    const prefs = makeStore({ unifiedPushEnvironmentIds: [ENV_A, ENV_B] });
    const driver = createUnifiedPushDriver({
      native: bridge,
      registration: prefs.store,
      isCatalogReady: () => true,
      catalogEnvironmentIds: () => [ENV_A, ENV_B],
      environmentLabels: () => ({}),
      connectedEnvironmentIds: () => [ENV_A, ENV_B],
      hasSettingsWrite: () => true,
      serverSupportsLiveUpdates: () => false,
      register: async () => REGISTERED,
      unregister: async () => undefined,
      onSyncSettled: () => undefined,
    });

    const snapshot = await driver.read();
    expect(nativeMock.configure).toHaveBeenCalledWith(
      "t3nitro-dev",
      true,
      "io.heckel.ntfy",
      JSON.stringify([ENV_A, ENV_B]),
    );
    expect(snapshot?.native.registrations.map((reg) => reg.environmentId)).toEqual([ENV_A, ENV_B]);
  });

  it("returns unsupported without throwing on legacy native hosts missing v2 methods", async () => {
    const legacyHost = {
      getUnifiedPushState: async () => "{}",
      getUnifiedPushDistributors: async () => [],
      setUnifiedPushStateListener: () => undefined,
    } as unknown as UnifiedPushNativeHost;
    const bridge = createUnifiedPushNativeBridge({
      host: () => legacyHost,
      scheme: () => "t3nitro-dev",
    });
    const configured = JSON.parse(
      await bridge.configure(true, "io.heckel.ntfy", [ENV_A]),
    ) as UnifiedPushNativeStateV2;
    const refreshed = JSON.parse(await bridge.refresh(ENV_A)) as UnifiedPushNativeStateV2;
    expect(configured.error).toBe("unsupported");
    expect(refreshed.error).toBe("unsupported");
  });

  it("still prunes extra native instances when persisted error is permission_denied", async () => {
    const nativeMock = makeHost(
      makeState({
        enabled: true,
        error: "permission_denied",
        registrations: [
          {
            environmentId: ENV_A,
            instanceId: "inst-a",
            deviceId: DEV_A,
            phase: "error",
            endpoint: null,
            secret: SECRET_A,
            activitySubscriptionId: SUB_A,
            revision: 1,
            lastReceivedAt: null,
            error: "permission_denied",
          },
          {
            environmentId: ENV_B,
            instanceId: "inst-b",
            deviceId: DEV_B,
            phase: "error",
            endpoint: null,
            secret: SECRET_B,
            activitySubscriptionId: SUB_A,
            revision: 1,
            lastReceivedAt: null,
            error: "permission_denied",
          },
        ],
      }),
    );
    const bridge = createUnifiedPushNativeBridge({
      host: () => nativeMock.host,
      scheme: () => "t3nitro-dev",
    });
    const prefs = makeStore({ unifiedPushEnvironmentIds: [ENV_B] });
    const driver = createUnifiedPushDriver({
      native: bridge,
      registration: prefs.store,
      isCatalogReady: () => true,
      catalogEnvironmentIds: () => [ENV_A, ENV_B],
      environmentLabels: () => ({}),
      connectedEnvironmentIds: () => [ENV_B],
      hasSettingsWrite: () => true,
      serverSupportsLiveUpdates: () => false,
      register: async () => REGISTERED,
      unregister: async () => undefined,
      onSyncSettled: () => undefined,
    });

    await driver.read();
    expect(nativeMock.configure).toHaveBeenCalledWith(
      "t3nitro-dev",
      true,
      "io.heckel.ntfy",
      JSON.stringify([ENV_B]),
    );
  });
});
