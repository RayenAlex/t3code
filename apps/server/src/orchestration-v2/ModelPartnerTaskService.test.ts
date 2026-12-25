import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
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
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
  thread: Thread,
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
  thread: Thread,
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
    getThreadRecords: (threadId) =>
      Effect.sync(() => ({
        thread: history.threads.get(threadId),
        runs: [...history.runs.values()].filter((run) => run.threadId === threadId),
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
