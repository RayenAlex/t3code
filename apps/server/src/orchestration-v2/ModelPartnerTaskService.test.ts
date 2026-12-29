import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerControlState,
  type ModelPartnerInterventionAction,
  type ModelPartnerRoleTarget,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelPartnerTaskService from "./ModelPartnerTaskService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const codex = ProviderInstanceId.make("codex");
const leadSelection: ModelSelection = { instanceId: codex, model: "gpt-5.4" };
const implementer: ModelPartnerRoleTarget = {
  kind: "model",
  selection: { instanceId: codex, model: "gpt-5.4-coder" },
};
const reviewer: ModelPartnerRoleTarget = {
  kind: "model",
  selection: { instanceId: codex, model: "gpt-5.4-reviewer" },
};
const partner = (
  overrides: Partial<ThreadModelPartnerBinding> = {},
): ThreadModelPartnerBinding => ({
  presetId: ModelPartnerPresetId.make("preset"),
  name: "Lead → Partner",
  planner: { kind: "lead" },
  implementer,
  reviewer,
  implementationPolicy: "smart",
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
  ...overrides,
});

// The tests share one database and a task belongs to a thread's run, so each takes its own thread.
let threads = 0;
const newThread = () => {
  const id = ThreadId.make(`thread:partner-task-${(threads += 1)}`);
  return { id, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id } };
};
type Thread = ReturnType<typeof newThread>;

const makeRun = (
  thread: { readonly id: ThreadId },
  id: RunId,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id,
  threadId: thread.id,
  ordinal: 1,
  providerInstanceId: codex,
  modelSelection: leadSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: NodeId.make(`node:${id}`),
  activeAttemptId: null,
  status: "running",
  requestedAt: EPOCH,
  startedAt: EPOCH,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});
const makeMessage = (
  thread: { readonly id: ThreadId },
  id: MessageId,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id,
  threadId: thread.id,
  runId: null,
  nodeId: null,
  role: "user",
  createdBy: "user",
  creationSource: "web",
  text: "Do the work",
  attachments: [],
  streaming: false,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides,
});

/** A thread's history, as the projection store and the receipt store answer the service. */
class History {
  readonly runs = new Map<RunId, OrchestrationV2Run>();
  readonly messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
  readonly threads = new Map<ThreadId, OrchestrationV2AppThread>();
  readonly subagents = new Map<NodeId, OrchestrationV2Subagent>();
  readonly turnItems = new Map<string, OrchestrationV2TurnItem>();
  constructor(runs: ReadonlyArray<OrchestrationV2Run>) {
    for (const run of runs) this.runs.set(run.id, run);
  }
}
const historyLayers = (history: History) =>
  Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getRun: (_threadId, runId) => Effect.sync(() => history.runs.get(runId)),
    getRunMessage: (_threadId, runId) =>
      Effect.sync(() => {
        const message = history.runs.get(runId)?.userMessageId;
        return message === undefined ? undefined : history.messages.get(message);
      }),
    findThread: (threadId) => Effect.sync(() => history.threads.get(threadId) ?? null),
    getThreadRecords: (threadId, _fields, filter) =>
      Effect.sync(() => ({
        thread: history.threads.get(threadId),
        runs: [...history.runs.values()].filter((run) => run.threadId === threadId),
        subagents: [...history.subagents.values()].filter(
          (subagent) =>
            subagent.threadId === threadId &&
            (filter?.subagentIds === undefined || filter.subagentIds.includes(subagent.id)),
        ),
        turnItems: [...history.turnItems.values()].filter((item) => item.threadId === threadId),
        messages: [...history.messages.values()].filter((message) => message.threadId === threadId),
      })),
  } as Partial<ProjectionStore.ProjectionStoreV2Shape> as ProjectionStore.ProjectionStoreV2Shape);

