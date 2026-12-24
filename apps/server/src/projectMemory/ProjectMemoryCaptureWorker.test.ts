import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EventId,
  GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsShape,
} from "@t3tools/contracts/settings";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as CheckpointCaptureService from "../orchestration-v2/CheckpointCaptureService.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectMemoryAccessPolicy from "./ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryCaptureWorker from "./ProjectMemoryCaptureWorker.ts";
import * as ProjectMemoryExtractor from "./ProjectMemoryExtractor.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

type CheckpointFile = OrchestrationV2Checkpoint["files"][number];

const NOW = "2026-12-05T10:00:00.000Z";
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const MODEL_SELECTION = {
  instanceId: CODEX_INSTANCE,
  model: DEFAULT_TEXT_GENERATION_MODEL,
} as const;

function makeProviderSnapshot(instanceId: ProviderInstanceId, driver: string): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: NOW,
    models: [
      {
        slug: DEFAULT_TEXT_GENERATION_MODEL,
        name: DEFAULT_TEXT_GENERATION_MODEL,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

function makeThreadPayload(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly now: DateTime.Utc;
  readonly title?: string;
  readonly deletedAt?: DateTime.Utc | null;
  readonly guestShare?: OrchestrationV2AppThread["guestShare"];
  readonly linkOrigin?: OrchestrationV2AppThread["linkOrigin"];
}): OrchestrationV2AppThread {
  return {
    id: input.threadId,
    projectId: input.projectId,
    title: input.title ?? "Capture worker test thread",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: CODEX_INSTANCE,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    guestShare: input.guestShare ?? null,
    ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    deletedAt: input.deletedAt ?? null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
}

function makeRunPayload(input: {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly checkpointId?: CheckpointId | null;
}): OrchestrationV2Run {
  return {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: CODEX_INSTANCE,
    modelSelection: MODEL_SELECTION,
    providerThreadId: input.providerThreadId,
    userMessageId: MessageId.make(`msg:${input.runId}`),
    rootNodeId: input.rootNodeId,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "completed" ? input.now : null,
    checkpointId: input.checkpointId ?? null,
    contextHandoffId: null,
  };
}

function makeCaptureWorkerHarness(options?: {
  readonly settings?: Partial<ServerSettingsShape>;
  readonly workerOptions?: ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorkerOptions;
  readonly extractProjectMemory?: TextGeneration.TextGeneration["Service"]["extractProjectMemory"];
  readonly checkpointCaptureHandler?: (input: {
    readonly scopeId: CheckpointScopeId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly ordinalWithinScope: number;
    readonly appRunOrdinal: number;
    readonly capturedAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2Checkpoint>;
  readonly executeForegroundEffect?: EffectWorker.OrchestrationEffectExecutorV2Shape["execute"];
  readonly onAfterCommitCapture?: () => Effect.Effect<void>;
}) {
  const layerPlatform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.HomeDirectory, "/tmp"),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-project-memory-capture-worker-test-",
  }).pipe(Layer.provideMerge(layerPlatform));
  const layerPersistence = SqlitePersistence.layerMemory.pipe(
    Layer.provideMerge(layerServerConfig),
  );
  const layerSettings = ServerSettings.layerTest({
    projectMemoryMode: "auto",
    ...options?.settings,
  }).pipe(Layer.provideMerge(layerServerConfig), Layer.provideMerge(layerPersistence));

  const layerProjectDeps = Layer.mergeAll(
    Layer.succeed(WorkspacePaths.WorkspacePaths, {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
        Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
    }),
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(layerSettings));

  const layerInfra = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
    ThreadViewers.layer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
  ).pipe(Layer.provideMerge(layerProjectDeps));

  const layerStores = Layer.mergeAll(
    EventStore.layerFromOrchestrationEventStore,
    CommandReceiptStore.layerFromApplicationReceipts,
  ).pipe(Layer.provideMerge(layerInfra));

  const onAfterCommitCapture = options?.onAfterCommitCapture;
  const projectMemoryLayer =
    onAfterCommitCapture === undefined
      ? ProjectMemoryService.layer
      : Layer.effect(
          ProjectMemoryService.ProjectMemoryService,
          Effect.map(ProjectMemoryService.ProjectMemoryService, (inner) =>
            ProjectMemoryService.ProjectMemoryService.of({
              ...inner,
              commitCapture: (input) =>
                inner.commitCapture(input).pipe(Effect.tap(() => onAfterCommitCapture())),
            }),
          ),
        ).pipe(Layer.provide(ProjectMemoryService.layer));

  const layerSinkAndMaintenance = Layer.mergeAll(
    EventSink.layerFromStores,
    ProjectionMaintenance.layer,
    ProjectMemoryAccessPolicy.layer,
    projectMemoryLayer,
    ProjectMemoryCaptureWorker.layerSignal,
  ).pipe(Layer.provideMerge(layerStores));

  const providerInstance = {
    instanceId: CODEX_INSTANCE,
    driverKind: CODEX_DRIVER,
    continuationIdentity: {
      driverKind: CODEX_DRIVER,
      continuationKey: CODEX_INSTANCE,
    },
    displayName: undefined,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed(makeProviderSnapshot(CODEX_INSTANCE, "codex")),
    },
  };

  const layerRegistry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    listInstances: Effect.succeed([providerInstance as never]),
    getInstance: (id) =>
      Effect.succeed(id === CODEX_INSTANCE ? (providerInstance as never) : undefined),
  });

  const layerTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
    extractProjectMemory: options?.extractProjectMemory ?? (() => Effect.succeed({ entries: [] })),
  });

  const layerExtractor = ProjectMemoryExtractor.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(layerRegistry, layerTextGeneration)),
    Layer.provideMerge(layerSinkAndMaintenance),
  );

  const defaultCaptureHandler = (input: {
    readonly scopeId: CheckpointScopeId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly ordinalWithinScope: number;
    readonly appRunOrdinal: number;
    readonly capturedAt: DateTime.Utc;
  }): Effect.Effect<OrchestrationV2Checkpoint> =>
    Effect.succeed({
      id: CheckpointId.make(`checkpoint:${input.runId}`),
      threadId: ThreadId.make("unused"),
      scopeId: input.scopeId,
      runId: input.runId,
      nodeId: input.nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: input.ordinalWithinScope,
      appRunOrdinal: input.appRunOrdinal,
      ref: CheckpointRef.make(`refs/t3/checkpoints/${input.runId}`),
      status: "ready",
      files: [
        {
          path: "apps/server/src/projectMemory/ProjectMemoryCaptureWorker.ts",
          additions: 12,
          deletions: 2,
          kind: "modified",
        },
      ],
      capturedAt: input.capturedAt,
    });

  const layerCheckpointServiceMock = Layer.mock(CheckpointService.CheckpointServiceV2)({
    capturesSoFar: () => Effect.succeed(0),
    repositoryScopes: () => Effect.succeed([]),
    materializeBaselineCheckpoint: () => Effect.die("baseline checkpoint already seeded"),
    capture: (input) => {
      const targetRunId = input.runId ?? RunId.make(`run:${input.scope.id}`);
      const targetOrdinal = input.appRunOrdinal ?? input.ordinalWithinScope;
      return (options?.checkpointCaptureHandler ?? defaultCaptureHandler)({
        scopeId: input.scope.id,
        runId: targetRunId,
        nodeId: input.nodeId,
        ordinalWithinScope: input.ordinalWithinScope,
        appRunOrdinal: targetOrdinal,
        capturedAt: input.capturedAt,
      }).pipe(
        Effect.map((checkpoint) => ({
          ...checkpoint,
          threadId: input.scope.threadId,
        })),
      );
    },
  });

  const layerCheckpointCapture = CheckpointCaptureService.layer.pipe(
    Layer.provide(layerCheckpointServiceMock),
    Layer.provideMerge(layerExtractor),
  );

  const layerWorker = ProjectMemoryCaptureWorker.layerWithOptions(options?.workerOptions).pipe(
    Layer.provideMerge(layerCheckpointCapture),
  );

  const layerForegroundWorker = EffectWorker.layer.pipe(
    Layer.provide(
      Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({
        execute: options?.executeForegroundEffect ?? (() => Effect.void),
      }),
    ),
    Layer.provideMerge(layerWorker),
  );

  return layerForegroundWorker;
}

