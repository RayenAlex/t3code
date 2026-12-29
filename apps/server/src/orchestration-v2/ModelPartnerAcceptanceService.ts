import { CommandId, NodeId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelPartnerAcceptanceSnapshot } from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpPartnerTaskInput,
  type OrchestratorMcpPartnerTaskResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import {
  recordEvidence,
  recordReview,
  setAcceptance,
  type Changed,
} from "./ModelPartnerAcceptanceActions.ts";
import {
  identifyPartnerCaller,
  latestReviewTaskOf,
  partnerRequestOf,
  refusal,
  requestAnchorRunId,
  unreadable,
  type PartnerCaller,
} from "./ModelPartnerAcceptanceIdentity.ts";
import * as ModelPartnerAcceptanceStore from "./ModelPartnerAcceptanceStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export interface ModelPartnerAcceptanceServiceShape {
  readonly handle: (
    scope: McpInvocationScope,
    input: OrchestratorMcpPartnerTaskInput,
    /** The calling thread's active run, which tells the request this call belongs to. */
    activeRunId: RunId | null,
  ) => Effect.Effect<OrchestratorMcpPartnerTaskResult, OrchestratorMcpFailure>;
}

export class ModelPartnerAcceptanceService extends Context.Service<
  ModelPartnerAcceptanceService,
  ModelPartnerAcceptanceServiceShape
>()("t3/orchestration-v2/ModelPartnerAcceptanceService") {}

const failure = (code: "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

const TaskEntryRead = Schema.Struct({
  purpose: Schema.String,
  state: Schema.String,
  taskId: Schema.optionalKey(Schema.NullOr(NodeId)),
  commandId: Schema.optionalKey(Schema.NullOr(CommandId)),
  sourceReviewKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
type TaskEntryRead = typeof TaskEntryRead.Type;
const TaskStateRead = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Record(Schema.String, TaskEntryRead),
  }),
);
const decodeTaskState = Schema.decodeUnknownEffect(TaskStateRead);

