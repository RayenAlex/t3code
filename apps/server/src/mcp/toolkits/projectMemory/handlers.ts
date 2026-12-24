import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectMemoryEntry, ProjectMemoryError } from "@t3tools/contracts/projectMemory";
import * as Effect from "effect/Effect";

import * as ProjectMemoryAccessPolicy from "../../../projectMemory/ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryService from "../../../projectMemory/ProjectMemoryService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ProjectMemoryToolkit } from "./tools.ts";

function mapProjectMemoryError(error: ProjectMemoryError): OrchestratorMcpFailure {
  switch (error.code) {
    case "access_denied":
    case "mode_disabled":
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message: error.message,
      });
    case "budget_exceeded":
    case "invalid_markdown":
    case "invalid_path":
    case "not_found":
    case "pinned_confirmation_required":
    case "rate_limit_exceeded":
    case "rollback_reverted_locked":
    case "secret_rejected":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.message,
      });
    default:
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: error.message,
      });
  }
}

function toMemoryEntryOutput(entry: ProjectMemoryEntry) {
  return {
    id: entry.id,
    category: entry.category,
    status: entry.status,
    pinned: entry.pinned === true,
    title: entry.title,
    body: entry.body,
    tags: [...entry.tags],
    files: [...entry.files],
    source: entry.source,
    supersedesEntryId: entry.supersedesEntryId ?? null,
    supersededByEntryId: entry.status === "archived" ? (entry.supersededByEntryId ?? null) : null,
    archiveReason: entry.status === "archived" ? entry.archiveReason : null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export const layer = McpToolAccess.toLayer(ProjectMemoryToolkit, {
  t3_project_memory_note_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({
        operation: "mcp_read",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
      const notes = yield* projectMemory
        .listNotes({
          environmentId: caller.environmentId,
          projectId: caller.projectId,
          callerThreadId: caller.threadId,
          ...(input.thisThreadOnly === true ? { threadId: caller.threadId } : {}),
          ...(input.status === undefined ? {} : { status: input.status }),
        })
        .pipe(Effect.mapError(mapProjectMemoryError));

      return {
        projectId: caller.projectId,
        mode: caller.mode,
        notes: notes.map((note) => ({
          noteId: note.noteId,
          threadId: note.threadId,
          category: note.category,
          title: note.title,
          body: note.body,
          tags: [...note.tags],
          pinned: note.pinned === true,
          status: note.status,
          createdAt: note.createdAt,
        })),
      };
    }),
  ),
  t3_project_memory_search: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({
        operation: "mcp_read",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
      const result = yield* projectMemory
        .searchEntries({
          environmentId: caller.environmentId,
          projectId: caller.projectId,
          threadId: caller.threadId,
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.category === undefined ? {} : { category: input.category }),
          ...(input.pathPrefix === undefined ? {} : { pathPrefix: input.pathPrefix }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(Effect.mapError(mapProjectMemoryError));

      return {
        projectId: result.projectId,
        mode: caller.mode,
        totalMatched: result.totalMatched,
        truncated: result.truncated,
        results: result.results.map((hit) => ({
          entryId: hit.entryId,
          category: hit.category,
          status: hit.status,
          pinned: hit.pinned,
          title: hit.title,
          snippet: hit.snippet,
          tags: [...hit.tags],
          files: [...hit.files],
          archiveReason: hit.archiveReason ?? null,
          updatedAt: hit.updatedAt,
        })),
      };
    }),
  ),
  t3_project_memory_get: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({
        operation: "mcp_read",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
      const result = yield* projectMemory
        .getEntriesByIds({
          environmentId: caller.environmentId,
          projectId: caller.projectId,
          threadId: caller.threadId,
          entryIds: input.entryIds,
          updateRecall: true,
        })
        .pipe(Effect.mapError(mapProjectMemoryError));

      return {
        projectId: result.projectId,
        entries: result.entries.map(toMemoryEntryOutput),
        missingEntryIds: [...result.missingEntryIds],
      };
    }),
  ),
  t3_project_memory_note_write: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({
        operation: "mcp_write",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
      const note = yield* projectMemory
        .recordNote({
          environmentId: caller.environmentId,
          projectId: caller.projectId,
          threadId: caller.threadId,
          runId: caller.runId,
          ...(input.category === undefined ? {} : { category: input.category }),
          title: input.title,
          body: input.body,
          ...(input.tags === undefined ? {} : { tags: input.tags }),
          ...(input.files === undefined ? {} : { files: input.files }),
          ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
          providerDriver: caller.providerDriver,
          providerInstanceId: caller.providerInstanceId,
        })
        .pipe(Effect.mapError(mapProjectMemoryError));

      return {
        noteId: note.noteId,
        projectId: note.projectId,
        threadId: note.threadId,
        category: note.category,
        title: note.title,
        pinned: note.pinned === true,
        status: note.status,
        createdAt: note.createdAt,
      };
    }),
  ),
  t3_project_memory_pin: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({
        operation: "mcp_write",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
      const result = yield* projectMemory
        .setPinned({
          environmentId: caller.environmentId,
          projectId: caller.projectId,
          threadId: caller.threadId,
          entryId: input.entryId,
          pinned: input.pinned,
        })
        .pipe(Effect.mapError(mapProjectMemoryError));

      return {
        projectId: caller.projectId,
        entry: toMemoryEntryOutput(result.entry),
        demotedPinnedIds: [...result.demotedPinnedIds],
        evictedEntryIds: [...result.evictedEntryIds],
        revision: result.revision,
      };
    }),
  ),
  t3_project_memory_delete: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const policy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
      const caller = yield* policy.authorizeMcpToolCall({
        operation: "mcp_write",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
      if (caller.runId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Project memory deletion requires an active run on the calling thread.",
        });
      }
      const result = yield* projectMemory
        .deleteEntryByAgent({
          environmentId: caller.environmentId,
          projectId: caller.projectId,
          threadId: caller.threadId,
          runId: caller.runId,
          providerDriver: caller.providerDriver,
          providerInstanceId: caller.providerInstanceId,
          entryId: input.entryId,
          reason: input.reason,
          requireActiveRun: true,
          ...(input.confirmPinned === undefined ? {} : { confirmPinned: input.confirmPinned }),
          ...(input.replacement === undefined ? {} : { replacement: input.replacement }),
        })
        .pipe(Effect.mapError(mapProjectMemoryError));

      return {
        projectId: caller.projectId,
        deletedEntryId: result.deletedEntryId,
        replacementEntryId: result.replacementEntry?.id ?? null,
        replacementEntry:
          result.replacementEntry === null ? null : toMemoryEntryOutput(result.replacementEntry),
        tombstoneId: result.tombstoneId,
        revision: result.revision,
        idempotentReplay: result.idempotentReplay,
      };
    }),
  ),
});
