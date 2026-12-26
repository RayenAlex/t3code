import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectMemoryError,
  PROJECT_MEMORY_MAX_PAGE_LIMIT,
  PROJECT_MEMORY_MAX_RESPONSE_BYTES,
  ProjectMemoryListEntriesResult,
  type ProjectMemoryArchiveEntryInput,
  type ProjectMemoryClearInput,
  type ProjectMemoryExportMarkdownInput,
  type ProjectMemoryImportMarkdownInput,
  type ProjectMemoryPurgeInput,
  type ProjectMemoryRestoreClearedInput,
  type ProjectMemoryRestoreEntryInput,
  type ProjectMemorySetModeInput,
  type ProjectMemorySubscribeEventsInput,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as ProjectMemoryAccessPolicy from "../projectMemory/ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryService from "../projectMemory/ProjectMemoryService.ts";
import {
  blockedProjectMemoryFrozenSnapshot,
  blockedProjectMemoryListEntries,
  blockedProjectMemorySummary,
  isProjectMemorySourceIsolationReason,
  projectMemoryReadAccessDenied,
} from "./wsHelpers.ts";

const encodeProjectMemoryListEntriesJson = Schema.encodeSync(
  Schema.fromJsonString(ProjectMemoryListEntriesResult),
);

export const makeProjectMemoryWsHandlers = Effect.fn("wsMemory.makeHandlers")(function* (options: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
}) {
  const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
  const projectMemoryAccessPolicy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
  const callerScopes = new Set<AuthEnvironmentScope>(options.currentSession.scopes);
  const readAccessDenied = projectMemoryReadAccessDenied;
  const isSourceIsolationReason = isProjectMemorySourceIsolationReason;
  const authorizeProjectMemoryManage = (
    projectId: ProjectId,
    requiredScope: AuthEnvironmentScope,
  ) =>
    projectMemoryAccessPolicy.assertAccess({
      operation: "rpc_manage",
      projectId,
      route: "ws",
      callerScopes,
      requiredScope,
    });
  const getProjectMemorySummary = Effect.fn("ws.projectMemory.getSummary")(function* (
    input: Parameters<typeof projectMemory.getSummary>[0],
  ) {
    const evaluation = yield* projectMemoryAccessPolicy.evaluateAccess({
      operation: "rpc_read",
      projectId: input.projectId,
      threadId: input.threadId,
      route: "ws",
      callerScopes,
      requiredScope: AuthOrchestrationReadScope,
    });
    if (evaluation.access.decision === "blocked" && evaluation.access.reason !== "mode_off") {
      const reason = evaluation.access.reason ?? "unknown_project";
      if (isSourceIsolationReason(reason)) {
        return blockedProjectMemorySummary(input.projectId, evaluation.access);
      }
      return yield* readAccessDenied(input.projectId, reason);
    }
    return yield* projectMemory.getSummary(input);
  });
  const listProjectMemoryEntries = Effect.fn("ws.projectMemory.listEntries")(function* (
    input: Parameters<typeof projectMemory.listEntries>[0],
  ) {
    if (
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) ||
        input.limit < 1 ||
        input.limit > PROJECT_MEMORY_MAX_PAGE_LIMIT)
    ) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Project memory page limit must be between 1 and ${PROJECT_MEMORY_MAX_PAGE_LIMIT}.`,
        projectId: input.projectId,
      });
    }
    const evaluation = yield* projectMemoryAccessPolicy.evaluateAccess({
      operation: "rpc_read",
      projectId: input.projectId,
      threadId: input.threadId,
      route: "ws",
      callerScopes,
      requiredScope: AuthOrchestrationReadScope,
    });
    if (evaluation.access.decision === "blocked" && evaluation.access.reason !== "mode_off") {
      const reason = evaluation.access.reason ?? "unknown_project";
      if (isSourceIsolationReason(reason)) {
        return blockedProjectMemoryListEntries(input.projectId, evaluation.access);
      }
      return yield* readAccessDenied(input.projectId, reason);
    }
    const result = yield* projectMemory.listEntries(input);
    if (
      utf8ByteLength(encodeProjectMemoryListEntriesJson(result)) > PROJECT_MEMORY_MAX_RESPONSE_BYTES
    ) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Project memory list response exceeds ${PROJECT_MEMORY_MAX_RESPONSE_BYTES} bytes.`,
        projectId: input.projectId,
      });
    }
    return result;
  });
  const getProjectMemoryFrozenSnapshot = Effect.fn("ws.projectMemory.getFrozenSnapshot")(function* (
    input: Parameters<typeof projectMemory.getFrozenSnapshot>[0],
  ) {
    const evaluation = yield* projectMemoryAccessPolicy.evaluateAccess({
      operation: "rpc_read",
      projectId: input.projectId,
      threadId: input.threadId,
      route: "ws",
      callerScopes,
      requiredScope: AuthOrchestrationReadScope,
    });
    if (evaluation.access.decision === "blocked" && evaluation.access.reason !== "mode_off") {
      const reason = evaluation.access.reason ?? "unknown_project";
      if (isSourceIsolationReason(reason)) {
        return blockedProjectMemoryFrozenSnapshot(
          input.projectId,
          input.threadId,
          evaluation.access,
        );
      }
      return yield* readAccessDenied(input.projectId, reason);
    }
    return yield* projectMemory.getFrozenSnapshot(input);
  });
  const subscribeProjectMemoryEvents = (input: ProjectMemorySubscribeEventsInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!callerScopes.has(AuthOrchestrationReadScope)) {
          return yield* readAccessDenied(
            input.projectId ?? ProjectId.make("unknown"),
            "insufficient_scope",
          );
        }
        if (input.projectId !== undefined || input.threadId !== undefined) {
          const evaluation = yield* projectMemoryAccessPolicy.evaluateAccess({
            operation: "rpc_read",
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            route: "ws",
            callerScopes,
            requiredScope: AuthOrchestrationReadScope,
          });
          if (evaluation.access.decision === "blocked" && evaluation.access.reason !== "mode_off") {
            const reason = evaluation.access.reason ?? "unknown_project";
            if (isSourceIsolationReason(reason)) {
              return Stream.empty;
            }
            return yield* readAccessDenied(
              evaluation.projectId ?? input.projectId ?? ProjectId.make("unknown"),
              reason,
            );
          }
          return projectMemory.subscribeEvents({
            ...(evaluation.projectId !== null
              ? { projectId: evaluation.projectId }
              : input.projectId === undefined
                ? {}
                : { projectId: input.projectId }),
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          });
        }
        return projectMemory.subscribeEvents({}).pipe(
          Stream.filterEffect((event) =>
            projectMemoryAccessPolicy
              .evaluateAccess({
                operation: "rpc_read",
                projectId: event.projectId,
                ...("threadId" in event ? { threadId: event.threadId } : {}),
                route: "ws",
                callerScopes,
                requiredScope: AuthOrchestrationReadScope,
              })
              .pipe(
                Effect.map(
                  (evaluation) =>
                    evaluation.access.decision === "allowed" ||
                    evaluation.access.reason === "mode_off",
                ),
                Effect.orElseSucceed(() => false),
              ),
          ),
        );
      }),
    );

  return {
    [WS_METHODS.projectMemoryGetSummary]: getProjectMemorySummary,
    [WS_METHODS.projectMemoryListEntries]: listProjectMemoryEntries,
    [WS_METHODS.projectMemoryGetFrozenSnapshot]: getProjectMemoryFrozenSnapshot,
    [WS_METHODS.projectMemorySetMode]: (input: ProjectMemorySetModeInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthSettingsWriteScope).pipe(
        Effect.andThen(() => projectMemory.setMode(input)),
      ),
    [WS_METHODS.projectMemoryArchiveEntry]: (input: ProjectMemoryArchiveEntryInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthOrchestrationOperateScope).pipe(
        Effect.andThen(() => projectMemory.archive(input)),
      ),
    [WS_METHODS.projectMemoryRestoreEntry]: (input: ProjectMemoryRestoreEntryInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthOrchestrationOperateScope).pipe(
        Effect.andThen(() => projectMemory.restore(input)),
      ),
    [WS_METHODS.projectMemoryClear]: (input: ProjectMemoryClearInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthOrchestrationOperateScope).pipe(
        Effect.andThen(() => projectMemory.clear(input)),
      ),
    [WS_METHODS.projectMemoryRestoreCleared]: (input: ProjectMemoryRestoreClearedInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthOrchestrationOperateScope).pipe(
        Effect.andThen(() => projectMemory.restoreCleared(input)),
      ),
    [WS_METHODS.projectMemoryPurge]: (input: ProjectMemoryPurgeInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthOrchestrationOperateScope).pipe(
        Effect.andThen(() => projectMemory.purge(input)),
      ),
    [WS_METHODS.projectMemoryExportMarkdown]: (input: ProjectMemoryExportMarkdownInput) =>
      authorizeProjectMemoryManage(
        input.projectId,
        input.writeManagedFile === true
          ? AuthOrchestrationOperateScope
          : AuthOrchestrationReadScope,
      ).pipe(
        Effect.tap(() =>
          callerScopes.has(AuthOrchestrationReadScope)
            ? Effect.void
            : Effect.fail(readAccessDenied(input.projectId, "insufficient_scope")),
        ),
        Effect.andThen(() => projectMemory.exportMarkdown(input)),
      ),
    [WS_METHODS.projectMemoryImportMarkdown]: (input: ProjectMemoryImportMarkdownInput) =>
      authorizeProjectMemoryManage(input.projectId, AuthOrchestrationOperateScope).pipe(
        Effect.andThen(() => projectMemory.importMarkdown(input)),
      ),
    [WS_METHODS.projectMemorySubscribeEvents]: subscribeProjectMemoryEvents,
  };
});