const insertAcceptedReceipt = (commandId: CommandId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
      ) VALUES (
        ${commandId}, 'thread', 'thread:test', '2026-01-01T00:00:00.000Z', 1, 'accepted', NULL
      )
      ON CONFLICT (command_id) DO UPDATE SET status = 'accepted'
    `.pipe(Effect.orDie);
  });
/** Built anew on each provision, over the caller's one database: a restart, to the service. */
const serviceLayer = (history: History) =>
  Layer.fresh(
    ModelPartnerTaskService.layer.pipe(
      Layer.provide(historyLayers(history)),
      Layer.provide(NodeCrypto.layerSecureRandom),
    ),
  );

type ReserveInput = Parameters<
  ModelPartnerTaskService.ModelPartnerTaskService["Service"]["reserve"]
>[0];
type Reserved = Effect.Success<
  ReturnType<ModelPartnerTaskService.ModelPartnerTaskService["Service"]["reserve"]>
>;
type Reserve = (
  input?: Partial<ReserveInput>,
) => Effect.Effect<
  Reserved,
  ModelPartnerTaskService.ModelPartnerTaskError,
  ModelPartnerTaskService.ModelPartnerTaskService
>;
interface StoredEntry {
  readonly purpose: string;
  readonly state: string;
  readonly taskId: string | null;
  readonly commandId: string | null;
  readonly sourceReviewKey?: string;
  readonly ownerKey?: string;
}
interface StoredState {
  readonly partnerTaskId: string;
  readonly anchorRunId: string;
  readonly implementerFixUsed: number;
  readonly reviewUsed: number;
  readonly entries: Readonly<Record<string, StoredEntry>>;
  readonly control?: ModelPartnerControlState;
}
const stored = Effect.fn("stored partner tasks")(function* (
  thread: Thread,
): Effect.fn.Return<ReadonlyArray<StoredState>, never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly stateJson: string }>`
    SELECT state_json AS "stateJson" FROM model_partner_tasks WHERE thread_id = ${thread.id}
  `.pipe(Effect.orDie);
  return rows.map((row) => JSON.parse(row.stateJson) as StoredState);
});

const exhausted = (
  error: ModelPartnerTaskService.ModelPartnerTaskError,
  purpose: "implementer_fix" | "review",
  used: number,
  limit: number,
) => {
  assert.strictEqual(error._tag, "ModelPartnerBudgetExhausted");
  if (error._tag !== "ModelPartnerBudgetExhausted") return;
  assert.include(error, { purpose, used, limit });
};

const confirmed = (taskId: string) => (reservation: Reserved | undefined) =>
  reservation?.confirm(NodeId.make(taskId)) ?? Effect.void;
const released = (reservation: Reserved | undefined) => reservation?.release() ?? Effect.void;

/** `thread` with a partner, its current run `run`; every call spends its own request key. */
const caller = (
  thread: Thread,
  history: History,
  run: OrchestrationV2Run,
  binding: ThreadModelPartnerBinding,
) => {
  let requests = 0;
  const reserve: Reserve = (input = {}) => {
    requests += 1;
    return Effect.flatMap(ModelPartnerTaskService.ModelPartnerTaskService, (service) =>
      service.reserve({
        thread: { ...thread, modelPartner: binding },
        run,
        role: "implementation",
        target: implementer,
        leadSelection,
        partnerInitiated: undefined,
        entryKey: `request-${requests}`,
        commandId: null,
        ...input,
      }),
    );
  };
  return {
    reserve,
    review: (input: Partial<ReserveInput> = {}) =>
      reserve({ role: "review", target: reviewer, ...input }),
  };
};
/** A thread with one active root run. */
const singleRun = () => {
  const thread = newThread();
  const run = makeRun(thread, RunId.make("run:root"));
  return { thread, run, history: new History([run]) };
};

const bindInHistory = (
  thread: Thread,
  history: History,
  binding: ThreadModelPartnerBinding | null,
) => {
  history.threads.set(thread.id, { ...thread, modelPartner: binding } as OrchestrationV2AppThread);
};

const getControlOf = (threadId: ThreadId) =>
  Effect.flatMap(ModelPartnerTaskService.ModelPartnerTaskService, (service) =>
    service.getControl(threadId),
  );

const interveneOn = (threadId: ThreadId, action: ModelPartnerInterventionAction) =>
  Effect.flatMap(ModelPartnerTaskService.ModelPartnerTaskService, (service) =>
    service.intervene(threadId, action),
  );

const blockedReason = (error: ModelPartnerTaskService.ModelPartnerTaskError) => {
  assert.strictEqual(error._tag, "ModelPartnerInterventionBlocked");
  return error._tag === "ModelPartnerInterventionBlocked" ? error.reason : undefined;
};

describe("ModelPartnerTaskService", () => {
  it.layer(
    SqlitePersistence.layerMemory.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    ),
  )("reserve", (it) => {
    it.effect(
      "lets a first implementation and a review through when no fix is allowed, then refuses the fix",
      () => {
        const { thread, run, history } = singleRun();
        const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 0 }));
        return Effect.gen(function* () {
          const first = yield* reserve();
          assert.strictEqual(first?.purpose, "implement");
          yield* confirmed("node:first")(first);
          const reviewReservation = yield* review();
          assert.strictEqual(reviewReservation?.purpose, "review");
          yield* confirmed("node:review")(reviewReservation);
          const refused = yield* reserve().pipe(Effect.flip);
          exhausted(refused, "implementer_fix", 0, 0);
          assert.strictEqual(
            refused.message,
            "Implementer fix budget exhausted (0/0). Do not delegate another implementer fix; Lead should fix remaining targeted blockers directly or report them honestly to the user.",
          );
          const [task] = yield* stored(thread);
          assert.include(task, { anchorRunId: run.id, implementerFixUsed: 0, reviewUsed: 1 });
          assert.include(task?.entries["request-1"], {
            purpose: "implement",
            state: "accepted",
            taskId: "node:first",
          });
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("never charges planning", () => {
      const { thread, run, history } = singleRun();
      const planner: ModelPartnerRoleTarget = {
        kind: "model",
        selection: { instanceId: codex, model: "gpt-5.4-planner" },
      };
      const { reserve } = caller(thread, history, run, partner({ maxFixRounds: 0, planner }));
      return Effect.gen(function* () {
        assert.strictEqual(
          (yield* reserve({ role: "research", target: planner }))?.purpose,
          "plan",
        );
        assert.strictEqual((yield* reserve({ role: "design", target: planner }))?.purpose, "plan");
        const [task] = yield* stored(thread);
        assert.include(task, { implementerFixUsed: 0, reviewUsed: 0 });
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect("lets one implementer fix through when one is allowed, then refuses the next", () => {
      const { thread, run, history } = singleRun();
      const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 1 }));
      return Effect.gen(function* () {
        yield* review().pipe(Effect.flatMap(confirmed("node:review")));
        assert.strictEqual((yield* reserve())?.purpose, "implementer_fix");
        exhausted(yield* reserve().pipe(Effect.flip), "implementer_fix", 1, 1);
        assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 1);
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect("does not count parallel first implementations as fix rounds", () => {
      const { thread, run, history } = singleRun();
      const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 1 }));
      return Effect.gen(function* () {
        for (const _ of [1, 2, 3]) {
          assert.strictEqual((yield* reserve())?.purpose, "implement");
        }
        yield* review().pipe(Effect.flatMap(confirmed("node:review")));
        assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 0);
        assert.strictEqual((yield* reserve())?.purpose, "implementer_fix");
        exhausted(yield* reserve().pipe(Effect.flip), "implementer_fix", 1, 1);
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect(
      "caps reviews where the policy says so, leaves older presets unlimited, and only for the partner's reviewer",
      () => {
        const { thread, run, history } = singleRun();
        const capped = caller(thread, history, run, partner({ policy: { maxReviewRounds: 2 } }));
        const other: ModelPartnerRoleTarget = {
          kind: "model",
          selection: { instanceId: codex, model: "gpt-5.4-other" },
        };
        return Effect.gen(function* () {
          assert.strictEqual((yield* capped.review())?.purpose, "review");
          assert.strictEqual((yield* capped.review())?.purpose, "review");
          exhausted(yield* capped.review().pipe(Effect.flip), "review", 2, 2);

          // A preset saved before policies existed keeps its reviews unlimited.
          const legacy = caller(thread, history, run, partner());
          for (const review of [1, 2, 3, 4, 5]) {
            assert.strictEqual(
              (yield* legacy.review({ entryKey: `legacy-${review}` }))?.purpose,
              "review",
            );
          }
          // A review by a model the person picked instead is not the partner's, so costs nothing.
          assert.isUndefined(yield* capped.review({ target: other }));
          assert.isUndefined(yield* capped.reserve({ target: other, role: undefined }));
          assert.strictEqual((yield* stored(thread))[0]?.reviewUsed, 7);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("pays once for a request delivered twice", () => {
      const { thread, run, history } = singleRun();
      const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 1 }));
      return Effect.gen(function* () {
        yield* review().pipe(Effect.flatMap(confirmed("node:review")));
        const request = { entryKey: "same-request", commandId: CommandId.make("command:1") };
        const first = yield* reserve(request);
        assert.strictEqual(first?.purpose, "implementer_fix");
        // Delivered again while its first delivery is still out, the retry is refused: sent on, it
        // would be dispatched twice, with no budget of its own.
        const racing = yield* reserve(request).pipe(Effect.flip);
        assert.strictEqual(racing._tag, "ModelPartnerDelegationInFlight");
        assert.strictEqual(
          racing.message,
          "An identical delegation request is still being processed. Wait for its result instead of sending it again.",
        );
        // Once accepted, the retry is neither charged nor refused: it already paid.
        yield* confirmed("node:fix")(first);
        assert.isUndefined(yield* reserve(request));
        exhausted(
          yield* reserve({ entryKey: "another-request" }).pipe(Effect.flip),
          "implementer_fix",
          1,
          1,
        );
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect(
      "refuses the second of two identical requests that race, and frees the key once the first is released",
      () => {
        const { thread, run, history } = singleRun();
        const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 2 }));
        const request = { entryKey: "same-request", commandId: CommandId.make("command:1") };
        const attempt = reserve(request).pipe(Effect.result);
        return Effect.gen(function* () {
          yield* review().pipe(Effect.flatMap(confirmed("node:review")));
          const outcome = yield* Effect.all([attempt, attempt], { concurrency: 2 });
          const taken = outcome.filter(Result.isSuccess);
          const refused = outcome.filter(Result.isFailure);
          assert.lengthOf(taken, 1);
          assert.lengthOf(refused, 1);
          assert.strictEqual(taken[0]?.success?.purpose, "implementer_fix");
          const racing = refused[0]?.failure;
          assert.strictEqual(racing?._tag, "ModelPartnerDelegationInFlight");
          // The loser took nothing: the one unit is the winner's.
          assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 1);
          // The winner never ran: its unit comes back, and the key is free for a later delivery.
          yield* released(taken[0]?.success);
          assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 0);
          assert.strictEqual((yield* reserve(request))?.purpose, "implementer_fix");
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "keeps a thread's twenty newest tasks and lets older settled ones go as new ones arrive",
      () => {
        const thread = newThread();
        const anchors = Array.from({ length: 22 }, (_, index) =>
          makeRun(thread, RunId.make(`run:anchor-${index + 1}`), { ordinal: index + 1 }),
        );
        const history = new History(anchors);
        return Effect.gen(function* () {
          for (const run of anchors) {
            const { reserve } = caller(thread, history, run, partner());
            yield* reserve().pipe(Effect.flatMap(confirmed(`node:${run.id}`)));
          }
          const kept = (yield* stored(thread)).map((task) => task.anchorRunId).toSorted();
          assert.deepEqual(
            kept,
            anchors
              .slice(2)
              .map((run) => run.id)
              .toSorted(),
          );
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "keeps an old task that still holds a reservation, and leaves other threads' tasks alone",
      () => {
        const thread = newThread();
        const other = newThread();
        const run = makeRun(thread, RunId.make("run:new"));
        const history = new History([run]);
        /** A stored task as an earlier process left it: one entry, settled or still held. */
        const insert = (row: {
          readonly id: string;
          readonly thread: Thread;
          readonly updatedAt: string;
          readonly entryState: "reserved" | "accepted";
        }) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const stateJson = JSON.stringify({
              partnerTaskId: row.id,
              threadId: row.thread.id,
              anchorRunId: `run:${row.id}`,
              implementerFixUsed: 0,
              reviewUsed: 0,
              entries: {
                only: {
                  purpose: "implement",
                  state: row.entryState,
                  taskId: null,
                  commandId: null,
                },
              },
            });
            yield* sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${row.id}, ${row.thread.id}, ${`run:${row.id}`},
              ${stateJson}, ${row.updatedAt}, ${row.updatedAt}
            )
          `.pipe(Effect.orDie);
          });
        const ids = (owner: Thread) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly partnerTaskId: string }>`
            SELECT partner_task_id AS "partnerTaskId" FROM model_partner_tasks
            WHERE thread_id = ${owner.id}
          `.pipe(Effect.orDie);
            return rows.map((row) => row.partnerTaskId).toSorted();
          });
        const oneBased = (length: number) => Array.from({ length }, (_, i) => i + 1);
        return Effect.gen(function* () {
          // Dated before the clock's epoch, so the row the reserve adds below is the newest.
          // Oldest of all, and still waiting on a process that may yet confirm it.
          yield* insert({
            id: "held",
            thread,
            updatedAt: "1969-01-01T00:00:00.000Z",
            entryState: "reserved",
          });
          for (const index of oneBased(21)) {
            yield* insert({
              id: `settled-${index}`,
              thread,
              updatedAt: `1969-02-01T00:00:${String(index).padStart(2, "0")}.000Z`,
              entryState: "accepted",
            });
          }
          for (const index of oneBased(25)) {
            yield* insert({
              id: `elsewhere-${index}`,
              thread: other,
              updatedAt: "1969-03-01T00:00:00.000Z",
              entryState: "accepted",
            });
          }
          // A new task arrives: the two oldest settled ones are past the twenty kept, the held one stays.
          const { reserve } = caller(thread, history, run, partner());
          yield* reserve().pipe(Effect.flatMap(confirmed("node:new")));
          const remaining = yield* ids(thread);
          assert.lengthOf(remaining, 21);
          assert.include(remaining, "held");
          assert.notInclude(remaining, "settled-1");
          assert.notInclude(remaining, "settled-2");
          assert.include(remaining, "settled-3");
          assert.lengthOf(yield* ids(other), 25);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("lets exactly one of two delegations racing for the last fix take it", () => {
      const { thread, run, history } = singleRun();
      const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 1 }));
      return Effect.gen(function* () {
        yield* review().pipe(Effect.flatMap(confirmed("node:review")));
        const race = (entryKey: string) =>
          reserve({ entryKey }).pipe(
            Effect.map((reservation) => reservation?.purpose),
            Effect.result,
          );
        const outcome = yield* Effect.all([race("race-a"), race("race-b")], { concurrency: 2 });
        const refused = outcome.filter(Result.isFailure);
        const taken = outcome.filter(Result.isSuccess);
        assert.lengthOf(refused, 1);
        assert.lengthOf(taken, 1);
        if (refused[0] !== undefined) exhausted(refused[0].failure, "implementer_fix", 1, 1);
        assert.strictEqual(taken[0]?.success, "implementer_fix");
        assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 1);
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect(
      "keeps spent budget across a restart, and settles what the stopped process left reserved",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ maxFixRounds: 2, policy: { maxReviewRounds: 1 } });
        const beforeRestart = Effect.gen(function* () {
          const { reserve, review } = caller(thread, history, run, binding);
          yield* review({
            entryKey: "review",
            commandId: CommandId.make("command:review"),
          }).pipe(Effect.flatMap(confirmed("node:review")));
          // One reserve is accepted by the orchestrator before the crash; the other never ran.
          const acceptedFix = yield* reserve({
            entryKey: "accepted-fix",
            commandId: CommandId.make("command:accepted-fix"),
          });
          assert.strictEqual(acceptedFix?.purpose, "implementer_fix");
          assert.strictEqual(
            (yield* reserve({
              entryKey: "orphan-fix",
              commandId: CommandId.make("command:orphan-fix"),
            }))?.purpose,
            "implementer_fix",
          );
          assert.include((yield* stored(thread))[0], { reviewUsed: 1, implementerFixUsed: 2 });
          // The crash lands after dispatch but before confirm: write the receipt the run left.
          yield* insertAcceptedReceipt(CommandId.make("command:accepted-fix"));
        });
        const afterRestart = Effect.gen(function* () {
          const { reserve, review } = caller(thread, history, run, binding);
          // The review budget is still spent, and so is the fix whose task exists.
          exhausted(yield* review({ entryKey: "review-again" }).pipe(Effect.flip), "review", 1, 1);
          // The orphan's unit comes back, so one more fix fits.
          assert.strictEqual(
            (yield* reserve({ entryKey: "after-restart" }))?.purpose,
            "implementer_fix",
          );
          exhausted(
            yield* reserve({ entryKey: "one-too-many" }).pipe(Effect.flip),
            "implementer_fix",
            2,
            2,
          );
        });
        return Effect.gen(function* () {
          yield* beforeRestart.pipe(Effect.provide(serviceLayer(history)));
          yield* afterRestart.pipe(Effect.provide(serviceLayer(history)));
          const [task] = yield* stored(thread);
          assert.include(task, { reviewUsed: 1, implementerFixUsed: 2 });
          assert.include(task?.entries["accepted-fix"], { state: "accepted" });
          assert.strictEqual(task?.entries["orphan-fix"], undefined);
        });
      },
    );

    it.effect(
      "follows a request through continuations and delegated wakes, and starts anew for a new message",
      () => {
        const thread = newThread();
        const first = makeRun(thread, RunId.make("run:first"));
        const woken = makeRun(thread, RunId.make("run:woken"), { ordinal: 2 });
        const continued = makeRun(thread, RunId.make("run:continued"), {
          ordinal: 3,
          usageLimitContinuationOfRunId: woken.id,
        });
        const restarted = makeRun(thread, RunId.make("run:restarted"), {
          ordinal: 4,
          restartContinuationOfRunId: continued.id,
        });
        const fresh = makeRun(thread, RunId.make("run:fresh"), { ordinal: 5 });
        const history = new History([first, woken, continued, restarted, fresh]);
        history.messages.set(first.userMessageId, makeMessage(thread, first.userMessageId));
        // The wake a delegated task's completion starts belongs to the run that delegated it.
        history.messages.set(
          woken.userMessageId,
          makeMessage(thread, woken.userMessageId, {
            text: "Your delegated task finished.",
            delegatedCompletion: { parentRunId: first.id, generation: 1, taskIds: [] },
          }),
        );
        history.messages.set(fresh.userMessageId, makeMessage(thread, fresh.userMessageId));
        const binding = partner({ maxFixRounds: 1 });
        return Effect.gen(function* () {
          const firstReview = yield* caller(thread, history, first, binding).review({
            entryKey: "review",
          });
          assert.strictEqual(firstReview?.purpose, "review");
          yield* confirmed("node:first-review")(firstReview);
          assert.strictEqual(
            (yield* caller(thread, history, woken, binding).reserve({ entryKey: "fix-woken" }))
              ?.purpose,
            "implementer_fix",
          );
          exhausted(
            yield* caller(thread, history, continued, binding)
              .reserve({ entryKey: "fix-continued" })
              .pipe(Effect.flip),
            "implementer_fix",
            1,
            1,
          );
          exhausted(
            yield* caller(thread, history, restarted, binding)
              .reserve({ entryKey: "fix-restarted" })
              .pipe(Effect.flip),
            "implementer_fix",
            1,
            1,
          );
          // A message the person sent since is its own request, with its own budget.
          assert.strictEqual(
            (yield* caller(thread, history, fresh, binding).reserve({ entryKey: "fix-fresh" }))
              ?.purpose,
            "implement",
          );
          const tasks = yield* stored(thread);
          assert.deepEqual(
            tasks.map((task) => task.anchorRunId),
            [first.id, fresh.id],
          );
          assert.notEqual(tasks[0]?.partnerTaskId, tasks[1]?.partnerTaskId);
          assert.include(tasks[0], { reviewUsed: 1, implementerFixUsed: 1 });
          assert.include(tasks[1], { reviewUsed: 0, implementerFixUsed: 0 });
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "leaves threads a person does not drive, and roles the partner does not fill, alone",
      () => {
        const { thread, run, history } = singleRun();
        const bound: ReserveInput["thread"] = { ...thread, modelPartner: partner() };
        let requests = 0;
        const request = (input: Partial<ReserveInput> = {}) =>
          Effect.flatMap(ModelPartnerTaskService.ModelPartnerTaskService, (service) =>
            service.reserve({
              thread: bound,
              run,
              role: "implementation",
              target: implementer,
              leadSelection,
              partnerInitiated: undefined,
              entryKey: `request-${(requests += 1)}`,
              commandId: null,
              ...input,
            }),
          );
        return Effect.gen(function* () {
          const delegated: ReserveInput["thread"] = {
            ...bound,
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:elsewhere"),
              threadId: ThreadId.make("thread:parent"),
              title: "Parent",
            },
          };
          const sideChat: ReserveInput["thread"] = {
            ...bound,
            lineage: {
              ...bound.lineage,
              parentThreadId: ThreadId.make("thread:parent"),
              sideChat: true,
            },
          };
          assert.isUndefined(yield* request({ thread: delegated }));
          assert.isUndefined(yield* request({ thread: sideChat }));
          assert.isUndefined(yield* request({ thread: { ...bound, modelPartner: null } }));
          // A role the partner has no model for is someone else's delegation.
          assert.isUndefined(yield* request({ role: "general" }));
          assert.isUndefined(yield* request({ role: "test" }));
          assert.isUndefined(yield* request({ target: reviewer }));
          // A caller that says the partner did not start it spends none of the partner's budget.
          assert.isUndefined(yield* request({ partnerInitiated: false }));
          assert.lengthOf(yield* stored(thread), 0);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );
    it.effect(
      "never charges a review or an implementation that runs on the lead's own model",
      () => {
        const onLead: ModelPartnerRoleTarget = { kind: "lead" };
        // A partner whose reviewer is the lead itself: a review there is self-review, never the
        // partner's. One whose implementer is the lead: its work is no fix round, even past the cap.
        const selfReviewed = singleRun();
        const selfImplemented = singleRun();
        const history = new History([selfReviewed.run, selfImplemented.run]);
        const leadReviewer = caller(
          selfReviewed.thread,
          history,
          selfReviewed.run,
          partner({ reviewer: onLead }),
        );
        const leadImplementer = caller(
          selfImplemented.thread,
          history,
          selfImplemented.run,
          partner({ implementer: onLead, maxFixRounds: 0 }),
        );
        return Effect.gen(function* () {
          assert.isUndefined(yield* leadReviewer.review({ target: onLead }));
          assert.lengthOf(yield* stored(selfReviewed.thread), 0);

          yield* leadImplementer.review().pipe(Effect.flatMap(confirmed("node:review")));
          assert.isUndefined(yield* leadImplementer.reserve({ target: onLead }));
          assert.isUndefined(
            yield* leadImplementer.reserve({ target: onLead, partnerInitiated: true }),
          );
          // The partner's model reviewer is still the review that is paid for; nothing else is.
          assert.isUndefined(yield* leadImplementer.reserve({ target: implementer }));
          assert.include((yield* stored(selfImplemented.thread))[0], {
            implementerFixUsed: 0,
            reviewUsed: 1,
          });
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("treats request keys named like prototype members as ordinary keys", () => {
      const { thread, run, history } = singleRun();
      const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 1 }));
      const state = Effect.map(stored(thread), (tasks) => tasks[0]);
      const inherited = ["constructor", "toString", "hasOwnProperty"];
      return Effect.gen(function* () {
        // Each is a request of its own: none reads as an entry the state already holds.
        for (const entryKey of inherited) {
          const reservation = yield* review({ entryKey });
          assert.strictEqual(reservation?.purpose, "review");
          yield* confirmed(`node:${entryKey}`)(reservation);
        }
        assert.strictEqual((yield* state)?.reviewUsed, 3);
        // Delivered again, each was already paid for.
        for (const entryKey of inherited) {
          assert.isUndefined(yield* review({ entryKey }));
        }
        assert.strictEqual((yield* state)?.reviewUsed, 3);

        // A reservation under such a key is real: it holds the last fix until it is released.
        const reserved = yield* reserve({ entryKey: "__proto__" });
        assert.strictEqual(reserved?.purpose, "implementer_fix");
        exhausted(
          yield* reserve({ entryKey: "another" }).pipe(Effect.flip),
          "implementer_fix",
          1,
          1,
        );
        yield* released(reserved);
        assert.strictEqual((yield* state)?.implementerFixUsed, 0);
        assert.isFalse(Object.hasOwn((yield* state)?.entries ?? {}, "__proto__"));
        assert.strictEqual((yield* state)?.entries["constructor"]?.state, "accepted");
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect(
      "keeps one task's reservation in flight when another task's settles under the same key",
      () => {
        const first = singleRun();
        const second = singleRun();
        const history = new History([first.run, second.run]);
        const binding = partner({ maxFixRounds: 1 });
        const a = caller(first.thread, history, first.run, binding);
        const b = caller(second.thread, history, second.run, binding);
        return Effect.gen(function* () {
          yield* a.review().pipe(Effect.flatMap(confirmed("node:review:a")));
          yield* b.review().pipe(Effect.flatMap(confirmed("node:review:b")));
          // Both arrived under one key: the first never ran, the second is still in flight.
          const aFix = yield* a.reserve({ entryKey: "shared-key" });
          const bFix = yield* b.reserve({ entryKey: "shared-key" });
          assert.strictEqual(aFix?.purpose, "implementer_fix");
          assert.strictEqual(bFix?.purpose, "implementer_fix");
          yield* released(aFix);
          assert.strictEqual((yield* stored(first.thread))[0]?.implementerFixUsed, 0);

          // Settling the first must not make the second look abandoned: its next fix stays refused.
          exhausted(
            yield* b.reserve({ entryKey: "next-key" }).pipe(Effect.flip),
            "implementer_fix",
            1,
            1,
          );
          assert.include((yield* stored(second.thread))[0], {
            implementerFixUsed: 1,
            reviewUsed: 1,
          });
          assert.strictEqual(
            (yield* stored(second.thread))[0]?.entries["shared-key"]?.state,
            "reserved",
          );
          yield* confirmed("node:fix:b")(bFix);
          assert.strictEqual(
            (yield* stored(second.thread))[0]?.entries["shared-key"]?.state,
            "accepted",
          );
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "keeps a reserved budget when the receipt lookup fails after a restart rather than refunding it",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ maxFixRounds: 2 });
        const beforeCrash = Effect.gen(function* () {
          const { reserve } = caller(thread, history, run, binding);
          const held = yield* reserve({
            entryKey: "held",
            commandId: CommandId.make("command:receipt-outage"),
          });
          assert.strictEqual(held?.purpose, "implement");
        });
        const duringOutage = Effect.gen(function* () {
          const { reserve } = caller(thread, history, run, binding);
          const failure = yield* reserve({ entryKey: "during-outage" }).pipe(Effect.flip);
          assert.strictEqual(failure._tag, "ModelPartnerTaskStoreError");
        });
        const renameTable = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_command_receipts RENAME TO receipts_outage_paused`.pipe(
            Effect.orDie,
          );
        });
        const restoreTable = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE receipts_outage_paused RENAME TO orchestration_command_receipts`.pipe(
            Effect.orDie,
          );
        });
        const outageScenario = Effect.gen(function* () {
          yield* renameTable;
          yield* duringOutage.pipe(Effect.provide(serviceLayer(history)));
        }).pipe(Effect.ensuring(restoreTable), Effect.uninterruptible);
        return Effect.gen(function* () {
          yield* beforeCrash.pipe(Effect.provide(serviceLayer(history)));
          yield* outageScenario;
          const [task] = yield* stored(thread);
          assert.include(task, { implementerFixUsed: 0, reviewUsed: 0 });
          assert.strictEqual(task?.entries["held"]?.state, "reserved");
        });
      },
    );

    it.effect(
      "never charges a command that already has an accepted receipt again under a new task anchor",
      () => {
        const firstThread = newThread();
        const rootA = makeRun(firstThread, RunId.make("run:anchor-a"));
        const history = new History([rootA]);
        const binding = partner({ maxFixRounds: 2, policy: { maxReviewRounds: 3 } });
        return Effect.gen(function* () {
          const { review } = caller(firstThread, history, rootA, binding);
          const command = CommandId.make("command:replayed-across-roots");
          yield* review({ entryKey: String(command), commandId: command }).pipe(
            Effect.flatMap(confirmed("node:remote-review")),
          );
          yield* insertAcceptedReceipt(command);

          // A brand-new user message starts root B under the same provider session and clientRequestId.
          const rootB = makeRun(firstThread, RunId.make("run:anchor-b"), { ordinal: 2 });
          const replay = yield* caller(firstThread, history, rootB, binding).review({
            entryKey: String(command),
            commandId: command,
          });
          assert.isUndefined(replay);
          const tasks = yield* stored(firstThread);
          assert.lengthOf(tasks, 1);
          assert.include(tasks[0], { reviewUsed: 1 });
          assert.strictEqual(tasks[0]?.anchorRunId, rootA.id);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("only treats implementations after an accepted review as implementer fixes", () => {
      const { thread, run, history } = singleRun();
      const binding = partner({ maxFixRounds: 0 });
      return Effect.gen(function* () {
        const { reserve, review } = caller(thread, history, run, binding);
        const pendingReview = yield* review({ entryKey: "review-pending" });
        assert.strictEqual(pendingReview?.purpose, "review");

        // The review is still only reserved (not accepted); a parallel first implementation is no fix.
        const parallelFirst = yield* reserve({ entryKey: "parallel-first" });
        assert.strictEqual(parallelFirst?.purpose, "implement");
        assert.include((yield* stored(thread))[0], { implementerFixUsed: 0 });

        // Once the review is accepted, an implementation answers its findings and hits the 0 cap.
        yield* confirmed("node:review-pending")(pendingReview);
        exhausted(
          yield* reserve({ entryKey: "after-accepted-review" }).pipe(Effect.flip),
          "implementer_fix",
          0,
          0,
        );
        assert.include((yield* stored(thread))[0], { implementerFixUsed: 0 });
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect(
      "never refunds on release once a command has an accepted receipt or receipts cannot be read",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ maxFixRounds: 2 });
        return Effect.gen(function* () {
          const { reserve } = caller(thread, history, run, binding);
          const a = yield* reserve({
            entryKey: "rel-a",
            commandId: CommandId.make("command:rel-a"),
          });
          const b = yield* reserve({
            entryKey: "rel-b",
            commandId: CommandId.make("command:rel-b"),
          });
          assert.strictEqual(a?.purpose, "implement");

          // a's command was accepted before a downstream read failed: release must keep its budget.
          yield* insertAcceptedReceipt(CommandId.make("command:rel-a"));
          yield* released(a);
          const afterA = (yield* stored(thread))[0];
          assert.isDefined(afterA?.entries["rel-a"]);
          assert.strictEqual(afterA?.entries["rel-a"]?.state, "accepted");

          // b has no receipt yet, so a normal failure refund returns its budget cleanly.
          yield* released(b);
          assert.isUndefined((yield* stored(thread))[0]?.entries["rel-b"]);

          // c: simulate receipt store read failure during release: budget is kept, never refunded.
          const c = yield* reserve({
            entryKey: "rel-c",
            commandId: CommandId.make("command:rel-c"),
          });
          assert.strictEqual(c?.purpose, "implement");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_command_receipts RENAME TO receipts_rel_paused`.pipe(
            Effect.orDie,
          );
          yield* (c?.release() ?? Effect.void).pipe(
            Effect.ensuring(
              sql`ALTER TABLE receipts_rel_paused RENAME TO orchestration_command_receipts`.pipe(
                Effect.orDie,
              ),
            ),
          );
          const afterC = (yield* stored(thread))[0];
          assert.isDefined(afterC?.entries["rel-c"]);
          assert.strictEqual(afterC?.entries["rel-c"]?.state, "accepted");
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );
  });

  it.layer(
    SqlitePersistence.layerMemory.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    ),
  )("interventions", (it) => {
    it.effect(
      "pauses partner implement and review delegations without blocking user or non-partner work, until resume",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner();
        bindInHistory(thread, history, binding);
        const { reserve, review } = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const paused = yield* interveneOn(thread.id, "pause");
          assert.isTrue(paused.control.paused);
          assert.isTrue(paused.active);
          assert.strictEqual(blockedReason(yield* reserve().pipe(Effect.flip)), "paused");
          assert.strictEqual(blockedReason(yield* review().pipe(Effect.flip)), "paused");
          // The user explicitly asking for a task, or a model the partner does not pay for, still runs.
          assert.isUndefined(yield* reserve({ partnerInitiated: false }));
          assert.isUndefined(
            yield* reserve({
              role: "review",
              target: { kind: "model", selection: { instanceId: codex, model: "other-model" } },
            }),
          );
          const resumed = yield* interveneOn(thread.id, "resume");
          assert.isFalse(resumed.control.paused);
          assert.strictEqual((yield* reserve())?.purpose, "implement");
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("stops partner auto delegation and resumes it again without a one-way door", () => {
      const { thread, run, history } = singleRun();
      const binding = partner();
      bindInHistory(thread, history, binding);
      const { reserve, review } = caller(thread, history, run, binding);
      return Effect.gen(function* () {
        const stopped = yield* interveneOn(thread.id, "stop");
        assert.include(stopped.control, { stopped: true, paused: false });
        assert.strictEqual(blockedReason(yield* reserve().pipe(Effect.flip)), "stopped");
        assert.strictEqual(blockedReason(yield* review().pipe(Effect.flip)), "stopped");
        const resumed = yield* interveneOn(thread.id, "resume");
        assert.include(resumed.control, { stopped: false, paused: false });
        assert.strictEqual((yield* reserve())?.purpose, "implement");
        assert.strictEqual((yield* review())?.purpose, "review");
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect("adds one fix budget on top of maxFixRounds 0 and refuses the next fix", () => {
      const { thread, run, history } = singleRun();
      const binding = partner({ maxFixRounds: 0 });
      bindInHistory(thread, history, binding);
      const { reserve, review } = caller(thread, history, run, binding);
      return Effect.gen(function* () {
        const firstReview = yield* review({ entryKey: "fix-budget-review" });
        yield* confirmed("node:fix-budget-review")(firstReview);
        // Without the bonus, even the first fix after an accepted review is over budget.
        exhausted(
          yield* reserve({ entryKey: "fix-before-bonus" }).pipe(Effect.flip),
          "implementer_fix",
          0,
          0,
        );
        const funded = yield* interveneOn(thread.id, "add_fix_budget");
        assert.strictEqual(funded.control.bonusFixBudget, 1);
        const fix = yield* reserve({ entryKey: "fix-with-bonus" });
        assert.strictEqual(fix?.purpose, "implementer_fix");
        yield* confirmed("node:fix-with-bonus")(fix);
        exhausted(
          yield* reserve({ entryKey: "fix-over-bonus" }).pipe(Effect.flip),
          "implementer_fix",
          1,
          1,
        );
      }).pipe(Effect.provide(serviceLayer(history)));
    });

    it.effect(
      "skips one partner review once, spends no review budget on it, then allows review",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ policy: { maxReviewRounds: 1 } });
        bindInHistory(thread, history, binding);
        const { review } = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const queued = yield* interveneOn(thread.id, "skip_review_once");
          assert.strictEqual(queued.control.skipReviewCount, 1);
          assert.strictEqual(blockedReason(yield* review().pipe(Effect.flip)), "review_skipped");
          const afterSkip = yield* getControlOf(thread.id);
          assert.strictEqual(afterSkip.control.skipReviewCount, 0);
          assert.strictEqual(afterSkip.control.interventions.at(-1)?.action, "skip_review_once");
          assert.strictEqual((yield* review())?.purpose, "review");
          exhausted(yield* review().pipe(Effect.flip), "review", 1, 1);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("persists intervention flags and counters across a fresh service instance", () => {
      const { thread, run, history } = singleRun();
      const binding = partner();
      bindInHistory(thread, history, binding);
      const beforeRestart = Effect.gen(function* () {
        yield* interveneOn(thread.id, "pause");
        yield* interveneOn(thread.id, "add_fix_budget");
        yield* interveneOn(thread.id, "add_fix_budget");
        yield* interveneOn(thread.id, "skip_review_once");
      });
      const afterRestart = Effect.gen(function* () {
        const { control, active } = yield* getControlOf(thread.id);
        assert.isTrue(active);
        assert.include(control, {
          paused: true,
          stopped: false,
          bonusFixBudget: 2,
          skipReviewCount: 1,
        });
        assert.deepEqual(
          control.interventions.map((entry) => entry.action),
          ["pause", "add_fix_budget", "add_fix_budget", "skip_review_once"],
        );
        const { reserve } = caller(thread, history, run, binding);
        assert.strictEqual(blockedReason(yield* reserve().pipe(Effect.flip)), "paused");
      });
      return Effect.gen(function* () {
        yield* beforeRestart.pipe(Effect.provide(serviceLayer(history)));
        yield* afterRestart.pipe(Effect.provide(serviceLayer(history)));
      });
    });

    it.effect(
      "rejects intervene on threads without an eligible partner and defaults getControl",
      () => {
        const { thread, history } = singleRun();
        bindInHistory(thread, history, null);
        const missingId = ThreadId.make(`thread:missing-${thread.id}`);
        return Effect.gen(function* () {
          const noRows = yield* getControlOf(thread.id);
          assert.isFalse(noRows.active);
          assert.deepEqual(
            {
              paused: noRows.control.paused,
              stopped: noRows.control.stopped,
              skipReviewCount: noRows.control.skipReviewCount,
              bonusFixBudget: noRows.control.bonusFixBudget,
              interventions: noRows.control.interventions,
            },
            {
              paused: false,
              stopped: false,
              skipReviewCount: 0,
              bonusFixBudget: 0,
              interventions: [],
            },
          );
          assert.strictEqual((yield* stored(thread)).length, 0);

          const denied = yield* interveneOn(thread.id, "pause").pipe(Effect.flip);
          assert.strictEqual(denied._tag, "ModelPartnerControlError");
          if (denied._tag === "ModelPartnerControlError")
            assert.strictEqual(denied.code, "not_eligible");

          const missingGet = yield* getControlOf(missingId).pipe(Effect.flip);
          assert.strictEqual(missingGet._tag, "ModelPartnerControlError");
          if (missingGet._tag === "ModelPartnerControlError") {
            assert.strictEqual(missingGet.code, "thread_not_found");
          }
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "applies controls written before a new task's first reservation to that task's anchor, not the prior task row",
      () => {
        const { thread, run: runA, history } = singleRun();
        const binding = partner({ maxFixRounds: 0 });
        bindInHistory(thread, history, binding);
        const runB: OrchestrationV2Run = {
          ...makeRun(thread, RunId.make("run:task-b")),
          ordinal: 2,
          status: "running",
          completedAt: null,
        };
        history.runs.set(runB.id, runB);
        return Effect.gen(function* () {
          // Task A already reserved a task row earlier.
          const a = caller(thread, history, runA, binding);
          const firstA = yield* a.reserve({ entryKey: "a-first" });
          yield* confirmed("node:a-impl")(firstA);
          const tasksBefore = yield* stored(thread);
          assert.strictEqual(tasksBefore.length, 1);
          assert.strictEqual(tasksBefore[0]?.anchorRunId, runA.id);

          // User starts task B (active run B) and pauses before B's first delegation.
          yield* interveneOn(thread.id, "pause");
          const b = caller(thread, history, runB, binding);
          assert.strictEqual(
            blockedReason(yield* b.reserve({ entryKey: "b-impl" }).pipe(Effect.flip)),
            "paused",
          );
          // The pause row is attached to anchor B, and task A's row was left untouched.
          const afterPause = yield* stored(thread);
          const rowB = afterPause.find((t) => t.anchorRunId === runB.id);
          assert.isDefined(rowB);
          assert.strictEqual(rowB?.control?.paused, true);
          assert.strictEqual(
            afterPause.find((t) => t.anchorRunId === runA.id)?.control?.paused,
            undefined,
          );

          // Resume B and attach bonus + skip quota before B's first review is ever reserved.
          yield* interveneOn(thread.id, "resume");
          yield* interveneOn(thread.id, "add_fix_budget");
          yield* interveneOn(thread.id, "skip_review_once");
          assert.strictEqual(blockedReason(yield* b.review().pipe(Effect.flip)), "review_skipped");
          // Next review is allowed again after the single skip quota was consumed.
          const rev = yield* b.review();
          yield* confirmed("node:b-review")(rev);
          // With maxFixRounds 0 plus 1 bonus fix, B gets exactly one fix.
          const fix = yield* b.reserve({ entryKey: "b-fix-1" });
          assert.strictEqual(fix?.purpose, "implementer_fix");
          yield* confirmed("node:b-fix")(fix);
          const secondFixError = yield* b.reserve({ entryKey: "b-fix-2" }).pipe(Effect.flip);
          assert.strictEqual(secondFixError._tag, "ModelPartnerBudgetExhausted");
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "pauses the running turn rather than a later queued run when intervening during a run",
      () => {
        const { thread, run: runA, history } = singleRun();
        const runningA: OrchestrationV2Run = { ...runA, status: "running", completedAt: null };
        const queuedB: OrchestrationV2Run = {
          ...makeRun(thread, RunId.make("run:queued-b")),
          ordinal: 2,
          status: "queued",
          completedAt: null,
        };
        history.runs.set(runningA.id, runningA);
        history.runs.set(queuedB.id, queuedB);
        const binding = partner({ maxFixRounds: 1 });
        bindInHistory(thread, history, binding);
        return Effect.gen(function* () {
          yield* interveneOn(thread.id, "pause");
          const a = caller(thread, history, runningA, binding);
          assert.strictEqual(
            blockedReason(yield* a.reserve({ entryKey: "a-run-blocked" }).pipe(Effect.flip)),
            "paused",
          );
          const tasks = yield* stored(thread);
          assert.strictEqual(tasks.length, 1);
          assert.strictEqual(tasks[0]?.anchorRunId, runningA.id);
          assert.strictEqual(tasks[0]?.control?.paused, true);
          assert.isUndefined(tasks.find((t) => t.anchorRunId === queuedB.id));
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "counts a fallback model's implementation delegations under the implementer fix budget, never as review",
      () => {
        const { thread, run, history } = singleRun();
        const fallbackTarget: ModelPartnerRoleTarget = {
          kind: "model",
          selection: { instanceId: codex, model: "gpt-5.4-fallback" },
        };
        const binding = partner({
          maxFixRounds: 1,
          policy: { unavailablePolicy: "fallback", fallbackTarget },
        });
        const { reserve, review } = caller(thread, history, run, binding);
        const reserveFallback = (input: Partial<ReserveInput> = {}) =>
          reserve({ target: fallbackTarget, ...input });
        return Effect.gen(function* () {
          // A review delegated to the fallback model is not the partner's reviewer.
          const notReview = yield* reserveFallback({ role: "review" });
          assert.isUndefined(notReview);

          const first = yield* reserveFallback();
          assert.strictEqual(first?.purpose, "implement");
          yield* confirmed("node:fallback-first")(first);
          const [afterFirst] = yield* stored(thread);
          assert.include(afterFirst, { reviewUsed: 0, implementerFixUsed: 0 });
          const firstEntry = Object.values(afterFirst?.entries ?? {}).find(
            (entry) => entry.taskId === "node:fallback-first",
          );
          assert.include(firstEntry, { purpose: "implement", state: "accepted" });

          yield* review().pipe(Effect.flatMap(confirmed("node:review")));
          const fix = yield* reserveFallback();
          assert.strictEqual(fix?.purpose, "implementer_fix");
          yield* confirmed("node:fallback-fix")(fix);
          exhausted(yield* reserveFallback().pipe(Effect.flip), "implementer_fix", 1, 1);
          const [task] = yield* stored(thread);
          assert.include(task, { reviewUsed: 1, implementerFixUsed: 1 });
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "ignores fallbackTarget for implementation unless unavailablePolicy is fallback on a model target",
      () => {
        const { thread, run, history } = singleRun();
        const fallbackTarget: ModelPartnerRoleTarget = {
          kind: "model",
          selection: { instanceId: codex, model: "gpt-5.4-fallback" },
        };
        return Effect.gen(function* () {
          let call = 0;
          for (const unavailablePolicy of ["pause", "wait", "lead"] as const) {
            const { reserve } = caller(
              thread,
              history,
              run,
              partner({ maxFixRounds: 1, policy: { unavailablePolicy, fallbackTarget } }),
            );
            assert.isUndefined(
              yield* reserve({
                role: "implementation",
                target: fallbackTarget,
                entryKey: `ignored-${(call += 1)}`,
              }),
            );
          }
          const unsetPolicy = caller(
            thread,
            history,
            run,
            partner({ maxFixRounds: 1, policy: { fallbackTarget } }),
          );
          assert.isUndefined(
            yield* unsetPolicy.reserve({
              role: "implementation",
              target: fallbackTarget,
              entryKey: `ignored-${(call += 1)}`,
            }),
          );
          // A `lead` fallback target matching the lead's own model is not an implementer role either.
          const leadFallback = caller(
            thread,
            history,
            run,
            partner({
              maxFixRounds: 1,
              policy: {
                unavailablePolicy: "fallback",
                fallbackTarget: { kind: "lead" },
              },
            }),
          );
          assert.isUndefined(
            yield* leadFallback.reserve({
              role: "implementation",
              target: { kind: "lead" },
              entryKey: `ignored-${(call += 1)}`,
            }),
          );
          const tasks = yield* stored(thread);
          assert.strictEqual(tasks.length, 0);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );
  });
});

const seedLimitedSubagent = (input: {
  readonly history: History;
  readonly parent: Thread;
  readonly taskId: string;
  readonly target: Extract<ModelPartnerRoleTarget, { readonly kind: "model" }>;
  readonly role: "implementation" | "review";
  readonly limitText: string;
  readonly channel: "turnItem" | "message" | "result";
}) => {
  const nodeId = NodeId.make(input.taskId);
  const childId = ThreadId.make(`thread:child:${input.taskId}`);
  const childThread = {
    id: childId,
    lineage: {
      parentThreadId: input.parent.id,
      relationshipToParent: "subagent" as const,
      rootThreadId: input.parent.id,
    },
  };
  const childRun = makeRun(childThread, RunId.make(`run:${input.taskId}`), {
    ordinal: 1,
    status: "failed",
    completedAt: EPOCH,
  });
  input.history.runs.set(childRun.id, childRun);
  const subagent: OrchestrationV2Subagent = {
    id: nodeId,
    threadId: input.parent.id,
    runId: null,
    parentNodeId: NodeId.make(`node:parent:${input.taskId}`),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: codex,
    providerThreadId: null,
    childThreadId: childId,
    nativeTaskRef: null,
    role: input.role,
    prompt: "Partner task",
    title: null,
    model: input.target.selection.model,
    modelSelection: input.target.selection,
    status: "failed",
    result: input.channel === "result" ? input.limitText : null,
    startedAt: EPOCH,
    completedAt: EPOCH,
    updatedAt: EPOCH,
  };
  input.history.subagents.set(nodeId, subagent);
  if (input.channel === "turnItem") {
    const item = makeProviderFailureTurnItem({
      driver: ProviderDriverKind.make("codex"),
      threadId: childId,
      runId: childRun.id,
      nodeId: childRun.rootNodeId,
      providerThreadId: ProviderThreadId.make(`pt:${input.taskId}`),
      providerTurnId: ProviderTurnId.make(`pturn:${input.taskId}`),
      itemOrdinal: 1,
      failure: makeProviderFailure({
        class: "usage_limit",
        message: input.limitText,
        code: "1308",
        retryable: false,
      }),
      occurredAt: EPOCH,
    });
    input.history.turnItems.set(String(item.id), item);
  }
  if (input.channel === "message") {
    const message = makeMessage(childThread, MessageId.make(`msg:limit:${input.taskId}`), {
      runId: childRun.id,
      role: "assistant",
      text: input.limitText,
    });
    input.history.messages.set(message.id, message);
  }
};

const rateLimitBlocked = (error: ModelPartnerTaskService.ModelPartnerTaskError) => {
  assert.strictEqual(error._tag, "ModelPartnerRateLimitBlocked");
  if (error._tag === "ModelPartnerRateLimitBlocked") return error;
  assert.fail("Expected ModelPartnerRateLimitBlocked");
};

describe("ModelPartnerTaskService rate limit policy", () => {
  it.layer(
    SqlitePersistence.layerMemory.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    ),
  )("reserve rate limit hard gates", (it) => {
    it.effect(
      "pause policy (explicit and default) refuses automatic implementer retries from turn-item error text and leaves budget and entries untouched",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ policy: { unavailablePolicy: "pause" } });
        const limitedText = "已达到 5 小时的使用上限。限额将在 2099-01-01 00:00:00 重置。";
        const call = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "first-impl" });
          assert.isDefined(first);
          assert.strictEqual(first.purpose, "implement");
          yield* first.confirm(NodeId.make("limited-impl"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "limited-impl",
            target: implementer,
            role: "implementation",
            limitText: limitedText,
            channel: "turnItem",
          });
          const before = (yield* stored(thread))[0];
          assert.isDefined(before);
          const refused = rateLimitBlocked(
            yield* call.reserve({ entryKey: "retry-impl" }).pipe(Effect.flip),
          );
          assert.strictEqual(refused.policy, "pause");
          assert.include(refused.message, "policy: pause");
          assert.include(refused.message, "do not retry this model now");
          assert.include(refused.message, "wait for the user's instruction");
          const after = (yield* stored(thread))[0];
          assert.isDefined(after);
          assert.include(after, {
            implementerFixUsed: before.implementerFixUsed,
            reviewUsed: before.reviewUsed,
          });
          assert.deepStrictEqual(Object.keys(after.entries), Object.keys(before.entries));
          assert.isUndefined(after.entries["retry-impl"]);

          // The same rate-limit record on the implementer does not hold back review delegations.
          const reviewReservation = yield* call.review({ entryKey: "review-after-impl-limit" });
          assert.isDefined(reviewReservation);
          assert.strictEqual(reviewReservation.purpose, "review");
          yield* reviewReservation.release();

          // Explicit user-asked delegation (`partnerInitiated: false`) is exempt.
          assert.isUndefined(yield* call.reserve({ partnerInitiated: false }));
          const legacy = caller(thread, history, run, partner());
          const legacyRefused = rateLimitBlocked(yield* legacy.reserve().pipe(Effect.flip));
          assert.strictEqual(legacyRefused.policy, "pause");
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "wait policy refuses before a future reset with its ISO time, allows after it, and degrades to pause without a reset time",
      () => {
        const formatLocal = (ms: number): string => {
          const parts = DateTime.toParts(
            DateTime.makeZonedUnsafe(ms, { timeZone: DateTime.zoneMakeLocal() }),
          );
          const pad = (n: number) => String(n).padStart(2, "0");
          return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
        };
        return Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const futureMs = Math.floor((nowMs + 3_600_000) / 1000) * 1000;
          const futureIso = DateTime.formatIso(DateTime.makeUnsafe(futureMs));
          const cases = [
            {
              id: "future",
              text: `1308 [1308][已达到 5 小时的使用上限。您的限额将在 ${formatLocal(futureMs)} 重置。]`,
              allowed: false,
            },
            {
              id: "past",
              text: `1308 已达到使用上限，限额将在 ${formatLocal(nowMs - 3_600_000)} 重置`,
              allowed: true,
            },
            { id: "none", text: "rate_limit_exceeded: slow down", allowed: false },
          ];
          yield* Effect.forEach(
            cases,
            (row) => {
              const thread = newThread();
              const run = makeRun(thread, RunId.make(`run:${thread.id}`));
              const history = new History([run]);
              const binding = partner({ policy: { unavailablePolicy: "wait" } });
              const call = caller(thread, history, run, binding);
              return Effect.gen(function* () {
                const first = yield* call.reserve({ entryKey: `wait-first-${row.id}` });
                assert.isDefined(first);
                const taskId = `wait-impl-${row.id}`;
                yield* first.confirm(NodeId.make(taskId));
                seedLimitedSubagent({
                  history,
                  parent: thread,
                  taskId,
                  target: implementer,
                  role: "implementation",
                  limitText: row.text,
                  channel: "message",
                });
                const next = yield* Effect.result(
                  call.reserve({ entryKey: `wait-next-${row.id}` }),
                );
                if (Result.isSuccess(next)) {
                  assert.isTrue(row.allowed, `Unexpected refusal for ${row.id}`);
                  assert.strictEqual(next.success?.purpose, "implement");
                } else {
                  assert.isFalse(
                    row.allowed,
                    `Unexpected refusal for ${row.id}: ${next.failure._tag} ${next.failure.message}`,
                  );
                  const blocked = rateLimitBlocked(next.failure);
                  if (row.id === "future") {
                    assert.strictEqual(blocked.policy, "wait");
                    assert.include(blocked.message, futureIso);
                    assert.include(blocked.message, "schedule_task");
                    assert.include(blocked.message, `before its reset time ${futureIso}`);
                  } else {
                    assert.strictEqual(blocked.policy, "pause");
                    assert.include(blocked.message, "no reset time");
                    assert.include(blocked.message, "pause");
                  }
                }
                const state = (yield* stored(thread))[0];
                assert.isDefined(state);
                if (row.allowed) {
                  assert.isDefined(state.entries[`wait-next-${row.id}`]);
                } else {
                  assert.isUndefined(state.entries[`wait-next-${row.id}`]);
                  assert.strictEqual(state.implementerFixUsed, 0);
                }
              }).pipe(Effect.provide(serviceLayer(history)));
            },
            { discard: true },
          );
        });
      },
    );

    it.effect(
      "lead policy refuses the limited implementer and the limited reviewer with explicit Lead-takeover guidance",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ policy: { unavailablePolicy: "lead" } });
        const call = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "lead-impl-1" });
          assert.isDefined(first);
          yield* first.confirm(NodeId.make("lead-impl-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "lead-impl-node",
            target: implementer,
            role: "implementation",
            limitText: "rate_limit_error: quota exhausted, retry after 3600",
            channel: "result",
          });
          const refusedImpl = rateLimitBlocked(yield* call.reserve().pipe(Effect.flip));
          assert.strictEqual(refusedImpl.policy, "lead");
          assert.include(refusedImpl.message, "policy: lead");
          assert.include(refusedImpl.message, "Lead model should implement");

          const rev = yield* call.review({ entryKey: "lead-rev-1" });
          assert.isDefined(rev);
          yield* rev.confirm(NodeId.make("lead-rev-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "lead-rev-node",
            target: reviewer,
            role: "review",
            limitText: "429 rate limit exceeded; reset 2099-01-01T00:00:00Z",
            channel: "turnItem",
          });
          const refusedReview = rateLimitBlocked(yield* call.review().pipe(Effect.flip));
          assert.strictEqual(refusedReview.policy, "lead");
          assert.include(refusedReview.message, "policy: lead");
          assert.include(refusedReview.message, "independent review");
          assert.include(refusedReview.message, "never claim an independent review passed");
          const [task] = yield* stored(thread);
          assert.include(task, { implementerFixUsed: 0, reviewUsed: 1 });
          assert.strictEqual(Object.keys(task?.entries ?? {}).length, 2);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    const fallbackModel: ModelPartnerRoleTarget = {
      kind: "model",
      selection: { instanceId: codex, model: "gpt-5.4-fallback" },
    };

    it.effect(
      "fallback policy refuses the limited implementer with the fallback target JSON, allows the fallback target as implementer_fix, and keeps review caps and review role separate",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({
          maxFixRounds: 2,
          policy: {
            maxReviewRounds: 2,
            unavailablePolicy: "fallback",
            fallbackTarget: fallbackModel,
          },
        });
        const call = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const impl = yield* call.reserve({ entryKey: "fb-impl-1" });
          assert.isDefined(impl);
          yield* impl.confirm(NodeId.make("fb-impl-node"));
          const rev = yield* call.review({ entryKey: "fb-review-1" });
          assert.isDefined(rev);
          yield* rev.confirm(NodeId.make("fb-review-node"));

          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "fb-impl-node",
            target: implementer,
            role: "implementation",
            limitText: "1308 已达到使用上限，限额将在 2099-01-01 00:00:00 重置",
            channel: "turnItem",
          });

          const blockedImpl = rateLimitBlocked(yield* call.reserve().pipe(Effect.flip));
          assert.strictEqual(blockedImpl.policy, "fallback");
          assert.include(blockedImpl.message, '"providerInstanceId":"codex"');
          assert.include(blockedImpl.message, '"model":"gpt-5.4-fallback"');
          assert.include(blockedImpl.message, 'role="implementation"');

          const mid = (yield* stored(thread))[0];
          assert.include(mid, { implementerFixUsed: 0, reviewUsed: 1 });
          assert.lengthOf(Object.keys(mid?.entries ?? {}), 2);

          // Delegating to fallbackTarget itself is partner implementation (not the limited original)
          // and is not held back by the fallback policy's rate-limit block.
          const viaFallback = yield* call.reserve({ target: fallbackModel, entryKey: "fb-via-1" });
          assert.isDefined(viaFallback);
          assert.strictEqual(viaFallback.purpose, "implementer_fix");
          yield* viaFallback.confirm(NodeId.make("fb-via-node"));
          const afterFallback = (yield* stored(thread))[0];
          assert.include(afterFallback, { implementerFixUsed: 1, reviewUsed: 1 });

          // Review caps are unchanged: maxReviewRounds 2 allowed 1 so far, permits one more, then refuses.
          const secondReview = yield* call.review({ entryKey: "fb-review-2" });
          assert.isDefined(secondReview);
          assert.strictEqual(secondReview.purpose, "review");
          yield* secondReview.confirm(NodeId.make("fb-review-node-2"));
          exhausted(
            yield* call.review({ entryKey: "fb-review-3" }).pipe(Effect.flip),
            "review",
            2,
            2,
          );
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "fallback policy pauses review retries because fallback models cannot replace a reviewer",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({
          policy: { unavailablePolicy: "fallback", fallbackTarget: fallbackModel },
        });
        const call = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const rev = yield* call.review({ entryKey: "fb-rev-pause-1" });
          assert.isDefined(rev);
          yield* rev.confirm(NodeId.make("fb-rev-limited"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "fb-rev-limited",
            target: reviewer,
            role: "review",
            limitText: "rate_limit_exceeded on reviewer",
            channel: "message",
          });
          const refused = rateLimitBlocked(yield* call.review().pipe(Effect.flip));
          assert.strictEqual(refused.policy, "pause");
          assert.include(refused.message, "cannot replace an independent reviewer");
          const [task] = yield* stored(thread);
          assert.include(task, { reviewUsed: 1 });
          assert.lengthOf(Object.keys(task?.entries ?? {}), 1);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect("fallback policy without a model fallbackTarget degrades to pause", () =>
      Effect.forEach(
        [
          partner({ policy: { unavailablePolicy: "fallback" } }),
          partner({
            policy: { unavailablePolicy: "fallback", fallbackTarget: { kind: "lead" } },
          }),
        ],
        (binding) => {
          const t = newThread();
          const r = makeRun(t, RunId.make(`run:${t.id}`));
          const history = new History([r]);
          const taskId = `fb-null-${t.id}`;
          const call = caller(t, history, r, binding);
          return Effect.gen(function* () {
            const impl = yield* call.reserve({ entryKey: "impl" });
            assert.isDefined(impl);
            yield* impl.confirm(NodeId.make(taskId));
            seedLimitedSubagent({
              history,
              parent: t,
              taskId,
              target: implementer,
              role: "implementation",
              limitText: "rate_limit_error quota exhausted",
              channel: "message",
            });
            const refused = rateLimitBlocked(
              yield* call.reserve({ entryKey: "retry" }).pipe(Effect.flip),
            );
            assert.strictEqual(refused.policy, "pause");
            assert.include(refused.message, "No valid fallback model");
            const [task] = yield* stored(t);
            assert.include(task, { implementerFixUsed: 0 });
            assert.lengthOf(Object.keys(task?.entries ?? {}), 1);
          }).pipe(Effect.provide(serviceLayer(history)));
        },
        { discard: true },
      ),
    );

    it.effect(
      "a recovered subagent that later completed is not held back by its earlier rate-limit error items or result text",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner({ policy: { unavailablePolicy: "pause" } });
        const call = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "recovered-impl-1" });
          assert.isDefined(first);
          const node = NodeId.make("recovered-impl-node");
          yield* first.confirm(node);
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "recovered-impl-node",
            target: implementer,
            role: "implementation",
            limitText: "1308 已达到 5 小时的使用上限。限额将在 2099-01-01 00:00:00 重置。",
            channel: "turnItem",
          });
          const failedRun = [...history.runs.values()].find((r) => r.threadId !== thread.id);
          assert.isDefined(failedRun);
          // The failed run stays failed; a newer retry run completed and recovered the subagent.
          const retryRun = makeRun(
            { id: failedRun.threadId },
            RunId.make(`run:retry:${failedRun.id}`),
            { ordinal: 2, status: "completed", completedAt: EPOCH },
          );
          history.runs.set(retryRun.id, retryRun);
          const sub = history.subagents.get(node);
          assert.isDefined(sub);
          history.subagents.set(node, {
            ...sub,
            status: "completed",
            result: "Recovered after rate_limit_exceeded by retrying later; all checks pass.",
          });

          const next = yield* call.reserve({ entryKey: "after-recovery-impl" });
          assert.isDefined(next);
          assert.strictEqual(next.purpose, "implement");
          yield* next.release();
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "wait policy computes retry-after from the failure event time so an old retry-after already expired allows delegation",
      () => {
        return Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          for (const row of [
            { id: "expired", ageMs: 120_000, allowed: true },
            { id: "recent", ageMs: 5_000, allowed: false },
          ]) {
            const thread = newThread();
            const run = makeRun(thread, RunId.make(`run:${thread.id}`));
            const history = new History([run]);
            const call = caller(
              thread,
              history,
              run,
              partner({ policy: { unavailablePolicy: "wait" } }),
            );
            yield* Effect.gen(function* () {
              const first = yield* call.reserve({ entryKey: "rl-first" });
              assert.isDefined(first);
              const taskId = `rl-task-${row.id}`;
              yield* first.confirm(NodeId.make(taskId));
              seedLimitedSubagent({
                history,
                parent: thread,
                taskId,
                target: implementer,
                role: "implementation",
                limitText: "rate_limit_error: retry-after 30",
                channel: "message",
              });
              const msg = [...history.messages.values()].find((m) =>
                m.text.includes("retry-after 30"),
              );
              assert.isDefined(msg);
              history.messages.set(msg.id, {
                ...msg,
                createdAt: DateTime.makeUnsafe(nowMs - row.ageMs),
              });
              const next = yield* Effect.result(call.reserve({ entryKey: "rl-next" }));
              if (row.allowed) {
                assert.isTrue(
                  Result.isSuccess(next),
                  `Expected retry-after to have expired for ${row.id}`,
                );
              } else {
                assert.isTrue(
                  Result.isFailure(next),
                  `Expected retry-after still pending for ${row.id}`,
                );
                if (Result.isFailure(next)) {
                  const blocked = rateLimitBlocked(next.failure);
                  assert.strictEqual(blocked.policy, "wait");
                }
              }
            }).pipe(Effect.provide(serviceLayer(history)));
          }
        });
      },
    );

    it.effect(
      "an older subagent result limit record is ignored when the child thread has a newer completed run even if subagent status is stale failed",
      () => {
        const { thread, run, history } = singleRun();
        const call = caller(
          thread,
          history,
          run,
          partner({ policy: { unavailablePolicy: "pause" } }),
        );
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "stale-result-1" });
          assert.isDefined(first);
          const node = NodeId.make("stale-result-node");
          yield* first.confirm(node);
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "stale-result-node",
            target: implementer,
            role: "implementation",
            limitText: "1308 已达到使用上限，限额将在 2099-01-01 00:00:00 重置",
            channel: "result",
          });
          // task.status stays "failed" with a rate-limit result, but a newer run already completed.
          const childRun = [...history.runs.values()].find((r) => r.threadId !== thread.id);
          assert.isDefined(childRun);
          const newerRun = makeRun(
            { id: childRun.threadId },
            RunId.make(`run:newer:${childRun.id}`),
            { ordinal: 2, status: "completed", completedAt: EPOCH },
          );
          history.runs.set(newerRun.id, newerRun);

          const next = yield* call.reserve({ entryKey: "after-newer-completed" });
          assert.isDefined(next);
          yield* next.release();
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "a user task description mentioning rate_limit_exceeded on a failed run does not trigger the limit block",
      () => {
        const { thread, run, history } = singleRun();
        const call = caller(
          thread,
          history,
          run,
          partner({ policy: { unavailablePolicy: "pause" } }),
        );
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "user-prompt-1" });
          assert.isDefined(first);
          yield* first.confirm(NodeId.make("user-prompt-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "user-prompt-node",
            target: implementer,
            role: "implementation",
            limitText: "user prompt placeholder",
            channel: "message",
          });
          for (const key of history.messages.keys()) history.messages.delete(key);
          const childRun = [...history.runs.values()].find((r) => r.threadId !== thread.id);
          assert.isDefined(childRun);
          const userMsg = makeMessage(
            { id: childRun.threadId },
            MessageId.make("msg:user-limit-prompt"),
            {
              runId: childRun.id,
              role: "user",
              text: "Implement rate_limit_exceeded handling for HTTP 429 Too Many Requests.",
            },
          );
          history.messages.set(userMsg.id, userMsg);

          const next = yield* call.reserve({ entryKey: "after-user-prompt" });
          assert.isDefined(next);
          yield* next.release();
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "a rate limit recorded by a fallback model task does not block the healthy primary implementer",
      () => {
        const { thread, run, history } = singleRun();
        const fbModel: ModelPartnerRoleTarget = {
          kind: "model",
          selection: { instanceId: codex, model: "gpt-5.4-fallback" },
        };
        const binding = partner({
          policy: { unavailablePolicy: "fallback", fallbackTarget: fbModel },
        });
        const call = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const main = yield* call.reserve({ entryKey: "primary-1" });
          assert.isDefined(main);
          yield* main.confirm(NodeId.make("primary-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "primary-node",
            target: implementer,
            role: "implementation",
            limitText: "ok",
            channel: "result",
          });
          const mainSub = history.subagents.get(NodeId.make("primary-node"));
          assert.isDefined(mainSub);
          history.subagents.set(NodeId.make("primary-node"), {
            ...mainSub,
            status: "completed",
            result: null,
          });

          const fb = yield* call.reserve({ target: fbModel, entryKey: "fallback-1" });
          assert.isDefined(fb);
          yield* fb.confirm(NodeId.make("fallback-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "fallback-node",
            target: fbModel,
            role: "implementation",
            limitText: "rate_limit_error quota exhausted",
            channel: "result",
          });

          const next = yield* call.reserve({ entryKey: "primary-after-fallback-limit" });
          assert.isDefined(next);
          yield* next.release();
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "prefers structured error resetAt over result text without reset time so wait policy keeps its reset time",
      () => {
        const { thread, run, history } = singleRun();
        const call = caller(
          thread,
          history,
          run,
          partner({ policy: { unavailablePolicy: "wait" } }),
        );
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "struct-first" });
          assert.isDefined(first);
          yield* first.confirm(NodeId.make("struct-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "struct-node",
            target: implementer,
            role: "implementation",
            limitText: "rate_limit_error: quota hit (see structured error)",
            channel: "turnItem",
          });
          const node = NodeId.make("struct-node");
          const sub = history.subagents.get(node);
          assert.isDefined(sub);
          history.subagents.set(node, {
            ...sub,
            result: "rate_limit_error without reset details",
          });
          for (const key of history.turnItems.keys()) {
            const item = history.turnItems.get(key);
            assert.isDefined(item);
            if (item.type === "error") {
              history.turnItems.set(key, {
                ...item,
                failure: {
                  ...item.failure,
                  message: "1308 已达到使用上限，您的限额将在 2099-01-01 00:00:00 重置",
                  resetAt: "2098-12-31T16:00:00.000Z",
                },
              });
            }
          }

          const blocked = rateLimitBlocked(
            yield* call.reserve({ entryKey: "struct-next" }).pipe(Effect.flip),
          );
          assert.strictEqual(blocked.policy, "wait");
          assert.include(blocked.message, "2098-12-31T16:00:00.000Z");
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "a limit on an earlier failed run does not block again after a later run completed and then failed for an ordinary error",
      () => {
        const { thread, run, history } = singleRun();
        const call = caller(
          thread,
          history,
          run,
          partner({ policy: { unavailablePolicy: "pause" } }),
        );
        return Effect.gen(function* () {
          const first = yield* call.reserve({ entryKey: "seq-first" });
          assert.isDefined(first);
          yield* first.confirm(NodeId.make("seq-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "seq-node",
            target: implementer,
            role: "implementation",
            limitText: "rate_limit_error: slow down",
            channel: "turnItem",
          });
          const oldChildRun = [...history.runs.values()].find((r) => r.threadId !== thread.id);
          assert.isDefined(oldChildRun);
          const threadIdChild = oldChildRun.threadId;
          // Sequence: limit failure (ord 1) -> success (ord 2 completed) -> ordinary failure (ord 3 failed).
          const completedRun = makeRun({ id: threadIdChild }, RunId.make("run:seq-2-completed"), {
            ordinal: 2,
            status: "completed",
            completedAt: EPOCH,
          });
          const ordinaryFailedRun = makeRun({ id: threadIdChild }, RunId.make("run:seq-3-failed"), {
            ordinal: 3,
            status: "failed",
            completedAt: EPOCH,
          });
          history.runs.set(completedRun.id, completedRun);
          history.runs.set(ordinaryFailedRun.id, ordinaryFailedRun);
          const ordinaryItem = makeProviderFailureTurnItem({
            driver: ProviderDriverKind.make("codex"),
            threadId: threadIdChild,
            runId: ordinaryFailedRun.id,
            nodeId: NodeId.make("node:err-ord3"),
            providerThreadId: ProviderThreadId.make("pt:err-ord3"),
            providerTurnId: ProviderTurnId.make("ptu:err-ord3"),
            itemOrdinal: 2,
            failure: makeProviderFailure({
              class: "provider_error",
              message: "SyntaxError: unexpected token",
              code: "SYNTAX_ERROR",
              retryable: true,
            }),
            occurredAt: EPOCH,
          });
          // Keep the earlier rate-limit error item in history alongside the new ordinary error item.
          history.turnItems.set(String(ordinaryItem.id), ordinaryItem);

          const next = yield* call.reserve({ entryKey: "after-ordinary-failure" });
          assert.isDefined(next);
          yield* next.release();
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "compares remote task environmentId so a remote limit hits the same remote role but never a local role on the same model",
      () => {
        const remoteEnv = EnvironmentId.make("env:remote-box");
        const remoteImplementer: ModelPartnerRoleTarget = {
          kind: "model",
          selection: { instanceId: codex, model: "gpt-5.4-coder" },
          environmentId: remoteEnv,
        };
        const mkRemoteSubagent = (
          history: History,
          thread: Thread,
          taskId: string,
          envId: ReturnType<typeof EnvironmentId.make>,
        ) => {
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId,
            target: implementer,
            role: "implementation",
            limitText: "rate_limit_error quota exhausted",
            channel: "result",
          });
          const node = NodeId.make(taskId);
          const sub = history.subagents.get(node);
          assert.isDefined(sub);
          history.subagents.set(node, {
            ...sub,
            modelSelection:
              implementer.kind === "model" ? implementer.selection : sub.modelSelection,
            remoteChild: {
              environmentId: envId,
              threadId: ThreadId.make(`thread:remote:${taskId}`),
              label: "remote box",
            },
          });
        };
        return Effect.gen(function* () {
          // Case 1: role target is on the remote environment; remote task limit blocks it.
          {
            const thread = newThread();
            const run = makeRun(thread, RunId.make(`run:${thread.id}`));
            const history = new History([run]);
            const call = caller(
              thread,
              history,
              run,
              partner({ implementer: remoteImplementer, policy: { unavailablePolicy: "pause" } }),
            );
            yield* Effect.gen(function* () {
              const first = yield* call.reserve({ target: remoteImplementer, entryKey: "rem-1" });
              assert.isDefined(first);
              yield* first.confirm(NodeId.make("rem-task"));
              mkRemoteSubagent(history, thread, "rem-task", remoteEnv);
              const refused = yield* call
                .reserve({ target: remoteImplementer, entryKey: "rem-2" })
                .pipe(Effect.result);
              assert.isTrue(
                Result.isFailure(refused),
                "Expected remote limit to block same remote role target",
              );
            }).pipe(Effect.provide(serviceLayer(history)));
          }
          // Case 2: role target is local (no environmentId); remote task on same model slug must NOT block it.
          {
            const thread = newThread();
            const run = makeRun(thread, RunId.make(`run:${thread.id}`));
            const history = new History([run]);
            const call = caller(
              thread,
              history,
              run,
              partner({ policy: { unavailablePolicy: "pause" } }),
            );
            yield* Effect.gen(function* () {
              const first = yield* call.reserve({ entryKey: "loc-1" });
              assert.isDefined(first);
              yield* first.confirm(NodeId.make("loc-task"));
              mkRemoteSubagent(history, thread, "loc-task", remoteEnv);
              const next = yield* call.reserve({ entryKey: "loc-2" });
              assert.isDefined(next);
              yield* next.release();
            }).pipe(Effect.provide(serviceLayer(history)));
          }
        });
      },
    );

    it.effect(
      "a new root run (new anchor) is not blocked by the previous task's rate limit records",
      () => {
        const { thread, run, history } = singleRun();
        const binding = partner(); // default policy is pause
        const firstCall = caller(thread, history, run, binding);
        return Effect.gen(function* () {
          const impl = yield* firstCall.reserve({ entryKey: "old-root-impl" });
          assert.isDefined(impl);
          yield* impl.confirm(NodeId.make("old-root-node"));
          seedLimitedSubagent({
            history,
            parent: thread,
            taskId: "old-root-node",
            target: implementer,
            role: "implementation",
            limitText: "1308 已达到 5 小时的使用上限。您的限额将在 2099-01-01 00:00:00 重置",
            channel: "message",
          });
          rateLimitBlocked(
            yield* firstCall.reserve({ entryKey: "old-root-retry" }).pipe(Effect.flip),
          );

          const freshRun = makeRun(thread, RunId.make("run:fresh-root"), {
            ordinal: 2,
            status: "running",
            requestedAt: EPOCH,
          });
          history.runs.set(freshRun.id, freshRun);
          const freshCall = caller(thread, history, freshRun, binding);
          const fresh = yield* freshCall.reserve();
          assert.isDefined(fresh);
          assert.strictEqual(fresh?.purpose, "implement");
          yield* fresh?.release();

          const rows = yield* stored(thread);
          assert.lengthOf(rows, 2);
          const freshRow = rows.find((row) => row.anchorRunId === freshRun.id);
          assert.isDefined(freshRow);
          assert.deepStrictEqual(Object.keys(freshRow?.entries ?? {}), []);
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    const insertAcceptanceReviewTask = (
      threadId: ThreadId,
      anchorRunId: RunId,
      reviewTaskId: NodeId | undefined,
      reviewVerdict: "pass" | "changes_needed" | "unavailable" = "changes_needed",
    ) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshot = {
          items: [],
          findings: [],
          independentReviewPassed: false,
          reviewVerdict,
          ...(reviewTaskId === undefined ? {} : { reviewTaskId }),
          updatedAt: "2026-12-29T00:00:00.000Z",
        };
        yield* sql`
          INSERT INTO model_partner_acceptance (
            acceptance_id, thread_id, anchor_run_id, partner_task_id, review_subagent_id,
            snapshot_json, created_at, updated_at
          )
          VALUES (
            ${`${threadId}:${anchorRunId}`}, ${threadId}, ${anchorRunId},
            ${`pt:${threadId}:${anchorRunId}`}, ${reviewTaskId ?? null},
            ${JSON.stringify(snapshot)},
            '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
          )
          ON CONFLICT (thread_id, anchor_run_id) DO UPDATE SET
            review_subagent_id = excluded.review_subagent_id,
            snapshot_json = excluded.snapshot_json,
            updated_at = excluded.updated_at
        `.pipe(Effect.orDie);
      });

    const seedReviewSubagent = (
      history: History,
      thread: Thread,
      taskId: NodeId,
      status: OrchestrationV2Subagent["status"],
      startedAtIso: string,
    ) => {
      const startedAt = DateTime.makeUnsafe(startedAtIso);
      history.subagents.set(taskId, {
        id: taskId,
        threadId: thread.id,
        runId: RunId.make("run:root"),
        parentNodeId: NodeId.make("node:parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codex,
        providerThreadId: null,
        childThreadId: ThreadId.make(`thread:child:${taskId}`),
        nativeTaskRef: null,
        role: "review",
        partnerPurpose: "review",
        prompt: "Review",
        title: null,
        model: "gpt-5.4-reviewer",
        modelSelection: reviewer.kind === "model" ? reviewer.selection : undefined,
        status,
        result: status === "completed" || status === "failed" ? "done" : null,
        startedAt,
        completedAt: status === "completed" || status === "failed" ? startedAt : null,
        updatedAt: startedAt,
      });
    };

    it.effect(
      "bills a wave once for up to 3 parallel owners and 6 total dispatches, rejecting the 4th owner and 7th dispatch",
      () => {
        const { thread, run, history } = singleRun();
        const r0Id = NodeId.make("node:r0");
        const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 1 }));
        return Effect.gen(function* () {
          yield* review({ entryKey: "r0" }).pipe(Effect.flatMap(confirmed(r0Id)));
          yield* insertAcceptanceReviewTask(thread.id, run.id, r0Id);

          const [a, b, c] = yield* Effect.all(
            [
              reserve({ entryKey: "owner-a" }),
              reserve({ entryKey: "owner-b" }),
              reserve({ entryKey: "owner-c" }),
            ],
            { concurrency: 3 },
          );
          assert.strictEqual(a?.purpose, "implementer_fix");
          assert.strictEqual(b?.purpose, "implementer_fix");
          assert.strictEqual(c?.purpose, "implementer_fix");
          assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 1);

          const fourth = yield* reserve({ entryKey: "owner-d" }).pipe(Effect.flip);
          assert.strictEqual(fourth._tag, "ModelPartnerWaveLimitExceeded");
          if (fourth._tag === "ModelPartnerWaveLimitExceeded") {
            assert.include(fourth, { reason: "owners", sourceReviewKey: r0Id, used: 3, limit: 3 });
          }

          yield* confirmed("node:fix-a")(a);
          yield* confirmed("node:fix-b")(b);
          yield* confirmed("node:fix-c")(c);
          assert.strictEqual(
            (yield* stored(thread))[0]?.entries["owner-a"]?.ownerKey,
            "task:node:fix-a",
          );
          assert.strictEqual((yield* stored(thread))[0]?.entries["owner-a"]?.sourceReviewKey, r0Id);

          // Follow-ups to existing owners reuse owner slots until the 6-dispatch wave cap hits.
          const fu1 = yield* reserve({
            entryKey: "fu-a-1",
            followupOwnerKey: "task:node:fix-a",
          });
          const fu2 = yield* reserve({
            entryKey: "fu-a-2",
            followupOwnerKey: "task:node:fix-a",
          });
          const fu3 = yield* reserve({
            entryKey: "fu-b-1",
            followupOwnerKey: "task:node:fix-b",
          });
          yield* confirmed("node:fu-a-1")(fu1);
          yield* confirmed("node:fu-a-2")(fu2);
          yield* confirmed("node:fu-b-1")(fu3);
          assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 1);
          assert.strictEqual(
            (yield* stored(thread))[0]?.entries["fu-a-1"]?.ownerKey,
            "task:node:fix-a",
          );

          const seventh = yield* reserve({
            entryKey: "fu-a-3",
            followupOwnerKey: "task:node:fix-a",
          }).pipe(Effect.flip);
          assert.strictEqual(seventh._tag, "ModelPartnerWaveLimitExceeded");
          if (seventh._tag === "ModelPartnerWaveLimitExceeded") {
            assert.include(seventh, {
              reason: "dispatches",
              sourceReviewKey: r0Id,
              used: 6,
              limit: 6,
            });
          }
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "keeps wave budget charged when the first owner releases after a second confirms, and refunds only when all leave",
      () => {
        const r0Id = NodeId.make("node:r0");
        return Effect.gen(function* () {
          // Race: A reserves (used=1) -> B reserves (used=1) -> B confirms -> A releases => used stays 1.
          const race = singleRun();
          yield* Effect.gen(function* () {
            const { reserve, review } = caller(
              race.thread,
              race.history,
              race.run,
              partner({ maxFixRounds: 1 }),
            );
            yield* review({ entryKey: "r0" }).pipe(Effect.flatMap(confirmed(r0Id)));
            yield* insertAcceptanceReviewTask(race.thread.id, race.run.id, r0Id);

            const a = yield* reserve({ entryKey: "a" });
            assert.strictEqual((yield* stored(race.thread))[0]?.implementerFixUsed, 1);
            const b = yield* reserve({ entryKey: "b" });
            assert.strictEqual((yield* stored(race.thread))[0]?.implementerFixUsed, 1);
            yield* confirmed("node:b")(b);
            yield* released(a);

            const [after] = yield* stored(race.thread);
            assert.strictEqual(after?.implementerFixUsed, 1);
            assert.isUndefined(after?.entries["a"]);
            assert.include(after?.entries["b"], {
              state: "accepted",
              taskId: "node:b",
              sourceReviewKey: r0Id,
            });
          }).pipe(Effect.provide(serviceLayer(race.history)));

          // Full refund: releasing both A and B returns used to 0.
          const full = singleRun();
          yield* Effect.gen(function* () {
            const { reserve, review } = caller(
              full.thread,
              full.history,
              full.run,
              partner({ maxFixRounds: 1 }),
            );
            yield* review({ entryKey: "r0" }).pipe(Effect.flatMap(confirmed(r0Id)));
            yield* insertAcceptanceReviewTask(full.thread.id, full.run.id, r0Id);

            const a = yield* reserve({ entryKey: "a" });
            const b = yield* reserve({ entryKey: "b" });
            yield* released(a);
            assert.strictEqual((yield* stored(full.thread))[0]?.implementerFixUsed, 1);
            yield* released(b);
            const [after] = yield* stored(full.thread);
            assert.strictEqual(after?.implementerFixUsed, 0);
            assert.deepStrictEqual(Object.keys(after?.entries ?? {}), ["r0"]);
          }).pipe(Effect.provide(serviceLayer(full.history)));
        });
      },
    );

    it.effect(
      "blocks fixes during an in-flight review, refuses failed/unavailable reviews from opening W2, and opens W2 only on a new effective review",
      () => {
        const { thread, run, history } = singleRun();
        const r0 = NodeId.make("node:r0");
        const rFail = NodeId.make("node:r-fail");
        const r1 = NodeId.make("node:r1");
        const r2 = NodeId.make("node:r2");
        const { reserve, review } = caller(thread, history, run, partner({ maxFixRounds: 2 }));
        return Effect.gen(function* () {
          yield* review({ entryKey: "r0" }).pipe(Effect.flatMap(confirmed(r0)));
          seedReviewSubagent(history, thread, r0, "completed", "2026-12-29T00:01:00.000Z");
          yield* insertAcceptanceReviewTask(thread.id, run.id, r0);

          yield* reserve({ entryKey: "w1-a" }).pipe(Effect.flatMap(confirmed("node:w1-a")));
          assert.strictEqual((yield* stored(thread))[0]?.implementerFixUsed, 1);

          // A reserved review or active newer review blocks interleaving fixes.
          const pendingReview = yield* review({ entryKey: "r-fail" });
          const blockedReserved = yield* reserve({ entryKey: "blocked-1" }).pipe(Effect.flip);
          assert.strictEqual(blockedReserved._tag, "ModelPartnerReviewInFlight");

          yield* confirmed(rFail)(pendingReview);
          seedReviewSubagent(history, thread, rFail, "running", "2026-12-29T00:02:00.000Z");
          const blockedActive = yield* reserve({ entryKey: "blocked-2" }).pipe(Effect.flip);
          assert.strictEqual(blockedActive._tag, "ModelPartnerReviewInFlight");

          // Failed / unavailable review keeps reviewTaskId=r0 and does NOT open W2.
          seedReviewSubagent(history, thread, rFail, "failed", "2026-12-29T00:02:00.000Z");
          yield* insertAcceptanceReviewTask(thread.id, run.id, r0, "unavailable");
          const stillW1 = yield* reserve({ entryKey: "w1-b" });
          yield* confirmed("node:w1-b")(stillW1);
          const [afterW1B] = yield* stored(thread);
          assert.strictEqual(afterW1B?.implementerFixUsed, 1);
          assert.strictEqual(afterW1B?.entries["w1-b"]?.sourceReviewKey, r0);

          // A fresh effective review r1 opens W2 (used becomes 2).
          yield* review({ entryKey: "r1" }).pipe(Effect.flatMap(confirmed(r1)));
          seedReviewSubagent(history, thread, r1, "completed", "2026-12-29T00:03:00.000Z");
          yield* insertAcceptanceReviewTask(thread.id, run.id, r1);
          const w2 = yield* reserve({ entryKey: "w2-a" });
          yield* confirmed("node:w2-a")(w2);
          const [afterW2] = yield* stored(thread);
          assert.strictEqual(afterW2?.implementerFixUsed, 2);
          assert.strictEqual(afterW2?.entries["w2-a"]?.sourceReviewKey, r1);

          // A fresh effective review r2 hits the 2-wave budget cap with wave-specific wording.
          yield* review({ entryKey: "r2" }).pipe(Effect.flatMap(confirmed(r2)));
          seedReviewSubagent(history, thread, r2, "completed", "2026-12-29T00:04:00.000Z");
          yield* insertAcceptanceReviewTask(thread.id, run.id, r2);
          const out = yield* reserve({ entryKey: "w3-a" }).pipe(Effect.flip);
          exhausted(out, "implementer_fix", 2, 2);
          if (out._tag === "ModelPartnerBudgetExhausted") {
            assert.strictEqual(out.sourceReviewKey, r2);
            assert.include(out.message, "fix wave budget exhausted");
          }
        }).pipe(Effect.provide(serviceLayer(history)));
      },
    );

    it.effect(
      "preserves legacy counts, keeps sourceReviewKey/ownerKey/null taskId across reconcile, and fails closed on receipt read errors",
      () => {
        const thread = newThread();
        const run = makeRun(thread, RunId.make("run:reconcile-wave"));
        const history = new History([run]);
        const r0 = NodeId.make("node:r0-reconcile");
        const acceptedSend = CommandId.make("command:wave-send-accepted");
        const orphanSend = CommandId.make("command:wave-send-orphan");
        return Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertAcceptanceReviewTask(thread.id, run.id, r0);
          yield* sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${"pt-wave-reconcile"}, ${thread.id}, ${run.id},
              ${JSON.stringify({
                partnerTaskId: "pt-wave-reconcile",
                threadId: thread.id,
                anchorRunId: run.id,
                implementerFixUsed: 2,
                reviewUsed: 1,
                entries: {
                  r0: { purpose: "review", state: "accepted", taskId: r0, commandId: null },
                  legacy: {
                    purpose: "implementer_fix",
                    state: "accepted",
                    taskId: "node:legacy",
                    commandId: null,
                  },
                  "send-ok": {
                    purpose: "implementer_fix",
                    state: "reserved",
                    taskId: null,
                    commandId: acceptedSend,
                    sourceReviewKey: r0,
                    ownerKey: "task:node:impl",
                  },
                  "send-orphan": {
                    purpose: "implementer_fix",
                    state: "reserved",
                    taskId: null,
                    commandId: orphanSend,
                    sourceReviewKey: r0,
                    ownerKey: "entry:orphan",
                  },
                },
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
          `.pipe(Effect.orDie);
          yield* insertAcceptedReceipt(acceptedSend);

          yield* Effect.gen(function* () {
            const { reserve } = caller(thread, history, run, partner({ maxFixRounds: 2 }));
            // Reconcile keeps send-ok (preserving sourceReviewKey/ownerKey/taskId:null), drops
            // send-orphan without refunding W1, and keeps historical legacy count (2 total).
            const next = yield* reserve({
              entryKey: "send-2",
              followupOwnerKey: "task:node:impl",
            });
            assert.strictEqual(next?.purpose, "implementer_fix");
            const [state] = yield* stored(thread);
            assert.strictEqual(state?.implementerFixUsed, 2);
            assert.include(state?.entries["send-ok"], {
              state: "accepted",
              taskId: null,
              sourceReviewKey: r0,
              ownerKey: "task:node:impl",
            });
            assert.isUndefined(state?.entries["send-orphan"]);
            assert.strictEqual(state?.entries["legacy"]?.sourceReviewKey, undefined);
          }).pipe(Effect.provide(serviceLayer(history)));

          // Receipt lookup failure fails closed without refunding the reserved wave entry.
          const failThread = newThread();
          const failRun = makeRun(failThread, RunId.make("run:receipt-fail"));
          const failHistory = new History([failRun]);
          yield* sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${"pt-receipt-fail"}, ${failThread.id}, ${failRun.id},
              ${JSON.stringify({
                partnerTaskId: "pt-receipt-fail",
                threadId: failThread.id,
                anchorRunId: failRun.id,
                implementerFixUsed: 1,
                reviewUsed: 1,
                entries: {
                  held: {
                    purpose: "implementer_fix",
                    state: "reserved",
                    taskId: null,
                    commandId: "command:unreadable",
                    sourceReviewKey: r0,
                    ownerKey: "entry:held",
                  },
                },
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
          `.pipe(Effect.orDie);
          yield* sql`DROP TABLE orchestration_command_receipts`.pipe(Effect.orDie);
          yield* Effect.gen(function* () {
            const { reserve } = caller(
              failThread,
              failHistory,
              failRun,
              partner({ maxFixRounds: 1 }),
            );
            const err = yield* reserve({ entryKey: "after-drop" }).pipe(Effect.flip);
            assert.strictEqual(err._tag, "ModelPartnerTaskStoreError");
            const [unchanged] = yield* stored(failThread);
            assert.strictEqual(unchanged?.implementerFixUsed, 1);
            assert.strictEqual(unchanged?.entries["held"]?.state, "reserved");
          }).pipe(Effect.provide(serviceLayer(failHistory)));
        });
      },
    );

    it.effect(
      "fails closed on restart for reserved entries with null commandId instead of refunding remote follow-ups",
      () => {
        const r0 = NodeId.make("node:r0-remote");
        return Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // 1. Wave entries with commandId: null (both `remote:` and production `task:` ownerKey shapes).
          const waveThread = newThread();
          const waveRun = makeRun(waveThread, RunId.make("run:remote-reconcile"));
          const waveHistory = new History([waveRun]);
          yield* insertAcceptanceReviewTask(waveThread.id, waveRun.id, r0);
          yield* sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${"pt-remote-reconcile"}, ${waveThread.id}, ${waveRun.id},
              ${JSON.stringify({
                partnerTaskId: "pt-remote-reconcile",
                threadId: waveThread.id,
                anchorRunId: waveRun.id,
                implementerFixUsed: 1,
                reviewUsed: 1,
                entries: {
                  r0: { purpose: "review", state: "accepted", taskId: r0, commandId: null },
                  "remote-prefix": {
                    purpose: "implementer_fix",
                    state: "reserved",
                    taskId: null,
                    commandId: null,
                    sourceReviewKey: r0,
                    ownerKey: "remote:env-a:thread-a",
                  },
                  "remote-task-owner": {
                    purpose: "implementer_fix",
                    state: "reserved",
                    taskId: null,
                    commandId: null,
                    sourceReviewKey: r0,
                    ownerKey: "task:node:remote-impl",
                  },
                },
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
          `.pipe(Effect.orDie);

          yield* Effect.gen(function* () {
            const { reserve } = caller(
              waveThread,
              waveHistory,
              waveRun,
              partner({ maxFixRounds: 1 }),
            );
            const next = yield* reserve({
              entryKey: "same-wave-followup",
              followupOwnerKey: "task:node:remote-impl",
            });
            assert.strictEqual(next?.purpose, "implementer_fix");
            const [state] = yield* stored(waveThread);
            assert.strictEqual(state?.implementerFixUsed, 1);
            assert.include(state?.entries["remote-prefix"], {
              state: "accepted",
              taskId: null,
              commandId: null,
              sourceReviewKey: r0,
              ownerKey: "remote:env-a:thread-a",
            });
            assert.include(state?.entries["remote-task-owner"], {
              state: "accepted",
              taskId: null,
              commandId: null,
              sourceReviewKey: r0,
              ownerKey: "task:node:remote-impl",
            });
          }).pipe(Effect.provide(serviceLayer(waveHistory)));

          // 2. Unscoped null-commandId reservation keeps the single fix budget spent across restart.
          const capThread = newThread();
          const capRun = makeRun(capThread, RunId.make("run:remote-cap"));
          const capHistory = new History([capRun]);
          yield* sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${"pt-remote-cap"}, ${capThread.id}, ${capRun.id},
              ${JSON.stringify({
                partnerTaskId: "pt-remote-cap",
                threadId: capThread.id,
                anchorRunId: capRun.id,
                implementerFixUsed: 1,
                reviewUsed: 1,
                entries: {
                  r0: { purpose: "review", state: "accepted", taskId: r0, commandId: null },
                  "remote-held": {
                    purpose: "implementer_fix",
                    state: "reserved",
                    taskId: null,
                    commandId: null,
                    ownerKey: "remote:env-b:thread-b",
                  },
                },
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
          `.pipe(Effect.orDie);

          yield* Effect.gen(function* () {
            const { reserve } = caller(capThread, capHistory, capRun, partner({ maxFixRounds: 1 }));
            exhausted(
              yield* reserve({ entryKey: "after-restart-remote" }).pipe(Effect.flip),
              "implementer_fix",
              1,
              1,
            );
            const [state] = yield* stored(capThread);
            assert.strictEqual(state?.implementerFixUsed, 1);
            assert.include(state?.entries["remote-held"], {
              state: "accepted",
              taskId: null,
              commandId: null,
              ownerKey: "remote:env-b:thread-b",
            });
          }).pipe(Effect.provide(serviceLayer(capHistory)));
        });
      },
    );
  });
});
