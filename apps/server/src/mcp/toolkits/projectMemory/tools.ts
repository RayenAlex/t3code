import {
  IsoDateTime,
  OrchestratorMcpFailure,
  PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
  PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
  PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY,
  PROJECT_MEMORY_MAX_TAGS_PER_ENTRY,
  PROJECT_MEMORY_MAX_TAG_CHARS,
  ProjectId,
  ProjectMemoryCategory,
  ProjectMemoryFileAnchor,
  ProjectMemoryMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectMemoryAccessPolicy from "../../../projectMemory/ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryService from "../../../projectMemory/ProjectMemoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const NoteStatus = Schema.Literals(["pending", "consumed", "cancelled", "dropped"]);

const NoteRecordOutput = Schema.Struct({
  noteId: Schema.String,
  threadId: ThreadId,
  category: ProjectMemoryCategory,
  title: Schema.String,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  status: NoteStatus,
  createdAt: IsoDateTime,
});

const ProjectMemoryNoteReadTool = Tool.make("t3_project_memory_note_read", {
  description: "Read explicit project memory notes for this thread's project.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    status: Schema.optional(NoteStatus),
    thisThreadOnly: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    mode: ProjectMemoryMode,
    notes: Schema.Array(NoteRecordOutput),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy,
    ProjectMemoryService.ProjectMemoryService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ProjectMemoryNoteWriteTool = Tool.make("t3_project_memory_note_write", {
  description:
    "Remember a durable, non-obvious decision, verified pitfall/root cause, or cross-module note for this project. Skip routine edits, progress updates, and secrets.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    category: Schema.optional(ProjectMemoryCategory),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS)),
    body: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_NOTE_BODY_BYTES)),
    tags: Schema.optional(
      Schema.Array(
        TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_TAG_CHARS)),
      ).check(Schema.isMaxLength(PROJECT_MEMORY_MAX_TAGS_PER_ENTRY)),
    ),
    files: Schema.optional(
      Schema.Array(ProjectMemoryFileAnchor).check(
        Schema.isMaxLength(PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY),
      ),
    ),
  }),
  success: Schema.Struct({
    noteId: Schema.String,
    projectId: ProjectId,
    threadId: ThreadId,
    category: ProjectMemoryCategory,
    title: Schema.String,
    status: NoteStatus,
    createdAt: IsoDateTime,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy,
    ProjectMemoryService.ProjectMemoryService,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ProjectMemoryToolkit = Toolkit.make(
  ProjectMemoryNoteReadTool,
  ProjectMemoryNoteWriteTool,
);
