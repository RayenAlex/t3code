import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProjectMemoryError } from "@t3tools/contracts/projectMemory";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as NpmRelease from "../cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as LocalUnifiedPushService from "../relay/LocalUnifiedPushService.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProcessDiagnostics from "../diagnostics/ProcessDiagnostics.ts";
import * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import * as ProcessResourceMonitor from "../diagnostics/ProcessResourceMonitor.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../environmentTheme.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as GitCommitPanel from "../git/GitCommitPanel.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as Keybindings from "../keybindings.ts";
import * as AgentMcpServers from "../mcp/AgentMcpServers.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as OtlpEndpointCheck from "../observability/OtlpEndpointCheck.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as HomeWidgets from "../homeWidgets.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ModelPartnerReportService from "../orchestration-v2/ModelPartnerReportService.ts";
import * as ModelPartnerTaskService from "../orchestration-v2/ModelPartnerTaskService.ts";
import * as NativeChildWorkQuery from "../orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as Migrations from "../persistence/Migrations.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { hasMemoryExposureInAncestryInTx } from "../memory/MemoryIsolation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../review/ReviewService.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../secrets/SecretCheck.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../sourceControl/SourceControlSignIn.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as TriageService from "../triage/TriageService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WrappedService from "../wrapped/WrappedService.ts";
import * as LayoutCommandApprovalWrites from "../workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import { layerWsRpc } from "../ws.ts";
import * as ProjectMemoryAccessPolicy from "./ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as UserMemoryAccessPolicy from "../userMemory/UserMemoryAccessPolicy.ts";
import * as UserMemoryService from "../userMemory/UserMemoryService.ts";

const DEFAULT_ENV = EnvironmentId.make("environment:local");
const PROVIDER_INSTANCE = ProviderInstanceId.make("codex");
const NOW = "2026-11-01T00:00:00.000Z";
const isProjectMemoryError = Schema.is(ProjectMemoryError);

function insertProject(
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly title?: string;
    readonly archivedAt?: string | null;
    readonly deletedAt?: string | null;
  },
) {
  return sql`
    INSERT INTO projection_projects (
      project_id,
      title,
      workspace_root,
      default_model_selection_json,
      scripts_json,
      created_at,
      updated_at,
      archived_at,
      deleted_at
    )
    VALUES (
      ${input.projectId},
      ${input.title ?? input.projectId},
      ${input.workspaceRoot},
      NULL,
      '[]',
      ${NOW},
      ${NOW},
      ${input.archivedAt ?? null},
      ${input.deletedAt ?? null}
    )
  `;
}

function insertThread(
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly archivedAt?: string | null;
    readonly deletedAt?: string | null;
    readonly providerInstanceId?: ProviderInstanceId | null;
    readonly payload?: Readonly<Record<string, unknown>>;
  },
) {
  const payloadJson = JSON.stringify({
    id: input.threadId,
    projectId: input.projectId,
    title: input.threadId,
    defaultProvider: "codex",
    runtimeMode: "auto",
    interactionMode: "default",
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    guestShare: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: input.archivedAt ?? null,
    deletedAt: input.deletedAt ?? null,
    ...input.payload,
  });
  return sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      provider_instance_id,
      payload_json
    )
    VALUES (
      ${input.threadId},
      ${input.projectId},
      ${input.threadId},
      'codex',
      'auto',
      'default',
      NULL,
      ${NOW},
      ${NOW},
      ${input.archivedAt ?? null},
      ${input.deletedAt ?? null},
      ${input.providerInstanceId ?? PROVIDER_INSTANCE},
      ${payloadJson}
    )
  `;
}

function insertScheduledTask(
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: ScheduledTaskId;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly schedule: unknown;
  },
) {
  return sql`
    INSERT INTO scheduled_tasks (
      task_id,
      title,
      prompt,
      enabled,
      schedule_json,
      project_id,
      thread_id,
      workspace_strategy_json,
      model_selection_json,
      runtime_mode,
      interaction_mode,
      created_by,
      creation_source,
      created_at,
      updated_at,
      last_run_status,
      run_count
    )
    VALUES (
      ${input.taskId},
      ${input.taskId},
      'run',
      1,
      ${JSON.stringify(input.schedule)},
      ${input.projectId},
      ${input.threadId},
      '{"type":"root"}',
      '{"instanceId":"codex","model":"gpt-5.1-codex"}',
      'auto',
      'default',
      'user',
      'web',
      ${NOW},
      ${NOW},
      'idle',
      0
    )
  `;
}

function insertActiveRun(
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly status?: string;
    readonly provider?: string;
  },
) {
  return sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id,
      thread_id,
      ordinal,
      provider,
      provider_thread_id,
      status,
      requested_at,
      completed_at,
      provider_instance_id,
      payload_json
    )
    VALUES (
      ${input.runId},
      ${input.threadId},
      1,
      ${input.provider ?? "codex"},
      NULL,
      ${input.status ?? "running"},
      ${NOW},
      NULL,
      ${PROVIDER_INSTANCE},
      '{}'
    )
  `;
}

const makePolicyLayer = (options?: {
  readonly defaultMode?: "off" | "read-only" | "auto";
  readonly projectOverrides?: Readonly<
    Record<string, { readonly projectMemoryMode?: "off" | "read-only" | "auto" }>
  >;
  readonly scratchProjectIds?: ReadonlyArray<ProjectId>;
}) => {
  const scratchSet = new Set<string>(options?.scratchProjectIds ?? []);
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-pm-policy-test-",
  }).pipe(Layer.provideMerge(layerPlatform));
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provideMerge(layerConfig));
  const layerSettings = ServerSettings.layerTest({
    projectMemoryMode: options?.defaultMode ?? "auto",
    ...(options?.projectOverrides === undefined
      ? {}
      : { projectSettingsOverrides: options.projectOverrides }),
  }).pipe(Layer.provideMerge(layerConfig), Layer.provideMerge(layerDb));
  const layerManagedFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/tmp/projects",
    isScratchProject: (projectId) => Effect.succeed(scratchSet.has(projectId)),
  });
  return Layer.mergeAll(ProjectMemoryAccessPolicy.layer, ProjectMemoryService.layer).pipe(
    Layer.provideMerge(layerManagedFolders),
    Layer.provideMerge(layerSettings),
  );
};

