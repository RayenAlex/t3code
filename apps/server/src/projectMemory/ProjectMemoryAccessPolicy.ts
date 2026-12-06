import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestrationV2LinkOrigin,
  ProjectId,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryAccessSummary,
  ProjectMemoryError,
  type ProjectMemoryMode,
  ProviderInstanceId,
  RunId,
  ThreadId,
  linkOriginIsFenced,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectMemoryMode } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_LOCAL_ENVIRONMENT_ID = "environment:local" as EnvironmentId;
const MAX_ANCESTRY_DEPTH = 64;
const MAX_WORKFLOW_ANCESTRY_DEPTH = 32;

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const isProjectMemoryError = Schema.is(ProjectMemoryError);

export type ProjectMemoryAccessOperation =
  | "snapshot_inject"
  | "rpc_read"
  | "rpc_manage"
  | "write"
  | "mcp_read"
  | "mcp_write";

export type ProjectMemoryAccessRoute = "ws" | "mcp" | "internal" | "guest_http" | "webhook";

export interface ProjectMemoryResolvedThreadAttribution {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly deletedAt: string | null;
  readonly archivedAt: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly defaultProvider: string;
  readonly activeRunId: RunId | null;
}

export interface ProjectMemoryAccessEvaluation {
  readonly access: ProjectMemoryAccessSummary;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly mode: ProjectMemoryMode | null;
  readonly threadId: ThreadId | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly activeRunId: RunId | null;
}

export interface EvaluateProjectMemoryAccessInput {
  readonly operation: ProjectMemoryAccessOperation;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly route?: ProjectMemoryAccessRoute | undefined;
  readonly callerScopes?: ReadonlySet<string> | undefined;
  readonly requiredScope?: string | undefined;
  readonly isExternalMcpClient?: boolean | undefined;
  readonly callerReadOnly?: boolean | undefined;
  readonly isWebhookMessage?: boolean | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly guestSender?: boolean | undefined;
}

