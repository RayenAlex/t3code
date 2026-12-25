import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerPreset,
  type ModelPartnerRoleTarget,
  type ThreadModelPartnerBinding,
  toThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ModelPartnerTaskService from "../orchestration-v2/ModelPartnerTaskService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const codexInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const lead = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
const environmentId = EnvironmentId.make("environment:partner-test");
const boxId = EnvironmentId.make("environment:partner-box");
const projectId = ProjectId.make("project:partner");
const presetId = ModelPartnerPresetId.make("preset:partner");

const role = (model: string, environmentId?: EnvironmentId): ModelPartnerRoleTarget => ({
  kind: "model",
  selection: { instanceId: codexInstanceId, model },
  ...(environmentId === undefined ? {} : { environmentId }),
});
const partner = (overrides: Partial<ModelPartnerPreset> = {}): ThreadModelPartnerBinding =>
  toThreadModelPartnerBinding({
    id: presetId,
    name: "Lead → Partner",
    planner: { kind: "lead" },
    implementer: role("gpt-5.4-coder"),
    reviewer: role("gpt-5.4-reviewer"),
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
    ...overrides,
  });
const implementerTarget = { model: "gpt-5.4-coder" } as const;
const reviewerTarget = { model: "gpt-5.4-reviewer" } as const;

const stubAdapter = (): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: codexInstanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const provider = (): ServerProvider => ({
  instanceId: codexInstanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [lead.model, "gpt-5.4-coder", "gpt-5.4-reviewer", "gpt-5.4-other", "gpt-5.4-planner"].map(
    (slug) => ({ slug, name: slug, isCustom: false, capabilities: null }),
  ),
  slashCommands: [],
  skills: [],
});

interface EnvironmentOptions {
  readonly name: string;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
}
/** A real orchestrator, thread management, projection store and budget gate over one in-memory database. */
const layerEnvironment = (options: EnvironmentOptions) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: `t3-${options.name}-`,
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
  });
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([stubAdapter()]);
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: options.name },
    layerAdapters,
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnvironmentId = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.die("Not read in this test."),
  });
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerEnvironmentId),
    Layer.provideMerge(layerThreads),
    Layer.provideMerge(layerAdapters),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const wrapThreads = options.wrapThreads;
  const wrapRemote = options.wrapRemoteDelegation;
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(ProviderRegistryMock.layer([provider()])),
    Layer.provide(layerAdapters),
    Layer.provide(
      wrapThreads === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagementService.ThreadManagementService,
            Effect.map(ThreadManagementService.ThreadManagementService, wrapThreads),
          ),
    ),
    Layer.provide(
      wrapRemote === undefined
        ? Layer.empty
        : Layer.effect(
            RemoteDelegation.RemoteDelegation,
            Effect.gen(function* () {
              return wrapRemote(
                yield* RemoteDelegation.RemoteDelegation,
                yield* Orchestrator.OrchestratorV2,
              );
            }),
          ),
    ),
    Layer.provideMerge(layerSupport),
    Layer.fresh,
  );
};

const scopeFor = (threadId: ThreadId): McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session:partner",
  thread: {
    threadId,
    providerSessionId: "provider-session:partner",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

/** Starts a person's thread with `binding`, and a run the agent is driving. */
const startThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  binding: ThreadModelPartnerBinding,
) =>
  Effect.gen(function* () {
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${threadId}`),
      threadId,
      projectId,
      title: "Partner parent",
      modelSelection: lead,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      modelPartner: binding,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:start:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:start:${threadId}`),
      text: "Ship it.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
  });

const subagents = (orchestrator: Orchestrator.OrchestratorV2["Service"], threadId: ThreadId) =>
  Effect.map(
    orchestrator.getThreadRecords(threadId, ["subagents"]),
    ({ subagents: tasks }) => tasks,
  );
/** Purposes regardless of the order the store lists tasks in. */
const purposes = (tasks: ReadonlyArray<OrchestrationV2Subagent>) =>
  tasks.map((task) => task.partnerPurpose ?? null).toSorted();
