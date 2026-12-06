import { OrchestratorMcpFailure, type ProjectMemoryError } from "@t3tools/contracts";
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
          tags: note.tags,
          status: note.status,
          createdAt: note.createdAt,
        })),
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
        status: note.status,
        createdAt: note.createdAt,
      };
    }),
  ),
});
