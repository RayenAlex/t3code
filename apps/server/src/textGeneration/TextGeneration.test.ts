import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const makeStaticSnapshot = (snapshot: ServerProvider): ManagedServerProvider => ({
  resolveMaintenance: () =>
    Effect.succeed({ provider: snapshot.driver, packageName: null, update: null }),
  getSnapshot: Effect.succeed(snapshot),
  refresh: Effect.succeed(snapshot),
  streamChanges: Stream.empty,
  applyUsageLimits: () => Effect.void,
});

const makeTestOrchestrationAdapter = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
  StubAdapter.make({
    key: instanceId,
    config: { driver },
    calls: Calls.make(Quiescence.makeController().tracker),
    turns: new Map(),
  });

const makeRecordingTextGeneration = (
  calls: ModelSelection[],
  replyJson: string,
  options: { readonly investigatesCheckout?: boolean } = {},
) => {
  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.sync(() => {
      calls.push(request.modelSelection);
    }).pipe(Effect.andThen(TextGenerationOperations.decodeJsonReply(request, "Test", replyJson)));
  return TextGenerationOperations.fromRunner(
    "Test",
    options.investigatesCheckout === false
      ? TextGenerationOperations.withoutInvestigation("Test", runner)
      : runner,
  );
};

const layerProviderInstanceRegistry = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

const layerEmptySourceControlRegistry = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
      TestSourceControlHost.layer(),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-text-generation-test-" }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "not installed",
  "disabled",
  "disabled, thread default model cannot generate text",
  "disabled, fallback disabled for project",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const instances: ProviderInstance[] = [primary, fallback].map((instanceId) => {
      const driver = ProviderDriverKind.make(instanceId === primary ? "codex" : "claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(primaryState === "pending" && instanceId === primary
          ? { installed: false, status: "warning", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "not installed" && instanceId === primary
          ? { installed: false, status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "disabled, thread default model cannot generate text" &&
        instanceId === fallback
          ? {
              models: [
                {
                  slug: threadDefault.model,
                  name: threadDefault.model,
                  isCustom: true,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...(primaryState.startsWith("disabled") && instanceId === primary
          ? { enabled: false, status: "disabled" }
          : {}),
        ...(primaryState === "exhausted" && instanceId === primary
          ? {
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(snapshot),
        orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
        textGeneration: makeRecordingTextGeneration(
          calls,
          JSON.stringify({ title: "Generated title" }),
        ),
      };
    });
    const settingsLayer = ServerSettings.layerTest({
      providerInstances: {
        [fallback]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: [threadDefault.model] },
        },
      },
      defaultModelSelection: threadDefault,
      ...(primaryState === "disabled, fallback disabled for project"
        ? {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [fallback]: { enabled: false } } },
            },
          }
        : {}),
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderInstanceRegistry(instances),
          TextGenerators.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected http request")),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
          layerEmptySourceControlRegistry,
          ProviderInstallationGate.layer,
        ).pipe(Layer.provideMerge(settingsLayer)),
      ),
    );
    const generated = yield* service
      .generateThreadTitle({
        cwd: "/tmp",
        message: "hello",
        linkedContext: "",
        modelSelection:
          primaryState === "disabled, thread default model cannot generate text"
            ? threadDefault
            : selection,
        projectId,
      })
      .pipe(Effect.exit);
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ title: "Generated title" }));
    expect(calls).toEqual([
      primaryState === "ready" || primaryState === "pending"
        ? selection
        : primaryState === "disabled, thread default model cannot generate text"
          ? {
              instanceId: fallback,
              model:
                DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")],
            }
          : threadDefault,
    ]);
  }),
);