function seedCaptureScenario(input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly workspaceRoot?: string;
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly runOrdinal?: number;
  readonly threadPayloadOverrides?: Partial<
    Pick<OrchestrationV2AppThread, "guestShare" | "linkOrigin" | "deletedAt" | "title">
  >;
  readonly stopRequested?: boolean;
}) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const ordinal = input.runOrdinal ?? 1;
    const scopeId = CheckpointScopeId.make(`scope:${input.threadId}`);
    const rootNodeId = NodeId.make(`node:${input.runId}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${input.threadId}`);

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
        'Project Memory Worker Test',
        ${input.workspaceRoot ?? "/tmp/project-memory-worker-repo"},
        NULL,
        '[]',
        ${nowIso},
        ${nowIso},
        NULL,
        NULL
      )
      ON CONFLICT(project_id) DO UPDATE SET workspace_root = excluded.workspace_root
    `;

    const thread = makeThreadPayload({
      threadId: input.threadId,
      projectId: input.projectId,
      now,
      ...input.threadPayloadOverrides,
    });
    const run = makeRunPayload({
      runId: input.runId,
      threadId: input.threadId,
      rootNodeId,
      providerThreadId,
      ordinal,
      status: input.runStatus ?? "completed",
      now,
    });

    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${input.threadId}:created`),
          type: "thread.created",
          threadId: input.threadId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make(`event:${input.runId}:run`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: rootNodeId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: run,
        },
        {
          id: EventId.make(`event:${input.runId}:node`),
          type: "node.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: rootNodeId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: input.runStatus === "interrupted" ? "interrupted" : "completed",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: scopeId,
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make(`event:${input.threadId}:provider-thread`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          nodeId: rootNodeId,
          driver: CODEX_DRIVER,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: ordinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:${input.threadId}:scope`),
          type: "checkpoint-scope.created",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: rootNodeId,
          occurredAt: now,
          payload: {
            id: scopeId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: input.workspaceRoot ?? "/tmp/project-memory-worker-repo",
            createdAt: now,
          },
        },
        {
          id: EventId.make(`event:${input.threadId}:baseline:${ordinal - 1}`),
          type: "checkpoint.captured",
          threadId: input.threadId,
          nodeId: rootNodeId,
          driver: CODEX_DRIVER,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: {
            id: CheckpointId.make(`checkpoint:${input.threadId}:baseline:${ordinal - 1}`),
            threadId: input.threadId,
            scopeId,
            runId: null,
            nodeId: rootNodeId,
            parentCheckpointId: null,
            ordinalWithinScope: Math.max(0, ordinal - 1),
            appRunOrdinal: null,
            ref: CheckpointRef.make(
              `refs/t3/checkpoints/${input.threadId}:baseline:${ordinal - 1}`,
            ),
            status: "ready",
            files: [],
            capturedAt: now,
          },
        },
        ...(input.stopRequested === true
          ? [
              {
                id: EventId.make(`event:${input.runId}:stop-request`),
                type: "turn-item.updated" as const,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: rootNodeId,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_INSTANCE,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:${input.runId}:stop-request`),
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: rootNodeId,
                  providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  type: "run_interrupt_request" as const,
                  status: "completed" as const,
                  title: "Interrupt requested",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  message: "Stopped by user",
                },
              },
            ]
          : []),
      ],
    });

    return { scopeId, rootNodeId, providerThreadId, thread, run };
  });
}