const delegate = (
  service: OrchestratorMcpService.OrchestratorMcpService["Service"],
  threadId: ThreadId,
  input: Partial<OrchestratorMcpDelegateTaskInputLike> & { readonly task: string },
  scope: McpInvocationScope = scopeFor(threadId),
) => service.delegateTask(scope, { mode: "async", ...input });
type OrchestratorMcpDelegateTaskInputLike = Parameters<
  OrchestratorMcpService.OrchestratorMcpService["Service"]["delegateTask"]
>[1];

interface StoredState {
  readonly anchorRunId: string;
  readonly implementerFixUsed: number;
  readonly reviewUsed: number;
  readonly entries: Readonly<
    Record<
      string,
      { readonly purpose: string; readonly state: string; readonly commandId: string | null }
    >
  >;
}
const stored = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly stateJson: string }>`
      SELECT state_json AS "stateJson" FROM model_partner_tasks WHERE thread_id = ${threadId}
    `.pipe(Effect.orDie);
    return rows.map((row) => JSON.parse(row.stateJson) as StoredState);
  });

const refused = (error: OrchestratorMcpFailure, code: OrchestratorMcpFailure["code"]) =>
  assert.include(error, { code });

interface RemoteBoxBehaviour {
  /** The linked environment refuses to start the task. */
  down: boolean;
  /** The delegating process stops after taking the budget, before anything starts there. */
  crashAfterGate: boolean;
  /** The delegating process stops after recording the task, before its budget is confirmed. */
  crashAfterRecord: boolean;
}
/**
 * Stands in for the linked environment under RemoteDelegation: it asks the gate once the model that
 * will run there is resolved, releases when nothing starts, and confirms once the task is recorded.
 */
const remoteBox = (instanceId: ProviderInstanceId, model: string) => {
  const behaviour: RemoteBoxBehaviour = {
    down: false,
    crashAfterGate: false,
    crashAfterRecord: false,
  };
  const counters = { gates: 0, launches: 0 };
  const remoteChild = {
    environmentId: boxId,
    threadId: ThreadId.make("thread:on-the-box"),
    label: "Box",
  };
  const wrapRemoteDelegation: EnvironmentOptions["wrapRemoteDelegation"] = (real, orchestrator) =>
    RemoteDelegation.RemoteDelegation.of({
      ...real,
      delegate: (scope, input, options) =>
        Effect.gen(function* () {
          const { thread, runs } = yield* orchestrator
            .getThreadRecords(scope.thread.threadId, ["runs"])
            .pipe(Effect.orDie);
          const run = runs[0]!;
          counters.gates += 1;
          const gate =
            options?.gate === undefined
              ? undefined
              : yield* options.gate({
                  parentThread: thread,
                  parentRun: run,
                  resolvedTarget: {
                    kind: "model",
                    selection: { instanceId, model },
                    environmentId: boxId,
                  },
                });
          if (behaviour.crashAfterGate) return yield* Effect.interrupt;
          counters.launches += 1;
          if (behaviour.down) {
            yield* gate?.release ?? Effect.void;
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The box did not answer.",
            });
          }
          const recorded = yield* orchestrator
            .dispatch({
              type: "delegated_task.remote.request",
              commandId: RemoteDelegation.delegateCommandId(scope, input.clientRequestId!),
              parentThreadId: scope.thread.threadId,
              parentRunId: run.id,
              parentNodeId: run.rootNodeId!,
              task: input.task,
              ...(gate?.partnerPurpose === undefined
                ? {}
                : { partnerPurpose: gate.partnerPurpose }),
              driver: ProviderDriverKind.make("remote"),
              modelSelection: run.modelSelection,
              remoteChild: { ...remoteChild, title: input.title ?? "Review" },
              completionWake: "always",
            })
            .pipe(Effect.orDie);
          if (behaviour.crashAfterRecord) return yield* Effect.interrupt;
          const taskEvent = recorded.storedEvents.find(
            (stored) => stored.event.type === "subagent.updated",
          );
          const taskId =
            taskEvent?.event.type === "subagent.updated"
              ? taskEvent.event.payload.id
              : (yield* orchestrator
                  .getThreadRecords(scope.thread.threadId, ["subagents"])
                  .pipe(Effect.orDie)).subagents.find(
                  (task) => task.remoteChild?.threadId === remoteChild.threadId,
                )?.id;
          if (taskId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The delegated task was not recorded.",
            });
          }
          yield* gate === undefined ? Effect.void : gate.confirm(taskId);
          return { taskId };
        }),
      runStatus: () => Effect.succeed(null),
    });
  return { behaviour, counters, wrapRemoteDelegation };
};

