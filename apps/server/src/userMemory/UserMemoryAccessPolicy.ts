import {
  DEFAULT_USER_MEMORY_MODE,
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestrationV2LinkOrigin,
  ProjectId,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryAccessSummary,
  ProviderInstanceId,
  RunId,
  ThreadId,
  UserMemoryError,
  type UserMemoryMode,
  linkOriginIsFenced,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_LOCAL_ENVIRONMENT_ID = "environment:local" as EnvironmentId;
const MAX_ANCESTRY_DEPTH = 64;
const MAX_WORKFLOW_ANCESTRY_DEPTH = 32;
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const isUserMemoryError = Schema.is(UserMemoryError);

export type UserMemoryAccessOperation = "snapshot_inject" | "mcp_read" | "mcp_write";
export type UserMemoryAccessRoute = "ws" | "mcp" | "internal" | "guest_http" | "webhook";

export interface EvaluateUserMemoryAccessInput {
  readonly operation: UserMemoryAccessOperation;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly route?: UserMemoryAccessRoute | undefined;
  readonly isExternalMcpClient?: boolean | undefined;
  readonly callerReadOnly?: boolean | undefined;
  readonly isWebhookMessage?: boolean | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly guestSender?: boolean | undefined;
}

export interface UserMemoryAccessEvaluation {
  readonly access: ProjectMemoryAccessSummary;
  readonly environmentId: EnvironmentId;
  readonly mode: UserMemoryMode | null;
  readonly threadId: ThreadId | null;
  readonly originProjectId: ProjectId | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly activeRunId: RunId | null;
}

export interface AuthorizeMcpUserMemoryCallInput {
  readonly operation: "mcp_read" | "mcp_write";
  readonly environmentId?: EnvironmentId | undefined;
}

export interface AuthorizedMcpUserMemoryCaller {
  readonly environmentId: EnvironmentId;
  readonly originProjectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providerDriver: string | null;
  readonly mode: UserMemoryMode;
}

interface ThreadPayloadShape {
  readonly guestShare?: unknown;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | null;
  readonly workflowRun?: { readonly runId?: string } | null;
  readonly handoff?: { readonly state?: string } | null;
  readonly lineage?: {
    readonly parentThreadId?: string | null;
    readonly rootThreadId?: string | null;
  } | null;
  readonly forkedFrom?: { readonly threadId?: string | null } | null;
}

interface ThreadDbRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly defaultProvider: string;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly providerInstanceId: string | null;
  readonly payloadJson: string;
}

interface RunDbRow {
  readonly runId: string;
  readonly status: string;
  readonly provider: string;
}

function parseThreadPayload(raw: string): ThreadPayloadShape {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as ThreadPayloadShape;
    }
  } catch {
    // Treat malformed JSON conservatively.
  }
  return {};
}

function collectParentThreadIds(payload: ThreadPayloadShape): ReadonlyArray<ThreadId> {
  const parents: ThreadId[] = [];
  const seen = new Set<string>();
  const push = (candidate: unknown) => {
    if (typeof candidate !== "string" || candidate.length === 0 || seen.has(candidate)) return;
    seen.add(candidate);
    parents.push(ThreadId.make(candidate));
  };
  push(payload.lineage?.parentThreadId);
  push(payload.forkedFrom?.threadId);
  push(payload.lineage?.rootThreadId);
  return parents;
}

function denialMessage(reason: ProjectMemoryAccessDenialReason): string {
  switch (reason) {
    case "mode_off":
      return "User memory is disabled for this environment.";
    case "mode_read_only":
      return "User memory is read-only for this environment.";
    case "guest_share":
      return "User memory is isolated from guest-shared threads and their descendants.";
    case "external_webhook":
      return "User memory is isolated from external webhook tasks and workflows.";
    case "link_origin":
      return "User memory is isolated from link-origin fenced tasks.";
    case "scratch_project":
      return "User memory is available for scratch workspaces.";
    case "unknown_project":
      return "User memory thread attribution is unknown or unavailable.";
    case "remote_environment":
      return "User memory is restricted to the local authorized environment.";
    case "unauthorized_route":
      return "User memory access is not allowed from this route or external client.";
    case "insufficient_scope":
      return "Caller lacks permission for this user memory operation.";
  }
}

function routePermitsOperation(
  route: UserMemoryAccessRoute | undefined,
  isExternalMcpClient: boolean | undefined,
): boolean {
  if (isExternalMcpClient === true) return false;
  if (route === "guest_http" || route === "webhook") return false;
  return route === undefined || route === "internal" || route === "mcp";
}

