import {
  CheckpointScopeId,
  CommandId,
  RunId,
  ThreadId,
  type EnvironmentId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import {
  CHECKPOINT_TOO_LARGE_NOTICE,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import { PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN } from "@t3tools/contracts/projectMemory";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { resolveProjectMemoryMode } from "@t3tools/shared/projectSettings";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectMemoryCaptureWorker from "../projectMemory/ProjectMemoryCaptureWorker.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_LOCAL_ENVIRONMENT_ID = "environment:local" as EnvironmentId;

function parseThreadPayloadRecord(payloadJson: string): {
  readonly guestShare?: unknown;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | null;
  readonly lineage?: { readonly relationshipToParent?: string | null } | null;
} | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as {
      readonly guestShare?: unknown;
      readonly linkOrigin?: OrchestrationV2LinkOrigin | null;
      readonly lineage?: { readonly relationshipToParent?: string | null } | null;
    };
  } catch {
    return null;
  }
}

function isThreadPayloadIsolated(payloadJson: string): boolean {
  const record = parseThreadPayloadRecord(payloadJson);
  if (record === null) return false;
  if (record.guestShare !== null && record.guestShare !== undefined) {
    return true;
  }
  return record.linkOrigin != null && linkOriginIsFenced(record.linkOrigin);
}

const NOISE_FILE_BASENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "gemfile.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "flake.lock",
]);

const NOISE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)(?:dist|build|\.next|coverage)\//i,
  /(?:^|\/)i18n\/translations\/[^/]+\.(?:json|ts)$/i,
  /\.(?:generated|gen)\.[^./]+$/i,
  /\.snap$/i,
  /\.min\.(?:js|css)$/i,
  /\.(?:png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf)$/i,
];

const TRIVIAL_SINGLE_FILE_CHURN_LIMIT = 4;

function isProjectMemoryNoiseFilePath(rawPath: string): boolean {
  const normalized = rawPath.trim().replaceAll("\\", "/");
  if (normalized.length === 0) return true;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (NOISE_FILE_BASENAMES.has(basename)) return true;
  return NOISE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export type ProjectMemoryCaptureGateSkipReason =
  | "subagent_deferred"
  | "noise_only_files"
  | "trivial_change"
  | "no_evidence";

export function evaluateProjectMemoryCaptureGate(input: {
  readonly scopes: ReadonlyArray<ProjectMemoryCaptureWorker.ProjectMemoryCaptureScopeEvidence>;
  readonly explicitNoteIds: ReadonlyArray<string>;
  readonly threadPayloadJson: string;
}): {
  readonly shouldEnqueue: boolean;
  readonly scopes: ReadonlyArray<ProjectMemoryCaptureWorker.ProjectMemoryCaptureScopeEvidence>;
  readonly skipReason: ProjectMemoryCaptureGateSkipReason | null;
} {
  const filteredScopes = input.scopes
    .map((scope) => ({
      ...scope,
      files: scope.files.filter((file) => !isProjectMemoryNoiseFilePath(file.path)),
    }))
    .filter((scope) => scope.files.length > 0);

  if (input.explicitNoteIds.length > 0) {
    return {
      shouldEnqueue: true,
      scopes: filteredScopes.length > 0 ? filteredScopes : input.scopes,
      skipReason: null,
    };
  }

  const record = parseThreadPayloadRecord(input.threadPayloadJson);
  if (record?.lineage?.relationshipToParent === "subagent") {
    return { shouldEnqueue: false, scopes: [], skipReason: "subagent_deferred" };
  }

  if (input.scopes.length === 0) {
    return { shouldEnqueue: false, scopes: [], skipReason: "no_evidence" };
  }

  if (filteredScopes.length === 0) {
    return { shouldEnqueue: false, scopes: [], skipReason: "noise_only_files" };
  }

  let effectiveFileCount = 0;
  let totalChurn = 0;
  for (const scope of filteredScopes) {
    effectiveFileCount += scope.files.length;
    for (const file of scope.files) {
      totalChurn += Math.max(0, file.additions) + Math.max(0, file.deletions);
    }
  }
  if (effectiveFileCount === 1 && totalChurn < TRIVIAL_SINGLE_FILE_CHURN_LIMIT) {
    return { shouldEnqueue: false, scopes: [], skipReason: "trivial_change" };
  }

  return { shouldEnqueue: true, scopes: filteredScopes, skipReason: null };
}

// Git processes are already capped server-wide; this keeps one thread from taking every slot.
const REPOSITORY_CAPTURE_CONCURRENCY = 6;

export class CheckpointCaptureExecutionError extends Schema.TaggedError<CheckpointCaptureExecutionError>()(
  "CheckpointCaptureExecutionError",
  {
    threadId: ThreadId,
    runId: RunId,
    scopeId: CheckpointScopeId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isCheckpointCaptureExecutionError = Schema.is(CheckpointCaptureExecutionError);

export interface CheckpointCaptureServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scopeId: CheckpointScopeId;
  }) => Effect.Effect<void, CheckpointCaptureExecutionError>;
}

