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

const HTTP_ROUTE = { kind: "openaiCompatible", baseUrl: "https://api.test/v1" } as const;

/**
 * An extraction served by a granted HTTP generator, with a coding agent under the same id that
 * must never be asked.
 */
const gatewayExtraction = (options: {
  readonly upstream: typeof fetch;
  readonly agentReply: string;
  readonly summaryAllowed: boolean;
}) =>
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
      textGeneration: makeRecordingTextGeneration(agentCalls, options.agentReply),
    } satisfies ProviderInstance;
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
                Layer.provide(Layer.succeed(FetchHttpClient.Fetch, options.upstream)),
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
                [shared]: { ...HTTP_ROUTE, apiKey: "secret", enabled: true },
              },
              projectMemoryHttpGrants: {
                [shared]: { ...HTTP_ROUTE, includeConversationSummary: options.summaryAllowed },
              },
            }),
          ),
        ),
      ),
    );
    const route = {
      kind: "http",
      instanceId: shared,
      generatorKind: HTTP_ROUTE.kind,
      baseUrl: HTTP_ROUTE.baseUrl,
      includesConversationSummary: options.summaryAllowed,
    } as const;
    return {
      agentCalls,
      settings,
      route,
      extract: (expectedRoute?: typeof route) =>
        service.extractProjectMemory({
          cwd: "/tmp",
          explicitNotes: [],
          checkpointFiles: [],
          modelSelection: { instanceId: shared, model: "group/memory" },
          ...(expectedRoute === undefined ? {} : { expectedRoute }),
        }),
    };
  });

