import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import {
  PROJECT_MEMORY_MAX_CODEX_CHUNK_BYTES,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Digest from "effect/crypto/Digest";
import { handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AcpProviderCapabilities, makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as DelegateLaunches from "../orchestration-v2/DelegateLaunches.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CodexAdapter from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import {
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  escapeCodexUntrustedXml,
  formatCodexUntrustedAppContextEntries,
  replaceLoneSurrogates,
  splitUtf8ByCodePoints,
} from "../provider/CodexDeveloperInstructions.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ProjectMemoryAccessPolicy from "./ProjectMemoryAccessPolicy.ts";
import {
  estimateProjectMemoryAppContextEntryBytes,
  estimateTurnProjectMemoryBytes,
  prepareTurnProjectMemoryDelivery,
  PROJECT_MEMORY_APP_CONTEXT_KEY,
  toProjectMemoryAppContextEntry,
} from "./ProjectMemoryDelivery.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const NOW = "2026-12-01T10:00:00.000Z";
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

function makeDeliveryRuntimeLayer(options?: {
  readonly databaseLayer?:
    | ReturnType<typeof SqlitePersistence.layerFromPath>
    | typeof SqlitePersistence.layerMemory;
  readonly defaultMode?: "off" | "read-only" | "auto";
  readonly projectOverrides?: Readonly<
    Record<string, { readonly projectMemoryMode?: "off" | "read-only" | "auto" }>
  >;
  readonly scratchProjectIds?: ReadonlyArray<ProjectId>;
  readonly providerSessionManagerLayer?: Layer.Layer<ProviderSessionManager.ProviderSessionManagerV2>;
}) {
  const scratchSet = new Set<string>(options?.scratchProjectIds ?? []);
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-pm-delivery-test-",
  }).pipe(Layer.provideMerge(layerPlatform));
  const layerDb = (options?.databaseLayer ?? SqlitePersistence.layerMemory).pipe(
    Layer.provideMerge(layerConfig),
  );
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
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
    ThreadViewers.layer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
  ).pipe(Layer.provideMerge(layerDb));
  const layerEventSinkBase = EventSink.layerFromStores.pipe(Layer.provideMerge(layerStores));
  const layerEventSinkProvided = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const real = yield* EventSink.EventSinkV2;
      return {
        ...real,
        writeWithEffects: () => Effect.succeed([]),
      };
    }),
  ).pipe(Layer.provide(layerEventSinkBase));
  // Re-merge EventSink base stores + EventSink for test access & services.
  const layerInfrastructure = Layer.mergeAll(layerStores, layerEventSinkProvided).pipe(
    Layer.provideMerge(layerEventSinkBase),
  );
  const layerProjectMemory = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectMemoryAccessPolicy.layer,
  ).pipe(Layer.provideMerge(layerManagedFolders), Layer.provideMerge(layerSettings));
  const layerRunExecution = RunExecutionService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        PreviewAgentActivity.layer,
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
        Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
          ingestNormalized: () => Effect.succeed([]),
        }),
        Layer.mock(RunFinalizationService.RunFinalizationObserver)({
          refreshAfterTurn: () => Effect.void,
        }),
        Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
          runSettled: () => Effect.void,
        }),
        layerInfrastructure,
        layerProjectMemory,
      ),
    ),
  );
  const layerSessions =
    options?.providerSessionManagerLayer ??
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({});
  const layerTurnControl = ProviderTurnControlService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        layerInfrastructure,
        layerProjectMemory,
        layerSessions,
      ),
    ),
  );
  return Layer.mergeAll(layerRunExecution, layerTurnControl);
}

