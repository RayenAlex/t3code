import { CommandId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerControlError,
  ModelPartnerControlState,
  ModelPartnerDelegationPurpose,
  type ModelPartnerInterventionAction,
  emptyModelPartnerControlState,
  isModelPartnerEligibleThread,
  resolveModelPartnerPlanner,
  resolveModelPartnerPolicy,
  type ModelPartnerRoleTarget,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  DelegatedTaskRole,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { isSameModelPartnerTarget } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isActiveRun } from "./ThreadManagementService.ts";

export class ModelPartnerBudgetExhausted extends Schema.TaggedError<ModelPartnerBudgetExhausted>()(
  "ModelPartnerBudgetExhausted",
  {
    purpose: Schema.Literals(["implementer_fix", "review"]),
    used: Schema.Number,
    limit: Schema.Number,
  },
) {
  override get message(): string {
    return this.purpose === "implementer_fix"
      ? `Implementer fix budget exhausted (${this.used}/${this.limit}). Do not delegate another implementer fix; Lead should fix remaining targeted blockers directly or report them honestly to the user.`
      : `Independent review budget exhausted (${this.used}/${this.limit}). Do not delegate another review; Lead should verify the remaining findings itself and must not claim an independent review passed.`;
  }
}

export class ModelPartnerTaskStoreError extends Schema.TaggedError<ModelPartnerTaskStoreError>()(
  "ModelPartnerTaskStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read or save the model partner budget.";
  }
}

/** The same request is still being dispatched by this process, so sending it again would run it twice. */
export class ModelPartnerDelegationInFlight extends Schema.TaggedError<ModelPartnerDelegationInFlight>()(
  "ModelPartnerDelegationInFlight",
  {},
) {
  override get message(): string {
    return "An identical delegation request is still being processed. Wait for its result instead of sending it again.";
  }
}

/** A user intervention on the thread holds back automatic partner delegations. */
export class ModelPartnerInterventionBlocked extends Schema.TaggedError<ModelPartnerInterventionBlocked>()(
  "ModelPartnerInterventionBlocked",
  { reason: Schema.Literals(["paused", "stopped", "review_skipped"]) },
) {
  override get message(): string {
    switch (this.reason) {
      case "paused":
        return "Model partner is paused by the user. Do not delegate subagents; continue the work yourself or wait for the user to resume.";
      case "stopped":
        return "Model partner automatic delegation is stopped by the user. Complete the remaining work yourself and report honestly to the user.";
      case "review_skipped":
        return "This independent review was skipped at the user's request. Do not claim independent review passed; report verification status honestly.";
    }
  }
}

export type ModelPartnerTaskError =
  | ModelPartnerBudgetExhausted
  | ModelPartnerTaskStoreError
  | ModelPartnerDelegationInFlight
  | ModelPartnerInterventionBlocked;

type PartnerThread = Pick<
  OrchestrationV2AppThread,
  "id" | "lineage" | "delegatedFrom" | "launchedFrom" | "workflowRun" | "modelPartner"
>;

/** A partner delegation whose budget this call took: `confirm` once its task exists, `release` if it never does. */
export interface ModelPartnerReservation {
  readonly purpose: ModelPartnerDelegationPurpose;
  readonly confirm: (taskId: NodeId) => Effect.Effect<void>;
  readonly release: () => Effect.Effect<void>;
}

export interface ModelPartnerTaskServiceShape {
  /**
   * Takes budget for a delegation the thread's partner pays for. Undefined for a delegation the
   * partner does not pay for, or one an earlier call with the same `entryKey` already paid for.
   */
  readonly reserve: (input: {
    readonly thread: PartnerThread;
    readonly run: OrchestrationV2Run;
    readonly role: DelegatedTaskRole | undefined;
    /** The model the delegation runs on, as a role target; undefined when its model is not known here. */
    readonly target: ModelPartnerRoleTarget | undefined;
    readonly leadSelection: ModelSelection | null;
    readonly partnerInitiated: boolean | undefined;
    readonly entryKey: string;
    /** Null when no retry can name the command, so a restart cannot look up whether it was accepted. */
    readonly commandId: CommandId | null;
  }) => Effect.Effect<ModelPartnerReservation | undefined, ModelPartnerTaskError>;