it.effect("enforces the complete source authorization matrix and ancestry isolation", () =>
  Effect.gen(function* () {
    const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const scratchRoot = scratchFolderRoot(config.baseDir, path);

    const projectNormal = ProjectId.make("project:normal");
    const projectOff = ProjectId.make("project:off");
    const projectReadOnly = ProjectId.make("project:readonly");
    const projectArchived = ProjectId.make("project:archived");
    const projectDeleted = ProjectId.make("project:deleted");
    const projectScratchFlagged = ProjectId.make("project:scratch-flagged");
    const projectScratchRootOnly = ProjectId.make("project:scratch-root-only");
    const projectPromoted = ProjectId.make("project:promoted-child");

    yield* insertProject(sql, { projectId: projectNormal, workspaceRoot: "/tmp/ws/normal" });
    yield* insertProject(sql, { projectId: projectOff, workspaceRoot: "/tmp/ws/off" });
    yield* insertProject(sql, { projectId: projectReadOnly, workspaceRoot: "/tmp/ws/ro" });
    yield* insertProject(sql, {
      projectId: projectArchived,
      workspaceRoot: "/tmp/ws/arch",
      archivedAt: NOW,
    });
    yield* insertProject(sql, {
      projectId: projectDeleted,
      workspaceRoot: "/tmp/ws/del",
      deletedAt: NOW,
    });
    yield* insertProject(sql, {
      projectId: projectScratchFlagged,
      workspaceRoot: "/tmp/ws/scratch-a",
    });
    yield* insertProject(sql, {
      projectId: projectScratchRootOnly,
      workspaceRoot: scratchRoot,
    });
    yield* insertProject(sql, {
      projectId: projectPromoted,
      workspaceRoot: path.join(scratchRoot, "promoted-thread-dir"),
    });

    const normalThread = ThreadId.make("thread:normal");
    const guestActiveThread = ThreadId.make("thread:guest-active");
    const guestClosedThread = ThreadId.make("thread:guest-closed");
    const guestMessageThread = ThreadId.make("thread:guest-message");
    const guestForkChild = ThreadId.make("thread:guest-fork-child");
    const webhookTaskThread = ThreadId.make("thread:webhook-task");
    const webhookMsgThread = ThreadId.make("thread:webhook-msg");
    const webhookWorkflowThread = ThreadId.make("thread:webhook-workflow");
    const webhookWorkflowChild = ThreadId.make("thread:webhook-workflow-child");
    const intervalTaskThread = ThreadId.make("thread:interval-task");
    const linkFencedThread = ThreadId.make("thread:link-fenced");
    const linkSubagentChild = ThreadId.make("thread:link-subagent");
    const linkAdoptedThread = ThreadId.make("thread:link-adopted");
    const linkFullAccessThread = ThreadId.make("thread:link-full");
    const departedThread = ThreadId.make("thread:departed");
    const scratchFlaggedThread = ThreadId.make("thread:scratch-flagged");
    const scratchRootThread = ThreadId.make("thread:scratch-root");
    const promotedThread = ThreadId.make("thread:promoted");
    const offThread = ThreadId.make("thread:off");
    const readOnlyThread = ThreadId.make("thread:readonly");

    yield* insertThread(sql, { threadId: normalThread, projectId: projectNormal });
    yield* insertThread(sql, { threadId: offThread, projectId: projectOff });
    yield* insertThread(sql, { threadId: readOnlyThread, projectId: projectReadOnly });
    yield* insertThread(sql, { threadId: scratchFlaggedThread, projectId: projectScratchFlagged });
    yield* insertThread(sql, { threadId: scratchRootThread, projectId: projectScratchRootOnly });
    yield* insertThread(sql, { threadId: promotedThread, projectId: projectPromoted });

    yield* insertThread(sql, {
      threadId: guestActiveThread,
      projectId: projectNormal,
      payload: {
        guestShare: {
          id: "share:1",
          host: "h",
          expiresAt: "2099-01-01T00:00:00.000Z",
          guestName: null,
          pendingCount: 0,
        },
      },
    });
    yield* insertThread(sql, { threadId: guestClosedThread, projectId: projectNormal });
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json, application_event_version, aggregate_kind
      )
      VALUES (
        ${EventId.make("evt:guest-hist")}, ${guestClosedThread}, 1, 'thread.guest-share-updated', ${NOW}, NULL, NULL, NULL, 'server', '{}', '{}', 2, 'thread'
      )
    `;
    yield* insertThread(sql, { threadId: guestMessageThread, projectId: projectNormal });
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      )
      VALUES (
        ${MessageId.make("msg:guest")}, ${guestMessageThread}, NULL, NULL, 'user', 0, ${NOW}, ${NOW},
        ${JSON.stringify({ context: { guest: { name: "Alex" } } })}
      )
    `;
    yield* insertThread(sql, {
      threadId: guestForkChild,
      projectId: projectNormal,
      payload: {
        lineage: {
          parentThreadId: guestClosedThread,
          relationshipToParent: "fork",
          rootThreadId: guestClosedThread,
        },
        forkedFrom: { type: "thread", threadId: guestClosedThread },
      },
    });

    yield* insertThread(sql, { threadId: webhookTaskThread, projectId: projectNormal });
    yield* insertScheduledTask(sql, {
      taskId: ScheduledTaskId.make("task:webhook"),
      projectId: projectNormal,
      threadId: webhookTaskThread,
      schedule: { type: "webhook" },
    });
    yield* insertThread(sql, { threadId: intervalTaskThread, projectId: projectNormal });
    yield* insertScheduledTask(sql, {
      taskId: ScheduledTaskId.make("task:interval"),
      projectId: projectNormal,
      threadId: intervalTaskThread,
      schedule: { type: "interval", everyMs: 60_000 },
    });
    yield* insertThread(sql, { threadId: webhookMsgThread, projectId: projectNormal });
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      )
      VALUES (
        ${MessageId.make("scheduled-task-message:t1:webhook:d1")}, ${webhookMsgThread}, NULL, NULL, 'user', 0, ${NOW}, ${NOW}, '{}'
      )
    `;

    yield* sql`
      INSERT INTO workflow_runs (
        run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at
      )
      VALUES
        ('wfrun:hook', 'deploy-check', 1, 'wf', 'hook:hook_1:deliv_1', 'Hook run', 'running', ${NOW}, ${NOW}),
        ('wfrun:child', 'deploy-sub', 1, 'wf', 'sub:1', 'Child run', 'running', ${NOW}, ${NOW})
    `;
    yield* sql`
      UPDATE workflow_runs SET parent_run_id = 'wfrun:hook' WHERE run_id = 'wfrun:child'
    `;
    yield* insertThread(sql, {
      threadId: webhookWorkflowThread,
      projectId: projectNormal,
      payload: {
        workflowRun: {
          environmentId: DEFAULT_ENV,
          runId: "wfrun:child",
          workflow: "deploy-sub",
          step: "review",
        },
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: webhookWorkflowThread,
          workflowStep: true,
        },
      },
    });
    yield* insertThread(sql, {
      threadId: webhookWorkflowChild,
      projectId: projectNormal,
      payload: {
        lineage: {
          parentThreadId: webhookWorkflowThread,
          relationshipToParent: "subagent",
          rootThreadId: webhookWorkflowThread,
        },
      },
    });

    yield* insertThread(sql, {
      threadId: linkFencedThread,
      projectId: projectNormal,
      payload: { linkOrigin: { sessionId: "link:1", label: "Peer", access: "auto" } },
    });
    yield* insertThread(sql, {
      threadId: linkSubagentChild,
      projectId: projectNormal,
      payload: {
        lineage: {
          parentThreadId: linkFencedThread,
          relationshipToParent: "subagent",
          rootThreadId: linkFencedThread,
        },
      },
    });
    yield* insertThread(sql, {
      threadId: linkAdoptedThread,
      projectId: projectNormal,
      payload: {
        linkOrigin: { sessionId: "link:2", label: "Peer", access: "auto", adopted: true },
      },
    });
    yield* insertThread(sql, {
      threadId: linkFullAccessThread,
      projectId: projectNormal,
      payload: { linkOrigin: { sessionId: "link:3", label: "Peer", access: "full-access" } },
    });
    yield* insertThread(sql, {
      threadId: departedThread,
      projectId: projectNormal,
      payload: {
        handoff: {
          state: "departed",
          handoffId: "h:1",
          environmentId: "environment:remote",
          label: "Remote",
        },
      },
    });

    // Allowed baseline: local normal thread, promoted child, interval task, adopted/full-access link.
    for (const allowedThread of [
      normalThread,
      promotedThread,
      intervalTaskThread,
      linkAdoptedThread,
      linkFullAccessThread,
    ]) {
      for (const operation of [
        "snapshot_inject",
        "rpc_read",
        "write",
        "mcp_read",
        "mcp_write",
      ] as const) {
        const res = yield* policy.evaluateAccess({ operation, threadId: allowedThread });
        assert.deepEqual(
          res.access,
          { decision: "allowed", reason: null },
          `${allowedThread} ${operation}`,
        );
      }
    }

    // Modes: off & read-only.
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "snapshot_inject", threadId: offThread })).access
        .reason,
      "mode_off",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "mcp_read", threadId: offThread })).access.reason,
      "mode_off",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "mcp_write", threadId: offThread })).access.reason,
      "mode_off",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "rpc_manage", projectId: projectOff })).access
        .decision,
      "allowed",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "mcp_read", threadId: readOnlyThread })).access
        .decision,
      "allowed",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "snapshot_inject", threadId: readOnlyThread }))
        .access.decision,
      "allowed",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "write", threadId: readOnlyThread })).access
        .reason,
      "mode_read_only",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "mcp_write", threadId: readOnlyThread })).access
        .reason,
      "mode_read_only",
    );

    // Guest share isolation across active, historical event, guest message, and fork descendant.
    for (const tid of [guestActiveThread, guestClosedThread, guestMessageThread, guestForkChild]) {
      const res = yield* policy.evaluateAccess({ operation: "snapshot_inject", threadId: tid });
      assert.deepEqual(res.access, { decision: "blocked", reason: "guest_share" }, tid);
    }

    // External webhook isolation across scheduled task, delivery message, parent workflow hook, and child.
    for (const tid of [
      webhookTaskThread,
      webhookMsgThread,
      webhookWorkflowThread,
      webhookWorkflowChild,
    ]) {
      const res = yield* policy.evaluateAccess({ operation: "write", threadId: tid });
      assert.deepEqual(res.access, { decision: "blocked", reason: "external_webhook" }, tid);
    }

    // linkOrigin fencing + descendant propagation.
    for (const tid of [linkFencedThread, linkSubagentChild]) {
      const res = yield* policy.evaluateAccess({ operation: "mcp_read", threadId: tid });
      assert.deepEqual(res.access, { decision: "blocked", reason: "link_origin" }, tid);
    }

    // Scratch isolation (even when ManagedProjectFolders.isScratchProject returns false).
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "write", threadId: scratchFlaggedThread })).access
        .reason,
      "scratch_project",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "write", threadId: scratchRootThread })).access
        .reason,
      "scratch_project",
    );

    // Unknown / deleted / archived / cross-project mismatch.
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "rpc_read",
        projectId: ProjectId.make("project:missing"),
      })).access.reason,
      "unknown_project",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "rpc_read", projectId: projectArchived })).access
        .reason,
      "unknown_project",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "rpc_read", projectId: projectDeleted })).access
        .reason,
      "unknown_project",
    );
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "mcp_read",
        threadId: ThreadId.make("thread:missing"),
      })).access.reason,
      "unknown_project",
    );
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "mcp_read",
        projectId: projectReadOnly,
        threadId: normalThread,
      })).access.reason,
      "unknown_project",
    );

    // Remote environment & departed handoff.
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "rpc_read",
        projectId: projectNormal,
        environmentId: EnvironmentId.make("environment:peer"),
      })).access.reason,
      "remote_environment",
    );
    assert.equal(
      (yield* policy.evaluateAccess({ operation: "write", threadId: departedThread })).access
        .reason,
      "remote_environment",
    );

    // Routes and scopes.
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "rpc_read",
        projectId: projectNormal,
        route: "guest_http",
      })).access.reason,
      "unauthorized_route",
    );
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "write",
        projectId: projectNormal,
        route: "webhook",
      })).access.reason,
      "unauthorized_route",
    );
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "mcp_read",
        threadId: normalThread,
        isExternalMcpClient: true,
      })).access.reason,
      "unauthorized_route",
    );
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "mcp_write",
        threadId: normalThread,
        callerReadOnly: true,
      })).access.reason,
      "insufficient_scope",
    );
    assert.equal(
      (yield* policy.evaluateAccess({
        operation: "rpc_manage",
        projectId: projectNormal,
        route: "ws",
        callerScopes: new Set([AuthOrchestrationReadScope]),
        requiredScope: AuthSettingsWriteScope,
      })).access.reason,
      "insufficient_scope",
    );
  }).pipe(
    Effect.provide(
      makePolicyLayer({
        projectOverrides: {
          "project:off": { projectMemoryMode: "off" },
          "project:readonly": { projectMemoryMode: "read-only" },
        },
        scratchProjectIds: [ProjectId.make("project:scratch-flagged")],
      }),
    ),
  ),
);

it.effect(
  "re-resolves thread project attribution before writes across scratch promotion and workspace moves",
  () =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const scratchRoot = scratchFolderRoot(config.baseDir, path);

      const scratchProject = ProjectId.make("project:scratch");
      const projectA = ProjectId.make("project:alpha");
      const projectB = ProjectId.make("project:beta");
      const threadId = ThreadId.make("thread:moving");

      yield* insertProject(sql, { projectId: scratchProject, workspaceRoot: scratchRoot });
      yield* insertProject(sql, {
        projectId: projectA,
        workspaceRoot: path.join(scratchRoot, "promoted-a"),
      });
      yield* insertProject(sql, { projectId: projectB, workspaceRoot: "/tmp/ws/beta" });
      yield* insertThread(sql, { threadId, projectId: scratchProject });

      const beforePromote = yield* policy
        .assertAccess({ operation: "write", threadId })
        .pipe(Effect.flip);
      assert.equal(beforePromote.code, "access_denied");
      assert.equal(beforePromote.denialReason, "scratch_project");

      // Promote scratch -> Project A.
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET project_id = ${projectA} WHERE thread_id = ${threadId}
    `;
      const resolvedA = yield* policy.resolveThreadEffectiveProject(threadId);
      assert.equal(resolvedA?.projectId, projectA);
      const afterPromote = yield* policy.assertAccess({ operation: "write", threadId });
      assert.equal(afterPromote.projectId, projectA);
      assert.equal(afterPromote.access.decision, "allowed");

      // Move Project A -> Project B; stale projectA fails while live resolution selects Project B.
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET project_id = ${projectB} WHERE thread_id = ${threadId}
    `;
      const staleClaimErr = yield* policy
        .assertAccess({ operation: "write", projectId: projectA, threadId })
        .pipe(Effect.flip);
      assert.equal(staleClaimErr.denialReason, "unknown_project");
      const afterMove = yield* policy.assertAccess({ operation: "write", threadId });
      assert.equal(afterMove.projectId, projectB);

      // Move back into Scratch -> blocked again.
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET project_id = ${scratchProject} WHERE thread_id = ${threadId}
    `;
      const movedScratchErr = yield* policy
        .assertAccess({ operation: "write", threadId })
        .pipe(Effect.flip);
      assert.equal(movedScratchErr.denialReason, "scratch_project");
    }).pipe(Effect.provide(makePolicyLayer())),
);