const seedProjectAndThread = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly workspaceRoot?: string;
    readonly providerThreadId?: ProviderThreadId;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly threadPayloadExtra?: Readonly<Record<string, unknown>>;
    readonly webhookTaskId?: string;
  },
) {
  const existingProjects = yield* sql<{ readonly projectId: string }>`
    SELECT project_id AS "projectId" FROM projection_projects WHERE project_id = ${input.projectId}
  `;
  if (existingProjects.length === 0) {
    yield* sql`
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
        ${input.projectId},
        ${input.workspaceRoot ?? `/tmp/ws/${input.projectId}`},
        NULL,
        '[]',
        ${NOW},
        ${NOW},
        NULL,
        NULL
      )
    `;
  }
  const threadPayload = JSON.stringify({
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: input.projectId,
    title: input.threadId,
    providerInstanceId: input.providerInstanceId ?? CODEX_INSTANCE,
    modelSelection: {
      instanceId: input.providerInstanceId ?? CODEX_INSTANCE,
      model: "gpt-5.4",
    },
    defaultProvider: "codex",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThreadId ?? null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    guestShare: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    ...input.threadPayloadExtra,
  });
  yield* sql`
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
      'full-access',
      'default',
      ${input.providerThreadId ?? null},
      ${NOW},
      ${NOW},
      NULL,
      NULL,
      ${input.providerInstanceId ?? CODEX_INSTANCE},
      ${threadPayload}
    )
  `;
  if (input.webhookTaskId !== undefined) {
    yield* sql`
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
        ${input.webhookTaskId},
        'Webhook task',
        'Run webhook',
        1,
        '{"type":"webhook"}',
        ${input.projectId},
        ${input.threadId},
        '{"type":"root"}',
        '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access',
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
});

const makeProviderThread = (input: {
  readonly id: ProviderThreadId;
  readonly threadId: ThreadId;
  readonly driver?: ProviderDriverKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly providerSessionId?: ProviderSessionId;
  readonly nativeId?: string | null;
}): OrchestrationV2ProviderThread => {
  const now = DateTime.makeUnsafe(NOW);
  const driver = input.driver ?? CODEX_DRIVER;
  return {
    id: input.id,
    driver,
    providerInstanceId: input.providerInstanceId ?? CODEX_INSTANCE,
    providerSessionId: input.providerSessionId ?? ProviderSessionId.make(`session:${input.id}`),
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef:
      input.nativeId === null
        ? null
        : {
            driver,
            nativeId: input.nativeId ?? `native:${input.id}`,
            strength: "strong",
          },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
};

const runRootTurnWithScriptedSession = Effect.fnUntraced(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerTurnId: ProviderTurnId;
  readonly ordinal: number;
  readonly text: string;
  readonly freshContext?: boolean;
  readonly resume?: boolean;
  readonly scheduledTaskId?: string;
  readonly compactionPreservesAppContext?: boolean;
  readonly terminalStatus?: "completed" | "failed" | "interrupted";
  readonly promptDropped?: boolean;
  readonly emitMidTurnCompaction?: boolean;
  readonly resumeTurnCalls?: Array<ProviderAdapter.ProviderAdapterResumeTurnInput>;
  readonly compactThreadCalls?: Array<unknown>;
  readonly startTurnInputs?: Array<ProviderAdapter.ProviderAdapterTurnInput>;
}) {
  const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
  const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const eventsClosed = yield* Deferred.make<void>();
  const driver = input.providerThread.driver;
  const emitSequence = Effect.gen(function* () {
    if (input.emitMidTurnCompaction) {
      yield* Queue.offer(eventQueue, {
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: `item:compaction:${input.runId}` as never,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: NodeId.make(`node:${input.runId}`),
          providerThreadId: input.providerThread.id,
          providerTurnId: input.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "compaction",
          driver,
          status: "completed",
          title: "Context compacted",
          startedAt: DateTime.makeUnsafe(NOW),
          completedAt: DateTime.makeUnsafe(NOW),
          updatedAt: DateTime.makeUnsafe(NOW),
        },
      });
    }
    const terminalStatus = input.terminalStatus ?? "completed";
    if (terminalStatus === "failed") {
      yield* Queue.offer(eventQueue, {
        type: "turn.terminal",
        driver,
        providerThreadId: input.providerThread.id,
        providerTurnId: input.providerTurnId,
        runOrdinal: input.ordinal,
        failureItemOrdinal: 1,
        status: "failed",
        failure: { class: "provider_error", message: "boom", rawMessage: "boom" } as never,
        ...(input.promptDropped ? { promptDropped: true } : {}),
        threadDisposition: "reusable",
      });
    } else {
      yield* Queue.offer(eventQueue, {
        type: "turn.terminal",
        driver,
        providerThreadId: input.providerThread.id,
        providerTurnId: input.providerTurnId,
        runOrdinal: input.ordinal,
        status: terminalStatus,
        failure: null,
        ...(input.promptDropped ? { promptDropped: true } : {}),
        threadDisposition: "reusable",
      });
    }
  });

  const session = {
    instanceId: input.providerThread.providerInstanceId,
    driver,
    providerSessionId:
      input.providerThread.providerSessionId ??
      ProviderSessionId.make(`session:${input.providerThread.id}`),
    events: Stream.fromQueue(eventQueue).pipe(
      Stream.ensuring(Deferred.succeed(eventsClosed, undefined).pipe(Effect.ignore)),
    ),
    ...(input.compactionPreservesAppContext === undefined
      ? {}
      : { compactionPreservesAppContext: () => input.compactionPreservesAppContext! }),
    startTurn: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
      Effect.sync(() => {
        input.startTurnInputs?.push(turnInput);
      }).pipe(Effect.andThen(emitSequence)),
    compactThread: (compactInput: ProviderAdapter.ProviderAdapterTurnInput) =>
      Effect.sync(() => {
        input.compactThreadCalls?.push(compactInput);
      }).pipe(Effect.andThen(emitSequence)),
    resumeTurn: (resumeInput: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
      Effect.sync(() => {
        input.resumeTurnCalls?.push(resumeInput);
      }).pipe(Effect.andThen(emitSequence)),
  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;

  yield* runExecution.startRootRun({
    commandId: CommandId.make(`cmd:${input.runId}`),
    appThread: {
      id: input.threadId,
      projectId: input.projectId,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
    } as OrchestrationV2AppThread,
    providerSessionId: session.providerSessionId,
    session,
    run: {
      id: input.runId,
      threadId: input.threadId,
      ordinal: input.ordinal,
      providerInstanceId: input.providerThread.providerInstanceId,
      ...(input.freshContext ? { freshContext: true } : {}),
    } as OrchestrationV2Run,
    rootNode: {
      id: NodeId.make(`node:${input.runId}`),
    } as OrchestrationV2ExecutionNode,
    checkpointScope: {
      id: CheckpointScopeId.make(`scope:${input.runId}`),
    } as OrchestrationV2CheckpointScope,
    providerThread: input.providerThread,
    attempt: {
      id: input.attemptId,
      providerTurnId: input.providerTurnId,
    } as OrchestrationV2RunAttempt,
    attemptId: input.attemptId,
    providerTurnOrdinal: input.ordinal,
    ...(input.resume ? { resume: true } : {}),
    message: {
      messageId: MessageId.make(`msg:${input.runId}`),
      text: input.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      ...(input.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: input.scheduledTaskId as never }),
    },
    modelSelection: {
      instanceId: input.providerThread.providerInstanceId,
      model: "gpt-5.4",
    },
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    },
  });
  yield* Deferred.await(eventsClosed);
});

describe("ProjectMemoryDelivery", () => {
  it.effect(
    "freezes immutable revision by (environment, project, appProviderThread, providerInstance) and completes 4-state lifecycle including restart durability",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pm-restart-" });
        const dbPath = path.join(dbDir, "state.sqlite");
        const layerDbFile = SqlitePersistence.layerFromPath(dbPath);
        const runtimeLayer = makeDeliveryRuntimeLayer({ databaseLayer: layerDbFile });

        const projectA = ProjectId.make("project:freeze-a");
        const projectB = ProjectId.make("project:freeze-b");
        const thread1 = ThreadId.make("thread:freeze-1");
        const thread2 = ThreadId.make("thread:freeze-2");
        const pt1Codex = ProviderThreadId.make("provider-thread:freeze-1-codex");
        const pt1Claude = ProviderThreadId.make("provider-thread:freeze-1-claude");
        const pt2Codex = ProviderThreadId.make("provider-thread:freeze-2-codex");

        const firstBoot = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;

          yield* seedProjectAndThread(sql, { projectId: projectA, threadId: thread1 });
          yield* seedProjectAndThread(sql, { projectId: projectA, threadId: thread2 });
          yield* seedProjectAndThread(sql, {
            projectId: projectB,
            threadId: ThreadId.make("thread:proj-b"),
          });

          const rev1 = yield* memory.add({
            projectId: projectA,
            category: "DECISIONS",
            title: "Freeze R1",
            body: "Immutable snapshot revision one.",
            source: { kind: "manual", projectId: projectA },
          });

          const providerThreadA = makeProviderThread({
            id: pt1Codex,
            threadId: thread1,
            providerInstanceId: CODEX_INSTANCE,
          });
          // Simulate mid-flight freeze BEFORE adding rev2, checking pending -> immutable revision lock.
          const pre = yield* memory.prepareDeliverySnapshot({
            projectId: projectA,
            threadId: thread1,
            appProviderThreadId: pt1Codex,
            providerInstanceId: CODEX_INSTANCE,
            nativeThreadId: "native:pt1",
          });
          assert.isTrue(pre.shouldDeliver);
          assert.equal(pre.snapshot?.revision, rev1.revision);
          assert.equal(pre.snapshot?.deliveryState, "pending");

          const rev2 = yield* memory.add({
            projectId: projectA,
            category: "LESSONS",
            title: "Later R2",
            body: "Added after freeze.",
            source: { kind: "manual", projectId: projectA },
          });
          assert.isAbove(rev2.revision, rev1.revision);

          const startInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: thread1,
            providerThread: providerThreadA,
            runId: RunId.make("run:turn-1"),
            attemptId: RunAttemptId.make("attempt:turn-1"),
            providerTurnId: ProviderTurnId.make("pturn:turn-1"),
            ordinal: 1,
            text: "First prompt",
            startTurnInputs: startInputs,
          });

          assert.equal(startInputs.length, 1);
          const sentPm = startInputs[0]?.appContext?.find(
            (entry) => entry.key === PROJECT_MEMORY_APP_CONTEXT_KEY,
          );
          assert.isDefined(sentPm);
          assert.include(sentPm!.text, "Freeze R1");
          assert.notInclude(sentPm!.text, "Later R2");

          const afterAccept = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: thread1,
            appProviderThreadId: pt1Codex,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(afterAccept.snapshot?.deliveryState, "accepted");
          assert.isNotNull(afterAccept.snapshot?.lastDeliveredAt);
          assert.equal(afterAccept.snapshot?.revision, rev1.revision);

          // Different providerInstanceId on the SAME thread freezes latest rev2 independently.
          const claudeInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: thread1,
            providerThread: makeProviderThread({
              id: pt1Claude,
              threadId: thread1,
              driver: CLAUDE_DRIVER,
              providerInstanceId: CLAUDE_INSTANCE,
            }),
            runId: RunId.make("run:turn-claude"),
            attemptId: RunAttemptId.make("attempt:turn-claude"),
            providerTurnId: ProviderTurnId.make("pturn:turn-claude"),
            ordinal: 2,
            text: "Claude prompt",
            startTurnInputs: claudeInputs,
          });
          const claudePm = claudeInputs[0]?.appContext?.find(
            (entry) => entry.key === PROJECT_MEMORY_APP_CONTEXT_KEY,
          );
          assert.include(claudePm?.text ?? "", "Later R2");

          // Different appProviderThreadId on same providerInstance freezes latest rev2 independently.
          const pt2Inputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: thread2,
            providerThread: makeProviderThread({
              id: pt2Codex,
              threadId: thread2,
              providerInstanceId: CODEX_INSTANCE,
            }),
            runId: RunId.make("run:turn-pt2"),
            attemptId: RunAttemptId.make("attempt:turn-pt2"),
            providerTurnId: ProviderTurnId.make("pturn:turn-pt2"),
            ordinal: 1,
            text: "Thread 2 prompt",
            startTurnInputs: pt2Inputs,
          });
          assert.include(
            pt2Inputs[0]?.appContext?.find((e) => e.key === PROJECT_MEMORY_APP_CONTEXT_KEY)?.text ??
              "",
            "Later R2",
          );

          // Different environment freezes independently.
          const envOther = EnvironmentId.make("environment:remote-freeze");
          const envOtherDecision = yield* policy.evaluateAccess({
            operation: "snapshot_inject",
            environmentId: envOther,
            projectId: projectA,
            threadId: thread1,
          });
          assert.equal(envOtherDecision.access.decision, "blocked");
          assert.equal(envOtherDecision.access.reason, "remote_environment");

          return { rev1Revision: rev1.revision };
        }).pipe(Effect.provide(runtimeLayer));

        // Rebuild completely fresh runtime services on the same SQLite DB (server restart simulation).
        const secondBootLayer = makeDeliveryRuntimeLayer({ databaseLayer: layerDbFile });
        yield* Effect.gen(function* () {
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const restartedInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: thread1,
            providerThread: makeProviderThread({
              id: pt1Codex,
              threadId: thread1,
              providerInstanceId: CODEX_INSTANCE,
            }),
            runId: RunId.make("run:turn-after-restart"),
            attemptId: RunAttemptId.make("attempt:turn-after-restart"),
            providerTurnId: ProviderTurnId.make("pturn:turn-after-restart"),
            ordinal: 2,
            text: "Second prompt after restart",
            startTurnInputs: restartedInputs,
          });

          assert.equal(restartedInputs.length, 1);
          assert.isUndefined(
            restartedInputs[0]?.appContext?.find((e) => e.key === PROJECT_MEMORY_APP_CONTEXT_KEY),
          );
          const snap = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: thread1,
            appProviderThreadId: pt1Codex,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(snap.snapshot?.deliveryState, "accepted");
          assert.equal(snap.snapshot?.revision, firstBoot.rev1Revision);
        }).pipe(Effect.provide(secondBootLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles dropped recovery, compaction redelivery, Codex >=0.171 vs <0.171, and /clear reset",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;

        const projectId = ProjectId.make("project:lifecycle");
        const threadDrop = ThreadId.make("thread:drop-recover");
        const threadCompact = ThreadId.make("thread:compact-redeliver");
        const threadClear = ThreadId.make("thread:clear-reset");
        yield* seedProjectAndThread(sql, { projectId, threadId: threadDrop });
        yield* seedProjectAndThread(sql, { projectId, threadId: threadCompact });
        yield* seedProjectAndThread(sql, { projectId, threadId: threadClear });

        const rev1 = yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Initial Fact",
          body: "Revision one rule.",
          source: { kind: "manual", projectId },
        });

        // 1. Failed turn transitions pending -> dropped; next healthy turn delivers frozen rev1 cleanly.
        const ptDrop = makeProviderThread({
          id: ProviderThreadId.make("pt:drop"),
          threadId: threadDrop,
        });
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadDrop,
          providerThread: ptDrop,
          runId: RunId.make("run:drop-1"),
          attemptId: RunAttemptId.make("attempt:drop-1"),
          providerTurnId: ProviderTurnId.make("pturn:drop-1"),
          ordinal: 1,
          text: "First fail",
          terminalStatus: "failed",
        });
        const droppedSnap = yield* memory.getFrozenSnapshot({
          projectId,
          threadId: threadDrop,
          appProviderThreadId: ptDrop.id,
          providerInstanceId: CODEX_INSTANCE,
        });
        assert.equal(droppedSnap.snapshot?.deliveryState, "dropped");
        assert.isNull(droppedSnap.snapshot?.lastDeliveredAt);

        const rev2 = yield* memory.add({
          projectId,
          category: "LESSONS",
          title: "Revision Two Fact",
          body: "Revision two rule.",
          source: { kind: "manual", projectId },
        });

        const dropRetryInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadDrop,
          providerThread: ptDrop,
          runId: RunId.make("run:drop-2"),
          attemptId: RunAttemptId.make("attempt:drop-2"),
          providerTurnId: ProviderTurnId.make("pturn:drop-2"),
          ordinal: 2,
          text: "Retry after drop",
          startTurnInputs: dropRetryInputs,
        });
        const recoveredText = dropRetryInputs[0]?.appContext?.[0]?.text ?? "";
        assert.include(recoveredText, "Initial Fact");
        assert.notInclude(recoveredText, "Revision Two Fact");
        const acceptedAfterDrop = yield* memory.getFrozenSnapshot({
          projectId,
          threadId: threadDrop,
          appProviderThreadId: ptDrop.id,
          providerInstanceId: CODEX_INSTANCE,
        });
        assert.equal(acceptedAfterDrop.snapshot?.deliveryState, "accepted");
        assert.equal(acceptedAfterDrop.snapshot?.revision, rev1.revision);

        // 2. Non-preserving compaction flips to redeliverable-after-compaction and resends SAME frozen revision;
        //    preserving compaction (Codex >= 0.171) stays accepted.
        const ptCompactOld = makeProviderThread({
          id: ProviderThreadId.make("pt:compact-old"),
          threadId: threadCompact,
        });
        const ptCompactPreserving = makeProviderThread({
          id: ProviderThreadId.make("pt:compact-0171"),
          threadId: threadCompact,
        });
        const compactOldTurn1: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadCompact,
          providerThread: ptCompactOld,
          runId: RunId.make("run:c-old-1"),
          attemptId: RunAttemptId.make("attempt:c-old-1"),
          providerTurnId: ProviderTurnId.make("pturn:c-old-1"),
          ordinal: 1,
          text: "Initial",
          compactionPreservesAppContext: false,
          emitMidTurnCompaction: true,
          startTurnInputs: compactOldTurn1,
        });
        // Because mid-turn compaction occurred during Turn 1, finalizeRootRun must NOT overwrite redeliverable state.
        const postMidCompact = yield* memory.getFrozenSnapshot({
          projectId,
          threadId: threadCompact,
          appProviderThreadId: ptCompactOld.id,
          providerInstanceId: CODEX_INSTANCE,
        });
        assert.equal(postMidCompact.snapshot?.deliveryState, "redeliverable-after-compaction");
        assert.equal(postMidCompact.snapshot?.revision, rev2.revision);

        yield* memory.add({
          projectId,
          category: "INDEX",
          title: "Revision Three Fact",
          body: "Revision three must not replace frozen rev2 on compaction redelivery.",
          source: { kind: "manual", projectId },
        });
        const compactOldTurn2: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadCompact,
          providerThread: ptCompactOld,
          runId: RunId.make("run:c-old-2"),
          attemptId: RunAttemptId.make("attempt:c-old-2"),
          providerTurnId: ProviderTurnId.make("pturn:c-old-2"),
          ordinal: 2,
          text: "Post compaction",
          compactionPreservesAppContext: false,
          startTurnInputs: compactOldTurn2,
        });
        const redeliveredText = compactOldTurn2[0]?.appContext?.[0]?.text ?? "";
        assert.include(redeliveredText, "Revision Two Fact");
        assert.notInclude(redeliveredText, "Revision Three Fact");

        // Preserving adapter (Codex >= 0.171) stays accepted across compaction.
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadCompact,
          providerThread: ptCompactPreserving,
          runId: RunId.make("run:c-new-1"),
          attemptId: RunAttemptId.make("attempt:c-new-1"),
          providerTurnId: ProviderTurnId.make("pturn:c-new-1"),
          ordinal: 3,
          text: "First >=0.171",
          compactionPreservesAppContext: true,
        });
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadCompact,
          providerThread: ptCompactPreserving,
          runId: RunId.make("run:c-new-2"),
          attemptId: RunAttemptId.make("attempt:c-new-2"),
          providerTurnId: ProviderTurnId.make("pturn:c-new-2"),
          ordinal: 4,
          text: "Compacting turn",
          compactionPreservesAppContext: true,
          emitMidTurnCompaction: true,
        });
        const compactNewTurn3: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadCompact,
          providerThread: ptCompactPreserving,
          runId: RunId.make("run:c-new-3"),
          attemptId: RunAttemptId.make("attempt:c-new-3"),
          providerTurnId: ProviderTurnId.make("pturn:c-new-3"),
          ordinal: 5,
          text: "After >=0.171 compaction",
          compactionPreservesAppContext: true,
          startTurnInputs: compactNewTurn3,
        });
        assert.isUndefined(
          compactNewTurn3[0]?.appContext?.find((e) => e.key === PROJECT_MEMORY_APP_CONTEXT_KEY),
        );

        // 3. /clear resets frozen snapshot: /clear itself sends no appContext; next turn freezes latest rev3!
        const ptClear = makeProviderThread({
          id: ProviderThreadId.make("pt:clear"),
          threadId: threadClear,
        });
        // Freeze rev3 on initial turn? First freeze rev2 via drop or directly before rev3, then add rev4 after Turn 1.
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadClear,
          providerThread: ptClear,
          runId: RunId.make("run:clear-1"),
          attemptId: RunAttemptId.make("attempt:clear-1"),
          providerTurnId: ProviderTurnId.make("pturn:clear-1"),
          ordinal: 1,
          text: "Before clear",
        });
        const rev4 = yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Post Clear R4",
          body: "Fresh memory after clear.",
          source: { kind: "manual", projectId },
        });
        const clearTurnInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadClear,
          providerThread: ptClear,
          runId: RunId.make("run:clear-cmd"),
          attemptId: RunAttemptId.make("attempt:clear-cmd"),
          providerTurnId: ProviderTurnId.make("pturn:clear-cmd"),
          ordinal: 2,
          text: "/clear",
          startTurnInputs: clearTurnInputs,
        });
        assert.isUndefined(
          clearTurnInputs[0]?.appContext?.find((e) => e.key === PROJECT_MEMORY_APP_CONTEXT_KEY),
        );
        const snapAfterClear = yield* memory.getFrozenSnapshot({
          projectId,
          threadId: threadClear,
          appProviderThreadId: ptClear.id,
          providerInstanceId: CODEX_INSTANCE,
        });
        assert.equal(snapAfterClear.snapshot?.deliveryState, "dropped");
        assert.isNotNull(snapAfterClear.snapshot?.lastDeliveredAt);

        const afterClearPromptInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId: threadClear,
          providerThread: ptClear,
          runId: RunId.make("run:clear-3"),
          attemptId: RunAttemptId.make("attempt:clear-3"),
          providerTurnId: ProviderTurnId.make("pturn:clear-3"),
          ordinal: 3,
          text: "Fresh prompt after /clear",
          startTurnInputs: afterClearPromptInputs,
        });
        const postClearPm = afterClearPromptInputs[0]?.appContext?.find(
          (e) => e.key === PROJECT_MEMORY_APP_CONTEXT_KEY,
        );
        assert.include(postClearPm?.text ?? "", "Post Clear R4");
        const finalClearSnap = yield* memory.getFrozenSnapshot({
          projectId,
          threadId: threadClear,
          appProviderThreadId: ptClear.id,
          providerInstanceId: CODEX_INSTANCE,
        });
        assert.equal(finalClearSnap.snapshot?.revision, rev4.revision);
        assert.equal(finalClearSnap.snapshot?.deliveryState, "accepted");
      }).pipe(Effect.provide(makeDeliveryRuntimeLayer())),
  );

  it.effect(
    "immediately blocks on disable, clear(), cross-project thread move, guest share, webhook, and steer",
    () =>
      Effect.gen(function* () {
        const steeredPayloads: Array<ProviderAdapter.ProviderAdapterSteerInput> = [];
        let shouldFailNextSteer = false;

        const mockSession = {
          instanceId: CODEX_INSTANCE,
          driver: CODEX_DRIVER,
          providerSessionId: ProviderSessionId.make("session:steer"),
          events: Stream.never,
          steerTurn: (steerInput: ProviderAdapter.ProviderAdapterSteerInput) =>
            shouldFailNextSteer
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver: CODEX_DRIVER,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                  }),
                )
              : Effect.sync(() => {
                  steeredPayloads.push(steerInput);
                }),
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;

        const sessionManagerLayer = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () => Effect.succeedSome(mockSession),
        });

        const projectOff = ProjectId.make("project:block-off");
        const layer = makeDeliveryRuntimeLayer({
          projectOverrides: { [projectOff]: { projectMemoryMode: "off" } },
          providerSessionManagerLayer: sessionManagerLayer,
        });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const eventSink = yield* EventSink.EventSinkV2;
          const turnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;

          const projectA = ProjectId.make("project:move-a");
          const projectB = ProjectId.make("project:move-b");
          const threadMove = ThreadId.make("thread:move-x");
          const threadModeOff = ThreadId.make("thread:mode-off");
          const threadClear = ThreadId.make("thread:mem-clear");
          const threadGuest = ThreadId.make("thread:guest-share");
          const threadWebhook = ThreadId.make("thread:webhook");
          const threadToggle = ThreadId.make("thread:toggle");

          yield* seedProjectAndThread(sql, { projectId: projectA, threadId: threadMove });
          yield* seedProjectAndThread(sql, {
            projectId: projectB,
            threadId: ThreadId.make("thread:b-idle"),
          });
          yield* seedProjectAndThread(sql, { projectId: projectOff, threadId: threadModeOff });
          yield* seedProjectAndThread(sql, { projectId: projectA, threadId: threadClear });
          yield* seedProjectAndThread(sql, {
            projectId: projectA,
            threadId: threadGuest,
            threadPayloadExtra: { guestShare: { mode: "read_only" } },
          });
          yield* seedProjectAndThread(sql, {
            projectId: projectA,
            threadId: threadWebhook,
            webhookTaskId: "task:webhook:1",
          });
          yield* seedProjectAndThread(sql, { projectId: projectA, threadId: threadToggle });

          yield* memory.add({
            projectId: projectA,
            category: "DECISIONS",
            title: "Project A Secret",
            body: "Only valid in Project A.",
            source: { kind: "manual", projectId: projectA },
          });
          yield* memory.add({
            projectId: projectB,
            category: "INDEX",
            title: "Project B Fact",
            body: "Belongs to Project B.",
            source: { kind: "manual", projectId: projectB },
          });

          // 1. Project mode = off immediately blocks injection.
          const modeOffInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectOff,
            threadId: threadModeOff,
            providerThread: makeProviderThread({
              id: ProviderThreadId.make("pt:mode-off"),
              threadId: threadModeOff,
            }),
            runId: RunId.make("run:off"),
            attemptId: RunAttemptId.make("attempt:off"),
            providerTurnId: ProviderTurnId.make("pturn:off"),
            ordinal: 1,
            text: "Should omit memory",
            startTurnInputs: modeOffInputs,
          });
          assert.isUndefined(modeOffInputs[0]?.appContext);

          // 2. Guest-shared and webhook turns block injection.
          const guestInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: threadGuest,
            providerThread: makeProviderThread({
              id: ProviderThreadId.make("pt:guest"),
              threadId: threadGuest,
            }),
            runId: RunId.make("run:guest"),
            attemptId: RunAttemptId.make("attempt:guest"),
            providerTurnId: ProviderTurnId.make("pturn:guest"),
            ordinal: 1,
            text: "Guest thread prompt",
            startTurnInputs: guestInputs,
          });
          assert.isUndefined(guestInputs[0]?.appContext);

          const webhookInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: threadWebhook,
            providerThread: makeProviderThread({
              id: ProviderThreadId.make("pt:webhook"),
              threadId: threadWebhook,
            }),
            runId: RunId.make("run:webhook"),
            attemptId: RunAttemptId.make("attempt:webhook"),
            providerTurnId: ProviderTurnId.make("pturn:webhook"),
            ordinal: 1,
            text: "Webhook prompt",
            scheduledTaskId: "task:webhook:1",
            startTurnInputs: webhookInputs,
          });
          assert.isUndefined(webhookInputs[0]?.appContext);

          // 3. Cross-project move: freeze in A -> move thread to B via EventSink -> A row drops immediately,
          //    and next turn in B delivers only Project B memory (never Project A).
          const ptMove = makeProviderThread({
            id: ProviderThreadId.make("pt:move"),
            threadId: threadMove,
          });
          yield* memory.prepareDeliverySnapshot({
            projectId: projectA,
            threadId: threadMove,
            appProviderThreadId: ptMove.id,
            providerInstanceId: CODEX_INSTANCE,
          });
          const moveOccurredAt = DateTime.makeUnsafe("2026-12-01T10:05:00.000Z");
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("evt:move-project"),
                type: "thread.metadata-updated",
                threadId: threadMove,
                occurredAt: moveOccurredAt,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadMove,
                  projectId: projectB,
                  title: "Moved thread",
                  providerInstanceId: CODEX_INSTANCE,
                  modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: null,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadMove,
                  },
                  forkedFrom: null,
                  createdAt: moveOccurredAt,
                  updatedAt: moveOccurredAt,
                  archivedAt: null,
                  deletedAt: null,
                  settledOverride: null,
                  settledAt: null,
                } as unknown as OrchestrationV2AppThread,
              },
            ],
          });

          const droppedA = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: threadMove,
            appProviderThreadId: ptMove.id,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(droppedA.snapshot?.deliveryState, "dropped");

          const moveTurnInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectB,
            threadId: threadMove,
            providerThread: ptMove,
            runId: RunId.make("run:moved-b"),
            attemptId: RunAttemptId.make("attempt:moved-b"),
            providerTurnId: ProviderTurnId.make("pturn:moved-b"),
            ordinal: 1,
            text: "In project B now",
            startTurnInputs: moveTurnInputs,
          });
          const movedText = moveTurnInputs[0]?.appContext?.[0]?.text ?? "";
          assert.include(movedText, "Project B Fact");
          assert.notInclude(movedText, "Project A Secret");

          // 4. Steer path: mid-turn compaction -> steer redelivery, failed steer rollback, disable blocks steer immediately.
          const ptToggle = ProviderThreadId.make("pt:toggle");
          const ptTurnToggle = ProviderTurnId.make("pturn:toggle");
          const runToggle = RunId.make("run:toggle");
          const attemptToggle = RunAttemptId.make("attempt:toggle");
          const msgSteer1 = MessageId.make("msg:steer-1");
          const msgSteer2 = MessageId.make("msg:steer-2");
          const sessionToggle = ProviderSessionId.make("session:steer");
          const providerThreadToggle = makeProviderThread({
            id: ptToggle,
            threadId: threadToggle,
            providerSessionId: sessionToggle,
          });

          // Mark snapshot compacted in DB + insert running run/turn/steer messages in projection tables for steer().
          yield* memory.prepareDeliverySnapshot({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
          });
          yield* memory.markFrozenSnapshotDeliveryState({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
            deliveryState: "redeliverable-after-compaction",
          });

          const insertSteerProjection = Effect.fnUntraced(function* (
            msgId: MessageId,
            text: string,
          ) {
            yield* sql`
              INSERT OR REPLACE INTO orchestration_v2_projection_provider_threads (
                provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, driver, provider_instance_id, payload_json
              )
              VALUES (
                ${ptToggle}, ${threadToggle}, NULL, 'codex', ${sessionToggle}, 'active', 1, 1, ${NOW}, 'codex', ${CODEX_INSTANCE},
                ${JSON.stringify({
                  ...providerThreadToggle,
                  status: "active",
                  createdAt: DateTime.makeUnsafe(NOW),
                  updatedAt: DateTime.makeUnsafe(NOW),
                })}
              )
            `;
            yield* sql`
              INSERT OR REPLACE INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
              )
              VALUES (
                ${runToggle}, ${threadToggle}, 1, 'codex', ${ptToggle}, 'running', ${NOW}, NULL, ${CODEX_INSTANCE},
                ${JSON.stringify({
                  id: runToggle,
                  threadId: threadToggle,
                  ordinal: 1,
                  providerInstanceId: CODEX_INSTANCE,
                  modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
                  providerThreadId: ptToggle,
                  userMessageId: msgId,
                  rootNodeId: NodeId.make("node:toggle"),
                  activeAttemptId: attemptToggle,
                  status: "running",
                  requestedAt: NOW,
                  startedAt: NOW,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                })}
              )
            `;
            yield* sql`
              INSERT OR REPLACE INTO orchestration_v2_projection_run_attempts (
                attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
                provider_thread_id, provider_turn_id, status, payload_json
              ) VALUES (
                ${attemptToggle}, ${threadToggle}, ${runToggle}, 1, 'node:toggle', 'codex',
                ${ptToggle}, ${ptTurnToggle}, 'running',
                ${JSON.stringify({
                  id: attemptToggle,
                  runId: runToggle,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node:toggle"),
                  providerInstanceId: CODEX_INSTANCE,
                  providerThreadId: ptToggle,
                  providerTurnId: ptTurnToggle,
                  reason: "initial",
                  status: "running",
                  startedAt: NOW,
                  completedAt: null,
                })}
              )
            `;
            yield* sql`
              INSERT OR REPLACE INTO orchestration_v2_projection_provider_turns (
                provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
              )
              VALUES (
                ${ptTurnToggle}, ${threadToggle}, ${ptToggle}, ${NodeId.make("node:toggle")}, ${attemptToggle}, 1, 'running', ${NOW}, NULL,
                ${JSON.stringify({
                  id: ptTurnToggle,
                  providerThreadId: ptToggle,
                  nodeId: NodeId.make("node:toggle"),
                  runAttemptId: attemptToggle,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: NOW,
                  completedAt: null,
                })}
              )
            `;
            yield* sql`
              INSERT OR REPLACE INTO orchestration_v2_projection_messages (
                message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
              )
              VALUES (
                ${msgId}, ${threadToggle}, ${runToggle}, ${NodeId.make("node:toggle")}, 'user', 0, ${NOW}, ${NOW},
                ${JSON.stringify({
                  id: msgId,
                  threadId: threadToggle,
                  runId: runToggle,
                  nodeId: NodeId.make("node:toggle"),
                  role: "user",
                  text,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                  streaming: false,
                  createdAt: DateTime.makeUnsafe(NOW),
                  updatedAt: DateTime.makeUnsafe(NOW),
                } satisfies Partial<OrchestrationV2ConversationMessage>)}
              )
            `;
          });

          yield* insertSteerProjection(msgSteer1, "Steer 1 fails");
          shouldFailNextSteer = true;
          const steerFail = yield* Effect.exit(
            turnControl.steer({
              threadId: threadToggle,
              providerSessionId: sessionToggle,
              providerThreadId: ptToggle,
              providerTurnId: ptTurnToggle,
              messageId: msgSteer1,
            }),
          );
          assert.isTrue(steerFail._tag === "Failure");
          // Declined steer reverts pending back to redeliverable-after-compaction!
          const afterFailedSteer = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(afterFailedSteer.snapshot?.deliveryState, "redeliverable-after-compaction");

          // Succeeding steer sends project_memory via appContext and settles its delivery nonce to accepted.
          shouldFailNextSteer = false;
          yield* turnControl.steer({
            threadId: threadToggle,
            providerSessionId: sessionToggle,
            providerThreadId: ptToggle,
            providerTurnId: ptTurnToggle,
            messageId: msgSteer1,
          });
          assert.equal(steeredPayloads.length, 1);
          assert.include(steeredPayloads[0]?.appContext?.[0]?.text ?? "", "Project A Secret");
          const afterSucceededSteer = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(afterSucceededSteer.snapshot?.deliveryState, "accepted");

          // If Turn 1's startTurn already owns 'pending', a failed concurrent steer must NOT drop it or clobber its nonce.
          yield* memory.markFrozenSnapshotDeliveryState({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
            deliveryState: "redeliverable-after-compaction",
          });
          const turn1Pending = yield* memory.prepareDeliverySnapshot({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(turn1Pending.snapshot?.deliveryState, "pending");
          assert.isString(turn1Pending.snapshot?.deliveryNonce);

          shouldFailNextSteer = true;
          const concurrentFail = yield* Effect.exit(
            turnControl.steer({
              threadId: threadToggle,
              providerSessionId: sessionToggle,
              providerThreadId: ptToggle,
              providerTurnId: ptTurnToggle,
              messageId: msgSteer1,
            }),
          );
          assert.isTrue(concurrentFail._tag === "Failure");
          const stillPendingAfterConcurrentFail = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(stillPendingAfterConcurrentFail.snapshot?.deliveryState, "pending");
          assert.equal(
            stillPendingAfterConcurrentFail.snapshot?.deliveryNonce,
            turn1Pending.snapshot?.deliveryNonce,
          );
          shouldFailNextSteer = false;

          // Disabling project memory mid-turn immediately blocks a subsequent steer and drops pending!
          yield* settings.updateSettings({
            projectSettingsOverrides: { [projectA]: { projectMemoryMode: "off" } },
          });
          yield* insertSteerProjection(msgSteer2, "Steer 2 while disabled");
          yield* turnControl.steer({
            threadId: threadToggle,
            providerSessionId: sessionToggle,
            providerThreadId: ptToggle,
            providerTurnId: ptTurnToggle,
            messageId: msgSteer2,
          });
          assert.equal(steeredPayloads.length, 2);
          assert.isUndefined(steeredPayloads[1]?.appContext);
          const droppedBySteer = yield* memory.getFrozenSnapshot({
            projectId: projectA,
            threadId: threadToggle,
            appProviderThreadId: ptToggle,
            providerInstanceId: CODEX_INSTANCE,
          });
          assert.equal(droppedBySteer.snapshot?.deliveryState, "dropped");

          // clear() bumps generation and blocks any previously pending snapshot on threadClear.
          yield* settings.updateSettings({
            projectSettingsOverrides: { [projectA]: { projectMemoryMode: "auto" } },
          });
          const ptClear = makeProviderThread({
            id: ProviderThreadId.make("pt:mem-clear"),
            threadId: threadClear,
          });
          yield* memory.prepareDeliverySnapshot({
            projectId: projectA,
            threadId: threadClear,
            appProviderThreadId: ptClear.id,
            providerInstanceId: CODEX_INSTANCE,
          });
          yield* memory.clear({ projectId: projectA });
          const clearBlockedInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: threadClear,
            providerThread: ptClear,
            runId: RunId.make("run:after-mem-clear"),
            attemptId: RunAttemptId.make("attempt:after-mem-clear"),
            providerTurnId: ProviderTurnId.make("pturn:after-mem-clear"),
            ordinal: 1,
            text: "After memory clear",
            startTurnInputs: clearBlockedInputs,
          });
          assert.lengthOf(clearBlockedInputs[0]?.appContext ?? [], 1);
          const clearedText = clearBlockedInputs[0]?.appContext?.[0]?.text ?? "";
          assert.notInclude(clearedText, "Project A Secret");
          assert.include(clearedText, 'active-count="0"');
          assert.include(clearedText, 'archived-count="1"');
          assert.include(clearedText, "[Memory tools]");

          // Purging archived entries leaves zero active and zero archived entries, so delivery becomes empty.
          yield* memory.purge({ projectId: projectA, confirmProjectId: projectA });
          const purgeBlockedInputs: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
          yield* runRootTurnWithScriptedSession({
            projectId: projectA,
            threadId: threadClear,
            providerThread: ptClear,
            runId: RunId.make("run:after-mem-purge"),
            attemptId: RunAttemptId.make("attempt:after-mem-purge"),
            providerTurnId: ProviderTurnId.make("pturn:after-mem-purge"),
            ordinal: 2,
            text: "After memory purge",
            startTurnInputs: purgeBlockedInputs,
          });
          assert.isUndefined(purgeBlockedInputs[0]?.appContext);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "coordinates handoffBudget delta-only when newly sent and runs /compact without blocking flush",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
        const deps = {
          projectMemory: Option.some(memory),
          accessPolicy: Option.some(policy),
        };

        const projectId = ProjectId.make("project:budget");
        const threadId = ThreadId.make("thread:budget");
        yield* seedProjectAndThread(sql, { projectId, threadId });
        yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Budget Fact",
          body: "X".repeat(2_000),
          source: { kind: "manual", projectId },
        });

        const ptPreserving = makeProviderThread({
          id: ProviderThreadId.make("pt:budget-preserving"),
          threadId,
        });
        const ptNonPreserving = makeProviderThread({
          id: ProviderThreadId.make("pt:budget-non-preserving"),
          threadId,
        });

        const baseBudgetInput = {
          tokenCap: 128_000,
          modelContextWindow: 50_000,
          userText: "Hello",
          attachments: [],
          providerThread: ptPreserving,
          nativeContextEstimate: 0,
        };
        const baselineBudget = handoffBudget(baseBudgetInput);

        // 1. Normal first turn (not yet delivered): charges exact memory text + wrapper bytes!
        const firstTurnBytes = yield* estimateTurnProjectMemoryBytes(deps, {
          projectId,
          threadId,
          providerThread: ptPreserving,
          message: {
            text: "Hello",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const peek = yield* memory.peekDeliverySnapshot({
          projectId,
          threadId,
          appProviderThreadId: ptPreserving.id,
          providerInstanceId: CODEX_INSTANCE,
        });
        assert.isTrue(peek.shouldDeliver);
        const expectedBytes = estimateProjectMemoryAppContextEntryBytes(
          toProjectMemoryAppContextEntry(peek.snapshot!),
        );
        assert.equal(firstTurnBytes, expectedBytes);
        assert.isAbove(firstTurnBytes, 2_000);
        const budgetWithPm = handoffBudget({
          ...baseBudgetInput,
          additionalContextBytes: firstTurnBytes,
        });
        assert.equal(baselineBudget - budgetWithPm, firstTurnBytes);

        // 2. /compact, /clear, and unprompted resume charge 0 additional bytes.
        assert.equal(
          yield* estimateTurnProjectMemoryBytes(deps, {
            projectId,
            threadId,
            providerThread: ptPreserving,
            message: {
              text: "/compact",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          }),
          0,
        );
        assert.equal(
          yield* estimateTurnProjectMemoryBytes(deps, {
            projectId,
            threadId,
            providerThread: ptPreserving,
            message: {
              text: "/clear",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          }),
          0,
        );
        assert.equal(
          yield* estimateTurnProjectMemoryBytes(deps, {
            projectId,
            threadId,
            providerThread: ptPreserving,
            resume: true,
            message: {
              text: "Hello",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          }),
          0,
        );

        // 3. Deliver on Turn 1 -> accepted -> continuation Turn 2 charges 0 additional bytes!
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId,
          providerThread: ptPreserving,
          runId: RunId.make("run:budget-1"),
          attemptId: RunAttemptId.make("attempt:budget-1"),
          providerTurnId: ProviderTurnId.make("pturn:budget-1"),
          ordinal: 1,
          text: "Hello",
          compactionPreservesAppContext: true,
        });
        const continuationBytes = yield* estimateTurnProjectMemoryBytes(deps, {
          projectId,
          threadId,
          providerThread: ptPreserving,
          message: {
            text: "Follow-up",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        assert.equal(continuationBytes, 0);

        // 4. Non-preserving adapter post-compaction: Turn 3 will redeliver, so budget includes bytes again!
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId,
          providerThread: ptNonPreserving,
          runId: RunId.make("run:budget-np-1"),
          attemptId: RunAttemptId.make("attempt:budget-np-1"),
          providerTurnId: ProviderTurnId.make("pturn:budget-np-1"),
          ordinal: 2,
          text: "Start np",
          compactionPreservesAppContext: false,
          emitMidTurnCompaction: true,
        });
        const redeliverBytes = yield* estimateTurnProjectMemoryBytes(deps, {
          projectId,
          threadId,
          providerThread: ptNonPreserving,
          message: {
            text: "After compaction",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        assert.isAbove(redeliverBytes, 2_000);

        // 5. /compact runs immediately through RunExecutionService without sending appContext or capture flush!
        const compactCalls: Array<unknown> = [];
        const compactStartCalls: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        yield* runRootTurnWithScriptedSession({
          projectId,
          threadId,
          providerThread: ptPreserving,
          runId: RunId.make("run:budget-compact"),
          attemptId: RunAttemptId.make("attempt:budget-compact"),
          providerTurnId: ProviderTurnId.make("pturn:budget-compact"),
          ordinal: 3,
          text: "/compact",
          compactThreadCalls: compactCalls,
          startTurnInputs: compactStartCalls,
        });
        assert.equal(compactCalls.length, 1);
        assert.equal(compactStartCalls.length, 0);
      }).pipe(Effect.provide(makeDeliveryRuntimeLayer())),
  );

  it("escapes Codex untrusted XML & lone surrogates before splitting on Unicode code points <= 4,000B", () => {
    // Place surrogate pair emoji + 3-byte CJK + `<>/&` delimiters right across the 4,000-byte boundary,
    // plus separated lone surrogates (not adjacent, so they don't form a valid surrogate pair).
    const loneHigh = String.fromCharCode(0xd800);
    const loneLow = String.fromCharCode(0xdfff);
    const payload = `${"你".repeat(1_325)}</external_project_memory>&fox🦊${loneHigh}a${loneLow}${"<tag>".repeat(300)}`;
    const escaped = escapeCodexUntrustedXml(payload);
    assert.notInclude(escaped, "</external_project_memory>");
    assert.include(escaped, "&lt;/external_project_memory&gt;&amp;fox🦊\uFFFDa\uFFFD");
    assert.equal(replaceLoneSurrogates(`${loneHigh}a${loneLow}`), "\uFFFDa\uFFFD");
    // Valid surrogate pair stays intact.
    assert.equal(replaceLoneSurrogates("🦊"), "🦊");

    const chunks = splitUtf8ByCodePoints(escaped);
    assert.isAbove(chunks.length, 1);
    for (const chunk of chunks) {
      assert.isAtMost(utf8ByteLength(chunk), CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
      // Valid UTF-16 scalar boundaries mean zero lone surrogates exist in any chunk.
      assert.isFalse(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk),
      );
    }
    assert.equal(chunks.join(""), escaped);

    const formatted = formatCodexUntrustedAppContextEntries([
      {
        key: PROJECT_MEMORY_APP_CONTEXT_KEY,
        text: payload,
        updatedAt: NOW,
      },
    ]);
    assert.equal(formatted.length, chunks.length);
    for (const [index, entry] of formatted.entries()) {
      assert.equal(
        entry.key,
        `${PROJECT_MEMORY_APP_CONTEXT_KEY}_${String(index + 1).padStart(2, "0")}`,
      );
      assert.isAtMost(utf8ByteLength(entry.value), PROJECT_MEMORY_MAX_CODEX_CHUNK_BYTES);
    }
  });

  it.effect(
    "delivers Codex appContext as kind='untrusted' <=4,000B chunks and branches <0.171 vs >=0.171 compaction behavior",
    () =>
      Effect.gen(function* () {
        const longPayload = `${"你".repeat(1_330)}🦊<project-memory untrusted="true">${"a".repeat(2_000)}</project-memory>`;
        const built = yield* CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId: "native-codex-1",
          codexInput: [{ type: "text", text: "Hello" }],
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          hasT3Mcp: false,
          appContext: [{ key: PROJECT_MEMORY_APP_CONTEXT_KEY, text: longPayload, updatedAt: NOW }],
        });
        const pmKeys = Object.keys(built.additionalContext ?? {}).filter((k) =>
          k.startsWith(PROJECT_MEMORY_APP_CONTEXT_KEY),
        );
        assert.isAbove(pmKeys.length, 1);
        for (const key of pmKeys) {
          const entry = built.additionalContext?.[key];
          assert.equal(entry?.kind, "untrusted");
          assert.isAtMost(
            utf8ByteLength(entry?.value ?? ""),
            CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          );
        }

        // Open real CodexAdapterV2 sessions against fake Codex app-server clients for <0.171 and >=0.171.
        const openCodexForUserAgent = Effect.fnUntraced(function* (userAgent: string) {
          const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
          const adapter = yield* CodexAdapter.makeCodexAdapter({
            instanceId: CODEX_INSTANCE,
            settings: DEFAULT_CODEX_SETTINGS,
            environment: {},
            digest: yield* Digest.Digest,
            fileSystem: yield* FileSystem.FileSystem,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            serverConfig: yield* ServerConfig.ServerConfig,
            sampleUsage: { record: () => Effect.void },
            clientFactory: {
              open: () =>
                Effect.succeed({
                  awaitTermination: Effect.never,
                  notify: () => Effect.void,
                  handleServerRequest: () => Effect.void,
                  handleServerNotification: () => Effect.void,
                  handleUnknownServerRequest: () => Effect.void,
                  handleUnknownServerNotification: () => Effect.void,
                  events: Stream.never,
                  stop: Effect.void,
                  raw: {
                    request: () => Effect.die("unused raw"),
                  },
                  request: (method: string, params: unknown) =>
                    Effect.sync(() => {
                      requests.push({ method, params });
                      if (method === "initialize") return { userAgent };
                      if (method === "config/read") {
                        return { config: { mcp_servers: {} }, origins: {} };
                      }
                      if (method === "thread/start") {
                        return {
                          thread: {
                            id: `native:${userAgent}`,
                            createdAt: 1_700_000_000,
                            updatedAt: 1_700_000_000,
                            turns: [],
                          },
                          model: "gpt-5.4",
                        };
                      }
                      if (method === "turn/start") {
                        return { turn: { id: "turn-1", items: [], status: "inProgress" } };
                      }
                      if (method === "turn/steer") {
                        return {};
                      }
                      return {};
                    }),
                } as never),
            },
          });
          const runtime = yield* adapter.openSession({
            threadId: ThreadId.make(`thread:codex:${userAgent}`),
            providerSessionId: ProviderSessionId.make(`ps:codex:${userAgent}`),
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            },
          });
          const pThread = yield* runtime.ensureThread({
            threadId: ThreadId.make(`thread:codex:${userAgent}`),
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            },
          });
          return { runtime, pThread, requests };
        });

        const oldCodex = yield* openCodexForUserAgent("T3 Code/0.170.0");
        assert.isFalse(oldCodex.runtime.compactionPreservesAppContext?.());
        const newCodex = yield* openCodexForUserAgent("T3 Code/0.171.0");
        assert.isTrue(newCodex.runtime.compactionPreservesAppContext?.());

        // Exercise real steerTurn escaping + <= 4,000B chunking on oldCodex active turn.
        const nextStartedTurn = Stream.runHead(
          oldCodex.runtime.events.pipe(
            Stream.filter(
              (
                event,
              ): event is Extract<
                ProviderAdapter.ProviderAdapterEvent,
                { type: "provider_turn.updated" }
              > => event.type === "provider_turn.updated",
            ),
          ),
        );
        const oldCodexThreadId = oldCodex.pThread.appThreadId!;
        yield* oldCodex.runtime.startTurn({
          appThread: {
            id: oldCodexThreadId,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: oldCodexThreadId,
            },
          } as OrchestrationV2AppThread,
          threadId: oldCodexThreadId,
          runId: RunId.make("run:codex-steer-base"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:codex-steer-base"),
          rootNodeId: NodeId.make("node:codex-steer-base"),
          providerThread: oldCodex.pThread,
          message: {
            messageId: MessageId.make("msg:codex-steer-base"),
            text: "Start turn",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
        });
        const startedTurnOpt = yield* nextStartedTurn;
        assert.isTrue(Option.isSome(startedTurnOpt));
        yield* oldCodex.runtime.steerTurn({
          threadId: oldCodexThreadId,
          runId: RunId.make("run:codex-steer-base"),
          providerThread: oldCodex.pThread,
          providerTurnId: Option.getOrThrow(startedTurnOpt).providerTurn.id,
          appContext: [{ key: PROJECT_MEMORY_APP_CONTEXT_KEY, text: longPayload, updatedAt: NOW }],
          message: {
            messageId: MessageId.make("msg:codex-steer-1"),
            text: "Steer now",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const steerReq = oldCodex.requests.find((req) => req.method === "turn/steer");
        if (!steerReq) {
          assert.fail("Expected turn/steer request");
        }
        const steerInputs = (
          steerReq.params as { readonly input: ReadonlyArray<{ readonly text?: string }> }
        ).input;
        assert.isAbove(steerInputs.length, 2);
        const chunkInputs = steerInputs.slice(0, -1);
        for (const item of chunkInputs) {
          assert.include(item.text ?? "", "&lt;");
          const inner = (item.text ?? "").replace(/^<external_[^>]+>|<\/external_[^>]+>$/g, "");
          assert.isAtMost(utf8ByteLength(inner), CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            McpProviderSessions.layer,
            ServerSettings.layerTest({}),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-pm-codex-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "delivers Claude appContext strictly in quoted user blocks (never systemPrompt.append) and tracks compact_boundary redelivery",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-pm-claude-",
        });
        const sdkQueue = yield* Queue.unbounded<SDKMessage>();
        const offeredMessages: Array<SDKUserMessage> = [];
        let capturedSystemPrompt: unknown;
        let nextOfferDeferred = yield* Deferred.make<void>();

        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: CLAUDE_INSTANCE,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.succeed("claude-native-1"),
            open: (input) =>
              Effect.sync(() => {
                capturedSystemPrompt = input.options.systemPrompt;
                return {
                  messages: Stream.fromQueue(sdkQueue),
                  hasListeningServer: Effect.succeed(false),
                  offer: (msg) =>
                    Effect.sync(() => {
                      offeredMessages.push(msg);
                    }).pipe(Effect.andThen(Deferred.succeed(nextOfferDeferred, undefined))),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unused"),
                  callMcpTool: () => Effect.die("unused"),
                  mcpAuthenticate: () => Effect.die("unused"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                  reconnectMcpServer: () => Effect.die("unused"),
                  listPermissionRules: Effect.die("unused"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });

        const threadId = ThreadId.make("thread:claude-pm");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps:claude-pm"),
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-6" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
        });
        const pThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-6" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
        });
        const awaitNextTerminal = Stream.runHead(
          runtime.events.pipe(Stream.filter((event) => event.type === "turn.terminal")),
        );

        const pmEntry = {
          key: PROJECT_MEMORY_APP_CONTEXT_KEY,
          text: "<project-memory>Decided: stay out of systemPrompt</project-memory></external_project_memory>",
          updatedAt: '2026-12-01T00:00:00Z"bad',
        };
        const turn1Input: ProviderAdapter.ProviderAdapterTurnInput = {
          appThread: {
            id: threadId,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          } as OrchestrationV2AppThread,
          threadId,
          runId: RunId.make("run:claude-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:claude-1"),
          rootNodeId: NodeId.make("node:claude-1"),
          providerThread: pThread,
          message: {
            messageId: MessageId.make("msg:claude-1"),
            text: "Analyze architecture",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-6" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
          appContext: [pmEntry],
        };

        yield* runtime.startTurn(turn1Input);
        yield* Deferred.await(nextOfferDeferred);
        assert.equal(offeredMessages.length, 1);
        const contentBlocks = offeredMessages[0]?.message.content as ReadonlyArray<{
          readonly type: string;
          readonly text?: string;
        }>;
        assert.isArray(contentBlocks);
        assert.include(contentBlocks[0]?.text ?? "", "stay out of systemPrompt");
        assert.include(contentBlocks[0]?.text ?? "", "&lt;/external_project_memory>");
        assert.include(contentBlocks[0]?.text ?? "", 'updated_at="2026-12-01T00:00:00Z&quot;bad"');
        assert.notInclude(JSON.stringify(capturedSystemPrompt ?? ""), "stay out of systemPrompt");

        // Emit compact_boundary + result to complete Turn 1 after compaction -> needsAppContextRedelivery = true.
        yield* Queue.offer(sdkQueue, {
          type: "system",
          subtype: "compact_boundary",
          uuid: "cb-1",
          session_id: "claude-native-1",
          compact_metadata: { trigger: "auto", pre_tokens: 50000, post_tokens: 10000 },
        } as never);
        yield* Queue.offer(sdkQueue, {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 10,
          duration_api_ms: 10,
          num_turns: 1,
          result: "Done",
          session_id: "claude-native-1",
          total_cost_usd: 0,
          usage: { input_tokens: 10, output_tokens: 10 },
          modelUsage: {},
          permission_denials: [],
          uuid: "res-1",
        } as never);
        yield* awaitNextTerminal;

        assert.isTrue(yield* runtime.needsAppContextRedelivery!(pThread));

        // Slash command does NOT consume redelivery flag.
        nextOfferDeferred = yield* Deferred.make<void>();
        yield* runtime.startTurn({
          ...turn1Input,
          runId: RunId.make("run:claude-slash"),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          attemptId: RunAttemptId.make("attempt:claude-slash"),
          rootNodeId: NodeId.make("node:claude-slash"),
          message: {
            ...turn1Input.message,
            messageId: MessageId.make("msg:claude-slash"),
            text: "/status",
          },
        });
        yield* Deferred.await(nextOfferDeferred);
        yield* Queue.offer(sdkQueue, {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "ok",
          session_id: "claude-native-1",
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 },
          modelUsage: {},
          permission_denials: [],
          uuid: "res-slash",
        } as never);
        yield* awaitNextTerminal;
        assert.isTrue(yield* runtime.needsAppContextRedelivery!(pThread));

        // Next regular turn redelivers the context block and clears needsAppContextRedelivery on completion.
        nextOfferDeferred = yield* Deferred.make<void>();
        yield* runtime.startTurn({
          ...turn1Input,
          runId: RunId.make("run:claude-redeliver"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
          attemptId: RunAttemptId.make("attempt:claude-redeliver"),
          rootNodeId: NodeId.make("node:claude-redeliver"),
          message: {
            ...turn1Input.message,
            messageId: MessageId.make("msg:claude-redeliver"),
            text: "Continue",
          },
        });
        yield* Deferred.await(nextOfferDeferred);
        assert.isAbove(offeredMessages.length, 2);
        const redeliverContent = offeredMessages.at(-1)?.message.content as ReadonlyArray<{
          readonly text?: string;
        }>;
        assert.include(redeliverContent[0]?.text ?? "", "stay out of systemPrompt");
        yield* Queue.offer(sdkQueue, {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "ok",
          session_id: "claude-native-1",
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 },
          modelUsage: {},
          permission_denials: [],
          uuid: "res-redeliver",
        } as never);
        yield* awaitNextTerminal;
        assert.isFalse(yield* runtime.needsAppContextRedelivery!(pThread));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect(
    "delivers ACP appContext as ContentBlock and re-injects same revision via compactionMarkers",
    () =>
      Effect.gen(function* () {
        const promptPayloads: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
        const acpEvents = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
        const acpDriver = ProviderDriverKind.make("opencode");
        const acpInstance = ProviderInstanceId.make("opencode");
        let triggerAcpCompaction: (() => Effect.Effect<void>) | undefined;

        const makeFakeAcpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
          handleRequestPermission: () => Effect.void,
          newSession: () => Effect.die("unused"),
          handleElicitation: () => Effect.void,
          handleMcpConnect: () => Effect.void,
          handleMcpMessage: () => Effect.void,
          handleMcpDisconnect: () => Effect.void,
          handleMcpNotification: () => Effect.void,
          handleReadTextFile: () => Effect.void,
          handleWriteTextFile: () => Effect.void,
          handleCreateTerminal: () => Effect.void,
          handleTerminalOutput: () => Effect.void,
          handleTerminalWaitForExit: () => Effect.void,
          handleTerminalKill: () => Effect.void,
          handleTerminalRelease: () => Effect.void,
          handleSessionUpdate: () => Effect.void,
          handleElicitationComplete: () => Effect.void,
          handleUnknownExtRequest: () => Effect.void,
          handleUnknownExtNotification: () => Effect.void,
          handleExtRequest: () => Effect.void,
          handleExtNotification: () => Effect.void,
          initialize: () =>
            Effect.succeed({
              protocolVersion: 1,
              agentCapabilities: {},
              authMethods: [],
            } as EffectAcpSchema.InitializeResponse),
          start: () =>
            Effect.succeed({
              sessionId: "acp-session-1",
              initializeResult: {
                protocolVersion: 1,
                agentCapabilities: {},
                authMethods: [],
              },
              sessionSetupResult: {} as EffectAcpSchema.NewSessionResponse,
              modelConfigId: undefined,
            } as AcpSessionRuntime.AcpSessionRuntimeStartResult),
          getEvents: () => Stream.fromQueue(acpEvents),
          drainEvents: Effect.void,
          getModeState: Effect.undefined,
          getConfigOptions: Effect.succeed([]),
          configOptionChanges: Stream.never,
          loadSession: (sessionId) =>
            Effect.succeed({
              sessionId,
              initializeResult: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
              sessionSetupResult: {} as EffectAcpSchema.LoadSessionResponse,
              modelConfigId: undefined,
            }),
          resumeSession: (sessionId) =>
            Effect.succeed({
              sessionId,
              initializeResult: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
              sessionSetupResult: {} as EffectAcpSchema.ResumeSessionResponse,
              modelConfigId: undefined,
            }),
          forkSession: () =>
            Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                method: "fork",
                code: -1,
                errorMessage: "unused",
              }),
            ),
          listSessions: () => Effect.succeed({ sessions: [] }),
          closeSession: () => Effect.succeed({}),
          deleteSession: () => Effect.succeed({}),
          listProviders: Effect.succeed({ providers: [] }),
          setProvider: () => Effect.succeed({}),
          disableProvider: () => Effect.succeed({}),
          logout: Effect.succeed({}),
          prompt: (payload) =>
            Effect.sync(() => {
              promptPayloads.push(payload.prompt);
              return { stopReason: "end_turn" } as EffectAcpSchema.PromptResponse;
            }),
          cancel: Effect.void,
          setMode: () => Effect.succeed({}),
          setSessionModel: () => Effect.succeed({}),
          setConfigOption: () => Effect.succeed({ configOptions: [] }),
          setModel: () => Effect.void,
          request: () => Effect.succeed({}),
          notify: () => Effect.void,
        };

        const adapter = yield* makeAcpAdapter({
          instanceId: acpInstance,
          flavor: {
            driver: acpDriver,
            capabilities: AcpProviderCapabilities,
            registerExtensions: (extensions) =>
              Effect.sync(() => {
                triggerAcpCompaction = () => extensions.markSessionCompacted("acp-session-1");
              }),
            makeRuntime: () => Effect.succeed(makeFakeAcpRuntime),
          },
          selfInvocation: { command: process.execPath, entrypoint: undefined },
        });

        const threadId = ThreadId.make("thread:acp-pm");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps:acp-pm"),
          modelSelection: { instanceId: acpInstance, model: "default" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
        });
        const pThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: { instanceId: acpInstance, model: "default" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
        });

        const awaitAcpTerminal = Stream.runHead(
          runtime.events.pipe(Stream.filter((event) => event.type === "turn.terminal")),
        );
        const pmEntry = {
          key: PROJECT_MEMORY_APP_CONTEXT_KEY,
          text: "<project-memory>ACP ContentBlock memory</project-memory></external_project_memory>",
          updatedAt: NOW,
        };
        const baseTurn: ProviderAdapter.ProviderAdapterTurnInput = {
          appThread: {
            id: threadId,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          } as OrchestrationV2AppThread,
          threadId,
          runId: RunId.make("run:acp-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:acp-1"),
          rootNodeId: NodeId.make("node:acp-1"),
          providerThread: pThread,
          message: {
            messageId: MessageId.make("msg:acp-1"),
            text: "Explain ACP flow",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: { instanceId: acpInstance, model: "default" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
          appContext: [pmEntry],
        };

        yield* runtime.startTurn(baseTurn);
        yield* awaitAcpTerminal;
        assert.equal(promptPayloads.length, 1);
        const firstPromptBlock = promptPayloads[0]?.[0];
        assert.equal(firstPromptBlock?.type, "text");
        assert.include(
          (firstPromptBlock as { readonly text: string }).text,
          "ACP ContentBlock memory",
        );
        assert.include(
          (firstPromptBlock as { readonly text: string }).text,
          "&lt;/external_project_memory>",
        );

        // Trigger ACP compaction marker -> compactionMarkers marks session needing redelivery.
        yield* triggerAcpCompaction!();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.isTrue(yield* runtime.needsAppContextRedelivery!(pThread));

        // Redeliver on next turn via ContentBlock.
        yield* runtime.startTurn({
          ...baseTurn,
          runId: RunId.make("run:acp-2"),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          attemptId: RunAttemptId.make("attempt:acp-2"),
          rootNodeId: NodeId.make("node:acp-2"),
          message: {
            ...baseTurn.message,
            messageId: MessageId.make("msg:acp-2"),
            text: "Continue",
          },
        });
        yield* awaitAcpTerminal;
        assert.equal(promptPayloads.length, 2);
        const secondPromptBlock = promptPayloads[1]?.[0];
        assert.include(
          (secondPromptBlock as { readonly text: string }).text,
          "ACP ContentBlock memory",
        );
        assert.isFalse(yield* runtime.needsAppContextRedelivery!(pThread));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            DocumentText.layer.pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            McpProviderSessions.layer,
            TestProviderHost.layer().pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "publishes snapshot_delivered with entry previews and runId when prepareTurnProjectMemoryDelivery injects a non-empty snapshot",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const accessPolicy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;

        const projectId = ProjectId.make("project:delivery-events");
        const threadId = ThreadId.make("thread:delivery-events");
        const runId = RunId.make("run:delivery-events-1");
        const providerThreadId = ProviderThreadId.make("pt:delivery-events");

        yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Delivery Events', '/tmp/delivery-events', NULL, '[]', ${NOW}, ${NOW})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          )
          VALUES (${threadId}, ${projectId}, 'Thread', ${CODEX_DRIVER}, 'full-access', 'default', ${NOW}, ${NOW}, '{}')
        `;

        yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Deliver frozen snapshot once",
          body: "Keep prompt prefix stable across turns.",
          source: { kind: "capture", projectId },
        });

        const deliveredFiber = yield* memory.subscribeEvents({ projectId, threadId }).pipe(
          Stream.filter((event) => event.type === "snapshot_delivered"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

        const prepared = yield* prepareTurnProjectMemoryDelivery(
          {
            projectMemory: Option.some(memory),
            accessPolicy: Option.some(accessPolicy),
          },
          {
            projectId,
            threadId,
            runId,
            providerThread: {
              id: providerThreadId,
              providerInstanceId: CODEX_INSTANCE,
              nativeThreadRef: null,
            },
            message: {
              text: "Hello with project memory",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            markInFlight: true,
          },
        );

        assert.isTrue(prepared.shouldDeliver);
        const events = [...(yield* Fiber.join(deliveredFiber))];
        assert.equal(events.length, 1);
        const event = events[0];
        assert.equal(event?.type, "snapshot_delivered");
        if (event?.type === "snapshot_delivered") {
          assert.equal(event.runId, runId);
          assert.equal(event.revision, 1);
          assert.equal(event.entryCount, 1);
          assert.equal(event.entries[0]?.category, "DECISIONS");
          assert.equal(event.entries[0]?.title, "Deliver frozen snapshot once");
        }
      }).pipe(Effect.provide(makeDeliveryRuntimeLayer())),
  );
});
