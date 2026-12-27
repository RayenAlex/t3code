import * as Schema from "effect/Schema";

import {
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const PROJECT_MEMORY_MODES = ["off", "read-only", "auto"] as const;
export const ProjectMemoryMode = Schema.Literals(PROJECT_MEMORY_MODES);
export type ProjectMemoryMode = typeof ProjectMemoryMode.Type;
export const DEFAULT_PROJECT_MEMORY_MODE: ProjectMemoryMode = "auto";

export const PROJECT_MEMORY_CATEGORIES = ["DECISIONS", "LESSONS", "INDEX"] as const;
export const ProjectMemoryCategory = Schema.Literals(PROJECT_MEMORY_CATEGORIES);
export type ProjectMemoryCategory = typeof ProjectMemoryCategory.Type;

export const PROJECT_MEMORY_DEFAULT_PAGE_LIMIT = 20;
export const PROJECT_MEMORY_MAX_PAGE_LIMIT = 50;
export const PROJECT_MEMORY_MAX_SCAN_ROWS = 500;
export const PROJECT_MEMORY_MAX_RESPONSE_BYTES = 64 * 1024;
export const PROJECT_MEMORY_MAX_ACTIVE_ENTRIES = 60;
/** Legacy constant retained for compatibility; archived entries are now permanently retained. */
export const PROJECT_MEMORY_MAX_ARCHIVED_ENTRIES = 300;
export const PROJECT_MEMORY_MAX_PINNED_ENTRIES = 15;
export const PROJECT_MEMORY_MAX_PINNED_SNAPSHOT_BYTES = 6 * 1024;
export const PROJECT_MEMORY_MAX_DELETES_PER_RUN = 5;
export const PROJECT_MEMORY_MAX_GET_BATCH_IDS = 5;
export const PROJECT_MEMORY_DEFAULT_SEARCH_LIMIT = 10;
export const PROJECT_MEMORY_MAX_SEARCH_LIMIT = 20;
export const PROJECT_MEMORY_MAX_SEARCH_RESPONSE_BYTES = 16 * 1024;
export const PROJECT_MEMORY_MIN_DELETE_REASON_CHARS = 5;
export const PROJECT_MEMORY_MAX_DELETE_REASON_CHARS = 300;
export const PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS = 160;
export const PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS = 2_000;
export const PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES = 2_000;
export const PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES = 12 * 1024;
export const PROJECT_MEMORY_MAX_CODEX_CHUNK_BYTES = 4_000;
export const PROJECT_MEMORY_MAX_TAGS_PER_ENTRY = 8;
export const PROJECT_MEMORY_MAX_TAG_CHARS = 48;
export const PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY = 16;
export const PROJECT_MEMORY_MAX_RELATED_PATH_CHARS = 512;
export const PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS = 160;
export const PROJECT_MEMORY_MAX_IMPORT_BYTES = 256 * 1024;
export const PROJECT_MEMORY_MAX_NOTE_BODY_BYTES = 1_500;
export const PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN = 8;
export const PROJECT_MEMORY_MAX_GRAPH_NODES = 120;
export const PROJECT_MEMORY_MAX_GRAPH_EDGES = 240;

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export const isMaxUtf8Bytes = (maxBytes: number) =>
  Schema.makeFilter((value: string) => utf8ByteLength(value) <= maxBytes, {
    expected: `a UTF-8 string of at most ${maxBytes} bytes`,
  });

export const ProjectMemoryEntryId = TrimmedNonEmptyString.pipe(
  Schema.brand("ProjectMemoryEntryId"),
);
export type ProjectMemoryEntryId = typeof ProjectMemoryEntryId.Type;

export const ProjectMemoryTombstoneId = TrimmedNonEmptyString.pipe(
  Schema.brand("ProjectMemoryTombstoneId"),
);
export type ProjectMemoryTombstoneId = typeof ProjectMemoryTombstoneId.Type;

export const ProjectMemoryEntryStatus = Schema.Literals(["active", "archived"]);
export type ProjectMemoryEntryStatus = typeof ProjectMemoryEntryStatus.Type;

export const ProjectMemoryProvenanceKind = Schema.Literals([
  "capture",
  "explicit_note",
  "agent_replace",
  "manual",
  "import",
]);
export type ProjectMemoryProvenanceKind = typeof ProjectMemoryProvenanceKind.Type;

export const ProjectMemoryArchiveReason = Schema.Literals([
  "manual",
  "superseded",
  "cleared",
  "budget_evicted",
  "rollback_reverted",
  "import_replaced",
]);
export type ProjectMemoryArchiveReason = typeof ProjectMemoryArchiveReason.Type;

export const ProjectMemoryOperation = Schema.Literals([
  "add",
  "archive",
  "restore",
  "supersede",
  "pin",
  "unpin",
  "delete",
  "clear",
  "purge",
  "import",
]);
export type ProjectMemoryOperation = typeof ProjectMemoryOperation.Type;

export const ProjectMemoryDeliveryState = Schema.Literals([
  "pending",
  "accepted",
  "dropped",
  "redeliverable-after-compaction",
]);
export type ProjectMemoryDeliveryState = typeof ProjectMemoryDeliveryState.Type;

export const ProjectMemoryAccessDecision = Schema.Literals(["allowed", "blocked"]);
export type ProjectMemoryAccessDecision = typeof ProjectMemoryAccessDecision.Type;

export const ProjectMemoryAccessDenialReason = Schema.Literals([
  "mode_off",
  "mode_read_only",
  "guest_share",
  "external_webhook",
  "link_origin",
  "scratch_project",
  "unknown_project",
  "remote_environment",
  "unauthorized_route",
  "insufficient_scope",
]);
export type ProjectMemoryAccessDenialReason = typeof ProjectMemoryAccessDenialReason.Type;

export const ProjectMemoryAccessSummary = Schema.Struct({
  decision: ProjectMemoryAccessDecision,
  reason: Schema.NullOr(ProjectMemoryAccessDenialReason),
});
export type ProjectMemoryAccessSummary = typeof ProjectMemoryAccessSummary.Type;

export const ProjectMemoryModeOrigin = Schema.Literals(["default", "inherit", "project"]);
export type ProjectMemoryModeOrigin = typeof ProjectMemoryModeOrigin.Type;

export const ProjectMemoryFileAnchor = Schema.Struct({
  relativePath: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROJECT_MEMORY_MAX_RELATED_PATH_CHARS),
  ),
  line: Schema.optionalKey(PositiveInt),
  visibleInWorktree: Schema.optionalKey(Schema.Boolean),
});
export type ProjectMemoryFileAnchor = typeof ProjectMemoryFileAnchor.Type;