  readonly getControl: (
    threadId: ThreadId,
  ) => Effect.Effect<ModelPartnerControlResult, ModelPartnerControlFailure>;
  readonly intervene: (
    threadId: ThreadId,
    action: ModelPartnerInterventionAction,
  ) => Effect.Effect<ModelPartnerControlResult, ModelPartnerControlFailure>;
}

export interface ModelPartnerControlResult {
  readonly threadId: ThreadId;
  readonly active: boolean;
  readonly control: ModelPartnerControlState;
}

export type ModelPartnerControlFailure = ModelPartnerControlError | ModelPartnerTaskStoreError;

export class ModelPartnerTaskService extends Context.Service<
  ModelPartnerTaskService,
  ModelPartnerTaskServiceShape
>()("t3/orchestration-v2/ModelPartnerTaskService") {}

/**
 * Which partner role a delegation stands in for. The partner pays only for its own role on that
 * role's model: a task on another model (or the lead's own) never counts as the partner's review
 * or implementation, so self-review can never be stamped as independent review.
 */
function matchModelPartnerDelegation(input: {
  readonly thread: PartnerThread;
  readonly role: DelegatedTaskRole | undefined;
  readonly target: ModelPartnerRoleTarget | undefined;
  readonly leadSelection: ModelSelection | null;
  readonly partnerInitiated: boolean | undefined;
}): "plan" | "review" | "implementation" | undefined {
  const partner = input.thread.modelPartner;
  if (
    partner == null ||
    input.partnerInitiated === false ||
    !isModelPartnerEligibleThread(input.thread)
  ) {
    return undefined;
  }
  const matches = (role: ModelPartnerRoleTarget) =>
    input.target !== undefined && isSameModelPartnerTarget(role, input.target, input.leadSelection);
  if (input.role === "research" || input.role === "design") {
    const planner = resolveModelPartnerPlanner(partner);
    return planner.kind === "model" && matches(planner) ? "plan" : undefined;
  }
  if (input.role === "review") {
    return partner.reviewer !== null &&
      partner.reviewer.kind === "model" &&
      matches(partner.reviewer)
      ? "review"
      : undefined;
  }
  if (input.role === "implementation") {
    if (partner.implementer.kind === "model" && matches(partner.implementer)) {
      return "implementation";
    }
    // A fallback model stands in for the implementer only; it never counts as the reviewer.
    const policy = resolveModelPartnerPolicy(partner);
    return policy.unavailablePolicy === "fallback" &&
      policy.fallbackTarget?.kind === "model" &&
      matches(policy.fallbackTarget)
      ? "implementation"
      : undefined;
  }
  return undefined;
}

const Entry = Schema.Struct({
  purpose: ModelPartnerDelegationPurpose,
  state: Schema.Literals(["reserved", "accepted"]),
  taskId: Schema.NullOr(NodeId),
  commandId: Schema.NullOr(CommandId),
});

const TaskState = Schema.Struct({
  partnerTaskId: Schema.String,
  threadId: ThreadId,
  anchorRunId: RunId,
  /** Implementations delegated once a partner review was paid for; `maxFixRounds` caps these. */
  implementerFixUsed: Schema.Number,
  reviewUsed: Schema.Number,
  entries: Schema.Record(Schema.String, Entry),
  control: Schema.optionalKey(ModelPartnerControlState),
});
type TaskState = typeof TaskState.Type;

const stateCodec = Schema.fromJsonString(TaskState);
const decodeState = Schema.decodeUnknownEffect(stateCodec);
const encodeState = Schema.encodeEffect(stateCodec);

const continuationOf = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.manualContinuationOfRunId ??
  run.usageLimitContinuationOfRunId;

/** A longer chain is a cycle or a runaway; the budget then restarts at its end. */
const MAX_ANCESTOR_HOPS = 64;

/** How many of a thread's tasks are kept; older ones go as new ones arrive. */
const MODEL_PARTNER_TASKS_KEEP_PER_THREAD = 20;

/** Intervention log cap (`ModelPartnerControlState` enforces the same bound). */
const MAX_CONTROL_INTERVENTIONS = 100;

