import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  PROJECT_MEMORY_MAX_DELETE_REASON_CHARS,
  PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS,
  PROJECT_MEMORY_MIN_DELETE_REASON_CHARS,
  ProjectMemoryAccessDenialReason,
  ProjectMemoryDeliveryState,
  utf8ByteLength,
} from "./projectMemory.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const USER_MEMORY_MODES = ["off", "read-only", "auto"] as const;
export const UserMemoryMode = Schema.Literals(USER_MEMORY_MODES);
export type UserMemoryMode = typeof UserMemoryMode.Type;
export const DEFAULT_USER_MEMORY_MODE: UserMemoryMode = "auto";

export const USER_MEMORY_MAX_ACTIVE_ENTRIES = 40;
export const USER_MEMORY_MAX_PINNED_ENTRIES = 10;
export const USER_MEMORY_MAX_SNAPSHOT_BYTES = 4 * 1024;
export const USER_MEMORY_MAX_PINNED_SNAPSHOT_BYTES = 2 * 1024;
export const USER_MEMORY_MAX_ENTRY_TITLE_CHARS = 160;
export const USER_MEMORY_MAX_ENTRY_BODY_CHARS = 600;
export const USER_MEMORY_MAX_ENTRY_BODY_BYTES = 600;
export const USER_MEMORY_MAX_TAGS_PER_ENTRY = 6;
export const USER_MEMORY_MAX_TAG_CHARS = 48;
export const USER_MEMORY_MAX_DELETES_PER_RUN = 5;
export const USER_MEMORY_MAX_GET_BATCH_IDS = 5;
export const USER_MEMORY_DEFAULT_SEARCH_LIMIT = 10;
export const USER_MEMORY_MAX_SEARCH_LIMIT = 20;
export const USER_MEMORY_MAX_SEARCH_RESPONSE_BYTES = 16 * 1024;

const isMaxUtf8Bytes = (maxBytes: number) =>
  Schema.makeFilter((value: string) => utf8ByteLength(value) <= maxBytes, {
    expected: `a UTF-8 string of at most ${maxBytes} bytes`,
  });

export const UserMemoryEntryId = TrimmedNonEmptyString.pipe(Schema.brand("UserMemoryEntryId"));
export type UserMemoryEntryId = typeof UserMemoryEntryId.Type;

export const UserMemoryTombstoneId = TrimmedNonEmptyString.pipe(
  Schema.brand("UserMemoryTombstoneId"),
);
export type UserMemoryTombstoneId = typeof UserMemoryTombstoneId.Type;

export const UserMemoryEntryStatus = Schema.Literals(["active", "archived"]);
export type UserMemoryEntryStatus = typeof UserMemoryEntryStatus.Type;

export const UserMemoryArchiveReason = Schema.Literals(["superseded", "budget_evicted", "manual"]);
export type UserMemoryArchiveReason = typeof UserMemoryArchiveReason.Type;

export const UserMemoryProvenanceKind = Schema.Literals([
  "explicit",
  "agent_replace",
  "manual",
  "import",
]);
export type UserMemoryProvenanceKind = typeof UserMemoryProvenanceKind.Type;

export const UserMemorySource = Schema.Struct({
  kind: UserMemoryProvenanceKind,
  originProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  originThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  originRunId: Schema.optionalKey(Schema.NullOr(RunId)),
  providerDriver: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  providerInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  capturedAt: IsoDateTime,
});
export type UserMemorySource = typeof UserMemorySource.Type;

const UserMemoryBaseEntryFields = {
  id: UserMemoryEntryId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_TITLE_CHARS)),
  body: TrimmedNonEmptyString.check(
    Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_BODY_CHARS),
    isMaxUtf8Bytes(USER_MEMORY_MAX_ENTRY_BODY_BYTES),
  ),
  tags: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_TAG_CHARS)),
  ).check(Schema.isMaxLength(USER_MEMORY_MAX_TAGS_PER_ENTRY)),
  pinned: Schema.Boolean,
  pinnedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastRecalledAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  source: UserMemorySource,
  supersedesEntryId: Schema.optionalKey(Schema.NullOr(UserMemoryEntryId)),
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
};

export const UserMemoryActiveEntry = Schema.Struct({
  ...UserMemoryBaseEntryFields,
  status: Schema.Literal("active"),
});
export type UserMemoryActiveEntry = typeof UserMemoryActiveEntry.Type;