export const ProjectMemorySource = Schema.Struct({
  kind: ProjectMemoryProvenanceKind,
  projectId: ProjectId,
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  runId: Schema.optionalKey(Schema.NullOr(RunId)),
  runOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  checkpointScopeId: Schema.optionalKey(Schema.NullOr(CheckpointScopeId)),
  checkpointRef: Schema.optionalKey(Schema.NullOr(CheckpointRef)),
  providerDriver: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  providerInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  threadTitle: Schema.optionalKey(Schema.NullOr(TrimmedString.check(Schema.isMaxLength(200)))),
  capturedAt: IsoDateTime,
});
export type ProjectMemorySource = typeof ProjectMemorySource.Type;

const ProjectMemoryBaseEntryFields = {
  id: ProjectMemoryEntryId,
  projectId: ProjectId,
  category: ProjectMemoryCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS)),
  body: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS),
    isMaxUtf8Bytes(PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES),
  ),
  tags: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_TAG_CHARS)),
  ).check(Schema.isMaxLength(PROJECT_MEMORY_MAX_TAGS_PER_ENTRY)),
  files: Schema.Array(ProjectMemoryFileAnchor).check(
    Schema.isMaxLength(PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY),
  ),
  source: ProjectMemorySource,
  pinned: Schema.optionalKey(Schema.Boolean),
  pinnedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastRecalledAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  supersedesEntryId: Schema.optionalKey(Schema.NullOr(ProjectMemoryEntryId)),
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
};