it.effect(
  "CheckpointCaptureService atomically enqueues completed runs with deterministic evidence or notes, skips interrupted/empty/isolated runs, and is replay-idempotent",
  () =>
    Effect.gen(function* () {
      const checkpointFilesRef = yield* Ref.make<ReadonlyArray<CheckpointFile>>([
        { path: "src/feature.ts", additions: 10, deletions: 1, kind: "modified" },
      ]);
      const checkpointStatusRef = yield* Ref.make<OrchestrationV2Checkpoint["status"]>("ready");

      const layer = makeCaptureWorkerHarness({
        settings: {
          projectSettingsOverrides: {
            [ProjectId.make("project:mode-off")]: { projectMemoryMode: "off" },
            [ProjectId.make("project:mode-ro")]: { projectMemoryMode: "read-only" },
          },
        },
        checkpointCaptureHandler: (input) =>
          Effect.gen(function* () {
            const files = yield* Ref.get(checkpointFilesRef);
            const status = yield* Ref.get(checkpointStatusRef);
            return {
              id: CheckpointId.make(`checkpoint:${input.runId}`),
              threadId: ThreadId.make("unused"),
              scopeId: input.scopeId,
              runId: input.runId,
              nodeId: input.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: input.ordinalWithinScope,
              appRunOrdinal: input.appRunOrdinal,
              ref: CheckpointRef.make(`refs/t3/checkpoints/${input.runId}`),
              status,
              files,
              capturedAt: input.capturedAt,
            };
          }),
      });

      yield* Effect.gen(function* () {
        const captureService = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;

        // 1. Completed run with deterministic checkpoint files + explicit note enqueues once.
        const projectOk = ProjectId.make("project:enqueue-ok");
        const threadOk = ThreadId.make("thread:enqueue-ok");
        const runOk = RunId.make("run:enqueue-ok");
        const seededOk = yield* seedCaptureScenario({
          projectId: projectOk,
          threadId: threadOk,
          runId: runOk,
        });
        const noteOk = yield* memory.recordNote({
          projectId: projectOk,
          threadId: threadOk,
          runId: runOk,
          category: "DECISIONS",
          title: "Atomic enqueue note",
          body: "Should be listed in capture task explicitNoteIds.",
          tags: [],
          files: [],
        });

        const wakeupFiber = yield* worker.awaitWork.pipe(Effect.as(true), Effect.forkChild);
        yield* Effect.yieldNow;

        yield* captureService.execute({
          threadId: threadOk,
          runId: runOk,
          scopeId: seededOk.scopeId,
        });
        assert.isTrue(yield* Fiber.join(wakeupFiber));

        // Duplicate capture execution must remain idempotent.
        yield* captureService.execute({
          threadId: threadOk,
          runId: runOk,
          scopeId: seededOk.scopeId,
        });

        const taskOkOpt = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runOk),
        });
        assert.isTrue(Option.isSome(taskOkOpt));
        if (Option.isSome(taskOkOpt)) {
          assert.equal(taskOkOpt.value.status, "pending");
          assert.equal(taskOkOpt.value.runId, runOk);
          assert.deepEqual(taskOkOpt.value.explicitNoteIds, [noteOk.noteId]);
          assert.equal(taskOkOpt.value.evidence?.primaryScopeId, seededOk.scopeId);
          assert.equal(
            taskOkOpt.value.evidence?.primaryBaselineRef,
            `refs/t3/checkpoints/${threadOk}:baseline:0`,
          );
          assert.equal(taskOkOpt.value.evidence?.primaryEndRef, `refs/t3/checkpoints/${runOk}`);
          assert.equal(taskOkOpt.value.evidence?.scopes[0]?.files[0]?.path, "src/feature.ts");
        }

        // 2. Completed run with empty files BUT pending explicit note still enqueues.
        yield* Ref.set(checkpointFilesRef, []);
        const threadNoteOnly = ThreadId.make("thread:enqueue-note-only");
        const runNoteOnly = RunId.make("run:enqueue-note-only");
        const seededNoteOnly = yield* seedCaptureScenario({
          projectId: projectOk,
          threadId: threadNoteOnly,
          runId: runNoteOnly,
        });
        const noteOnly = yield* memory.recordNote({
          projectId: projectOk,
          threadId: threadNoteOnly,
          runId: runNoteOnly,
          category: "LESSONS",
          title: "Explicit note without file diffs",
          body: "Still triggers background capture.",
          tags: [],
          files: [],
        });
        yield* captureService.execute({
          threadId: threadNoteOnly,
          runId: runNoteOnly,
          scopeId: seededNoteOnly.scopeId,
        });
        const taskNoteOnly = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runNoteOnly),
        });
        assert.isTrue(Option.isSome(taskNoteOnly));
        if (Option.isSome(taskNoteOnly)) {
          assert.deepEqual(taskNoteOnly.value.explicitNoteIds, [noteOnly.noteId]);
        }

        // 3. Completed run with NO files and NO notes -> skipped.
        const threadEmpty = ThreadId.make("thread:enqueue-empty");
        const runEmpty = RunId.make("run:enqueue-empty");
        const seededEmpty = yield* seedCaptureScenario({
          projectId: projectOk,
          threadId: threadEmpty,
          runId: runEmpty,
        });
        yield* captureService.execute({
          threadId: threadEmpty,
          runId: runEmpty,
          scopeId: seededEmpty.scopeId,
        });
        assert.isTrue(
          Option.isNone(
            yield* worker.getTask({
              taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runEmpty),
            }),
          ),
        );

        // 4. Stop race (waiting + run_interrupt_request settling to interrupted) -> skipped even with files!
        yield* Ref.set(checkpointFilesRef, [
          { path: "src/stopped.ts", additions: 5, deletions: 0, kind: "added" },
        ]);
        const threadStopped = ThreadId.make("thread:enqueue-stopped");
        const runStopped = RunId.make("run:enqueue-stopped");
        const seededStopped = yield* seedCaptureScenario({
          projectId: projectOk,
          threadId: threadStopped,
          runId: runStopped,
          runStatus: "waiting",
          stopRequested: true,
        });
        yield* captureService.execute({
          threadId: threadStopped,
          runId: runStopped,
          scopeId: seededStopped.scopeId,
        });
        assert.isTrue(
          Option.isNone(
            yield* worker.getTask({
              taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runStopped),
            }),
          ),
        );

        // 5. mode_off, mode_read_only, guestShare, linkOrigin, and scratch project -> skipped.
        const skipConfigs: ReadonlyArray<{
          readonly projectId: ProjectId;
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly workspaceRoot?: string;
          readonly threadPayloadOverrides?: Partial<
            Pick<OrchestrationV2AppThread, "guestShare" | "linkOrigin">
          >;
        }> = [
          {
            projectId: ProjectId.make("project:mode-off"),
            threadId: ThreadId.make("thread:skip-off"),
            runId: RunId.make("run:skip-off"),
          },
          {
            projectId: ProjectId.make("project:mode-ro"),
            threadId: ThreadId.make("thread:skip-ro"),
            runId: RunId.make("run:skip-ro"),
          },
          {
            projectId: projectOk,
            threadId: ThreadId.make("thread:skip-guest"),
            runId: RunId.make("run:skip-guest"),
            threadPayloadOverrides: {
              guestShare: {
                id: GuestShareId.make("guest:skip-1"),
                host: "share.t3.codes",
                createdAt: NOW,
                expiresAt: "2026-12-06T10:00:00.000Z",
                guestName: null,
                messages: [],
              },
            },
          },
          {
            projectId: projectOk,
            threadId: ThreadId.make("thread:skip-link"),
            runId: RunId.make("run:skip-link"),
            threadPayloadOverrides: {
              linkOrigin: {
                sessionId: "link-session-1",
                label: "Remote agent link",
              },
            },
          },
          {
            projectId: ProjectId.make("project:scratch"),
            threadId: ThreadId.make("thread:skip-scratch"),
            runId: RunId.make("run:skip-scratch"),
            workspaceRoot: scratchFolderRoot(serverConfig.baseDir, path),
          },
        ];

        for (const cfg of skipConfigs) {
          const seeded = yield* seedCaptureScenario(cfg);
          yield* captureService.execute({
            threadId: cfg.threadId,
            runId: cfg.runId,
            scopeId: seeded.scopeId,
          });
          assert.isTrue(
            Option.isNone(
              yield* worker.getTask({
                taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(cfg.runId),
              }),
            ),
          );
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "isolates foreground EffectWorker from capture queue even while capture extraction is hung, and enforces per-project serialization alongside bounded cross-project concurrency",
  () =>
    Effect.gen(function* () {
      const p1Run1Started = yield* Deferred.make<void>();
      const p1Run1Release = yield* Deferred.make<void>();
      const p2Run1Started = yield* Deferred.make<void>();
      const p2Run1Release = yield* Deferred.make<void>();
      const activeRunsRef = yield* Ref.make<ReadonlyArray<string>>([]);
      const maxObservedConcurrentRef = yield* Ref.make(0);
      const foregroundExecutedRef = yield* Ref.make<ReadonlyArray<string>>([]);

      const layer = makeCaptureWorkerHarness({
        executeForegroundEffect: (effect) =>
          Ref.update(foregroundExecutedRef, (items) => [...items, effect.id]),
        extractProjectMemory: (input) =>
          Effect.gen(function* () {
            const firstNoteTitle = input.explicitNotes[0]?.title ?? "unknown";
            const activeNow = yield* Ref.updateAndGet(activeRunsRef, (active) => [
              ...active,
              firstNoteTitle,
            ]);
            yield* Ref.update(maxObservedConcurrentRef, (prev) => Math.max(prev, activeNow.length));

            if (firstNoteTitle === "p1-run1") {
              yield* Deferred.succeed(p1Run1Started, void 0).pipe(Effect.ignore);
              yield* Deferred.await(p1Run1Release);
            } else if (firstNoteTitle === "p2-run1") {
              yield* Deferred.succeed(p2Run1Started, void 0).pipe(Effect.ignore);
              yield* Deferred.await(p2Run1Release);
            }

            yield* Ref.update(activeRunsRef, (active) =>
              active.filter((item) => item !== firstNoteTitle),
            );
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: `Captured ${firstNoteTitle}`,
                  body: `Summary for ${firstNoteTitle}`,
                  tags: ["isolation"],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const envId = yield* memory.resolveEnvironmentId();
        const foregroundWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const captureWorker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        const p1 = ProjectId.make("project:iso-1");
        const p2 = ProjectId.make("project:iso-2");
        const t1a = ThreadId.make("thread:iso-1a");
        const t1b = ThreadId.make("thread:iso-1b");
        const t2a = ThreadId.make("thread:iso-2a");
        const r1a = RunId.make("run:iso-1a");
        const r1b = RunId.make("run:iso-1b");
        const r2a = RunId.make("run:iso-2a");

        yield* seedCaptureScenario({ projectId: p1, threadId: t1a, runId: r1a });
        yield* seedCaptureScenario({ projectId: p1, threadId: t1b, runId: r1b });
        yield* seedCaptureScenario({ projectId: p2, threadId: t2a, runId: r2a });

        for (const item of [
          { projectId: p1, threadId: t1a, runId: r1a, title: "p1-run1" },
          { projectId: p1, threadId: t1b, runId: r1b, title: "p1-run2" },
          { projectId: p2, threadId: t2a, runId: r2a, title: "p2-run1" },
        ] as const) {
          const note = yield* memory.recordNote({
            projectId: item.projectId,
            threadId: item.threadId,
            runId: item.runId,
            category: "DECISIONS",
            title: item.title,
            body: `Note for ${item.title}`,
            tags: [],
            files: [],
          });
          yield* sql.withTransaction(
            ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
              environmentId: envId,
              projectId: item.projectId,
              threadId: item.threadId,
              runId: item.runId,
              attemptId: null,
              runOrdinal: 1,
              providerDriver: "codex",
              providerInstanceId: CODEX_INSTANCE,
              evidence: {
                version: 1,
                primaryScopeId: `scope:${item.threadId}`,
                primaryBaselineRef: null,
                primaryEndRef: null,
                scopes: [],
              },
              explicitNoteIds: [note.noteId],
              createdAt: nowIso,
            }),
          );
        }

        // Foreground outbox effect committed while capture tasks are queued.
        yield* sink.commitCommand({
          commandId: CommandId.make("command:fg:start"),
          threadId: t1a,
          commandType: "provider-turn.start",
          acceptedAt: now,
          events: [],
          effects: [
            {
              id: "effect:fg:start-1",
              commandId: CommandId.make("command:fg:start"),
              threadId: t1a,
              request: { type: "provider-turn.start", runId: r1a },
            },
          ],
        });

        // Slot 1 claims p1-run1 and blocks in LLM extraction.
        const slot1Fiber = yield* captureWorker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(p1Run1Started);

        // Foreground EffectWorker drains immediately without touching capture queue or stalling!
        const drainedForeground = yield* foregroundWorker.drain();
        assert.equal(drainedForeground, 1);
        assert.deepEqual(yield* Ref.get(foregroundExecutedRef), ["effect:fg:start-1"]);
        // Draining again finds 0 foreground work even though p1-run2 & p2-run1 capture tasks wait!
        assert.equal(yield* foregroundWorker.drain(), 0);

        // Slot 2 claims p2-run1 (NOT p1-run2, because p1 already has a running task!).
        const slot2Fiber = yield* captureWorker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(p2Run1Started);

        assert.sameMembers([...(yield* Ref.get(activeRunsRef))], ["p1-run1", "p2-run1"]);
        assert.equal(yield* Ref.get(maxObservedConcurrentRef), 2);
        const task1bWhileBusy = yield* captureWorker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(r1b),
        });
        assert.isTrue(Option.isSome(task1bWhileBusy));
        if (Option.isSome(task1bWhileBusy)) {
          assert.equal(task1bWhileBusy.value.status, "pending");
        }

        // Attempting a 3rd claim while p1 & p2 are running returns false (p1-run2 is serialized).
        assert.isFalse(yield* captureWorker.runOnce);

        // Release slot 1 and slot 2 -> then p1-run2 can run.
        yield* Deferred.succeed(p1Run1Release, void 0);
        yield* Deferred.succeed(p2Run1Release, void 0);
        assert.isTrue(yield* Fiber.join(slot1Fiber));
        assert.isTrue(yield* Fiber.join(slot2Fiber));

        assert.equal(yield* captureWorker.drain(), 1);
        for (const runId of [r1a, r1b, r2a]) {
          const doneTask = yield* captureWorker.getTask({
            taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
          });
          assert.isTrue(Option.isSome(doneTask));
          if (Option.isSome(doneTask)) {
            assert.equal(doneTask.value.status, "completed");
          }
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "enforces independent LLM extractionDeadline with TestClock backoff retries and non-retryable fail-fast",
  () =>
    Effect.gen(function* () {
      const attemptRef = yield* Ref.make(0);
      const hungStarted = yield* Deferred.make<void>();

      const timeoutLayer = makeCaptureWorkerHarness({
        workerOptions: {
          maxAttempts: 2,
          extractionDeadline: Duration.seconds(5),
          retryBaseDelayMs: 2_000,
          retryMaxDelayMs: 10_000,
        },
        extractProjectMemory: () =>
          Effect.gen(function* () {
            const call = yield* Ref.updateAndGet(attemptRef, (n) => n + 1);
            if (call === 1) {
              yield* Deferred.succeed(hungStarted, void 0).pipe(Effect.ignore);
              return yield* Effect.never;
            }
            return {
              entries: [
                {
                  category: "LESSONS",
                  title: "Recovered after deadline timeout",
                  body: "Second attempt succeeded cleanly.",
                  tags: [],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:deadline");
        const threadId = ThreadId.make("thread:deadline");
        const runId = RunId.make("run:deadline");
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        yield* seedCaptureScenario({ projectId, threadId, runId });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "LESSONS",
          title: "Deadline test",
          body: "Wait past LLM deadline.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: `scope:${threadId}`,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        const attempt1Fiber = yield* worker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(hungStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* Fiber.join(attempt1Fiber));

        const afterTimeout = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(afterTimeout));
        if (Option.isSome(afterTimeout)) {
          assert.equal(afterTimeout.value.status, "pending");
          assert.equal(afterTimeout.value.attempts, 1);
          assert.include(afterTimeout.value.lastError ?? "", "deadline");
        }

        // Before backoff elapses, runOnce must not claim early.
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* worker.runOnce);

        // Once 2_000ms backoff elapses, attempt 2 runs and succeeds.
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* worker.runOnce);

        const afterRecovery = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(afterRecovery));
        if (Option.isSome(afterRecovery)) {
          assert.equal(afterRecovery.value.status, "completed");
          assert.equal(afterRecovery.value.attempts, 2);
        }
      }).pipe(Effect.provide(timeoutLayer));

      // Non-retryable auth failure fails immediately on attempt 1.
      let authCalls = 0;
      const failFastLayer = makeCaptureWorkerHarness({
        workerOptions: { maxAttempts: 4 },
        extractProjectMemory: () =>
          Effect.gen(function* () {
            authCalls += 1;
            return yield* new TextGenerationError({
              operation: "extractProjectMemory",
              detail: "Unauthorized (401): invalid API key",
            });
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:auth-fail");
        const threadId = ThreadId.make("thread:auth-fail");
        const runId = RunId.make("run:auth-fail");
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        yield* seedCaptureScenario({ projectId, threadId, runId });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Fail fast test",
          body: "Should not retry 401.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: `scope:${threadId}`,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        assert.isTrue(yield* worker.runOnce);
        assert.equal(authCalls, 1);
        const failedTask = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(failedTask));
        if (Option.isSome(failedTask)) {
          assert.equal(failedTask.value.status, "failed");
          assert.equal(failedTask.value.attempts, 1);
          assert.include(failedTask.value.lastError ?? "", "Unauthorized");
        }
      }).pipe(Effect.provide(failFastLayer));
    }),
);

it.effect(
  "resolves concurrent add (revision_conflict CAS recompute) without losing entries, and refuses resurrection after concurrent clear (generation_conflict)",
  () =>
    Effect.gen(function* () {
      // Case A: Concurrent add bumps revision during LLM call -> worker recomputes once and commits cleanly.
      const addStarted = yield* Deferred.make<void>();
      const addRelease = yield* Deferred.make<void>();
      let casLlmCalls = 0;

      const casLayer = makeCaptureWorkerHarness({
        workerOptions: { maxCasRecomputes: 2 },
        extractProjectMemory: (input) =>
          Effect.gen(function* () {
            casLlmCalls += 1;
            if (casLlmCalls === 1) {
              yield* Deferred.succeed(addStarted, void 0);
              yield* Deferred.await(addRelease);
              return {
                entries: [
                  {
                    category: "DECISIONS",
                    title: "Stale initial draft",
                    body: "Computed against revision 0 before concurrent add.",
                    tags: [],
                    files: [],
                    supersedesEntryId: null,
                  },
                ],
              };
            }
            const sawConcurrentEntry = (input.existingEntries ?? []).some(
              (entry) => entry.title === "Concurrent manual decision",
            );
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: sawConcurrentEntry ? "Recomputed draft after add" : "Unexpected draft",
                  body: "Recomputed cleanly against revision 1.",
                  tags: ["cas"],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:cas-add");
        const threadId = ThreadId.make("thread:cas-add");
        const runId = RunId.make("run:cas-add");
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        yield* seedCaptureScenario({ projectId, threadId, runId });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Capture CAS trigger",
          body: "Needs recompute on concurrent revision.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: `scope:${threadId}`,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        const fiber = yield* worker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(addStarted);

        const initialSummary = yield* memory.getSummary({ projectId });
        yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Concurrent manual decision",
          body: "Written while background extraction was in flight.",
          tags: [],
          files: [],
          source: { kind: "manual", projectId },
          expectedRevision: initialSummary.revision,
          expectedGeneration: initialSummary.generation,
        });

        yield* Deferred.succeed(addRelease, void 0);
        assert.isTrue(yield* Fiber.join(fiber));

        assert.equal(casLlmCalls, 2);
        const listResult = yield* memory.listEntries({ projectId, status: "active" });
        assert.sameMembers(
          listResult.entries.map((entry) => entry.title),
          ["Concurrent manual decision", "Recomputed draft after add"],
        );
        const receipt = yield* memory.getReceipt({ projectId, runId, operation: "capture" });
        assert.isTrue(Option.isSome(receipt));
        if (Option.isSome(receipt)) {
          assert.equal(receipt.value.status, "applied");
        }
        const notes = yield* memory.listNotes({ projectId, runId });
        assert.equal(notes[0]?.status, "consumed");
      }).pipe(Effect.provide(casLayer));

      // Case B: Concurrent clear increments generation -> stale capture must NOT resurrect entries.
      const clearStarted = yield* Deferred.make<void>();
      const clearRelease = yield* Deferred.make<void>();
      const clearLayer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(clearStarted, void 0);
            yield* Deferred.await(clearRelease);
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Must never resurrect",
                  body: "Belongs to generation 1 before clear.",
                  tags: [],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:cas-clear");
        const threadId = ThreadId.make("thread:cas-clear");
        const runId = RunId.make("run:cas-clear");
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        yield* seedCaptureScenario({ projectId, threadId, runId });
        const seeded = yield* memory.add({
          projectId,
          category: "INDEX",
          title: "Pre-clear architecture",
          body: "Will be cleared while extraction runs.",
          tags: [],
          files: [],
          source: { kind: "manual", projectId },
          expectedRevision: 0,
          expectedGeneration: 0,
        });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Pre-clear note",
          body: "Must be cancelled after clear.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: `scope:${threadId}`,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        const fiber = yield* worker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(clearStarted);

        const cleared = yield* memory.clear({
          projectId,
          expectedRevision: seeded.revision,
          expectedGeneration: seeded.generation,
        });
        assert.equal(cleared.generation, 1);

        yield* Deferred.succeed(clearRelease, void 0);
        assert.isTrue(yield* Fiber.join(fiber));

        const postEntries = yield* memory.listEntries({ projectId, status: "active" });
        assert.equal(postEntries.entries.length, 0);
        const task = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(task));
        if (Option.isSome(task)) {
          assert.equal(task.value.status, "skipped");
        }
        const notes = yield* memory.listNotes({ projectId, runId });
        assert.equal(notes[0]?.status, "cancelled");
        const receipt = yield* memory.getReceipt({ projectId, runId, operation: "capture" });
        assert.isTrue(Option.isSome(receipt));
        if (Option.isSome(receipt)) {
          assert.equal(receipt.value.status, "skipped");
        }
      }).pipe(Effect.provide(clearLayer));
    }),
);

it.effect(
  "handles rollback both mid-flight (writes 0 entries + reverted receipt) and post-commit (retracts INDEX/DECISIONS while preserving confirmed LESSONS)",
  () =>
    Effect.gen(function* () {
      const rollbackStarted = yield* Deferred.make<void>();
      const rollbackRelease = yield* Deferred.make<void>();
      const inFlightLayer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(rollbackStarted, void 0);
            yield* Deferred.await(rollbackRelease);
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Rolled back draft",
                  body: "Must never commit after run rolled back.",
                  tags: [],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      // Part 1: Run rolls back while LLM extraction is in-flight.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:rb-inflight");
        const threadId = ThreadId.make("thread:rb-inflight");
        const runId = RunId.make("run:rb-inflight");
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Will be rolled back",
          body: "Should be cancelled when rolled_back commits.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: seeded.scopeId,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        const fiber = yield* worker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(rollbackStarted);

        yield* sink.commitCommand({
          commandId: CommandId.make("command:rb-inflight"),
          threadId,
          commandType: "thread.checkpoint.revert",
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("event:rb-inflight"),
              type: "run.updated",
              threadId,
              runId,
              nodeId: seeded.rootNodeId,
              providerInstanceId: CODEX_INSTANCE,
              occurredAt: now,
              payload: {
                ...seeded.run,
                status: "rolled_back",
                completedAt: now,
              },
            },
          ],
        });

        yield* Deferred.succeed(rollbackRelease, void 0);
        assert.isTrue(yield* Fiber.join(fiber));

        assert.equal(
          (yield* memory.listEntries({ projectId, status: "active" })).entries.length,
          0,
        );
        const receipt = yield* memory.getReceipt({ projectId, runId, operation: "capture" });
        assert.isTrue(Option.isSome(receipt));
        if (Option.isSome(receipt)) {
          assert.equal(receipt.value.status, "reverted");
        }
        const task = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(task));
        if (Option.isSome(task)) {
          assert.equal(task.value.status, "cancelled");
        }
        const notes = yield* memory.listNotes({ projectId, runId });
        assert.equal(notes[0]?.status, "cancelled");
      }).pipe(Effect.provide(inFlightLayer));

      // Part 2: Capture already committed INDEX + DECISIONS + LESSONS, THEN rollback commits.
      const postCommitLayer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.succeed({
            entries: [
              {
                category: "INDEX",
                title: "Post-commit architecture note",
                body: "Retracted on rollback.",
                tags: [],
                files: [],
                supersedesEntryId: null,
              },
              {
                category: "DECISIONS",
                title: "Post-commit decision",
                body: "Retracted on rollback.",
                tags: [],
                files: [],
                supersedesEntryId: null,
              },
              {
                category: "LESSONS",
                title: "Post-commit lesson learned",
                body: "Confirmed lesson must survive rollback.",
                tags: [],
                files: [],
                supersedesEntryId: null,
              },
            ],
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:rb-post");
        const threadId = ThreadId.make("thread:rb-post");
        const runId = RunId.make("run:rb-post");
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "LESSONS",
          title: "Confirmed lesson",
          body: "Should persist through rollback.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: seeded.scopeId,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        assert.isTrue(yield* worker.runOnce);
        assert.equal(
          (yield* memory.listEntries({ projectId, status: "active" })).entries.length,
          3,
        );

        // Rollback commits after capture finished.
        yield* sink.commitCommand({
          commandId: CommandId.make("command:rb-post"),
          threadId,
          commandType: "thread.checkpoint.revert",
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("event:rb-post"),
              type: "run.updated",
              threadId,
              runId,
              nodeId: seeded.rootNodeId,
              providerInstanceId: CODEX_INSTANCE,
              occurredAt: now,
              payload: {
                ...seeded.run,
                status: "rolled_back",
                completedAt: now,
              },
            },
          ],
        });

        const active = yield* memory.listEntries({ projectId, status: "active" });
        assert.equal(active.entries.length, 1);
        assert.equal(active.entries[0]?.category, "LESSONS");
        assert.equal(active.entries[0]?.title, "Post-commit lesson learned");

        const archived = yield* memory.listEntries({ projectId, status: "archived" });
        assert.sameMembers(
          archived.entries.map((entry) => entry.category),
          ["INDEX", "DECISIONS"],
        );
        for (const entry of archived.entries) {
          assert.equal(entry.status, "archived");
          if (entry.status === "archived") {
            assert.equal(entry.archiveReason, "rollback_reverted");
          }
        }
      }).pipe(Effect.provide(postCommitLayer));
    }),
);

