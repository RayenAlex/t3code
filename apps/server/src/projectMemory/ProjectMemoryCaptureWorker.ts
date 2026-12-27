import { type EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ProjectMemoryCaptureFinishedOutcome,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryCaptureStateReason,
  type ProjectMemoryCategoryCounts,
  ProjectMemoryError,
} from "@t3tools/contracts/projectMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  getProjectMemoryHttpGrant,
  type ProjectMemoryExtractionRoute,
  type ServerSettings as ServerSettingsShape,
  projectMemoryHttpGrantMatches,
  TextGeneratorKind,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { projectMemoryExtractionRouteFor } from "@t3tools/shared/serverSettings";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectMemoryAccessPolicy from "./ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryExtractor from "./ProjectMemoryExtractor.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const DEFAULT_CAPTURE_CONCURRENCY = 2;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_EXTRACTION_DEADLINE = Duration.seconds(90);
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
const DEFAULT_LIVENESS_POLL_INTERVAL_MS = 30_000;
const DEFAULT_MAX_CAS_RECOMPUTES = 2;
const MAX_STORED_ERROR_CHARS = 500;

const isProjectMemoryError = Schema.is(ProjectMemoryError);
const isProjectMemoryExtractionError = Schema.is(
  ProjectMemoryExtractor.ProjectMemoryExtractionError,
);

export const ProjectMemoryCaptureQueueStatus = Schema.Literals([
  "pending",
  "running",
  "completed",
  "skipped",
  "failed",
  "cancelled",
]);
export type ProjectMemoryCaptureQueueStatus = typeof ProjectMemoryCaptureQueueStatus.Type;