export const ProjectMemoryActiveEntry = Schema.Struct({
  ...ProjectMemoryBaseEntryFields,
  status: Schema.Literal("active"),
});
export type ProjectMemoryActiveEntry = typeof ProjectMemoryActiveEntry.Type;

export const ProjectMemoryArchivedEntry = Schema.Struct({
  ...ProjectMemoryBaseEntryFields,
  status: Schema.Literal("archived"),
  archivedAt: IsoDateTime,
  archiveReason: ProjectMemoryArchiveReason,
  supersededByEntryId: Schema.optionalKey(Schema.NullOr(ProjectMemoryEntryId)),
});
export type ProjectMemoryArchivedEntry = typeof ProjectMemoryArchivedEntry.Type;

export const ProjectMemoryEntry = Schema.Union([
  ProjectMemoryActiveEntry,
  ProjectMemoryArchivedEntry,
]);
export type ProjectMemoryEntry = typeof ProjectMemoryEntry.Type;

export const ProjectMemoryCategoryCounts = Schema.Struct({
  DECISIONS: NonNegativeInt,
  LESSONS: NonNegativeInt,
  INDEX: NonNegativeInt,
});
export type ProjectMemoryCategoryCounts = typeof ProjectMemoryCategoryCounts.Type;

export const ProjectMemoryGetSummaryInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
});
export type ProjectMemoryGetSummaryInput = typeof ProjectMemoryGetSummaryInput.Type;

/** Fixed reasons a capture can end badly. Never a stored error, address, key, or note. */
export const ProjectMemoryCaptureStateReason = Schema.Literals([
  "unauthorized_route",
  "timeout",
  "failed",
  "blocked",
]);
export type ProjectMemoryCaptureStateReason = typeof ProjectMemoryCaptureStateReason.Type;

/** The last capture of a project that still needs the user's attention. */
export const ProjectMemoryLastCaptureState = Schema.Struct({
  outcome: Schema.Literals(["failed", "cancelled"]),
  reason: ProjectMemoryCaptureStateReason,
  at: IsoDateTime,
});
export type ProjectMemoryLastCaptureState = typeof ProjectMemoryLastCaptureState.Type;

export const ProjectMemorySummary = Schema.Struct({
  projectId: ProjectId,
  mode: ProjectMemoryMode,
  modeOrigin: ProjectMemoryModeOrigin,
  explicitOff: Schema.Boolean,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  activeCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
  categoryCounts: ProjectMemoryCategoryCounts,
  canRestoreClear: Schema.Boolean,
  access: ProjectMemoryAccessSummary,
  updatedAt: Schema.NullOr(IsoDateTime),
  // Absent while nothing is wrong, and on a server that predates it.
  lastCapture: ForwardCompatibleOptional(ProjectMemoryLastCaptureState),
  /** When the last healthy capture ended, while no capture needs attention. Lets a client drop
   * a warning it heard about a capture that has since been cleared. */
  lastCaptureClearedAt: ForwardCompatibleOptional(IsoDateTime),
});
export type ProjectMemorySummary = typeof ProjectMemorySummary.Type;

export const ProjectMemoryListStatusFilter = Schema.Literals(["active", "archived", "all"]);
export type ProjectMemoryListStatusFilter = typeof ProjectMemoryListStatusFilter.Type;

export const ProjectMemoryPageLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: PROJECT_MEMORY_MAX_PAGE_LIMIT }),
);
export type ProjectMemoryPageLimit = typeof ProjectMemoryPageLimit.Type;

export const ProjectMemoryListEntriesInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
  status: Schema.optionalKey(ProjectMemoryListStatusFilter),
  category: Schema.optionalKey(ProjectMemoryCategory),
  search: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_SEARCH_QUERY_CHARS)),
  ),
  cursor: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(ProjectMemoryPageLimit),
});
export type ProjectMemoryListEntriesInput = typeof ProjectMemoryListEntriesInput.Type;