it.effect(
  "blocks GuestShareService.create when thread or ancestor history contains project memory",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("unused"),
      } as ProviderAdapter.ProviderAdapter["Service"];
      const hostname = Ref.makeUnsafe<string | null>("env.t3.test");
      const layerConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-pm-guest-boundary-",
      });
      const layerDb = SqlitePersistence.layerMemory;
      const layerOrchestration = Layer.mergeAll(
        layerDb,
        ProjectionStore.layer.pipe(Layer.provide(layerDb)),
        EffectOutbox.layer.pipe(Layer.provide(layerDb)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "pm-guest-boundary" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: layerDb, runEffectWorker: false },
        ),
      );
      const layerCleanup = Layer.mock(ResourceCleanupService.ResourceCleanupService)({});
      const layerSettings = ServerSettings.layerTest({
        guestSharingEnabled: true,
        projectMemoryMode: "auto",
      });
      const layerMemory = ProjectMemoryService.layer.pipe(
        Layer.provide(layerSettings),
        Layer.provide(layerDb),
        Layer.provide(layerConfig),
        Layer.provide(NodeServices.layer),
      );
      const layerPolicy = ProjectMemoryAccessPolicy.layer.pipe(
        Layer.provide(layerSettings),
        Layer.provide(layerDb),
        Layer.provide(layerConfig),
        Layer.provide(NodeServices.layer),
      );
      const layerGuest = GuestShareService.layer.pipe(
        Layer.provide(layerPolicy),
        Layer.provide(layerMemory),
        Layer.provide(layerSettings),
        Layer.provideMerge(
          CommandOutputHub.layer.pipe(
            Layer.provideMerge(layerOrchestration.pipe(Layer.provide(layerCleanup))),
          ),
        ),
        Layer.provideMerge(layerMemory),
        Layer.provideMerge(layerPolicy),
        Layer.provideMerge(layerSettings),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(
          Layer.mock(CloudManagedEndpointRuntime)({
            inspectConnector: Effect.map(Ref.get(hostname), (value) => ({
              pid: 1,
              readyConnections: 1,
              hostname: value,
              origin: null,
              protocol: "http2",
              connectedOrConfiguredAt: Effect.succeed(0),
            })),
          }),
        ),
        Layer.provide(
          Layer.mock(AnalyticsService.AnalyticsService)({
            record: () => Effect.succeed(true),
            flush: Effect.void,
            recordOwners: () => Effect.void,
          }),
        ),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(DocumentText.layer),
        Layer.provideMerge(layerConfig),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const guestShares = yield* GuestShareService.GuestShareService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project:guest-boundary");
        const cleanThread = ThreadId.make("thread:clean");
        const snapThread = ThreadId.make("thread:with-snap");
        const noteThread = ThreadId.make("thread:with-note");
        const toolThread = ThreadId.make("thread:with-tool");
        const forkChildThread = ThreadId.make("thread:fork-from-snap");

        yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Existing project rule",
          body: "Project already has memory entries, but cleanThread never received them.",
          source: { kind: "manual", projectId },
        });

        for (const tid of [cleanThread, snapThread, noteThread, toolThread]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${tid}`),
            threadId: tid,
            projectId,
            title: tid,
            modelSelection: { instanceId, model: "gpt-5.1-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }

        // Clean thread succeeds even though the project already stores memory entries.
        const cleanShare = yield* guestShares.create({ threadId: cleanThread });
        assert.equal(cleanShare.share.host, "env.t3.test");

        // Thread with accepted frozen snapshot is rejected.
        yield* sql`
        INSERT INTO project_memory_frozen_snapshots (
          environment_id, project_id, thread_id, provider_instance_id, native_thread_id, revision, generation, delivery_state, entry_ids_json, entry_count, byte_length, rendered_content, frozen_at, last_delivered_at, updated_at
        )
        VALUES (
          ${DEFAULT_ENV}, ${projectId}, ${snapThread}, ${PROVIDER_INSTANCE}, NULL, 1, 0, 'accepted', '["pm_1"]', 1, 40, '<project-memory>x</project-memory>', ${NOW}, ${NOW}, ${NOW}
        )
      `;
        const snapErr = yield* Effect.flip(guestShares.create({ threadId: snapThread }));
        assert.equal(snapErr.reason, "thread_unavailable");

        // Forked descendant of snapThread is also rejected.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${forkChildThread}`),
          threadId: forkChildThread,
          projectId,
          title: "Forked child",
          modelSelection: { instanceId, model: "gpt-5.1-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(
          payload_json,
          '$.lineage', json(${JSON.stringify({ parentThreadId: snapThread, relationshipToParent: "fork", rootThreadId: snapThread })}),
          '$.forkedFrom', json(${JSON.stringify({ type: "run", threadId: snapThread, runId: "run:snap" })})
        )
        WHERE thread_id = ${forkChildThread}
      `;
        const forkErr = yield* Effect.flip(guestShares.create({ threadId: forkChildThread }));
        assert.equal(forkErr.reason, "thread_unavailable");

        // Thread with explicit note record is rejected.
        yield* memory.recordNote({
          projectId,
          threadId: noteThread,
          title: "Explicit memory note",
          body: "Keep migrations idempotent.",
        });
        const noteErr = yield* Effect.flip(guestShares.create({ threadId: noteThread }));
        assert.equal(noteErr.reason, "thread_unavailable");

        // Thread with t3_project_memory_* tool invocation item is rejected.
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          ${TurnItemId.make("item:pm-tool")}, ${toolThread}, NULL, NULL, NULL, NULL, NULL, 1, 'dynamic_tool', 'completed', ${NOW},
          ${JSON.stringify({ id: "item:pm-tool", type: "dynamic_tool", toolName: "t3_project_memory_note_read", input: {} })}
        )
      `;
        const toolErr = yield* Effect.flip(guestShares.create({ threadId: toolThread }));
        assert.equal(toolErr.reason, "thread_unavailable");

        // Thread with proxy `tool_call` invoking t3_project_memory_* is also rejected.
        const proxyToolThread = ThreadId.make("thread:with-proxy-tool");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${proxyToolThread}`),
          threadId: proxyToolThread,
          projectId,
          title: proxyToolThread,
          modelSelection: { instanceId, model: "gpt-5.1-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          ${TurnItemId.make("item:pm-proxy-tool")}, ${proxyToolThread}, NULL, NULL, NULL, NULL, NULL, 1, 'dynamic_tool', 'completed', ${NOW},
          ${JSON.stringify({ id: "item:pm-proxy-tool", type: "dynamic_tool", toolName: "tool_call", input: { name: "t3_project_memory_note_write", arguments: {} } })}
        )
      `;
        const proxyToolErr = yield* Effect.flip(guestShares.create({ threadId: proxyToolThread }));
        assert.equal(proxyToolErr.reason, "thread_unavailable");
      }).pipe(Effect.scoped, Effect.provide(layerGuest));
    }),
);