describe("OrchestratorMcpService delegate_task with a model partner", () => {
  it.effect(
    "stamps first implementations and the review, then refuses a fix when none is allowed",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:no-fix");
        yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 0 }));

        const first = yield* delegate(service, threadId, {
          task: "Implement the parser.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "impl-a",
        });
        assert.isDefined(first.taskId);
        // A second module's first implementation is no fix round.
        yield* delegate(service, threadId, {
          task: "Implement the printer.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "impl-b",
        });
        yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review-a",
        });
        assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
          "implement",
          "implement",
          "review",
        ]);

        const noFix = yield* delegate(service, threadId, {
          task: "Fix what review found.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "fix-a",
        }).pipe(Effect.flip);
        refused(noFix, "partner_budget_exhausted");
        assert.strictEqual(
          noFix.message,
          "Implementer fix budget exhausted (0/0). Do not delegate another implementer fix; Lead should fix remaining targeted blockers directly or report them honestly to the user.",
        );
        // A delegation on the lead's own model is not an implementer fix, even when marked.
        const onLead = yield* delegate(service, threadId, {
          task: "Try the fix myself.",
          role: "implementation",
          partnerInitiated: true,
          clientRequestId: "fix-on-lead",
        });
        assert.isDefined(onLead.taskId);
        assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
          "implement",
          "implement",
          null,
          "review",
        ]);
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 0, reviewUsed: 1 });

        // A self-review on the lead's model with the marker is never stamped as partner review.
        yield* delegate(service, threadId, {
          task: "Review my own fix.",
          role: "review",
          partnerInitiated: true,
          clientRequestId: "self-review-marked",
        });
        assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
          "implement",
          "implement",
          null,
          null,
          "review",
        ]);
        assert.include((yield* stored(threadId))[0], { reviewUsed: 1 });

        // Naming the partner's implementer model with the marker still spends its fix budget.
        const marked = yield* delegate(service, threadId, {
          task: "Fix what review found.",
          role: "implementation",
          target: implementerTarget,
          partnerInitiated: true,
          clientRequestId: "fix-marked",
        }).pipe(Effect.flip);
        refused(marked, "partner_budget_exhausted");
        assert.lengthOf(yield* subagents(orchestrator, threadId), 5);
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 0, reviewUsed: 1 });
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-no-fix" }))),
  );

  it.effect("lets one implementer fix through when one is allowed, then refuses the next", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:one-fix");
      yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 1 }));
      yield* delegate(service, threadId, {
        task: "Review the change.",
        role: "review",
        target: reviewerTarget,
        clientRequestId: "review",
      });
      const fix = yield* delegate(service, threadId, {
        task: "Fix what review found.",
        role: "implementation",
        target: implementerTarget,
        clientRequestId: "fix-1",
      });
      assert.isDefined(fix.taskId);
      assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
        "implementer_fix",
        "review",
      ]);
      refused(
        yield* delegate(service, threadId, {
          task: "Fix the rest.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "fix-2",
        }).pipe(Effect.flip),
        "partner_budget_exhausted",
      );
      assert.include((yield* stored(threadId))[0], { implementerFixUsed: 1 });
    }).pipe(Effect.provide(layerEnvironment({ name: "partner-one-fix" }))),
  );

  it.effect("replays an accepted delegation without paying for it again", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:replay");
      yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 1 }));
      yield* delegate(service, threadId, {
        task: "Review the change.",
        role: "review",
        target: reviewerTarget,
        clientRequestId: "review",
      });
      const request = {
        task: "Fix what review found.",
        role: "implementation" as const,
        target: implementerTarget,
        clientRequestId: "fix-1",
      };
      const accepted = yield* delegate(service, threadId, request);
      // Delivered twice, it is one task, paid once.
      assert.deepEqual(yield* delegate(service, threadId, request), accepted);
      assert.lengthOf(yield* subagents(orchestrator, threadId), 2);
      refused(
        yield* delegate(service, threadId, {
          ...request,
          clientRequestId: "fix-2",
        }).pipe(Effect.flip),
        "partner_budget_exhausted",
      );
      // A retry of an accepted delegation is answered from its receipt, whatever the budget says now.
      assert.deepEqual(yield* delegate(service, threadId, request), accepted);
      assert.include((yield* stored(threadId))[0], { implementerFixUsed: 1, reviewUsed: 1 });
    }).pipe(Effect.provide(layerEnvironment({ name: "partner-replay" }))),
  );

  it.effect("lets exactly one of two delegations racing for the last fix create a task", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:race");
      yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 1 }));
      yield* delegate(service, threadId, {
        task: "Review the change.",
        role: "review",
        target: reviewerTarget,
        clientRequestId: "review",
      });
      const fix = (clientRequestId: string) =>
        delegate(service, threadId, {
          task: "Fix what review found.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId,
        }).pipe(Effect.result);
      const outcome = yield* Effect.all([fix("race-a"), fix("race-b")], { concurrency: 2 });
      const failures = outcome.filter(Result.isFailure).map((failure) => failure.failure);
      const accepted = outcome.filter(Result.isSuccess);
      assert.lengthOf(accepted, 1);
      assert.lengthOf(failures, 1);
      refused(failures[0]!, "partner_budget_exhausted");
      assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
        "implementer_fix",
        "review",
      ]);
    }).pipe(Effect.provide(layerEnvironment({ name: "partner-race" }))),
  );

  it.effect("leaves a delegation the partner did not start, or to another models, uncharged", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:uncharged");
      yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 0 }));
      // A review the person asked another model to do.
      yield* delegate(service, threadId, {
        task: "Review it your way.",
        role: "review",
        target: { model: "gpt-5.4-other" },
        clientRequestId: "other-review",
      });
      // An implementation to the partner's model that the caller says the partner did not start.
      yield* delegate(service, threadId, {
        task: "Implement the parser.",
        role: "implementation",
        target: implementerTarget,
        partnerInitiated: false,
        clientRequestId: "unmarked-impl",
      });
      // A role the partner has no model for.
      yield* delegate(service, threadId, {
        task: "Write the tests.",
        role: "test",
        clientRequestId: "tests",
      });
      assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [null, null, null]);
      assert.lengthOf(yield* stored(threadId), 0);
      // None of that spent the partner's budget.
      yield* delegate(service, threadId, {
        task: "Review the change.",
        role: "review",
        target: reviewerTarget,
        clientRequestId: "review",
      });
      assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
        null,
        null,
        null,
        "review",
      ]);
      assert.include((yield* stored(threadId))[0], { implementerFixUsed: 0, reviewUsed: 1 });
    }).pipe(Effect.provide(layerEnvironment({ name: "partner-uncharged" }))),
  );

  it.effect("stamps a planning delegation and charges nothing for it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:plan");
      yield* startThread(
        orchestrator,
        threadId,
        partner({ planner: role("gpt-5.4-planner"), maxFixRounds: 0 }),
      );
      yield* delegate(service, threadId, {
        task: "Find why the fixture leaks.",
        role: "research",
        target: { model: "gpt-5.4-planner" },
        clientRequestId: "plan",
      });
      assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), ["plan"]);
      assert.include((yield* stored(threadId))[0], { implementerFixUsed: 0, reviewUsed: 0 });
    }).pipe(Effect.provide(layerEnvironment({ name: "partner-plan" }))),
  );

  it.effect("keeps a task's purpose as the task settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:settling");
      yield* startThread(orchestrator, threadId, partner());
      const task = yield* delegate(service, threadId, {
        task: "Implement the parser.",
        role: "implementation",
        target: implementerTarget,
        clientRequestId: "impl",
      });
      const [running] = yield* subagents(orchestrator, threadId);
      assert.strictEqual(running?.id, task.taskId);
      assert.strictEqual(running?.partnerPurpose, "implement");
      yield* projections.apply({
        id: EventId.make("event:task-settled"),
        type: "subagent.updated",
        threadId,
        ...(running?.runId == null ? {} : { runId: running.runId }),
        driver,
        providerInstanceId: codexInstanceId,
        occurredAt: DateTime.nowUnsafe(),
        payload: {
          ...(running as OrchestrationV2Subagent),
          status: "completed",
          result: "Parser implemented.",
          completedAt: DateTime.nowUnsafe(),
          updatedAt: DateTime.nowUnsafe(),
        },
      });
      const [settled] = yield* subagents(orchestrator, threadId);
      assert.strictEqual(settled?.status, "completed");
      assert.strictEqual(settled?.partnerPurpose, "implement");
    }).pipe(Effect.provide(layerEnvironment({ name: "partner-settling" }))),
  );

  it.effect(
    "returns the budget when the dispatch fails, so the delegation can be made again",
    () => {
      let failures = 0;
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:dispatch-failure");
        yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 1 }));
        yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review",
        });
        const fix = (clientRequestId: string) =>
          delegate(service, threadId, {
            task: "Fix what review found.",
            role: "implementation",
            target: implementerTarget,
            clientRequestId,
          });
        failures = 1;
        const failed = yield* fix("fix-failed").pipe(Effect.flip);
        assert.strictEqual(failed.code, "orchestration_error");
        assert.include(
          failed.message,
          "Unable to create delegated task: simulated dispatch failure",
        );
        assert.strictEqual(failures, 0);
        // The failed attempt made no task and keeps no budget.
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 0, reviewUsed: 1 });
        const retried = yield* fix("fix-retried");
        assert.isDefined(retried.taskId);
        assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
          "implementer_fix",
          "review",
        ]);
        refused(yield* fix("fix-one-too-many").pipe(Effect.flip), "partner_budget_exhausted");
      }).pipe(
        Effect.provide(
          layerEnvironment({
            name: "partner-dispatch-failure",
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                dispatch: (command) =>
                  command.type === "delegated_task.request" && failures > 0
                    ? Effect.fail(
                        new Orchestrator.OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: new Error("simulated dispatch failure"),
                        }),
                      ).pipe(Effect.tapError(() => Effect.sync(() => (failures -= 1))))
                    : real.dispatch(command),
              }),
          }),
        ),
      );
    },
  );

  it.effect("skips the budget on a thread a person does not drive", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:agent-driven");
      yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 0 }));
      yield* delegate(service, threadId, {
        task: "Review the change.",
        role: "review",
        target: reviewerTarget,
        clientRequestId: "review",
      });
      yield* delegate(service, threadId, {
        task: "Fix what review found.",
        role: "implementation",
        target: implementerTarget,
        clientRequestId: "fix-a",
      });
      yield* delegate(service, threadId, {
        task: "Fix the rest.",
        role: "implementation",
        target: implementerTarget,
        clientRequestId: "fix-b",
      });
      assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [null, null, null]);
      assert.lengthOf(yield* stored(threadId), 0);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          name: "partner-agent-driven",
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: (threadId, fields, filter) =>
                real.getThreadRecords(threadId, fields, filter).pipe(
                  Effect.map((records) => ({
                    ...records,
                    thread: {
                      ...records.thread,
                      delegatedFrom: {
                        environmentId,
                        threadId: ThreadId.make("thread:owner"),
                        title: "Owner",
                      },
                    },
                  })),
                ),
            }),
        }),
      ),
    ),
  );

  it.effect(
    "shares a request's budget with the run a delegated task wakes, on the stored history",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const partnerTasks = yield* ModelPartnerTaskService.ModelPartnerTaskService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:wake");
        const binding = partner({ maxFixRounds: 1 });
        yield* startThread(orchestrator, threadId, binding);
        yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review",
        });
        const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        const [first] = runs;
        assert.isDefined(first);

        // A delegated task finishing starts a run for its wake, as the orchestrator records it.
        const now = DateTime.nowUnsafe();
        const wakeMessage = MessageId.make("message:wake");
        const woken: OrchestrationV2Run = {
          ...first!,
          id: RunId.make("run:woken"),
          ordinal: 2,
          userMessageId: wakeMessage,
          rootNodeId: first!.rootNodeId,
          requestedAt: now,
          startedAt: now,
        };
        yield* projections.apply({
          id: EventId.make("event:wake-message"),
          type: "message.updated",
          threadId,
          runId: woken.id,
          ...(woken.rootNodeId === null ? {} : { nodeId: woken.rootNodeId }),
          driver,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: wakeMessage,
            threadId,
            runId: woken.id,
            nodeId: woken.rootNodeId,
            role: "user",
            createdBy: "agent",
            creationSource: "server",
            text: "Your delegated task finished.",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            delegatedCompletion: { parentRunId: first!.id, generation: 1, taskIds: [] },
          },
        });
        yield* projections.apply({
          id: EventId.make("event:wake-run"),
          type: "run.created",
          threadId,
          runId: woken.id,
          ...(woken.rootNodeId === null ? {} : { nodeId: woken.rootNodeId }),
          driver,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: woken,
        });
        const reserve = (run: OrchestrationV2Run, entryKey: string) =>
          partnerTasks.reserve({
            thread,
            run,
            role: "implementation",
            target: role("gpt-5.4-coder"),
            leadSelection: thread.modelSelection,
            partnerInitiated: undefined,
            entryKey,
            commandId: null,
          });
        // The wake continues the request whose review already ran: its fix is the one allowed.
        assert.strictEqual((yield* reserve(woken, "fix-woken"))?.purpose, "implementer_fix");
        // A message the person sends since is a new request.
        const freshMessage = MessageId.make("message:fresh");
        const fresh: OrchestrationV2Run = {
          ...woken,
          id: RunId.make("run:fresh"),
          ordinal: 3,
          userMessageId: freshMessage,
        };
        yield* projections.apply({
          id: EventId.make("event:fresh-message"),
          type: "message.updated",
          threadId,
          runId: fresh.id,
          ...(fresh.rootNodeId === null ? {} : { nodeId: fresh.rootNodeId }),
          driver,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: freshMessage,
            threadId,
            runId: fresh.id,
            nodeId: fresh.rootNodeId,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Now add the printer.",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:fresh-run"),
          type: "run.created",
          threadId,
          runId: fresh.id,
          ...(fresh.rootNodeId === null ? {} : { nodeId: fresh.rootNodeId }),
          driver,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: fresh,
        });
        assert.strictEqual((yield* reserve(fresh, "fix-fresh"))?.purpose, "implement");
        assert.deepEqual(
          (yield* stored(threadId)).map((task) => [task.anchorRunId, task.implementerFixUsed]),
          [
            [first!.id, 1],
            [fresh.id, 0],
          ],
        );
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-wake" }))),
  );

  it.effect(
    "charges a delegation to a linked environment before it starts, and stamps the task recorded here",
    () => {
      const box = remoteBox(codexInstanceId, lead.model);
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:remote");
        yield* startThread(
          orchestrator,
          threadId,
          partner({ reviewer: role(lead.model, boxId), policy: { maxReviewRounds: 1 } }),
        );
        const review = (clientRequestId: string) =>
          delegate(service, threadId, {
            task: "Review the change over there.",
            role: "review",
            target: { environmentId: boxId },
            clientRequestId,
          });
        // The other environment fails to take the first attempt: nothing started, so nothing is paid.
        box.behaviour.down = true;
        const unreachable = yield* review("review-unreachable").pipe(Effect.flip);
        assert.strictEqual(unreachable.message, "The box did not answer.");
        assert.strictEqual(box.counters.launches, 1);
        assert.lengthOf(yield* subagents(orchestrator, threadId), 0);
        assert.deepEqual((yield* stored(threadId))[0]?.entries, {});

        box.behaviour.down = false;
        const accepted = yield* review("review-accepted");
        assert.strictEqual(box.counters.launches, 2);
        const [task] = yield* subagents(orchestrator, threadId);
        assert.strictEqual(task?.id, accepted.taskId);
        assert.strictEqual(task?.partnerPurpose, "review");
        // A second review is past the policy: the gate refuses it before anything starts there.
        const exhausted = yield* review("review-one-too-many").pipe(Effect.flip);
        refused(exhausted, "partner_budget_exhausted");
        assert.strictEqual(
          exhausted.message,
          "Independent review budget exhausted (1/1). Do not delegate another review; Lead should verify the remaining findings itself and must not claim an independent review passed.",
        );
        assert.strictEqual(box.counters.gates, 3);
        assert.strictEqual(box.counters.launches, 2);
        // Delivered again, the accepted request is the same task and takes no new budget.
        assert.deepEqual(yield* review("review-accepted"), accepted);
        assert.strictEqual(box.counters.gates, 4);
        assert.strictEqual(box.counters.launches, 3);
        assert.include((yield* stored(threadId))[0], { reviewUsed: 1 });
      }).pipe(
        Effect.provide(
          layerEnvironment({
            name: "partner-remote",
            wrapRemoteDelegation: box.wrapRemoteDelegation,
          }),
        ),
      );
    },
  );

  it.effect(
    "charges a review named only by its driver there, once the linked environment resolves its instance",
    () => {
      const boxInstance = ProviderInstanceId.make("codex-on-the-box");
      const box = remoteBox(boxInstance, "gpt-5.4-coder");
      const boxReviewer: ModelPartnerRoleTarget = {
        kind: "model",
        selection: { instanceId: boxInstance, model: "gpt-5.4-coder" },
        environmentId: boxId,
      };
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:remote-driver-only");
        yield* startThread(
          orchestrator,
          threadId,
          partner({ reviewer: boxReviewer, policy: { maxReviewRounds: 1 } }),
        );
        // Only the other environment can say which instance runs this driver and model.
        const review = (clientRequestId: string) =>
          delegate(service, threadId, {
            task: "Review the change over there.",
            role: "review",
            target: { environmentId: boxId, driverKind: driver, model: "gpt-5.4-coder" },
            clientRequestId,
          });
        const accepted = yield* review("review-by-driver");
        assert.isDefined(accepted.taskId);
        assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), ["review"]);
        assert.strictEqual((yield* subagents(orchestrator, threadId))[0]?.id, accepted.taskId);
        // The instance resolved there is the partner's reviewer: a second review is past the
        // policy, and is refused before anything starts there.
        refused(
          yield* review("review-by-driver-again").pipe(Effect.flip),
          "partner_budget_exhausted",
        );
        assert.strictEqual(box.counters.gates, 2);
        assert.strictEqual(box.counters.launches, 1);
        assert.include((yield* stored(threadId))[0], { reviewUsed: 1 });
      }).pipe(
        Effect.provide(
          layerEnvironment({
            name: "partner-remote-driver",
            wrapRemoteDelegation: box.wrapRemoteDelegation,
          }),
        ),
      );
    },
  );

  it.effect(
    "names the command of a remote delegation made without a clientRequestId, so a restart settles its budget",
    () => {
      const box = remoteBox(codexInstanceId, lead.model);
      const binding = partner({
        reviewer: role(lead.model, boxId),
        policy: { maxReviewRounds: 1 },
      });
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const interrupted = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const fiber = yield* delegate(service, threadId, {
              task: "Review the change over there.",
              role: "review",
              target: { environmentId: boxId },
            }).pipe(Effect.forkChild);
            return yield* Fiber.join(fiber).pipe(Effect.exit);
          });
        const onlyEntry = (state: StoredState | undefined) =>
          Object.values(state?.entries ?? {})[0];

        // Stopped after taking the budget, before anything started there: nothing ran.
        const abandoned = ThreadId.make("thread:remote-abandoned");
        yield* startThread(orchestrator, abandoned, binding);
        box.behaviour.crashAfterGate = true;
        assert.isTrue(Exit.isFailure(yield* interrupted(abandoned)));
        assert.strictEqual(box.counters.launches, 0);
        const abandonedState = (yield* stored(abandoned))[0];
        const abandonedEntry = onlyEntry(abandonedState);
        assert.include(abandonedState, { reviewUsed: 1 });
        assert.include(abandonedEntry, { purpose: "review", state: "reserved" });
        assert.include(abandonedEntry?.commandId, "");
        assert.isFalse(
          yield* threads.hasAcceptedReceipt(CommandId.make(abandonedEntry?.commandId ?? "")),
        );

        // Stopped after the task was recorded, before its budget was confirmed: the work did run.
        const recorded = ThreadId.make("thread:remote-recorded");
        yield* startThread(orchestrator, recorded, binding);
        box.behaviour.crashAfterGate = false;
        box.behaviour.crashAfterRecord = true;
        assert.isTrue(Exit.isFailure(yield* interrupted(recorded)));
        assert.lengthOf(yield* subagents(orchestrator, recorded), 1);
        const recordedEntry = onlyEntry((yield* stored(recorded))[0]);
        assert.include(recordedEntry, { purpose: "review", state: "reserved" });
        assert.isTrue(
          yield* threads.hasAcceptedReceipt(CommandId.make(recordedEntry?.commandId ?? "")),
        );

        yield* Effect.gen(function* () {
          // The same database, and a service that remembers none of the reservations above.
          const partnerTasks = Context.get(
            yield* Layer.build(Layer.fresh(ModelPartnerTaskService.layer)).pipe(Effect.orDie),
            ModelPartnerTaskService.ModelPartnerTaskService,
          );
          const review = (threadId: ThreadId) =>
            Effect.flatMap(
              orchestrator.getThreadRecords(threadId, ["runs"]).pipe(Effect.orDie),
              ({ thread, runs }) =>
                partnerTasks.reserve({
                  thread,
                  run: runs[0]!,
                  role: "review",
                  target: role(lead.model, boxId),
                  leadSelection: thread.modelSelection,
                  partnerInitiated: undefined,
                  entryKey: "after-restart",
                  commandId: null,
                }),
            );
          // Nothing ran for the abandoned one, so its unit comes back.
          assert.strictEqual((yield* review(abandoned))?.purpose, "review");
          const [returnedState] = yield* stored(abandoned);
          assert.include(returnedState, { reviewUsed: 1 });
          assert.deepStrictEqual(Object.keys(returnedState?.entries ?? {}), ["after-restart"]);
          // The recorded one ran, so its unit stays spent.
          const kept = yield* review(recorded).pipe(Effect.flip);
          assert.strictEqual(kept._tag, "ModelPartnerBudgetExhausted");
          assert.include(kept, { purpose: "review", used: 1, limit: 1 });
          const [keptState] = yield* stored(recorded);
          assert.include(keptState, { reviewUsed: 1 });
          assert.include(onlyEntry(keptState), { state: "accepted" });
        }).pipe(Effect.scoped);
      }).pipe(
        Effect.provide(
          layerEnvironment({
            name: "partner-remote-restart",
            wrapRemoteDelegation: box.wrapRemoteDelegation,
          }),
        ),
      );
    },
  );

  it.effect(
    "pays once per command: the same request id from another provider session is another charge",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:sessions");
        yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 2 }));
        yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review",
        });
        const here = scopeFor(threadId);
        const elsewhere: McpInvocationScope = {
          ...here,
          requestNamespace: "provider-session:elsewhere",
        };
        const fix = (scope: McpInvocationScope) =>
          delegate(
            service,
            threadId,
            {
              task: "Fix what review found.",
              role: "implementation",
              target: implementerTarget,
              clientRequestId: "fix",
            },
            scope,
          );
        const first = yield* fix(here);
        // The same request id from another session names another command, and is paid for again.
        const second = yield* fix(elsewhere);
        assert.notStrictEqual(second.taskId, first.taskId);
        // Delivered again in either session, it is the task that session already has.
        assert.deepEqual(yield* fix(here), first);
        assert.deepEqual(yield* fix(elsewhere), second);
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 2, reviewUsed: 1 });
        refused(
          yield* delegate(service, threadId, {
            task: "Fix the rest.",
            role: "implementation",
            target: implementerTarget,
            clientRequestId: "fix-again",
          }).pipe(Effect.flip),
          "partner_budget_exhausted",
        );
        assert.lengthOf(yield* subagents(orchestrator, threadId), 3);
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-sessions" }))),
  );
});
