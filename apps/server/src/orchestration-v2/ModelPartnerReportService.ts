import { NodeId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerControlError,
  type ModelPartnerReportSummaryInput,
  type ModelPartnerReportSummaryResult,
  type ModelPartnerReportUsage,
} from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestrationV2ProviderTurnJson,
  OrchestrationV2RunJson,
  OrchestrationV2SubagentJson,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "./ProjectionStore.ts";

export class ModelPartnerReportServiceError extends Schema.TaggedError<ModelPartnerReportServiceError>()(
  "ModelPartnerReportServiceError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the model partner report summary.";
  }
}

export interface ModelPartnerReportServiceShape {
  readonly getSummary: (
    input: ModelPartnerReportSummaryInput,
  ) => Effect.Effect<
    ModelPartnerReportSummaryResult,
    ModelPartnerControlError | ModelPartnerReportServiceError
  >;
}

export class ModelPartnerReportService extends Context.Service<
  ModelPartnerReportService,
  ModelPartnerReportServiceShape
>()("t3/orchestration-v2/ModelPartnerReportService") {}

const TaskSummaryState = Schema.Struct({
  entries: Schema.Record(Schema.String, Schema.Struct({ taskId: Schema.NullOr(NodeId) })),
  control: Schema.optionalKey(Schema.Struct({ interventions: Schema.Array(Schema.Unknown) })),
});

const decodeTaskStateJson = Schema.decodeUnknownEffect(Schema.fromJsonString(TaskSummaryState));
const decodeRunJson = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2RunJson));
const decodeSubagentJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJson),
);
const decodeProviderTurnJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJson),
);
const MAX_ANCESTOR_HOPS = 64;
const storeError = (cause: unknown) => new ModelPartnerReportServiceError({ cause });
const decodeTaskState = (input: string) =>
  decodeTaskStateJson(input).pipe(Effect.mapError(storeError));
const decodeRun = (input: string) => decodeRunJson(input).pipe(Effect.mapError(storeError));
const decodeSubagent = (input: string) =>
  decodeSubagentJson(input).pipe(Effect.mapError(storeError));
const decodeProviderTurn = (input: string) =>
  decodeProviderTurnJson(input).pipe(Effect.mapError(storeError));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const emptyUsage = (): ModelPartnerReportUsage => ({
  totalTokens: null,
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningOutputTokens: null,
});