it.effect.each(["openrouter", "opencode"] as const)(
  "a review guide aimed at %s falls back to an agent that can read the checkout",
  (writer) =>
    Effect.gen(function* () {
      const claude = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      const calls: ModelSelection[] = [];
      const claudeSnapshot: ServerProvider = {
        instanceId: claude,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
      };
      const instance = {
        instanceId: claude,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: claude },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(claudeSnapshot),
        orchestrationAdapter: makeTestOrchestrationAdapter(claude, driver),
        investigatesCheckout: true,
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] })),
      } satisfies ProviderInstance;
      const writerId = ProviderInstanceId.make(writer);
      const openCodeDriver = ProviderDriverKind.make("opencode");
      const openCode = {
        ...instance,
        instanceId: writerId,
        driverKind: openCodeDriver,
        continuationIdentity: { driverKind: openCodeDriver, continuationKey: writerId },
        snapshot: makeStaticSnapshot({
          ...claudeSnapshot,
          instanceId: writerId,
          driver: openCodeDriver,
          supportsTextGeneration: true,
        }),
        orchestrationAdapter: makeTestOrchestrationAdapter(writerId, openCodeDriver),
        investigatesCheckout: false,
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] }), {
          investigatesCheckout: false,
        }),
      } satisfies ProviderInstance;
      const serviceWith = (instances: ReadonlyArray<ProviderInstance>) =>
        TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerProviderInstanceRegistry(instances),
              TextGenerators.layer.pipe(
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("a text generator cannot investigate")),
                  ),
                ),
                Layer.provide(NodeServices.layer),
                Layer.provide(NodeCrypto.layer),
              ),
              layerEmptySourceControlRegistry,
              ProviderInstallationGate.layer,
            ).pipe(
              Layer.provideMerge(
                ServerSettings.layerTest({
                  textGenerators: {
                    [ProviderInstanceId.make("openrouter")]: {
                      kind: "openaiCompatible",
                      baseUrl: "https://openrouter.test/v1",
                      apiKey: "test-key",
                      enabled: true,
                    },
                  },
                }),
              ),
            ),
          ),
        );
      const input = {
        cwd: "/tmp",
        projectCwd: "/tmp",
        number: 1,
        title: "Change",
        description: "",
        baseBranch: "main",
        baseCommit: "abc",
        settledReview: "",
        modelSelection: { instanceId: writerId, model: "some/model" },
      };
      const writers = writer === "opencode" ? [openCode] : [];
      yield* (yield* serviceWith([...writers, instance])).generateReviewGuide(input);
      expect(calls.map((selection) => selection.instanceId)).toEqual([claude]);

      // With no agent ready, it says what is missing instead of calling the selected writer.
      const failure = yield* Effect.flip((yield* serviceWith(writers)).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);

it.effect("a provider update does not hold a branch name past its timeout", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const calls: ModelSelection[] = [];
    const instance = {
      instanceId,
      driverKind: driver,
      continuationIdentity: { driverKind: driver, continuationKey: instanceId },
      displayName: undefined,
      enabled: true,
      snapshot: makeStaticSnapshot({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
      }),
      orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
      textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ branch: "named" })),
    } satisfies ProviderInstance;
    const gate = ProviderInstallationGate.make({
      isInstalling: () => Effect.succeed(false),
      hold: () => Effect.void,
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderInstanceRegistry([instance]),
          TextGenerators.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected http request")),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
          layerEmptySourceControlRegistry,
          Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, gate),
        ).pipe(Layer.provideMerge(ServerSettings.layerTest({}))),
      ),
    );
    const installing = yield* Deferred.make<void>();
    const update = yield* gate
      .update(
        [instanceId],
        Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(installing);
    const generate = service.generateBranchName({
      cwd: "/tmp",
      message: "hello",
      modelSelection: { instanceId, model: "chat-model" },
      responseTimeout: "20 seconds",
    });

    const blocked = yield* generate.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    expect((yield* Fiber.join(blocked)).detail).toBe("Timed out after 20 seconds.");
    expect(calls).toEqual([]);

    yield* Fiber.interrupt(update);
    expect((yield* generate).branch).toContain("named");
  }),
);