export const ProjectMemoryListEntriesResult = Schema.Struct({
  projectId: ProjectId,
  mode: ProjectMemoryMode,
  modeOrigin: ProjectMemoryModeOrigin,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  entries: Schema.Array(ProjectMemoryEntry),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
  totalCount: NonNegativeInt,
  activeCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
  categoryCounts: ProjectMemoryCategoryCounts,
  truncated: Schema.Boolean,
  access: ProjectMemoryAccessSummary,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectMemoryListEntriesResult = typeof ProjectMemoryListEntriesResult.Type;

export const ProjectMemoryFrozenSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  appProviderThreadId: Schema.optionalKey(ProviderThreadId),
  providerInstanceId: ProviderInstanceId,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  deliveryState: ProjectMemoryDeliveryState,
  entryCount: NonNegativeInt,
  pinnedCount: Schema.optionalKey(NonNegativeInt),
  collapsedCount: Schema.optionalKey(NonNegativeInt),
  archivedCount: Schema.optionalKey(NonNegativeInt),
  byteLength: NonNegativeInt,
  renderedContent: Schema.String.check(isMaxUtf8Bytes(PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES)),
  deliveryNonce: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  contentInvalidated: Schema.optionalKey(Schema.Boolean),
  frozenAt: IsoDateTime,
  lastDeliveredAt: Schema.NullOr(IsoDateTime),
});
export type ProjectMemoryFrozenSnapshot = typeof ProjectMemoryFrozenSnapshot.Type;

export const ProjectMemoryGetFrozenSnapshotInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
});
export type ProjectMemoryGetFrozenSnapshotInput = typeof ProjectMemoryGetFrozenSnapshotInput.Type;

export const ProjectMemoryGetFrozenSnapshotResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  mode: ProjectMemoryMode,
  access: ProjectMemoryAccessSummary,
  snapshot: Schema.NullOr(ProjectMemoryFrozenSnapshot),
});
export type ProjectMemoryGetFrozenSnapshotResult = typeof ProjectMemoryGetFrozenSnapshotResult.Type;

/** `null` removes the project override so the project inherits the environment setting. */
export const ProjectMemorySetModeInput = Schema.Struct({
  projectId: ProjectId,
  mode: Schema.NullOr(ProjectMemoryMode),
});
export type ProjectMemorySetModeInput = typeof ProjectMemorySetModeInput.Type;

export const ProjectMemorySetModeResult = Schema.Struct({
  projectId: ProjectId,
  mode: ProjectMemoryMode,
  modeOrigin: ProjectMemoryModeOrigin,
  explicitOff: Schema.Boolean,
});
export type ProjectMemorySetModeResult = typeof ProjectMemorySetModeResult.Type;

export const ProjectMemoryArchiveEntryInput = Schema.Struct({
  projectId: ProjectId,
  entryId: ProjectMemoryEntryId,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  reason: Schema.optionalKey(ProjectMemoryArchiveReason),
});
export type ProjectMemoryArchiveEntryInput = typeof ProjectMemoryArchiveEntryInput.Type;

export const ProjectMemoryArchiveEntryResult = Schema.Struct({
  entry: ProjectMemoryArchivedEntry,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
});
export type ProjectMemoryArchiveEntryResult = typeof ProjectMemoryArchiveEntryResult.Type;

export const ProjectMemoryRestoreEntryInput = Schema.Struct({
  projectId: ProjectId,
  entryId: ProjectMemoryEntryId,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
});
export type ProjectMemoryRestoreEntryInput = typeof ProjectMemoryRestoreEntryInput.Type;

export const ProjectMemoryRestoreEntryResult = Schema.Struct({
  entry: ProjectMemoryActiveEntry,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
});
export type ProjectMemoryRestoreEntryResult = typeof ProjectMemoryRestoreEntryResult.Type;

