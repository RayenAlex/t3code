import { IsoDateTime, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_MEMORY_MAX_DELETE_REASON_CHARS,
  PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS,
  PROJECT_MEMORY_MIN_DELETE_REASON_CHARS,
  isMaxUtf8Bytes,
} from "@t3tools/contracts/projectMemory";
import {
  USER_MEMORY_MAX_ENTRY_BODY_BYTES,
  USER_MEMORY_MAX_ENTRY_BODY_CHARS,
  USER_MEMORY_MAX_ENTRY_TITLE_CHARS,
  USER_MEMORY_MAX_GET_BATCH_IDS,
  USER_MEMORY_MAX_SEARCH_LIMIT,
  USER_MEMORY_MAX_TAGS_PER_ENTRY,
  USER_MEMORY_MAX_TAG_CHARS,
  UserMemoryArchiveReason,
  UserMemoryEntryId,
  UserMemoryMode,
  UserMemorySource,
  UserMemoryTombstoneId,
} from "@t3tools/contracts/userMemory";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as UserMemoryAccessPolicy from "../../../userMemory/UserMemoryAccessPolicy.ts";
import * as UserMemoryService from "../../../userMemory/UserMemoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const UserMemoryEntryOutput = Schema.Struct({
  id: UserMemoryEntryId,
  status: Schema.Literals(["active", "archived"]),
  pinned: Schema.Boolean,
  title: Schema.String,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  source: UserMemorySource,
  supersedesEntryId: Schema.NullOr(UserMemoryEntryId),
  supersededByEntryId: Schema.NullOr(UserMemoryEntryId),
  archiveReason: Schema.NullOr(UserMemoryArchiveReason),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const UserMemorySearchHitOutput = Schema.Struct({
  entryId: UserMemoryEntryId,
  status: Schema.Literals(["active", "archived"]),
  pinned: Schema.Boolean,
  title: Schema.String,
  snippet: Schema.String,
  tags: Schema.Array(Schema.String),
  archiveReason: Schema.NullOr(UserMemoryArchiveReason),
  updatedAt: IsoDateTime,
});

const UserMemorySearchTool = Tool.make("t3_user_memory_search", {
  description:
    "Search cross-project user preferences, habits, and communication style (active and archived).",
  parameters: Schema.Struct({
    query: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS)),
    ),
    status: Schema.optional(Schema.Literals(["all", "active", "archived"])),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: USER_MEMORY_MAX_SEARCH_LIMIT })),
    ),
  }),
  success: Schema.Struct({
    mode: UserMemoryMode,
    totalMatched: Schema.Number,
    truncated: Schema.Boolean,
    results: Schema.Array(UserMemorySearchHitOutput),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    UserMemoryAccessPolicy.UserMemoryAccessPolicy,
    UserMemoryService.UserMemoryService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UserMemoryGetTool = Tool.make("t3_user_memory_get", {
  description:
    "Fetch full body for 1-5 user memory entryIds (e.g. [collapsed] items or search hits).",
  parameters: Schema.Struct({
    entryIds: Schema.Array(UserMemoryEntryId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(USER_MEMORY_MAX_GET_BATCH_IDS),
    ),
  }),
  success: Schema.Struct({
    entries: Schema.Array(UserMemoryEntryOutput),
    missingEntryIds: Schema.Array(UserMemoryEntryId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    UserMemoryAccessPolicy.UserMemoryAccessPolicy,
    UserMemoryService.UserMemoryService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UserMemoryWriteTool = Tool.make("t3_user_memory_write", {
  description:
    "Save a durable cross-project user preference, style rule, or workflow habit. Use project memory for repo-specific facts. Never store secrets. Superseding a pinned entry requires confirmPinned=true.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_TITLE_CHARS)),
    body: TrimmedNonEmptyString.check(
      Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_BODY_CHARS),
      isMaxUtf8Bytes(USER_MEMORY_MAX_ENTRY_BODY_BYTES),
    ),
    tags: Schema.optional(
      Schema.Array(
        TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_TAG_CHARS)),
      ).check(Schema.isMaxLength(USER_MEMORY_MAX_TAGS_PER_ENTRY)),
    ),
    pinned: Schema.optional(Schema.Boolean),
    supersedesEntryId: Schema.optional(UserMemoryEntryId),
    confirmPinned: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    entry: UserMemoryEntryOutput,
    deduplicated: Schema.Boolean,
    demotedPinnedIds: Schema.Array(UserMemoryEntryId),
    evictedEntryIds: Schema.Array(UserMemoryEntryId),
    revision: Schema.Number,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UserMemoryAccessPolicy.UserMemoryAccessPolicy,
    UserMemoryService.UserMemoryService,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UserMemoryDeleteTool = Tool.make("t3_user_memory_delete", {
  description:
    "Permanently delete an outdated or contradicted user memory entry, optionally replacing it atomically. Pinned entries require confirmPinned=true.",
  parameters: Schema.Struct({
    entryId: UserMemoryEntryId,
    reason: TrimmedNonEmptyString.check(
      Schema.isMinLength(PROJECT_MEMORY_MIN_DELETE_REASON_CHARS),
      Schema.isMaxLength(PROJECT_MEMORY_MAX_DELETE_REASON_CHARS),
    ),
    confirmPinned: Schema.optional(Schema.Boolean),
    replacement: Schema.optional(
      Schema.Struct({
        title: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_TITLE_CHARS)),
        body: TrimmedNonEmptyString.check(
          Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_BODY_CHARS),
          isMaxUtf8Bytes(USER_MEMORY_MAX_ENTRY_BODY_BYTES),
        ),
        tags: Schema.optional(
          Schema.Array(
            TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_TAG_CHARS)),
          ).check(Schema.isMaxLength(USER_MEMORY_MAX_TAGS_PER_ENTRY)),
        ),
        pinned: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
  success: Schema.Struct({
    deletedEntryId: UserMemoryEntryId,
    replacementEntryId: Schema.NullOr(UserMemoryEntryId),
    replacementEntry: Schema.NullOr(UserMemoryEntryOutput),
    tombstoneId: UserMemoryTombstoneId,
    revision: Schema.Number,
    idempotentReplay: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UserMemoryAccessPolicy.UserMemoryAccessPolicy,
    UserMemoryService.UserMemoryService,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const UserMemoryToolkit = Toolkit.make(
  UserMemorySearchTool,
  UserMemoryGetTool,
  UserMemoryWriteTool,
  UserMemoryDeleteTool,
);