it.effect(
  "enforces RPC scopes, narrow scope boundaries, pagination limits, and source isolation in ws.ts",
  () =>
    Effect.gen(function* () {
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryGetSummary],
        AuthOrchestrationReadScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryListEntries],
        AuthOrchestrationReadScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryGetFrozenSnapshot],
        AuthOrchestrationReadScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemorySetMode],
        AuthSettingsWriteScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryClear],
        AuthOrchestrationOperateScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryRestoreCleared],
        AuthOrchestrationOperateScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryPurge],
        AuthOrchestrationOperateScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemoryImportMarkdown],
        AuthOrchestrationOperateScope,
      );
      assert.equal(
        RpcAuthorization.RPC_REQUIRED_SCOPES[WS_METHODS.projectMemorySubscribeEvents],
        AuthOrchestrationReadScope,
      );
      assert.deepEqual(
        RpcAuthorization.requiredScopesForRpcCall(WS_METHODS.projectMemoryExportMarkdown, {
          projectId: ProjectId.make("project:1"),
          writeManagedFile: false,
        }),
        [AuthOrchestrationReadScope],
      );
      assert.deepEqual(
        RpcAuthorization.requiredScopesForRpcCall(WS_METHODS.projectMemoryExportMarkdown, {
          projectId: ProjectId.make("project:1"),
          writeManagedFile: true,
        }),
        [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      );

      const projectMemoryRpcs = RpcGroup.make(
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryGetSummary)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryListEntries)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryGetFrozenSnapshot)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemorySetMode)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryArchiveEntry)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryRestoreEntry)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryClear)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryRestoreCleared)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryPurge)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryExportMarkdown)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemoryImportMarkdown)!,
        WsRpcGroup.requests.get(WS_METHODS.projectMemorySubscribeEvents)!,
      );

      const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-pm-ws-test-" }).pipe(
        Layer.provideMerge(layerPlatform),
      );
      const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provideMerge(layerConfig));
      const layerSettings = ServerSettings.layerTest({ projectMemoryMode: "auto" }).pipe(
        Layer.provideMerge(layerConfig),
        Layer.provideMerge(layerDb),
      );
      const baseServices = Layer.mergeAll(
        layerSettings,
        ServerSecretStore.layer.pipe(Layer.provide(layerDb)),
        Keybindings.layer.pipe(Layer.provide(layerConfig)),
        ProjectMemoryAccessPolicy.layer.pipe(
          Layer.provide(layerSettings),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/tmp/projects",
              isScratchProject: (id) => Effect.succeed(id === "project:scratch"),
            }),
          ),
        ),
        ProjectMemoryService.layer.pipe(Layer.provide(layerSettings)),
        FeatureFlags.layerTest(),
        McpProviderSessions.layer,
        ThreadViewers.layer,
        Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(SecretCheck.SecretCheck)({}),
        Layer.mock(WorkspacePaths.WorkspacePaths)({}),
        Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
        Layer.mock(TriageService.TriageService)({}),
        Layer.mock(CheckpointStore.CheckpointStore)({}),
        Layer.mock(HomeWidgets.HomeWidgetService)({}),
        Layer.mock(TextGenerators.TextGenerators)({}),
        Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
        Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
        Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
        Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
        Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
        Layer.mock(AnalyticsService.AnalyticsService)({}),
        Layer.mock(AntigravityInstallation.AntigravityInstallation)({
          managedDirectory: "/unused",
          supported: true,
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
        Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
        Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
        Layer.mock(CommandOutputHub.CommandOutputHub)({}),
        Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
        Layer.mock(DeviceService.DeviceService)({}),
        Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(GitCommitPanel.GitCommitPanel)({}),
        Layer.mock(HostResources.HostResources)({}),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unused")),
        ),
        Layer.mock(McpAppRequests.McpAppRequests)({}),
        Layer.mock(McpSignIn.McpSignIn)({}),
        Layer.mock(AgentMcpServers.AgentMcpServers)({}),
        Layer.mock(ModelManifest.ModelManifest)({}),
        Layer.mock(ModelPartnerReportService.ModelPartnerReportService)({}),
        Layer.mock(ModelPartnerTaskService.ModelPartnerTaskService)({}),
        Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
          eventLogId: "",
          holdsCursor: () => false,
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
        Layer.mock(PairingGrantStore.PairingGrantStore)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
        Layer.mock(PeerClientPairing.PeerClientPairing)({}),
        Layer.mock(ThreadHandoff.ThreadHandoff)({}),
        Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
        Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({}),
        Layer.mock(ProviderInstallation.ProviderInstallation)({}),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
        Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
        Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
        Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
        Layer.mock(IssueService.IssueService)({}),
        Layer.mock(ThreadIssueService.ThreadIssueService)({}),
        Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
        Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
        Layer.mock(RelayClient.RelayClient)({}),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
        Layer.mock(ReviewService.ReviewService)({}),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
        Layer.succeed(Workflows.Workflows, Workflows.disabled),
        Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(SecretResolver.SecretResolver)({}),
        Layer.mock(AssetSigner.AssetSigner)({}),
        Layer.mock(WorkspacePreviewRevisions.WorkspacePreviewRevisions)({}),
        Layer.mock(FeedbackStore.FeedbackStore)({}),
        Layer.mock(SecretCheck.SecretCheck)({}),
        Layer.mock(GuestShareService.GuestShareService)({}),
        Layer.mock(SessionStore.SessionStore)({ cookieName: "c", legacyCookieName: undefined }),
        Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
        Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
        Layer.mock(StorageCleanup.StorageCleanup)({}),
        Layer.mock(DatabaseStorage.DatabaseStorage)({}),
        Layer.mock(TerminalManager.TerminalManager)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
        Layer.mock(UsageService.UsageService)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
        Layer.mock(TaskFolders.TaskFolders)({}),
        Layer.mock(ThreadWorktreeRestore)({}),
        Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
        Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
        Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
        Layer.mock(WrappedService.WrappedService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/tmp/projects",
          isScratchProject: (id) => Effect.succeed(id === "project:scratch"),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
        ServerSelfUpdate.layerRefusedUpdates,
        Layer.mock(LocalUnifiedPushService.LocalUnifiedPushService)({}),
        Layer.mock(NpmRelease.NpmRelease)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      );

      const servicesCtx = yield* Layer.build(baseServices);
      const sql = Context.get(servicesCtx, SqlClient.SqlClient);
      const memory = Context.get(servicesCtx, ProjectMemoryService.ProjectMemoryService);
      const projectId = ProjectId.make("project:ws");
      const scratchProjectId = ProjectId.make("project:scratch");
      const guestThreadId = ThreadId.make("thread:ws-guest");
      const normalThreadId = ThreadId.make("thread:ws-normal");

      yield* insertProject(sql, { projectId, workspaceRoot: "/tmp/ws/proj" });
      yield* insertProject(sql, { projectId: scratchProjectId, workspaceRoot: "/tmp/ws/scratch" });
      yield* insertThread(sql, { threadId: normalThreadId, projectId });
      yield* insertThread(sql, {
        threadId: guestThreadId,
        projectId,
        payload: {
          guestShare: {
            id: "s:ws",
            host: "env.t3.test",
            expiresAt: "2099-01-01T00:00:00.000Z",
            guestName: null,
            pendingCount: 0,
          },
        },
      });
      yield* sql`
      INSERT INTO project_memory_frozen_snapshots (
        environment_id, project_id, thread_id, provider_instance_id, native_thread_id, revision, generation, delivery_state, entry_ids_json, entry_count, byte_length, rendered_content, frozen_at, last_delivered_at, updated_at
      )
      VALUES (
        ${DEFAULT_ENV}, ${projectId}, ${normalThreadId}, ${PROVIDER_INSTANCE}, NULL, 1, 0, 'accepted', '["pm_1"]', 1, 30, '<project-memory>secret</project-memory>', ${NOW}, ${NOW}, ${NOW}
      )
    `;

      const makeClient = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
        RpcTest.makeClient(projectMemoryRpcs).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make(`session:${scopes.join(",")}`),
                subject: "ws-test",
                method: "browser-session-cookie",
                scopes: [...scopes],
              },
              {},
              Context.get(servicesCtx, ServerBrowser.ServerBrowser),
              () => Effect.void,
              { secretReferences: true },
            ).pipe(
              Layer.provide(Layer.succeedContext(servicesCtx)),
              Layer.merge(RpcAuthorization.layer(scopes)),
            ),
          ),
        );

      // Narrow read-only scope cannot setMode or export managed file.
      const readOnlyClient = yield* makeClient([AuthOrchestrationReadScope]);
      const setModeDenied = yield* Effect.flip(
        readOnlyClient[WS_METHODS.projectMemorySetMode]({ projectId, mode: "off" }),
      );
      assert.equal(setModeDenied._tag, "EnvironmentAuthorizationError");
      const managedExportDenied = yield* Effect.flip(
        readOnlyClient[WS_METHODS.projectMemoryExportMarkdown]({
          projectId,
          writeManagedFile: true,
        }),
      );
      assert.equal(managedExportDenied._tag, "EnvironmentAuthorizationError");

      // Operate scope without settings:write still cannot setMode (no legacy widening!).
      const operateOnlyClient = yield* makeClient([AuthOrchestrationOperateScope]);
      const setModeOpDenied = yield* Effect.flip(
        operateOnlyClient[WS_METHODS.projectMemorySetMode]({ projectId, mode: "off" }),
      );
      assert.equal(setModeOpDenied._tag, "EnvironmentAuthorizationError");

      // Full standard client exercises pagination, mode, clear/restore/purge, and zero-leakage guest isolation.
      const fullClient = yield* makeClient([
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
        AuthSettingsWriteScope,
      ]);
      yield* fullClient[WS_METHODS.projectMemoryImportMarkdown]({
        projectId,
        expectedRevision: 0,
        strategy: "merge",
        markdown: [
          "<!-- t3:project-memory v=1 project=project:ws -->",
          "## DECISIONS",
          "### Use UTC everywhere",
          "Store ISO timestamps in UTC.",
          "",
          "### Keep WS snapshots lean",
          "Do not inline project memory into shell snapshots.",
          "",
          "### Bound pagination",
          "Cap page limit at 50 rows.",
        ].join("\n"),
      });

      const page1 = yield* fullClient[WS_METHODS.projectMemoryListEntries]({ projectId, limit: 2 });
      assert.equal(page1.entries.length, 2);
      assert.isNotNull(page1.nextCursor);
      const page2 = yield* fullClient[WS_METHODS.projectMemoryListEntries]({
        projectId,
        limit: 2,
        cursor: page1.nextCursor!,
      });
      assert.equal(page2.entries.length, 1);
      assert.isNull(page2.nextCursor);

      const overLimitExit = yield* Effect.exit(
        fullClient[WS_METHODS.projectMemoryListEntries]({
          projectId,
          limit: 51 as never,
        }),
      );
      assert.isTrue(Exit.isFailure(overLimitExit));

      // Shell snapshots stay completely unpolluted by Project Memory data.
      assert.isFalse("projectMemory" in OrchestrationV2ThreadShell.fields);
      assert.isFalse("projectMemorySummary" in OrchestrationV2ThreadShell.fields);
      assert.isFalse("projectMemory" in OrchestrationProjectShell.fields);
      assert.isFalse("projectMemorySummary" in OrchestrationProjectShell.fields);

      // Normal thread reads its frozen snapshot cleanly.
      const normalSnapshot = yield* fullClient[WS_METHODS.projectMemoryGetFrozenSnapshot]({
        projectId,
        threadId: normalThreadId,
      });
      assert.deepEqual(normalSnapshot.access, { decision: "allowed", reason: null });
      assert.equal(
        normalSnapshot.snapshot?.renderedContent,
        "<project-memory>secret</project-memory>",
      );

      // Blocked guest thread gets isolated shell with zero entries/snapshot/counts.
      const guestSummary = yield* fullClient[WS_METHODS.projectMemoryGetSummary]({
        projectId,
        threadId: guestThreadId,
      });
      assert.deepEqual(guestSummary.access, { decision: "blocked", reason: "guest_share" });
      assert.equal(guestSummary.activeCount, 0);
      assert.equal(guestSummary.revision, 0);

      const guestList = yield* fullClient[WS_METHODS.projectMemoryListEntries]({
        projectId,
        threadId: guestThreadId,
      });
      assert.deepEqual(guestList.entries, []);
      assert.deepEqual(guestList.access, { decision: "blocked", reason: "guest_share" });

      const guestSnapshot = yield* fullClient[WS_METHODS.projectMemoryGetFrozenSnapshot]({
        projectId,
        threadId: guestThreadId,
      });
      assert.isNull(guestSnapshot.snapshot);
      assert.deepEqual(guestSnapshot.access, { decision: "blocked", reason: "guest_share" });

      // Guest thread subscription yields an empty stream immediately without leaking events.
      const guestEvents = yield* fullClient[WS_METHODS.projectMemorySubscribeEvents]({
        projectId,
        threadId: guestThreadId,
      }).pipe(Stream.runCollect);
      assert.deepEqual([...guestEvents], []);

      // Authorized subscription receives live revision_changed events on mutation.
      const liveEventFiber = yield* fullClient[WS_METHODS.projectMemorySubscribeEvents]({
        projectId,
        threadId: normalThreadId,
      }).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;

      // Scratch write/manage RPC fails with access_denied.
      const scratchSetMode = yield* Effect.flip(
        fullClient[WS_METHODS.projectMemorySetMode]({ projectId: scratchProjectId, mode: "auto" }),
      );
      assert.isTrue(isProjectMemoryError(scratchSetMode));
      if (isProjectMemoryError(scratchSetMode)) {
        assert.equal(scratchSetMode.code, "access_denied");
        assert.equal(scratchSetMode.denialReason, "scratch_project");
      }

      // Archive, restore, export (raw & managed), mode toggle, clear, restoreCleared, and purge succeed.
      const firstEntry = page1.entries[0]!;
      const archived = yield* fullClient[WS_METHODS.projectMemoryArchiveEntry]({
        projectId,
        entryId: firstEntry.id,
        expectedRevision: 1,
      });
      const liveEvents = [...(yield* Fiber.join(liveEventFiber))];
      assert.equal(liveEvents.length, 1);
      assert.equal(liveEvents[0]?.type, "revision_changed");
      if (liveEvents[0]?.type === "revision_changed") {
        assert.equal(liveEvents[0].projectId, projectId);
        assert.equal(liveEvents[0].reason, "archive");
        assert.equal(liveEvents[0].revision, archived.revision);
      }
      const unarchived = yield* fullClient[WS_METHODS.projectMemoryRestoreEntry]({
        projectId,
        entryId: firstEntry.id,
        expectedRevision: archived.revision,
      });
      const exported = yield* fullClient[WS_METHODS.projectMemoryExportMarkdown]({
        projectId,
        writeManagedFile: true,
      });
      assert.isTrue(exported.markdown.includes("Use UTC everywhere"));
      assert.isNotNull(exported.managedRelativePath);
      assert.isNotEmpty(exported.managedFileName);

      const toggled = yield* fullClient[WS_METHODS.projectMemorySetMode]({
        projectId,
        mode: "read-only",
      });
      assert.equal(toggled.mode, "read-only");
      const cleared = yield* fullClient[WS_METHODS.projectMemoryClear]({
        projectId,
        expectedRevision: unarchived.revision,
      });
      assert.equal(cleared.clearedCount, 3);
      const restored = yield* fullClient[WS_METHODS.projectMemoryRestoreCleared]({
        projectId,
        generation: cleared.generation,
        expectedRevision: cleared.revision,
      });
      assert.equal(restored.restoredCount, 3);
      assert.equal((yield* memory.getSummary({ projectId })).activeCount, 3);
      const purged = yield* fullClient[WS_METHODS.projectMemoryPurge]({
        projectId,
        confirmProjectId: projectId,
        expectedRevision: restored.revision,
      });
      assert.equal(purged.purgedActiveCount, 3);
      assert.equal(purged.purgedArchivedCount, 0);
    }).pipe(Effect.scoped),
);