export class CheckpointCaptureServiceV2 extends Context.Service<
  CheckpointCaptureServiceV2,
  CheckpointCaptureServiceV2Shape
>()("t3/orchestration-v2/CheckpointCaptureService/CheckpointCaptureServiceV2") {}

export const layer: Layer.Layer<
  CheckpointCaptureServiceV2,
  never,
  | CheckpointService.CheckpointServiceV2
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStore.ProjectionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointCaptureServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const serverSettings = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    );
    const serverConfig = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerConfig.ServerConfig),
    );
    const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
    const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
    const environmentIdentity = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
    );
    const managedFolders = Option.getOrUndefined(
      yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders),
    );
    const captureSignal = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectMemoryCaptureWorker.ProjectMemoryCaptureSignal),
    );

    const resolveEnvironmentId = Effect.fnUntraced(function* () {
      if (environmentIdentity !== undefined) {
        return yield* environmentIdentity.getEnvironmentId;
      }
      if (serverConfig !== undefined && fileSystem !== undefined) {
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
      }
      return DEFAULT_LOCAL_ENVIRONMENT_ID;
    });

    const execute = Effect.fn("orchestrationV2.checkpointCapture.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scopeId: CheckpointScopeId;
    }) {
      const context = yield* projections.getCheckpointCaptureContext(input.threadId, input, {
        preservedCheckpoints: "baselines",
      });
      const { run, rootNode, scope, providerThread, preservedCheckpointOrdinals, sideChat } =
        context;
      // Runs settle before capture; `waiting` is a run persisted before captures ran after settling.
      const settled =
        run?.status === "completed" ||
        run?.status === "interrupted" ||
        run?.status === "cancelled" ||
        run?.status === "failed";

      // A checkpoint on a settled run proves this at-least-once effect already committed.
      if (run !== undefined && run.checkpointId !== null && settled) {
        return;
      }
      // Rollback uses the same lane and can precede a capture retry; preserve the restored workspace and discarded run.
      if (run?.status === "rolled_back") {
        return;
      }

      if (
        run === undefined ||
        (run.status !== "waiting" && !settled) ||
        rootNode === undefined ||
        scope === undefined ||
        rootNode.checkpointScopeId !== scope.id ||
        providerThread === undefined
      ) {
        return yield* new CheckpointCaptureExecutionError({
          threadId: input.threadId,
          runId: input.runId,
          scopeId: input.scopeId,
          cause: "The persisted checkpoint capture target is incomplete or was discarded.",
        });
      }

      const capturedAt = yield* DateTime.now;
      const baselineOrdinalWithinScope = Math.max(0, run.ordinal - 1);
      const isPreserved = (ordinalWithinScope: number) =>
        preservedCheckpointOrdinals.includes(ordinalWithinScope);
      // The baselines this capture materializes are attributed to the run materializing them. The
      // thread's scope may already be a later run's: one queued meanwhile, or sent after Stop.
      const materializeBaseline = (ordinalWithinScope: number) =>
        checkpoints.materializeBaselineCheckpoint({
          scope,
          ordinalWithinScope,
          nodeId: rootNode.id,
          capturedAt: run.requestedAt,
          forceMissing: sideChat,
        });
      // The tracked Git folders the thread reaches now. One added since the turn began has no
      // baseline, so its first checkpoint lists no files; one removed is simply not captured.
      const repositoryScopes =
        sideChat || context.thread === undefined
          ? []
          : yield* checkpoints.repositoryScopes({ rootScope: scope, ...context.thread });
      const nested =
        repositoryScopes.length === 0
          ? undefined
          : yield* checkpoints.nestedScopePaths([scope, ...repositoryScopes]);
      const excluded = (target: OrchestrationV2CheckpointScope) => {
        const excludePaths = nested?.get(target.id);
        return excludePaths === undefined ? {} : { excludePaths };
      };
      // Each scope is checked on its own, so a retried capture fills only what is missing.
      const captureRoot = Effect.gen(function* () {
        // Materializing a baseline waits on the folder's lock before the capture does.
        const capturesBeforeLock = yield* checkpoints.capturesSoFar(scope.cwd);
        const threadStartCheckpoint =
          baselineOrdinalWithinScope === 0 || isPreserved(0) ? null : yield* materializeBaseline(0);
        const baselineCheckpoint = isPreserved(baselineOrdinalWithinScope)
          ? null
          : yield* materializeBaseline(baselineOrdinalWithinScope);
        const checkpoint = yield* checkpoints.capture({
          scope,
          runId: run.id,
          nodeId: rootNode.id,
          ordinalWithinScope: run.ordinal,
          appRunOrdinal: run.ordinal,
          capturedAt,
          forceMissing: sideChat,
          capturesBeforeLock,
          ...excluded(scope),
        });
        return { threadStartCheckpoint, baselineCheckpoint, checkpoint };
      });
      const recordedScopes = new Map(
        context.repositoryScopes.map((recorded) => [recorded.id, recorded]),
      );
      const captureRepository = Effect.fnUntraced(function* (
        prepared: OrchestrationV2CheckpointScope,
      ) {
        const recorded = recordedScopes.get(prepared.id);
        // A recorded scope keeps the run that first used it; only a renamed folder rewrites it.
        const changed =
          recorded === undefined ||
          recorded.cwd !== prepared.cwd ||
          recorded.label !== prepared.label;
        const target =
          recorded === undefined
            ? prepared
            : changed
              ? {
                  ...prepared,
                  runId: recorded.runId,
                  nodeId: recorded.nodeId,
                  createdAt: recorded.createdAt,
                }
              : recorded;
        const captured = yield* checkpoints.captureRepository({
          scope: target,
          runId: run.id,
          nodeId: rootNode.id,
          ordinalWithinScope: run.ordinal,
          capturedAt,
          baselineCapturedAt: run.requestedAt,
          baselineRecorded: context.repositoryScopesWithBaseline.includes(target.id),
          ...excluded(target),
        });
        // Only a repository with something to show is recorded, so the rest cost no events,
        // rows or bytes on the wire.
        return Option.match(captured, {
          onNone: () => [],
          onSome: (capture) => [{ scope: changed ? target : null, ...capture }],
        });
      });
      const [{ threadStartCheckpoint, baselineCheckpoint, checkpoint }, repositoryCaptures] =
        yield* Effect.all(
          [
            captureRoot,
            Effect.forEach(repositoryScopes, captureRepository, {
              concurrency: REPOSITORY_CAPTURE_CONCURRENCY,
            }),
          ],
          { concurrency: 2 },
        );
      const captured = [
        checkpoint,
        ...repositoryCaptures.flat().map((capture) => capture.checkpoint),
      ];
      const tooLarge = (yield* Effect.forEach(captured, checkpoints.hitSizeLimit)).includes(true);
      const commandId = CommandId.make(`command:effect:checkpoint.capture:${run.id}`);
      const checkpointEvent = (payload: OrchestrationV2Checkpoint) =>
        Effect.map(ids.allocate.event({ threadId: input.threadId, commandId }), (id) => ({
          id,
          type: "checkpoint.captured" as const,
          threadId: input.threadId,
          ...(payload.runId === null ? {} : { runId: payload.runId }),
          nodeId: payload.nodeId,
          driver: providerThread.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: capturedAt,
          payload,
        }));
      const repositoryEvents = yield* Effect.forEach(repositoryCaptures.flat(), (capture) =>
        Effect.gen(function* () {
          return [
            ...(capture.scope === null
              ? []
              : [
                  {
                    id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                    type: "checkpoint-scope.created" as const,
                    threadId: input.threadId,
                    runId: run.id,
                    nodeId: rootNode.id,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt: capturedAt,
                    payload: capture.scope,
                  },
                ]),
            ...(capture.baseline === null ? [] : [yield* checkpointEvent(capture.baseline)]),
            yield* checkpointEvent(capture.checkpoint),
          ];
        }),
      );
      // Stop and deletion may commit while Git captures; reread under their lock before finalizing.
      yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const { runs } = yield* projections.getThreadRecords(input.threadId, ["runs"], {
            runIds: [run.id],
          });
          const currentRun = runs[0];
          if (currentRun === undefined || currentRun.activeAttemptId !== run.activeAttemptId) {
            return;
          }
          const legacyWaiting = currentRun.status === "waiting";
          if (
            !legacyWaiting &&
            currentRun.status !== "completed" &&
            currentRun.status !== "interrupted" &&
            currentRun.status !== "cancelled" &&
            currentRun.status !== "failed"
          ) {
            return;
          }
          // A Stop accepted once the provider's turn had ended stored only its request: the
          // terminal already wrote `completed` (or legacy `waiting`). That Stop still wins here.
          const stopSignals =
            !legacyWaiting && currentRun.status !== "completed"
              ? []
              : (yield* projections.getThreadRecords(input.threadId, ["turnItems"], {
                  turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
                  turnItemStatuses: ["completed", "interrupted"],
                  turnItemRunIds: [run.id],
                })).turnItems;
          const stopRequest = stopSignals.some((item) => item.type === "run_interrupt_result")
            ? undefined
            : stopSignals.find((item) => item.type === "run_interrupt_request");
          const settledStatus =
            stopRequest === undefined ? ("completed" as const) : ("interrupted" as const);
          const settlesRun = legacyWaiting || stopRequest !== undefined;
          const finalRunStatus = settlesRun ? settledStatus : currentRun.status;
          const settings =
            finalRunStatus === "completed" && serverSettings !== undefined
              ? yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined))
              : undefined;
          const environmentId =
            settings !== undefined ? yield* resolveEnvironmentId() : DEFAULT_LOCAL_ENVIRONMENT_ID;
          const readyScopeCandidates: Array<ProjectMemoryCaptureWorker.ProjectMemoryCaptureScopeEvidence> =
            [];
          if (checkpoint.status === "ready" && checkpoint.files.length > 0) {
            readyScopeCandidates.push({
              scopeId: scope.id,
              scopeKind: scope.kind,
              cwd: scope.cwd,
              repositoryPath: scope.repositoryPath ?? null,
              checkpointId: checkpoint.id,
              status: "ready",
              ordinalWithinScope: checkpoint.ordinalWithinScope,
              baselineOrdinalWithinScope,
              baselineRef: baselineCheckpoint?.ref ?? threadStartCheckpoint?.ref ?? null,
              endRef: checkpoint.ref,
              files: checkpoint.files.map((file) => ({
                path: file.path,
                additions: file.additions,
                deletions: file.deletions,
                kind: file.kind,
              })),
            });
          }
          for (const repoCapture of repositoryCaptures.flat()) {
            if (
              repoCapture.checkpoint.status === "ready" &&
              repoCapture.checkpoint.files.length > 0
            ) {
              readyScopeCandidates.push({
                scopeId: repoCapture.checkpoint.scopeId,
                scopeKind: repoCapture.scope?.kind ?? "repository",
                cwd: repoCapture.scope?.cwd ?? null,
                repositoryPath: repoCapture.scope?.repositoryPath ?? null,
                checkpointId: repoCapture.checkpoint.id,
                status: "ready",
                ordinalWithinScope: repoCapture.checkpoint.ordinalWithinScope,
                baselineOrdinalWithinScope,
                baselineRef: repoCapture.baseline?.ref ?? null,
                endRef: repoCapture.checkpoint.ref,
                files: repoCapture.checkpoint.files.map((file) => ({
                  path: file.path,
                  additions: file.additions,
                  deletions: file.deletions,
                  kind: file.kind,
                })),
              });
            }
          }
          let enqueuedCaptureTask = false;
          const enqueueCaptureInTx = Effect.fn("CheckpointCaptureService.enqueueCaptureInTx")(
            function* (txSql: SqlClient.SqlClient) {
              if (settings === undefined) return;
              const runRows = yield* txSql<{ readonly status: string }>`
                SELECT status
                FROM orchestration_v2_projection_runs
                WHERE run_id = ${run.id} AND thread_id = ${input.threadId}
                LIMIT 1
              `;
              if (runRows[0]?.status !== "completed") return;

              const threadRows = yield* txSql<{
                readonly projectId: string;
                readonly deletedAt: string | null;
                readonly payloadJson: string;
              }>`
                SELECT
                  project_id AS "projectId",
                  deleted_at AS "deletedAt",
                  payload_json AS "payloadJson"
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${input.threadId}
                LIMIT 1
              `;
              const threadRow = threadRows[0];
              if (
                threadRow === undefined ||
                threadRow.deletedAt !== null ||
                isThreadPayloadIsolated(threadRow.payloadJson)
              ) {
                return;
              }
              const effectiveProjectId = ProjectId.make(threadRow.projectId);
              if (resolveProjectMemoryMode(settings, effectiveProjectId).mode !== "auto") {
                return;
              }
              if (managedFolders !== undefined) {
                const isScratch = yield* managedFolders
                  .isScratchProject(effectiveProjectId)
                  .pipe(Effect.orElseSucceed(() => false));
                if (isScratch) return;
              }
              const projectRows = yield* txSql<{
                readonly workspaceRoot: string;
                readonly archivedAt: string | null;
                readonly deletedAt: string | null;
              }>`
                SELECT
                  workspace_root AS "workspaceRoot",
                  archived_at AS "archivedAt",
                  deleted_at AS "deletedAt"
                FROM projection_projects
                WHERE project_id = ${effectiveProjectId}
                LIMIT 1
              `;
              const projectRow = projectRows[0];
              if (projectRow !== undefined) {
                if (projectRow.deletedAt !== null || projectRow.archivedAt !== null) return;
                if (
                  serverConfig !== undefined &&
                  path !== undefined &&
                  path.resolve(projectRow.workspaceRoot) ===
                    scratchFolderRoot(serverConfig.baseDir, path)
                ) {
                  return;
                }
              }

              const noteRows = yield* txSql<{ readonly noteId: string }>`
                SELECT note_id AS "noteId"
                FROM project_memory_notes
                WHERE environment_id = ${environmentId}
                  AND project_id = ${effectiveProjectId}
                  AND thread_id = ${input.threadId}
                  AND status = 'pending'
                  AND (run_id IS NULL OR run_id = ${run.id})
                ORDER BY created_at ASC, note_id ASC
                LIMIT ${PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN}
              `;
              const explicitNoteIds = noteRows.map((row) => row.noteId);
              const gate = evaluateProjectMemoryCaptureGate({
                scopes: readyScopeCandidates,
                explicitNoteIds,
                threadPayloadJson: threadRow.payloadJson,
              });
              if (!gate.shouldEnqueue) {
                return;
              }

              const resolvedScopes: Array<ProjectMemoryCaptureWorker.ProjectMemoryCaptureScopeEvidence> =
                [];
              for (const candidateScope of gate.scopes) {
                let baselineRef = candidateScope.baselineRef;
                if (baselineRef === null) {
                  const baselineRows = yield* txSql<{ readonly ref: string | null }>`
                    SELECT json_extract(payload_json, '$.ref') AS ref
                    FROM orchestration_v2_projection_checkpoints
                    WHERE scope_id = ${candidateScope.scopeId}
                      AND ordinal_within_scope = ${candidateScope.baselineOrdinalWithinScope}
                      AND status = 'ready'
                    LIMIT 1
                  `;
                  baselineRef = baselineRows[0]?.ref ?? null;
                }
                resolvedScopes.push({ ...candidateScope, baselineRef });
              }

              const evidence: ProjectMemoryCaptureWorker.ProjectMemoryCaptureEvidencePayload = {
                version: 1,
                primaryScopeId: resolvedScopes[0]?.scopeId ?? scope.id,
                primaryBaselineRef: resolvedScopes[0]?.baselineRef ?? null,
                primaryEndRef:
                  resolvedScopes[0]?.endRef ??
                  (checkpoint.status === "ready" ? checkpoint.ref : null),
                scopes: resolvedScopes,
              };

              const enqueued = yield* ProjectMemoryCaptureWorker.enqueueProjectMemoryCaptureInTx(
                txSql,
                {
                  environmentId,
                  projectId: effectiveProjectId,
                  threadId: input.threadId,
                  runId: run.id,
                  attemptId: currentRun.activeAttemptId,
                  runOrdinal: currentRun.ordinal,
                  providerDriver: providerThread.driver,
                  providerInstanceId: currentRun.providerInstanceId,
                  evidence,
                  explicitNoteIds,
                  createdAt: DateTime.formatIso(capturedAt),
                },
              );
              enqueuedCaptureTask = enqueued.enqueued;
            },
          );
          // Omit delegatedCompletion to preserve cohort writes made after capture loaded the run.
          const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } =
            currentRun;
          yield* eventSink.commitCommand({
            commandId,
            threadId: input.threadId,
            commandType: "checkpoint.capture",
            acceptedAt: capturedAt,
            effects: [],
            ...(finalRunStatus === "completed" && settings !== undefined
              ? {
                  onCommitInTransaction: ({ sql: txSql }) => enqueueCaptureInTx(txSql),
                  afterCommit:
                    captureSignal === undefined
                      ? Effect.void
                      : Effect.suspend(() =>
                          enqueuedCaptureTask ? captureSignal.notifyAvailable() : Effect.void,
                        ),
                }
              : {}),
            events: [
              // Root records come last: a client that takes the latest ordinal-0 baseline gets the thread's.
              ...repositoryEvents.flat(),
              ...(threadStartCheckpoint === null
                ? []
                : [
                    {
                      id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                      type: "checkpoint.captured" as const,
                      threadId: input.threadId,
                      nodeId: threadStartCheckpoint.nodeId,
                      driver: providerThread.driver,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: capturedAt,
                      payload: threadStartCheckpoint,
                    },
                  ]),
              ...(baselineCheckpoint === null
                ? []
                : [
                    {
                      id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                      type: "checkpoint.captured" as const,
                      threadId: input.threadId,
                      nodeId: baselineCheckpoint.nodeId,
                      driver: providerThread.driver,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: capturedAt,
                      payload: baselineCheckpoint,
                    },
                  ]),
              {
                id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                type: "checkpoint.captured",
                threadId: input.threadId,
                runId: run.id,
                nodeId: rootNode.id,
                driver: providerThread.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: capturedAt,
                payload: checkpoint,
              },
              {
                id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                type: "turn-item.updated",
                threadId: input.threadId,
                runId: run.id,
                nodeId: rootNode.id,
                driver: providerThread.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: capturedAt,
                payload: makeCheckpointTurnItem({
                  idAllocator: ids,
                  run,
                  rootNode,
                  providerThread,
                  checkpoint,
                  completedAt: capturedAt,
                }),
              },
              ...(!tooLarge
                ? []
                : [
                    {
                      id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                      type: "turn-item.updated" as const,
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: rootNode.id,
                      driver: providerThread.driver,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: capturedAt,
                      payload: {
                        id: ids.derive.runSignalTurnItem({
                          runId: run.id,
                          signal: "checkpoint-too-large",
                        }),
                        threadId: input.threadId,
                        runId: run.id,
                        nodeId: rootNode.id,
                        providerThreadId: providerThread.id,
                        providerTurnId: rootNode.providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: run.ordinal * 100 + 98,
                        status: "completed" as const,
                        title: "Checkpoint skipped",
                        startedAt: capturedAt,
                        completedAt: capturedAt,
                        updatedAt: capturedAt,
                        type: "system_notice" as const,
                        level: "warning" as const,
                        message: CHECKPOINT_TOO_LARGE_NOTICE,
                      },
                    },
                  ]),
              ...(stopRequest?.type !== "run_interrupt_request"
                ? []
                : [
                    {
                      id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                      type: "turn-item.updated" as const,
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: rootNode.id,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: capturedAt,
                      payload: makeInterruptResultTurnItem({
                        idAllocator: ids,
                        run,
                        rootNode,
                        providerThread,
                        reason: stopRequest.message,
                        completedAt: capturedAt,
                      }),
                    },
                  ]),
              {
                id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                nodeId: rootNode.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: capturedAt,
                payload: settlesRun
                  ? {
                      ...runWithoutDelegatedCompletion,
                      status: settledStatus,
                      completedAt: capturedAt,
                      checkpointId: checkpoint.id,
                    }
                  : { ...runWithoutDelegatedCompletion, checkpointId: checkpoint.id },
              },
              ...(!settlesRun
                ? []
                : [
                    {
                      id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
                      type: "node.updated" as const,
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: rootNode.id,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: capturedAt,
                      payload: {
                        ...rootNode,
                        status: settledStatus,
                        completedAt: capturedAt,
                        checkpointScopeId: scope.id,
                      },
                    },
                  ]),
            ],
          });
        }),
      );
    });

    return CheckpointCaptureServiceV2.of({
      execute: Effect.fn("CheckpointCaptureServiceV2.execute")(function (input) {
        return execute(input).pipe(
          Effect.mapError((cause) =>
            isCheckpointCaptureExecutionError(cause)
              ? cause
              : new CheckpointCaptureExecutionError({ ...input, cause }),
          ),
        );
      }),
    });
  }),
);

function makeCheckpointTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly checkpoint: OrchestrationV2Checkpoint;
  readonly completedAt: DateTime.Utc;
}): OrchestrationV2TurnItem {
  return {
    id: input.idAllocator.derive.turnItemFromProviderItem({
      driver: input.providerThread.driver,
      nativeItemId: `checkpoint:${input.checkpoint.id}`,
    }),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.rootNode.id,
    providerThreadId: input.providerThread.id,
    providerTurnId: input.rootNode.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.run.ordinal * 100 + 99,
    status: "completed",
    title: null,
    startedAt: input.completedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    type: "checkpoint",
    checkpointId: input.checkpoint.id,
    scopeId: input.checkpoint.scopeId,
    files: input.checkpoint.files,
  };
}