it.effect(
  "protects pending and running capture tasks during ProjectionMaintenance.purgeDeletedThread and cleans up once deleted capture cancels",
  () =>
    Effect.gen(function* () {
      const llmStarted = yield* Deferred.make<void>();
      const llmRelease = yield* Deferred.make<void>();

      const layer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(llmStarted, void 0);
            yield* Deferred.await(llmRelease);
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Must not write on deleted thread",
                  body: "Should be blocked by write-tx & postAccess checks.",
                  tags: [],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:delete-purge");
        const threadId = ThreadId.make("thread:delete-purge");
        const runId = RunId.make("run:delete-purge");
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });
        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Pending note for deleted thread",
          body: "Should stay protected while running, then cancelled & cleaned up after purge.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: seeded.scopeId,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [note.noteId],
            createdAt: nowIso,
          }),
        );

        // Fork worker so task enters 'running' cleanly before thread deletion.
        const fiber = yield* worker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(llmStarted);

        // User deletes thread while capture is running.
        yield* sink.commitCommand({
          commandId: CommandId.make("command:thread-delete"),
          threadId,
          commandType: "thread.delete",
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("event:thread-delete"),
              type: "thread.deleted",
              threadId,
              providerInstanceId: CODEX_INSTANCE,
              occurredAt: now,
              payload: { ...seeded.thread, deletedAt: now },
            },
          ],
        });

        // Purge MUST skip while task is running, preserving runs & notes.
        assert.equal(yield* maintenance.purgeDeletedThread(threadId), 0);
        const notesWhileProtected = yield* memory.listNotes({ projectId, runId });
        assert.equal(notesWhileProtected.length, 1);

        // Release capture -> notices thread is deleted, cancels task and notes without writing memory.
        yield* Deferred.succeed(llmRelease, void 0);
        assert.isTrue(yield* Fiber.join(fiber));
        assert.equal(
          (yield* memory.listEntries({ projectId, status: "active" })).entries.length,
          0,
        );

        const settledTask = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(settledTask));
        if (Option.isSome(settledTask)) {
          assert.equal(settledTask.value.status, "cancelled");
        }

        // Now purgeDeletedThread succeeds and cleans up deleted thread runs + cancelled notes.
        assert.isAbove(yield* maintenance.purgeDeletedThread(threadId), 0);
        const notesAfterPurge = yield* memory.listNotes({ projectId, runId });
        assert.equal(notesAfterPurge.length, 0);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "cancels capture cleanly when thread gains guestShare while extraction is in-flight",
  () =>
    Effect.gen(function* () {
      const guestStarted = yield* Deferred.make<void>();
      const guestRelease = yield* Deferred.make<void>();
      const layer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(guestStarted, void 0);
            yield* Deferred.await(guestRelease);
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Guest leaked decision",
                  body: "Must never commit after thread gained guestShare.",
                  tags: [],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const projectGuest = ProjectId.make("project:guest-race");
        const threadGuest = ThreadId.make("thread:guest-race");
        const runGuest = RunId.make("run:guest-race");

        const seededGuest = yield* seedCaptureScenario({
          projectId: projectGuest,
          threadId: threadGuest,
          runId: runGuest,
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId: projectGuest,
            threadId: threadGuest,
            runId: runGuest,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: seededGuest.scopeId,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [
                {
                  scopeId: seededGuest.scopeId,
                  scopeKind: "root_run",
                  cwd: "/tmp/project-memory-worker-repo",
                  repositoryPath: null,
                  checkpointId: `cp:${runGuest}`,
                  status: "ready",
                  ordinalWithinScope: 1,
                  baselineOrdinalWithinScope: 0,
                  baselineRef: null,
                  endRef: null,
                  files: [{ path: "src/guest.ts", additions: 4, deletions: 0, kind: "modified" }],
                },
              ],
            },
            explicitNoteIds: [],
            createdAt: nowIso,
          }),
        );

        const guestFiber = yield* worker.runOnce.pipe(Effect.forkChild);
        yield* Deferred.await(guestStarted);

        yield* sink.write({
          events: [
            {
              id: EventId.make("event:guest-share-enabled"),
              type: "thread.guest-share-updated",
              threadId: threadGuest,
              providerInstanceId: CODEX_INSTANCE,
              occurredAt: now,
              payload: {
                ...seededGuest.thread,
                guestShare: {
                  id: GuestShareId.make("guest:race-1"),
                  host: "share.t3.codes",
                  createdAt: NOW,
                  expiresAt: "2026-12-06T10:00:00.000Z",
                  guestName: null,
                  messages: [],
                },
              },
            },
          ],
        });

        yield* Deferred.succeed(guestRelease, void 0);
        assert.isTrue(yield* Fiber.join(guestFiber));

        const guestEntries = yield* memory.listEntries({
          projectId: projectGuest,
          status: "active",
        });
        assert.equal(guestEntries.entries.length, 0);
        const guestTask = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runGuest),
        });
        assert.isTrue(Option.isSome(guestTask));
        if (Option.isSome(guestTask)) {
          assert.equal(guestTask.value.status, "cancelled");
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "recovers orphaned running tasks on process loss without duplicate LLM calls or duplicate entries when receipt already committed",
  () =>
    Effect.gen(function* () {
      let llmCalls = 0;
      const layer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.sync(() => {
            llmCalls += 1;
            return {
              entries: [
                {
                  category: "LESSONS",
                  title: "Idempotent recovered lesson",
                  body: "Persisted exactly once despite crash recovery.",
                  tags: ["crash-recovery"],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const envId = yield* memory.resolveEnvironmentId();
        const projectId = ProjectId.make("project:crash-recovery");
        const threadMidCrash = ThreadId.make("thread:crash-mid");
        const threadPostCrash = ThreadId.make("thread:crash-post");
        const runMidCrash = RunId.make("run:crash-mid");
        const runPostCommitCrash = RunId.make("run:crash-post-commit");
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        // 1. Mid-extraction crash: queue row left in 'running', no receipt yet -> reconcile requeues & completes once.
        yield* seedCaptureScenario({
          projectId,
          threadId: threadMidCrash,
          runId: runMidCrash,
          runOrdinal: 1,
        });
        const midNote = yield* memory.recordNote({
          projectId,
          threadId: threadMidCrash,
          runId: runMidCrash,
          category: "LESSONS",
          title: "Mid crash note",
          body: "Recover after process restart.",
          tags: [],
          files: [],
        });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId: threadMidCrash,
            runId: runMidCrash,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: `scope:${threadMidCrash}`,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [midNote.noteId],
            createdAt: nowIso,
          }),
        );
        yield* sql`
          UPDATE project_memory_capture_queue
          SET status = 'running', attempts = 1, claimed_at = ${nowIso}
          WHERE task_id = ${ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runMidCrash)}
        `;

        const reconciledMid = yield* worker.reconcileAfterProcessLoss;
        assert.equal(reconciledMid.requeued, 1);
        assert.equal(yield* worker.drain(), 1);
        assert.equal(llmCalls, 1);

        const activeAfterMid = yield* memory.listEntries({ projectId, status: "active" });
        assert.equal(activeAfterMid.entries.length, 1);

        // 2. Post-DB-commit crash: entry + receipt already committed, queue row simulated stuck 'running'.
        yield* seedCaptureScenario({
          projectId,
          threadId: threadPostCrash,
          runId: runPostCommitCrash,
          runOrdinal: 1,
        });
        const postNote = yield* memory.recordNote({
          projectId,
          threadId: threadPostCrash,
          runId: runPostCommitCrash,
          category: "DECISIONS",
          title: "Already committed note",
          body: "Receipt exists before queue settlement.",
          tags: [],
          files: [],
        });
        const taskPostId =
          ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runPostCommitCrash);
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId: threadPostCrash,
            runId: runPostCommitCrash,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: `scope:${threadPostCrash}`,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [],
            },
            explicitNoteIds: [postNote.noteId],
            createdAt: nowIso,
          }),
        );

        yield* sql`
          UPDATE project_memory_capture_queue
          SET status = 'running', attempts = 1, claimed_at = ${nowIso}
          WHERE task_id = ${taskPostId}
        `;

        const committed = yield* memory.commitCapture({
          taskId: taskPostId,
          expectedTaskAttempts: 1,
          projectId,
          threadId: threadPostCrash,
          runId: runPostCommitCrash,
          expectedRevision: activeAfterMid.revision,
          expectedGeneration: activeAfterMid.generation,
          consumedNoteIds: [postNote.noteId],
          entries: [
            {
              category: "DECISIONS",
              title: "Pre-crash committed decision",
              body: "Already committed with capture receipt.",
              tags: [],
              files: [],
              source: {
                kind: "capture",
                projectId,
                threadId: threadPostCrash,
                runId: runPostCommitCrash,
              },
            },
          ],
        });
        assert.equal(committed.outcome, "applied");

        // Leave queue row as 'running' to simulate process crash right before queue mark.
        yield* sql`
          UPDATE project_memory_capture_queue
          SET status = 'running', attempts = 1, claimed_at = ${nowIso}, completed_at = NULL
          WHERE task_id = ${taskPostId}
        `;

        const llmCallsBeforeReplay = llmCalls;
        const reconciledPost = yield* worker.reconcileAfterProcessLoss;
        assert.equal(reconciledPost.requeued, 1);
        assert.equal(yield* worker.drain(), 1);
        assert.equal(
          llmCalls,
          llmCallsBeforeReplay,
          "reconciled replay with committed receipt must skip redundant LLM call",
        );

        const finalTask = yield* worker.getTask({ taskId: taskPostId });
        assert.isTrue(Option.isSome(finalTask));
        if (Option.isSome(finalTask)) {
          assert.equal(finalTask.value.status, "completed");
        }
        const finalEntries = yield* memory.listEntries({ projectId, status: "active" });
        assert.equal(finalEntries.entries.length, 2);

        // Direct replay of commitCapture remains deduplicated.
        const replay = yield* memory.commitCapture({
          taskId: taskPostId,
          expectedTaskAttempts: 2,
          projectId,
          threadId: threadPostCrash,
          runId: runPostCommitCrash,
          expectedRevision: finalEntries.revision,
          expectedGeneration: finalEntries.generation,
          consumedNoteIds: [postNote.noteId],
          entries: [],
        });
        assert.equal(replay.outcome, "deduplicated");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "wakes background daemon on CheckpointCaptureService commit without polling and shuts down cleanly on interrupt",
  () =>
    Effect.gen(function* () {
      const committedSignal = yield* Deferred.make<void>();
      const layer = makeCaptureWorkerHarness({
        onAfterCommitCapture: () => Deferred.succeed(committedSignal, void 0).pipe(Effect.ignore),
        extractProjectMemory: () =>
          Effect.succeed({
            entries: [
              {
                category: "DECISIONS",
                title: "Daemon auto-captured entry",
                body: "Woke via signal without polling.",
                tags: ["daemon"],
                files: [],
                supersedesEntryId: null,
              },
            ],
          }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const captureService = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
          const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          const daemonFiber = yield* ProjectMemoryCaptureWorker.runDaemonWithOptions({
            concurrency: 2,
            livenessPollIntervalMs: 60_000,
          }).pipe(Effect.forkScoped);

          const projectId = ProjectId.make("project:daemon-wake");
          const threadId = ThreadId.make("thread:daemon-wake");
          const runId = RunId.make("run:daemon-wake");
          const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });

          yield* captureService.execute({
            threadId,
            runId,
            scopeId: seeded.scopeId,
          });

          yield* Deferred.await(committedSignal);

          const task = yield* worker.getTask({
            taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
          });
          assert.isTrue(Option.isSome(task));
          if (Option.isSome(task)) {
            assert.equal(task.value.status, "completed");
          }

          const entries = yield* memory.listEntries({ projectId, status: "active" });
          assert.equal(entries.entries.length, 1);
          assert.equal(entries.entries[0]?.title, "Daemon auto-captured entry");

          yield* Fiber.interrupt(daemonFiber);
        }),
      ).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "authorizes the configured textGenerationModelSelection when a run comes from a different provider instance",
  () =>
    Effect.gen(function* () {
      const layer = makeCaptureWorkerHarness({
        extractProjectMemory: () =>
          Effect.succeed({
            entries: [
              {
                category: "DECISIONS",
                title: "Cross-provider capture works",
                body: "Background capture uses the configured text generation provider.",
                tags: ["capture"],
                files: [],
                supersedesEntryId: null,
              },
            ],
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const captureService = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;

        const projectId = ProjectId.make("project:cross-provider-capture");
        const threadId = ThreadId.make("thread:cross-provider-capture");
        const runId = RunId.make("run:cross-provider-capture");
        const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });

        // Simulate a run authored on a different provider instance than `textGenerationModelSelection` (`codex`).
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET provider = 'antigravity', provider_instance_id = 'antigravity_3'
          WHERE run_id = ${runId}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET default_provider = 'antigravity_3'
          WHERE thread_id = ${threadId}
        `;

        yield* captureService.execute({
          threadId,
          runId,
          scopeId: seeded.scopeId,
        });

        yield* worker.drain();

        const task = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(task));
        if (Option.isSome(task)) {
          assert.equal(task.value.status, "completed");
        }

        const entries = yield* memory.listEntries({ projectId, status: "active" });
        assert.equal(entries.entries.length, 1);
        assert.equal(entries.entries[0]?.title, "Cross-provider capture works");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "publishes capture_started -> capture_applied on commit and capture_started -> capture_finished when skipped",
  () =>
    Effect.gen(function* () {
      let callCount = 0;
      const layer = makeCaptureWorkerHarness({
        extractProjectMemory: () => {
          callCount += 1;
          if (callCount === 1) {
            return Effect.succeed({
              entries: [
                {
                  category: "DECISIONS",
                  title: "Emit live capture events",
                  body: "Worker emits capture_started and capture_applied on commit.",
                  tags: ["events"],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            });
          }
          return Effect.succeed({ entries: [] });
        },
      });

      yield* Effect.gen(function* () {
        const captureService = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;

        const projectId = ProjectId.make("project:capture-events");
        const threadId = ThreadId.make("thread:capture-events");
        const run1 = RunId.make("run:capture-events-1");
        const run2 = RunId.make("run:capture-events-2");

        const seeded1 = yield* seedCaptureScenario({ projectId, threadId, runId: run1 });
        const appliedFiber = yield* memory.subscribeEvents({ projectId, threadId }).pipe(
          Stream.filter((event) => event.type !== "revision_changed"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

        yield* captureService.execute({ threadId, runId: run1, scopeId: seeded1.scopeId });
        yield* worker.drain();

        const firstCycle = [...(yield* Fiber.join(appliedFiber))];
        assert.deepEqual(
          firstCycle.map((event) => event.type),
          ["capture_started", "capture_applied"],
        );
        if (firstCycle[1]?.type === "capture_applied") {
          assert.equal(firstCycle[1].addedCount, 1);
          assert.equal(firstCycle[1].categoryCounts.DECISIONS, 1);
          assert.equal(firstCycle[1].entries[0]?.title, "Emit live capture events");
        }

        const thread2 = ThreadId.make("thread:capture-events-2");
        const seeded2 = yield* seedCaptureScenario({
          projectId,
          threadId: thread2,
          runId: run2,
        });
        const skippedFiber = yield* memory.subscribeEvents({ projectId, threadId: thread2 }).pipe(
          Stream.filter((event) => event.type !== "revision_changed"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

        yield* captureService.execute({ threadId: thread2, runId: run2, scopeId: seeded2.scopeId });
        yield* worker.drain();

        const secondCycle = [...(yield* Fiber.join(skippedFiber))];
        assert.deepEqual(
          secondCycle.map((event) => event.type),
          ["capture_started", "capture_finished"],
        );
        if (secondCycle[1]?.type === "capture_finished") {
          assert.equal(secondCycle[1].outcome, "skipped");
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "pre-gate skips noise-only files, trivial single-file edits, and delegated subagents without explicit notes while preserving explicit notes",
  () =>
    Effect.sync(() => {
      const makeScope = (
        files: ReadonlyArray<{
          readonly path: string;
          readonly additions: number;
          readonly deletions: number;
        }>,
      ): ProjectMemoryCaptureWorker.ProjectMemoryCaptureScopeEvidence => ({
        scopeId: "scope:gate",
        scopeKind: "root",
        cwd: "/tmp/repo",
        repositoryPath: "/tmp/repo",
        checkpointId: "cp:1",
        status: "ready",
        ordinalWithinScope: 1,
        baselineOrdinalWithinScope: 0,
        baselineRef: null,
        endRef: null,
        files: files.map((file) => ({ ...file, kind: "modified" })),
      });

      const noiseOnly = CheckpointCaptureService.evaluateProjectMemoryCaptureGate({
        scopes: [
          makeScope([
            { path: "pnpm-lock.yaml", additions: 200, deletions: 180 },
            { path: "apps/web/src/i18n/translations/zh.json", additions: 12, deletions: 4 },
            { path: "apps/web/src/__snapshots__/Foo.snap", additions: 20, deletions: 10 },
          ]),
        ],
        explicitNoteIds: [],
        threadPayloadJson: "{}",
      });
      assert.isFalse(noiseOnly.shouldEnqueue);
      assert.equal(noiseOnly.skipReason, "noise_only_files");

      const trivial = CheckpointCaptureService.evaluateProjectMemoryCaptureGate({
        scopes: [makeScope([{ path: "apps/web/src/App.tsx", additions: 2, deletions: 1 }])],
        explicitNoteIds: [],
        threadPayloadJson: "{}",
      });
      assert.isFalse(trivial.shouldEnqueue);
      assert.equal(trivial.skipReason, "trivial_change");

      const subagentNoNotes = CheckpointCaptureService.evaluateProjectMemoryCaptureGate({
        scopes: [makeScope([{ path: "apps/server/src/ws.ts", additions: 80, deletions: 20 }])],
        explicitNoteIds: [],
        threadPayloadJson: JSON.stringify({
          lineage: { parentThreadId: "thread:parent", relationshipToParent: "subagent" },
        }),
      });
      assert.isFalse(subagentNoNotes.shouldEnqueue);
      assert.equal(subagentNoNotes.skipReason, "subagent_deferred");

      const subagentWithNote = CheckpointCaptureService.evaluateProjectMemoryCaptureGate({
        scopes: [makeScope([{ path: "apps/server/src/ws.ts", additions: 80, deletions: 20 }])],
        explicitNoteIds: ["pmn_explicit_1"],
        threadPayloadJson: JSON.stringify({
          lineage: { parentThreadId: "thread:parent", relationshipToParent: "subagent" },
        }),
      });
      assert.isTrue(subagentWithNote.shouldEnqueue);

      const mixedWithNoise = CheckpointCaptureService.evaluateProjectMemoryCaptureGate({
        scopes: [
          makeScope([
            { path: "pnpm-lock.yaml", additions: 400, deletions: 300 },
            { path: "packages/contracts/src/projectMemory.ts", additions: 40, deletions: 2 },
          ]),
        ],
        explicitNoteIds: [],
        threadPayloadJson: "{}",
      });
      assert.isTrue(mixedWithNoise.shouldEnqueue);
      assert.deepEqual(
        mixedWithNoise.scopes[0]?.files.map((file) => file.path),
        ["packages/contracts/src/projectMemory.ts"],
      );
    }),
);

it.effect(
  "default worker authorizes L2 final assistant conclusion for explicitly configured provider and blocks silent cross-account fallback",
  () =>
    Effect.gen(function* () {
      const capturedInputs: Array<TextGeneration.ProjectMemoryExtractionInput> = [];
      const happyLayer = makeCaptureWorkerHarness({
        extractProjectMemory: (input) =>
          Effect.sync(() => {
            capturedInputs.push(input);
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Use L2 final conclusion for 43-file run",
                  body: "Worker passes the authorized final assistant conclusion so multi-file turns yield durable decisions.",
                  tags: ["project-memory"],
                  files: [{ relativePath: "apps/server/src/ws.ts" }],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const envId = yield* memory.resolveEnvironmentId();

        const projectId = ProjectId.make("project:worker-l2");
        const threadId = ThreadId.make("thread:worker-l2");
        const runId = RunId.make("run:worker-l2");
        const nowIso = "2026-12-06T06:00:00.000Z";

        const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          )
          VALUES (
            'msg:worker-l2-assistant',
            ${threadId},
            ${runId},
            ${`node:${runId}`},
            'assistant',
            0,
            ${nowIso},
            ${nowIso},
            ${JSON.stringify({
              id: "msg:worker-l2-assistant",
              role: "assistant",
              text: "Implemented live push over WS PubSub and kept snapshots zero-migration in apps/server/src/ws.ts.",
            })}
          )
        `;
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "codex",
            providerInstanceId: CODEX_INSTANCE,
            evidence: {
              version: 1,
              primaryScopeId: seeded.scopeId,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [
                {
                  scopeId: seeded.scopeId,
                  scopeKind: "root",
                  cwd: "/tmp/repo",
                  repositoryPath: "/tmp/repo",
                  checkpointId: "cp:worker-l2",
                  status: "ready",
                  ordinalWithinScope: 1,
                  baselineOrdinalWithinScope: 0,
                  baselineRef: null,
                  endRef: null,
                  files: Array.from({ length: 43 }, (_, idx) => ({
                    path: idx === 0 ? "apps/server/src/ws.ts" : `apps/web/src/mod-${idx}.tsx`,
                    additions: 60,
                    deletions: 5,
                    kind: "modified",
                  })),
                },
              ],
            },
            explicitNoteIds: [],
            createdAt: nowIso,
          }),
        );

        assert.equal(yield* worker.drain(), 1);
        assert.lengthOf(capturedInputs, 1);
        assert.isAbove(capturedInputs[0]?.conversationHighlights?.length ?? 0, 0);
        assert.include(
          capturedInputs[0]?.conversationHighlights?.[0]?.summary ?? "",
          "Implemented live push over WS PubSub",
        );
        const active = yield* memory.listEntries({ projectId, status: "active" });
        assert.equal(active.entries.length, 1);
      }).pipe(Effect.provide(happyLayer));

      // Silent fallback from project-disabled configured instance to another non-same-origin provider must fail closed.
      const claudeInstance = ProviderInstanceId.make("claudeAgent");
      const fallbackProjectId = ProjectId.make("project:worker-fallback");
      let fallbackLlmCalls = 0;
      const fallbackLayer = makeCaptureWorkerHarness({
        settings: {
          projectMemoryMode: "auto",
          textGenerationModelSelection: {
            instanceId: claudeInstance,
            model: "claude-haiku-5-5",
          },
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            [claudeInstance]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {},
            },
          },
          projectSettingsOverrides: {
            [fallbackProjectId]: {
              providerInstances: {
                [claudeInstance]: { enabled: false },
              },
            },
          },
        },
        extractProjectMemory: () =>
          Effect.sync(() => {
            fallbackLlmCalls++;
            return { entries: [] };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* ProjectMemoryCaptureWorker.ProjectMemoryCaptureWorker;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const envId = yield* memory.resolveEnvironmentId();

        const projectId = fallbackProjectId;
        const threadId = ThreadId.make("thread:worker-fallback");
        const runId = RunId.make("run:worker-fallback");
        const nowIso = "2026-12-06T06:05:00.000Z";

        const seeded = yield* seedCaptureScenario({ projectId, threadId, runId });
        yield* sql.withTransaction(
          ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(sql, {
            environmentId: envId,
            projectId,
            threadId,
            runId,
            attemptId: null,
            runOrdinal: 1,
            providerDriver: "claudeAgent",
            providerInstanceId: claudeInstance,
            evidence: {
              version: 1,
              primaryScopeId: seeded.scopeId,
              primaryBaselineRef: null,
              primaryEndRef: null,
              scopes: [
                {
                  scopeId: seeded.scopeId,
                  scopeKind: "root",
                  cwd: "/tmp/repo",
                  repositoryPath: "/tmp/repo",
                  checkpointId: "cp:fallback",
                  status: "ready",
                  ordinalWithinScope: 1,
                  baselineOrdinalWithinScope: 0,
                  baselineRef: null,
                  endRef: null,
                  files: [
                    {
                      path: "apps/server/src/ws.ts",
                      additions: 25,
                      deletions: 3,
                      kind: "modified",
                    },
                  ],
                },
              ],
            },
            explicitNoteIds: [],
            createdAt: nowIso,
          }),
        );

        assert.equal(yield* worker.drain(), 1);
        assert.equal(fallbackLlmCalls, 0);
        const task = yield* worker.getTask({
          taskId: ProjectMemoryCaptureWorker.projectMemoryCaptureTaskId(runId),
        });
        assert.isTrue(Option.isSome(task));
        if (Option.isSome(task)) {
          assert.equal(task.value.status, "cancelled");
          assert.include(task.value.lastError ?? "", "unauthorized_route");
        }
      }).pipe(Effect.provide(fallbackLayer));
    }),
);