it.effect(
  "enforces authentication, mode, and source isolation on MCP note tools and tool_call",
  () =>
    Effect.gen(function* () {
      const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-pm-mcp-test-" }).pipe(
        Layer.provideMerge(layerPlatform),
      );
      const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provideMerge(layerConfig));

      const projectNormal = ProjectId.make("project:mcp-normal");
      const projectOther = ProjectId.make("project:mcp-other");
      const projectReadOnly = ProjectId.make("project:mcp-ro");
      const projectOff = ProjectId.make("project:mcp-off");
      const projectScratch = ProjectId.make("project:mcp-scratch");

      const normalThread = ThreadId.make("thread:mcp-normal");
      const roThread = ThreadId.make("thread:mcp-ro");
      const offThread = ThreadId.make("thread:mcp-off");
      const guestThread = ThreadId.make("thread:mcp-guest");
      const webhookThread = ThreadId.make("thread:mcp-webhook");
      const linkThread = ThreadId.make("thread:mcp-link");
      const scratchThread = ThreadId.make("thread:mcp-scratch");
      const bgSubagentThread = ThreadId.make("thread:mcp-bg-subagent");

      const liveThreads = new Map<ThreadId, ProjectId>([
        [normalThread, projectNormal],
        [roThread, projectReadOnly],
        [offThread, projectOff],
        [guestThread, projectNormal],
        [webhookThread, projectNormal],
        [linkThread, projectNormal],
        [scratchThread, projectScratch],
        [bgSubagentThread, projectScratch],
      ]);

      const layerSettings = ServerSettings.layerTest({
        projectMemoryMode: "auto",
        projectSettingsOverrides: {
          [projectReadOnly]: { projectMemoryMode: "read-only" },
          [projectOff]: { projectMemoryMode: "off" },
        },
      }).pipe(Layer.provideMerge(layerConfig), Layer.provideMerge(layerDb));

      const scopeMap = new Map<string, McpInvocationContext.McpThreadInvocationScope>();
      const makeThreadScope = (
        threadId: ThreadId,
        extra?: Partial<McpInvocationContext.McpThreadInvocationScope>,
      ): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId: DEFAULT_ENV,
        requestNamespace: `thread:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `ps:${threadId}`,
          providerInstanceId: PROVIDER_INSTANCE,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
        ...extra,
      });
      scopeMap.set("normal", makeThreadScope(normalThread));
      scopeMap.set("ro", makeThreadScope(roThread));
      scopeMap.set("off", makeThreadScope(offThread));
      scopeMap.set("guest", makeThreadScope(guestThread));
      scopeMap.set("webhook", makeThreadScope(webhookThread));
      scopeMap.set("link", makeThreadScope(linkThread));
      scopeMap.set("scratch", makeThreadScope(scratchThread));
      scopeMap.set("bgSubagent", makeThreadScope(bgSubagentThread));
      scopeMap.set(
        "linkedClient",
        makeThreadScope(normalThread, {
          client: { sessionId: "peer-link", label: "Peer", access: "auto", linked: true },
        }),
      );
      const oauthScope: McpInvocationContext.McpInvocationScope = {
        environmentId: DEFAULT_ENV,
        requestNamespace: "oauth:1",
        thread: undefined,
        client: { sessionId: "oauth-1", label: "Claude", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) => {
          const proj = liveThreads.get(threadId);
          if (proj === undefined) return Effect.succeed(null);
          return Effect.succeed({
            id: threadId,
            projectId: proj,
            title: threadId,
            defaultProvider: "codex",
            runtimeMode: "auto",
            interactionMode: "default",
            activeProviderThreadId: null,
            activeRunId: threadId === bgSubagentThread ? null : RunId.make(`run:${threadId}`),
            providerInstanceId: PROVIDER_INSTANCE,
            archivedAt: null,
            deletedAt: null,
            pendingBackgroundTasks:
              threadId === bgSubagentThread
                ? [{ kind: "subagent", providerInstanceId: PROVIDER_INSTANCE }]
                : [],
          } as never);
        },
      });

      const layerManagedFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/tmp/projects",
        isScratchProject: (id) => Effect.succeed(id === projectScratch),
      });

      const mcpDepsLayer = Layer.mergeAll(
        layerSettings,
        ProjectMemoryAccessPolicy.layer.pipe(
          Layer.provide(layerSettings),
          Layer.provide(layerManagedFolders),
        ),
        ProjectMemoryService.layer.pipe(Layer.provide(layerSettings)),
        UserMemoryAccessPolicy.layer.pipe(Layer.provide(layerSettings)),
        UserMemoryService.layer.pipe(Layer.provide(layerSettings)),
        layerManagedFolders,
        layerThreads,
      );
      const serverCtx = yield* Layer.build(mcpDepsLayer);

      const mcpServerLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerProjectMemoryToolkit,
          McpHttpServer.layerUserMemoryToolkit,
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(serverCtx)),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopeMap.get(token)),
          }),
        ),
        Layer.provide(
          Layer.mock(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer oauth" ? oauthScope : undefined,
              ),
          }),
        ),
      );

      yield* HttpRouter.serve(mcpServerLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const sql = Context.get(serverCtx, SqlClient.SqlClient);
      const memory = Context.get(serverCtx, ProjectMemoryService.ProjectMemoryService);

      yield* insertProject(sql, { projectId: projectNormal, workspaceRoot: "/tmp/mcp/n" });
      yield* insertProject(sql, { projectId: projectOther, workspaceRoot: "/tmp/mcp/o" });
      yield* insertProject(sql, { projectId: projectReadOnly, workspaceRoot: "/tmp/mcp/ro" });
      yield* insertProject(sql, { projectId: projectOff, workspaceRoot: "/tmp/mcp/off" });
      yield* insertProject(sql, { projectId: projectScratch, workspaceRoot: "/tmp/mcp/sc" });

      for (const [tid, proj, payload] of [
        [normalThread, projectNormal, {}],
        [roThread, projectReadOnly, {}],
        [offThread, projectOff, {}],
        [
          guestThread,
          projectNormal,
          {
            guestShare: {
              id: "g:1",
              host: "h",
              expiresAt: "2099-01-01T00:00:00.000Z",
              guestName: null,
              pendingCount: 0,
            },
          },
        ],
        [webhookThread, projectNormal, {}],
        [
          linkThread,
          projectNormal,
          { linkOrigin: { sessionId: "l:1", label: "L", access: "auto" } },
        ],
        [scratchThread, projectScratch, {}],
      ] as const) {
        yield* insertThread(sql, { threadId: tid, projectId: proj, payload });
        yield* insertActiveRun(sql, { threadId: tid, runId: RunId.make(`run:${tid}`) });
      }
      yield* insertScheduledTask(sql, {
        taskId: ScheduledTaskId.make("task:mcp-wh"),
        projectId: projectNormal,
        threadId: webhookThread,
        schedule: { type: "webhook" },
      });

      const httpClient = yield* HttpClient.HttpClient;
      const callMcp = (token: string, method: string, params: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const init = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": init.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          const text = yield* response.text;
          const lines = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number | null })
            : [JSON.parse(text) as { readonly id?: number | null }];
          return (lines.find((msg) => msg.id === 2) ?? lines[0]) as {
            readonly result?: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly isError?: boolean;
              readonly content?: ReadonlyArray<{ readonly text?: string }>;
            };
            readonly error?: { readonly message?: string };
          };
        });

      // External OAuth client never sees project or user memory tools and cannot invoke directly or via tool_call.
      const oauthList = yield* callMcp("oauth", "tools/list", {});
      const oauthNames = (oauthList.result?.tools ?? []).map((tool) => tool.name);
      for (const hiddenTool of [
        "t3_project_memory_note_read",
        "t3_project_memory_search",
        "t3_project_memory_get",
        "t3_project_memory_note_write",
        "t3_project_memory_pin",
        "t3_project_memory_delete",
        "t3_user_memory_search",
        "t3_user_memory_get",
        "t3_user_memory_write",
        "t3_user_memory_delete",
      ]) {
        assert.isFalse(oauthNames.includes(hiddenTool), `OAuth should not see ${hiddenTool}`);
      }

      const oauthDirect = yield* callMcp("oauth", "tools/call", {
        name: "t3_project_memory_note_write",
        arguments: { title: "Denied", body: "Nope" },
      });
      assert.isTrue(oauthDirect.result?.isError === true || oauthDirect.error !== undefined);
      const oauthViaToolCall = yield* callMcp("oauth", "tools/call", {
        name: "tool_call",
        arguments: {
          name: "t3_project_memory_note_write",
          arguments: { title: "Denied", body: "Nope" },
        },
      });
      assert.isTrue(
        oauthViaToolCall.result?.isError === true || oauthViaToolCall.error !== undefined,
      );

      // Linked, off, guest, webhook, linkOrigin, scratch, and cross-project calls fail via BOTH direct and tool_call.
      for (const token of ["linkedClient", "off", "guest", "webhook", "link", "scratch"]) {
        for (const directOrProxy of [
          { name: "t3_project_memory_note_read", arguments: {} },
          { name: "tool_call", arguments: { name: "t3_project_memory_note_read", arguments: {} } },
          { name: "t3_project_memory_note_write", arguments: { title: "T", body: "B" } },
          {
            name: "tool_call",
            arguments: {
              name: "t3_project_memory_note_write",
              arguments: { title: "T", body: "B" },
            },
          },
        ]) {
          const res = yield* callMcp(token, "tools/call", directOrProxy);
          assert.isTrue(
            res.result?.isError === true || res.error !== undefined,
            `Expected ${token} to fail for ${JSON.stringify(directOrProxy)}`,
          );
        }
      }

      // Cross-project mismatch fails.
      const crossProj = yield* callMcp("normal", "tools/call", {
        name: "tool_call",
        arguments: {
          name: "t3_project_memory_note_write",
          arguments: { projectId: projectOther, title: "Cross", body: "Denied" },
        },
      });
      assert.isTrue(crossProj.result?.isError === true);

      // Read-only mode permits note_read while rejecting note_write.
      const roRead = yield* callMcp("ro", "tools/call", {
        name: "tool_call",
        arguments: { name: "t3_project_memory_note_read", arguments: {} },
      });
      assert.isFalse(Boolean(roRead.result?.isError));
      const roWrite = yield* callMcp("ro", "tools/call", {
        name: "tool_call",
        arguments: {
          name: "t3_project_memory_note_write",
          arguments: { title: "RO", body: "Denied" },
        },
      });
      assert.isTrue(roWrite.result?.isError === true);

      // Authorized normal thread writes via direct tool AND via tool_call, then reads both back.
      const directWrite = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_note_write",
        arguments: { category: "DECISIONS", title: "Direct note", body: "Direct write works." },
      });
      assert.isFalse(Boolean(directWrite.result?.isError));
      const proxyWrite = yield* callMcp("normal", "tools/call", {
        name: "tool_call",
        arguments: {
          name: "t3_project_memory_note_write",
          arguments: { category: "LESSONS", title: "Proxy note", body: "tool_call write works." },
        },
      });
      assert.isFalse(Boolean(proxyWrite.result?.isError));

      const directRead = yield* callMcp("normal", "tools/call", {
        name: "tool_call",
        arguments: { name: "t3_project_memory_note_read", arguments: { thisThreadOnly: true } },
      });
      assert.isFalse(Boolean(directRead.result?.isError));
      const readText = directRead.result?.content?.[0]?.text ?? "";
      assert.isTrue(readText.includes("Direct note") && readText.includes("Proxy note"));

      // Scratch thread is allowed to use User Memory tools end-to-end while still blocked from Project Memory.
      const scratchUmWrite = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_write",
        arguments: { title: "Concise replies", body: "Keep answers brief.", pinned: true },
      });
      assert.isFalse(Boolean(scratchUmWrite.result?.isError));
      const scratchUmWrittenId = (
        JSON.parse(scratchUmWrite.result?.content?.[0]?.text ?? "{}") as {
          readonly entry?: { readonly id?: string };
        }
      ).entry?.id;
      assert.isDefined(scratchUmWrittenId);

      // Superseding a pinned user memory entry via MCP fails without confirmPinned=true and succeeds with it.
      const scratchUmSupDeny = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_write",
        arguments: {
          title: "Ultra concise replies",
          body: "Keep answers ultra brief.",
          supersedesEntryId: scratchUmWrittenId,
        },
      });
      assert.isTrue(scratchUmSupDeny.result?.isError === true);
      const scratchUmSupAllow = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_write",
        arguments: {
          title: "Ultra concise replies",
          body: "Keep answers ultra brief.",
          supersedesEntryId: scratchUmWrittenId,
          confirmPinned: true,
        },
      });
      assert.isFalse(Boolean(scratchUmSupAllow.result?.isError));

      const scratchUmSearch = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_search",
        arguments: { query: "Concise" },
      });
      assert.isFalse(Boolean(scratchUmSearch.result?.isError));
      assert.include(scratchUmSearch.result?.content?.[0]?.text ?? "", "Ultra concise replies");

      // Guest / Webhook / LinkOrigin / Linked external callers are blocked from User Memory tools.
      for (const blockedToken of ["linkedClient", "guest", "webhook", "link"]) {
        const deniedUm = yield* callMcp(blockedToken, "tools/call", {
          name: "t3_user_memory_search",
          arguments: { query: "Concise" },
        });
        assert.isTrue(deniedUm.result?.isError === true || deniedUm.error !== undefined);
      }

      // Authorized normal thread exercises search/get/pin/delete end-to-end over HTTP MCP.
      const seededEntry = yield* memory.add({
        projectId: projectNormal,
        category: "DECISIONS",
        title: "Use Effect SQLite",
        body: "All server stores use Effect SQLite transactions.",
        source: { kind: "manual", projectId: projectNormal },
      });
      assert.isNull(seededEntry.entry!.lastRecalledAt);
      const pmSearch = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_search",
        arguments: { query: "Effect SQLite" },
      });
      assert.isFalse(Boolean(pmSearch.result?.isError));
      assert.include(pmSearch.result?.content?.[0]?.text ?? "", seededEntry.entry!.id);

      const pmGet = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_get",
        arguments: { entryIds: [seededEntry.entry!.id] },
      });
      assert.isFalse(Boolean(pmGet.result?.isError));
      assert.include(pmGet.result?.content?.[0]?.text ?? "", "All server stores use Effect SQLite");
      const recalledRows = yield* sql<{ readonly lastRecalledAt: string | null }>`
        SELECT last_recalled_at AS "lastRecalledAt"
        FROM project_memory_entries
        WHERE environment_id = ${DEFAULT_ENV}
          AND project_id = ${projectNormal}
          AND entry_id = ${seededEntry.entry!.id}
      `;
      assert.isNotNull(recalledRows[0]?.lastRecalledAt);

      // UTF-8 byte limits reject multibyte payloads at the MCP schema layer before service execution.
      const overUserBody = "汉".repeat(300);
      const umWriteBytesErr = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_write",
        arguments: { title: "Multibyte check", body: overUserBody },
      });
      assert.isDefined(umWriteBytesErr.error);
      assert.include(umWriteBytesErr.error?.message ?? "", "600 bytes");

      const umDeleteReplBytesErr = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_delete",
        arguments: {
          entryId: scratchUmWrittenId!,
          reason: "Replace with oversized body.",
          replacement: { title: "Replacement", body: overUserBody },
        },
      });
      assert.isDefined(umDeleteReplBytesErr.error);
      assert.include(umDeleteReplBytesErr.error?.message ?? "", "600 bytes");

      const pmNoteBytesErr = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_note_write",
        arguments: { title: "Multibyte note", body: "汉".repeat(501) },
      });
      assert.isDefined(pmNoteBytesErr.error);
      assert.include(pmNoteBytesErr.error?.message ?? "", "1500 bytes");

      const pmDeleteReplBytesErr = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_delete",
        arguments: {
          entryId: seededEntry.entry!.id,
          reason: "Replace with oversized body.",
          replacement: { title: "Oversized replacement", body: "汉".repeat(667) },
        },
      });
      assert.isDefined(pmDeleteReplBytesErr.error);
      assert.include(pmDeleteReplBytesErr.error?.message ?? "", "2000 bytes");

      const pmPin = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_pin",
        arguments: { entryId: seededEntry.entry!.id, pinned: true },
      });
      assert.isFalse(Boolean(pmPin.result?.isError));

      const pmDelete = yield* callMcp("normal", "tools/call", {
        name: "t3_project_memory_delete",
        arguments: {
          entryId: seededEntry.entry!.id,
          confirmPinned: true,
          reason: "Verified replaced in test.",
        },
      });
      assert.isFalse(Boolean(pmDelete.result?.isError));

      // Pre-write live attribution re-resolution for MCP note write (Scratch -> moved to projectNormal).
      liveThreads.set(scratchThread, projectNormal);
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET project_id = ${projectNormal} WHERE thread_id = ${scratchThread}
    `;
      const movedMcpWrite = yield* callMcp("scratch", "tools/call", {
        name: "t3_project_memory_note_write",
        arguments: { category: "INDEX", title: "Moved note", body: "Persisted after live move." },
      });
      assert.isFalse(Boolean(movedMcpWrite.result?.isError));
      const movedNotes = yield* memory.listNotes({
        projectId: projectNormal,
        threadId: scratchThread,
      });
      assert.equal(movedNotes.length, 1);
      assert.equal(movedNotes[0]!.projectId, projectNormal);
      assert.equal(movedNotes[0]!.title, "Moved note");

      const notes = yield* memory.listNotes({ projectId: projectNormal, threadId: normalThread });
      assert.equal(notes.length, 2);
      assert.equal(notes[0]!.runId, RunId.make(`run:${normalThread}`));
      assert.deepEqual(notes.map((n) => n.title).toSorted(), ["Direct note", "Proxy note"]);

      // P1-12: Background subagent without activeRunId (caller.runId === null) and active run during rollback_pending
      // are both rejected by t3_user_memory_write.
      yield* insertThread(sql, { threadId: bgSubagentThread, projectId: projectScratch });
      const bgSearchAllowed = yield* callMcp("bgSubagent", "tools/call", {
        name: "t3_user_memory_search",
        arguments: { query: "Concise" },
      });
      assert.isFalse(Boolean(bgSearchAllowed.result?.isError));
      const bgWriteDenied = yield* callMcp("bgSubagent", "tools/call", {
        name: "t3_user_memory_write",
        arguments: { title: "Bg write denied", body: "Should fail without active run." },
      });
      assert.isTrue(bgWriteDenied.result?.isError === true);
      const bgSearchAfter = yield* callMcp("bgSubagent", "tools/call", {
        name: "t3_user_memory_search",
        arguments: { query: "Bg write denied" },
      });
      assert.notInclude(bgSearchAfter.result?.content?.[0]?.text ?? "", "Bg write denied");

      // Active scratch run with rollback_pending on the thread is also rejected by t3_user_memory_write.
      yield* sql`
        INSERT INTO user_memory_rollback_pending (thread_id, run_id, created_at)
        VALUES (${scratchThread}, ${RunId.make(`run:${scratchThread}`)}, ${NOW})
        ON CONFLICT (thread_id, run_id) DO NOTHING
      `;
      const pendingRbWrite = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_write",
        arguments: {
          title: "Pending rollback write",
          body: "Should be blocked by rollback fence.",
        },
      });
      assert.isTrue(pendingRbWrite.result?.isError === true || pendingRbWrite.error !== undefined);
      const pendingBlockedSearch = yield* callMcp("scratch", "tools/call", {
        name: "t3_user_memory_search",
        arguments: { query: "Pending rollback write" },
      });
      assert.notInclude(
        pendingBlockedSearch.result?.content?.[0]?.text ?? "",
        "Pending rollback write",
      );
      yield* sql`
        DELETE FROM user_memory_rollback_pending
        WHERE thread_id = ${scratchThread}
      `;
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "hardens P1-07 legacy pending upgrade migration, P2-10 environment_id isolation, and P2-07 deep ancestry fail-closed bounds",
  () =>
    Effect.gen(function* () {
      // 1) P1-07: Real 135 -> latest SQLite migration backfills legacy pending snapshots and blocks Guest Share.
      const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pm-upgrade-135-138-" });
          const dbPath = path.join(tempDir, "statev2.sqlite");
          const legacyThreadId = ThreadId.make("thread:legacy-pending-135");
          const legacyProjectId = ProjectId.make("project:legacy-pending-135");

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* Migrations.runMigrations({ toMigrationInclusive: 135 });
            yield* insertProject(sql, {
              projectId: legacyProjectId,
              workspaceRoot: "/tmp/legacy-135",
            });
            yield* insertThread(sql, {
              threadId: legacyThreadId,
              projectId: legacyProjectId,
            });
            yield* sql`
              INSERT INTO project_memory_frozen_snapshots (
                environment_id, project_id, thread_id, app_provider_thread_id, provider_instance_id,
                native_thread_id, revision, generation, delivery_state, entry_ids_json, entry_count,
                byte_length, rendered_content, frozen_at, last_delivered_at, updated_at
              ) VALUES (
                ${DEFAULT_ENV}, ${legacyProjectId}, ${legacyThreadId}, 'pt:legacy-135', ${PROVIDER_INSTANCE},
                NULL, 1, 0, 'pending', '["pme_legacy"]', 1,
                128, '<project-memory>legacy</project-memory>', ${NOW}, NULL, ${NOW}
              )
            `;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

          const layerConfig = ServerConfig.layerTest(tempDir, {
            prefix: "t3-pm-legacy-test-",
          }).pipe(Layer.provideMerge(layerPlatform));
          const layerDb = SqlitePersistence.layerFromPath(dbPath).pipe(
            Layer.provideMerge(layerConfig),
          );
          const layerSettings = ServerSettings.layerTest({
            projectMemoryMode: "auto",
          }).pipe(Layer.provideMerge(layerConfig), Layer.provideMerge(layerDb));
          const layerManagedFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/tmp/projects",
            isScratchProject: () => Effect.succeed(false),
          });
          const layerUpgraded = Layer.mergeAll(
            ProjectMemoryAccessPolicy.layer,
            ProjectMemoryService.layer,
          ).pipe(Layer.provideMerge(layerManagedFolders), Layer.provideMerge(layerSettings));

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
            const snapRows = yield* sql<{ readonly deliveryAttempted: number }>`
              SELECT delivery_attempted AS "deliveryAttempted"
              FROM project_memory_frozen_snapshots
              WHERE environment_id = ${DEFAULT_ENV}
                AND thread_id = ${legacyThreadId}
            `;
            assert.equal(snapRows[0]?.deliveryAttempted, 1);

            const exposureRows = yield* sql<{ readonly domain: string }>`
              SELECT domain FROM memory_thread_exposures
              WHERE environment_id = ${DEFAULT_ENV} AND thread_id = ${legacyThreadId}
            `;
            assert.lengthOf(exposureRows, 1);
            assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, DEFAULT_ENV, legacyThreadId));
            const guestErr = yield* policy
              .assertSafeForGuestShare(legacyThreadId)
              .pipe(Effect.flip);
            assert.equal(guestErr.code, "access_denied");
          }).pipe(Effect.provide(layerUpgraded));
        }),
      ).pipe(Effect.provide(layerPlatform));

      // 2) P2-10 & P2-07: Cross-environment isolation and >64 ancestry truncation fail-closed checks.
      const policyLayer = makePolicyLayer();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
        const userPolicy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;

        const envA = EnvironmentId.make("env:isolation-alpha");
        const envB = EnvironmentId.make("env:isolation-beta");
        const projectId = ProjectId.make("project:iso-bounds");
        const sharedThreadId = ThreadId.make("thread:same-across-envs");

        yield* insertProject(sql, { projectId, workspaceRoot: "/tmp/iso-bounds" });
        yield* insertThread(sql, { threadId: sharedThreadId, projectId });
        yield* sql`
          INSERT INTO memory_thread_exposures (environment_id, thread_id, domain, first_exposed_at)
          VALUES (${envA}, ${sharedThreadId}, 'project', ${NOW})
        `;
        yield* sql`
          INSERT INTO project_memory_notes (
            environment_id, note_id, project_id, thread_id, run_id, category,
            title, body, tags_json, files_json, pinned, status, created_at, updated_at
          ) VALUES (
            ${envA}, 'pmn_iso_1', ${projectId}, ${sharedThreadId}, NULL, 'DECISIONS',
            'EnvA Note', 'Scoped to EnvA', '[]', '[]', 0, 'pending', ${NOW}, ${NOW}
          )
        `;

        assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, envA, sharedThreadId));
        assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, envB, sharedThreadId));

        // Build a clean 66-deep nested thread chain (depth 0 .. 65) with zero guestShare rows,
        // verifying depth > 64 truncation fails closed across access policies and guest-share checks.
        let parentId: ThreadId | null = null;
        let deepLeafThreadId = ThreadId.make("thread:depth-0");
        for (let depth = 0; depth <= 65; depth += 1) {
          const tid = ThreadId.make(`thread:depth-${depth}`);
          yield* insertThread(sql, {
            threadId: tid,
            projectId,
            ...(parentId === null ? {} : { payload: { lineage: { parentThreadId: parentId } } }),
          });
          parentId = tid;
          deepLeafThreadId = tid;
        }

        const guestErr = yield* policy.assertSafeForGuestShare(deepLeafThreadId).pipe(Effect.flip);
        assert.equal(guestErr.code, "access_denied");
        const pmEval = yield* policy.evaluateAccess({
          operation: "mcp_read",
          projectId,
          threadId: deepLeafThreadId,
        });
        assert.equal(pmEval.access.decision, "blocked");
        assert.equal(pmEval.access.reason, "guest_share");
        const umEval = yield* userPolicy.evaluateAccess({
          operation: "mcp_read",
          threadId: deepLeafThreadId,
        });
        assert.equal(umEval.access.decision, "blocked");
        assert.equal(umEval.access.reason, "guest_share");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            policyLayer,
            UserMemoryAccessPolicy.layer.pipe(Layer.provide(policyLayer)),
          ),
        ),
      );
    }),
);