/** Sums per-turn ledgers first, falling back to context snapshots; absent fields stay null. */
const sumTurnTokens = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): ModelPartnerReportUsage => {
  let totalTokens = 0;
  let totalSeen = false;
  let partial = turns.length === 0;
  const sumField = (
    ledger: (u: NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>) => number | undefined,
    snapshot: (u: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>) => number | undefined,
  ): number | null => {
    let sum = 0;
    let seen = false;
    for (const turn of turns) {
      const value =
        turn.turnTokenUsage !== undefined
          ? ledger(turn.turnTokenUsage)
          : turn.tokenUsage === undefined
            ? undefined
            : snapshot(turn.tokenUsage);
      if (value !== undefined) {
        sum += value;
        seen = true;
      }
    }
    return seen ? sum : null;
  };
  for (const turn of turns) {
    const ledger = turn.turnTokenUsage;
    if (ledger === undefined) {
      partial = true;
      if (turn.tokenUsage?.usedTokens !== undefined) {
        totalTokens += turn.tokenUsage.usedTokens;
        totalSeen = true;
      }
      continue;
    }
    if (ledger.usageStatus !== "complete") partial = true;
    if (ledger.inputTokens !== undefined && ledger.outputTokens !== undefined) {
      totalTokens += ledger.inputTokens + ledger.outputTokens;
      totalSeen = true;
    }
  }
  return {
    totalTokens: totalSeen ? totalTokens : null,
    inputTokens: sumField(
      (u) => u.inputTokens,
      (u) => u.inputTokens,
    ),
    cachedInputTokens: sumField(
      (u) => u.cachedInputTokens,
      (u) => u.cachedInputTokens,
    ),
    outputTokens: sumField(
      (u) => u.outputTokens,
      (u) => u.outputTokens,
    ),
    reasoningOutputTokens: sumField(
      (u) => u.reasoningTokens,
      (u) => u.reasoningOutputTokens,
    ),
    ...(partial ? { partial: true } : {}),
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const getSummary: ModelPartnerReportServiceShape["getSummary"] = Effect.fn(
    "ModelPartnerReportService.getSummary",
  )(function* (input) {
    const threadId: ThreadId = input.threadId;
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(storeError));
    if (thread === null) {
      return yield* new ModelPartnerControlError({
        code: "thread_not_found",
        message: `Thread ${threadId} was not found.`,
      });
    }
    const taskRows =
      input.anchorRunId !== undefined
        ? yield* sql<{
            readonly anchorRunId: string;
            readonly createdAt: string;
            readonly stateJson: string;
          }>`
            SELECT anchor_run_id AS "anchorRunId", created_at AS "createdAt", state_json AS "stateJson"
            FROM model_partner_tasks
            WHERE thread_id = ${threadId} AND anchor_run_id = ${input.anchorRunId}
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError))
        : yield* sql<{
            readonly anchorRunId: string;
            readonly createdAt: string;
            readonly stateJson: string;
          }>`
            SELECT anchor_run_id AS "anchorRunId", created_at AS "createdAt", state_json AS "stateJson"
            FROM model_partner_tasks
            WHERE thread_id = ${threadId}
            ORDER BY updated_at DESC, rowid DESC
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const row = taskRows[0];
    const state = row === undefined ? undefined : yield* decodeTaskState(row.stateJson);
    if (row === undefined || state === undefined) {
      return {
        threadId,
        anchorRunId: null,
        active: false,
        interventionCount: 0,
        tokens: emptyUsage(),
      };
    }
    const anchorRunId = RunId.make(row.anchorRunId);
    const active = input.anchorRunId !== undefined ? true : thread.modelPartner != null;
    const interventionCount = state.control?.interventions.length ?? 0;
    const taskIds = new Set(
      Object.values(state.entries).flatMap((entry) =>
        entry.taskId === null ? [] : [entry.taskId],
      ),
    );
    const subagentRows = yield* sql<{ readonly payloadJson: string }>`
      SELECT payload_json AS "payloadJson" FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const ownedSubagents = (yield* Effect.forEach(subagentRows, (row) =>
      decodeSubagent(row.payloadJson),
    )).filter((subagent) => taskIds.has(subagent.id));
    const childThreadIds = new Set<string>(
      ownedSubagents.flatMap((subagent) =>
        subagent.childThreadId === null ? [] : [subagent.childThreadId],
      ),
    );
    const allThreadIds = [threadId, ...childThreadIds];
    const idList = encodeIds(allThreadIds);
    const runRows = yield* sql<{ readonly payloadJson: string }>`
      SELECT payload_json AS "payloadJson" FROM orchestration_v2_projection_runs
      WHERE thread_id IN (SELECT value FROM json_each(${idList}))
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const runs = yield* Effect.forEach(runRows, (row) => decodeRun(row.payloadJson));
    const anchorRun = runs.find(
      (run) => run.threadId === threadId && String(run.id) === row.anchorRunId,
    );
    // Runs of this turn (Lead wakes, continuations, child runs) start at or after this turn's
    // anchor run; older runs on reused child threads or earlier turns start before it.
    const windowStartMs =
      anchorRun !== undefined
        ? DateTime.toEpochMillis(anchorRun.requestedAt)
        : Option.getOrNull(Option.map(DateTime.make(row.createdAt), DateTime.toEpochMillis));
    const inWindow = (run: (typeof runs)[number]): boolean =>
      windowStartMs === null || DateTime.toEpochMillis(run.requestedAt) >= windowStartMs;
    // Lead runs of this same request chain (continuations and delegated-completion wakes) trace
    // back to the anchor run; an unrelated new user message starts a different chain.
    const runsById = new Map(runs.map((run) => [String(run.id), run] as const));
    const leadChainRunIds = new Set<string>();
    const wakeRows = yield* sql<{ readonly runId: string; readonly parentRunId: string }>`
      SELECT run_id AS "runId",
             json_extract(payload_json, '$.delegatedCompletion.parentRunId') AS "parentRunId"
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId}
        AND run_id IS NOT NULL
        AND json_extract(payload_json, '$.delegatedCompletion.parentRunId') IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const wakeParentByRunId = new Map(wakeRows.map((row) => [row.runId, row.parentRunId] as const));
    for (const run of runs) {
      if (run.threadId !== threadId || !inWindow(run)) continue;
      const seen = new Set<string>([String(run.id)]);
      let current = run;
      for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
        if (String(current.id) === row.anchorRunId) {
          leadChainRunIds.add(String(run.id));
          break;
        }
        const directParentId =
          current.restartContinuationOfRunId ??
          current.manualContinuationOfRunId ??
          current.usageLimitContinuationOfRunId;
        const parentId = directParentId ?? wakeParentByRunId.get(String(current.id));
        if (parentId === undefined || seen.has(String(parentId))) break;
        seen.add(String(parentId));
        const parent = runsById.get(String(parentId));
        if (parent === undefined) break;
        current = parent;
      }
    }
    const scopeRunIds = new Set<string>();
    for (const run of runs) {
      if (!inWindow(run)) continue;
      if (run.delegatedTaskId != null) {
        if (taskIds.has(run.delegatedTaskId)) scopeRunIds.add(run.id);
        continue;
      }
      if (leadChainRunIds.has(String(run.id))) {
        scopeRunIds.add(run.id);
        continue;
      }
      if (childThreadIds.has(run.threadId)) {
        scopeRunIds.add(run.id);
      }
    }
    if (scopeRunIds.size === 0) {
      return { threadId, anchorRunId, active, interventionCount, tokens: emptyUsage() };
    }
    const attemptRows = yield* sql<{
      readonly attemptId: string;
      readonly runId: string;
    }>`
      SELECT attempt_id AS "attemptId", run_id AS "runId"
      FROM orchestration_v2_projection_run_attempts
      WHERE thread_id IN (SELECT value FROM json_each(${idList}))
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const attemptRunIds = new Map(attemptRows.map((row) => [row.attemptId, row.runId]));
    const turnRows = yield* sql<{ readonly payloadJson: string }>`
      SELECT payload_json AS "payloadJson" FROM orchestration_v2_projection_provider_turns
      WHERE thread_id IN (SELECT value FROM json_each(${idList})) AND run_attempt_id IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const turns = yield* Effect.forEach(turnRows, (row) => decodeProviderTurn(row.payloadJson));
    const matchedTurns = turns.filter((turn) => {
      if (turn.runAttemptId === null) return false;
      const runId = attemptRunIds.get(turn.runAttemptId);
      return runId !== undefined && scopeRunIds.has(runId);
    });
    const baseTokens = sumTurnTokens(matchedTurns);
    const coveredChildThreadIds = new Set<string>();
    for (const turn of matchedTurns) {
      if (turn.turnTokenUsage === undefined || turn.runAttemptId === null) continue;
      const rid = attemptRunIds.get(turn.runAttemptId);
      const run = rid === undefined ? undefined : runsById.get(rid);
      if (run !== undefined && childThreadIds.has(run.threadId)) {
        coveredChildThreadIds.add(run.threadId);
      }
    }
    const hasMissingSubagentUsage =
      ownedSubagents.length < taskIds.size ||
      ownedSubagents.some(
        (subagent) =>
          subagent.remoteChild !== undefined ||
          (subagent.childThreadId !== null && !coveredChildThreadIds.has(subagent.childThreadId)),
      );
    const tokens =
      hasMissingSubagentUsage && baseTokens.totalTokens !== null && baseTokens.partial !== true
        ? { ...baseTokens, partial: true }
        : baseTokens;
    return { threadId, anchorRunId, active, interventionCount, tokens };
  });

  return ModelPartnerReportService.of({ getSummary });
});

export const layer: Layer.Layer<
  ModelPartnerReportService,
  never,
  SqlClient.SqlClient | ProjectionStore.ProjectionStoreV2
> = Layer.effect(ModelPartnerReportService, make);