const applyControlAction = (
  previous: ModelPartnerControlState,
  action: ModelPartnerInterventionAction,
  now: string,
): ModelPartnerControlState => {
  const base: ModelPartnerControlState =
    action === "pause"
      ? { ...previous, paused: true }
      : action === "resume"
        ? { ...previous, paused: false, stopped: false }
        : action === "stop"
          ? { ...previous, stopped: true, paused: false }
          : action === "add_fix_budget"
            ? { ...previous, bonusFixBudget: previous.bonusFixBudget + 1 }
            : { ...previous, skipReviewCount: previous.skipReviewCount + 1 };
  return {
    ...base,
    interventions: [...previous.interventions, { action, at: now }].slice(
      -MAX_CONTROL_INTERVENTIONS,
    ),
    updatedAt: now,
  };
};

type TaskEntry = TaskState["entries"][string];
type ReservedEntry = TaskEntry & { readonly state: "reserved" };

const isReserved = (entry: TaskEntry | undefined): entry is ReservedEntry =>
  entry?.state === "reserved";

const withoutEntry = (state: TaskState, entryKey: string): TaskState => {
  // An own-property check: a key such as "constructor" must not read a count off the prototype.
  if (!Object.hasOwn(state.entries, entryKey)) return state;
  const entry = state.entries[entryKey] as TaskEntry;
  const { [entryKey]: _removed, ...entries } = state.entries;
  return {
    ...state,
    entries,
    implementerFixUsed: state.implementerFixUsed - (entry.purpose === "implementer_fix" ? 1 : 0),
    reviewUsed: state.reviewUsed - (entry.purpose === "review" ? 1 : 0),
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // One writer at a time keeps each read-change-write whole, so two delegations racing for the
  // last unit of a budget cannot both take it.
  const lock = yield* Semaphore.make(1);
  // Entries this process took and has not settled, each under its own task. Any other `reserved`
  // entry belongs to a process that stopped mid-delegation.
  const ownEntries = new Set<string>();
  const ownEntryKey = (partnerTaskId: string, entryKey: string) => `${partnerTaskId}:${entryKey}`;

  const storeError = (cause: unknown) => new ModelPartnerTaskStoreError({ cause });

  /**
   * The first run of the request `run` belongs to: a continuation or a wake for delegated work
   * keeps its request's budget, while a new message starts afresh.
   */
  const anchorRunId = Effect.fn("ModelPartnerTaskService.anchorRunId")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ): Effect.fn.Return<RunId, ProjectionStore.ProjectionStoreV2Error> {
    const seen = new Set<RunId>([run.id]);
    let current = run;
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
      const message = yield* projections.getRunMessage(threadId, current.id);
      const parentId = continuationOf(current) ?? message?.delegatedCompletion?.parentRunId;
      if (parentId === undefined || seen.has(parentId)) return current.id;
      // An ancestor missing from storage ends the chain: the run keeps its own budget rather than
      // borrowing a stranger's.
      const parent = yield* projections.getRun(threadId, parentId);
      if (parent === undefined) return current.id;
      seen.add(parentId);
      current = parent;
    }
    return current.id;
  }, Effect.mapError(storeError));

  const readState = (rows: ReadonlyArray<{ readonly stateJson: string }>) =>
    rows[0] === undefined
      ? Effect.succeedNone
      : decodeState(rows[0].stateJson).pipe(Effect.mapError(storeError), Effect.asSome);

  const loadByAnchor = (threadId: ThreadId, anchor: RunId) =>
    sql<{ readonly stateJson: string }>`
      SELECT state_json AS "stateJson" FROM model_partner_tasks
      WHERE thread_id = ${threadId} AND anchor_run_id = ${anchor}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap(readState),
      Effect.map(Option.getOrUndefined),
      Effect.mapError(storeError),
    );

  const loadById = (partnerTaskId: string) =>
    sql<{ readonly stateJson: string }>`
      SELECT state_json AS "stateJson" FROM model_partner_tasks
      WHERE partner_task_id = ${partnerTaskId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap(readState),
      Effect.map(Option.getOrUndefined),
      Effect.mapError(storeError),
    );

  const insertTaskRow = Effect.fn("ModelPartnerTaskService.insertTaskRow")(function* (
    state: TaskState,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO model_partner_tasks (
        partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
      )
      VALUES (
        ${state.partnerTaskId}, ${state.threadId}, ${state.anchorRunId},
        ${yield* encodeState(state).pipe(Effect.mapError(storeError))}, ${now}, ${now}
      )
      ON CONFLICT (thread_id, anchor_run_id) DO NOTHING
    `.pipe(Effect.asVoid, Effect.mapError(storeError));
  });

  const findThreadOrFail = (threadId: ThreadId) =>
    projections.findThread(threadId).pipe(
      Effect.mapError(storeError),
      Effect.filterOrElse(
        (thread) => thread !== null,
        () =>
          new ModelPartnerControlError({
            code: "thread_not_found",
            message: `Thread ${threadId} was not found.`,
          }),
      ),
    );

  const save = Effect.fn("ModelPartnerTaskService.save")(function* (state: TaskState) {
    const stateJson = yield* encodeState(state).pipe(Effect.mapError(storeError));
    yield* sql`
      UPDATE model_partner_tasks
      SET state_json = ${stateJson}, updated_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE partner_task_id = ${state.partnerTaskId}
    `.pipe(Effect.asVoid, Effect.mapError(storeError));
  });

  /** Reads the receipt without swallowing storage errors: an unreadable receipt must never look like a refund. */
  const hasAcceptedReceiptStrict = (
    commandId: CommandId,
  ): Effect.Effect<boolean, ModelPartnerTaskStoreError> =>
    sql<{ readonly status: string }>`
      SELECT status FROM orchestration_command_receipts WHERE command_id = ${commandId} LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.some((row) => row.status === "accepted")),
      Effect.mapError(storeError),
    );

  /** Settles entries a stopped process left `reserved`: kept when their command was accepted, returned otherwise. */
  const reconcile = Effect.fn("ModelPartnerTaskService.reconcile")(function* (
    state: TaskState,
  ): Effect.fn.Return<TaskState, ModelPartnerTaskStoreError> {
    let settled = state;
    for (const [entryKey, entry] of Object.entries(state.entries)) {
      if (
        entry.state !== "reserved" ||
        ownEntries.has(ownEntryKey(state.partnerTaskId, entryKey))
      ) {
        continue;
      }
      const accepted =
        entry.commandId !== null && (yield* hasAcceptedReceiptStrict(entry.commandId));
      settled = accepted
        ? {
            ...settled,
            entries: { ...settled.entries, [entryKey]: { ...entry, state: "accepted" } },
          }
        : withoutEntry(settled, entryKey);
    }
    return settled;
  });

  const updateReserved = Effect.fn("ModelPartnerTaskService.updateReserved")(function* (
    partnerTaskId: string,
    entryKey: string,
    update: (state: TaskState, entry: ReservedEntry) => TaskState,
  ) {
    const current = yield* loadById(partnerTaskId);
    const entry =
      current !== undefined && Object.hasOwn(current.entries, entryKey)
        ? current.entries[entryKey]
        : undefined;
    // Released or settled by a restart already: nothing of this reservation is left to change.
    if (current === undefined || !isReserved(entry)) return;
    yield* save(update(current, entry));
  });

  /**
   * Tasks past the kept ones with nothing reserved: a unit still held may yet be confirmed. The
   * row `anchor` names stays whatever its place, as the caller is about to charge it.
   */
  const pruneSettled = Effect.fn("ModelPartnerTaskService.pruneSettled")(function* (
    threadId: ThreadId,
    anchor: RunId,
  ): Effect.fn.Return<void, ModelPartnerTaskStoreError> {
    yield* sql`
      DELETE FROM model_partner_tasks
      WHERE thread_id = ${threadId}
        AND anchor_run_id <> ${anchor}
        AND partner_task_id NOT IN (
          SELECT partner_task_id FROM model_partner_tasks
          WHERE thread_id = ${threadId}
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ${MODEL_PARTNER_TASKS_KEEP_PER_THREAD}
        )
        AND NOT EXISTS (
          SELECT 1 FROM json_each(json_extract(state_json, '$.entries')) AS entry
          WHERE json_extract(entry.value, '$.state') = 'reserved'
        )
    `.pipe(Effect.asVoid, Effect.mapError(storeError));
  });

  const reserve: ModelPartnerTaskServiceShape["reserve"] = Effect.fn(
    "ModelPartnerTaskService.reserve",
  )(function* (input) {
    const matched = matchModelPartnerDelegation(input);
    const partner = input.thread.modelPartner;
    if (matched === undefined || partner == null) return undefined;
    const { id: threadId } = input.thread;
    const anchor = yield* anchorRunId(threadId, input.run);
    return yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          // A command already accepted earlier already paid, even when retried under a new task anchor.
          if (input.commandId !== null && (yield* hasAcceptedReceiptStrict(input.commandId))) {
            return undefined;
          }
          let state = yield* loadByAnchor(threadId, anchor);
          if (state === undefined) {
            const fresh: TaskState = {
              partnerTaskId: yield* random.uuidV4(),
              threadId,
              anchorRunId: anchor,
              implementerFixUsed: 0,
              reviewUsed: 0,
              entries: {},
            };
            yield* insertTaskRow(fresh);
            // Housekeeping must never cost the caller its delegation.
            yield* pruneSettled(threadId, anchor).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("model-partner-task.prune-failed", { threadId, cause }),
              ),
            );
            // Another process made the row first: its counts stand.
            state = yield* loadByAnchor(threadId, anchor);
            if (state === undefined) return yield* storeError(new Error("No row after insert."));
          } else if (Object.values(state.entries).some((entry) => entry.state === "reserved")) {
            const settled = yield* reconcile(state);
            if (settled !== state) {
              state = settled;
              yield* save(state);
            }
          }
          // A request delivered twice pays once. Left `reserved` past `reconcile`, it is the first
          // delivery of a request this process is still dispatching: a second one would run it twice.
          const entry = Object.hasOwn(state.entries, input.entryKey)
            ? state.entries[input.entryKey]
            : undefined;
          if (isReserved(entry)) return yield* new ModelPartnerDelegationInFlight({});
          if (entry !== undefined) return undefined;
          // User interventions hold back the partner's own delegations, never the user's own work.
          const control = state.control;
          if (control?.paused)
            return yield* new ModelPartnerInterventionBlocked({ reason: "paused" });
          if (control?.stopped) {
            return yield* new ModelPartnerInterventionBlocked({ reason: "stopped" });
          }
          if (
            matched === "review" &&
            (control?.skipReviewCount ?? 0) > 0 &&
            control !== undefined
          ) {
            yield* save({
              ...state,
              control: { ...control, skipReviewCount: control.skipReviewCount - 1 },
            });
            return yield* new ModelPartnerInterventionBlocked({ reason: "review_skipped" });
          }
          // Only an accepted review starts the fix stage: a review still in flight does not turn
          // parallel first implementations into fix rounds.
          const hasAcceptedReview = Object.values(state.entries).some(
            (entry) => entry.purpose === "review" && entry.state === "accepted",
          );
          const purpose: ModelPartnerDelegationPurpose =
            matched === "implementation"
              ? hasAcceptedReview
                ? "implementer_fix"
                : "implement"
              : matched;
          // A preset without a policy keeps its reviews unlimited.
          const reviewLimit = resolveModelPartnerPolicy(partner).maxReviewRounds;
          const effectiveMaxFix = partner.maxFixRounds + (state.control?.bonusFixBudget ?? 0);
          const budget =
            purpose === "implementer_fix"
              ? { purpose, used: state.implementerFixUsed, limit: effectiveMaxFix }
              : purpose === "review" && reviewLimit !== null
                ? { purpose, used: state.reviewUsed, limit: reviewLimit }
                : null;
          if (budget !== null && budget.used >= budget.limit) {
            return yield* new ModelPartnerBudgetExhausted(budget);
          }
          const next: TaskState = {
            ...state,
            implementerFixUsed: state.implementerFixUsed + (purpose === "implementer_fix" ? 1 : 0),
            reviewUsed: state.reviewUsed + (purpose === "review" ? 1 : 0),
            entries: {
              ...state.entries,
              [input.entryKey]: {
                purpose,
                state: "reserved",
                taskId: null,
                commandId: input.commandId,
              },
            },
          };
          yield* save(next);
          const { partnerTaskId } = next;
          const ownerKey = ownEntryKey(partnerTaskId, input.entryKey);
          ownEntries.add(ownerKey);
          // The task exists by the time these run, so a failed write only costs bookkeeping: the
          // entry says `reserved`, which a restart settles by its command's receipt or returns.
          const settle = (effect: Effect.Effect<void, ModelPartnerTaskStoreError>) =>
            lock
              .withPermits(1)(effect.pipe(Effect.uninterruptible))
              .pipe(
                Effect.onExit(() => Effect.sync(() => ownEntries.delete(ownerKey))),
                Effect.catchCause((cause) =>
                  Effect.logWarning("model-partner-task.settle-failed", {
                    partnerTaskId: next.partnerTaskId,
                    entryKey: input.entryKey,
                    cause,
                  }),
                ),
              );
          const reservation: ModelPartnerReservation = {
            purpose,
            confirm: (taskId) =>
              settle(
                updateReserved(partnerTaskId, input.entryKey, (current, entry) => ({
                  ...current,
                  entries: {
                    ...current.entries,
                    [input.entryKey]: { ...entry, state: "accepted", taskId },
                  },
                })),
              ),
            release: () =>
              settle(
                Effect.gen(function* () {
                  // A command that already reached an accepted receipt may be running even if a
                  // later read failed; refunding it would let the same work run for free again.
                  if (input.commandId !== null) {
                    const accepted = yield* hasAcceptedReceiptStrict(input.commandId).pipe(
                      Effect.orElseSucceed(() => true),
                    );
                    if (accepted) {
                      yield* updateReserved(partnerTaskId, input.entryKey, (current, entry) => ({
                        ...current,
                        entries: {
                          ...current.entries,
                          [input.entryKey]: { ...entry, state: "accepted" },
                        },
                      }));
                      return;
                    }
                  }
                  yield* updateReserved(partnerTaskId, input.entryKey, (current) =>
                    withoutEntry(current, input.entryKey),
                  );
                }),
              ),
          };
          return reservation;
        }),
      )
      .pipe(
        // A caller stopped mid-reservation must not leave a unit it never gets to confirm or release.
        Effect.uninterruptible,
      );
  });

  // getControl, intervene and reserve must resolve the same task row: the active turn's anchor
  // (`queued` runs are not running yet and must not steal controls from the running turn).
  const resolveCurrentTaskAnchor = Effect.fn("ModelPartnerTaskService.resolveCurrentTaskAnchor")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projections
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.mapError(storeError));
      const byOrdinalDesc = [...runs].sort((a, b) => b.ordinal - a.ordinal);
      const current = byOrdinalDesc.find((run) => isActiveRun(run)) ?? byOrdinalDesc[0];
      if (current === undefined) return undefined;
      return yield* anchorRunId(threadId, current);
    },
  );

  const getControl: ModelPartnerTaskServiceShape["getControl"] = Effect.fn(
    "ModelPartnerTaskService.getControl",
  )(function* (threadId) {
    const thread = yield* findThreadOrFail(threadId);
    const now = DateTime.formatIso(yield* DateTime.now);
    const anchor = yield* resolveCurrentTaskAnchor(threadId);
    const loaded = anchor === undefined ? undefined : yield* loadByAnchor(threadId, anchor);
    return {
      threadId,
      active:
        thread.modelPartner != null && isModelPartnerEligibleThread(thread) && anchor !== undefined,
      control: loaded?.control ?? emptyModelPartnerControlState(now),
    };
  });

  const intervene: ModelPartnerTaskServiceShape["intervene"] = Effect.fn(
    "ModelPartnerTaskService.intervene",
  )(function* (threadId, action) {
    return yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const thread = yield* findThreadOrFail(threadId);
          if (!isModelPartnerEligibleThread(thread) || thread.modelPartner == null) {
            return yield* new ModelPartnerControlError({
              code: "not_eligible",
              message: `Thread ${threadId} has no active model partner; partner controls do not apply.`,
            });
          }
          const anchor = yield* resolveCurrentTaskAnchor(threadId);
          if (anchor === undefined) {
            return yield* new ModelPartnerControlError({
              code: "not_eligible",
              message: `Thread ${threadId} has no run yet for partner controls to attach to.`,
            });
          }
          let state = yield* loadByAnchor(threadId, anchor);
          if (state === undefined) {
            state = {
              partnerTaskId: yield* random.uuidV4(),
              threadId,
              anchorRunId: anchor,
              implementerFixUsed: 0,
              reviewUsed: 0,
              entries: {},
            };
            yield* insertTaskRow(state);
            state = (yield* loadByAnchor(threadId, anchor)) ?? state;
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          const control = applyControlAction(
            state.control ?? emptyModelPartnerControlState(now),
            action,
            now,
          );
          yield* save({ ...state, control });
          return { threadId, active: true, control };
        }),
      )
      .pipe(Effect.uninterruptible);
  });

  return ModelPartnerTaskService.of({ reserve, getControl, intervene });
});

export const layer: Layer.Layer<
  ModelPartnerTaskService,
  never,
  SqlClient.SqlClient | ProjectionStore.ProjectionStoreV2 | SecureRandom.SecureRandom
> = Layer.effect(ModelPartnerTaskService, make);