export const ProjectMemoryClearInput = Schema.Struct({
  projectId: ProjectId,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
});
export type ProjectMemoryClearInput = typeof ProjectMemoryClearInput.Type;

export const ProjectMemoryClearResult = Schema.Struct({
  projectId: ProjectId,
  clearedCount: NonNegativeInt,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
});
export type ProjectMemoryClearResult = typeof ProjectMemoryClearResult.Type;

export const ProjectMemoryRestoreClearedInput = Schema.Struct({
  projectId: ProjectId,
  generation: Schema.optionalKey(NonNegativeInt),
  expectedRevision: Schema.optionalKey(NonNegativeInt),
});
export type ProjectMemoryRestoreClearedInput = typeof ProjectMemoryRestoreClearedInput.Type;

export const ProjectMemoryRestoreClearedResult = Schema.Struct({
  projectId: ProjectId,
  restoredCount: NonNegativeInt,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
});
export type ProjectMemoryRestoreClearedResult = typeof ProjectMemoryRestoreClearedResult.Type;

export const ProjectMemoryPurgeInput = Schema.Struct({
  projectId: ProjectId,
  confirmProjectId: ProjectId,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
});
export type ProjectMemoryPurgeInput = typeof ProjectMemoryPurgeInput.Type;

export const ProjectMemoryPurgeResult = Schema.Struct({
  projectId: ProjectId,
  purgedActiveCount: NonNegativeInt,
  purgedArchivedCount: NonNegativeInt,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
});
export type ProjectMemoryPurgeResult = typeof ProjectMemoryPurgeResult.Type;

export const ProjectMemoryExportMarkdownInput = Schema.Struct({
  projectId: ProjectId,
  includeArchived: Schema.optionalKey(Schema.Boolean),
  writeManagedFile: Schema.optionalKey(Schema.Boolean),
});
export type ProjectMemoryExportMarkdownInput = typeof ProjectMemoryExportMarkdownInput.Type;

export const ProjectMemoryExportMarkdownResult = Schema.Struct({
  projectId: ProjectId,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  managedFileName: TrimmedNonEmptyString,
  managedRelativePath: Schema.NullOr(TrimmedNonEmptyString),
  markdown: Schema.String,
  byteLength: NonNegativeInt,
  entryCount: NonNegativeInt,
  canonicalKeyHint: Schema.NullOr(TrimmedNonEmptyString),
  exportedAt: IsoDateTime,
});
export type ProjectMemoryExportMarkdownResult = typeof ProjectMemoryExportMarkdownResult.Type;

export const ProjectMemoryImportStrategy = Schema.Literals(["merge", "replace"]);
export type ProjectMemoryImportStrategy = typeof ProjectMemoryImportStrategy.Type;

export const ProjectMemoryImportMarkdownInput = Schema.Struct({
  projectId: ProjectId,
  expectedRevision: NonNegativeInt,
  markdown: TrimmedNonEmptyString.check(isMaxUtf8Bytes(PROJECT_MEMORY_MAX_IMPORT_BYTES)),
  strategy: Schema.optionalKey(ProjectMemoryImportStrategy),
  canonicalKeyHint: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ProjectMemoryImportMarkdownInput = typeof ProjectMemoryImportMarkdownInput.Type;

export const ProjectMemoryImportMarkdownResult = Schema.Struct({
  projectId: ProjectId,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  addedCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
  skippedCount: NonNegativeInt,
  warnings: Schema.Array(Schema.String),
});
export type ProjectMemoryImportMarkdownResult = typeof ProjectMemoryImportMarkdownResult.Type;

export const ProjectMemoryEventEntryPreview = Schema.Struct({
  id: ProjectMemoryEntryId,
  category: ProjectMemoryCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS)),
});
export type ProjectMemoryEventEntryPreview = typeof ProjectMemoryEventEntryPreview.Type;

export const ProjectMemoryCaptureFinishedOutcome = Schema.Literals([
  "skipped",
  "deduplicated",
  "cancelled",
  "reverted",
  "generation_conflict",
  "failed",
  "retrying",
]);
export type ProjectMemoryCaptureFinishedOutcome = typeof ProjectMemoryCaptureFinishedOutcome.Type;