export class UserMemoryAccessPolicy extends Context.Service<
  UserMemoryAccessPolicy,
  {
    readonly resolveEnvironmentId: (
      explicit?: EnvironmentId,
    ) => Effect.Effect<EnvironmentId, UserMemoryError>;
    readonly evaluateAccess: (
      input: EvaluateUserMemoryAccessInput,
    ) => Effect.Effect<UserMemoryAccessEvaluation, UserMemoryError>;
    readonly authorizeMcpToolCall: (
      input: AuthorizeMcpUserMemoryCallInput,
    ) => Effect.Effect<AuthorizedMcpUserMemoryCaller, OrchestratorMcpFailure>;
  }
>()("t3/userMemory/UserMemoryAccessPolicy") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const environmentIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );

  const mapStorageError =
    (message: string) =>
    (cause: unknown): UserMemoryError =>
      isUserMemoryError(cause)
        ? cause
        : new UserMemoryError({
            code: "storage_error",
            message,
          });

  const resolveLocalEnvironmentId: UserMemoryAccessPolicy["Service"]["resolveEnvironmentId"] =
    Effect.fn("UserMemoryAccessPolicy.resolveEnvironmentId")(function* (explicit?: EnvironmentId) {
      if (explicit !== undefined) return explicit;
      if (environmentIdentity !== undefined) {
        return yield* environmentIdentity.getEnvironmentId;
      }
      const exists = yield* fileSystem
        .exists(serverConfig.environmentIdPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        const raw = yield* fileSystem.readFileString(serverConfig.environmentIdPath).pipe(
          Effect.map((value) => value.trim()),
          Effect.orElseSucceed(() => ""),
        );
        if (raw.length > 0) return raw as EnvironmentId;
      }
      return DEFAULT_LOCAL_ENVIRONMENT_ID;
    });

  const readThreadRow = (threadId: ThreadId) =>
    sql<ThreadDbRow>`
      SELECT
        thread_id AS "threadId",
        project_id AS "projectId",
        default_provider AS "defaultProvider",
        archived_at AS "archivedAt",
        deleted_at AS "deletedAt",
        provider_instance_id AS "providerInstanceId",
        payload_json AS "payloadJson"
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0] ?? null));

  const readLatestActiveRun = (threadId: ThreadId) =>
    sql<RunDbRow>`
      SELECT
        run_id AS "runId",
        status,
        provider
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND status IN ('preparing', 'starting', 'running', 'waiting')
      ORDER BY ordinal DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) => {
        const row = rows[0];
        if (row === undefined || !ACTIVE_RUN_STATUSES.has(row.status)) return null;
        return row;
      }),
    );

  const hasWorkflowWebhookInChain = Effect.fnUntraced(function* (
    threadId: ThreadId,
    initialRunId: string | undefined,
  ) {
    const queue: string[] = [];
    const seen = new Set<string>();
    if (typeof initialRunId === "string" && initialRunId.length > 0) {
      queue.push(initialRunId);
    }
    const stepRows = yield* sql<{ readonly runId: string }>`
      SELECT DISTINCT run_id AS "runId"
      FROM workflow_steps
      WHERE thread_id = ${threadId}
    `;
    for (const row of stepRows) {
      if (row.runId.length > 0) queue.push(row.runId);
    }

    while (queue.length > 0 && seen.size < MAX_WORKFLOW_ANCESTRY_DEPTH) {
      const runId = queue.shift()!;
      if (seen.has(runId)) continue;
      seen.add(runId);
      const rows = yield* sql<{
        readonly idempotencyKey: string;
        readonly parentRunId: string | null;
      }>`
        SELECT
          idempotency_key AS "idempotencyKey",
          parent_run_id AS "parentRunId"
        FROM workflow_runs
        WHERE run_id = ${runId}
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) continue;
      if (row.idempotencyKey.startsWith("hook:")) return true;
      if (row.parentRunId !== null && row.parentRunId.length > 0 && !seen.has(row.parentRunId)) {
        queue.push(row.parentRunId);
      }
    }
    return false;
  });

  const hasWebhookTaskId = Effect.fnUntraced(function* (taskId: string) {
    const rows = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found
      FROM scheduled_tasks
      WHERE task_id = ${taskId}
        AND json_extract(schedule_json, '$.type') = 'webhook'
      LIMIT 1
    `;
    return rows.length > 0;
  });

  const detectThreadIsolationReason = Effect.fnUntraced(function* (
    rootThreadId: ThreadId,
    rootRow: ThreadDbRow,
    input: Pick<
      EvaluateUserMemoryAccessInput,
      "guestSender" | "isWebhookMessage" | "scheduledTaskId"
    >,
  ) {
    if (input.guestSender === true) return "guest_share" as const;
    if (input.isWebhookMessage === true) return "external_webhook" as const;
    if (
      input.scheduledTaskId !== undefined &&
      input.scheduledTaskId.length > 0 &&
      (yield* hasWebhookTaskId(input.scheduledTaskId))
    ) {
      return "external_webhook" as const;
    }

    const queue: Array<{ readonly threadId: ThreadId; readonly prefetched?: ThreadDbRow }> = [
      { threadId: rootThreadId, prefetched: rootRow },
    ];
    const visited = new Set<string>();
    let detectedWebhook = false;
    let detectedLinkOrigin = false;
    let detectedDeparted = false;

    while (queue.length > 0 && visited.size < MAX_ANCESTRY_DEPTH) {
      const next = queue.shift()!;
      if (visited.has(next.threadId)) continue;
      visited.add(next.threadId);

      const row = next.prefetched ?? (yield* readThreadRow(next.threadId));
      if (row === null) continue;
      const payload = parseThreadPayload(row.payloadJson);

      if (payload.guestShare !== null && payload.guestShare !== undefined) {
        return "guest_share" as const;
      }
      const guestEvents = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${next.threadId}
          AND event_type = 'thread.guest-share-updated'
        LIMIT 1
      `;
      if (guestEvents.length > 0) return "guest_share" as const;

      const guestMessages = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${next.threadId}
          AND json_extract(payload_json, '$.context.guest') IS NOT NULL
        LIMIT 1
      `;
      if (guestMessages.length > 0) return "guest_share" as const;

      if (!detectedWebhook) {
        const webhookTasks = yield* sql<{ readonly found: number }>`
          SELECT 1 AS found
          FROM scheduled_tasks
          WHERE thread_id = ${next.threadId}
            AND json_extract(schedule_json, '$.type') = 'webhook'
          LIMIT 1
        `;
        const webhookMessages =
          webhookTasks.length > 0
            ? webhookTasks
            : yield* sql<{ readonly found: number }>`
                SELECT 1 AS found
                FROM orchestration_v2_projection_messages AS m
                WHERE m.thread_id = ${next.threadId}
                  AND (
                    m.message_id LIKE 'scheduled-task-message:%:webhook:%'
                    OR EXISTS (
                      SELECT 1
                      FROM scheduled_tasks AS t
                      WHERE t.task_id = json_extract(m.payload_json, '$.scheduledTaskId')
                        AND json_extract(t.schedule_json, '$.type') = 'webhook'
                    )
                  )
                LIMIT 1
              `;
        if (
          webhookTasks.length > 0 ||
          webhookMessages.length > 0 ||
          (yield* hasWorkflowWebhookInChain(next.threadId, payload.workflowRun?.runId))
        ) {
          detectedWebhook = true;
        }
      }

      if (
        !detectedLinkOrigin &&
        payload.linkOrigin != null &&
        linkOriginIsFenced(payload.linkOrigin)
      ) {
        detectedLinkOrigin = true;
      }

      if (
        !detectedDeparted &&
        next.threadId === rootThreadId &&
        payload.handoff?.state === "departed"
      ) {
        detectedDeparted = true;
      }

      for (const parentId of collectParentThreadIds(payload)) {
        if (!visited.has(parentId)) {
          queue.push({ threadId: parentId });
        }
      }
    }

    if (detectedWebhook) return "external_webhook" as const;
    if (detectedLinkOrigin) return "link_origin" as const;
    if (detectedDeparted) return "remote_environment" as const;
    return null;
  });

  const evaluateAccess: UserMemoryAccessPolicy["Service"]["evaluateAccess"] = Effect.fn(
    "UserMemoryAccessPolicy.evaluateAccess",
  )(function* (input) {
    const localEnvironmentId = yield* resolveLocalEnvironmentId();
    const deny = (
      reason: ProjectMemoryAccessDenialReason,
      extra?: {
        readonly mode?: UserMemoryMode | null;
        readonly threadId?: ThreadId | null;
        readonly originProjectId?: ProjectId | null;
        readonly providerInstanceId?: ProviderInstanceId | null;
        readonly activeRunId?: RunId | null;
      },
    ): UserMemoryAccessEvaluation => ({
      access: { decision: "blocked", reason },
      environmentId: input.environmentId ?? localEnvironmentId,
      mode: extra?.mode ?? null,
      threadId: extra?.threadId ?? input.threadId ?? null,
      originProjectId: extra?.originProjectId ?? null,
      providerInstanceId: extra?.providerInstanceId ?? null,
      activeRunId: extra?.activeRunId ?? null,
    });

    if (!routePermitsOperation(input.route, input.isExternalMcpClient)) {
      return deny("unauthorized_route");
    }
    if (input.environmentId !== undefined && input.environmentId !== localEnvironmentId) {
      return deny("remote_environment");
    }
    if (input.operation === "mcp_write" && input.callerReadOnly === true) {
      return deny("insufficient_scope");
    }

    return yield* Effect.gen(function* () {
      let threadRow: ThreadDbRow | null = null;
      let activeRun: RunDbRow | null = null;
      if (input.threadId !== undefined) {
        threadRow = yield* readThreadRow(input.threadId);
        if (threadRow === null || threadRow.deletedAt !== null) {
          return deny("unknown_project", { threadId: input.threadId });
        }
        activeRun = yield* readLatestActiveRun(input.threadId);
      }

      const threadMeta = {
        threadId: input.threadId ?? null,
        originProjectId:
          threadRow === null || threadRow.projectId.length === 0
            ? null
            : ProjectId.make(threadRow.projectId),
        providerInstanceId:
          threadRow?.providerInstanceId == null
            ? null
            : ProviderInstanceId.make(threadRow.providerInstanceId),
        activeRunId: activeRun === null ? null : RunId.make(activeRun.runId),
      };

      // Note: Scratch ('No project') workspaces are intentionally ALLOWED for User Memory.
      if (input.threadId !== undefined && threadRow !== null) {
        const isolationReason = yield* detectThreadIsolationReason(
          input.threadId,
          threadRow,
          input,
        );
        if (isolationReason !== null) {
          return deny(isolationReason, threadMeta);
        }
      }

      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(mapStorageError("Failed to read user memory settings.")),
      );
      const mode: UserMemoryMode = settings.userMemoryMode ?? DEFAULT_USER_MEMORY_MODE;
      if (mode === "off") {
        return deny("mode_off", { ...threadMeta, mode });
      }
      if (input.operation === "mcp_write" && mode !== "auto") {
        return deny("mode_read_only", { ...threadMeta, mode });
      }

      return {
        access: { decision: "allowed", reason: null },
        environmentId: localEnvironmentId,
        mode,
        ...threadMeta,
      } satisfies UserMemoryAccessEvaluation;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("Failed to evaluate user memory policy.")),
    );
  });

  const authorizeMcpToolCall: UserMemoryAccessPolicy["Service"]["authorizeMcpToolCall"] = Effect.fn(
    "UserMemoryAccessPolicy.authorizeMcpToolCall",
  )(function* (input) {
    const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scopeOption)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "User memory MCP tools require an authenticated thread invocation context.",
      });
    }
    const scope = scopeOption.value;
    if (scope.thread === undefined || scope.client !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "User memory MCP tools are only available to authorized local T3 threads.",
      });
    }

    const localEnvironmentId = yield* resolveLocalEnvironmentId().pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Failed to resolve local environment identity.",
          }),
      ),
    );
    if (
      scope.environmentId !== localEnvironmentId ||
      (input.environmentId !== undefined && input.environmentId !== localEnvironmentId)
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: denialMessage("remote_environment"),
      });
    }

    const evaluation = yield* evaluateAccess({
      operation: input.operation,
      environmentId: localEnvironmentId,
      threadId: scope.thread.threadId,
      route: "mcp",
      isExternalMcpClient: false,
      callerReadOnly: false,
    }).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: error.message,
          }),
      ),
    );

    if (evaluation.access.decision === "blocked") {
      const reason = evaluation.access.reason ?? "unknown_project";
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: denialMessage(reason),
      });
    }

    const threadRow = yield* readThreadRow(scope.thread.threadId).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Failed to resolve calling thread attribution.",
          }),
      ),
    );
    if (threadRow === null || threadRow.deletedAt !== null || threadRow.archivedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The calling thread is unavailable or archived.",
      });
    }
    if (threadRow.providerInstanceId !== scope.thread.providerInstanceId) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "The calling provider no longer owns this thread.",
      });
    }

    return {
      environmentId: evaluation.environmentId,
      originProjectId: evaluation.originProjectId,
      threadId: scope.thread.threadId,
      runId: evaluation.activeRunId,
      providerInstanceId: evaluation.providerInstanceId,
      providerDriver: threadRow.defaultProvider,
      mode: evaluation.mode ?? "off",
    } satisfies AuthorizedMcpUserMemoryCaller;
  });

  return UserMemoryAccessPolicy.of({
    resolveEnvironmentId: resolveLocalEnvironmentId,
    evaluateAccess,
    authorizeMcpToolCall,
  });
});

export const layer = Layer.effect(UserMemoryAccessPolicy, make);
