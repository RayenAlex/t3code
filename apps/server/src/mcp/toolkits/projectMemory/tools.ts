import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_MEMORY_MAX_DELETE_REASON_CHARS,
  PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS,
  PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
  PROJECT_MEMORY_MAX_GET_BATCH_IDS,
  PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
  PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY,
  PROJECT_MEMORY_MAX_RELATED_PATH_CHARS,
  PROJECT_MEMORY_MAX_SEARCH_LIMIT,
  PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS,
  PROJECT_MEMORY_MAX_TAGS_PER_ENTRY,
  PROJECT_MEMORY_MAX_TAG_CHARS,
  PROJECT_MEMORY_MIN_DELETE_REASON_CHARS,
  ProjectMemoryArchiveReason,
  ProjectMemoryCategory,
  ProjectMemoryEntryId,
  ProjectMemoryFileAnchor,
  ProjectMemoryMode,
  ProjectMemorySource,
  ProjectMemoryTombstoneId,
  isMaxUtf8Bytes,
} from "@t3tools/contracts/projectMemory";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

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
  pinned: Schema.Boolean,
  status: NoteStatus,
  createdAt: IsoDateTime,
});

const MemoryEntryOutput = Schema.Struct({
  id: ProjectMemoryEntryId,
  category: ProjectMemoryCategory,
  status: Schema.Literals(["active", "archived"]),
  pinned: Schema.Boolean,
  title: Schema.String,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  files: Schema.Array(ProjectMemoryFileAnchor),
  source: ProjectMemorySource,
  supersedesEntryId: Schema.NullOr(ProjectMemoryEntryId),
  supersededByEntryId: Schema.NullOr(ProjectMemoryEntryId),
  archiveReason: Schema.NullOr(ProjectMemoryArchiveReason),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const SearchHitOutput = Schema.Struct({
  entryId: ProjectMemoryEntryId,
  category: ProjectMemoryCategory,
  status: Schema.Literals(["active", "archived"]),
  pinned: Schema.Boolean,
  title: Schema.String,
  snippet: Schema.String,
  tags: Schema.Array(Schema.String),
  files: Schema.Array(ProjectMemoryFileAnchor),
  archiveReason: Schema.NullOr(ProjectMemoryArchiveReason),
  updatedAt: IsoDateTime,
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

const ProjectMemorySearchTool = Tool.make("t3_project_memory_search", {
  description:
    "Search active and archived project memory by keywords, category, or file path prefix. Use to recall cold history or find entries before get/pin/delete.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    query: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS)),
    ),
    status: Schema.optional(Schema.Literals(["all", "active", "archived"])),
    category: Schema.optional(ProjectMemoryCategory),
    pathPrefix: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_RELATED_PATH_CHARS)),
    ),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PROJECT_MEMORY_MAX_SEARCH_LIMIT })),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    mode: ProjectMemoryMode,
    totalMatched: Schema.Number,
    truncated: Schema.Boolean,
    results: Schema.Array(SearchHitOutput),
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

const ProjectMemoryGetTool = Tool.make("t3_project_memory_get", {
  description:
    "Fetch full body and file anchors for 1-5 project memory entryIds (e.g. [collapsed] snapshot items or search hits).",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    entryIds: Schema.Array(ProjectMemoryEntryId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(PROJECT_MEMORY_MAX_GET_BATCH_IDS),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    entries: Schema.Array(MemoryEntryOutput),
    missingEntryIds: Schema.Array(ProjectMemoryEntryId),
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
    "Remember a durable, non-obvious project decision, verified pitfall/root cause, or module rule. Set pinned=true only for core invariants. Never store secrets.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    category: Schema.optional(ProjectMemoryCategory),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS)),
    body: TrimmedNonEmptyString.check(
      Schema.isMaxLength(PROJECT_MEMORY_MAX_NOTE_BODY_BYTES),
      isMaxUtf8Bytes(PROJECT_MEMORY_MAX_NOTE_BODY_BYTES),
    ),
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
    pinned: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    noteId: Schema.String,
    projectId: ProjectId,
    threadId: ThreadId,
    category: ProjectMemoryCategory,
    title: Schema.String,
    pinned: Schema.Boolean,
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

const ProjectMemoryPinTool = Tool.make("t3_project_memory_pin", {
  description:
    "Pin or unpin a project memory entry. Pinned entries stay expanded in snapshots and are protected from budget eviction (cap 15; oldest auto-demotes).",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    entryId: ProjectMemoryEntryId,
    pinned: Schema.Boolean,
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    entry: MemoryEntryOutput,
    demotedPinnedIds: Schema.Array(ProjectMemoryEntryId),
    evictedEntryIds: Schema.Array(ProjectMemoryEntryId),
    revision: Schema.Number,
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

const ProjectMemoryDeleteTool = Tool.make("t3_project_memory_delete", {
  description:
    "Permanently delete a project memory entry that conflicts with verified code or explicit user instructions. Prefer passing replacement to atomically swap in the corrected fact. Pinned entries require confirmPinned=true.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    entryId: ProjectMemoryEntryId,
    reason: TrimmedNonEmptyString.check(
      Schema.isMinLength(PROJECT_MEMORY_MIN_DELETE_REASON_CHARS),
      Schema.isMaxLength(PROJECT_MEMORY_MAX_DELETE_REASON_CHARS),
    ),
    confirmPinned: Schema.optional(Schema.Boolean),
    replacement: Schema.optional(
      Schema.Struct({
        category: Schema.optional(ProjectMemoryCategory),
        title: TrimmedNonEmptyString.check(
          Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS),
        ),
        body: TrimmedNonEmptyString.check(
          Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS),
          isMaxUtf8Bytes(PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES),
        ),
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
        pinned: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    deletedEntryId: ProjectMemoryEntryId,
    replacementEntryId: Schema.NullOr(ProjectMemoryEntryId),
    replacementEntry: Schema.NullOr(MemoryEntryOutput),
    tombstoneId: ProjectMemoryTombstoneId,
    revision: Schema.Number,
    idempotentReplay: Schema.Boolean,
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
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ProjectMemoryToolkit = Toolkit.make(
  ProjectMemoryNoteReadTool,
  ProjectMemorySearchTool,
  ProjectMemoryGetTool,
  ProjectMemoryNoteWriteTool,
  ProjectMemoryPinTool,
  ProjectMemoryDeleteTool,
);