export const ProjectMemoryRevisionChangeReason = Schema.Literals([
  "add",
  "capture",
  "supersede",
  "archive",
  "restore",
  "pin",
  "delete",
  "clear",
  "restore_cleared",
  "purge",
  "import",
  "note",
  "rollback",
  "mode",
]);
export type ProjectMemoryRevisionChangeReason = typeof ProjectMemoryRevisionChangeReason.Type;

export const ProjectMemorySubscribeEventsInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
});
export type ProjectMemorySubscribeEventsInput = typeof ProjectMemorySubscribeEventsInput.Type;

export const ProjectMemorySnapshotDeliveredEvent = Schema.Struct({
  type: Schema.Literal("snapshot_delivered"),
  projectId: ProjectId,
  threadId: ThreadId,
  runId: Schema.optionalKey(Schema.NullOr(RunId)),
  revision: NonNegativeInt,
  entryCount: NonNegativeInt,
  entries: Schema.Array(ProjectMemoryEventEntryPreview),
  deliveredAt: IsoDateTime,
});
export type ProjectMemorySnapshotDeliveredEvent = typeof ProjectMemorySnapshotDeliveredEvent.Type;

export const ProjectMemoryCaptureStartedEvent = Schema.Struct({
  type: Schema.Literal("capture_started"),
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
  startedAt: IsoDateTime,
});
export type ProjectMemoryCaptureStartedEvent = typeof ProjectMemoryCaptureStartedEvent.Type;

export const ProjectMemoryCaptureAppliedEvent = Schema.Struct({
  type: Schema.Literal("capture_applied"),
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  activeCount: NonNegativeInt,
  addedCount: NonNegativeInt,
  entries: Schema.Array(ProjectMemoryEventEntryPreview),
  categoryCounts: ProjectMemoryCategoryCounts,
  appliedAt: IsoDateTime,
});
export type ProjectMemoryCaptureAppliedEvent = typeof ProjectMemoryCaptureAppliedEvent.Type;

export const ProjectMemoryCaptureFinishedEvent = Schema.Struct({
  type: Schema.Literal("capture_finished"),
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
  outcome: ProjectMemoryCaptureFinishedOutcome,
  finishedAt: IsoDateTime,
  // Set for a failed or cancelled capture; absent on a server that predates it.
  reason: ForwardCompatibleOptional(ProjectMemoryCaptureStateReason),
});
export type ProjectMemoryCaptureFinishedEvent = typeof ProjectMemoryCaptureFinishedEvent.Type;

export const ProjectMemoryRevisionChangedEvent = Schema.Struct({
  type: Schema.Literal("revision_changed"),
  projectId: ProjectId,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  activeCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
  reason: ProjectMemoryRevisionChangeReason,
  updatedAt: IsoDateTime,
});
export type ProjectMemoryRevisionChangedEvent = typeof ProjectMemoryRevisionChangedEvent.Type;

export const ProjectMemoryEvent = Schema.Union([
  ProjectMemorySnapshotDeliveredEvent,
  ProjectMemoryCaptureStartedEvent,
  ProjectMemoryCaptureAppliedEvent,
  ProjectMemoryCaptureFinishedEvent,
  ProjectMemoryRevisionChangedEvent,
]);
export type ProjectMemoryEvent = typeof ProjectMemoryEvent.Type;

const SNAPSHOT_SECTION_HEADING_RE = /^##\s+(DECISIONS|LESSONS|INDEX)\s*$/;
const SNAPSHOT_ENTRY_BULLET_RE = /^-\s+\[([^\]]+)\]\s+(?:\[pinned\]\s+)?(.+)$/;
const SNAPSHOT_COLLAPSED_SUFFIX_RE = /\s+\[collapsed\]$/;