it.effect(
  "an extraction refused its text generator never reaches a provider instance of the same id",
  () =>
    Effect.gen(function* () {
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
      const { agentCalls, settings, route, extract } = yield* gatewayExtraction({
        upstream,
        agentReply:
          '{"entries":[{"category":"LESSONS","title":"from the agent","body":"A durable lesson.","tags":[],"files":[],"supersedesEntryId":null}]}',
        summaryAllowed: false,
      });
      const refused = (error: TextGenerationError) =>
        TextGenerators.isProjectMemoryExtractionRouteRefusal(error);

      // Granted: the HTTP generator answers, the agent of the same id never hears of it, and the
      // routing metadata stays out of the prompt.
      expect((yield* extract(route)).entries[0]?.title).toBe("from the API");
      expect(agentCalls).toEqual([]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain("https://api.test/v1");
      expect(prompts[0]).not.toContain("openaiCompatible");
      expect(prompts[0]).not.toContain("expectedRoute");
      expect(prompts[0]).not.toContain("includesConversationSummary");

      // The generator goes away after the route was authorized: refused, not handed to the agent.
      yield* settings.updateSettings({ textGenerators: { [route.instanceId]: null } });
      expect(refused(yield* Effect.flip(extract(route)))).toBe(true);
      expect(agentCalls).toEqual([]);

      // Back without a grant, and asked for nothing in particular: still refused, still no agent.
      yield* settings.updateSettings({
        textGenerators: { [route.instanceId]: { ...HTTP_ROUTE, apiKey: "secret", enabled: true } },
      });
      expect(refused(yield* Effect.flip(extract()))).toBe(true);
      expect(agentCalls).toEqual([]);
      expect(prompts).toHaveLength(1);

      // With no text generator at all, the agent extracts as it always did.
      yield* settings.updateSettings({ textGenerators: { [route.instanceId]: null } });
      expect((yield* extract()).entries[0]?.title).toBe("from the agent");
      expect(prompts).toHaveLength(1);
    }),
);

it.effect.each([
  {
    failure: "a transient failure",
    reply: () => Response.json({ error: { message: "try again" } }, { status: 500 }),
  },
  {
    failure: "a reply with the wrong structure",
    reply: () =>
      Response.json({
        choices: [{ message: { content: '{"entries":[{"category":"LESSONS"}]}' } }],
      }),
  },
])(
  "a retry after $failure checks the grant again, so excerpts revoked between attempts are not resent",
  (failed) =>
    Effect.gen(function* () {
      const prompts: string[] = [];
      const firstAttemptAnswered = yield* Deferred.make<void>();
      const upstream: typeof fetch = async (_url, init) => {
        prompts.push(JSON.parse(String(init?.body)).messages[0].content);
        Deferred.doneUnsafe(firstAttemptAnswered, Exit.void);
        return failed.reply();
      };
      const { agentCalls, settings, route, extract } = yield* gatewayExtraction({
        upstream,
        agentReply: '{"entries":[]}',
        summaryAllowed: true,
      });

      const pending = yield* Effect.forkChild(extract(route).pipe(Effect.result));
      yield* Deferred.await(firstAttemptAnswered);
      expect(prompts).toHaveLength(1);

      // The permission for excerpts is turned off before the retry is built.
      yield* settings.updateSettings({
        projectMemoryHttpGrants: {
          [route.instanceId]: { ...HTTP_ROUTE, includeConversationSummary: false },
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

const answer = (content: unknown) =>
  Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
const REPLY_ONLY = "REPLY-ONLY-7f3a";
const CORRECTION = "did not follow the required structure";
const REPLIES = {
  // A small model's reply as it came back once: no tags, and each file under "path".
  wrong: () =>
    answer({
      entries: [
        {
          category: "LESSONS",
          title: REPLY_ONLY,
          body: "A durable lesson.",
          files: [{ path: "src/app.ts", line: 3 }],
        },
      ],
    }),
  right: () =>
    answer({
      entries: [
        {
          category: "LESSONS",
          title: "A durable lesson.",
          body: "What was learned.",
          tags: [],
          files: [],
          supersedesEntryId: null,
        },
      ],
    }),
  transient: () => Response.json({ error: { message: "try again" } }, { status: 500 }),
} as const;

type Reply = keyof typeof REPLIES;
it.effect.each([
  { name: "wrong, right", sends: ["wrong", "right"], sent: 2, corrections: [1], ends: "extracted" },
  {
    name: "wrong, wrong",
    sends: ["wrong", "wrong", "right"],
    sent: 2,
    corrections: [1],
    ends: "invalid_output",
  },
  {
    name: "transient, transient, wrong",
    sends: ["transient", "transient", "wrong", "right"],
    sent: 4,
    corrections: [3],
    ends: "extracted",
  },
  {
    name: "wrong, then transient",
    sends: ["wrong", "transient", "transient", "transient"],
    sent: 4,
    corrections: [1],
    ends: "transient",
  },
  {
    name: "transient, wrong, wrong",
    sends: ["transient", "wrong", "wrong"],
    sent: 3,
    corrections: [2],
    ends: "invalid_output",
  },
  {
    name: "wrong, transient, wrong",
    sends: ["wrong", "transient", "wrong"],
    sent: 3,
    corrections: [1],
    ends: "invalid_output",
  },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly sends: ReadonlyArray<Reply>;
  readonly sent: number;
  readonly corrections: ReadonlyArray<number>;
  readonly ends: "extracted" | "invalid_output" | "transient";
}>)(
  "a wrong structure gets one correction that neither repeats nor multiplies the retries: $name",
  (row) =>
    Effect.gen(function* () {
      // Sends the row lists in order; one more than it lists means a retry too many.
      const planned = [...row.sends, "transient"] as const;
      const prompts: string[] = [];
      const upstream: typeof fetch = async (_url, init) => {
        const reply = planned[prompts.length]!;
        prompts.push(JSON.parse(String(init?.body)).messages[0].content);
        return REPLIES[reply]();
      };
      const { agentCalls, route, extract } = yield* gatewayExtraction({
        upstream,
        agentReply: '{"entries":[]}',
        summaryAllowed: false,
      });

      const outcome = yield* Effect.forkChild(extract(route).pipe(Effect.result));
      yield* TestClock.adjust("30 seconds");
      const result = yield* Fiber.join(outcome);

      if (row.ends === "extracted") {
        assert.isTrue(Result.isSuccess(result));
        expect(
          Result.isSuccess(result) ? result.success.entries.map((entry) => entry.title) : [],
        ).toEqual(["A durable lesson."]);
      } else {
        assert.isTrue(Result.isFailure(result));
        assert.equal(
          TextGenerationOperations.classifyProjectMemoryTextGenerationFailure(
            Result.isFailure(result) ? result.failure : null,
          ).category,
          row.ends,
        );
      }
      expect(prompts).toHaveLength(row.sent);
      expect(
        prompts.flatMap((prompt, index) => (prompt.includes(CORRECTION) ? [index] : [])),
      ).toEqual(row.corrections);
      // No send carries any of a reply that failed.
      expect(prompts.join("\n")).not.toContain(REPLY_ONLY);
      expect(agentCalls).toEqual([]);
    }),
);