const taskStartTime = (task: Pick<OrchestrationV2Subagent, "startedAt" | "updatedAt">) =>
  task.startedAt ?? task.updatedAt;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ModelPartnerAcceptanceStore.ModelPartnerAcceptanceStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  // One change at a time keeps each read-change-write whole, whoever races for it.
  const lock = yield* Semaphore.make(1);

  const loadTaskEntries = Effect.fn("ModelPartnerAcceptance.loadTaskEntries")(function* (
    threadId: ThreadId,
    anchorRunId: RunId,
  ) {
    const rows = yield* sql<{ readonly stateJson: string }>`
        SELECT state_json AS "stateJson" FROM model_partner_tasks
        WHERE thread_id = ${threadId} AND anchor_run_id = ${anchorRunId}
        LIMIT 1
      `;
    const raw = rows[0]?.stateJson;
    if (raw === undefined) return [];
    const decoded = yield* decodeTaskState(raw);
    return Object.values(decoded.entries);
  }, Effect.mapError(unreadable));

  const reviewTaskPrecedes = Effect.fn("ModelPartnerAcceptance.reviewTaskPrecedes")(function* (
    threadId: ThreadId,
    callerReviewTask: OrchestrationV2Subagent,
    previousReviewTask: OrchestrationV2Subagent,
    entries: ReadonlyArray<TaskEntryRead>,
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
  ) {
    const callerStart = taskStartTime(callerReviewTask);
    const previousStart = taskStartTime(previousReviewTask);
    if (DateTime.isLessThan(callerStart, previousStart)) return true;
    if (!DateTime.Equivalence(callerStart, previousStart)) return false;
    const callerEntryIndex = entries.findIndex(
      (entry) => entry.purpose === "review" && entry.taskId === callerReviewTask.id,
    );
    const previousEntryIndex = entries.findIndex(
      (entry) => entry.purpose === "review" && entry.taskId === previousReviewTask.id,
    );
    if (
      callerEntryIndex !== -1 &&
      previousEntryIndex !== -1 &&
      callerEntryIndex !== previousEntryIndex
    ) {
      return callerEntryIndex < previousEntryIndex;
    }
    if (callerReviewTask.runId !== null && previousReviewTask.runId !== null) {
      const callerRun = yield* projections.getRun(threadId, callerReviewTask.runId);
      const previousRun = yield* projections.getRun(threadId, previousReviewTask.runId);
      if (
        callerRun !== undefined &&
        previousRun !== undefined &&
        callerRun.ordinal !== previousRun.ordinal
      ) {
        return callerRun.ordinal < previousRun.ordinal;
      }
    }
    const rows = yield* sql<{ readonly subagentId: NodeId; readonly rowid: number }>`
      SELECT subagent_id AS "subagentId", rowid AS "rowid"
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
        AND subagent_id IN (${callerReviewTask.id}, ${previousReviewTask.id})
    `;
    const callerRowid = rows.find((row) => row.subagentId === callerReviewTask.id)?.rowid;
    const previousRowid = rows.find((row) => row.subagentId === previousReviewTask.id)?.rowid;
    if (callerRowid !== undefined && previousRowid !== undefined && callerRowid !== previousRowid) {
      return callerRowid < previousRowid;
    }
    const callerIndex = subagents.findIndex((task) => task.id === callerReviewTask.id);
    const previousIndex = subagents.findIndex((task) => task.id === previousReviewTask.id);
    return callerIndex !== -1 && previousIndex !== -1 && callerIndex < previousIndex;
  }, Effect.mapError(unreadable));

  const isEffectivelyAcceptedEntry = Effect.fn("ModelPartnerAcceptance.isEffectivelyAcceptedEntry")(
    function* (entry: TaskEntryRead) {
      if (entry.state === "accepted") return true;
      if (entry.state !== "reserved") return false;
      if (entry.commandId === null) return true;
      if (entry.commandId === undefined) return false;
      const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_command_receipts
      WHERE command_id = ${entry.commandId}
      LIMIT 1
    `;
      return rows.some((row) => row.status === "accepted");
    },
    Effect.mapError(unreadable),
  );

  const hasAcceptedFixForReview = Effect.fn("ModelPartnerAcceptance.hasAcceptedFixForReview")(
    function* (
      threadId: ThreadId,
      anchorRunId: RunId,
      reviewTaskId: NodeId,
      previousReviewTask: OrchestrationV2Subagent | undefined,
      subagents: ReadonlyArray<OrchestrationV2Subagent>,
      entries: ReadonlyArray<TaskEntryRead>,
    ) {
      if (entries.length === 0) return false;
      const waveEntries = entries.filter(
        (entry) => entry.purpose === "implementer_fix" && entry.sourceReviewKey === reviewTaskId,
      );
      if (waveEntries.some((entry) => entry.state === "accepted")) {
        return true;
      }
      for (const entry of waveEntries) {
        if (entry.state === "reserved" && (yield* isEffectivelyAcceptedEntry(entry))) {
          return true;
        }
      }
      if (previousReviewTask === undefined) return false;
      const legacyEntries: Array<TaskEntryRead> = [];
      for (const entry of entries) {
        if (entry.purpose !== "implementer_fix" || entry.sourceReviewKey != null) continue;
        if (yield* isEffectivelyAcceptedEntry(entry)) legacyEntries.push(entry);
      }
      if (legacyEntries.length === 0) return false;
      const legacyTaskIds = new Set<NodeId>();
      let hasUntrackedLegacy = false;
      for (const entry of legacyEntries) {
        if (entry.taskId != null) legacyTaskIds.add(entry.taskId);
        else hasUntrackedLegacy = true;
      }
      const boundToOtherReview = new Set<NodeId>();
      for (const entry of entries) {
        if (
          entry.purpose === "implementer_fix" &&
          entry.sourceReviewKey != null &&
          entry.sourceReviewKey !== reviewTaskId &&
          entry.taskId != null
        ) {
          boundToOtherReview.add(entry.taskId);
        }
      }
      const previousStartedAt = taskStartTime(previousReviewTask);
      for (const task of subagents) {
        if (task.partnerPurpose !== "implementer_fix" || task.runId === null) continue;
        if (
          !legacyTaskIds.has(task.id) &&
          !(hasUntrackedLegacy && !boundToOtherReview.has(task.id))
        ) {
          continue;
        }
        if ((yield* requestAnchorRunId(projections, threadId, task.runId)) !== anchorRunId) {
          continue;
        }
        if (DateTime.isGreaterThan(taskStartTime(task), previousStartedAt)) {
          return true;
        }
      }
      return false;
    },
  );

  /** Puts the snapshot on the review task, where its clients read it; only the server can send this. */
  const show = Effect.fn("ModelPartnerAcceptance.show")(function* (
    threadId: PartnerCaller["threadId"],
    taskId: NodeId,
    snapshot: ModelPartnerAcceptanceSnapshot,
  ) {
    const commandId = CommandId.make(`partner-acceptance:${yield* random.uuidV4()}`);
    yield* threads
      .dispatch({
        type: "partner.acceptance.record",
        commandId,
        threadId,
        subagentId: taskId,
        acceptance: snapshot,
      })
      .pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          failure(
            "orchestration_error",
            `Saved, but the review task was not updated: ${cause.message}`,
          ),
        ),
      );
  });

  const load = Effect.fn("ModelPartnerAcceptance.load")(function* (
    threadId: PartnerCaller["threadId"],
    anchorRunId: RunId,
  ) {
    return yield* store
      .load(threadId, anchorRunId)
      .pipe(
        Effect.mapError(() => failure("orchestration_error", "Could not read the acceptance.")),
      );
  });

  /** Saves inside the caller's write transaction so a later show failure retries the same snapshot. */
  const save = Effect.fn("ModelPartnerAcceptance.save")(function* (
    caller: PartnerCaller,
    anchorRunId: RunId,
    changed: Changed,
    taskId: NodeId | null,
  ) {
    return yield* store
      .save({
        threadId: caller.threadId,
        anchorRunId,
        snapshot: changed.snapshot,
        reviewSubagentId: taskId,
        updatedAt: changed.snapshot.updatedAt,
      })
      .pipe(
        Effect.mapError(() => failure("orchestration_error", "Could not save the acceptance.")),
      );
  });

  const handle: ModelPartnerAcceptanceServiceShape["handle"] = Effect.fn(
    "ModelPartnerAcceptanceService.handle",
  )(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpPartnerTaskInput,
    activeRunId: RunId | null,
  ) {
    const calling = scope.thread;
    if (calling === undefined)
      return yield* refusal("t3_partner_task is for a thread's own agent.");
    const caller = yield* identifyPartnerCaller(projections, calling.threadId, activeRunId);
    const start = caller.role === "reviewer" ? caller.reviewTask.runId : caller.startRunId;
    const request = yield* partnerRequestOf(projections, caller.threadId, start);
    if (input.action === "get") {
      const found = yield* load(caller.threadId, request.anchorRunId);
      return { partnerTaskId: found.partnerTaskId, snapshot: found.snapshot };
    }
    // A review comes from the review task; the Lead may only record that a review is unavailable.
    const isReviewer = caller.role === "reviewer";
    const isUnavailableReview = input.action === "record_review" && input.verdict === "unavailable";
    if (input.action === "record_review" && !(isReviewer || isUnavailableReview)) {
      return yield* refusal(
        "The Lead cannot record the partner's review: it comes from the review task (only an unavailable review may be reported by the Lead).",
      );
    }
    if (input.action !== "record_review" && isReviewer) {
      return yield* refusal("Only the Lead sets the acceptance list and records its own evidence.");
    }
    // Writes need an active turn to verify guest origin; read-only `get` is allowed without one.
    if (activeRunId === null) {
      return yield* refusal(
        "This call has no active turn to verify its origin; retry in an active turn.",
      );
    }
    // A guest's turn on the caller itself (e.g. a review child woken by a guest) cannot change it either.
    const callingRunMessage = yield* projections
      .getRunMessage(calling.threadId, activeRunId)
      .pipe(Effect.mapError(unreadable));
    if (request.guest || callingRunMessage?.context?.guest !== undefined) {
      return yield* refusal("A guest's turn cannot change a model partner's acceptance.");
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const committed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const current = (yield* load(caller.threadId, request.anchorRunId)).snapshot;
              let canIncrementStalled = false;
              if (
                caller.role === "reviewer" &&
                input.action === "record_review" &&
                current?.reviewTaskId !== undefined
              ) {
                const { subagents } = yield* projections
                  .getThreadRecords(caller.threadId, ["subagents"])
                  .pipe(Effect.mapError(unreadable));
                const entries = yield* loadTaskEntries(caller.threadId, request.anchorRunId);
                const previousReviewTask = subagents.find(
                  (task) => task.id === current.reviewTaskId,
                );
                if (
                  previousReviewTask !== undefined &&
                  caller.reviewTask.id !== previousReviewTask.id &&
                  (yield* reviewTaskPrecedes(
                    caller.threadId,
                    caller.reviewTask,
                    previousReviewTask,
                    entries,
                    subagents,
                  ))
                ) {
                  return yield* refusal(
                    "This review task started before the latest recorded review; late review reports cannot overwrite a newer review.",
                  );
                }
                const fixOccurred = yield* hasAcceptedFixForReview(
                  caller.threadId,
                  request.anchorRunId,
                  current.reviewTaskId,
                  previousReviewTask,
                  subagents,
                  entries,
                );
                if (caller.reviewTask.id === current.reviewTaskId && fixOccurred) {
                  return yield* refusal(
                    "An accepted implementer_fix has already run after this review task; start a fresh review task instead of overwriting it.",
                  );
                }
                canIncrementStalled =
                  input.verdict !== "unavailable" &&
                  caller.reviewTask.id !== current.reviewTaskId &&
                  fixOccurred;
              }
              const changed =
                input.action === "set_acceptance"
                  ? yield* setAcceptance(input, current, caller.reviewer, caller.maxStalledRounds)
                  : input.action === "record_evidence"
                    ? yield* recordEvidence(
                        input,
                        current,
                        caller.reviewer,
                        caller.maxStalledRounds,
                      )
                    : yield* recordReview(input, current, caller.reviewer, {
                        reviewTaskId: caller.role === "reviewer" ? caller.reviewTask.id : undefined,
                        canIncrementStalled,
                        maxStalledRounds: caller.maxStalledRounds,
                      });
              const task = isReviewer
                ? caller.reviewTask
                : yield* latestReviewTaskOf(projections, caller.threadId, request.anchorRunId);
              const taskId = task?.id ?? null;
              const record = yield* save(caller, request.anchorRunId, changed, taskId);
              return { record, changed, taskId };
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : failure("orchestration_error", "Could not save the acceptance."),
            ),
          );
        if (committed.taskId !== null) {
          yield* show(caller.threadId, committed.taskId, committed.changed.snapshot);
        }
        return {
          partnerTaskId: committed.record.partnerTaskId,
          snapshot: committed.record.snapshot,
          ...(committed.changed.notes.length === 0 ? {} : { notes: [...committed.changed.notes] }),
        } satisfies OrchestratorMcpPartnerTaskResult;
      }),
    );
  });

  return ModelPartnerAcceptanceService.of({ handle });
});

export const layer: Layer.Layer<
  ModelPartnerAcceptanceService,
  never,
  | SqlClient.SqlClient
  | ProjectionStore.ProjectionStoreV2
  | ThreadManagementService.ThreadManagementService
  | SecureRandom.SecureRandom
> = Layer.effect(ModelPartnerAcceptanceService, make).pipe(
  Layer.provide(ModelPartnerAcceptanceStore.layer),
);
