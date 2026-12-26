import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "./providerStatusCache.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const layerUnusedMutator = Layer.effect(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  ProviderInstanceRegistry.makeProviderInstanceRegistry<never>({
    drivers: [],
    configMap: {},
  }).pipe(Effect.map(({ mutator }) => mutator)),
).pipe(Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })));

const layerForkHome = Layer.effect(
  HostProcess.HomeDirectory,
  Effect.gen(function* () {
    return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  }),
).pipe(Layer.provide(NodeServices.layer));

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    ModelManifest.layerTest,
    ProviderLatestVersions.layer,
    ServerSettingsModule.layerTest(),
    layerForkHome,
  ),
)("ProviderRegistry fork extensions", (it) => {
  it.effect("publishes a new label for an instance the registry kept live", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("antigravity");
      const instanceId = ProviderInstanceId.make("account-a");
      let displayName = "Account A";
      const instance: ProviderInstance = {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: "antigravity:account-a" },
        get displayName() {
          return displayName;
        },
        enabled: true,
        snapshot: {
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: driver,
                packageName: null,
              }),
            ),
          getSnapshot: Effect.sync(() => ({
            instanceId,
            driver,
            displayName,
            status: "ready" as const,
            enabled: true,
            installed: true,
            auth: { status: "authenticated" as const },
            checkedAt: "1970-01-01T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          })),
          refresh: Effect.die("unused"),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      };
      const changes = yield* PubSub.unbounded<void>();
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const services = yield* Layer.build(
        ProviderRegistry.layer.pipe(
          Layer.provide(layerUnusedMutator),
          Layer.provideMerge(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              getInstance: () => Effect.succeed(instance),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.fromPubSub(changes),
              subscribeChanges: PubSub.subscribe(changes),
            }),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-label-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ).pipe(Scope.provide(scope));
      const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
      const relabelled = yield* registry.streamChanges.pipe(
        Stream.filter((providers) => providers[0]?.displayName === "Account B"),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      displayName = "Account B";
      yield* PubSub.publish(changes, undefined);
      assert.isTrue(Option.isSome(yield* Fiber.join(relabelled)));
    }),
  );

  it.effect(
    "isolates Antigravity direct and relay caches on mode switch and updates relay display names immediately on rebuild",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("antigravity");
        const instanceId = ProviderInstanceId.make("antigravity_relay_switch");
        const makeSnapshot = (input: {
          readonly continuationKey: string;
          readonly status: ServerProvider["status"];
          readonly auth: ServerProvider["auth"];
          readonly models: ServerProvider["models"];
          readonly version?: string | null;
          readonly slashCommands?: ServerProvider["slashCommands"];
        }): ServerProvider => ({
          instanceId,
          driver,
          displayName: "Antigravity",
          continuation: { groupKey: input.continuationKey },
          status: input.status,
          enabled: true,
          installed: true,
          auth: input.auth,
          checkedAt: "2026-12-01T00:00:00.000Z",
          version: input.version ?? null,
          models: input.models,
          slashCommands: input.slashCommands ?? [],
          skills: [],
        });
        const makeInstance = (input: {
          readonly scope?: string | undefined;
          readonly continuationKey: string;
          readonly snapshot: ServerProvider;
          readonly reconcileCachedSnapshot?: ProviderInstance["reconcileCachedSnapshot"];
        }): ProviderInstance => ({
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: input.continuationKey },
          displayName: "Antigravity",
          enabled: true,
          statusCacheScope: input.scope,
          ...(input.reconcileCachedSnapshot === undefined
            ? {}
            : { reconcileCachedSnapshot: input.reconcileCachedSnapshot }),
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(input.snapshot),
            refresh: Effect.succeed(input.snapshot),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });

        const directKey = `antigravity:instance:${instanceId}`;
        const relayKey = `${directKey}:relay`;
        const directReady = makeInstance({
          continuationKey: directKey,
          snapshot: makeSnapshot({
            continuationKey: directKey,
            status: "ready",
            auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
            version: "1.5.12",
            slashCommands: [{ name: "goal", description: "Goal" }],
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
          }),
        });
        const currentInstance = yield* Ref.make<ProviderInstance>(directReady);
        const changes = yield* PubSub.unbounded<void>();
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const services = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: (id) =>
                  id === instanceId ? Ref.get(currentInstance) : Effect.undefined,
                listInstances: Ref.get(currentInstance).pipe(Effect.map((inst) => [inst])),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-relay-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));
        const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));

        assert.deepStrictEqual(
          (yield* registry.getProviders)[0]?.models.map((m) => m.slug),
          ["gemini-4-neon"],
        );

        const relayUnauth = makeInstance({
          scope: "relay",
          continuationKey: relayKey,
          snapshot: makeSnapshot({
            continuationKey: relayKey,
            status: "warning",
            auth: { status: "unknown", type: "oauth-personal" },
            models: [],
          }),
        });
        yield* Ref.set(currentInstance, relayUnauth);
        yield* PubSub.publish(changes, undefined);
        const afterEnableRelay = yield* registry.refreshInstance(instanceId);
        assert.strictEqual(afterEnableRelay[0]?.status, "warning");
        assert.strictEqual(afterEnableRelay[0]?.auth.status, "unknown");
        assert.deepStrictEqual(afterEnableRelay[0]?.models, []);

        const relayAuthed = makeInstance({
          scope: "relay",
          continuationKey: relayKey,
          snapshot: makeSnapshot({
            continuationKey: relayKey,
            status: "ready",
            auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
            version: "1.5.12",
            slashCommands: [{ name: "goal", description: "Goal" }],
            models: [
              {
                slug: "t3-agy-relay-planner",
                name: "Orchestrator (gemini-4-neon)",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
              {
                slug: "t3-agy-relay-executor",
                name: "Orchestrator executor (gpt-5.4)",
                isCustom: false,
                capabilities: null,
              },
            ],
          }),
        });
        yield* Ref.set(currentInstance, relayAuthed);
        yield* PubSub.publish(changes, undefined);
        const afterRelayAuth = yield* registry.refreshInstance(instanceId);
        assert.deepStrictEqual(
          afterRelayAuth[0]?.models.map((m) => m.name),
          ["Orchestrator (gemini-4-neon)", "Orchestrator executor (gpt-5.4)"],
        );

        const relayEdited = makeInstance({
          scope: "relay",
          continuationKey: relayKey,
          snapshot: makeSnapshot({
            continuationKey: relayKey,
            status: "warning",
            auth: { status: "unknown", type: "oauth-personal" },
            models: [],
          }),
          reconcileCachedSnapshot: (cached) => ({
            ...cached,
            models: [
              {
                slug: "t3-agy-relay-planner",
                name: "Orchestrator (gemini-4-neon)",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
              {
                slug: "t3-agy-relay-executor",
                name: "Orchestrator executor (claude-sonnet-5-5-high)",
                isCustom: false,
                capabilities: null,
              },
            ],
          }),
        });
        yield* Ref.set(currentInstance, relayEdited);
        yield* PubSub.publish(changes, undefined);
        const afterRelayEdit = yield* registry.refreshInstance(instanceId);
        assert.strictEqual(afterRelayEdit[0]?.status, "ready");
        assert.strictEqual(afterRelayEdit[0]?.auth.status, "authenticated");
        assert.strictEqual(afterRelayEdit[0]?.version, "1.5.12");
        assert.deepStrictEqual(
          afterRelayEdit[0]?.slashCommands.map((c) => c.name),
          ["goal"],
        );
        assert.deepStrictEqual(
          afterRelayEdit[0]?.models.map((m) => ({ slug: m.slug, name: m.name })),
          [
            { slug: "t3-agy-relay-planner", name: "Orchestrator (gemini-4-neon)" },
            {
              slug: "t3-agy-relay-executor",
              name: "Orchestrator executor (claude-sonnet-5-5-high)",
            },
          ],
        );

        const directCold = makeInstance({
          continuationKey: directKey,
          snapshot: makeSnapshot({
            continuationKey: directKey,
            status: "warning",
            auth: { status: "unknown", type: "oauth-personal" },
            models: [],
          }),
        });
        yield* Ref.set(currentInstance, directCold);
        yield* PubSub.publish(changes, undefined);
        const afterRelayOff = yield* registry.refreshInstance(instanceId);
        assert.strictEqual(afterRelayOff[0]?.status, "ready");
        assert.strictEqual(afterRelayOff[0]?.auth.status, "authenticated");
        assert.deepStrictEqual(
          afterRelayOff[0]?.models.map((m) => m.slug),
          ["gemini-4-neon"],
        );
        assert.deepStrictEqual(
          afterRelayOff[0]?.slashCommands.map((c) => c.name),
          ["goal"],
        );
      }),
  );

  it.effect(
    "triggers background model warmup only when an installed instance has no cached models and never persists modelsPending",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("antigravity");
        const instanceId = ProviderInstanceId.make("antigravity_warmup_gate");
        const directKey = `antigravity:instance:${instanceId}`;
        const relayKey = `${directKey}:relay`;
        const makeSnapshot = (input: {
          readonly continuationKey: string;
          readonly status: ServerProvider["status"];
          readonly auth: ServerProvider["auth"];
          readonly models: ServerProvider["models"];
          readonly modelsPending?: boolean;
        }): ServerProvider => ({
          instanceId,
          driver,
          displayName: "Antigravity",
          continuation: { groupKey: input.continuationKey },
          status: input.status,
          enabled: true,
          installed: true,
          auth: input.auth,
          checkedAt: "2026-12-01T00:00:00.000Z",
          version: "1.5.12",
          models: input.models,
          ...(input.modelsPending === true ? { modelsPending: true } : {}),
          slashCommands: [],
          skills: [],
        });

        const coldWarmupCalls = yield* Ref.make(0);
        const relayWarmupCalls = yield* Ref.make(0);
        const hydratedWarmupCalls = yield* Ref.make(0);
        const pendingSnapshot = yield* Deferred.make<ServerProvider>();
        const pendingApplied = yield* Deferred.make<void>();
        const coldSnapshotRef = yield* Ref.make<ServerProvider>(
          makeSnapshot({
            continuationKey: directKey,
            status: "warning",
            auth: { status: "unknown", type: "oauth-personal" },
            models: [],
          }),
        );
        const coldInstance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: directKey },
          displayName: "Antigravity",
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Ref.get(coldSnapshotRef),
            refresh: Ref.get(coldSnapshotRef),
            streamChanges: Stream.fromEffect(Deferred.await(pendingSnapshot)).pipe(
              Stream.ensuring(Deferred.succeed(pendingApplied, undefined)),
            ),
            applyUsageLimits: () => Effect.void,
          },
          warmUpModels: () =>
            Ref.update(coldWarmupCalls, (count) => count + 1).pipe(
              Effect.andThen(
                Ref.updateAndGet(coldSnapshotRef, (current) => ({
                  ...current,
                  modelsPending: true,
                })),
              ),
              Effect.flatMap((pending) => Deferred.succeed(pendingSnapshot, pending)),
              Effect.asVoid,
            ),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };

        const currentInstance = yield* Ref.make<ProviderInstance>(coldInstance);
        const changes = yield* PubSub.unbounded<void>();
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const services = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: (id) =>
                  id === instanceId ? Ref.get(currentInstance) : Effect.undefined,
                listInstances: Ref.get(currentInstance).pipe(Effect.map((inst) => [inst])),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-warmup-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;

          assert.strictEqual(yield* Ref.get(coldWarmupCalls), 1);
          yield* Deferred.await(pendingApplied);
          const afterPending = yield* registry.refreshInstance(instanceId);
          assert.strictEqual(afterPending[0]?.modelsPending, true);
          const directCachePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId,
          });
          const persistedWhilePending = yield* readProviderStatusCache(directCachePath);
          assert.strictEqual(persistedWhilePending?.modelsPending, undefined);

          const directReadySnapshot = makeSnapshot({
            continuationKey: directKey,
            status: "ready",
            auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
          });
          yield* Ref.set(coldSnapshotRef, directReadySnapshot);
          yield* registry.refreshInstance(instanceId);
          assert.deepStrictEqual(
            (yield* readProviderStatusCache(directCachePath))?.models.map((model) => model.slug),
            ["gemini-4-neon"],
          );

          const relayColdInstance: ProviderInstance = {
            ...coldInstance,
            statusCacheScope: "relay",
            continuationIdentity: { driverKind: driver, continuationKey: relayKey },
            snapshot: {
              ...coldInstance.snapshot,
              getSnapshot: Effect.succeed(
                makeSnapshot({
                  continuationKey: relayKey,
                  status: "warning",
                  auth: { status: "unknown", type: "oauth-personal" },
                  models: [],
                }),
              ),
              refresh: Effect.succeed(
                makeSnapshot({
                  continuationKey: relayKey,
                  status: "warning",
                  auth: { status: "unknown", type: "oauth-personal" },
                  models: [],
                }),
              ),
              streamChanges: Stream.empty,
            },
            warmUpModels: () => Ref.update(relayWarmupCalls, (count) => count + 1),
          };
          yield* Ref.set(currentInstance, relayColdInstance);
          yield* PubSub.publish(changes, undefined);
          yield* registry.refreshInstance(instanceId);
          assert.isAbove(yield* Ref.get(relayWarmupCalls), 0);

          const directHydratedInstance: ProviderInstance = {
            ...coldInstance,
            statusCacheScope: undefined,
            continuationIdentity: { driverKind: driver, continuationKey: directKey },
            snapshot: {
              ...coldInstance.snapshot,
              getSnapshot: Effect.succeed(
                makeSnapshot({
                  continuationKey: directKey,
                  status: "warning",
                  auth: { status: "unknown", type: "oauth-personal" },
                  models: [],
                }),
              ),
              refresh: Effect.succeed(
                makeSnapshot({
                  continuationKey: directKey,
                  status: "warning",
                  auth: { status: "unknown", type: "oauth-personal" },
                  models: [],
                }),
              ),
              streamChanges: Stream.empty,
            },
            warmUpModels: () => Ref.update(hydratedWarmupCalls, (count) => count + 1),
          };
          yield* Ref.set(currentInstance, directHydratedInstance);
          yield* PubSub.publish(changes, undefined);
          const restored = yield* registry.refreshInstance(instanceId);
          assert.deepStrictEqual(
            restored[0]?.models.map((m) => m.slug),
            ["gemini-4-neon"],
          );
          assert.strictEqual(yield* Ref.get(hydratedWarmupCalls), 0);
        }).pipe(Effect.provide(services));
      }),
  );

  it.effect("reports a provider's mode limits, and none where it has no say", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude");
      const driver = ProviderDriverKind.make("claudeCode");
      const provider: ServerProvider = {
        instanceId,
        driver,
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "1970-01-01T00:00:00.000Z",
        version: "1.0.0",
        models: [],
        slashCommands: [],
        skills: [],
      };
      const instance: ProviderInstance = {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: "claude:mode-limits" },
        displayName: undefined,
        enabled: true,
        snapshot: {
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: driver,
                packageName: null,
              }),
            ),
          getSnapshot: Effect.succeed(provider),
          refresh: Effect.succeed(provider),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      };
      const instances = yield* Ref.make([instance]);
      const changes = yield* PubSub.unbounded<void>();
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const services = yield* Layer.build(
        ProviderRegistry.layer.pipe(
          Layer.provide(layerUnusedMutator),
          Layer.provideMerge(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              getInstance: (id) =>
                Ref.get(instances).pipe(Effect.map((all) => all.find((i) => i.instanceId === id))),
              listInstances: Ref.get(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.fromPubSub(changes),
              subscribeChanges: PubSub.subscribe(changes),
            }),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-provider-registry-mode-limits-",
            }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ).pipe(Scope.provide(scope));
      const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
      const limitsOf = (id: ProviderInstanceId) =>
        registry.runtimeModeLimits({ instanceId: id, scanCwd: "/workspace" });
      assert.deepEqual(yield* limitsOf(instanceId), []);
      assert.deepEqual(yield* limitsOf(ProviderInstanceId.make("removed")), []);
      yield* Ref.set(instances, [
        {
          ...instance,
          runtimeModeLimitsForCwd: (cwd) =>
            Effect.succeed(
              cwd === "/workspace" ? [{ mode: "auto", reason: "project-settings" }] : [],
            ),
        },
      ]);
      assert.deepEqual(yield* limitsOf(instanceId), [{ mode: "auto", reason: "project-settings" }]);
    }),
  );
});
