import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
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
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
  readonly wrapPartnerTasks?: (
    real: ModelPartnerTaskService.ModelPartnerTaskService["Service"],
  ) => ModelPartnerTaskService.ModelPartnerTaskService["Service"];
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
  const wrapPartnerTasks = options.wrapPartnerTasks;
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(ProviderRegistryMock.layer([provider()])),
    Layer.provide(layerAdapters),
    Layer.provide(
      wrapPartnerTasks === undefined
        ? Layer.empty
        : Layer.effect(
            ModelPartnerTaskService.ModelPartnerTaskService,
            Effect.map(ModelPartnerTaskService.ModelPartnerTaskService, wrapPartnerTasks),
          ),
    ),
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
  binding: ThreadModelPartnerBinding | null,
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
      {
        readonly purpose: string;
        readonly state: string;
        readonly taskId: string | null;
        readonly commandId: string | null;
        readonly sourceReviewKey?: string;
        readonly ownerKey?: string;
      }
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
    "surfaces a partner rate-limit block as orchestration_error with its guidance and still exempts user-requested tasks",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:partner-rate-limit-mcp");
        yield* startThread(
          orchestrator,
          threadId,
          partner({ policy: { unavailablePolicy: "pause" } }),
        );

        const first = yield* delegate(service, threadId, {
          task: "Implement the first module.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "rl-impl-1",
        });
        assert.isDefined(first.taskId);
        const taskId = first.taskId!;
        const stateBefore = (yield* stored(threadId))[0];
        assert.isDefined(stateBefore);

        const sqlUpdate = yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET status = 'failed',
              payload_json = json_set(
                payload_json,
                '$.status', 'failed',
                '$.result', '1308 已达到 5 小时的使用上限，请稍后重试。'
              )
          WHERE subagent_id = ${taskId}
          RETURNING subagent_id AS "subagentId"
        `.pipe(Effect.orDie);
        assert.lengthOf(sqlUpdate, 1);

        const blocked = yield* delegate(service, threadId, {
          task: "Retry on the limited implementer.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "rl-impl-blocked",
        }).pipe(Effect.flip);
        refused(blocked, "orchestration_error");
        assert.include(blocked.message, "policy: pause");
        assert.notInclude(blocked.message, "No task was delegated; do the work directly instead.");

        const stateAfter = (yield* stored(threadId))[0];
        assert.include(stateAfter, {
          implementerFixUsed: stateBefore.implementerFixUsed,
          reviewUsed: stateBefore.reviewUsed,
        });
        assert.strictEqual(Object.keys(stateAfter?.entries ?? {}).length, 1);

        // Explicit user-asked delegation (partnerInitiated: false) is not held back by the policy.
        const userAsked = yield* delegate(service, threadId, {
          task: "User explicitly asked for this model.",
          role: "implementation",
          target: implementerTarget,
          partnerInitiated: false,
          clientRequestId: "rl-impl-user",
        });
        assert.isDefined(userAsked.taskId);
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-rate-limit-mcp" }))),
  );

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

/** A partner thread with a first implementation, so a child thread to follow up on, then a paid review. */
const implementedThenReviewed = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  service: OrchestratorMcpService.OrchestratorMcpService["Service"],
  threadId: ThreadId,
  binding: ThreadModelPartnerBinding | null,
  /** Names the two requests: a caller's command ids are its own, so each use takes a fresh one. */
  requestKey = "a",
) =>
  Effect.gen(function* () {
    yield* startThread(orchestrator, threadId, binding);
    const implemented = yield* delegate(service, threadId, {
      task: "Implement the parser.",
      role: "implementation",
      target: implementerTarget,
      clientRequestId: `${requestKey}-impl`,
    });
    const reviewed = yield* delegate(service, threadId, {
      task: "Review the change.",
      role: "review",
      target: reviewerTarget,
      clientRequestId: `${requestKey}-review`,
    });
    const tasks = yield* subagents(orchestrator, threadId);
    const childOf = (taskId: NodeId | undefined) => {
      const childThreadId = tasks.find((task) => task.id === taskId)?.childThreadId;
      assert.isDefined(childThreadId);
      return childThreadId!;
    };
    return {
      implemented: implemented.taskId,
      implementerChild: childOf(implemented.taskId),
      reviewerChild: childOf(reviewed.taskId),
    };
  });

/** What a child thread holds: a refused send leaves both exactly as they were. */
const childRecords = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  childThreadId: ThreadId,
) =>
  orchestrator.getThreadRecords(childThreadId, ["runs", "messages"]).pipe(
    Effect.map(({ runs, messages }) => ({ runs, messages })),
    Effect.orDie,
  );

/** The lead's follow-up to `childThreadId`, sent as the agent driving `threadId`. */
const followUp = (
  service: OrchestratorMcpService.OrchestratorMcpService["Service"],
  threadId: ThreadId,
  childThreadId: ThreadId,
  clientRequestId: string,
) =>
  service.sendToThread(scopeFor(threadId), {
    threadId: childThreadId,
    message: "Fix what review found.",
    clientRequestId,
  });

/** The command the send above is accepted under, which is the one its budget is kept by. */
const sendCommandId = (threadId: ThreadId, clientRequestId: string) =>
  OrchestratorMcpService.stableCommandId({
    scope: scopeFor(threadId),
    requestKey: clientRequestId,
    operation: "thread-send",
  });

const entryOf = (state: StoredState | undefined, commandId: CommandId) =>
  state?.entries[String(commandId)];

/** Ends the task as a finished child does, so a later send starts a follow-up task of its own. */
const settleTask = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  taskId: NodeId,
) =>
  Effect.gen(function* () {
    const running = (yield* subagents(orchestrator, threadId)).find((task) => task.id === taskId);
    const now = DateTime.nowUnsafe();
    yield* projections.apply({
      id: EventId.make(`event:settled:${taskId}`),
      type: "subagent.updated",
      threadId,
      ...(running?.runId == null ? {} : { runId: running.runId }),
      driver,
      providerInstanceId: codexInstanceId,
      occurredAt: now,
      payload: {
        ...(running as OrchestrationV2Subagent),
        status: "completed",
        result: "Parser implemented.",
        completedAt: now,
        updatedAt: now,
      },
    });
  });

describe("OrchestratorMcpService t3_thread_send with a model partner", () => {
  it.effect(
    "refuses a follow-up to the implementer once its review is paid and no fix is allowed, and sends nothing",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:followup-no-fix");
        const { implementerChild } = yield* implementedThenReviewed(
          orchestrator,
          service,
          threadId,
          partner({ maxFixRounds: 0 }),
        );
        const before = yield* childRecords(orchestrator, implementerChild);

        const refusedFollowUp = yield* followUp(
          service,
          threadId,
          implementerChild,
          "followup-1",
        ).pipe(Effect.flip);
        refused(refusedFollowUp, "partner_budget_exhausted");
        assert.strictEqual(
          refusedFollowUp.message,
          "Implementer fix budget exhausted (0/0). Do not delegate another implementer fix; Lead should fix remaining targeted blockers directly or report them honestly to the user.",
        );
        // Nothing reached the child: no message, no run, and no receipt for the send.
        assert.deepEqual(yield* childRecords(orchestrator, implementerChild), before);
        assert.isFalse(yield* threads.hasReceipt(sendCommandId(threadId, "followup-1")));
        const [task] = yield* stored(threadId);
        assert.include(task, { implementerFixUsed: 0, reviewUsed: 1 });
        assert.isUndefined(entryOf(task, sendCommandId(threadId, "followup-1")));
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-followup-no-fix" }))),
  );

  it.effect(
    "charges a follow-up to the implementer as a fix under the send's own command, and replays it unpaid",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:followup-one-fix");
        const { implemented, implementerChild } = yield* implementedThenReviewed(
          orchestrator,
          service,
          threadId,
          partner({ maxFixRounds: 1 }),
        );

        const first = yield* followUp(service, threadId, implementerChild, "followup-1");
        assert.strictEqual(first.delivery, "queued");
        // The task is still open, so the send joins it: charged on that task, by the command that
        // accepted the send, as a restart reads it back.
        const commandId = sendCommandId(threadId, "followup-1");
        assert.isTrue(yield* threads.hasAcceptedReceipt(commandId));
        const [task] = yield* stored(threadId);
        assert.include(task, { implementerFixUsed: 1, reviewUsed: 1 });
        assert.include(entryOf(task, commandId), {
          purpose: "implementer_fix",
          state: "accepted",
          taskId: implemented,
          commandId,
        });
        // Delivered again, it is the same send, and takes no second budget.
        assert.deepEqual(yield* followUp(service, threadId, implementerChild, "followup-1"), first);
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 1 });
        refused(
          yield* followUp(service, threadId, implementerChild, "followup-2").pipe(Effect.flip),
          "partner_budget_exhausted",
        );
        assert.lengthOf((yield* childRecords(orchestrator, implementerChild)).messages, 2);
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-followup-one-fix" }))),
  );

  it.effect(
    "leaves a send to the reviewer's thread, to a task the partner does not fill, and a thread without a partner, uncharged",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:followup-uncharged");
        const { implementerChild, reviewerChild } = yield* implementedThenReviewed(
          orchestrator,
          service,
          threadId,
          partner({ maxFixRounds: 0 }),
        );
        // A clarification for the reviewer is neither a fix round nor a review.
        yield* followUp(service, threadId, reviewerChild, "ask-reviewer");
        // Nor is a message to a task on a role the partner has no model for.
        const tested = yield* delegate(service, threadId, {
          task: "Write the tests.",
          role: "test",
          clientRequestId: "tests",
        });
        const testedChild = (yield* subagents(orchestrator, threadId)).find(
          (task) => task.id === tested.taskId,
        )?.childThreadId;
        assert.isDefined(testedChild);
        yield* followUp(service, threadId, testedChild!, "ask-tests");
        const [task] = yield* stored(threadId);
        assert.include(task, { implementerFixUsed: 0, reviewUsed: 1 });
        assert.lengthOf(Object.keys(task?.entries ?? {}), 2);
        // Each went through: its child has the message.
        assert.lengthOf((yield* childRecords(orchestrator, reviewerChild)).messages, 2);
        assert.lengthOf((yield* childRecords(orchestrator, testedChild!)).messages, 2);

        // Another thread writing to the implementer is not the partner's lead going on with its work.
        const otherThreadId = ThreadId.make("thread:followup-other");
        yield* startThread(orchestrator, otherThreadId, partner({ maxFixRounds: 0 }));
        yield* service.sendToThread(scopeFor(otherThreadId), {
          threadId: implementerChild,
          message: "Status?",
          clientRequestId: "from-elsewhere",
        });
        assert.deepEqual((yield* stored(threadId))[0], task);

        // A partner whose implementer is the lead's own model has no implementer to send back to work.
        const selfImplementedId = ThreadId.make("thread:followup-self-implemented");
        yield* startThread(
          orchestrator,
          selfImplementedId,
          partner({ implementer: { kind: "lead" }, maxFixRounds: 0 }),
        );
        const selfImplemented = yield* delegate(service, selfImplementedId, {
          task: "Implement the parser myself.",
          role: "implementation",
          clientRequestId: "self-impl",
        });
        yield* delegate(service, selfImplementedId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "self-review",
        });
        const selfChild = (yield* subagents(orchestrator, selfImplementedId)).find(
          (task) => task.id === selfImplemented.taskId,
        )?.childThreadId;
        assert.isDefined(selfChild);
        yield* followUp(service, selfImplementedId, selfChild!, "self-followup");
        const [selfTask] = yield* stored(selfImplementedId);
        assert.include(selfTask, { implementerFixUsed: 0, reviewUsed: 1 });
        assert.isUndefined(entryOf(selfTask, sendCommandId(selfImplementedId, "self-followup")));
        assert.lengthOf((yield* childRecords(orchestrator, selfChild!)).messages, 2);

        // A thread with no partner has no budget to take, whatever model its task runs on.
        const plainThreadId = ThreadId.make("thread:followup-plain");
        const { implementerChild: plainChild } = yield* implementedThenReviewed(
          orchestrator,
          service,
          plainThreadId,
          null,
          "plain",
        );
        yield* followUp(service, plainThreadId, plainChild, "followup-plain");
        assert.lengthOf(yield* stored(plainThreadId), 0);
        assert.lengthOf((yield* childRecords(orchestrator, plainChild)).messages, 2);
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-followup-uncharged" }))),
  );

  it.effect("returns the follow-up's budget when the send fails, so it can be sent again", () => {
    let failures = 1;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const threadId = ThreadId.make("thread:followup-failed");
      const { implementerChild } = yield* implementedThenReviewed(
        orchestrator,
        service,
        threadId,
        partner({ maxFixRounds: 1 }),
      );

      const failed = yield* followUp(service, threadId, implementerChild, "followup-failed").pipe(
        Effect.flip,
      );
      refused(failed, "thread_not_sendable");
      assert.strictEqual(failures, 0);
      // Nothing reached the child, and the attempt keeps no budget.
      assert.lengthOf((yield* childRecords(orchestrator, implementerChild)).messages, 1);
      const [task] = yield* stored(threadId);
      assert.include(task, { implementerFixUsed: 0, reviewUsed: 1 });
      assert.isUndefined(entryOf(task, sendCommandId(threadId, "followup-failed")));

      const retried = yield* followUp(service, threadId, implementerChild, "followup-retried");
      assert.strictEqual(retried.delivery, "queued");
      assert.include((yield* stored(threadId))[0], { implementerFixUsed: 1 });
    }).pipe(
      Effect.provide(
        layerEnvironment({
          name: "partner-followup-failed",
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              sendToThread: (input) =>
                failures > 0
                  ? Effect.fail(
                      new ThreadManagementService.ThreadManagementThreadArchivedError({
                        threadId: input.threadId,
                      }),
                    ).pipe(Effect.tapError(() => Effect.sync(() => (failures -= 1))))
                  : real.sendToThread(input),
            }),
        }),
      ),
    );
  });

  it.effect(
    "keeps a follow-up's budget across a restart when the send was accepted before the stop",
    () => {
      // The process stops after the send is accepted and before its budget is confirmed.
      const stopBeforeConfirm: EnvironmentOptions["wrapPartnerTasks"] = (real) =>
        ModelPartnerTaskService.ModelPartnerTaskService.of({
          ...real,
          reserve: (input) =>
            Effect.map(real.reserve(input), (reservation) =>
              reservation !== undefined && input.entryKey.includes(":thread-send:")
                ? { ...reservation, confirm: () => Effect.void }
                : reservation,
            ),
        });
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:followup-restart");
        const { implementerChild } = yield* implementedThenReviewed(
          orchestrator,
          service,
          threadId,
          partner({ maxFixRounds: 1 }),
        );
        yield* followUp(service, threadId, implementerChild, "followup-1");
        // What the stopped process left: the send accepted, its unit only reserved, under that send's command.
        const commandId = sendCommandId(threadId, "followup-1");
        assert.isTrue(yield* threads.hasAcceptedReceipt(commandId));
        assert.include(entryOf((yield* stored(threadId))[0], commandId), {
          purpose: "implementer_fix",
          state: "reserved",
          commandId,
        });

        yield* Effect.gen(function* () {
          // The same database, and a budget service that remembers none of the reservations above.
          const partnerTasks = Context.get(
            yield* Layer.build(Layer.fresh(ModelPartnerTaskService.layer)).pipe(Effect.orDie),
            ModelPartnerTaskService.ModelPartnerTaskService,
          );
          const { thread, runs } = yield* orchestrator
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.orDie);
          const reserve = (entryKey: string) =>
            partnerTasks.reserve({
              thread,
              run: runs[0]!,
              role: "implementation",
              target: role("gpt-5.4-coder"),
              leadSelection: thread.modelSelection,
              partnerInitiated: undefined,
              entryKey,
              commandId: null,
            });
          // The receipt says the send ran, so its unit stays spent: another follow-up is past the cap.
          const afterRestart = yield* reserve("followup-2").pipe(Effect.flip);
          assert.strictEqual(afterRestart._tag, "ModelPartnerBudgetExhausted");
          assert.include(afterRestart, { purpose: "implementer_fix", used: 1, limit: 1 });
          assert.include(entryOf((yield* stored(threadId))[0], commandId), {
            state: "accepted",
            commandId,
          });
        }).pipe(Effect.scoped);
      }).pipe(
        Effect.provide(
          layerEnvironment({
            name: "partner-followup-restart",
            wrapPartnerTasks: stopBeforeConfirm,
          }),
        ),
      );
    },
  );

  it.effect(
    "does not charge a follow-up to an unstamped task even on the implementer's model",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:followup-unstamped");
        yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 1 }));
        // The caller explicitly said this implementation is not the partner's: never budget it.
        const implemented = yield* delegate(service, threadId, {
          task: "Implement the parser.",
          role: "implementation",
          target: implementerTarget,
          partnerInitiated: false,
          clientRequestId: "impl",
        });
        yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review",
        });
        const childThreadId = (yield* subagents(orchestrator, threadId)).find(
          (task) => task.id === implemented.taskId,
        )?.childThreadId;
        assert.isDefined(childThreadId);
        yield* settleTask(projections, orchestrator, threadId, implemented.taskId!);

        const sent = yield* followUp(service, threadId, childThreadId!, "followup-1");
        assert.isDefined(sent.taskId);
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 0 });
        // Only the review entry exists; the unstamped follow-up paid nothing.
        assert.lengthOf(Object.keys((yield* stored(threadId))[0]?.entries ?? {}), 1);
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-followup-unstamped" }))),
  );

  it.effect(
    "keeps charging consecutive follow-ups to a stamped implementer child until its fix budget runs out",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:followup-twice-stamped");
        yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 2 }));
        const implemented = yield* delegate(service, threadId, {
          task: "Implement the parser.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "impl",
        });
        yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review",
        });
        const childThreadId = (yield* subagents(orchestrator, threadId)).find(
          (task) => task.id === implemented.taskId,
        )?.childThreadId;
        assert.isDefined(childThreadId);
        yield* settleTask(projections, orchestrator, threadId, implemented.taskId!);

        // First follow-up is charged; its own follow-up subagent record is unstamped, so the next
        // follow-up must still find the original stamped task rather than lose track of the child.
        const first = yield* followUp(service, threadId, childThreadId!, "followup-1");
        assert.isDefined(first.taskId);
        yield* settleTask(projections, orchestrator, threadId, first.taskId!);

        const second = yield* followUp(service, threadId, childThreadId!, "followup-2");
        assert.isDefined(second.taskId);
        assert.include((yield* stored(threadId))[0], { implementerFixUsed: 2 });

        refused(
          yield* followUp(service, threadId, childThreadId!, "followup-3").pipe(Effect.flip),
          "partner_budget_exhausted",
        );
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-followup-twice-stamped" }))),
  );

  it.effect(
    "refuses a second copy of a delegation still being dispatched, so the request makes one task",
    () =>
      Effect.gen(function* () {
        const dispatchEntered = yield* Deferred.make<void>();
        const releaseDispatch = yield* Deferred.make<void>();
        let hold = false;
        const holdDispatch: EnvironmentOptions["wrapThreads"] = (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            dispatch: (command) =>
              command.type === "delegated_task.request" && hold
                ? Deferred.succeed(dispatchEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseDispatch)),
                    Effect.andThen(real.dispatch(command)),
                  )
                : real.dispatch(command),
          });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const threadId = ThreadId.make("thread:in-flight");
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
            clientRequestId: "fix",
          };
          hold = true;
          const first = yield* delegate(service, threadId, request).pipe(Effect.forkChild);
          // The first copy has its budget and sits in its dispatch when the second arrives.
          yield* Deferred.await(dispatchEntered);
          const second = yield* delegate(service, threadId, request).pipe(Effect.flip);
          refused(second, "invalid_request");
          assert.strictEqual(
            second.message,
            "An identical delegation request is still being processed. Wait for its result instead of sending it again.",
          );
          yield* Deferred.succeed(releaseDispatch, undefined);
          const created = yield* Fiber.join(first);
          assert.isDefined(created.taskId);
          // One task, paid once.
          assert.deepEqual(purposes(yield* subagents(orchestrator, threadId)), [
            "implementer_fix",
            "review",
          ]);
          assert.include((yield* stored(threadId))[0], { implementerFixUsed: 1, reviewUsed: 1 });
          // Through, the request is answered as that task rather than refused.
          assert.deepEqual(yield* delegate(service, threadId, request), created);
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseDispatch, undefined)),
          Effect.provide(
            layerEnvironment({ name: "partner-in-flight", wrapThreads: holdDispatch }),
          ),
        );
      }),
  );

  it.effect(
    "settles a reserved follow-up budget when a pending interrupt fires at resume, leaving no in-flight lock",
    () => {
      let injected = false;
      const interruptOnceOnFollowup: EnvironmentOptions["wrapPartnerTasks"] = (real) =>
        ModelPartnerTaskService.ModelPartnerTaskService.of({
          ...real,
          reserve: (input) =>
            Effect.flatMap(real.reserve(input), (reservation) => {
              // Fire the interrupt inside the uninterruptible reserve: it becomes pending for restore().
              if (
                !injected &&
                reservation !== undefined &&
                input.entryKey.includes(":thread-send:")
              ) {
                injected = true;
                // Deliver an async interrupt signal (deferred by uninterruptible until restore).
                return Effect.as(
                  Effect.withFiber((fiber) => Effect.sync(() => fiber.interruptUnsafe(fiber.id))),
                  reservation,
                );
              }
              return Effect.succeed(reservation);
            }),
        });
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threadId = ThreadId.make("thread:followup-pending-interrupt");
        const { implementerChild } = yield* implementedThenReviewed(
          orchestrator,
          service,
          threadId,
          partner({ maxFixRounds: 1 }),
        );

        const firstExit = yield* Effect.forkChild(
          followUp(service, threadId, implementerChild, "followup-int"),
        ).pipe(Effect.flatMap((fiber) => Fiber.await(fiber)));
        assert.isTrue(Exit.isFailure(firstExit));

        // The reservation was released and no ownEntries lock remains: budget back to 0, no orphan entry.
        const stateAfterInterrupt = (yield* stored(threadId))[0];
        assert.include(stateAfterInterrupt, { implementerFixUsed: 0 });
        assert.isUndefined(entryOf(stateAfterInterrupt, sendCommandId(threadId, "followup-int")));

        // Retrying with the very same clientRequestId is not refused as "in flight" and succeeds.
        const retry = yield* followUp(service, threadId, implementerChild, "followup-int");
        assert.isDefined(retry.messageId);
        const afterRetry = (yield* stored(threadId))[0];
        assert.include(afterRetry, { implementerFixUsed: 1 });
        assert.strictEqual(
          entryOf(afterRetry, sendCommandId(threadId, "followup-int"))?.state,
          "accepted",
        );
      }).pipe(
        Effect.provide(
          layerEnvironment({
            name: "partner-followup-pending-interrupt",
            wrapPartnerTasks: interruptOnceOnFollowup,
          }),
        ),
      );
    },
  );

  it.effect(
    "reuses the pre-review owner slot for local follow-ups in wave mode and caps distinct owners at 3",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:wave-owner-reuse");
        yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 1 }));

        const impl = yield* delegate(service, threadId, {
          task: "Initial implementation.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "impl-1",
        });
        const review = yield* delegate(service, threadId, {
          task: "Review the change.",
          role: "review",
          target: reviewerTarget,
          clientRequestId: "review-0",
        });
        const [taskRow] = yield* stored(threadId);
        yield* sql`
          INSERT INTO model_partner_acceptance (
            acceptance_id, thread_id, anchor_run_id, partner_task_id, review_subagent_id,
            snapshot_json, created_at, updated_at
          )
          VALUES (
            ${`${threadId}:${taskRow!.anchorRunId}`}, ${threadId}, ${taskRow!.anchorRunId},
            ${`pt:${threadId}`}, ${review.taskId!},
            ${JSON.stringify({
              items: [],
              findings: [],
              independentReviewPassed: false,
              reviewVerdict: "changes_needed",
              reviewTaskId: review.taskId!,
              updatedAt: "2026-12-29T00:00:00.000Z",
            })},
            '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
          )
        `.pipe(Effect.orDie);

        const implChild = (yield* subagents(orchestrator, threadId)).find(
          (task) => task.id === impl.taskId,
        )?.childThreadId;
        assert.isDefined(implChild);
        yield* settleTask(projections, orchestrator, threadId, impl.taskId!);
        yield* settleTask(projections, orchestrator, threadId, review.taskId!);

        // Follow-ups to the pre-review owner count as 1 wave owner and charge 1 wave total.
        const fu1 = yield* followUp(service, threadId, implChild!, "fu-1");
        yield* settleTask(projections, orchestrator, threadId, fu1.taskId!);
        const fu2 = yield* followUp(service, threadId, implChild!, "fu-2");
        assert.isDefined(fu2.taskId);

        const afterFollowups = (yield* stored(threadId))[0];
        assert.strictEqual(afterFollowups?.implementerFixUsed, 1);
        assert.strictEqual(
          entryOf(afterFollowups, sendCommandId(threadId, "fu-1"))?.ownerKey,
          `task:${impl.taskId!}`,
        );
        assert.strictEqual(
          entryOf(afterFollowups, sendCommandId(threadId, "fu-2"))?.ownerKey,
          `task:${impl.taskId!}`,
        );

        // Two more distinct owners fit in the same wave; the 4th is refused.
        yield* delegate(service, threadId, {
          task: "Fix owner B.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "fix-b",
        });
        yield* delegate(service, threadId, {
          task: "Fix owner C.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "fix-c",
        });
        assert.strictEqual((yield* stored(threadId))[0]?.implementerFixUsed, 1);

        const fourth = yield* delegate(service, threadId, {
          task: "Fix owner D.",
          role: "implementation",
          target: implementerTarget,
          clientRequestId: "fix-d",
        }).pipe(Effect.flip);
        refused(fourth, "partner_budget_exhausted");
        assert.include(fourth.message, "distinct owner limit (3/3)");
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-wave-owner-reuse" }))),
  );

  it.effect(
    "sendToRemoteThread releases on unambiguous rejection, keeps charge on replyLost/gateway/post-send failure, and confirms taskId on success or steer",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:remote-send-gate");
        const remoteThreadId = ThreadId.make("thread:remote-child");
        const remoteImplementer = role("gpt-5.4-coder", boxId);
        yield* startThread(
          orchestrator,
          threadId,
          partner({ implementer: remoteImplementer, maxFixRounds: 1 }),
        );
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
          includeLatestExecutedRun: true,
        });
        const run = runs[0]!;
        const implEvent = (yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-impl"),
          parentThreadId: threadId,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Implement on box.",
          role: "implementation",
          partnerPurpose: "implement",
          driver,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4-coder" },
          remoteChild: {
            environmentId: boxId,
            threadId: remoteThreadId,
            label: "Box",
            runId: RunId.make("run:remote-1"),
          },
          completionWake: "always",
        })).storedEvents.find(({ event }) => event.type === "subagent.updated")?.event;
        assert.strictEqual(implEvent?.type, "subagent.updated");
        const implTaskId =
          implEvent!.type === "subagent.updated" ? implEvent.payload.id : NodeId.make("x");
        const reviewEvent = (yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-review"),
          parentThreadId: threadId,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Review.",
          role: "review",
          partnerPurpose: "review",
          driver,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4-reviewer" },
          remoteChild: {
            environmentId: boxId,
            threadId: ThreadId.make("thread:remote-rev"),
            label: "Box",
            runId: RunId.make("run:remote-rev"),
          },
          completionWake: "always",
        })).storedEvents.find(({ event }) => event.type === "subagent.updated")?.event;
        assert.strictEqual(reviewEvent?.type, "subagent.updated");
        const reviewTaskId =
          reviewEvent!.type === "subagent.updated" ? reviewEvent.payload.id : NodeId.make("y");
        // Record the accepted review in model_partner_tasks directly (since dispatch bypassed reserve).
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO model_partner_tasks (
            partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
          )
          VALUES (
            ${`pt:${threadId}`}, ${threadId}, ${run.id},
            ${JSON.stringify({
              partnerTaskId: `pt:${threadId}`,
              threadId,
              anchorRunId: run.id,
              implementerFixUsed: 0,
              reviewUsed: 1,
              entries: {
                rev: {
                  purpose: "review",
                  state: "accepted",
                  taskId: reviewTaskId,
                  commandId: null,
                },
              },
            })},
            '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
          )
        `.pipe(Effect.orDie);
        const sentStub = {
          threadId: remoteThreadId,
          link: "[remote](t3://thread/remote)",
          messageId: MessageId.make("message:remote-1"),
          runId: RunId.make("run:remote-2"),
          status: "running" as const,
          delivery: "started" as const,
        };
        const callRemote = (
          clientRequestId: string,
          forward: Effect.Effect<typeof sentStub, OrchestratorMcpFailure>,
          afterSend: (
            sent: OrchestratorMcpThreadSendResult,
          ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure> = (sent) =>
            Effect.succeed(sent),
        ) =>
          service.sendToRemoteThread(
            scopeFor(threadId),
            boxId,
            { threadId: remoteThreadId, message: "Fix blocker.", clientRequestId },
            forward,
            afterSend,
          );

        // 1. Unambiguous pre-acceptance transport failure releases the charge.
        const unreachable = yield* callRemote(
          "rem-unreachable",
          Effect.fail(
            PeerMcpClient.PeerTransportFailure.from({
              kind: "unreachable",
              label: "Box",
              urls: ["https://box.test"],
            }),
          ),
        ).pipe(Effect.flip);
        assert.strictEqual(unreachable.code, "orchestration_error");
        assert.strictEqual((yield* stored(threadId))[0]?.implementerFixUsed, 0);

        // 2. Peer refusal (thread_not_sendable) releases the charge.
        const rejected = yield* callRemote(
          "rem-rejected",
          Effect.fail(
            new OrchestratorMcpFailure({ code: "thread_not_sendable", message: "archived" }),
          ),
        ).pipe(Effect.flip);
        assert.strictEqual(rejected.code, "thread_not_sendable");
        assert.strictEqual((yield* stored(threadId))[0]?.implementerFixUsed, 0);

        // 3. Uncertain replyLost keeps the charge (never auto-refunds).
        const lost = yield* callRemote(
          "rem-lost",
          Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" })),
        ).pipe(Effect.flip);
        assert.strictEqual(lost.code, "orchestration_error");
        assert.strictEqual((yield* stored(threadId))[0]?.implementerFixUsed, 1);

        // 4. With budget spent, a new remote send fails before invoking forward.
        let forwardCalled = false;
        const blocked = yield* callRemote(
          "rem-blocked",
          Effect.sync(() => {
            forwardCalled = true;
            return sentStub;
          }),
        ).pipe(Effect.flip);
        refused(blocked, "partner_budget_exhausted");
        assert.isFalse(forwardCalled);

        // 5. Post-send local followUp registration failure keeps the charge and confirms original taskId.
        yield* sql`
          UPDATE model_partner_tasks
          SET state_json = json_set(state_json, '$.implementerFixUsed', 0, '$.entries', json('{"rev":{"purpose":"review","state":"accepted","taskId":"' || ${reviewTaskId} || '","commandId":null}}'))
          WHERE thread_id = ${threadId}
        `.pipe(Effect.orDie);
        const followErr = yield* callRemote("rem-after-fail", Effect.succeed(sentStub), () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "local record failed",
            }),
          ),
        ).pipe(Effect.flip);
        assert.strictEqual(followErr.message, "local record failed");
        const afterFollowFail = (yield* stored(threadId))[0];
        assert.strictEqual(afterFollowFail?.implementerFixUsed, 1);
        const afterFailKey = String(
          OrchestratorMcpService.stableCommandId({
            scope: scopeFor(threadId),
            requestKey: `${boxId}:${remoteThreadId}:rem-after-fail`,
            operation: "remote-thread-send",
          }),
        );
        assert.include(afterFollowFail?.entries[afterFailKey], {
          state: "accepted",
          taskId: implTaskId,
        });

        // 6. Successful followUp confirms the new follow-up taskId.
        void projections;
        yield* sql`
          UPDATE model_partner_tasks
          SET state_json = json_set(state_json, '$.implementerFixUsed', 0, '$.entries', json('{"rev":{"purpose":"review","state":"accepted","taskId":"' || ${reviewTaskId} || '","commandId":null}}'))
          WHERE thread_id = ${threadId}
        `.pipe(Effect.orDie);
        const followedTaskId = NodeId.make("node:remote-followup-1");
        const ok = yield* callRemote("rem-ok", Effect.succeed(sentStub), (sent) =>
          Effect.succeed({ ...sent, taskId: followedTaskId }),
        );
        assert.strictEqual(ok.taskId, followedTaskId);
        const okKey = String(
          OrchestratorMcpService.stableCommandId({
            scope: scopeFor(threadId),
            requestKey: `${boxId}:${remoteThreadId}:rem-ok`,
            operation: "remote-thread-send",
          }),
        );
        assert.include((yield* stored(threadId))[0]?.entries[okKey], {
          state: "accepted",
          taskId: followedTaskId,
        });
      }).pipe(Effect.provide(layerEnvironment({ name: "partner-remote-send-gate" }))),
  );
});