export const UserMemoryArchivedEntry = Schema.Struct({
  ...UserMemoryBaseEntryFields,
  status: Schema.Literal("archived"),
  archivedAt: IsoDateTime,
  archiveReason: UserMemoryArchiveReason,
  supersededByEntryId: Schema.optionalKey(Schema.NullOr(UserMemoryEntryId)),
});
export type UserMemoryArchivedEntry = typeof UserMemoryArchivedEntry.Type;

export const UserMemoryEntry = Schema.Union([UserMemoryActiveEntry, UserMemoryArchivedEntry]);
export type UserMemoryEntry = typeof UserMemoryEntry.Type;

export const UserMemoryFrozenSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  appProviderThreadId: ProviderThreadId,
  providerInstanceId: ProviderInstanceId,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  deliveryState: ProjectMemoryDeliveryState,
  entryCount: NonNegativeInt,
  pinnedCount: NonNegativeInt,
  collapsedCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
  byteLength: NonNegativeInt,
  renderedContent: Schema.String.check(isMaxUtf8Bytes(USER_MEMORY_MAX_SNAPSHOT_BYTES)),
  deliveryNonce: Schema.NullOr(TrimmedNonEmptyString),
  contentInvalidated: Schema.Boolean,
  frozenAt: IsoDateTime,
  lastDeliveredAt: Schema.NullOr(IsoDateTime),
});
export type UserMemoryFrozenSnapshot = typeof UserMemoryFrozenSnapshot.Type;

export const UserMemorySearchInput = Schema.Struct({
  query: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS)),
  ),
  status: Schema.optionalKey(Schema.Literals(["all", "active", "archived"])),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: USER_MEMORY_MAX_SEARCH_LIMIT })),
  ),
});
export type UserMemorySearchInput = typeof UserMemorySearchInput.Type;

export const UserMemoryWriteInput = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_TITLE_CHARS)),
  body: TrimmedNonEmptyString.check(
    Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_BODY_CHARS),
    isMaxUtf8Bytes(USER_MEMORY_MAX_ENTRY_BODY_BYTES),
  ),
  tags: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_TAG_CHARS))).check(
      Schema.isMaxLength(USER_MEMORY_MAX_TAGS_PER_ENTRY),
    ),
  ),
  pinned: Schema.optionalKey(Schema.Boolean),
  supersedesEntryId: Schema.optionalKey(UserMemoryEntryId),
});
export type UserMemoryWriteInput = typeof UserMemoryWriteInput.Type;

export const UserMemoryDeleteInput = Schema.Struct({
  entryId: UserMemoryEntryId,
  reason: TrimmedNonEmptyString.check(
    Schema.isMinLength(PROJECT_MEMORY_MIN_DELETE_REASON_CHARS),
    Schema.isMaxLength(PROJECT_MEMORY_MAX_DELETE_REASON_CHARS),
  ),
  confirmPinned: Schema.optionalKey(Schema.Boolean),
  replacement: Schema.optionalKey(
    Schema.Struct({
      title: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_TITLE_CHARS)),
      body: TrimmedNonEmptyString.check(
        Schema.isMaxLength(USER_MEMORY_MAX_ENTRY_BODY_CHARS),
        isMaxUtf8Bytes(USER_MEMORY_MAX_ENTRY_BODY_BYTES),
      ),
      tags: Schema.optionalKey(
        Schema.Array(
          TrimmedNonEmptyString.check(Schema.isMaxLength(USER_MEMORY_MAX_TAG_CHARS)),
        ).check(Schema.isMaxLength(USER_MEMORY_MAX_TAGS_PER_ENTRY)),
      ),
      pinned: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type UserMemoryDeleteInput = typeof UserMemoryDeleteInput.Type;

export const UserMemoryErrorCode = Schema.Literals([
  "access_denied",
  "not_found",
  "revision_conflict",
  "generation_conflict",
  "budget_exceeded",
  "pinned_confirmation_required",
  "rate_limit_exceeded",
  "secret_rejected",
  "mode_disabled",
  "unavailable",
  "storage_error",
]);
export type UserMemoryErrorCode = typeof UserMemoryErrorCode.Type;

export class UserMemoryError extends Schema.TaggedError<UserMemoryError>()("UserMemoryError", {
  code: UserMemoryErrorCode,
  message: Schema.String,
  denialReason: Schema.optionalKey(ProjectMemoryAccessDenialReason),
}) {}