export interface AuthorizeMcpProjectMemoryCallInput {
  readonly operation: "mcp_read" | "mcp_write";
  readonly projectId?: ProjectId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

export interface AuthorizedMcpProjectMemoryCaller {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providerDriver: string | null;
  readonly mode: ProjectMemoryMode;
}

interface ThreadPayloadShape {
  readonly guestShare?: unknown;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | null;
  readonly workflowRun?: { readonly runId?: string; readonly environmentId?: string } | null;
  readonly handoff?: { readonly state?: string } | null;
  readonly lineage?: {
    readonly parentThreadId?: string | null;
    readonly rootThreadId?: string | null;
    readonly relationshipToParent?: string | null;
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

interface ProjectDbRow {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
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
    // Corrupted payloads stay treated conservatively by callers inspecting fields.
  }
  return {};
}

function blockedSummary(reason: ProjectMemoryAccessDenialReason): ProjectMemoryAccessSummary {
  return { decision: "blocked", reason };
}

function allowedSummary(): ProjectMemoryAccessSummary {
  return { decision: "allowed", reason: null };
}

function denialMessage(reason: ProjectMemoryAccessDenialReason): string {
  switch (reason) {
    case "mode_off":
      return "Project memory is disabled for this project.";
    case "mode_read_only":
      return "Project memory is read-only for this project.";
    case "guest_share":
      return "Project memory is isolated from guest-shared threads and their descendants.";
    case "external_webhook":
      return "Project memory is isolated from external webhook tasks and workflows.";
    case "link_origin":
      return "Project memory is isolated from link-origin fenced tasks.";
    case "scratch_project":
      return "Project memory is not available for Scratch ('No project') workspaces.";
    case "unknown_project":
      return "Project memory target project or thread attribution is unknown or unavailable.";
    case "remote_environment":
      return "Project memory is restricted to the local authorized environment.";
    case "unauthorized_route":
      return "Project memory access is not allowed from this route or external client.";
    case "insufficient_scope":
      return "Caller lacks the required permission scope for this project memory operation.";
  }
}

function routePermitsOperation(
  operation: ProjectMemoryAccessOperation,
  route: ProjectMemoryAccessRoute | undefined,
  isExternalMcpClient: boolean | undefined,
): boolean {
  if (isExternalMcpClient === true) return false;
  if (route === "guest_http" || route === "webhook") return false;
  if (route === undefined || route === "internal") return true;
  if (operation === "rpc_read" || operation === "rpc_manage") return route === "ws";
  return route === "mcp";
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

export class ProjectMemoryAccessPolicy extends Context.Service<
  ProjectMemoryAccessPolicy,
  {
    readonly resolveEnvironmentId: (
      explicit?: EnvironmentId,
    ) => Effect.Effect<EnvironmentId, ProjectMemoryError>;
    readonly resolveThreadEffectiveProject: (
      threadId: ThreadId,
    ) => Effect.Effect<ProjectMemoryResolvedThreadAttribution | null, ProjectMemoryError>;
    readonly evaluateAccess: (
      input: EvaluateProjectMemoryAccessInput,
    ) => Effect.Effect<ProjectMemoryAccessEvaluation, ProjectMemoryError>;
    readonly assertAccess: (
      input: EvaluateProjectMemoryAccessInput,
    ) => Effect.Effect<ProjectMemoryAccessEvaluation, ProjectMemoryError>;
    readonly assertSafeForGuestShare: (
      threadId: ThreadId,
    ) => Effect.Effect<void, ProjectMemoryError>;
    readonly authorizeMcpToolCall: (
      input: AuthorizeMcpProjectMemoryCallInput,
    ) => Effect.Effect<AuthorizedMcpProjectMemoryCaller, OrchestratorMcpFailure>;
  }
>()("t3/projectMemory/ProjectMemoryAccessPolicy") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environmentIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );
  const managedFolders = Option.getOrUndefined(
    yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders),
  );

  const mapStorageError =
    (projectId: ProjectId | undefined, message: string) =>
    (cause: unknown): ProjectMemoryError =>
      isProjectMemoryError(cause)
        ? cause
        : new ProjectMemoryError({
            code: "storage_error",
            message,
            ...(projectId === undefined ? {} : { projectId }),
          });

  const resolveLocalEnvironmentId: ProjectMemoryAccessPolicy["Service"]["resolveEnvironmentId"] =
    Effect.fn("ProjectMemoryAccessPolicy.resolveEnvironmentId")(function* (
      explicit?: EnvironmentId,
    ) {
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

  const readProjectRow = (projectId: ProjectId) =>
    sql<ProjectDbRow>`
      SELECT
        project_id AS "projectId",
        workspace_root AS "workspaceRoot",
        archived_at AS "archivedAt",
        deleted_at AS "deletedAt"
      FROM projection_projects
      WHERE project_id = ${projectId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0] ?? null));

  const isScratchWorkspace = Effect.fnUntraced(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (managedFolders !== undefined) {
      const flagged = yield* managedFolders
        .isScratchProject(projectId)
        .pipe(Effect.orElseSucceed(() => false));
      if (flagged) return true;
    }
    const expectedScratch = scratchFolderRoot(serverConfig.baseDir, path);
    if (path.resolve(workspaceRoot) === expectedScratch) return true;
    const realWorkspace = yield* fileSystem.realPath(workspaceRoot).pipe(Effect.option);
    const realScratch = yield* fileSystem.realPath(expectedScratch).pipe(Effect.option);
    return (
      Option.isSome(realWorkspace) &&
      Option.isSome(realScratch) &&
      realWorkspace.value === realScratch.value
    );
  });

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
      EvaluateProjectMemoryAccessInput,
      "guestSender" | "isWebhookMessage" | "scheduledTaskId"
    >,
  ) {
    if (input.guestSender === true) return "guest_share";
    if (input.isWebhookMessage === true) return "external_webhook";
    if (
      input.scheduledTaskId !== undefined &&
      input.scheduledTaskId.length > 0 &&
      (yield* hasWebhookTaskId(input.scheduledTaskId))
    ) {
      return "external_webhook";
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
        return "guest_share";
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
      if (guestEvents.length > 0) return "guest_share";

      const guestMessages = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${next.threadId}
          AND json_extract(payload_json, '$.context.guest') IS NOT NULL
        LIMIT 1
      `;
      if (guestMessages.length > 0) return "guest_share";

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

    if (detectedWebhook) return "external_webhook";
    if (detectedLinkOrigin) return "link_origin";
    if (detectedDeparted) return "remote_environment";
    return null;
  });