it.effect(
  "an extraction refused its text generator never reaches a provider instance of the same id",
  () =>
    Effect.gen(function* () {
      const shared = ProviderInstanceId.make("shared");
      const driver = ProviderDriverKind.make("codex");
      const agentCalls: ModelSelection[] = [];
      const instance = {
        instanceId: shared,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: shared },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot({
          instanceId: shared,
          driver,
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          version: null,
          checkedAt: "1970-01-01T00:00:00Z",
          models: [],
          slashCommands: [],
          skills: [],
        }),
        orchestrationAdapter: makeTestOrchestrationAdapter(shared, driver),
        textGeneration: makeRecordingTextGeneration(
          agentCalls,
          '{"entries":[{"category":"LESSONS","title":"from the agent","body":"A durable lesson.","tags":[],"files":[],"supersedesEntryId":null}]}',
        ),
      } satisfies ProviderInstance;
      const prompts: string[] = [];
      const upstream: typeof fetch = async (_url, init) => {
        prompts.push(JSON.parse(String(init?.body)).messages[0].content);
        return Response.json({
          choices: [
            {
              message: {
                content:
                  '{"entries":[{"category":"LESSONS","title":"from the API","body":"A durable lesson.","tags":[],"files":[],"supersedesEntryId":null}]}',
              },
            },
          ],
        });
      };
      const ROUTE = { kind: "openaiCompatible", baseUrl: "https://api.test/v1" } as const;
      const HTTP_ROUTE = {
        kind: "http",
        instanceId: shared,
        generatorKind: "openaiCompatible",
        baseUrl: "https://api.test/v1",
        includesConversationSummary: false,
      } as const;
      const { service, settings } = yield* Effect.gen(function* () {
        return {
          service: yield* TextGeneration.make,
          settings: yield* ServerSettings.ServerSettingsService,
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerProviderInstanceRegistry([instance]),
            TextGenerators.layer.pipe(
              Layer.provide(
                FetchHttpClient.layer.pipe(
                  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, upstream)),
                ),
              ),
              Layer.provide(NodeServices.layer),
              Layer.provide(NodeCrypto.layer),
            ),
            layerEmptySourceControlRegistry,
            ProviderInstallationGate.layer,
          ).pipe(
            Layer.provideMerge(
              ServerSettings.layerTest({
                textGenerators: {
                  [shared]: { ...ROUTE, apiKey: "secret", enabled: true },
                },
                projectMemoryHttpGrants: {
                  [shared]: { ...ROUTE, includeConversationSummary: false },
                },
              }),
            ),
          ),
        ),
      );
      const extract = (expectedRoute?: typeof HTTP_ROUTE) =>
        service.extractProjectMemory({
          cwd: "/tmp",
          explicitNotes: [],
          checkpointFiles: [],
          modelSelection: { instanceId: shared, model: "group/memory" },
          ...(expectedRoute === undefined ? {} : { expectedRoute }),
        });
      const refused = (error: TextGenerationError) =>
        TextGenerators.isProjectMemoryExtractionRouteRefusal(error);

      // Granted: the HTTP generator answers, the agent of the same id never hears of it, and the
      // routing metadata stays out of the prompt.
      expect((yield* extract(HTTP_ROUTE)).entries[0]?.title).toBe("from the API");
      expect(agentCalls).toEqual([]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain("https://api.test/v1");
      expect(prompts[0]).not.toContain("openaiCompatible");
      expect(prompts[0]).not.toContain("expectedRoute");
      expect(prompts[0]).not.toContain("includesConversationSummary");

      // The generator goes away after the route was authorized: refused, not handed to the agent.
      yield* settings.updateSettings({ textGenerators: { [shared]: null } });
      expect(refused(yield* Effect.flip(extract(HTTP_ROUTE)))).toBe(true);
      expect(agentCalls).toEqual([]);

      // Back without a grant, and asked for nothing in particular: still refused, still no agent.
      yield* settings.updateSettings({
        textGenerators: { [shared]: { ...ROUTE, apiKey: "secret", enabled: true } },
      });
      expect(refused(yield* Effect.flip(extract()))).toBe(true);
      expect(agentCalls).toEqual([]);
      expect(prompts).toHaveLength(1);

      // With no text generator at all, the agent extracts as it always did.
      yield* settings.updateSettings({ textGenerators: { [shared]: null } });
      expect((yield* extract()).entries[0]?.title).toBe("from the agent");
      expect(prompts).toHaveLength(1);
    }),
);

