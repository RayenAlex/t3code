import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UnifiedPushBinding,
  UnifiedPushNativeStateV2,
} from "@t3tools/client-runtime/state/server";
import type { UnifiedPushStatus } from "@t3tools/contracts/rpc";
import { describe, expect, it, vi } from "@effect/vitest";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Layer from "effect/Layer";

import type { Preferences } from "../../persistence/mobile-preferences";
import {
  createUnifiedPushNativeBridge,
  startUnifiedPushSync,
  type UnifiedPushNativeModule,
} from "./unifiedPushRegistration";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const DEV_A = "a".repeat(32);
const DEV_B = "b".repeat(32);
const SECRET_A = "1".repeat(64);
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
    enabled: true,
    liveUpdates: false,
    distributor: "io.heckel.ntfy",
    scheme: "t3code",
    revision: 1,
    error: null,
    registrations: [],
    ...overrides,
  };
}

describe("createUnifiedPushNativeBridge (Expo)", () => {
  it("returns null on older native builds lacking configureUnifiedPush", () => {
    const legacyModule: UnifiedPushNativeModule = {
      getUnifiedPushState: async () => "{}",
      refreshUnifiedPush: async () => "{}",
    };
    expect(createUnifiedPushNativeBridge(legacyModule, "t3code")).toBeNull();
  });

  it("wraps the v2 native module methods", async () => {
    const configureUnifiedPush = vi.fn(async () => JSON.stringify(makeState()));
    const refreshUnifiedPush = vi.fn(async () => JSON.stringify(makeState()));
    const setUnifiedPushEnvironmentLabels = vi.fn(async () => JSON.stringify(makeState()));
    const bridge = createUnifiedPushNativeBridge(
      {
        getUnifiedPushState: async () => JSON.stringify(makeState()),
        configureUnifiedPush,
        refreshUnifiedPush,
        setUnifiedPushEnvironmentLabels,
        getUnifiedPushDistributors: async () => ["io.heckel.ntfy"],
      },
      "t3code-dev",
    );
    expect(bridge).not.toBeNull();
    await bridge!.configure(true, "io.heckel.ntfy", [ENV_A, ENV_A, ENV_B]);
    expect(configureUnifiedPush).toHaveBeenCalledWith(
      "t3code-dev",
      true,
      "io.heckel.ntfy",
      JSON.stringify([ENV_A, ENV_B]),
    );
    await bridge!.setEnvironmentLabels?.({ [ENV_A]: "Mac" });
    expect(setUnifiedPushEnvironmentLabels).toHaveBeenCalledWith(
      JSON.stringify({ [ENV_A]: "Mac" }),
    );
  });
});