  const collectThreadAncestry = Effect.fnUntraced(function* (rootThreadId: ThreadId) {
    const queue: ThreadId[] = [rootThreadId];
    const visited = new Set<ThreadId>();
    let rootProjectId: ProjectId | undefined;

    while (queue.length > 0 && visited.size < MAX_ANCESTRY_DEPTH) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const row = yield* readThreadRow(current);
      if (row === null) continue;
      if (current === rootThreadId) {
        rootProjectId = ProjectId.make(row.projectId);
      }
      const payload = parseThreadPayload(row.payloadJson);
      for (const parentId of collectParentThreadIds(payload)) {
        if (!visited.has(parentId)) {
          queue.push(parentId);
        }
      }
    }

    return { threadIds: [...visited], rootProjectId };
  });

  const resolveThreadEffectiveProject: ProjectMemoryAccessPolicy["Service"]["resolveThreadEffectiveProject"] =
    Effect.fn("ProjectMemoryAccessPolicy.resolveThreadEffectiveProject")(function* (
      threadId: ThreadId,
    ) {
      return yield* Effect.gen(function* () {
        const row = yield* readThreadRow(threadId);
        if (row === null) return null;
        const activeRun = yield* readLatestActiveRun(threadId);
        return {
          threadId,
          projectId: ProjectId.make(row.projectId),
          deletedAt: row.deletedAt,
          archivedAt: row.archivedAt,
          providerInstanceId:
            row.providerInstanceId === null
              ? null
              : ProviderInstanceId.make(row.providerInstanceId),
          defaultProvider: row.defaultProvider,
          activeRunId: activeRun === null ? null : RunId.make(activeRun.runId),
        } satisfies ProjectMemoryResolvedThreadAttribution;
      }).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          mapStorageError(undefined, "Failed to resolve thread project attribution."),
        ),
      );
    });

  const evaluateAccess: ProjectMemoryAccessPolicy["Service"]["evaluateAccess"] = Effect.fn(
    "ProjectMemoryAccessPolicy.evaluateAccess",
  )(function* (input) {
    const localEnvironmentId = yield* resolveLocalEnvironmentId();
    const deny = (
      reason: ProjectMemoryAccessDenialReason,
      extra?: {
        readonly projectId?: ProjectId | null;
        readonly mode?: ProjectMemoryMode | null;
        readonly threadId?: ThreadId | null;
        readonly providerInstanceId?: ProviderInstanceId | null;
        readonly activeRunId?: RunId | null;
      },
    ): ProjectMemoryAccessEvaluation => ({
      access: blockedSummary(reason),
      environmentId: input.environmentId ?? localEnvironmentId,
      projectId: extra?.projectId ?? input.projectId ?? null,
      mode: extra?.mode ?? null,
      threadId: extra?.threadId ?? input.threadId ?? null,
      providerInstanceId: extra?.providerInstanceId ?? null,
      activeRunId: extra?.activeRunId ?? null,
    });

    if (!routePermitsOperation(input.operation, input.route, input.isExternalMcpClient)) {
      return deny("unauthorized_route");
    }

    if (input.environmentId !== undefined && input.environmentId !== localEnvironmentId) {
      return deny("remote_environment");
    }

    if (
      (input.requiredScope !== undefined &&
        input.callerScopes !== undefined &&
        !input.callerScopes.has(input.requiredScope)) ||
      (input.operation === "mcp_write" && input.callerReadOnly === true)
    ) {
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
        const liveThreadProjectId = ProjectId.make(threadRow.projectId);
        if (input.projectId !== undefined && input.projectId !== liveThreadProjectId) {
          return deny("unknown_project", {
            projectId: liveThreadProjectId,
            threadId: input.threadId,
          });
        }
      }

      const effectiveProjectId =
        threadRow !== null
          ? ProjectId.make(threadRow.projectId)
          : input.projectId !== undefined
            ? input.projectId
            : null;
      if (effectiveProjectId === null) {
        return deny("unknown_project");
      }

      const threadMeta = {
        projectId: effectiveProjectId,
        threadId: input.threadId ?? null,
        providerInstanceId:
          threadRow?.providerInstanceId == null
            ? null
            : ProviderInstanceId.make(threadRow.providerInstanceId),
        activeRunId: activeRun === null ? null : RunId.make(activeRun.runId),
      };

      const projectRow = yield* readProjectRow(effectiveProjectId);
      if (projectRow === null || projectRow.deletedAt !== null || projectRow.archivedAt !== null) {
        if (managedFolders !== undefined) {
          const flagged = yield* managedFolders
            .isScratchProject(effectiveProjectId)
            .pipe(Effect.orElseSucceed(() => false));
          if (flagged && (projectRow === null || projectRow.deletedAt === null)) {
            return deny("scratch_project", threadMeta);
          }
        }
        return deny("unknown_project", threadMeta);
      }

      if (yield* isScratchWorkspace(effectiveProjectId, projectRow.workspaceRoot)) {
        return deny("scratch_project", threadMeta);
      }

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
        Effect.mapError(
          mapStorageError(effectiveProjectId, "Failed to read project memory settings."),
        ),
      );
      const { mode } = resolveProjectMemoryMode(settings, effectiveProjectId);

      if (input.operation !== "rpc_manage") {
        if (mode === "off") {
          return deny("mode_off", { ...threadMeta, mode });
        }
        if ((input.operation === "write" || input.operation === "mcp_write") && mode !== "auto") {
          return deny("mode_read_only", { ...threadMeta, mode });
        }
      }

      return {
        access: allowedSummary(),
        environmentId: localEnvironmentId,
        ...threadMeta,
        mode,
      } satisfies ProjectMemoryAccessEvaluation;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        mapStorageError(input.projectId, "Failed to evaluate project memory policy."),
      ),
    );
  });

  const assertAccess: ProjectMemoryAccessPolicy["Service"]["assertAccess"] = Effect.fn(
    "ProjectMemoryAccessPolicy.assertAccess",
  )(function* (input) {
    const evaluation = yield* evaluateAccess(input);
    if (evaluation.access.decision === "blocked") {
      const reason = evaluation.access.reason ?? "unknown_project";
      return yield* new ProjectMemoryError({
        code:
          reason === "mode_off" || reason === "mode_read_only" ? "mode_disabled" : "access_denied",
        message: denialMessage(reason),
        ...(evaluation.projectId === null ? {} : { projectId: evaluation.projectId }),
        denialReason: reason,
      });
    }
    return evaluation;
  });

  const assertSafeForGuestShare: ProjectMemoryAccessPolicy["Service"]["assertSafeForGuestShare"] =
    Effect.fn("ProjectMemoryAccessPolicy.assertSafeForGuestShare")(function* (threadId) {
      yield* Effect.gen(function* () {
        const { threadIds, rootProjectId } = yield* collectThreadAncestry(threadId);
        for (const candidateId of threadIds) {
          const snapshotRows = yield* sql<{ readonly found: number }>`
            SELECT 1 AS found
            FROM project_memory_frozen_snapshots
            WHERE thread_id = ${candidateId}
              AND entry_count > 0
              AND (delivery_state <> 'dropped' OR last_delivered_at IS NOT NULL)
            LIMIT 1
          `;
          if (snapshotRows.length > 0) {
            return yield* new ProjectMemoryError({
              code: "access_denied",
              message: "Threads whose history contains project memory cannot be guest-shared.",
              ...(rootProjectId === undefined ? {} : { projectId: rootProjectId }),
              denialReason: "guest_share",
            });
          }

          const noteRows = yield* sql<{ readonly found: number }>`
            SELECT 1 AS found
            FROM project_memory_notes
            WHERE thread_id = ${candidateId}
            LIMIT 1
          `;
          if (noteRows.length > 0) {
            return yield* new ProjectMemoryError({
              code: "access_denied",
              message: "Threads whose history contains project memory cannot be guest-shared.",
              ...(rootProjectId === undefined ? {} : { projectId: rootProjectId }),
              denialReason: "guest_share",
            });
          }

          const toolRows = yield* sql<{ readonly found: number }>`
            SELECT 1 AS found
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${candidateId}
              AND type = 'dynamic_tool'
              AND (
                json_extract(payload_json, '$.toolName') LIKE '%t3_project_memory_%'
                OR json_extract(payload_json, '$.input.name') LIKE '%t3_project_memory_%'
              )
            LIMIT 1
          `;
          if (toolRows.length > 0) {
            return yield* new ProjectMemoryError({
              code: "access_denied",
              message: "Threads whose history contains project memory cannot be guest-shared.",
              ...(rootProjectId === undefined ? {} : { projectId: rootProjectId }),
              denialReason: "guest_share",
            });
          }
        }
      }).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          mapStorageError(undefined, "Failed to validate thread project memory history boundary."),
        ),
      );
    });

  const authorizeMcpToolCall: ProjectMemoryAccessPolicy["Service"]["authorizeMcpToolCall"] =
    Effect.fn("ProjectMemoryAccessPolicy.authorizeMcpToolCall")(function* (input) {
      const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      if (Option.isNone(scopeOption)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Project memory MCP tools require an authenticated thread invocation context.",
        });
      }
      const scope = scopeOption.value;
      if (scope.thread === undefined || scope.client !== undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Project memory MCP tools are only available to authorized local T3 threads.",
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
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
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

      if (evaluation.access.decision === "blocked" || evaluation.projectId === null) {
        const reason = evaluation.access.reason ?? "unknown_project";
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: denialMessage(reason),
        });
      }

      const attribution = yield* resolveThreadEffectiveProject(scope.thread.threadId).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Failed to resolve calling thread project attribution.",
            }),
        ),
      );
      if (
        attribution === null ||
        attribution.deletedAt !== null ||
        attribution.archivedAt !== null
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The calling thread is unavailable or archived.",
        });
      }

      if (attribution.providerInstanceId !== scope.thread.providerInstanceId) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "The calling provider no longer owns this thread.",
        });
      }

      return {
        environmentId: evaluation.environmentId,
        projectId: evaluation.projectId,
        threadId: scope.thread.threadId,
        runId: attribution.activeRunId,
        providerInstanceId: attribution.providerInstanceId,
        providerDriver: attribution.defaultProvider,
        mode: evaluation.mode ?? "off",
      } satisfies AuthorizedMcpProjectMemoryCaller;
    });

  return ProjectMemoryAccessPolicy.of({
    resolveEnvironmentId: resolveLocalEnvironmentId,
    resolveThreadEffectiveProject,
    evaluateAccess,
    assertAccess,
    assertSafeForGuestShare,
    authorizeMcpToolCall,
  });
});

export const layer = Layer.effect(ProjectMemoryAccessPolicy, make);