function unescapeSnapshotXmlDelimiters(value: string): string {
  return value.replace(/&(?:lt|gt|amp);/g, (entity) =>
    entity === "&lt;" ? "<" : entity === "&gt;" ? ">" : "&",
  );
}

function isSeparatedTrailingGroupAfterMetaClose(value: string, openParenIndex: number): boolean {
  let depth = 1;
  let closed = false;
  for (let index = openParenIndex + 1; index < value.length - 1; index++) {
    const ch = value[index]!;
    if (ch === "(") {
      if (closed && depth <= 0 && /\s/.test(value[index - 1]!) && value[index - 2] !== ",") {
        return true;
      }
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth <= 0) closed = true;
    }
  }
  return false;
}

function stripSnapshotMetaSuffix(value: string): string {
  if (!value.endsWith(")")) return value;
  for (let index = value.length - 2; index >= 1; index--) {
    if (value[index] !== "(" || !/\s/.test(value[index - 1]!)) continue;
    if (!value.startsWith("(tags: ", index) && !value.startsWith("(files: ", index)) continue;
    if (isSeparatedTrailingGroupAfterMetaClose(value, index)) continue;
    return value.slice(0, index).trimEnd();
  }
  return value;
}

const SNAPSHOT_FORMAT_V2_RE = /^<project-memory\b[^>]*\bformat="v2"/;

export function parseProjectMemorySnapshotEntryPreviews(
  renderedContent: string,
): ReadonlyArray<ProjectMemoryEventEntryPreview> {
  if (renderedContent.length === 0) return [];
  const isFormatV2 = SNAPSHOT_FORMAT_V2_RE.test(renderedContent.trimStart());
  const entries: ProjectMemoryEventEntryPreview[] = [];
  let currentCategory: ProjectMemoryCategory | null = null;
  for (const rawLine of renderedContent.split(/\r?\n/)) {
    const headingMatch = SNAPSHOT_SECTION_HEADING_RE.exec(rawLine);
    if (headingMatch !== null) {
      currentCategory = headingMatch[1] as ProjectMemoryCategory;
      continue;
    }
    if (currentCategory === null) continue;
    const bulletMatch = SNAPSHOT_ENTRY_BULLET_RE.exec(rawLine);
    if (bulletMatch === null) continue;
    const rawId = unescapeSnapshotXmlDelimiters(bulletMatch[1] ?? "").trim();
    const rawTitleSegment = bulletMatch[2] ?? "";
    const rawTitle = unescapeSnapshotXmlDelimiters(
      isFormatV2
        ? rawTitleSegment
        : stripSnapshotMetaSuffix(rawTitleSegment.replace(SNAPSHOT_COLLAPSED_SUFFIX_RE, "")),
    ).trim();
    if (rawId.length === 0 || rawTitle.length === 0) continue;
    const title =
      rawTitle.length > PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS
        ? rawTitle.slice(0, PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS)
        : rawTitle;
    entries.push({
      id: ProjectMemoryEntryId.make(rawId),
      category: currentCategory,
      title,
    });
  }
  return entries;
}

export const ProjectMemoryErrorCode = Schema.Literals([
  "access_denied",
  "not_found",
  "revision_conflict",
  "generation_conflict",
  "budget_exceeded",
  "pinned_confirmation_required",
  "rate_limit_exceeded",
  "rollback_reverted_locked",
  "secret_rejected",
  "invalid_markdown",
  "invalid_path",
  "mode_disabled",
  "unavailable",
  "storage_error",
]);
export type ProjectMemoryErrorCode = typeof ProjectMemoryErrorCode.Type;

export class ProjectMemoryError extends Schema.TaggedError<ProjectMemoryError>()(
  "ProjectMemoryError",
  {
    code: ProjectMemoryErrorCode,
    message: Schema.String,
    projectId: Schema.optionalKey(ProjectId),
    expectedRevision: Schema.optionalKey(NonNegativeInt),
    actualRevision: Schema.optionalKey(NonNegativeInt),
    denialReason: Schema.optionalKey(ProjectMemoryAccessDenialReason),
  },
) {}