describe("startUnifiedPushSync (Expo)", () => {
  it("registers multiple servers independently and removes dropped bindings once reachable", async () => {
    const registry = AtomRegistry.make();
    let prefs: Preferences = {
      unifiedPushEnvironmentIds: [ENV_A, ENV_B],
      unifiedPushBindings: [
        { environmentId: ENV_B, deviceId: DEV_B },
      ] satisfies ReadonlyArray<UnifiedPushBinding>,
      unifiedPushPendingUnregisters: [],
    };
    const preferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences, unknown>>(
      AsyncResult.success(prefs),
    );
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [ENV_A, { enabled: true, target: { label: "Mac Studio" } }],
        [ENV_B, { enabled: true, target: { label: "NAS" } }],
      ]),
    } as unknown as EnvironmentCatalogState);
    const labelsAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
      new Map([
        [ENV_A, "Mac Studio"],
        [ENV_B, "NAS"],
      ]),
    );
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([ENV_A, ENV_B]);
    const liveUpdateEnvironmentsAtom = Atom.make<ReadonlySet<EnvironmentId>>(new Set([ENV_A]));

    const state = makeState({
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
    });
    const bridge = createUnifiedPushNativeBridge(
      {
        getUnifiedPushState: async () => JSON.stringify(state),
        configureUnifiedPush: async () => JSON.stringify(state),
        refreshUnifiedPush: async () => JSON.stringify(state),
        setUnifiedPushEnvironmentLabels: async () => JSON.stringify(state),
        getUnifiedPushDistributors: async () => ["io.heckel.ntfy"],
      },
      "t3code",
    );

    const registerCalls: string[] = [];
    const unregisterCalls: string[] = [];
    const runtime = Atom.runtime(Layer.empty);
    const permAtom = Atom.make(true);
    const registerCommand = Object.assign(
      createRuntimeCommand(runtime, {
        label: "test:register",
        execute: (input: { readonly environmentId: EnvironmentId }) =>
          Effect.sync(() => {
            registerCalls.push(input.environmentId);
            return REGISTERED;
          }),
      }),
      { permissionAtom: () => permAtom },
    );
    const unregisterCommand = createRuntimeCommand(runtime, {
      label: "test:unregister",
      execute: (input: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly deviceId: string };
      }) =>
        Effect.sync(() => {
          unregisterCalls.push(`${input.environmentId}:${input.input.deviceId}`);
          return { ...REGISTERED, registered: false };
        }),
    });

    const session = startUnifiedPushSync({
      bridge,
      registry,
      register: registerCommand,
      unregister: unregisterCommand,
      sources: {
        preferencesAtom,
        catalogAtom,
        labelsAtom,
        connectedEnvironmentIdsAtom,
        liveUpdateEnvironmentsAtom,
      },
      updatePreferences: async (transform) => {
        prefs = { ...prefs, ...transform(prefs) };
        registry.set(preferencesAtom, AsyncResult.success(prefs));
      },
      subscribeForeground: () => () => undefined,
    });

    await session.requestSync();
    expect(registerCalls).toEqual([ENV_A]);
    expect(unregisterCalls).toEqual([`${ENV_B}:${DEV_B}`]);
    expect(prefs.unifiedPushBindings).toEqual([{ environmentId: ENV_A, deviceId: DEV_A }]);
    session.dispose();
  });

  it("reconciles catalog-present target drift against native registrations on read", async () => {
    const registry = AtomRegistry.make();
    const prefs: Preferences = {
      unifiedPushEnvironmentIds: [ENV_A, ENV_B],
      unifiedPushBindings: [],
      unifiedPushPendingUnregisters: [],
    };
    const preferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences, unknown>>(
      AsyncResult.success(prefs),
    );
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [ENV_A, { enabled: true, target: { label: "Mac Studio" } }],
        [ENV_B, { enabled: true, target: { label: "NAS" } }],
      ]),
    } as unknown as EnvironmentCatalogState);
    const labelsAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(new Map());
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([ENV_A, ENV_B]);
    const liveUpdateEnvironmentsAtom = Atom.make<ReadonlySet<EnvironmentId>>(
      new Set<EnvironmentId>(),
    );

    const initial = makeState({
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
    });
    const reconciled = makeState({
      registrations: [
        ...initial.registrations,
        {
          environmentId: ENV_B,
          instanceId: "inst-b",
          deviceId: DEV_B,
          phase: "ready",
          endpoint: "https://ntfy.example.test/b",
          secret: SECRET_A,
          activitySubscriptionId: SUB_A,
          revision: 1,
          lastReceivedAt: null,
          error: null,
        },
      ],
    });
    const configureUnifiedPush = vi.fn(async () => JSON.stringify(reconciled));
    const bridge = createUnifiedPushNativeBridge(
      {
        getUnifiedPushState: async () => JSON.stringify(initial),
        configureUnifiedPush,
        refreshUnifiedPush: async () => JSON.stringify(reconciled),
        setUnifiedPushEnvironmentLabels: async () => JSON.stringify(reconciled),
        getUnifiedPushDistributors: async () => ["io.heckel.ntfy"],
      },
      "t3code",
    );
    const runtime = Atom.runtime(Layer.empty);
    const permAtom = Atom.make(true);
    const registerCommand = Object.assign(
      createRuntimeCommand(runtime, {
        label: "test:register-drift",
        execute: () => Effect.succeed(REGISTERED),
      }),
      { permissionAtom: () => permAtom },
    );
    const unregisterCommand = createRuntimeCommand(runtime, {
      label: "test:unregister-drift",
      execute: () => Effect.succeed({ ...REGISTERED, registered: false }),
    });

    const session = startUnifiedPushSync({
      bridge,
      registry,
      register: registerCommand,
      unregister: unregisterCommand,
      sources: {
        preferencesAtom,
        catalogAtom,
        labelsAtom,
        connectedEnvironmentIdsAtom,
        liveUpdateEnvironmentsAtom,
      },
      updatePreferences: async () => undefined,
      subscribeForeground: () => () => undefined,
    });

    await session.requestSync();
    expect(configureUnifiedPush).toHaveBeenCalledWith(
      "t3code",
      true,
      "io.heckel.ntfy",
      JSON.stringify([ENV_A, ENV_B]),
    );
    session.dispose();
  });

  it("still prunes extra native instances when persisted error is permission_denied", async () => {
    const registry = AtomRegistry.make();
    const prefs: Preferences = {
      unifiedPushEnvironmentIds: [ENV_B],
      unifiedPushBindings: [],
      unifiedPushPendingUnregisters: [],
    };
    const preferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences, unknown>>(
      AsyncResult.success(prefs),
    );
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [ENV_A, { enabled: true, target: { label: "Mac Studio" } }],
        [ENV_B, { enabled: true, target: { label: "NAS" } }],
      ]),
    } as unknown as EnvironmentCatalogState);
    const labelsAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(new Map());
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([ENV_B]);
    const liveUpdateEnvironmentsAtom = Atom.make<ReadonlySet<EnvironmentId>>(
      new Set<EnvironmentId>(),
    );
    const initial = makeState({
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
          secret: SECRET_A,
          activitySubscriptionId: SUB_A,
          revision: 1,
          lastReceivedAt: null,
          error: "permission_denied",
        },
      ],
    });
    const pruned = makeState({
      error: "permission_denied",
      registrations: [initial.registrations[1]!],
    });
    const configureUnifiedPush = vi.fn(async () => JSON.stringify(pruned));
    const bridge = createUnifiedPushNativeBridge(
      {
        getUnifiedPushState: async () => JSON.stringify(initial),
        configureUnifiedPush,
        refreshUnifiedPush: async () => JSON.stringify(pruned),
        setUnifiedPushEnvironmentLabels: async () => JSON.stringify(pruned),
        getUnifiedPushDistributors: async () => ["io.heckel.ntfy"],
      },
      "t3code",
    );
    const runtime = Atom.runtime(Layer.empty);
    const permAtom = Atom.make(true);
    const registerCommand = Object.assign(
      createRuntimeCommand(runtime, {
        label: "test:register-prune",
        execute: () => Effect.succeed(REGISTERED),
      }),
      { permissionAtom: () => permAtom },
    );
    const unregisterCommand = createRuntimeCommand(runtime, {
      label: "test:unregister-prune",
      execute: () => Effect.succeed({ ...REGISTERED, registered: false }),
    });

    const session = startUnifiedPushSync({
      bridge,
      registry,
      register: registerCommand,
      unregister: unregisterCommand,
      sources: {
        preferencesAtom,
        catalogAtom,
        labelsAtom,
        connectedEnvironmentIdsAtom,
        liveUpdateEnvironmentsAtom,
      },
      updatePreferences: async () => undefined,
      subscribeForeground: () => () => undefined,
    });

    await session.requestSync();
    expect(configureUnifiedPush).toHaveBeenCalledWith(
      "t3code",
      true,
      "io.heckel.ntfy",
      JSON.stringify([ENV_B]),
    );
    session.dispose();
  });
});