it.effect(
  "a retry checks the grant again, so excerpts revoked between attempts are not resent",
  () =>
    Effect.gen(function* () {
      const shared = ProviderInstanceId.make("shared");
      const driver = ProviderDriverKind.make("codex");
      const agentCalls: ModelSelection[] = [];
      const instance = {
        instanceId: shared,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: shared },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot({
          instanceId: shared,
          driver,
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          version: null,
          checkedAt: "1970-01-01T00:00:00Z",
          models: [],
          slashCommands: [],
          skills: [],
        }),
        orchestrationAdapter: makeTestOrchestrationAdapter(shared, driver),
        textGeneration: makeRecordingTextGeneration(agentCalls, '{"entries":[]}'),
      } satisfies ProviderInstance;
      const prompts: string[] = [];
      const firstAttemptAnswered = yield* Deferred.make<void>();
      const upstream: typeof fetch = async (_url, init) => {
        prompts.push(JSON.parse(String(init?.body)).messages[0].content);
        Deferred.doneUnsafe(firstAttemptAnswered, Exit.void);
        // A transient failure, so the extraction retries.
        return Response.json({ error: { message: "try again" } }, { status: 500 });
      };
      const gate = ProviderInstallationGate.make({
        isInstalling: () => Effect.succeed(false),
        hold: () => Effect.void,
      });
      const withExcerpts = {
        kind: "http",
        instanceId: shared,
        generatorKind: "openaiCompatible",
        baseUrl: "https://api.test/v1",
        includesConversationSummary: true,
      } as const;
      const { service, settings } = yield* Effect.gen(function* () {
        return {
          service: yield* TextGeneration.make,
          settings: yield* ServerSettings.ServerSettingsService,
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerProviderInstanceRegistry([instance]),
            TextGenerators.layer.pipe(
              Layer.provide(
                FetchHttpClient.layer.pipe(
                  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, upstream)),
                ),
              ),
              Layer.provide(NodeServices.layer),
              Layer.provide(NodeCrypto.layer),
            ),
            layerEmptySourceControlRegistry,
            Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, gate),
          ).pipe(
            Layer.provideMerge(
              ServerSettings.layerTest({
                textGenerators: {
                  [shared]: {
                    kind: "openaiCompatible",
                    baseUrl: "https://api.test/v1",
                    apiKey: "secret",
                    enabled: true,
                  },
                },
                projectMemoryHttpGrants: {
                  [shared]: {
                    kind: "openaiCompatible",
                    baseUrl: "https://api.test/v1",
                    includeConversationSummary: true,
                  },
                },
              }),
            ),
          ),
        ),
      );

      const pending = yield* Effect.forkChild(
        service
          .extractProjectMemory({
            cwd: "/tmp",
            explicitNotes: [],
            checkpointFiles: [],
            modelSelection: { instanceId: shared, model: "group/memory" },
            expectedRoute: withExcerpts,
          })
          .pipe(Effect.result),
      );
      yield* Deferred.await(firstAttemptAnswered);
      expect(prompts).toHaveLength(1);

      // The permission for excerpts is turned off before the retry is built.
      yield* settings.updateSettings({
        projectMemoryHttpGrants: {
          [shared]: {
            kind: "openaiCompatible",
            baseUrl: "https://api.test/v1",
            includeConversationSummary: false,
          },
        },
      });
      yield* TestClock.adjust("10 seconds");
      const outcome = yield* Fiber.join(pending);
      assert.isTrue(Result.isFailure(outcome));
      assert.isTrue(
        TextGenerators.isProjectMemoryExtractionRouteRefusal(
          Result.isFailure(outcome) ? outcome.failure : null,
        ),
      );
      // Attempt one sent; the retry was refused before anything else was.
      expect(prompts).toHaveLength(1);
      expect(agentCalls).toEqual([]);
    }),
);