export class ProjectMemoryCaptureWorkerError extends Schema.TaggedError<ProjectMemoryCaptureWorkerError>()(
  "ProjectMemoryCaptureWorkerError",
  {
    operation: Schema.String,
    taskId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Project memory capture worker ${this.operation} failed${
      this.taskId === undefined ? "" : ` for ${this.taskId}`
    }.`;
  }
}

const isProjectMemoryCaptureWorkerError = Schema.is(ProjectMemoryCaptureWorkerError);

// A fixed text only: why the settings could not be read may name a path or quote a file.
const SETTINGS_UNREADABLE_ERROR =
  "Project memory capture could not read this environment's settings.";

const EMPTY_CAPTURE_EVIDENCE = {
  version: 1,
  primaryScopeId: "",
  primaryBaselineRef: null,
  primaryEndRef: null,
  scopes: [],
} satisfies ProjectMemoryCaptureEvidencePayload;

/** Whether two pins name the same place to send. Whether excerpts ride along is not part of it. */
const sameExtractionRoute = (
  left: ProjectMemoryExtractionRoute,
  right: ProjectMemoryExtractionRoute,
): boolean =>
  left.kind === right.kind &&
  left.instanceId === right.instanceId &&
  (left.kind === "provider" ||
    (right.kind === "http" &&
      left.generatorKind === right.generatorKind &&
      left.baseUrl === right.baseUrl));

const withoutConversationSummary = (
  authorization: ProjectMemoryExtractor.ProjectMemoryExtractionRouteAuthorization,
): ProjectMemoryExtractor.ProjectMemoryExtractionRouteAuthorization => {
  const {
    allowConversationSummary: _allowed,
    allowedConversationSummaryInstanceIds: _ids,
    ...rest
  } = authorization;
  return rest;
};

export const ProjectMemoryCaptureCheckpointFileSchema = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.optionalKey(Schema.String),
  additions: Schema.Number,
  deletions: Schema.Number,
  kind: Schema.optionalKey(Schema.String),
});

export const ProjectMemoryCaptureScopeEvidenceSchema = Schema.Struct({
  scopeId: Schema.String,
  scopeKind: Schema.String,
  cwd: Schema.NullOr(Schema.String),
  repositoryPath: Schema.NullOr(Schema.String),
  checkpointId: Schema.String,
  status: Schema.Literals(["ready", "missing", "error"]),
  ordinalWithinScope: Schema.Number,
  baselineOrdinalWithinScope: Schema.Number,
  baselineRef: Schema.NullOr(Schema.String),
  endRef: Schema.NullOr(Schema.String),
  files: Schema.Array(ProjectMemoryCaptureCheckpointFileSchema),
});
export type ProjectMemoryCaptureScopeEvidence = typeof ProjectMemoryCaptureScopeEvidenceSchema.Type;

/** The route an attempt was authorized for, kept with the task so a retry is held to it. */
export const ProjectMemoryCaptureExtractionRouteSchema = Schema.Struct({
  modelSelection: ModelSelection,
  route: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("http"),
      instanceId: ProviderInstanceId,
      generatorKind: TextGeneratorKind,
      baseUrl: Schema.String,
      includesConversationSummary: Schema.Boolean,
    }),
    Schema.Struct({ kind: Schema.Literal("provider"), instanceId: ProviderInstanceId }),
  ]),
  allowConversationSummary: Schema.Boolean,
});
export type ProjectMemoryCaptureExtractionRoute =
  typeof ProjectMemoryCaptureExtractionRouteSchema.Type;

export const ProjectMemoryCaptureEvidencePayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  primaryScopeId: Schema.String,
  primaryBaselineRef: Schema.NullOr(Schema.String),
  primaryEndRef: Schema.NullOr(Schema.String),
  scopes: Schema.Array(ProjectMemoryCaptureScopeEvidenceSchema),
  // Absent on tasks claimed before routes were pinned, which pin on their next claim.
  extractionRoute: Schema.optionalKey(ProjectMemoryCaptureExtractionRouteSchema),
});
export type ProjectMemoryCaptureEvidencePayload =
  typeof ProjectMemoryCaptureEvidencePayloadSchema.Type;

const StoredStringArraySchema = Schema.fromJsonString(Schema.Array(Schema.String));
const StoredEvidenceJsonSchema = Schema.fromJsonString(ProjectMemoryCaptureEvidencePayloadSchema);
const encodeStoredStringArray = Schema.encodeSync(StoredStringArraySchema);
const decodeStoredStringArray = Schema.decodeUnknownSync(StoredStringArraySchema);
const encodeEvidenceJson = Schema.encodeSync(StoredEvidenceJsonSchema);
const decodeEvidenceJsonOption = Schema.decodeUnknownOption(StoredEvidenceJsonSchema);

export interface ProjectMemoryCaptureTaskRecord {
  readonly environmentId: EnvironmentId;
  readonly taskId: string;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: string | null;
  readonly runOrdinal: number;
  readonly providerDriver: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly evidence: ProjectMemoryCaptureEvidencePayload | null;
  /** The stored evidence holds a route this server cannot read. It is held to that, not re-pinned. */
  readonly routeUnreadable: boolean;
  readonly explicitNoteIds: ReadonlyArray<string>;
  readonly status: ProjectMemoryCaptureQueueStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAt: string | null;
  readonly claimedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface CaptureQueueRow {
  readonly environment_id: string;
  readonly task_id: string;
  readonly project_id: string;
  readonly thread_id: string;
  readonly run_id: string;
  readonly attempt_id: string | null;
  readonly run_ordinal: number;
  readonly provider_driver: string | null;
  readonly provider_instance_id: string | null;
  readonly checkpoint_evidence_json: string;
  readonly explicit_note_ids_json: string;
  readonly status: ProjectMemoryCaptureQueueStatus;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly next_attempt_at: string | null;
  readonly claimed_at: string | null;
  readonly completed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Whether stored evidence carries a route at all, readably or not. Only evidence that never held
 * one may be pinned afresh: a route that no longer decodes must not pass for a task that had none. */
function storedEvidenceHoldsRoute(stored: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return true;
  }
  return typeof parsed !== "object" || parsed === null || Object.hasOwn(parsed, "extractionRoute");
}

function rowToTask(row: CaptureQueueRow): ProjectMemoryCaptureTaskRecord {
  let explicitNoteIds: ReadonlyArray<string> = [];
  try {
    explicitNoteIds = decodeStoredStringArray(row.explicit_note_ids_json);
  } catch {
    explicitNoteIds = [];
  }
  const decodedEvidence = decodeEvidenceJsonOption(row.checkpoint_evidence_json);
  return {
    environmentId: row.environment_id as EnvironmentId,
    taskId: row.task_id,
    projectId: ProjectId.make(row.project_id),
    threadId: ThreadId.make(row.thread_id),
    runId: RunId.make(row.run_id),
    attemptId: row.attempt_id,
    runOrdinal: Number(row.run_ordinal),
    providerDriver: row.provider_driver,
    providerInstanceId:
      row.provider_instance_id === null ? null : ProviderInstanceId.make(row.provider_instance_id),
    evidence: Option.getOrNull(decodedEvidence),
    routeUnreadable:
      Option.isNone(decodedEvidence) && storedEvidenceHoldsRoute(row.checkpoint_evidence_json),
    explicitNoteIds,
    status: row.status,
    attempts: Number(row.attempts),
    lastError: row.last_error,
    nextAttemptAt: row.next_attempt_at,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function projectMemoryCaptureTaskId(runId: RunId): string {
  return `pm_capture:${runId}`;
}

export interface EnqueueProjectMemoryCaptureInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: string | null;
  readonly runOrdinal: number;
  readonly providerDriver: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly evidence: ProjectMemoryCaptureEvidencePayload;
  readonly explicitNoteIds: ReadonlyArray<string>;
  readonly createdAt: string;
}

/**
 * Persists a stable-ID capture task inside the caller's active SQLite transaction.
 */
export const enqueueProjectMemoryCaptureInTx = Effect.fn("ProjectMemoryCaptureWorker.enqueueInTx")(
  function* (sql: SqlClient.SqlClient, input: EnqueueProjectMemoryCaptureInput) {
    const taskId = projectMemoryCaptureTaskId(input.runId);
    const rows = yield* sql<{ readonly task_id: string }>`
    INSERT INTO project_memory_capture_queue (
      environment_id,
      task_id,
      project_id,
      thread_id,
      run_id,
      attempt_id,
      run_ordinal,
      provider_driver,
      provider_instance_id,
      checkpoint_evidence_json,
      explicit_note_ids_json,
      status,
      attempts,
      last_error,
      next_attempt_at,
      claimed_at,
      completed_at,
      created_at,
      updated_at
    )
    VALUES (
      ${input.environmentId},
      ${taskId},
      ${input.projectId},
      ${input.threadId},
      ${input.runId},
      ${input.attemptId},
      ${input.runOrdinal},
      ${input.providerDriver},
      ${input.providerInstanceId},
      ${encodeEvidenceJson(input.evidence)},
      ${encodeStoredStringArray(input.explicitNoteIds)},
      'pending',
      0,
      NULL,
      NULL,
      NULL,
      NULL,
      ${input.createdAt},
      ${input.createdAt}
    )
    ON CONFLICT DO NOTHING
    RETURNING task_id
  `;
    return {
      enqueued: rows.length > 0,
      taskId,
    };
  },
);

export class ProjectMemoryCaptureSignal extends Context.Service<
  ProjectMemoryCaptureSignal,
  {
    readonly awaitAvailable: Effect.Effect<void>;
    readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
  }
>()("t3/projectMemory/ProjectMemoryCaptureWorker/ProjectMemoryCaptureSignal") {}

const makeSignal = Effect.gen(function* () {
  const available = yield* Queue.dropping<void>(64);
  return ProjectMemoryCaptureSignal.of({
    awaitAvailable: Queue.take(available),
    notifyAvailable: Effect.fn("ProjectMemoryCaptureSignal.notifyAvailable")(function* (count = 1) {
      yield* Queue.offerAll(
        available,
        Array.from({ length: Math.min(64, Math.max(0, Math.floor(count))) }, () => undefined),
      );
    }),
  });
});

export const layerSignal = Layer.effect(ProjectMemoryCaptureSignal, makeSignal);

function blockedCaptureReason(
  reason: ProjectMemoryAccessDenialReason,
): ProjectMemoryCaptureStateReason | undefined {
  if (reason === "mode_off" || reason === "mode_read_only") return undefined;
  return reason === "unauthorized_route" ? "unauthorized_route" : "blocked";
}

function boundErrorText(message: string): string {
  const trimmed = message.replace(/\s+/g, " ").trim();
  if (trimmed.length <= MAX_STORED_ERROR_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_STORED_ERROR_CHARS - 1)}…`;
}

function resolveWorkerExtractionRoute(input: {
  readonly settings: ServerSettingsShape;
  readonly task: ProjectMemoryCaptureTaskRecord;
  readonly options: ProjectMemoryCaptureWorkerOptions;
}): {
  readonly modelSelection: ModelSelection;
  /** The route as it is in this read. The extraction and the send check against it, not afresh. */
  readonly route: ProjectMemoryExtractionRoute;
  readonly authorization: ProjectMemoryExtractor.ProjectMemoryExtractionRouteAuthorization;
  readonly includeConversationSummary: boolean;
} {
  const resolved = resolveProjectSettings(input.settings, input.task.projectId);
  const projectOverride = resolved.overrides.textGenerationModelSelection;
  const explicitSelection =
    projectOverride !== undefined && projectOverride !== null
      ? projectOverride
      : input.settings.textGenerationModelSelection;
  const resolvedSelection = resolved.settings.textGenerationModelSelection;

  const route = projectMemoryExtractionRouteFor(input.settings, resolvedSelection.instanceId);
  if (input.options.extractionAuthorization !== undefined) {
    return {
      modelSelection: resolvedSelection,
      route,
      authorization: input.options.extractionAuthorization,
      includeConversationSummary: input.options.includeConversationSummary === true,
    };
  }

  const usedSilentFallback = resolvedSelection.instanceId !== explicitSelection.instanceId;
  const isSameOriginAsRun =
    input.task.providerInstanceId !== null &&
    input.task.providerInstanceId === resolvedSelection.instanceId;
  const httpGenerator = textGeneratorForSelection(input.settings, resolvedSelection.instanceId);

  // Never silently authorize cross-account fallback or HTTP endpoints for conversation text.
  if (usedSilentFallback && !isSameOriginAsRun) {
    const allowedIds =
      input.task.providerInstanceId !== null &&
      input.task.providerInstanceId !== explicitSelection.instanceId
        ? [explicitSelection.instanceId, input.task.providerInstanceId]
        : [explicitSelection.instanceId];
    return {
      modelSelection: resolvedSelection,
      route,
      authorization: { allowedProviderInstanceIds: allowedIds },
      includeConversationSummary: false,
    };
  }

  // An HTTP generator is open only by a grant for what the generator is now, and only as the
  // explicit choice; a fallback onto it never gains HTTP access.
  const grant =
    httpGenerator === undefined
      ? undefined
      : getProjectMemoryHttpGrant(
          input.settings.projectMemoryHttpGrants,
          resolvedSelection.instanceId,
        );
  const httpAuthorized =
    httpGenerator !== undefined &&
    httpGenerator.enabled &&
    !usedSilentFallback &&
    grant !== undefined &&
    projectMemoryHttpGrantMatches(grant, httpGenerator);
  const allowSummary =
    httpGenerator === undefined
      ? (input.options.includeConversationSummary ?? true)
      : httpAuthorized &&
        grant?.includeConversationSummary === true &&
        input.options.includeConversationSummary !== false;
  return {
    modelSelection: resolvedSelection,
    route,
    authorization: {
      allowedProviderInstanceIds: [resolvedSelection.instanceId],
      ...(httpAuthorized ? { allowHttpTextGenerators: true } : {}),
      ...(allowSummary
        ? {
            allowConversationSummary: true,
            allowedConversationSummaryInstanceIds: [resolvedSelection.instanceId],
          }
        : {}),
    },
    includeConversationSummary: allowSummary,
  };
}

function isLockTimeout(error: unknown): boolean {
  return SqlError.isSqlError(error) && error.reason._tag === "LockTimeoutError";
}

const lockRetrySchedule = Schedule.spaced(Duration.millis(100));
const retryWhileLocked = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.interruptible(
    Effect.retry(effect, { schedule: lockRetrySchedule, times: 300, while: isLockTimeout }),
  );

export class ProjectMemoryCaptureWorker extends Context.Service<
  ProjectMemoryCaptureWorker,
  {
    readonly awaitWork: Effect.Effect<void>;
    readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
    readonly reconcileAfterProcessLoss: Effect.Effect<
      { readonly requeued: number },
      ProjectMemoryCaptureWorkerError
    >;
    readonly runOnce: Effect.Effect<boolean, ProjectMemoryCaptureWorkerError>;
    readonly nextClaimableAt: Effect.Effect<
      Option.Option<DateTime.Utc>,
      ProjectMemoryCaptureWorkerError
    >;
    readonly drain: (maxTasks?: number) => Effect.Effect<number, ProjectMemoryCaptureWorkerError>;
    readonly getTask: (input: {
      readonly environmentId?: EnvironmentId;
      readonly taskId: string;
    }) => Effect.Effect<
      Option.Option<ProjectMemoryCaptureTaskRecord>,
      ProjectMemoryCaptureWorkerError
    >;
    readonly listTasks: (input?: {
      readonly environmentId?: EnvironmentId;
      readonly projectId?: ProjectId;
      readonly threadId?: ThreadId;
      readonly status?: ProjectMemoryCaptureQueueStatus;
    }) => Effect.Effect<
      ReadonlyArray<ProjectMemoryCaptureTaskRecord>,
      ProjectMemoryCaptureWorkerError
    >;
  }
>()("t3/projectMemory/ProjectMemoryCaptureWorker") {}

export interface ProjectMemoryCaptureWorkerOptions {
  readonly maxAttempts?: number;
  readonly extractionDeadline?: Duration.Input;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly maxCasRecomputes?: number;
  readonly extractionAuthorization?: ProjectMemoryExtractor.ProjectMemoryExtractionRouteAuthorization;
  readonly includeConversationSummary?: boolean;
}

const makeWithOptions = Effect.fn("ProjectMemoryCaptureWorker.makeWithOptions")(function* (
  options: ProjectMemoryCaptureWorkerOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
  const accessPolicy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
  const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
  const serverSettings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const sharedSignal = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectMemoryCaptureSignal),
  );
  const signal = sharedSignal ?? (yield* makeSignal);

  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const extractionDeadline = options.extractionDeadline ?? DEFAULT_EXTRACTION_DEADLINE;
  const retryBaseDelayMs = Math.max(1, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const retryMaxDelayMs = Math.max(
    retryBaseDelayMs,
    options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
  );
  const maxCasRecomputes = Math.max(0, options.maxCasRecomputes ?? DEFAULT_MAX_CAS_RECOMPUTES);

  const mapWorkerError =
    (operation: string, taskId?: string) =>
    (cause: unknown): ProjectMemoryCaptureWorkerError =>
      isProjectMemoryCaptureWorkerError(cause)
        ? cause
        : new ProjectMemoryCaptureWorkerError({
            operation,
            ...(taskId === undefined ? {} : { taskId }),
            cause,
          });

  const cancelPendingRunNotes = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
    runId: RunId,
    nowIso: string,
  ) =>
    sql`
        UPDATE project_memory_notes
        SET status = 'cancelled', updated_at = ${nowIso}
        WHERE environment_id = ${environmentId}
          AND project_id = ${projectId}
          AND thread_id = ${threadId}
          AND run_id = ${runId}
          AND status = 'pending'
      `;

  const settleTask = Effect.fnUntraced(function* (
    task: ProjectMemoryCaptureTaskRecord,
    status: Exclude<ProjectMemoryCaptureQueueStatus, "pending" | "running">,
    error: string | null,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{ readonly task_id: string }>`
        UPDATE project_memory_capture_queue
        SET
          status = ${status},
          completed_at = COALESCE(completed_at, ${nowIso}),
          updated_at = ${nowIso},
          last_error = ${error === null ? null : boundErrorText(error)}
        WHERE environment_id = ${task.environmentId}
          AND task_id = ${task.taskId}
          AND status = 'running'
          AND attempts = ${task.attempts}
        RETURNING task_id
      `;
    if (rows.length > 0) {
      yield* signal.notifyAvailable();
    }
    return rows.length > 0;
  });

  const scheduleRetry = Effect.fnUntraced(function* (
    task: ProjectMemoryCaptureTaskRecord,
    error: string,
  ) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const delayMs = Math.min(
      retryMaxDelayMs,
      retryBaseDelayMs * 2 ** Math.max(0, task.attempts - 1),
    );
    const nextAttemptIso = DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs }));
    const rows = yield* sql<{ readonly task_id: string }>`
        UPDATE project_memory_capture_queue
        SET
          status = 'pending',
          next_attempt_at = ${nextAttemptIso},
          updated_at = ${nowIso},
          last_error = ${boundErrorText(error)}
        WHERE environment_id = ${task.environmentId}
          AND task_id = ${task.taskId}
          AND status = 'running'
          AND attempts = ${task.attempts}
        RETURNING task_id
      `;
    if (rows.length > 0) {
      yield* signal.notifyAvailable();
    }
    return rows.length > 0;
  });

  const retryOrFailTask = Effect.fnUntraced(function* (
    task: ProjectMemoryCaptureTaskRecord,
    error: string,
  ) {
    if (task.attempts < maxAttempts) {
      yield* scheduleRetry(task, error).pipe(retryWhileLocked);
    } else {
      yield* settleTask(task, "failed", error).pipe(retryWhileLocked);
    }
  });

  const settleBlockedAccess = Effect.fnUntraced(function* (
    task: ProjectMemoryCaptureTaskRecord,
    reason: NonNullable<
      ProjectMemoryAccessPolicy.ProjectMemoryAccessEvaluation["access"]["reason"]
    >,
  ) {
    if (reason === "mode_off" || reason === "mode_read_only") {
      yield* settleTask(task, "skipped", `Project memory capture skipped (${reason}).`).pipe(
        retryWhileLocked,
      );
      return;
    }
    // Isolation ends the notes with the task. A refused route leaves them pending for the run
    // they belong to: nothing was sent, and granting the route later opens only new runs.
    if (reason !== "unauthorized_route") {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* cancelPendingRunNotes(
        task.environmentId,
        task.projectId,
        task.threadId,
        task.runId,
        nowIso,
      ).pipe(retryWhileLocked);
    }
    yield* settleTask(task, "cancelled", `Project memory capture blocked (${reason}).`).pipe(
      retryWhileLocked,
    );
  });

  // The route is kept in the evidence the task already carries, so a retry, or a process that
  // restarted mid-attempt, is held to it without a schema change. False when the task was
  // reclaimed or removed meanwhile: this attempt no longer speaks for it.
  const pinExtractionRoute = Effect.fnUntraced(function* (
    task: ProjectMemoryCaptureTaskRecord,
    extractionRoute: ProjectMemoryCaptureExtractionRoute,
  ) {
    const rows = yield* sql<{ readonly task_id: string }>`
      UPDATE project_memory_capture_queue
      SET checkpoint_evidence_json = ${encodeEvidenceJson({
        ...(task.evidence ?? EMPTY_CAPTURE_EVIDENCE),
        extractionRoute,
      })}
      WHERE environment_id = ${task.environmentId}
        AND task_id = ${task.taskId}
        AND status = 'running'
        AND attempts = ${task.attempts}
      RETURNING task_id
    `;
    return rows.length > 0;
  });

  const claimNextTask = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    // Idle polling reads no traces; the enclosing worker operation owns the span when claimed.
    const rows = yield* sql<CaptureQueueRow>`
        UPDATE project_memory_capture_queue
        SET
          status = 'running',
          attempts = attempts + 1,
          claimed_at = ${nowIso},
          updated_at = ${nowIso},
          last_error = NULL
        WHERE environment_id = ${environmentId}
          AND task_id = (
            SELECT candidate.task_id
            FROM project_memory_capture_queue AS candidate
            WHERE candidate.environment_id = ${environmentId}
              AND candidate.status = 'pending'
              AND (candidate.next_attempt_at IS NULL OR candidate.next_attempt_at <= ${nowIso})
              AND NOT EXISTS (
                SELECT 1 FROM project_memory_capture_queue AS active
                WHERE active.environment_id = candidate.environment_id
                  AND active.project_id = candidate.project_id
                  AND active.status = 'running'
              )
            ORDER BY COALESCE(candidate.next_attempt_at, candidate.created_at) ASC,
                     candidate.created_at ASC,
                     candidate.task_id ASC
            LIMIT 1
          )
        RETURNING *
      `.pipe(Effect.withTracerEnabled(false));
    const row = rows[0];
    return row === undefined ? Option.none() : Option.some(rowToTask(row));
  });

  const checkpointInputFromTask = (task: ProjectMemoryCaptureTaskRecord) => {
    if (task.evidence === null) return {};
    const files = task.evidence.scopes.flatMap((scope) =>
      scope.status === "ready" ? scope.files : [],
    );
    return {
      ...(files.length > 0 ? { checkpointFiles: files } : {}),
      ...(task.evidence.primaryScopeId.length > 0
        ? { checkpointScopeId: task.evidence.primaryScopeId }
        : {}),
      ...(task.evidence.primaryEndRef !== null
        ? { checkpointRef: task.evidence.primaryEndRef }
        : {}),
    };
  };

  const executeClaimedTask = Effect.fn("ProjectMemoryCaptureWorker.executeClaimedTask")(function* (
    task: ProjectMemoryCaptureTaskRecord,
  ) {
    const existingReceipt = yield* projectMemory.getReceipt({
      environmentId: task.environmentId,
      projectId: task.projectId,
      runId: task.runId,
      operation: "capture",
    });
    if (Option.isSome(existingReceipt)) {
      yield* projectMemory.commitCapture({
        environmentId: task.environmentId,
        taskId: task.taskId,
        expectedTaskAttempts: task.attempts,
        projectId: task.projectId,
        threadId: task.threadId,
        runId: task.runId,
        entries: [],
        expectedRevision: existingReceipt.value.resultRevision,
        expectedGeneration: existingReceipt.value.resultGeneration,
      });
      yield* signal.notifyAvailable();
      return;
    }

    const preAccess = yield* accessPolicy.evaluateAccess({
      operation: "write",
      environmentId: task.environmentId,
      projectId: task.projectId,
      threadId: task.threadId,
      route: "internal",
    });
    if (preAccess.access.decision === "blocked") {
      yield* settleBlockedAccess(task, preAccess.access.reason ?? "unknown_project");
      return;
    }

    const runRows = yield* sql<{ readonly status: string }>`
          SELECT status
          FROM orchestration_v2_projection_runs
          WHERE run_id = ${task.runId} AND thread_id = ${task.threadId}
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly);
    const runRow = runRows[0];
    if (runRow === undefined || runRow.status !== "completed") {
      yield* projectMemory.commitCapture({
        environmentId: task.environmentId,
        taskId: task.taskId,
        expectedTaskAttempts: task.attempts,
        projectId: task.projectId,
        threadId: task.threadId,
        runId: task.runId,
        entries: [],
        expectedRevision: 0,
        expectedGeneration: 0,
      });
      yield* signal.notifyAvailable();
      return;
    }

    const checkpointArgs = checkpointInputFromTask(task);
    let extractionAuthorization = options.extractionAuthorization;
    let includeConversationSummary = options.includeConversationSummary;
    let pinnedModelSelection: ModelSelection | undefined;
    let pinnedRoute: ProjectMemoryExtractionRoute | undefined;
    // A retry finds the route its first attempt was held to, and is refused if that is no
    // longer where the settings would send it, rather than following the change. Evidence that
    // holds a route no longer readable is refused the same way, not taken for a task that had none.
    const pinned = task.evidence?.extractionRoute;
    let routeRefused = task.routeUnreadable;
    if (!routeRefused && serverSettings !== undefined) {
      const settingsResult = yield* serverSettings.getSettings.pipe(Effect.result);
      if (Result.isFailure(settingsResult)) {
        // No settings read means nothing to check a route against, so nothing is sent this attempt.
        yield* retryOrFailTask(task, SETTINGS_UNREADABLE_ERROR);
        return;
      }
      const route = resolveWorkerExtractionRoute({
        settings: settingsResult.success,
        task,
        options,
      });
      if (pinned === undefined) {
        const recorded = yield* pinExtractionRoute(task, {
          modelSelection: route.modelSelection,
          route: route.route,
          allowConversationSummary: route.includeConversationSummary,
        }).pipe(retryWhileLocked);
        if (!recorded) return;
        pinnedModelSelection = route.modelSelection;
        pinnedRoute = route.route;
        extractionAuthorization = route.authorization;
        includeConversationSummary = route.includeConversationSummary;
      } else if (!sameExtractionRoute(pinned.route, route.route)) {
        routeRefused = true;
      } else {
        // A later attempt may only narrow: the grant can take back excerpts, never add them.
        includeConversationSummary =
          pinned.allowConversationSummary && route.includeConversationSummary;
        if (pinned.allowConversationSummary && !includeConversationSummary) {
          // Written back at once, so no later attempt reads the pin as still allowing them.
          const recorded = yield* pinExtractionRoute(task, {
            ...pinned,
            allowConversationSummary: false,
          }).pipe(retryWhileLocked);
          if (!recorded) return;
        }
        pinnedModelSelection = pinned.modelSelection;
        pinnedRoute = pinned.route;
        extractionAuthorization = includeConversationSummary
          ? route.authorization
          : withoutConversationSummary(route.authorization);
      }
    }

    let captureStartedPublished = false;
    let terminalEventPublished = false;
    let fallbackOutcome: ProjectMemoryCaptureFinishedOutcome = "failed";
    // A fixed reason only: the stored error text can quote a model or an API, and never leaves here.
    let fallbackReason: ProjectMemoryCaptureStateReason | undefined;

    const publishCaptureFinishedIfNeeded = Effect.suspend(() => {
      if (!captureStartedPublished || terminalEventPublished) {
        return Effect.void;
      }
      terminalEventPublished = true;
      return DateTime.now.pipe(
        Effect.flatMap((now) =>
          projectMemory.publishEvent({
            type: "capture_finished",
            projectId: task.projectId,
            threadId: task.threadId,
            runId: task.runId,
            outcome: fallbackOutcome,
            finishedAt: DateTime.formatIso(now),
            ...(fallbackReason === undefined ? {} : { reason: fallbackReason }),
          }),
        ),
        Effect.ignore,
      );
    });

    const runExtractionLoop = Effect.gen(function* () {
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      captureStartedPublished = true;
      yield* projectMemory.publishEvent({
        type: "capture_started",
        projectId: task.projectId,
        threadId: task.threadId,
        runId: task.runId,
        startedAt,
      });

      if (routeRefused) {
        fallbackOutcome = "cancelled";
        fallbackReason = "unauthorized_route";
        yield* settleTask(
          task,
          "cancelled",
          "Project memory capture blocked (unauthorized_route).",
        ).pipe(retryWhileLocked);
        return;
      }

      for (let recompute = 0; recompute <= maxCasRecomputes; recompute++) {
        const extractResult = yield* extractor
          .extractForRun({
            environmentId: task.environmentId,
            projectId: task.projectId,
            threadId: task.threadId,
            runId: task.runId,
            ...checkpointArgs,
            ...(pinnedModelSelection === undefined ? {} : { modelSelection: pinnedModelSelection }),
            ...(pinnedRoute === undefined ? {} : { expectedRoute: pinnedRoute }),
            ...(extractionAuthorization === undefined
              ? {}
              : { authorization: extractionAuthorization }),
            ...(includeConversationSummary === undefined ? {} : { includeConversationSummary }),
          })
          .pipe(Effect.timeoutOption(extractionDeadline), Effect.result);

        if (Result.isFailure(extractResult)) {
          const err = extractResult.failure;
          if (isProjectMemoryError(err)) {
            if (err.code === "access_denied" || err.code === "mode_disabled") {
              const reason =
                err.denialReason ?? (err.code === "mode_disabled" ? "mode_off" : "unknown_project");
              fallbackOutcome =
                reason === "mode_off" || reason === "mode_read_only" ? "skipped" : "cancelled";
              fallbackReason = blockedCaptureReason(reason);
              yield* settleBlockedAccess(task, reason);
            } else if (err.code === "storage_error" || err.code === "unavailable") {
              fallbackOutcome = task.attempts < maxAttempts ? "retrying" : "failed";
              fallbackReason = "failed";
              yield* retryOrFailTask(task, err.message);
            } else {
              fallbackOutcome = "failed";
              fallbackReason = "failed";
              yield* settleTask(task, "failed", err.message).pipe(retryWhileLocked);
            }
            return;
          }
          if (isProjectMemoryExtractionError(err)) {
            fallbackReason = "failed";
            if (err.retryable) {
              fallbackOutcome = task.attempts < maxAttempts ? "retrying" : "failed";
              yield* retryOrFailTask(task, err.message);
            } else {
              fallbackOutcome = "failed";
              yield* settleTask(task, "failed", err.message).pipe(retryWhileLocked);
            }
            return;
          }
          fallbackOutcome = task.attempts < maxAttempts ? "retrying" : "failed";
          fallbackReason = "failed";
          yield* retryOrFailTask(task, String(err));
          return;
        }

        if (Option.isNone(extractResult.success)) {
          fallbackOutcome = task.attempts < maxAttempts ? "retrying" : "failed";
          fallbackReason = "timeout";
          yield* retryOrFailTask(
            task,
            `Project memory extraction exceeded ${Duration.format(Duration.fromInputUnsafe(extractionDeadline))} deadline.`,
          );
          return;
        }

        const plan = extractResult.success.value;
        if (plan.status === "skipped") {
          fallbackOutcome = "skipped";
          yield* projectMemory.commitCapture({
            environmentId: task.environmentId,
            taskId: task.taskId,
            expectedTaskAttempts: task.attempts,
            projectId: task.projectId,
            threadId: task.threadId,
            runId: task.runId,
            entries: [],
            expectedRevision: plan.baseRevision,
            expectedGeneration: plan.baseGeneration,
            consumedNoteIds: plan.consumedNoteIds,
            ...(plan.skipReason === undefined ? {} : { skipReason: plan.skipReason }),
          });
          yield* signal.notifyAvailable();
          return;
        }

        const postAccess = yield* accessPolicy.evaluateAccess({
          operation: "write",
          environmentId: task.environmentId,
          projectId: task.projectId,
          threadId: task.threadId,
          route: "internal",
        });
        if (postAccess.access.decision === "blocked") {
          const reason = postAccess.access.reason ?? "unknown_project";
          fallbackOutcome =
            reason === "mode_off" || reason === "mode_read_only" ? "skipped" : "cancelled";
          fallbackReason = blockedCaptureReason(reason);
          yield* settleBlockedAccess(task, reason);
          return;
        }

        const commitResult = yield* projectMemory
          .commitCapture({
            environmentId: task.environmentId,
            taskId: task.taskId,
            expectedTaskAttempts: task.attempts,
            projectId: task.projectId,
            threadId: task.threadId,
            runId: task.runId,
            entries: plan.drafts,
            expectedRevision: plan.baseRevision,
            expectedGeneration: plan.baseGeneration,
            consumedNoteIds: plan.consumedNoteIds,
          })
          .pipe(Effect.result);

        if (Result.isSuccess(commitResult)) {
          const committed = commitResult.success;
          if (committed.outcome === "applied" && committed.entries.length > 0) {
            const deltaCounts: { DECISIONS: number; LESSONS: number; INDEX: number } = {
              DECISIONS: 0,
              LESSONS: 0,
              INDEX: 0,
            };
            for (const entry of committed.entries) {
              deltaCounts[entry.category] += 1;
            }
            const summaryResult = yield* projectMemory
              .getSummary({
                environmentId: task.environmentId,
                projectId: task.projectId,
              })
              .pipe(Effect.option);
            const activeCount = Option.match(summaryResult, {
              onNone: () => committed.entries.length,
              onSome: (summary) => summary.activeCount,
            });
            terminalEventPublished = true;
            yield* projectMemory.publishEvent({
              type: "capture_applied",
              projectId: task.projectId,
              threadId: task.threadId,
              runId: task.runId,
              revision: committed.revision,
              generation: committed.generation,
              activeCount,
              addedCount: committed.entries.length,
              entries: committed.entries.map((entry) => ({
                id: entry.id,
                category: entry.category,
                title: entry.title,
              })),
              categoryCounts: deltaCounts satisfies ProjectMemoryCategoryCounts,
              appliedAt: DateTime.formatIso(yield* DateTime.now),
            });
          } else if (committed.outcome === "rollback_pending") {
            fallbackOutcome = "retrying";
            fallbackReason = "failed";
            return;
          } else {
            fallbackOutcome = committed.outcome === "applied" ? "skipped" : committed.outcome;
          }
          yield* signal.notifyAvailable();
          return;
        }

        const commitErr = commitResult.failure;
        if (commitErr.code === "revision_conflict") {
          if (recompute < maxCasRecomputes) {
            continue;
          }
          fallbackOutcome = task.attempts < maxAttempts ? "retrying" : "failed";
          fallbackReason = "failed";
          yield* retryOrFailTask(task, commitErr.message);
          return;
        }
        if (commitErr.code === "generation_conflict") {
          fallbackOutcome = "generation_conflict";
          yield* settleTask(task, "skipped", commitErr.message).pipe(retryWhileLocked);
          return;
        }
        if (commitErr.code === "mode_disabled" || commitErr.code === "access_denied") {
          const reason =
            commitErr.denialReason ??
            (commitErr.code === "mode_disabled" ? "mode_off" : "unknown_project");
          fallbackOutcome =
            reason === "mode_off" || reason === "mode_read_only" ? "skipped" : "cancelled";
          fallbackReason = blockedCaptureReason(reason);
          yield* settleBlockedAccess(task, reason);
          return;
        }
        if (commitErr.code === "storage_error" || commitErr.code === "unavailable") {
          fallbackOutcome = task.attempts < maxAttempts ? "retrying" : "failed";
          fallbackReason = "failed";
          yield* retryOrFailTask(task, commitErr.message);
          return;
        }
        fallbackOutcome = "failed";
        fallbackReason = "failed";
        yield* settleTask(task, "failed", commitErr.message).pipe(retryWhileLocked);
        return;
      }
    });

    yield* runExtractionLoop.pipe(Effect.ensuring(publishCaptureFinishedIfNeeded));
  });

  const reconcileAfterProcessLoss: ProjectMemoryCaptureWorker["Service"]["reconcileAfterProcessLoss"] =
    Effect.gen(function* () {
      const environmentId = yield* projectMemory.resolveEnvironmentId();
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql<{ readonly task_id: string }>`
          UPDATE project_memory_capture_queue
          SET
            status = 'pending',
            next_attempt_at = ${nowIso},
            updated_at = ${nowIso},
            last_error = 'Requeued after previous server process ended.'
          WHERE environment_id = ${environmentId}
            AND status = 'running'
          RETURNING task_id
        `;
      if (rows.length > 0) {
        yield* signal.notifyAvailable(rows.length);
      }
      return { requeued: rows.length };
    }).pipe(
      Effect.withSpan("ProjectMemoryCaptureWorker.reconcileAfterProcessLoss"),
      Effect.mapError(mapWorkerError("reconcile-process-loss")),
    );

  // Polling runs frequently when idle; only claimed executions create spans.
  const runOnce: ProjectMemoryCaptureWorker["Service"]["runOnce"] = Effect.gen(function* () {
    const environmentId = yield* projectMemory.resolveEnvironmentId();
    const claimed = yield* claimNextTask(environmentId);
    if (Option.isNone(claimed)) {
      return false;
    }
    const task = claimed.value;
    const exit = yield* Effect.exit(executeClaimedTask(task));
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return yield* Effect.failCause(exit.cause);
      }
      yield* Effect.logWarning("Project memory capture task failed unexpectedly", {
        taskId: task.taskId,
        runId: task.runId,
        cause: Cause.pretty(exit.cause),
      });
      yield* retryOrFailTask(task, Cause.pretty(exit.cause));
    }
    return true;
  }).pipe(Effect.mapError(mapWorkerError("run-once")));

  // Idle daemons call this periodically; omit span creation per poll.
  const nextClaimableAt: ProjectMemoryCaptureWorker["Service"]["nextClaimableAt"] = Effect.gen(
    function* () {
      const environmentId = yield* projectMemory.resolveEnvironmentId();
      const rows = yield* sql<{ readonly available_at: string | null }>`
            SELECT MIN(COALESCE(candidate.next_attempt_at, candidate.created_at)) AS available_at
            FROM project_memory_capture_queue AS candidate
            WHERE candidate.environment_id = ${environmentId}
              AND candidate.status = 'pending'
              AND NOT EXISTS (
                SELECT 1 FROM project_memory_capture_queue AS active
                WHERE active.environment_id = candidate.environment_id
                  AND active.project_id = candidate.project_id
                  AND active.status = 'running'
              )
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
      const availableAt = rows[0]?.available_at;
      if (availableAt === undefined || availableAt === null) {
        return Option.none();
      }
      const parsed = DateTime.make(availableAt);
      if (Option.isNone(parsed)) {
        return yield* new ProjectMemoryCaptureWorkerError({
          operation: "next-claimable",
          cause: `Invalid available_at timestamp: ${availableAt}`,
        });
      }
      return parsed;
    },
  ).pipe(Effect.mapError(mapWorkerError("next-claimable")));

  const drain: ProjectMemoryCaptureWorker["Service"]["drain"] = Effect.fn(
    "ProjectMemoryCaptureWorker.drain",
  )(function* (maxTasks = Number.MAX_SAFE_INTEGER) {
    let processed = 0;
    while (processed < maxTasks && (yield* runOnce)) {
      processed += 1;
    }
    return processed;
  });

  const getTask: ProjectMemoryCaptureWorker["Service"]["getTask"] = Effect.fn(
    "ProjectMemoryCaptureWorker.getTask",
  )(
    function* (input) {
      const environmentId = yield* projectMemory.resolveEnvironmentId(input.environmentId);
      const rows = yield* sql<CaptureQueueRow>`
          SELECT *
          FROM project_memory_capture_queue
          WHERE environment_id = ${environmentId} AND task_id = ${input.taskId}
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly);
      const row = rows[0];
      return row === undefined ? Option.none() : Option.some(rowToTask(row));
    },
    (effect, input) => effect.pipe(Effect.mapError(mapWorkerError("get-task", input.taskId))),
  );

  const listTasks: ProjectMemoryCaptureWorker["Service"]["listTasks"] = Effect.fn(
    "ProjectMemoryCaptureWorker.listTasks",
  )(
    function* (input) {
      const environmentId = yield* projectMemory.resolveEnvironmentId(input?.environmentId);
      const rows = yield* sql<CaptureQueueRow>`
          SELECT *
          FROM project_memory_capture_queue
          WHERE environment_id = ${environmentId}
            ${input?.projectId === undefined ? sql`` : sql`AND project_id = ${input.projectId}`}
            ${input?.threadId === undefined ? sql`` : sql`AND thread_id = ${input.threadId}`}
            ${input?.status === undefined ? sql`` : sql`AND status = ${input.status}`}
          ORDER BY created_at ASC, task_id ASC
        `.pipe(NodeSqliteClient.readOnly);
      return rows.map(rowToTask);
    },
    (effect) => effect.pipe(Effect.mapError(mapWorkerError("list-tasks"))),
  );

  return ProjectMemoryCaptureWorker.of({
    awaitWork: signal.awaitAvailable,
    notifyAvailable: signal.notifyAvailable,
    reconcileAfterProcessLoss,
    runOnce,
    nextClaimableAt,
    drain,
    getTask,
    listTasks,
  });
});

export const layerWithOptions = (options: ProjectMemoryCaptureWorkerOptions = {}) =>
  Layer.effect(ProjectMemoryCaptureWorker, makeWithOptions(options));

export const layer = layerWithOptions();

export interface ProjectMemoryCaptureDaemonOptions {
  readonly concurrency?: number;
  readonly livenessPollIntervalMs?: number;
}

export const runDaemonWithOptions = (options: ProjectMemoryCaptureDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* ProjectMemoryCaptureWorker;
      const requestedConcurrency = options.concurrency ?? DEFAULT_CAPTURE_CONCURRENCY;
      const concurrency = Number.isFinite(requestedConcurrency)
        ? Math.max(1, Math.floor(requestedConcurrency))
        : DEFAULT_CAPTURE_CONCURRENCY;
      const requestedLivenessMs =
        options.livenessPollIntervalMs ?? DEFAULT_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessMs)
        ? Math.max(1, Math.floor(requestedLivenessMs))
        : DEFAULT_LIVENESS_POLL_INTERVAL_MS;

      yield* worker.reconcileAfterProcessLoss.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile project memory capture queue on startup", cause),
        ),
      );

      const runSlot = Effect.gen(function* () {
        while (true) {
          const outcome = yield* worker.runOnce.pipe(
            Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("Project memory capture worker slot failed", cause).pipe(
                  Effect.as("failed" as const),
                ),
            ),
          );
          if (outcome === "worked") {
            yield* Effect.yieldNow;
            continue;
          }
          if (outcome === "failed") {
            yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
            continue;
          }

          const nextClaimableAt = yield* worker.nextClaimableAt.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to read next project memory capture deadline", cause).pipe(
                Effect.as(Option.none<DateTime.Utc>()),
              ),
            ),
          );
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const sleepMs = Option.match(nextClaimableAt, {
            onNone: () => livenessPollIntervalMs,
            onSome: (availableAt) => {
              const untilAvailable = DateTime.toEpochMillis(availableAt) - nowMs;
              return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
            },
          });
          yield* Effect.raceFirst(
            worker.awaitWork.pipe(Effect.as("notified" as const)),
            Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
          );
        }
      });

      return yield* Effect.all(
        Array.from({ length: concurrency }, () => runSlot),
        { concurrency: "unbounded", discard: true },
      );
    }),
  );

const layerDaemonWithOptions = (options: ProjectMemoryCaptureDaemonOptions = {}) =>
  Layer.effectDiscard(forkParked(runDaemonWithOptions(options)));

export const layerDaemon = layerDaemonWithOptions();
