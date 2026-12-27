import {
  type EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2LinkOrigin,
  linkOriginIsFenced,
} from "@t3tools/contracts/orchestrationV2";
import {
  PROJECT_MEMORY_DEFAULT_PAGE_LIMIT,
  PROJECT_MEMORY_DEFAULT_SEARCH_LIMIT,
  PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_DELETES_PER_RUN,
  PROJECT_MEMORY_MAX_DELETE_REASON_CHARS,
  PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS,
  PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
  PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN,
  PROJECT_MEMORY_MAX_GET_BATCH_IDS,
  PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
  PROJECT_MEMORY_MAX_PAGE_LIMIT,
  PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY,
  PROJECT_MEMORY_MAX_RELATED_PATH_CHARS,
  PROJECT_MEMORY_MAX_RESPONSE_BYTES,
  PROJECT_MEMORY_MAX_SCAN_ROWS,
  PROJECT_MEMORY_MAX_SEARCH_LIMIT,
  PROJECT_MEMORY_MAX_SEARCH_RESPONSE_BYTES,
  PROJECT_MEMORY_MAX_TAGS_PER_ENTRY,
  PROJECT_MEMORY_MAX_TAG_CHARS,
  PROJECT_MEMORY_MIN_DELETE_REASON_CHARS,
  type ProjectMemoryAccessSummary,
  type ProjectMemoryActiveEntry,
  type ProjectMemoryArchiveEntryInput,
  type ProjectMemoryArchiveEntryResult,
  type ProjectMemoryArchiveReason,
  type ProjectMemoryArchivedEntry,
  ProjectMemoryCategory,
  type ProjectMemoryCategoryCounts,
  type ProjectMemoryClearInput,
  type ProjectMemoryClearResult,
  type ProjectMemoryDeliveryState,
  ProjectMemoryEntry,
  ProjectMemoryEntryId,
  ProjectMemoryError,
  type ProjectMemoryEvent,
  type ProjectMemoryExportMarkdownInput,
  type ProjectMemoryExportMarkdownResult,
  ProjectMemoryFileAnchor,
  type ProjectMemoryFrozenSnapshot,
  type ProjectMemoryGetFrozenSnapshotInput,
  type ProjectMemoryGetFrozenSnapshotResult,
  type ProjectMemoryGetSummaryInput,
  type ProjectMemoryImportMarkdownInput,
  type ProjectMemoryImportMarkdownResult,
  type ProjectMemoryLastCaptureState,
  type ProjectMemoryListEntriesInput,
  type ProjectMemoryListEntriesResult,
  type ProjectMemoryMode,
  type ProjectMemoryPurgeInput,
  type ProjectMemoryPurgeResult,
  type ProjectMemoryRestoreClearedInput,
  type ProjectMemoryRestoreClearedResult,
  type ProjectMemoryRestoreEntryInput,
  type ProjectMemoryRestoreEntryResult,
  type ProjectMemoryRevisionChangeReason,
  type ProjectMemorySetModeInput,
  type ProjectMemorySetModeResult,
  ProjectMemorySource,
  type ProjectMemorySubscribeEventsInput,
  type ProjectMemorySummary,
  ProjectMemoryTombstoneId,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectMemoryMode } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { nextDeliveryAction } from "../memory/MemoryDeliveryState.ts";
import {
  hasGuestShareInAncestryInTx,
  isActiveMemoryRunStatus,
  recordThreadExposureInTx,
} from "../memory/MemoryIsolation.ts";
import {
  computeFactKey,
  computeMemoryContentHash,
  computeRequestHash,
  containsHighConfidenceSecret,
  normalizeMemoryRelativePath,
  normalizeSearchText,
} from "../memory/MemorySanitization.ts";
import {
  buildSearchSnippet,
  matchesNormalizedPathPrefix,
  normalizePathPrefix,
  parseSearchTerms,
} from "../memory/MemorySearch.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectMemoryMarkdown from "./ProjectMemoryMarkdown.ts";

const DEFAULT_LOCAL_ENVIRONMENT_ID = "environment:local" as EnvironmentId;
const isProjectMemoryError = Schema.is(ProjectMemoryError);

const StoredTagsSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const StoredFilesSchema = Schema.fromJsonString(Schema.Array(ProjectMemoryFileAnchor));
const StoredSourceSchema = Schema.fromJsonString(ProjectMemorySource);
const StoredStringArraySchema = Schema.fromJsonString(Schema.Array(Schema.String));
const StoredEntryJsonSchema = Schema.fromJsonString(ProjectMemoryEntry);

const decodeStoredTags = Schema.decodeUnknownSync(StoredTagsSchema);
const encodeStoredTags = Schema.encodeSync(StoredTagsSchema);
const decodeStoredFiles = Schema.decodeUnknownSync(StoredFilesSchema);
const encodeStoredFiles = Schema.encodeSync(StoredFilesSchema);
const decodeStoredSource = Schema.decodeUnknownSync(StoredSourceSchema);
const encodeStoredSource = Schema.encodeSync(StoredSourceSchema);
const decodeStoredStringArray = Schema.decodeUnknownSync(StoredStringArraySchema);
const encodeStoredStringArray = Schema.encodeSync(StoredStringArraySchema);
const encodeStoredEntryJson = Schema.encodeSync(StoredEntryJsonSchema);

interface StateRow {
  readonly revision: number;
  readonly generation: number;
  readonly lastClearedGeneration: number | null;
  readonly updatedAt: string;
}

interface EntryDbRow {
  readonly entryId: string;
  readonly projectId: string;
  readonly category: ProjectMemoryCategory;
  readonly status: "active" | "archived";
  readonly title: string;
  readonly body: string;
  readonly tagsJson: string;
  readonly filesJson: string;
  readonly sourceJson: string;
  readonly pinned?: number | null;
  readonly pinnedAt?: string | null;
  readonly lastRecalledAt?: string | null;
  readonly supersedesEntryId: string | null;
  readonly supersededByEntryId: string | null;
  readonly archiveReason: ProjectMemoryArchiveReason | null;
  readonly archivedAt: string | null;
  readonly clearedGeneration: number | null;
  readonly canonicalKey: string | null;
  readonly revision: number;
  readonly generation: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ReceiptDbRow {
  readonly runId: string;
  readonly operation: string;
  readonly threadId: string | null;
  readonly entryIdsJson: string;
  readonly resultRevision: number;
  readonly resultGeneration: number;
  readonly status: "applied" | "skipped" | "reverted";
  readonly createdAt: string;
}

interface NoteDbRow {
  readonly noteId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly body: string;
  readonly tagsJson: string;
  readonly filesJson: string;
  readonly pinned?: number | null;
  readonly providerDriver: string | null;
  readonly providerInstanceId: string | null;
  readonly status: "pending" | "consumed" | "cancelled" | "dropped";
  readonly consumedAt: string | null;
  readonly consumedByRunId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface FrozenSnapshotDbRow {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly appProviderThreadId: string;
  readonly providerInstanceId: string;
  readonly nativeThreadId: string | null;
  readonly revision: number;
  readonly generation: number;
  readonly deliveryState: ProjectMemoryDeliveryState;
  readonly entryCount: number;
  readonly pinnedCount?: number | null;
  readonly collapsedCount?: number | null;
  readonly archivedCount?: number | null;
  readonly byteLength: number;
  readonly renderedContent: string;
  readonly deliveryNonce?: string | null;
  readonly deliveryAttempted?: number | null;
  readonly contentInvalidated?: number | null;
  readonly frozenAt: string;
  readonly lastDeliveredAt: string | null;
}

interface PaginationCursor {
  readonly updatedAt: string;
  readonly revision: number;
  readonly entryId: string;
}

const PaginationCursorSchema = Schema.fromJsonString(
  Schema.Struct({
    updatedAt: Schema.String,
    revision: NonNegativeInt,
    entryId: Schema.String,
  }),
);
const decodeCursorJson = Schema.decodeUnknownSync(PaginationCursorSchema);
const encodeCursorJson = Schema.encodeSync(PaginationCursorSchema);

export interface ProjectMemoryReceiptRef {
  readonly runId: RunId;
  readonly operation: string;
  readonly threadId?: ThreadId | null | undefined;
}

export interface ProjectMemoryReceiptRecord {
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly operation: string;
  readonly threadId: ThreadId | null;
  readonly entryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly resultRevision: number;
  readonly resultGeneration: number;
  readonly status: "applied" | "skipped" | "reverted";
  readonly createdAt: string;
}

export interface ProjectMemoryEntryDraft {
  readonly entryId?: ProjectMemoryEntryId | undefined;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly body: string;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly files?: ReadonlyArray<ProjectMemoryFileAnchor> | undefined;
  readonly source: Omit<ProjectMemorySource, "capturedAt"> & {
    readonly capturedAt?: IsoDateTime | undefined;
  };
  readonly pinned?: boolean | undefined;
  readonly supersedesEntryId?: ProjectMemoryEntryId | null | undefined;
  readonly canonicalKey?: string | null | undefined;
}

export interface ProjectMemoryAddInput extends ProjectMemoryEntryDraft {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly expectedRevision?: number | undefined;
  readonly expectedGeneration?: number | undefined;
  readonly receipt?: ProjectMemoryReceiptRef | undefined;
  readonly consumedNoteIds?: ReadonlyArray<string> | undefined;
}

export interface ProjectMemoryAddResult {
  readonly entry: ProjectMemoryEntry | null;
  readonly revision: number;
  readonly generation: number;
  readonly evictedEntryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly deduplicated: boolean;
}

export interface ProjectMemoryAddBatchInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly entries: ReadonlyArray<ProjectMemoryEntryDraft>;
  readonly expectedRevision?: number | undefined;
  readonly expectedGeneration?: number | undefined;
  readonly receipt?: ProjectMemoryReceiptRef | undefined;
  readonly consumedNoteIds?: ReadonlyArray<string> | undefined;
}

export interface ProjectMemoryAddBatchResult {
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly revision: number;
  readonly generation: number;
  readonly evictedEntryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly deduplicated: boolean;
}

export interface ProjectMemorySupersedeInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly targetEntryId: ProjectMemoryEntryId;
  readonly replacement: ProjectMemoryEntryDraft;
  readonly expectedRevision?: number | undefined;
  readonly expectedGeneration?: number | undefined;
  readonly receipt?: ProjectMemoryReceiptRef | undefined;
  readonly consumedNoteIds?: ReadonlyArray<string> | undefined;
}

export interface ProjectMemorySupersedeResult {
  readonly entry: ProjectMemoryEntry | null;
  readonly supersededEntry: ProjectMemoryEntry | null;
  readonly revision: number;
  readonly generation: number;
  readonly evictedEntryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly deduplicated: boolean;
}

export interface ProjectMemoryRecordNoteInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId | null | undefined;
  readonly category?: ProjectMemoryCategory | undefined;
  readonly title: string;
  readonly body: string;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly files?: ReadonlyArray<ProjectMemoryFileAnchor> | undefined;
  readonly pinned?: boolean | undefined;
  readonly providerDriver?: string | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
}

export interface ProjectMemoryNoteRecord {
  readonly noteId: string;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly body: string;
  readonly tags: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ProjectMemoryFileAnchor>;
  readonly pinned: boolean;
  readonly providerDriver: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly status: "pending" | "consumed" | "cancelled" | "dropped";
  readonly consumedAt: IsoDateTime | null;
  readonly consumedByRunId: RunId | null;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
}

export interface ProjectMemorySearchEntriesInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | undefined;
  readonly query?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly category?: ProjectMemoryCategory | undefined;
  readonly status?: "all" | "active" | "archived" | undefined;
  readonly limit?: number | undefined;
}

export interface ProjectMemorySearchHit {
  readonly entryId: ProjectMemoryEntryId;
  readonly status: "active" | "archived";
  readonly category: ProjectMemoryCategory;
  readonly pinned: boolean;
  readonly title: string;
  readonly snippet: string;
  readonly tags: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ProjectMemoryFileAnchor>;
  readonly archiveReason: ProjectMemoryArchiveReason | null;
  readonly updatedAt: IsoDateTime;
}

export interface ProjectMemorySearchEntriesResult {
  readonly projectId: ProjectId;
  readonly mode: ProjectMemoryMode;
  readonly totalMatched: number;
  readonly truncated: boolean;
  readonly results: ReadonlyArray<ProjectMemorySearchHit>;
}

export interface ProjectMemoryGetEntriesByIdsInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | undefined;
  readonly entryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly updateRecall?: boolean | undefined;
}

export interface ProjectMemoryGetEntriesByIdsResult {
  readonly projectId: ProjectId;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly missingEntryIds: ReadonlyArray<ProjectMemoryEntryId>;
}

export interface ProjectMemorySetPinnedInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | undefined;
  readonly entryId: ProjectMemoryEntryId;
  readonly pinned: boolean;
  readonly reason?: string | undefined;
}

export interface ProjectMemorySetPinnedResult {
  readonly entry: ProjectMemoryEntry;
  readonly demotedPinnedIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly evictedEntryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly revision: number;
}

export interface ProjectMemoryDeleteByAgentInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId | null | undefined;
  readonly providerDriver?: string | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly entryId: ProjectMemoryEntryId;
  readonly reason: string;
  readonly confirmPinned?: boolean | undefined;
  readonly requireActiveRun?: boolean | undefined;
  readonly replacement?:
    | {
        readonly category?: ProjectMemoryCategory | undefined;
        readonly title: string;
        readonly body: string;
        readonly tags?: ReadonlyArray<string> | undefined;
        readonly files?: ReadonlyArray<ProjectMemoryFileAnchor> | undefined;
        readonly pinned?: boolean | undefined;
      }
    | undefined;
}

export interface ProjectMemoryDeleteByAgentResult {
  readonly deletedEntryId: ProjectMemoryEntryId;
  readonly replacementEntry: ProjectMemoryActiveEntry | null;
  readonly tombstoneId: ProjectMemoryTombstoneId;
  readonly revision: number;
  readonly idempotentReplay: boolean;
}

export interface ProjectMemoryActiveSnapshotRender {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly entryIds: ReadonlyArray<ProjectMemoryEntryId>;
  readonly entryCount: number;
  readonly byteLength: number;
  readonly renderedContent: string;
}

export interface ProjectMemoryCommitCaptureInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId: string;
  readonly expectedTaskAttempts?: number | undefined;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly entries: ReadonlyArray<ProjectMemoryEntryDraft>;
  readonly expectedRevision: number;
  readonly expectedGeneration: number;
  readonly consumedNoteIds?: ReadonlyArray<string> | undefined;
  readonly skipReason?: string | undefined;
}

export type ProjectMemoryCommitCaptureOutcome =
  | "applied"
  | "deduplicated"
  | "skipped"
  | "cancelled"
  | "reverted"
  | "rollback_pending"
  | "generation_conflict";

export interface ProjectMemoryCommitCaptureResult {
  readonly outcome: ProjectMemoryCommitCaptureOutcome;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly revision: number;
  readonly generation: number;
  readonly evictedEntryIds: ReadonlyArray<ProjectMemoryEntryId>;
}

export interface ProjectMemoryDeliverySnapshotContext {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly appProviderThreadId: ProviderThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly nativeThreadId?: string | null | undefined;
  readonly freshContext?: boolean | undefined;
  readonly forceRedeliverIfAccepted?: boolean | undefined;
}

export interface ProjectMemoryPeekDeliveryResult {
  readonly snapshot: ProjectMemoryFrozenSnapshot | null;
  readonly shouldDeliver: boolean;
}

export interface ProjectMemoryPrepareDeliveryInput extends ProjectMemoryDeliverySnapshotContext {
  readonly markInFlight?: boolean | undefined;
}

export interface ProjectMemoryPrepareDeliveryResult {
  readonly snapshot: ProjectMemoryFrozenSnapshot | null;
  readonly shouldDeliver: boolean;
  readonly previousDeliveryState: ProjectMemoryDeliveryState | null;
  readonly previousDeliveryNonce?: string | null | undefined;
}

export interface ProjectMemoryMarkDeliveryStateInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly appProviderThreadId: ProviderThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly deliveryState: ProjectMemoryDeliveryState;
  readonly expectedRevision?: number | undefined;
  readonly expectedGeneration?: number | undefined;
  readonly expectedDeliveryNonce?: string | null | undefined;
  readonly nativeThreadId?: string | null | undefined;
  readonly onlyIfCurrentStateIn?: ReadonlyArray<ProjectMemoryDeliveryState> | undefined;
}

export class ProjectMemoryService extends Context.Service<
  ProjectMemoryService,
  {
    readonly resolveEnvironmentId: (
      explicit?: EnvironmentId,
    ) => Effect.Effect<EnvironmentId, ProjectMemoryError>;
    readonly getSummary: (
      input: ProjectMemoryGetSummaryInput & { readonly environmentId?: EnvironmentId },
    ) => Effect.Effect<ProjectMemorySummary, ProjectMemoryError>;
    readonly listEntries: (
      input: ProjectMemoryListEntriesInput & { readonly environmentId?: EnvironmentId },
    ) => Effect.Effect<ProjectMemoryListEntriesResult, ProjectMemoryError>;
    readonly searchEntries: (
      input: ProjectMemorySearchEntriesInput,
    ) => Effect.Effect<ProjectMemorySearchEntriesResult, ProjectMemoryError>;
    readonly getEntriesByIds: (
      input: ProjectMemoryGetEntriesByIdsInput,
    ) => Effect.Effect<ProjectMemoryGetEntriesByIdsResult, ProjectMemoryError>;
    readonly setPinned: (
      input: ProjectMemorySetPinnedInput,
    ) => Effect.Effect<ProjectMemorySetPinnedResult, ProjectMemoryError>;
    readonly deleteEntryByAgent: (
      input: ProjectMemoryDeleteByAgentInput,
    ) => Effect.Effect<ProjectMemoryDeleteByAgentResult, ProjectMemoryError>;
    readonly getFrozenSnapshot: (
      input: ProjectMemoryGetFrozenSnapshotInput & {
        readonly environmentId?: EnvironmentId;
        readonly appProviderThreadId?: ProviderThreadId;
      },
    ) => Effect.Effect<ProjectMemoryGetFrozenSnapshotResult, ProjectMemoryError>;
    readonly peekDeliverySnapshot: (
      input: ProjectMemoryDeliverySnapshotContext,
    ) => Effect.Effect<ProjectMemoryPeekDeliveryResult, ProjectMemoryError>;
    readonly prepareDeliverySnapshot: (
      input: ProjectMemoryPrepareDeliveryInput,
    ) => Effect.Effect<ProjectMemoryPrepareDeliveryResult, ProjectMemoryError>;
    readonly markFrozenSnapshotDeliveryState: (
      input: ProjectMemoryMarkDeliveryStateInput,
    ) => Effect.Effect<boolean, ProjectMemoryError>;
    readonly markFrozenSnapshotsCompacted: (input: {
      readonly environmentId?: EnvironmentId;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
    }) => Effect.Effect<boolean, ProjectMemoryError>;
    readonly resetFrozenSnapshotForClear: (input: {
      readonly environmentId?: EnvironmentId;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
    }) => Effect.Effect<boolean, ProjectMemoryError>;
    readonly renderActiveSnapshot: (input: {
      readonly projectId: ProjectId;
      readonly environmentId?: EnvironmentId;
    }) => Effect.Effect<ProjectMemoryActiveSnapshotRender, ProjectMemoryError>;
    readonly setMode: (
      input: ProjectMemorySetModeInput,
    ) => Effect.Effect<ProjectMemorySetModeResult, ProjectMemoryError>;
    readonly add: (
      input: ProjectMemoryAddInput,
    ) => Effect.Effect<ProjectMemoryAddResult, ProjectMemoryError>;
    readonly addBatch: (
      input: ProjectMemoryAddBatchInput,
    ) => Effect.Effect<ProjectMemoryAddBatchResult, ProjectMemoryError>;
    readonly commitCapture: (
      input: ProjectMemoryCommitCaptureInput,
    ) => Effect.Effect<ProjectMemoryCommitCaptureResult, ProjectMemoryError>;
    readonly supersede: (
      input: ProjectMemorySupersedeInput,
    ) => Effect.Effect<ProjectMemorySupersedeResult, ProjectMemoryError>;
    readonly archive: (
      input: ProjectMemoryArchiveEntryInput & {
        readonly environmentId?: EnvironmentId;
        readonly expectedGeneration?: number;
      },
    ) => Effect.Effect<ProjectMemoryArchiveEntryResult, ProjectMemoryError>;
    readonly restore: (
      input: ProjectMemoryRestoreEntryInput & {
        readonly environmentId?: EnvironmentId;
        readonly expectedGeneration?: number;
      },
    ) => Effect.Effect<ProjectMemoryRestoreEntryResult, ProjectMemoryError>;
    readonly clear: (
      input: ProjectMemoryClearInput & {
        readonly environmentId?: EnvironmentId;
        readonly expectedGeneration?: number;
      },
    ) => Effect.Effect<ProjectMemoryClearResult, ProjectMemoryError>;
    readonly restoreCleared: (
      input: ProjectMemoryRestoreClearedInput & { readonly environmentId?: EnvironmentId },
    ) => Effect.Effect<ProjectMemoryRestoreClearedResult, ProjectMemoryError>;
    readonly purge: (
      input: ProjectMemoryPurgeInput & {
        readonly environmentId?: EnvironmentId;
        readonly expectedGeneration?: number;
      },
    ) => Effect.Effect<ProjectMemoryPurgeResult, ProjectMemoryError>;
    readonly purgeForDeletedProject: (
      projectId: ProjectId,
    ) => Effect.Effect<void, ProjectMemoryError>;
    readonly exportMarkdown: (
      input: ProjectMemoryExportMarkdownInput & {
        readonly environmentId?: EnvironmentId;
        readonly canonicalKeyHint?: string | null;
      },
    ) => Effect.Effect<ProjectMemoryExportMarkdownResult, ProjectMemoryError>;
    readonly importMarkdown: (
      input: ProjectMemoryImportMarkdownInput & { readonly environmentId?: EnvironmentId },
    ) => Effect.Effect<ProjectMemoryImportMarkdownResult, ProjectMemoryError>;
    readonly importManagedMarkdownFile: (input: {
      readonly projectId: ProjectId;
      readonly expectedRevision: number;
      readonly relativePath?: string;
      readonly strategy?: "merge" | "replace";
      readonly canonicalKeyHint?: string | null;
      readonly environmentId?: EnvironmentId;
    }) => Effect.Effect<ProjectMemoryImportMarkdownResult, ProjectMemoryError>;
    readonly recordNote: (
      input: ProjectMemoryRecordNoteInput,
    ) => Effect.Effect<ProjectMemoryNoteRecord, ProjectMemoryError>;
    readonly listNotes: (input: {
      readonly projectId: ProjectId;
      readonly environmentId?: EnvironmentId;
      readonly threadId?: ThreadId;
      readonly callerThreadId?: ThreadId;
      readonly runId?: RunId;
      /** The notes of one run with those left to any run, picked before any scan limit applies. */
      readonly unassignedOrRunId?: RunId;
      readonly status?: "pending" | "consumed" | "cancelled" | "dropped";
    }) => Effect.Effect<ReadonlyArray<ProjectMemoryNoteRecord>, ProjectMemoryError>;
    readonly getReceipt: (input: {
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly operation: string;
      readonly environmentId?: EnvironmentId;
    }) => Effect.Effect<Option.Option<ProjectMemoryReceiptRecord>, ProjectMemoryError>;
    readonly publishEvent: (event: ProjectMemoryEvent) => Effect.Effect<void>;
    readonly notifyRevisionChanged: (input: {
      readonly environmentId?: EnvironmentId | undefined;
      readonly projectId: ProjectId;
      readonly reason: ProjectMemoryRevisionChangeReason;
      readonly updatedAt?: IsoDateTime | undefined;
    }) => Effect.Effect<void>;
    readonly subscribeEvents: (
      input?: ProjectMemorySubscribeEventsInput,
    ) => Stream.Stream<ProjectMemoryEvent>;
  }
>()("t3/projectMemory/ProjectMemoryService") {}

function encodeCursor(cursor: PaginationCursor): string {
  return Buffer.from(encodeCursorJson(cursor), "utf8").toString("base64url");
}

function decodeCursor(
  raw: string,
  projectId: ProjectId,
): Effect.Effect<PaginationCursor, ProjectMemoryError> {
  return Effect.try({
    try: () => {
      const json = Buffer.from(raw, "base64url").toString("utf8");
      return decodeCursorJson(json);
    },
    catch: () =>
      new ProjectMemoryError({
        code: "storage_error",
        message: "Invalid project memory pagination cursor.",
        projectId,
      }),
  });
}

function normalizeEntryId(explicit?: ProjectMemoryEntryId): ProjectMemoryEntryId {
  return (
    explicit ?? ProjectMemoryEntryId.make(`pm_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`)
  );
}

function toAccessSummaryFromMode(mode: ProjectMemoryMode): ProjectMemoryAccessSummary {
  return mode === "off"
    ? { decision: "blocked", reason: "mode_off" }
    : { decision: "allowed", reason: null };
}

function normalizeTags(
  rawTags: ReadonlyArray<string> | undefined,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<string>, ProjectMemoryError> {
  if (rawTags === undefined) return Effect.succeed([]);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTags) {
    if (containsHighConfidenceSecret(raw)) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Project memory tag appears to contain a high-confidence secret or credential and was rejected.",
          projectId,
        }),
      );
    }
    const tag = raw.trim();
    if (tag.length === 0) continue;
    if (containsHighConfidenceSecret(tag)) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Project memory tag appears to contain a high-confidence secret or credential and was rejected.",
          projectId,
        }),
      );
    }
    if (tag.length > PROJECT_MEMORY_MAX_TAG_CHARS) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "budget_exceeded",
          message: `Project memory tag exceeds ${PROJECT_MEMORY_MAX_TAG_CHARS} characters.`,
          projectId,
        }),
      );
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }
  if (result.length > PROJECT_MEMORY_MAX_TAGS_PER_ENTRY) {
    return Effect.fail(
      new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Project memory entry exceeds ${PROJECT_MEMORY_MAX_TAGS_PER_ENTRY} tags.`,
        projectId,
      }),
    );
  }
  return Effect.succeed(result);
}

function normalizeFiles(
  rawFiles: ReadonlyArray<ProjectMemoryFileAnchor> | undefined,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<ProjectMemoryFileAnchor>, ProjectMemoryError> {
  if (rawFiles === undefined) return Effect.succeed([]);
  const result: ProjectMemoryFileAnchor[] = [];
  const seen = new Set<string>();
  for (const file of rawFiles) {
    if (containsHighConfidenceSecret(file.relativePath)) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Project memory file anchor appears to contain a high-confidence secret or credential and was rejected.",
          projectId,
        }),
      );
    }
    const relativePath = normalizeMemoryRelativePath(file.relativePath);
    if (containsHighConfidenceSecret(relativePath)) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Project memory file anchor appears to contain a high-confidence secret or credential and was rejected.",
          projectId,
        }),
      );
    }
    if (
      relativePath.length === 0 ||
      relativePath.length > PROJECT_MEMORY_MAX_RELATED_PATH_CHARS ||
      relativePath.startsWith("/") ||
      /^[A-Za-z]:\//.test(relativePath) ||
      relativePath.includes("\0") ||
      relativePath.split("/").some((segment) => segment === "..")
    ) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "invalid_path",
          message: "Project memory file anchor must be a safe relative path.",
          projectId,
        }),
      );
    }
    const line =
      file.line !== undefined && Number.isInteger(file.line) && file.line >= 1
        ? file.line
        : undefined;
    const dedupeKey = `${relativePath}:${line ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push({
      relativePath,
      ...(line === undefined ? {} : { line }),
      ...(file.visibleInWorktree === undefined
        ? {}
        : { visibleInWorktree: file.visibleInWorktree }),
    });
  }
  if (result.length > PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY) {
    return Effect.fail(
      new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Project memory entry exceeds ${PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY} file anchors.`,
        projectId,
      }),
    );
  }
  return Effect.succeed(result);
}

const validateNormalizedDraft = Effect.fn("ProjectMemoryService.validateNormalizedDraft")(
  function* (
    projectId: ProjectId,
    draft: ProjectMemoryEntryDraft,
    now: IsoDateTime,
    maxBodyBytes = PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  ) {
    const title = draft.title.trim();
    if (title.length === 0) {
      return yield* new ProjectMemoryError({
        code: "invalid_markdown",
        message: "Project memory entry title cannot be empty.",
        projectId,
      });
    }
    const body = draft.body.trim();
    if (body.length === 0) {
      return yield* new ProjectMemoryError({
        code: "invalid_markdown",
        message: "Project memory entry body cannot be empty.",
        projectId,
      });
    }
    if (containsHighConfidenceSecret(title) || containsHighConfidenceSecret(body)) {
      return yield* new ProjectMemoryError({
        code: "secret_rejected",
        message:
          "Project memory entry appears to contain a high-confidence secret or credential and was rejected.",
        projectId,
      });
    }
    if (title.length > PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Project memory title exceeds ${PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS} characters.`,
        projectId,
      });
    }
    if (body.length > PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS || utf8ByteLength(body) > maxBodyBytes) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Project memory body exceeds ${maxBodyBytes} UTF-8 bytes.`,
        projectId,
      });
    }
    const tags = yield* normalizeTags(draft.tags, projectId);
    const files = yield* normalizeFiles(draft.files, projectId);
    return {
      entryId: normalizeEntryId(draft.entryId),
      category: draft.category,
      title,
      body,
      tags,
      files,
      source: {
        ...draft.source,
        projectId,
        capturedAt: draft.source.capturedAt ?? now,
      },
      pinned: draft.pinned === true,
      supersedesEntryId: draft.supersedesEntryId ?? null,
      canonicalKey: draft.canonicalKey ?? null,
      factKey: computeFactKey({ category: draft.category, title }),
      contentHash: computeMemoryContentHash({ category: draft.category, title, body, tags }),
    };
  },
);

function decodeDbEntry(row: EntryDbRow): ProjectMemoryEntry {
  const tags = decodeStoredTags(row.tagsJson);
  const files = decodeStoredFiles(row.filesJson);
  const source = decodeStoredSource(row.sourceJson) as ProjectMemorySource;
  const pinned = Number(row.pinned ?? 0) === 1;
  const base = {
    id: ProjectMemoryEntryId.make(row.entryId),
    projectId: ProjectId.make(row.projectId),
    category: row.category,
    title: row.title,
    body: row.body,
    tags,
    files,
    source,
    pinned,
    ...(row.pinnedAt !== undefined ? { pinnedAt: row.pinnedAt } : {}),
    ...(row.lastRecalledAt !== undefined ? { lastRecalledAt: row.lastRecalledAt } : {}),
    ...(row.supersedesEntryId !== null
      ? { supersedesEntryId: ProjectMemoryEntryId.make(row.supersedesEntryId) }
      : {}),
    revision: Number(row.revision),
    generation: Number(row.generation),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.status === "archived") {
    return {
      ...base,
      status: "archived",
      archivedAt: row.archivedAt ?? row.updatedAt,
      archiveReason: row.archiveReason ?? "manual",
      ...(row.supersededByEntryId !== null
        ? { supersededByEntryId: ProjectMemoryEntryId.make(row.supersededByEntryId) }
        : {}),
    } satisfies ProjectMemoryArchivedEntry;
  }
  return {
    ...base,
    status: "active",
  } satisfies ProjectMemoryActiveEntry;
}

function decodeDbNote(row: NoteDbRow): ProjectMemoryNoteRecord {
  return {
    noteId: row.noteId,
    projectId: ProjectId.make(row.projectId),
    threadId: row.threadId as ThreadId,
    runId: row.runId as RunId | null,
    category: row.category,
    title: row.title,
    body: row.body,
    tags: decodeStoredTags(row.tagsJson),
    files: decodeStoredFiles(row.filesJson),
    pinned: Number(row.pinned ?? 0) === 1,
    providerDriver: row.providerDriver,
    providerInstanceId: row.providerInstanceId as ProviderInstanceId | null,
    status: row.status,
    consumedAt: row.consumedAt,
    consumedByRunId: row.consumedByRunId as RunId | null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isSameActiveContent(
  existing: ProjectMemoryActiveEntry,
  candidate: {
    readonly category: ProjectMemoryCategory;
    readonly title: string;
    readonly body: string;
    readonly tags: ReadonlyArray<string>;
    readonly files: ReadonlyArray<ProjectMemoryFileAnchor>;
    readonly pinned?: boolean | undefined;
  },
): boolean {
  if (
    existing.category !== candidate.category ||
    existing.title !== candidate.title ||
    existing.body !== candidate.body ||
    (existing.pinned === true) !== (candidate.pinned === true) ||
    existing.tags.length !== candidate.tags.length ||
    existing.files.length !== candidate.files.length
  ) {
    return false;
  }
  for (let i = 0; i < existing.tags.length; i++) {
    if (existing.tags[i] !== candidate.tags[i]) return false;
  }
  for (let i = 0; i < existing.files.length; i++) {
    if (
      existing.files[i]!.relativePath !== candidate.files[i]!.relativePath ||
      existing.files[i]!.line !== candidate.files[i]!.line
    ) {
      return false;
    }
  }
  return true;
}

function isThreadPayloadIsolated(payloadJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as {
      readonly guestShare?: unknown;
      readonly linkOrigin?: OrchestrationV2LinkOrigin | null;
    };
    if (record.guestShare !== null && record.guestShare !== undefined) {
      return true;
    }
    return record.linkOrigin != null && linkOriginIsFenced(record.linkOrigin);
  } catch {
    return false;
  }
}

const readStateOptionalWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  const rows = yield* sql<StateRow>`
    SELECT
      revision,
      generation,
      last_cleared_generation AS "lastClearedGeneration",
      updated_at AS "updatedAt"
    FROM project_memory_state
    WHERE environment_id = ${environmentId} AND project_id = ${projectId}
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        revision: Number(row.revision),
        generation: Number(row.generation),
        lastClearedGeneration:
          row.lastClearedGeneration === null ? null : Number(row.lastClearedGeneration),
        updatedAt: row.updatedAt,
      };
});

const ensureAndReadStateWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  now: string,
) {
  yield* sql`
    INSERT OR IGNORE INTO project_memory_state (
      environment_id,
      project_id,
      revision,
      generation,
      last_cleared_generation,
      updated_at
    )
    VALUES (${environmentId}, ${projectId}, 0, 0, NULL, ${now})
  `;
  const state = yield* readStateOptionalWithSql(sql, environmentId, projectId);
  if (state === null) {
    return yield* new ProjectMemoryError({
      code: "storage_error",
      message: "Failed to initialize project memory state.",
      projectId,
    });
  }
  return state;
});

/** Archived entries are permanently retained; only explicit agent_delete or user purge removes rows. */
const enforceArchiveCapWithSql = (
  _sql: SqlClient.SqlClient,
  _input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly protectedIds: ReadonlySet<string>;
  },
) => Effect.void;

const selectEntriesByStatusWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly status: "active" | "archived" | "all";
    readonly order: "lru" | "newest";
  },
) {
  const rows = yield* sql<EntryDbRow>`
    SELECT
      entry_id AS "entryId",
      project_id AS "projectId",
      category,
      status,
      title,
      body,
      tags_json AS "tagsJson",
      files_json AS "filesJson",
      source_json AS "sourceJson",
      pinned,
      pinned_at AS "pinnedAt",
      last_recalled_at AS "lastRecalledAt",
      supersedes_entry_id AS "supersedesEntryId",
      superseded_by_entry_id AS "supersededByEntryId",
      archive_reason AS "archiveReason",
      archived_at AS "archivedAt",
      cleared_generation AS "clearedGeneration",
      canonical_key AS "canonicalKey",
      revision,
      generation,
      created_at AS "createdAt",
      updated_at AS "updatedAt"
    FROM project_memory_entries
    WHERE environment_id = ${input.environmentId}
      AND project_id = ${input.projectId}
      ${input.status === "all" ? sql`` : sql`AND status = ${input.status}`}
    ORDER BY ${
      input.order === "lru"
        ? sql`updated_at ASC, revision ASC, rowid ASC`
        : sql`updated_at DESC, revision DESC, entry_id DESC`
    }
  `;
  return rows.map(decodeDbEntry);
});

const enforceActiveAndArchiveBudgetsWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly revision: number;
    readonly generation: number;
    readonly now: string;
    readonly protectedIds: ReadonlySet<string>;
  },
) {
  const activeEntries = (yield* selectEntriesByStatusWithSql(sql, {
    environmentId: input.environmentId,
    projectId: input.projectId,
    status: "active",
    order: "lru",
  })) as ProjectMemoryActiveEntry[];

  const archivedCountRows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM project_memory_entries
    WHERE environment_id = ${input.environmentId}
      AND project_id = ${input.projectId}
      AND status = 'archived'
  `;
  const existingArchivedCount = Number(archivedCountRows[0]?.count ?? 0);

  if (input.protectedIds.size === 1) {
    const single = activeEntries.find((entry) => input.protectedIds.has(entry.id));
    if (single !== undefined) {
      const singleLayout = ProjectMemoryMarkdown.layoutProjectMemorySnapshot({
        projectId: input.projectId,
        revision: input.revision,
        generation: input.generation,
        entries: [single],
        archivedCount: existingArchivedCount,
      });
      if (singleLayout.outerByteLength > PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES) {
        return yield* new ProjectMemoryError({
          code: "budget_exceeded",
          message: `Project memory entry exceeds ${PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES}-byte snapshot budget with wrapper.`,
          projectId: input.projectId,
        });
      }
    }
  }

  const layout = ProjectMemoryMarkdown.layoutProjectMemorySnapshot({
    projectId: input.projectId,
    revision: input.revision,
    generation: input.generation,
    entries: activeEntries,
    archivedCount: existingArchivedCount,
    protectedIds: input.protectedIds,
  });

  if (layout.outerByteLength > PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES) {
    return yield* new ProjectMemoryError({
      code: "budget_exceeded",
      message: `Project memory active snapshot exceeds ${PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES} bytes.`,
      projectId: input.projectId,
    });
  }

  const demotedPinnedIds: ProjectMemoryEntryId[] = layout.demotedPinnedIds.map((id) =>
    ProjectMemoryEntryId.make(id),
  );
  if (demotedPinnedIds.length > 0) {
    yield* sql`
      UPDATE project_memory_entries
      SET
        pinned = 0,
        pinned_at = NULL,
        updated_at = ${input.now},
        revision = ${input.revision}
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND ${sql.in("entry_id", demotedPinnedIds)}
        AND status = 'active'
    `;
  }

  const evictedEntryIds: ProjectMemoryEntryId[] = layout.evictedActiveIds.map((id) =>
    ProjectMemoryEntryId.make(id),
  );
  if (evictedEntryIds.length > 0) {
    yield* sql`
      UPDATE project_memory_entries
      SET
        status = 'archived',
        pinned = 0,
        pinned_at = NULL,
        archive_reason = 'budget_evicted',
        archived_at = ${input.now},
        updated_at = ${input.now},
        revision = ${input.revision}
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND ${sql.in("entry_id", evictedEntryIds)}
        AND status = 'active'
    `;
  }

  return {
    remainingActiveIds: new Set<ProjectMemoryEntryId>(
      layout.activeEntryIds.map((id) => ProjectMemoryEntryId.make(id)),
    ),
    demotedPinnedIds,
    evictedEntryIds,
  };
});

function normalizedFilesEntryTextSql(sql: SqlClient.SqlClient, rowAlias: string) {
  return sql`lower(replace(replace(
    CASE
      WHEN json_extract(${sql.literal(rowAlias)}.value, '$.line') IS NOT NULL
        THEN json_extract(${sql.literal(rowAlias)}.value, '$.relativePath') || ':' || json_extract(${sql.literal(rowAlias)}.value, '$.line')
      ELSE json_extract(${sql.literal(rowAlias)}.value, '$.relativePath')
    END,
    char(8217), ''''
  ), char(8216), ''''))`;
}

export interface ProjectMemorySearchQueryRow extends EntryDbRow {
  readonly totalMatched: number;
  readonly matchScore: number;
}

export const searchEntriesQuery = (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly statusFilter: "all" | "active" | "archived";
    readonly category: ProjectMemoryCategory | undefined;
    readonly useFts: boolean;
    readonly ftsMatch: string | null;
    readonly allTerms: ReadonlyArray<string>;
    readonly termsJson: string;
    readonly limit: number | null;
  },
) => {
  const ftsCandidatePredicate =
    input.useFts && input.ftsMatch !== null
      ? sql`
          AND e.entry_id IN (
            SELECT d.entry_id
            FROM project_memory_search_fts
            CROSS JOIN project_memory_search_docs AS d
            WHERE project_memory_search_fts.rowid = d.doc_id
              AND project_memory_search_fts MATCH ${input.ftsMatch}
              AND d.environment_id = ${input.environmentId}
              AND d.project_id = ${input.projectId}
          )
        `
      : sql``;

  const normalizedFilesExpr = normalizedFilesEntryTextSql(sql, "fl");

  const termsPredicate =
    input.allTerms.length === 0
      ? sql``
      : sql`
          AND NOT EXISTS (
            SELECT 1
            FROM json_each(${input.termsJson}) AS t
            WHERE instr(lower(replace(replace(e.title, char(8217), ''''), char(8216), '''')), t.value) = 0
              AND instr(lower(replace(replace(e.body, char(8217), ''''), char(8216), '''')), t.value) = 0
              AND NOT EXISTS (
                SELECT 1 FROM json_each(e.tags_json) AS tg
                WHERE instr(lower(replace(replace(tg.value, char(8217), ''''), char(8216), '''')), t.value) > 0
              )
              AND NOT EXISTS (
                SELECT 1 FROM json_each(e.files_json) AS fl
                WHERE instr(${normalizedFilesExpr}, t.value) > 0
              )
          )
        `;

  const scoreExpr =
    input.allTerms.length === 0
      ? sql`0`
      : sql`COALESCE((
          SELECT SUM(
            CASE
              WHEN instr(lower(replace(replace(e.title, char(8217), ''''), char(8216), '''')), t.value) > 0 THEN 4.0
              WHEN EXISTS (
                SELECT 1 FROM json_each(e.tags_json) AS tg
                WHERE instr(lower(replace(replace(tg.value, char(8217), ''''), char(8216), '''')), t.value) > 0
              ) THEN 2.5
              WHEN EXISTS (
                SELECT 1 FROM json_each(e.files_json) AS fl
                WHERE instr(${normalizedFilesExpr}, t.value) > 0
              ) THEN 2.0
              ELSE 1.0
            END
          )
          FROM json_each(${input.termsJson}) AS t
        ), 0)`;

  return sql<ProjectMemorySearchQueryRow>`
    SELECT
      e.entry_id AS "entryId",
      e.project_id AS "projectId",
      e.category,
      e.status,
      e.title,
      e.body,
      e.tags_json AS "tagsJson",
      e.files_json AS "filesJson",
      e.source_json AS "sourceJson",
      e.pinned,
      e.pinned_at AS "pinnedAt",
      e.last_recalled_at AS "lastRecalledAt",
      e.supersedes_entry_id AS "supersedesEntryId",
      e.superseded_by_entry_id AS "supersededByEntryId",
      e.archive_reason AS "archiveReason",
      e.archived_at AS "archivedAt",
      e.cleared_generation AS "clearedGeneration",
      e.canonical_key AS "canonicalKey",
      e.revision,
      e.generation,
      e.created_at AS "createdAt",
      e.updated_at AS "updatedAt",
      ${scoreExpr} AS "matchScore",
      COUNT(*) OVER() AS "totalMatched"
    FROM project_memory_entries AS e
    WHERE e.environment_id = ${input.environmentId}
      AND e.project_id = ${input.projectId}
      ${input.statusFilter === "all" ? sql`` : sql`AND e.status = ${input.statusFilter}`}
      ${input.category === undefined ? sql`` : sql`AND e.category = ${input.category}`}
      ${ftsCandidatePredicate}
      ${termsPredicate}
    ORDER BY "matchScore" DESC, e.pinned DESC, e.updated_at DESC, e.revision DESC, e.entry_id DESC
    ${input.limit === null ? sql`` : sql`LIMIT ${input.limit}`}
  `;
};

/** Persists immutable `(start_revision, start_generation)` when `run.created` is first projected. */
export const recordRunCaptureOriginInTx = Effect.fn(
  "ProjectMemoryService.recordRunCaptureOriginInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly projectId: ProjectId;
    readonly runId: RunId;
    readonly threadId: ThreadId;
    readonly now: string;
  },
) {
  const environmentId = input.environmentId ?? DEFAULT_LOCAL_ENVIRONMENT_ID;
  const state = yield* readStateOptionalWithSql(sql, environmentId, input.projectId);
  yield* sql`
    INSERT OR IGNORE INTO project_memory_capture_origins (
      environment_id,
      project_id,
      run_id,
      thread_id,
      start_revision,
      start_generation,
      rollback_pending,
      created_at
    )
    VALUES (
      ${environmentId},
      ${input.projectId},
      ${input.runId},
      ${input.threadId},
      ${state?.revision ?? 0},
      ${state?.generation ?? 0},
      0,
      ${input.now}
    )
  `;
});

/** Marks runs as `rollback_pending = 1` before external Git/provider revert to block racing commits. */
export const markRunsRollbackPendingInTx = Effect.fn(
  "ProjectMemoryService.markRunsRollbackPendingInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
  },
) {
  if (input.runIds.length === 0) return;
  yield* sql`
    UPDATE project_memory_capture_origins
    SET rollback_pending = 1
    WHERE thread_id = ${input.threadId}
      AND ${sql.in("run_id", input.runIds)}
      AND rollback_pending = 0
  `;
});

/** Clears `rollback_pending = 0` when external rollback aborts before retiring the runs. */
export const clearRunsRollbackPendingInTx = Effect.fn(
  "ProjectMemoryService.clearRunsRollbackPendingInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
  },
) {
  if (input.runIds.length === 0) return;
  yield* sql`
    UPDATE project_memory_capture_origins
    SET rollback_pending = 0
    WHERE thread_id = ${input.threadId}
      AND ${sql.in("run_id", input.runIds)}
      AND rollback_pending = 1
  `;
});

/** Marks runs as permanently reverted (`rollback_pending = 2`) once rollback commits. */
const markRunsRollbackRevertedInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
  },
) {
  if (input.runIds.length === 0) return;
  yield* sql`
    UPDATE project_memory_capture_origins
    SET rollback_pending = 2
    WHERE thread_id = ${input.threadId}
      AND ${sql.in("run_id", input.runIds)}
  `;
});

/**
 * Inside the enclosing transaction, cancels unconsumed capture work for rolled-back runs,
 * archives their committed state entries (`INDEX`/`DECISIONS`) and any `agent_replace` entries
 * (regardless of category, clearing `pinned`), preserves deletion tombstones, and invalidates
 * frozen snapshots containing reverted entries.
 */
export const revertRolledBackRunsInTx = Effect.fn("ProjectMemoryService.revertRolledBackRunsInTx")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly threadId: ThreadId;
      readonly runIds: ReadonlyArray<RunId>;
      readonly now: string;
    },
  ) {
    if (input.runIds.length === 0) {
      return {
        cancelledTaskCount: 0,
        cancelledNoteCount: 0,
        revertedEntryCount: 0,
        revertedProjects: [] as ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly projectId: ProjectId;
        }>,
      };
    }

    yield* markRunsRollbackRevertedInTx(sql, {
      threadId: input.threadId,
      runIds: input.runIds,
    });

    // Preserve permanent tombstones while recording that the deleting run was rolled back.
    yield* sql`
      UPDATE project_memory_tombstones
      SET delete_run_reverted_at = COALESCE(delete_run_reverted_at, ${input.now})
      WHERE deleted_by_thread_id = ${input.threadId}
        AND ${sql.in("deleted_by_run_id", input.runIds)}
    `;

    const cancelledTasks = yield* sql<{
      readonly environmentId: string;
      readonly projectId: string;
      readonly taskId: string;
      readonly runId: string;
    }>`
      UPDATE project_memory_capture_queue
      SET
        status = 'cancelled',
        completed_at = COALESCE(completed_at, ${input.now}),
        updated_at = ${input.now},
        last_error = 'Source run was rolled back.'
      WHERE thread_id = ${input.threadId}
        AND ${sql.in("run_id", input.runIds)}
        AND status IN ('pending', 'running')
      RETURNING
        environment_id AS "environmentId",
        project_id AS "projectId",
        task_id AS "taskId",
        run_id AS "runId"
    `;

    const cancelledNotes = yield* sql<{ readonly noteId: string }>`
      UPDATE project_memory_notes
      SET
        status = 'cancelled',
        updated_at = ${input.now}
      WHERE thread_id = ${input.threadId}
        AND ${sql.in("run_id", input.runIds)}
        AND status = 'pending'
      RETURNING note_id AS "noteId"
    `;

    for (const cancelledTask of cancelledTasks) {
      const taskEnvId = cancelledTask.environmentId as EnvironmentId;
      const taskProjectId = ProjectId.make(cancelledTask.projectId);
      const state = yield* readStateOptionalWithSql(sql, taskEnvId, taskProjectId);
      yield* sql`
        INSERT INTO project_memory_receipts (
          environment_id,
          project_id,
          run_id,
          operation,
          thread_id,
          entry_ids_json,
          result_revision,
          result_generation,
          status,
          created_at
        )
        VALUES (
          ${taskEnvId},
          ${taskProjectId},
          ${cancelledTask.runId},
          'capture',
          ${input.threadId},
          '[]',
          ${state?.revision ?? 0},
          ${state?.generation ?? 0},
          'reverted',
          ${input.now}
        )
        ON CONFLICT (environment_id, project_id, run_id, operation) DO NOTHING
      `;
    }

    // Collect both active and already-archived state/agent_replace entries from rolled-back runs
    // so CE-3 locks restore/pinning AND invalidates any frozen snapshot referencing them.
    const affectedEntries = yield* sql<{
      readonly environmentId: string;
      readonly projectId: string;
      readonly entryId: string;
      readonly status: "active" | "archived";
      readonly archiveReason: string | null;
      readonly supersededByEntryId: string | null;
      readonly clearedGeneration: number | null;
    }>`
      SELECT
        environment_id AS "environmentId",
        project_id AS "projectId",
        entry_id AS "entryId",
        status,
        archive_reason AS "archiveReason",
        superseded_by_entry_id AS "supersededByEntryId",
        cleared_generation AS "clearedGeneration"
      FROM project_memory_entries
      WHERE source_thread_id = ${input.threadId}
        AND ${sql.in("source_run_id", input.runIds)}
        AND (category IN ('INDEX', 'DECISIONS') OR source_kind = 'agent_replace')
        AND (
          status = 'active'
          OR (status = 'archived' AND COALESCE(archive_reason, '') <> 'rollback_reverted')
        )
    `;

    let revertedEntryCount = 0;
    const revertedProjects: Array<{
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }> = [];
    if (affectedEntries.length > 0) {
      const grouped = new Map<
        string,
        {
          readonly environmentId: EnvironmentId;
          readonly projectId: ProjectId;
          readonly activeEntryIds: Array<string>;
          readonly archivedRows: Array<{
            readonly entryId: string;
            readonly archiveReason: string | null;
            readonly supersededByEntryId: string | null;
            readonly clearedGeneration: number | null;
          }>;
        }
      >();
      for (const row of affectedEntries) {
        const key = `${row.environmentId}\0${row.projectId}`;
        let existing = grouped.get(key);
        if (existing === undefined) {
          existing = {
            environmentId: row.environmentId as EnvironmentId,
            projectId: ProjectId.make(row.projectId),
            activeEntryIds: [],
            archivedRows: [],
          };
          grouped.set(key, existing);
        }
        if (row.status === "active") {
          existing.activeEntryIds.push(row.entryId);
        } else {
          existing.archivedRows.push({
            entryId: row.entryId,
            archiveReason: row.archiveReason,
            supersededByEntryId: row.supersededByEntryId,
            clearedGeneration:
              row.clearedGeneration === null ? null : Number(row.clearedGeneration),
          });
        }
      }

      for (const group of grouped.values()) {
        const state = yield* ensureAndReadStateWithSql(
          sql,
          group.environmentId,
          group.projectId,
          input.now,
        );
        const nextRevision = state.revision + 1;
        const archivedEntryIds = group.archivedRows.map((row) => row.entryId);
        if (group.activeEntryIds.length > 0) {
          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'archived',
              pinned = 0,
              pinned_at = NULL,
              archive_reason = 'rollback_reverted',
              archived_at = ${input.now},
              cleared_generation = NULL,
              updated_at = ${input.now},
              revision = ${nextRevision}
            WHERE environment_id = ${group.environmentId}
              AND project_id = ${group.projectId}
              AND ${sql.in("entry_id", group.activeEntryIds)}
              AND status = 'active'
          `;
        }
        if (archivedEntryIds.length > 0) {
          yield* sql`
            UPDATE project_memory_entries
            SET
              archive_reason = 'rollback_reverted',
              pinned = 0,
              pinned_at = NULL,
              cleared_generation = NULL,
              updated_at = ${input.now},
              revision = ${nextRevision}
            WHERE environment_id = ${group.environmentId}
              AND project_id = ${group.projectId}
              AND ${sql.in("entry_id", archivedEntryIds)}
              AND status = 'archived'
          `;
        }
        // Only restore predecessors superseded by entries whose active/superseded chain wasn't cleared
        // or explicitly archived by the user, and whose generation postdates any active clear.
        const eligibleSuccessorIds = new Set<string>(group.activeEntryIds);
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const archivedRow of group.archivedRows) {
            if (
              !eligibleSuccessorIds.has(archivedRow.entryId) &&
              archivedRow.archiveReason === "superseded" &&
              archivedRow.clearedGeneration === null &&
              archivedRow.supersededByEntryId !== null &&
              eligibleSuccessorIds.has(archivedRow.supersededByEntryId)
            ) {
              eligibleSuccessorIds.add(archivedRow.entryId);
              expanded = true;
            }
          }
        }
        const runIdSet = new Set<string>(input.runIds);
        const supersededPredecessors =
          eligibleSuccessorIds.size === 0
            ? []
            : yield* sql<{
                readonly entryId: string;
                readonly sourceThreadId: string | null;
                readonly sourceRunId: string | null;
                readonly generation: number;
              }>`
                SELECT
                  entry_id AS "entryId",
                  source_thread_id AS "sourceThreadId",
                  source_run_id AS "sourceRunId",
                  generation
                FROM project_memory_entries
                WHERE environment_id = ${group.environmentId}
                  AND project_id = ${group.projectId}
                  AND status = 'archived'
                  AND archive_reason = 'superseded'
                  AND ${sql.in("superseded_by_entry_id", [...eligibleSuccessorIds])}
                  AND NOT EXISTS (
                    SELECT 1
                    FROM project_memory_tombstones AS tb
                    WHERE tb.environment_id = project_memory_entries.environment_id
                      AND tb.project_id = project_memory_entries.project_id
                      AND tb.deleted_entry_id = project_memory_entries.entry_id
                  )
              `;
        const restoredPredecessorIds = supersededPredecessors
          .filter(
            (row) =>
              (row.sourceThreadId !== input.threadId ||
                row.sourceRunId === null ||
                !runIdSet.has(row.sourceRunId)) &&
              (state.lastClearedGeneration === null ||
                Number(row.generation) >= state.lastClearedGeneration),
          )
          .map((row) => row.entryId);

        let evictedOnRestoreIds: ReadonlyArray<ProjectMemoryEntryId> = [];
        if (restoredPredecessorIds.length > 0) {
          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'active',
              archive_reason = NULL,
              archived_at = NULL,
              superseded_by_entry_id = NULL,
              cleared_generation = NULL,
              generation = ${state.generation},
              updated_at = ${input.now},
              revision = ${nextRevision}
            WHERE environment_id = ${group.environmentId}
              AND project_id = ${group.projectId}
              AND ${sql.in("entry_id", restoredPredecessorIds)}
              AND status = 'archived'
              AND archive_reason = 'superseded'
          `;
          const restoreBudget = yield* enforceActiveAndArchiveBudgetsWithSql(sql, {
            environmentId: group.environmentId,
            projectId: group.projectId,
            revision: nextRevision,
            generation: state.generation,
            now: input.now,
            protectedIds: new Set(restoredPredecessorIds),
          });
          evictedOnRestoreIds = restoreBudget.evictedEntryIds;
        }

        // Invalidate only frozen snapshots referencing reverted or newly evicted entries so unrelated in-flight sessions settle cleanly.
        const snapshotRows = yield* sql<{
          readonly threadId: string;
          readonly appProviderThreadId: string;
          readonly providerInstanceId: string;
          readonly entryIdsJson: string;
        }>`
          SELECT
            thread_id AS "threadId",
            app_provider_thread_id AS "appProviderThreadId",
            provider_instance_id AS "providerInstanceId",
            entry_ids_json AS "entryIdsJson"
          FROM project_memory_frozen_snapshots
          WHERE environment_id = ${group.environmentId}
            AND project_id = ${group.projectId}
            AND content_invalidated = 0
        `;
        const invalidatedEntrySet = new Set([
          ...group.activeEntryIds,
          ...archivedEntryIds,
          ...evictedOnRestoreIds,
        ]);
        for (const snap of snapshotRows) {
          const snapIds = decodeStoredStringArray(snap.entryIdsJson);
          if (snapIds.some((id) => invalidatedEntrySet.has(id))) {
            yield* sql`
              UPDATE project_memory_frozen_snapshots
              SET
                content_invalidated = 1,
                delivery_nonce = NULL,
                delivery_state = 'redeliverable-after-compaction',
                rendered_content = '',
                entry_count = 0,
                byte_length = 0,
                updated_at = ${input.now}
              WHERE environment_id = ${group.environmentId}
                AND project_id = ${group.projectId}
                AND thread_id = ${snap.threadId}
                AND app_provider_thread_id = ${snap.appProviderThreadId}
                AND provider_instance_id = ${snap.providerInstanceId}
            `;
          }
        }
        yield* sql`
          UPDATE project_memory_state
          SET revision = ${nextRevision}, updated_at = ${input.now}
          WHERE environment_id = ${group.environmentId} AND project_id = ${group.projectId}
        `;
        yield* sql`
          UPDATE project_memory_receipts
          SET
            status = 'reverted',
            result_revision = ${nextRevision}
          WHERE environment_id = ${group.environmentId}
            AND project_id = ${group.projectId}
            AND ${sql.in("run_id", input.runIds)}
            AND operation = 'capture'
        `;
        revertedEntryCount += group.activeEntryIds.length + archivedEntryIds.length;
        revertedProjects.push({
          environmentId: group.environmentId,
          projectId: group.projectId,
        });
      }
    }

    return {
      cancelledTaskCount: cancelledTasks.length,
      cancelledNoteCount: cancelledNotes.length,
      revertedEntryCount,
      revertedProjects,
    };
  },
);

/**
 * Inside the enclosing transaction, drops pending or redeliverable frozen snapshots when a thread
 * moves to a different project so stale project context can never be delivered after the move.
 */
export const invalidateMovedThreadFrozenSnapshotsInTx = Effect.fn(
  "ProjectMemoryService.invalidateMovedThreadFrozenSnapshotsInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly now: string;
  },
) {
  yield* sql`
    UPDATE project_memory_frozen_snapshots
    SET
      delivery_state = 'dropped',
      updated_at = ${input.now}
    WHERE thread_id = ${input.threadId}
      AND project_id <> ${input.projectId}
      AND delivery_state IN ('pending', 'redeliverable-after-compaction')
  `;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environmentIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );
  const projectStore = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
  );
  const projectEnrichment = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectEnrichmentService.ProjectEnrichmentService),
  );
  const eventsPubSub = yield* PubSub.sliding<ProjectMemoryEvent>(256);

  // Per-event publication helper; enclosing service or worker operations own tracing spans.
  const publishEvent: ProjectMemoryService["Service"]["publishEvent"] = Effect.fnUntraced(
    function* (event: ProjectMemoryEvent) {
      yield* PubSub.publish(eventsPubSub, event);
    },
  );

  const subscribeEvents: ProjectMemoryService["Service"]["subscribeEvents"] = (input) => {
    const projectId = input?.projectId;
    const threadId = input?.threadId;
    return Stream.fromPubSub(eventsPubSub).pipe(
      Stream.filter((event) => {
        if (projectId !== undefined && event.projectId !== projectId) return false;
        if (threadId !== undefined && event.type !== "revision_changed") {
          return event.threadId === threadId;
        }
        return true;
      }),
    );
  };

  const mapStorageError =
    (projectId: ProjectId | undefined, message: string) =>
    (cause: unknown): ProjectMemoryError => {
      if (isProjectMemoryError(cause)) return cause;
      return new ProjectMemoryError({
        code: "storage_error",
        message,
        ...(projectId === undefined ? {} : { projectId }),
      });
    };

  const resolveEnvironmentId: ProjectMemoryService["Service"]["resolveEnvironmentId"] = Effect.fn(
    "ProjectMemoryService.resolveEnvironmentId",
  )(function* (explicit?: EnvironmentId) {
    if (explicit !== undefined) return explicit;
    if (environmentIdentity !== undefined) {
      return yield* environmentIdentity.getEnvironmentId;
    }
    const exists = yield* fileSystem
      .exists(serverConfig.environmentIdPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      const raw = yield* fileSystem.readFileString(serverConfig.environmentIdPath).pipe(
        Effect.map((value) => value.trim()),
        Effect.orElseSucceed(() => ""),
      );
      if (raw.length > 0) {
        return raw as EnvironmentId;
      }
    }
    return DEFAULT_LOCAL_ENVIRONMENT_ID;
  });

  const nowIso = Effect.map(DateTime.now, (now) => DateTime.formatIso(now));

  const readProjectMemoryMode = Effect.fnUntraced(function* (projectId: ProjectId) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(mapStorageError(projectId, "Failed to read project memory settings.")),
    );
    return resolveProjectMemoryMode(settings, projectId);
  });

  const readStateOptional = (environmentId: EnvironmentId, projectId: ProjectId) =>
    readStateOptionalWithSql(sql, environmentId, projectId);

  const ensureAndReadStateInTx = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    now: string,
  ) => ensureAndReadStateWithSql(sql, environmentId, projectId, now);

  const checkCas = (
    state: StateRow,
    projectId: ProjectId,
    expectedRevision: number | undefined,
    expectedGeneration: number | undefined,
  ): Effect.Effect<void, ProjectMemoryError> => {
    if (expectedGeneration !== undefined && state.generation !== expectedGeneration) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "generation_conflict",
          message: `Project memory generation mismatch: expected ${expectedGeneration}, actual ${state.generation}.`,
          projectId,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          actualRevision: state.revision,
        }),
      );
    }
    if (expectedRevision !== undefined && state.revision !== expectedRevision) {
      return Effect.fail(
        new ProjectMemoryError({
          code: "revision_conflict",
          message: `Project memory revision mismatch: expected ${expectedRevision}, actual ${state.revision}.`,
          projectId,
          expectedRevision,
          actualRevision: state.revision,
        }),
      );
    }
    return Effect.void;
  };

  const readCountsAndFlags = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    lastClearedGeneration: number | null,
  ) {
    const categoryRows = yield* sql<{
      readonly status: "active" | "archived";
      readonly category: ProjectMemoryCategory;
      readonly count: number;
    }>`
      SELECT status, category, COUNT(*) AS count
      FROM project_memory_entries
      WHERE environment_id = ${environmentId} AND project_id = ${projectId}
      GROUP BY status, category
    `;
    const categoryCounts: { DECISIONS: number; LESSONS: number; INDEX: number } = {
      DECISIONS: 0,
      LESSONS: 0,
      INDEX: 0,
    };
    let activeCount = 0;
    let archivedCount = 0;
    for (const row of categoryRows) {
      const count = Number(row.count);
      if (row.status === "active") {
        activeCount += count;
        categoryCounts[row.category] = count;
      } else {
        archivedCount += count;
      }
    }

    let canRestoreClear = false;
    if (lastClearedGeneration !== null) {
      const clearRows = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present
        FROM project_memory_entries
        WHERE environment_id = ${environmentId}
          AND project_id = ${projectId}
          AND status = 'archived'
          AND archive_reason = 'cleared'
          AND cleared_generation = ${lastClearedGeneration}
        LIMIT 1
      `;
      canRestoreClear = clearRows.length > 0;
    }

    return {
      activeCount,
      archivedCount,
      categoryCounts: categoryCounts satisfies ProjectMemoryCategoryCounts,
      canRestoreClear,
    };
  });

  const notifyRevisionChanged: ProjectMemoryService["Service"]["notifyRevisionChanged"] = Effect.fn(
    "ProjectMemoryService.notifyRevisionChanged",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId).pipe(
      Effect.orElseSucceed(() => DEFAULT_LOCAL_ENVIRONMENT_ID),
    );
    const snapshot = yield* Effect.all([
      readStateOptional(environmentId, input.projectId),
      readCountsAndFlags(environmentId, input.projectId, null),
      input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
    ]).pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(snapshot)) return;
    const [stateRow, counts, fallbackUpdatedAt] = snapshot.value;
    yield* publishEvent({
      type: "revision_changed",
      projectId: input.projectId,
      revision: stateRow?.revision ?? 0,
      generation: stateRow?.generation ?? 0,
      activeCount: counts.activeCount,
      archivedCount: counts.archivedCount,
      reason: input.reason,
      updatedAt: stateRow?.updatedAt ?? fallbackUpdatedAt,
    });
  });

  const selectEntriesByStatus = (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly status: "active" | "archived" | "all";
    readonly order: "lru" | "newest";
  }) => selectEntriesByStatusWithSql(sql, input);

  const insertActiveEntryInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly entry: {
      readonly entryId: ProjectMemoryEntryId;
      readonly category: ProjectMemoryCategory;
      readonly title: string;
      readonly body: string;
      readonly tags: ReadonlyArray<string>;
      readonly files: ReadonlyArray<ProjectMemoryFileAnchor>;
      readonly source: ProjectMemorySource;
      readonly pinned: boolean;
      readonly supersedesEntryId: ProjectMemoryEntryId | null;
      readonly canonicalKey: string | null;
      readonly factKey: string;
      readonly contentHash: string;
    };
    readonly revision: number;
    readonly generation: number;
    readonly now: string;
  }) {
    const duplicate = yield* sql<{ readonly entryId: string }>`
      SELECT entry_id AS "entryId"
      FROM project_memory_entries
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND entry_id = ${input.entry.entryId}
      LIMIT 1
    `;
    if (duplicate.length > 0) {
      return yield* new ProjectMemoryError({
        code: "revision_conflict",
        message: `Project memory entry '${input.entry.entryId}' already exists.`,
        projectId: input.projectId,
      });
    }
    const tombstoned = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit
      FROM project_memory_tombstones
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND deleted_entry_id = ${input.entry.entryId}
      LIMIT 1
    `;
    if (tombstoned.length > 0) {
      return yield* new ProjectMemoryError({
        code: "revision_conflict",
        message: `Project memory entry ID '${input.entry.entryId}' was permanently deleted and cannot be reused.`,
        projectId: input.projectId,
      });
    }

    const tagsJson = encodeStoredTags(input.entry.tags);
    const filesJson = encodeStoredFiles(input.entry.files);
    const sourceJson = encodeStoredSource(input.entry.source);
    const pinnedInt = input.entry.pinned ? 1 : 0;
    const pinnedAt = input.entry.pinned ? input.now : null;
    yield* sql`
      INSERT INTO project_memory_entries (
        environment_id,
        project_id,
        entry_id,
        category,
        status,
        title,
        body,
        tags_json,
        files_json,
        source_json,
        source_kind,
        source_thread_id,
        source_run_id,
        source_run_ordinal,
        pinned,
        pinned_at,
        last_recalled_at,
        fact_key,
        content_hash,
        supersedes_entry_id,
        superseded_by_entry_id,
        archive_reason,
        archived_at,
        cleared_generation,
        canonical_key,
        revision,
        generation,
        created_at,
        updated_at
      )
      VALUES (
        ${input.environmentId},
        ${input.projectId},
        ${input.entry.entryId},
        ${input.entry.category},
        'active',
        ${input.entry.title},
        ${input.entry.body},
        ${tagsJson},
        ${filesJson},
        ${sourceJson},
        ${input.entry.source.kind},
        ${input.entry.source.threadId ?? null},
        ${input.entry.source.runId ?? null},
        ${input.entry.source.runOrdinal ?? null},
        ${pinnedInt},
        ${pinnedAt},
        NULL,
        ${input.entry.factKey},
        ${input.entry.contentHash},
        ${input.entry.supersedesEntryId},
        NULL,
        NULL,
        NULL,
        NULL,
        ${input.entry.canonicalKey},
        ${input.revision},
        ${input.generation},
        ${input.now},
        ${input.now}
      )
    `;

    return {
      id: input.entry.entryId,
      projectId: input.projectId,
      category: input.entry.category,
      title: input.entry.title,
      body: input.entry.body,
      tags: input.entry.tags,
      files: input.entry.files,
      source: input.entry.source,
      pinned: input.entry.pinned,
      pinnedAt,
      lastRecalledAt: null,
      ...(input.entry.supersedesEntryId !== null
        ? { supersedesEntryId: input.entry.supersedesEntryId }
        : {}),
      revision: input.revision,
      generation: input.generation,
      createdAt: input.now,
      updatedAt: input.now,
      status: "active",
    } satisfies ProjectMemoryActiveEntry;
  });

  const enforceArchiveCapInTx = (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly protectedIds: ReadonlySet<string>;
  }) => enforceArchiveCapWithSql(sql, input);

  const enforceActiveAndArchiveBudgetsInTx = (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly revision: number;
    readonly generation: number;
    readonly now: string;
    readonly protectedIds: ReadonlySet<string>;
  }) => enforceActiveAndArchiveBudgetsWithSql(sql, input);

  const markNotesConsumedInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly noteIds: ReadonlyArray<string> | undefined;
    readonly runId: RunId | null | undefined;
    readonly now: string;
  }) {
    if (input.noteIds === undefined || input.noteIds.length === 0) return;
    yield* sql`
      UPDATE project_memory_notes
      SET
        status = 'consumed',
        consumed_at = ${input.now},
        consumed_by_run_id = ${input.runId ?? null},
        updated_at = ${input.now}
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND status = 'pending'
        AND ${sql.in("note_id", input.noteIds)}
    `;
  });

  const readReceiptInTx = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    runId: RunId,
    operation: string,
  ) {
    const rows = yield* sql<ReceiptDbRow>`
      SELECT
        run_id AS "runId",
        operation,
        thread_id AS "threadId",
        entry_ids_json AS "entryIdsJson",
        result_revision AS "resultRevision",
        result_generation AS "resultGeneration",
        status,
        created_at AS "createdAt"
      FROM project_memory_receipts
      WHERE environment_id = ${environmentId}
        AND project_id = ${projectId}
        AND run_id = ${runId}
        AND operation = ${operation}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      projectId,
      runId: row.runId as RunId,
      operation: row.operation,
      threadId: row.threadId as ThreadId | null,
      entryIds: decodeStoredStringArray(row.entryIdsJson).map((id) =>
        ProjectMemoryEntryId.make(id),
      ),
      resultRevision: Number(row.resultRevision),
      resultGeneration: Number(row.resultGeneration),
      status: row.status,
      createdAt: row.createdAt,
    } satisfies ProjectMemoryReceiptRecord;
  });

  const insertReceiptInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly receipt: ProjectMemoryReceiptRef;
    readonly entryIds: ReadonlyArray<ProjectMemoryEntryId>;
    readonly resultRevision: number;
    readonly resultGeneration: number;
    readonly status?: "applied" | "skipped" | "reverted" | undefined;
    readonly now: string;
  }) {
    yield* sql`
      INSERT INTO project_memory_receipts (
        environment_id,
        project_id,
        run_id,
        operation,
        thread_id,
        entry_ids_json,
        result_revision,
        result_generation,
        status,
        created_at
      )
      VALUES (
        ${input.environmentId},
        ${input.projectId},
        ${input.receipt.runId},
        ${input.receipt.operation},
        ${input.receipt.threadId ?? null},
        ${encodeStoredStringArray(input.entryIds)},
        ${input.resultRevision},
        ${input.resultGeneration},
        ${input.status ?? "applied"},
        ${input.now}
      )
    `;
  });

  const fetchEntriesByIds = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    entryIds: ReadonlyArray<ProjectMemoryEntryId>,
  ) {
    if (entryIds.length === 0) return [] as ProjectMemoryEntry[];
    const rows = yield* sql<EntryDbRow>`
      SELECT
        entry_id AS "entryId",
        project_id AS "projectId",
        category,
        status,
        title,
        body,
        tags_json AS "tagsJson",
        files_json AS "filesJson",
        source_json AS "sourceJson",
        pinned,
        pinned_at AS "pinnedAt",
        last_recalled_at AS "lastRecalledAt",
        supersedes_entry_id AS "supersedesEntryId",
        superseded_by_entry_id AS "supersededByEntryId",
        archive_reason AS "archiveReason",
        archived_at AS "archivedAt",
        cleared_generation AS "clearedGeneration",
        canonical_key AS "canonicalKey",
        revision,
        generation,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memory_entries
      WHERE environment_id = ${environmentId}
        AND project_id = ${projectId}
        AND ${sql.in("entry_id", entryIds)}
    `;
    const byId = new Map(rows.map((row) => [row.entryId, decodeDbEntry(row)]));
    return entryIds.flatMap((id) => {
      const entry = byId.get(id);
      return entry === undefined ? [] : [entry];
    });
  });

  const assertAutoCaptureModeIfNeeded = Effect.fnUntraced(function* (
    projectId: ProjectId,
    drafts: ReadonlyArray<Pick<ProjectMemoryEntryDraft, "source">>,
  ) {
    const needsAutoMode = drafts.some(
      (draft) => draft.source.kind === "capture" || draft.source.kind === "explicit_note",
    );
    if (!needsAutoMode) return;
    const { mode } = yield* readProjectMemoryMode(projectId);
    if (mode !== "auto") {
      return yield* new ProjectMemoryError({
        code: "mode_disabled",
        message: `Automatic project memory capture is disabled when mode is '${mode}'.`,
        projectId,
        denialReason: mode === "off" ? "mode_off" : "mode_read_only",
      });
    }
  });

  // Only the worker's fixed endings are read here; the stored text itself never leaves the server,
  // since a model or API error can quote a key, an address, or a note.
  function storedCaptureState(
    status: string,
    lastError: string | null,
    at: string,
  ): ProjectMemoryLastCaptureState | undefined {
    if (status === "failed") {
      return {
        outcome: "failed",
        reason: /exceeded .* deadline/iu.test(lastError ?? "") ? "timeout" : "failed",
        at,
      };
    }
    return {
      outcome: "cancelled",
      reason: lastError?.includes("(unauthorized_route)") ? "unauthorized_route" : "blocked",
      at,
    };
  }

  // Asks the project index only for the captures that ended badly, which are few, and for the
  // last one that ended well. A skip for a reason other than an empty extraction, a mode change,
  // or a generation conflict says nothing about extraction working, so none of them clears.
  const readLastCaptureState = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const warnings = yield* sql<{
      readonly status: string;
      readonly last_error: string | null;
      readonly finished_at: string;
    }>`
      SELECT status, last_error, COALESCE(completed_at, updated_at) AS "finished_at"
      FROM project_memory_capture_queue
      WHERE environment_id = ${environmentId}
        AND project_id = ${projectId}
        AND status IN ('failed', 'cancelled')
        AND (
          status = 'failed'
          OR last_error LIKE 'Project memory capture blocked (%'
          OR last_error = 'Source thread became isolated before commit.'
        )
      ORDER BY COALESCE(completed_at, updated_at) DESC
      LIMIT 1
    `;
    const healthy = yield* sql<{ readonly finished_at: string | null }>`
      SELECT MAX(finished_at) AS "finished_at"
      FROM (
        SELECT COALESCE(completed_at, updated_at) AS "finished_at"
        FROM project_memory_capture_queue
        WHERE environment_id = ${environmentId}
          AND project_id = ${projectId}
          AND status = 'completed'
        UNION ALL
        SELECT COALESCE(completed_at, updated_at) AS "finished_at"
        FROM project_memory_capture_queue
        WHERE environment_id = ${environmentId}
          AND project_id = ${projectId}
          AND status = 'skipped'
          AND last_error = 'empty_extraction'
      )
    `;
    // Same-format timestamps order as strings; only a healthy capture that ended strictly later clears.
    const clearedAt = healthy[0]?.finished_at ?? undefined;
    const warning = warnings[0];
    const active =
      warning !== undefined && (clearedAt === undefined || warning.finished_at >= clearedAt);
    return {
      lastCapture: active
        ? storedCaptureState(warning.status, warning.last_error, warning.finished_at)
        : undefined,
      lastCaptureClearedAt: clearedAt,
    };
  });

  const getSummary: ProjectMemoryService["Service"]["getSummary"] = Effect.fn(
    "ProjectMemoryService.getSummary",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const resolvedMode = yield* readProjectMemoryMode(input.projectId);
    const result = yield* Effect.gen(function* () {
      const state = yield* readStateOptional(environmentId, input.projectId);
      const counts = yield* readCountsAndFlags(
        environmentId,
        input.projectId,
        state?.lastClearedGeneration ?? null,
      );
      const { lastCapture, lastCaptureClearedAt } = yield* readLastCaptureState(
        environmentId,
        input.projectId,
      );
      return {
        projectId: input.projectId,
        mode: resolvedMode.mode,
        modeOrigin: resolvedMode.origin,
        explicitOff: resolvedMode.explicitOff,
        revision: state?.revision ?? 0,
        generation: state?.generation ?? 0,
        activeCount: counts.activeCount,
        archivedCount: counts.archivedCount,
        categoryCounts: counts.categoryCounts,
        canRestoreClear: counts.canRestoreClear,
        access: toAccessSummaryFromMode(resolvedMode.mode),
        updatedAt: state?.updatedAt ?? null,
        ...(lastCapture === undefined ? {} : { lastCapture }),
        ...(lastCaptureClearedAt === undefined ? {} : { lastCaptureClearedAt }),
      } satisfies ProjectMemorySummary;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError(input.projectId, "Failed to read project memory summary.")),
    );
    return result;
  });

  const normalizeUnicodeListSearchText = (value: string): string =>
    value.replaceAll("\u2019", "'").replaceAll("\u2018", "'").toLowerCase();

  const matchesUnicodeListSearch = (entry: ProjectMemoryEntry, needle: string): boolean => {
    if (normalizeUnicodeListSearchText(entry.title).includes(needle)) return true;
    if (normalizeUnicodeListSearchText(entry.body).includes(needle)) return true;
    if (entry.tags.some((tag) => normalizeUnicodeListSearchText(tag).includes(needle))) return true;
    return entry.files.some((file) =>
      normalizeUnicodeListSearchText(
        file.line === undefined ? file.relativePath : `${file.relativePath}:${file.line}`,
      ).includes(needle),
    );
  };

  const compareUtf8Binary = (a: string, b: string): number =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

  const isAfterPaginationCursor = (
    entry: ProjectMemoryEntry,
    cursor: PaginationCursor,
  ): boolean => {
    const updatedAtCmp = compareUtf8Binary(entry.updatedAt, cursor.updatedAt);
    if (updatedAtCmp !== 0) return updatedAtCmp < 0;
    if (entry.revision !== cursor.revision) return entry.revision < cursor.revision;
    return compareUtf8Binary(entry.id, cursor.entryId) < 0;
  };

  const listEntries: ProjectMemoryService["Service"]["listEntries"] = Effect.fn(
    "ProjectMemoryService.listEntries",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const resolvedMode = yield* readProjectMemoryMode(input.projectId);
    const statusFilter = input.status ?? "active";
    const limit = Math.min(
      Math.max(input.limit ?? PROJECT_MEMORY_DEFAULT_PAGE_LIMIT, 1),
      PROJECT_MEMORY_MAX_PAGE_LIMIT,
    );
    if (input.search?.includes("\0")) {
      return yield* new ProjectMemoryError({
        code: "invalid_markdown",
        message: "Search query must not contain NUL characters.",
        projectId: input.projectId,
      });
    }
    const cursor =
      input.cursor === undefined ? null : yield* decodeCursor(input.cursor, input.projectId);
    const rawSearch = (input.search ?? "").trim();
    const searchNeedle = normalizeSearchText(rawSearch);
    const unicodeSearchNeedle = normalizeUnicodeListSearchText(rawSearch);
    const hasNonAsciiSearch = rawSearch.length > 0 && /[^\x00-\x7f]/.test(rawSearch);

    return yield* Effect.gen(function* () {
      const state = yield* readStateOptional(environmentId, input.projectId);
      const counts = yield* readCountsAndFlags(
        environmentId,
        input.projectId,
        state?.lastClearedGeneration ?? null,
      );

      let matchingEntries: ProjectMemoryEntry[];
      let hitScanCap: boolean;
      let totalCount: number;

      if (hasNonAsciiSearch) {
        // SQLite's built-in lower() folds ASCII only; filter in JS with Unicode toLowerCase() before pagination.
        const candidateRows = yield* sql<EntryDbRow>`
          SELECT
            entry_id AS "entryId",
            project_id AS "projectId",
            category,
            status,
            title,
            body,
            tags_json AS "tagsJson",
            files_json AS "filesJson",
            source_json AS "sourceJson",
            pinned,
            pinned_at AS "pinnedAt",
            last_recalled_at AS "lastRecalledAt",
            supersedes_entry_id AS "supersedesEntryId",
            superseded_by_entry_id AS "supersededByEntryId",
            archive_reason AS "archiveReason",
            archived_at AS "archivedAt",
            cleared_generation AS "clearedGeneration",
            canonical_key AS "canonicalKey",
            revision,
            generation,
            created_at AS "createdAt",
            updated_at AS "updatedAt"
          FROM project_memory_entries
          WHERE environment_id = ${environmentId}
            AND project_id = ${input.projectId}
            ${statusFilter === "all" ? sql`` : sql`AND status = ${statusFilter}`}
            ${input.category === undefined ? sql`` : sql`AND category = ${input.category}`}
          ORDER BY updated_at DESC, revision DESC, entry_id DESC
        `;
        const allMatches = candidateRows
          .map(decodeDbEntry)
          .filter((entry) => matchesUnicodeListSearch(entry, unicodeSearchNeedle));
        totalCount = allMatches.length;
        const afterCursor =
          cursor === null
            ? allMatches
            : allMatches.filter((entry) => isAfterPaginationCursor(entry, cursor));
        hitScanCap = afterCursor.length > PROJECT_MEMORY_MAX_SCAN_ROWS;
        matchingEntries = afterCursor.slice(0, PROJECT_MEMORY_MAX_SCAN_ROWS);
      } else {
        const normalizedListFilesExpr = normalizedFilesEntryTextSql(sql, "fl");
        const searchPredicate =
          searchNeedle.length === 0
            ? sql``
            : sql`
                AND (
                  instr(lower(replace(replace(title, char(8217), ''''), char(8216), '''')), ${searchNeedle}) > 0
                  OR instr(lower(replace(replace(body, char(8217), ''''), char(8216), '''')), ${searchNeedle}) > 0
                  OR EXISTS (
                    SELECT 1 FROM json_each(tags_json) AS tg
                    WHERE instr(lower(replace(replace(tg.value, char(8217), ''''), char(8216), '''')), ${searchNeedle}) > 0
                  )
                  OR EXISTS (
                    SELECT 1 FROM json_each(files_json) AS fl
                    WHERE instr(${normalizedListFilesExpr}, ${searchNeedle}) > 0
                  )
                )
              `;

        const scanRows = yield* sql<EntryDbRow>`
          SELECT
            entry_id AS "entryId",
            project_id AS "projectId",
            category,
            status,
            title,
            body,
            tags_json AS "tagsJson",
            files_json AS "filesJson",
            source_json AS "sourceJson",
            pinned,
            pinned_at AS "pinnedAt",
            last_recalled_at AS "lastRecalledAt",
            supersedes_entry_id AS "supersedesEntryId",
            superseded_by_entry_id AS "supersededByEntryId",
            archive_reason AS "archiveReason",
            archived_at AS "archivedAt",
            cleared_generation AS "clearedGeneration",
            canonical_key AS "canonicalKey",
            revision,
            generation,
            created_at AS "createdAt",
            updated_at AS "updatedAt"
          FROM project_memory_entries
          WHERE environment_id = ${environmentId}
            AND project_id = ${input.projectId}
            ${statusFilter === "all" ? sql`` : sql`AND status = ${statusFilter}`}
            ${input.category === undefined ? sql`` : sql`AND category = ${input.category}`}
            ${searchPredicate}
            ${
              cursor === null
                ? sql``
                : sql`AND (
                    updated_at < ${cursor.updatedAt}
                    OR (updated_at = ${cursor.updatedAt} AND revision < ${cursor.revision})
                    OR (updated_at = ${cursor.updatedAt} AND revision = ${cursor.revision} AND entry_id < ${cursor.entryId})
                  )`
            }
          ORDER BY updated_at DESC, revision DESC, entry_id DESC
          LIMIT ${PROJECT_MEMORY_MAX_SCAN_ROWS + 1}
        `;

        hitScanCap = scanRows.length > PROJECT_MEMORY_MAX_SCAN_ROWS;
        matchingEntries = scanRows.slice(0, PROJECT_MEMORY_MAX_SCAN_ROWS).map(decodeDbEntry);

        if (cursor === null && !hitScanCap) {
          totalCount = matchingEntries.length;
        } else {
          const countRows = yield* sql<{ readonly total: number }>`
            SELECT COUNT(*) AS total
            FROM project_memory_entries
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              ${statusFilter === "all" ? sql`` : sql`AND status = ${statusFilter}`}
              ${input.category === undefined ? sql`` : sql`AND category = ${input.category}`}
              ${searchPredicate}
          `;
          totalCount = Number(countRows[0]?.total ?? 0);
        }
      }

      const pageEntries: ProjectMemoryEntry[] = [];
      let estimatedBytes = 512;
      let hitByteCap = false;
      for (const entry of matchingEntries) {
        if (pageEntries.length >= limit) break;
        const entryBytes = utf8ByteLength(encodeStoredEntryJson(entry)) + 2;
        if (
          pageEntries.length > 0 &&
          estimatedBytes + entryBytes > PROJECT_MEMORY_MAX_RESPONSE_BYTES
        ) {
          hitByteCap = true;
          break;
        }
        pageEntries.push(entry);
        estimatedBytes += entryBytes;
      }

      const hasMoreMatches = matchingEntries.length > pageEntries.length;
      const lastEntry = pageEntries.at(-1);
      const nextCursor =
        lastEntry !== undefined && (hasMoreMatches || hitScanCap)
          ? encodeCursor({
              updatedAt: lastEntry.updatedAt,
              revision: lastEntry.revision,
              entryId: lastEntry.id,
            })
          : null;

      return {
        projectId: input.projectId,
        mode: resolvedMode.mode,
        modeOrigin: resolvedMode.origin,
        revision: state?.revision ?? 0,
        generation: state?.generation ?? 0,
        entries: pageEntries,
        nextCursor,
        totalCount,
        activeCount: counts.activeCount,
        archivedCount: counts.archivedCount,
        categoryCounts: counts.categoryCounts,
        truncated: hitScanCap || hitByteCap,
        access: toAccessSummaryFromMode(resolvedMode.mode),
        updatedAt: state?.updatedAt ?? null,
      } satisfies ProjectMemoryListEntriesResult;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError(input.projectId, "Failed to list project memory entries.")),
    );
  });

  const decodeFrozenSnapshotRow = (row: FrozenSnapshotDbRow): ProjectMemoryFrozenSnapshot => ({
    environmentId: row.environmentId as EnvironmentId,
    projectId: ProjectId.make(row.projectId),
    threadId: row.threadId as ThreadId,
    ...(row.appProviderThreadId.length === 0
      ? {}
      : { appProviderThreadId: row.appProviderThreadId as ProviderThreadId }),
    providerInstanceId: row.providerInstanceId as ProviderInstanceId,
    revision: Number(row.revision),
    generation: Number(row.generation),
    deliveryState: row.deliveryState,
    entryCount: Number(row.entryCount),
    pinnedCount: Number(row.pinnedCount ?? 0),
    collapsedCount: Number(row.collapsedCount ?? 0),
    archivedCount: Number(row.archivedCount ?? 0),
    byteLength: Number(row.byteLength),
    renderedContent: row.renderedContent,
    deliveryNonce: row.deliveryNonce ?? null,
    contentInvalidated: Number(row.contentInvalidated ?? 0) === 1,
    frozenAt: row.frozenAt,
    lastDeliveredAt: row.lastDeliveredAt,
  });

  const readFrozenSnapshotRow = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly appProviderThreadId: ProviderThreadId;
    readonly providerInstanceId: ProviderInstanceId;
  }) {
    const rows = yield* sql<FrozenSnapshotDbRow>`
      SELECT
        environment_id AS "environmentId",
        project_id AS "projectId",
        thread_id AS "threadId",
        app_provider_thread_id AS "appProviderThreadId",
        provider_instance_id AS "providerInstanceId",
        native_thread_id AS "nativeThreadId",
        revision,
        generation,
        delivery_state AS "deliveryState",
        entry_count AS "entryCount",
        pinned_count AS "pinnedCount",
        collapsed_count AS "collapsedCount",
        archived_count AS "archivedCount",
        byte_length AS "byteLength",
        rendered_content AS "renderedContent",
        delivery_nonce AS "deliveryNonce",
        delivery_attempted AS "deliveryAttempted",
        content_invalidated AS "contentInvalidated",
        frozen_at AS "frozenAt",
        last_delivered_at AS "lastDeliveredAt"
      FROM project_memory_frozen_snapshots
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND thread_id = ${input.threadId}
        AND app_provider_thread_id = ${input.appProviderThreadId}
        AND provider_instance_id = ${input.providerInstanceId}
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const buildActiveSnapshotRenderInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly revision: number;
    readonly generation: number;
  }) {
    const entries = (yield* selectEntriesByStatus({
      environmentId: input.environmentId,
      projectId: input.projectId,
      status: "active",
      order: "lru",
    })) as ProjectMemoryActiveEntry[];
    const archivedRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM project_memory_entries
      WHERE environment_id = ${input.environmentId}
        AND project_id = ${input.projectId}
        AND status = 'archived'
    `;
    const archivedCount = Number(archivedRows[0]?.count ?? 0);
    const layout = ProjectMemoryMarkdown.layoutProjectMemorySnapshot({
      projectId: input.projectId,
      revision: input.revision,
      generation: input.generation,
      entries,
      archivedCount,
    });
    return {
      entryIds: layout.activeEntryIds.map((id) => ProjectMemoryEntryId.make(id)),
      entryCount: layout.activeEntryIds.length,
      pinnedCount: layout.pinnedCount,
      collapsedCount: layout.collapsedCount,
      archivedCount: layout.archivedCount,
      byteLength: layout.innerByteLength,
      renderedContent: layout.renderedContent,
    };
  });

  const hasActiveEntryInTx = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const rows = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit
      FROM project_memory_entries
      WHERE environment_id = ${environmentId}
        AND project_id = ${projectId}
        AND status = 'active'
      LIMIT 1
    `;
    return rows.length > 0;
  });

  const evaluateFrozenDeliveryAction = (input: {
    readonly existing: FrozenSnapshotDbRow | null;
    readonly currentGeneration: number;
    readonly nativeThreadId: string | null;
    readonly freshContext: boolean;
    readonly forceRedeliverIfAccepted: boolean;
    readonly hasActiveEntries: boolean;
  }) => {
    const { existing } = input;
    const action = nextDeliveryAction({
      existing:
        existing === null
          ? null
          : {
              revision: Number(existing.revision),
              generation: Number(existing.generation),
              deliveryState: existing.deliveryState,
              nativeThreadId: existing.nativeThreadId,
              entryCount: Number(existing.entryCount),
              renderedContent: existing.renderedContent,
              contentInvalidated: Number(existing.contentInvalidated ?? 0) === 1,
            },
      currentGeneration: input.currentGeneration,
      nativeThreadId: input.nativeThreadId,
      freshContext: input.freshContext,
      forceRedeliverIfAccepted: input.forceRedeliverIfAccepted,
      hasActiveEntries: input.hasActiveEntries,
    });
    if (action.kind === "rebuild" || existing === null) {
      return { kind: "freeze_latest" as const };
    }
    if (action.kind === "empty") {
      return { kind: "empty" as const, existing };
    }
    if (action.kind === "already_accepted") {
      return { kind: "already_accepted" as const, existing };
    }
    if (action.kind === "redeliver_existing") {
      return { kind: "redeliver_existing" as const, existing, nativeThreadChanged: false };
    }
    return { kind: "deliver_existing" as const, existing };
  };

  const getFrozenSnapshot: ProjectMemoryService["Service"]["getFrozenSnapshot"] = Effect.fn(
    "ProjectMemoryService.getFrozenSnapshot",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const resolvedMode = yield* readProjectMemoryMode(input.projectId);
    return yield* Effect.gen(function* () {
      const rows = yield* sql<FrozenSnapshotDbRow>`
        SELECT
          environment_id AS "environmentId",
          project_id AS "projectId",
          thread_id AS "threadId",
          app_provider_thread_id AS "appProviderThreadId",
          provider_instance_id AS "providerInstanceId",
          native_thread_id AS "nativeThreadId",
          revision,
          generation,
          delivery_state AS "deliveryState",
          entry_count AS "entryCount",
          pinned_count AS "pinnedCount",
          collapsed_count AS "collapsedCount",
          archived_count AS "archivedCount",
          byte_length AS "byteLength",
          rendered_content AS "renderedContent",
          delivery_nonce AS "deliveryNonce",
          delivery_attempted AS "deliveryAttempted",
          content_invalidated AS "contentInvalidated",
          frozen_at AS "frozenAt",
          last_delivered_at AS "lastDeliveredAt"
        FROM project_memory_frozen_snapshots
        WHERE environment_id = ${environmentId}
          AND project_id = ${input.projectId}
          AND thread_id = ${input.threadId}
          ${
            input.providerInstanceId === undefined
              ? sql``
              : sql`AND provider_instance_id = ${input.providerInstanceId}`
          }
          ${
            input.appProviderThreadId === undefined
              ? sql``
              : sql`AND app_provider_thread_id = ${input.appProviderThreadId}`
          }
        ORDER BY frozen_at DESC, updated_at DESC
        LIMIT 1
      `;
      const row = rows[0];
      const snapshot: ProjectMemoryFrozenSnapshot | null =
        row === undefined ? null : decodeFrozenSnapshotRow(row);
      return {
        projectId: input.projectId,
        threadId: input.threadId,
        mode: resolvedMode.mode,
        access: toAccessSummaryFromMode(resolvedMode.mode),
        snapshot,
      } satisfies ProjectMemoryGetFrozenSnapshotResult;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        mapStorageError(input.projectId, "Failed to read frozen project memory snapshot."),
      ),
    );
  });

  const peekDeliverySnapshot: ProjectMemoryService["Service"]["peekDeliverySnapshot"] = Effect.fn(
    "ProjectMemoryService.peekDeliverySnapshot",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const nativeThreadId = input.nativeThreadId ?? null;
    return yield* Effect.gen(function* () {
      const state = yield* readStateOptional(environmentId, input.projectId);
      const currentRevision = state?.revision ?? 0;
      const currentGeneration = state?.generation ?? 0;
      const existing = yield* readFrozenSnapshotRow({
        environmentId,
        projectId: input.projectId,
        threadId: input.threadId,
        appProviderThreadId: input.appProviderThreadId,
        providerInstanceId: input.providerInstanceId,
      });
      const hasActiveEntries =
        existing !== null && Number(existing.entryCount) === 0
          ? yield* hasActiveEntryInTx(environmentId, input.projectId)
          : false;
      const action = evaluateFrozenDeliveryAction({
        existing,
        currentGeneration,
        nativeThreadId,
        freshContext: input.freshContext === true,
        forceRedeliverIfAccepted: input.forceRedeliverIfAccepted === true,
        hasActiveEntries,
      });
      if (action.kind === "empty") {
        return {
          snapshot: decodeFrozenSnapshotRow(action.existing),
          shouldDeliver: false,
        } satisfies ProjectMemoryPeekDeliveryResult;
      }
      if (action.kind === "already_accepted") {
        return {
          snapshot: decodeFrozenSnapshotRow(action.existing),
          shouldDeliver: false,
        } satisfies ProjectMemoryPeekDeliveryResult;
      }
      if (action.kind === "deliver_existing" || action.kind === "redeliver_existing") {
        return {
          snapshot: decodeFrozenSnapshotRow(action.existing),
          shouldDeliver: true,
        } satisfies ProjectMemoryPeekDeliveryResult;
      }
      const rendered = yield* buildActiveSnapshotRenderInTx({
        environmentId,
        projectId: input.projectId,
        revision: currentRevision,
        generation: currentGeneration,
      });
      if (rendered.renderedContent.length === 0) {
        return {
          snapshot: null,
          shouldDeliver: false,
        } satisfies ProjectMemoryPeekDeliveryResult;
      }
      return {
        snapshot: {
          environmentId,
          projectId: input.projectId,
          threadId: input.threadId,
          appProviderThreadId: input.appProviderThreadId,
          providerInstanceId: input.providerInstanceId,
          revision: currentRevision,
          generation: currentGeneration,
          deliveryState: "pending",
          entryCount: rendered.entryCount,
          pinnedCount: rendered.pinnedCount,
          collapsedCount: rendered.collapsedCount,
          archivedCount: rendered.archivedCount,
          byteLength: rendered.byteLength,
          renderedContent: rendered.renderedContent,
          frozenAt: now,
          lastDeliveredAt: existing?.lastDeliveredAt ?? null,
        },
        shouldDeliver: true,
      } satisfies ProjectMemoryPeekDeliveryResult;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        mapStorageError(input.projectId, "Failed to inspect frozen project memory delivery state."),
      ),
    );
  });

  const prepareDeliverySnapshot: ProjectMemoryService["Service"]["prepareDeliverySnapshot"] =
    Effect.fn("ProjectMemoryService.prepareDeliverySnapshot")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;
      const nativeThreadId = input.nativeThreadId ?? null;
      const markInFlight = input.markInFlight !== false;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const guestSharedInTx = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
            if (guestSharedInTx) {
              return {
                snapshot: null,
                shouldDeliver: false,
                previousDeliveryState: null,
              } satisfies ProjectMemoryPrepareDeliveryResult;
            }
            const state = yield* readStateOptional(environmentId, input.projectId);
            const currentRevision = state?.revision ?? 0;
            const currentGeneration = state?.generation ?? 0;
            const existing = yield* readFrozenSnapshotRow({
              environmentId,
              projectId: input.projectId,
              threadId: input.threadId,
              appProviderThreadId: input.appProviderThreadId,
              providerInstanceId: input.providerInstanceId,
            });
            const previousDeliveryState = existing?.deliveryState ?? null;
            const previousDeliveryNonce = existing?.deliveryNonce ?? null;
            const hasActiveEntries =
              existing !== null && Number(existing.entryCount) === 0
                ? yield* hasActiveEntryInTx(environmentId, input.projectId)
                : false;
            const action = evaluateFrozenDeliveryAction({
              existing,
              currentGeneration,
              nativeThreadId,
              freshContext: input.freshContext === true,
              forceRedeliverIfAccepted: input.forceRedeliverIfAccepted === true,
              hasActiveEntries,
            });

            if (action.kind === "empty") {
              return {
                snapshot: decodeFrozenSnapshotRow(action.existing),
                shouldDeliver: false,
                previousDeliveryState,
                previousDeliveryNonce,
              } satisfies ProjectMemoryPrepareDeliveryResult;
            }

            if (action.kind === "already_accepted") {
              if (nativeThreadId !== null && action.existing.nativeThreadId === null) {
                yield* sql`
                  UPDATE project_memory_frozen_snapshots
                  SET native_thread_id = ${nativeThreadId}, updated_at = ${now}
                  WHERE environment_id = ${environmentId}
                    AND project_id = ${input.projectId}
                    AND thread_id = ${input.threadId}
                    AND app_provider_thread_id = ${input.appProviderThreadId}
                    AND provider_instance_id = ${input.providerInstanceId}
                `;
              }
              return {
                snapshot: decodeFrozenSnapshotRow(action.existing),
                shouldDeliver: false,
                previousDeliveryState,
                previousDeliveryNonce,
              } satisfies ProjectMemoryPrepareDeliveryResult;
            }

            if (action.kind === "redeliver_existing" || action.kind === "deliver_existing") {
              const targetState: ProjectMemoryDeliveryState = markInFlight
                ? "pending"
                : action.kind === "redeliver_existing" && input.forceRedeliverIfAccepted === true
                  ? "redeliverable-after-compaction"
                  : action.existing.deliveryState;
              const existingNonce = action.existing.deliveryNonce ?? null;
              const nextNativeThreadId = nativeThreadId ?? action.existing.nativeThreadId;
              const nativeThreadChanged =
                nativeThreadId !== null &&
                action.existing.nativeThreadId !== null &&
                nativeThreadId !== action.existing.nativeThreadId;
              const preservePendingNonce =
                action.existing.deliveryState === "pending" &&
                !nativeThreadChanged &&
                existingNonce !== null &&
                existingNonce.length > 0;
              const nextNonce: string | null = markInFlight
                ? preservePendingNonce
                  ? existingNonce
                  : `pmn_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`
                : existingNonce;
              const existingDeliveryAttempted = Number(action.existing.deliveryAttempted ?? 1);
              const nextDeliveryAttempted = markInFlight ? 1 : existingDeliveryAttempted;
              if (
                targetState !== action.existing.deliveryState ||
                nextNativeThreadId !== action.existing.nativeThreadId ||
                nextNonce !== (action.existing.deliveryNonce ?? null) ||
                nextDeliveryAttempted !== existingDeliveryAttempted
              ) {
                yield* sql`
                  UPDATE project_memory_frozen_snapshots
                  SET
                    delivery_state = ${targetState},
                    delivery_nonce = ${nextNonce},
                    delivery_attempted = ${nextDeliveryAttempted},
                    native_thread_id = ${nextNativeThreadId},
                    updated_at = ${now}
                  WHERE environment_id = ${environmentId}
                    AND project_id = ${input.projectId}
                    AND thread_id = ${input.threadId}
                    AND app_provider_thread_id = ${input.appProviderThreadId}
                    AND provider_instance_id = ${input.providerInstanceId}
                `;
              }
              if (markInFlight && action.existing.renderedContent.length > 0) {
                yield* recordThreadExposureInTx(sql, {
                  environmentId,
                  threadId: input.threadId,
                  domain: "project",
                  exposedAt: now,
                });
              }
              return {
                snapshot: {
                  ...decodeFrozenSnapshotRow(action.existing),
                  deliveryState: targetState,
                  deliveryNonce: nextNonce,
                },
                shouldDeliver: true,
                previousDeliveryState,
                previousDeliveryNonce,
              } satisfies ProjectMemoryPrepareDeliveryResult;
            }

            const rendered = yield* buildActiveSnapshotRenderInTx({
              environmentId,
              projectId: input.projectId,
              revision: currentRevision,
              generation: currentGeneration,
            });
            if (rendered.renderedContent.length === 0) {
              if (existing !== null && existing.deliveryState !== "dropped") {
                yield* sql`
                  UPDATE project_memory_frozen_snapshots
                  SET delivery_state = 'dropped', delivery_nonce = NULL, updated_at = ${now}
                  WHERE environment_id = ${environmentId}
                    AND project_id = ${input.projectId}
                    AND thread_id = ${input.threadId}
                    AND app_provider_thread_id = ${input.appProviderThreadId}
                    AND provider_instance_id = ${input.providerInstanceId}
                `;
              }
              return {
                snapshot: null,
                shouldDeliver: false,
                previousDeliveryState,
                previousDeliveryNonce,
              } satisfies ProjectMemoryPrepareDeliveryResult;
            }

            const preservedLastDeliveredAt = existing?.lastDeliveredAt ?? null;
            const deliveryAttempted = markInFlight ? 1 : 0;
            const deliveryNonce = markInFlight
              ? `pmn_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`
              : null;
            yield* sql`
              INSERT INTO project_memory_frozen_snapshots (
                environment_id,
                project_id,
                thread_id,
                app_provider_thread_id,
                provider_instance_id,
                native_thread_id,
                revision,
                generation,
                delivery_state,
                entry_ids_json,
                entry_count,
                pinned_count,
                collapsed_count,
                archived_count,
                byte_length,
                rendered_content,
                delivery_nonce,
                delivery_attempted,
                content_invalidated,
                frozen_at,
                last_delivered_at,
                updated_at
              )
              VALUES (
                ${environmentId},
                ${input.projectId},
                ${input.threadId},
                ${input.appProviderThreadId},
                ${input.providerInstanceId},
                ${nativeThreadId},
                ${currentRevision},
                ${currentGeneration},
                'pending',
                ${encodeStoredStringArray(rendered.entryIds)},
                ${rendered.entryCount},
                ${rendered.pinnedCount},
                ${rendered.collapsedCount},
                ${rendered.archivedCount},
                ${rendered.byteLength},
                ${rendered.renderedContent},
                ${deliveryNonce},
                ${deliveryAttempted},
                0,
                ${now},
                ${preservedLastDeliveredAt},
                ${now}
              )
              ON CONFLICT (environment_id, project_id, thread_id, app_provider_thread_id, provider_instance_id)
              DO UPDATE SET
                native_thread_id = excluded.native_thread_id,
                revision = excluded.revision,
                generation = excluded.generation,
                delivery_state = 'pending',
                entry_ids_json = excluded.entry_ids_json,
                entry_count = excluded.entry_count,
                pinned_count = excluded.pinned_count,
                collapsed_count = excluded.collapsed_count,
                archived_count = excluded.archived_count,
                byte_length = excluded.byte_length,
                rendered_content = excluded.rendered_content,
                delivery_nonce = excluded.delivery_nonce,
                delivery_attempted = excluded.delivery_attempted,
                content_invalidated = 0,
                frozen_at = excluded.frozen_at,
                last_delivered_at = excluded.last_delivered_at,
                updated_at = excluded.updated_at
            `;
            if (markInFlight) {
              yield* recordThreadExposureInTx(sql, {
                environmentId,
                threadId: input.threadId,
                domain: "project",
                exposedAt: now,
              });
            }

            return {
              snapshot: {
                environmentId,
                projectId: input.projectId,
                threadId: input.threadId,
                appProviderThreadId: input.appProviderThreadId,
                providerInstanceId: input.providerInstanceId,
                revision: currentRevision,
                generation: currentGeneration,
                deliveryState: "pending",
                entryCount: rendered.entryCount,
                pinnedCount: rendered.pinnedCount,
                collapsedCount: rendered.collapsedCount,
                archivedCount: rendered.archivedCount,
                byteLength: rendered.byteLength,
                renderedContent: rendered.renderedContent,
                deliveryNonce,
                contentInvalidated: false,
                frozenAt: now,
                lastDeliveredAt: preservedLastDeliveredAt,
              },
              shouldDeliver: true,
              previousDeliveryState: null,
              previousDeliveryNonce,
            } satisfies ProjectMemoryPrepareDeliveryResult;
          }),
        )
        .pipe(
          Effect.mapError(
            mapStorageError(input.projectId, "Failed to freeze project memory snapshot."),
          ),
        );
    });

  const markFrozenSnapshotDeliveryState: ProjectMemoryService["Service"]["markFrozenSnapshotDeliveryState"] =
    Effect.fn("ProjectMemoryService.markFrozenSnapshotDeliveryState")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;
      if (input.onlyIfCurrentStateIn !== undefined && input.onlyIfCurrentStateIn.length === 0) {
        return false;
      }
      // CE-2 Guard: accepting an in-flight delivery strictly requires a matching non-empty nonce CAS.
      if (
        input.deliveryState === "accepted" &&
        (input.expectedDeliveryNonce === undefined ||
          input.expectedDeliveryNonce === null ||
          input.expectedDeliveryNonce.length === 0)
      ) {
        return false;
      }
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly updated: number }>`
              UPDATE project_memory_frozen_snapshots
              SET
                delivery_state = ${input.deliveryState},
                delivery_attempted = ${input.deliveryState === "accepted" ? 1 : sql`delivery_attempted`},
                last_delivered_at = ${
                  input.deliveryState === "accepted" ? now : sql`last_delivered_at`
                },
                native_thread_id = ${
                  input.nativeThreadId === undefined || input.nativeThreadId === null
                    ? sql`native_thread_id`
                    : input.nativeThreadId
                },
                updated_at = ${now}
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND thread_id = ${input.threadId}
                AND app_provider_thread_id = ${input.appProviderThreadId}
                AND provider_instance_id = ${input.providerInstanceId}
                ${
                  input.expectedRevision === undefined
                    ? sql``
                    : sql`AND revision = ${input.expectedRevision}`
                }
                ${
                  input.expectedGeneration === undefined
                    ? sql``
                    : sql`AND generation = ${input.expectedGeneration}`
                }
                ${
                  input.expectedDeliveryNonce === undefined || input.expectedDeliveryNonce === null
                    ? sql``
                    : sql`AND delivery_nonce = ${input.expectedDeliveryNonce} AND content_invalidated = 0`
                }
                ${input.deliveryState === "accepted" ? sql`AND content_invalidated = 0` : sql``}
                ${
                  input.onlyIfCurrentStateIn === undefined
                    ? sql``
                    : sql`AND ${sql.in("delivery_state", input.onlyIfCurrentStateIn)}`
                }
              RETURNING 1 AS updated
            `;
            return rows.length > 0;
          }),
        )
        .pipe(
          Effect.mapError(
            mapStorageError(
              input.projectId,
              "Failed to update frozen project memory delivery state.",
            ),
          ),
        );
    });

  const markFrozenSnapshotsCompacted: ProjectMemoryService["Service"]["markFrozenSnapshotsCompacted"] =
    Effect.fn("ProjectMemoryService.markFrozenSnapshotsCompacted")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const state = yield* readStateOptional(environmentId, input.projectId);
            const currentGeneration = state?.generation ?? 0;
            const rows = yield* sql<{ readonly updated: number }>`
              UPDATE project_memory_frozen_snapshots
              SET
                delivery_state = 'redeliverable-after-compaction',
                updated_at = ${now}
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND thread_id = ${input.threadId}
                AND app_provider_thread_id = ${input.appProviderThreadId}
                AND provider_instance_id = ${input.providerInstanceId}
                AND generation = ${currentGeneration}
                AND byte_length > 0
                AND (
                  delivery_state = 'accepted'
                  OR (delivery_state = 'pending' AND delivery_attempted = 1)
                )
              RETURNING 1 AS updated
            `;
            return rows.length > 0;
          }),
        )
        .pipe(
          Effect.mapError(
            mapStorageError(
              input.projectId,
              "Failed to mark frozen project memory snapshot for compaction redelivery.",
            ),
          ),
        );
    });

  const resetFrozenSnapshotForClear: ProjectMemoryService["Service"]["resetFrozenSnapshotForClear"] =
    Effect.fn("ProjectMemoryService.resetFrozenSnapshotForClear")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly updated: number }>`
              UPDATE project_memory_frozen_snapshots
              SET
                delivery_state = 'dropped',
                revision = 0,
                generation = 0,
                delivery_nonce = NULL,
                content_invalidated = 1,
                rendered_content = '',
                entry_count = 0,
                byte_length = 0,
                updated_at = ${now}
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND thread_id = ${input.threadId}
                AND app_provider_thread_id = ${input.appProviderThreadId}
                AND provider_instance_id = ${input.providerInstanceId}
              RETURNING 1 AS updated
            `;
            return rows.length > 0;
          }),
        )
        .pipe(
          Effect.mapError(
            mapStorageError(
              input.projectId,
              "Failed to reset frozen project memory snapshot on clear.",
            ),
          ),
        );
    });

  const renderActiveSnapshot: ProjectMemoryService["Service"]["renderActiveSnapshot"] = Effect.fn(
    "ProjectMemoryService.renderActiveSnapshot",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    return yield* Effect.gen(function* () {
      const state = yield* readStateOptional(environmentId, input.projectId);
      const revision = state?.revision ?? 0;
      const generation = state?.generation ?? 0;
      const rendered = yield* buildActiveSnapshotRenderInTx({
        environmentId,
        projectId: input.projectId,
        revision,
        generation,
      });
      return {
        projectId: input.projectId,
        revision,
        generation,
        entryIds: rendered.entryIds,
        entryCount: rendered.entryCount,
        byteLength: rendered.byteLength,
        renderedContent: rendered.renderedContent,
      } satisfies ProjectMemoryActiveSnapshotRender;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        mapStorageError(input.projectId, "Failed to render active project memory snapshot."),
      ),
    );
  });

  const setMode: ProjectMemoryService["Service"]["setMode"] = Effect.fn(
    "ProjectMemoryService.setMode",
  )(function* (input) {
    const updated = yield* serverSettings
      .updateProjectMemoryMode(input.projectId, input.mode)
      .pipe(
        Effect.mapError(mapStorageError(input.projectId, "Failed to update project memory mode.")),
      );
    const resolved = resolveProjectMemoryMode(updated, input.projectId);
    yield* notifyRevisionChanged({
      projectId: input.projectId,
      reason: "mode",
    });
    return {
      projectId: input.projectId,
      mode: resolved.mode,
      modeOrigin: resolved.origin,
      explicitOff: resolved.explicitOff,
    } satisfies ProjectMemorySetModeResult;
  });

  const applyEntriesBatchInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly state: StateRow;
    readonly validatedEntries: ReadonlyArray<
      Effect.Success<ReturnType<typeof validateNormalizedDraft>>
    >;
    readonly receipt?: ProjectMemoryReceiptRef | undefined;
    readonly consumedNoteIds?: ReadonlyArray<string> | undefined;
    readonly now: string;
  }) {
    const nextRevision = input.state.revision + 1;
    const insertedEntries: ProjectMemoryActiveEntry[] = [];
    const protectedIds = new Set<string>();

    for (const entry of input.validatedEntries) {
      const created = yield* insertActiveEntryInTx({
        environmentId: input.environmentId,
        projectId: input.projectId,
        entry,
        revision: nextRevision,
        generation: input.state.generation,
        now: input.now,
      });
      insertedEntries.push(created);
      protectedIds.add(created.id);

      if (entry.supersedesEntryId !== null) {
        yield* sql`
          UPDATE project_memory_entries
          SET
            status = 'archived',
            pinned = 0,
            pinned_at = NULL,
            archive_reason = 'superseded',
            superseded_by_entry_id = ${created.id},
            archived_at = ${input.now},
            updated_at = ${input.now},
            revision = ${nextRevision}
          WHERE environment_id = ${input.environmentId}
            AND project_id = ${input.projectId}
            AND entry_id = ${entry.supersedesEntryId}
            AND status = 'active'
        `;
        protectedIds.add(entry.supersedesEntryId);
      }
    }

    const budgetOutcome = yield* enforceActiveAndArchiveBudgetsInTx({
      environmentId: input.environmentId,
      projectId: input.projectId,
      revision: nextRevision,
      generation: input.state.generation,
      now: input.now,
      protectedIds,
    });

    const demotedSet = new Set(budgetOutcome.demotedPinnedIds);
    const survivingInserted = insertedEntries
      .filter((entry) => budgetOutcome.remainingActiveIds.has(entry.id))
      .map((entry) => {
        if (!demotedSet.has(entry.id)) return entry;
        const { pinnedAt: _clearedPinnedAt, ...withoutPinnedAt } = entry;
        return { ...withoutPinnedAt, pinned: false };
      });

    yield* markNotesConsumedInTx({
      environmentId: input.environmentId,
      projectId: input.projectId,
      noteIds: input.consumedNoteIds,
      runId: input.receipt?.runId,
      now: input.now,
    });

    if (input.receipt !== undefined) {
      yield* insertReceiptInTx({
        environmentId: input.environmentId,
        projectId: input.projectId,
        receipt: input.receipt,
        entryIds: survivingInserted.map((entry) => entry.id),
        resultRevision: nextRevision,
        resultGeneration: input.state.generation,
        now: input.now,
      });
    }

    yield* sql`
      UPDATE project_memory_state
      SET revision = ${nextRevision}, updated_at = ${input.now}
      WHERE environment_id = ${input.environmentId} AND project_id = ${input.projectId}
    `;

    return {
      entries: survivingInserted,
      revision: nextRevision,
      generation: input.state.generation,
      evictedEntryIds: budgetOutcome.evictedEntryIds,
    };
  });

  const addBatch: ProjectMemoryService["Service"]["addBatch"] = Effect.fn(
    "ProjectMemoryService.addBatch",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    yield* assertAutoCaptureModeIfNeeded(input.projectId, input.entries);

    const validatedEntries = yield* Effect.forEach(input.entries, (draft) =>
      validateNormalizedDraft(input.projectId, draft, now),
    );

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);

          if (input.receipt !== undefined) {
            const existingReceipt = yield* readReceiptInTx(
              environmentId,
              input.projectId,
              input.receipt.runId,
              input.receipt.operation,
            );
            if (existingReceipt !== null) {
              const existingEntries = yield* fetchEntriesByIds(
                environmentId,
                input.projectId,
                existingReceipt.entryIds,
              );
              return {
                entries: existingEntries,
                revision: state.revision,
                generation: state.generation,
                evictedEntryIds: [],
                deduplicated: true,
              } satisfies ProjectMemoryAddBatchResult;
            }
          }

          yield* checkCas(state, input.projectId, input.expectedRevision, input.expectedGeneration);

          if (validatedEntries.length === 0 && (input.consumedNoteIds?.length ?? 0) === 0) {
            if (input.receipt !== undefined) {
              yield* insertReceiptInTx({
                environmentId,
                projectId: input.projectId,
                receipt: input.receipt,
                entryIds: [],
                resultRevision: state.revision,
                resultGeneration: state.generation,
                now,
              });
            }
            return {
              entries: [],
              revision: state.revision,
              generation: state.generation,
              evictedEntryIds: [],
              deduplicated: false,
            } satisfies ProjectMemoryAddBatchResult;
          }

          const applied = yield* applyEntriesBatchInTx({
            environmentId,
            projectId: input.projectId,
            state,
            validatedEntries,
            receipt: input.receipt,
            consumedNoteIds: input.consumedNoteIds,
            now,
          });

          return {
            ...applied,
            deduplicated: false,
          } satisfies ProjectMemoryAddBatchResult;
        }),
      )
      .pipe(
        Effect.mapError(mapStorageError(input.projectId, "Failed to add project memory entries.")),
        Effect.tap((result) =>
          !result.deduplicated && result.entries.length > 0
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "add",
                updatedAt: now,
              })
            : Effect.void,
        ),
      );
  });

  const commitCapture: ProjectMemoryService["Service"]["commitCapture"] = Effect.fn(
    "ProjectMemoryService.commitCapture",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const { mode } = yield* readProjectMemoryMode(input.projectId);
    const validatedEntries = yield* Effect.forEach(input.entries, (draft) =>
      validateNormalizedDraft(input.projectId, draft, now),
    );
    const receiptRef: ProjectMemoryReceiptRef = {
      runId: input.runId,
      operation: "capture",
      threadId: input.threadId,
    };

    const updateQueueTaskInTx = (
      status: "completed" | "skipped" | "cancelled",
      lastError: string | null,
    ) => sql`
      UPDATE project_memory_capture_queue
      SET
        status = ${status},
        completed_at = COALESCE(completed_at, ${now}),
        updated_at = ${now},
        last_error = ${lastError}
      WHERE environment_id = ${environmentId}
        AND task_id = ${input.taskId}
        AND status IN ('pending', 'running')
        ${input.expectedTaskAttempts === undefined ? sql`` : sql`AND attempts = ${input.expectedTaskAttempts}`}
    `;

    const cancelRunNotesInTx = (noteIds?: ReadonlyArray<string>) =>
      noteIds !== undefined && noteIds.length > 0
        ? sql`
            UPDATE project_memory_notes
            SET status = 'cancelled', updated_at = ${now}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND status = 'pending'
              AND ${sql.in("note_id", noteIds)}
          `
        : sql`
            UPDATE project_memory_notes
            SET status = 'cancelled', updated_at = ${now}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND thread_id = ${input.threadId}
              AND run_id = ${input.runId}
              AND status = 'pending'
          `;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* readStateOptional(environmentId, input.projectId);
          const existingReceipt = yield* readReceiptInTx(
            environmentId,
            input.projectId,
            input.runId,
            "capture",
          );
          if (existingReceipt !== null) {
            const existingEntries = yield* fetchEntriesByIds(
              environmentId,
              input.projectId,
              existingReceipt.entryIds,
            );
            const queueStatus =
              existingReceipt.status === "applied"
                ? ("completed" as const)
                : existingReceipt.status === "reverted"
                  ? ("cancelled" as const)
                  : ("skipped" as const);
            yield* updateQueueTaskInTx(queueStatus, null);
            if (existingReceipt.status === "applied") {
              yield* markNotesConsumedInTx({
                environmentId,
                projectId: input.projectId,
                noteIds: input.consumedNoteIds,
                runId: input.runId,
                now,
              });
            }
            return {
              outcome:
                existingReceipt.status === "applied" ? "deduplicated" : existingReceipt.status,
              entries: existingEntries,
              revision: state?.revision ?? existingReceipt.resultRevision,
              generation: state?.generation ?? existingReceipt.resultGeneration,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          if (input.expectedTaskAttempts !== undefined) {
            const queueRows = yield* sql<{
              readonly status: string;
              readonly attempts: number;
            }>`
              SELECT status, attempts
              FROM project_memory_capture_queue
              WHERE environment_id = ${environmentId} AND task_id = ${input.taskId}
              LIMIT 1
            `;
            const queueRow = queueRows[0];
            if (
              queueRow === undefined ||
              queueRow.status !== "running" ||
              Number(queueRow.attempts) !== input.expectedTaskAttempts
            ) {
              return {
                outcome: "cancelled",
                entries: [],
                revision: state?.revision ?? 0,
                generation: state?.generation ?? 0,
                evictedEntryIds: [],
              } satisfies ProjectMemoryCommitCaptureResult;
            }
          }

          const threadRows = yield* sql<{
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
            threadRow.projectId !== input.projectId ||
            isThreadPayloadIsolated(threadRow.payloadJson)
          ) {
            yield* cancelRunNotesInTx();
            yield* updateQueueTaskInTx(
              "cancelled",
              threadRow === undefined || threadRow.deletedAt !== null
                ? "Source thread was deleted before commit."
                : threadRow.projectId !== input.projectId
                  ? "Source thread project attribution changed before commit."
                  : "Source thread became isolated before commit.",
            );
            return {
              outcome: "cancelled",
              entries: [],
              revision: state?.revision ?? 0,
              generation: state?.generation ?? 0,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          const runRows = yield* sql<{ readonly status: string }>`
            SELECT status
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${input.runId} AND thread_id = ${input.threadId}
            LIMIT 1
          `;
          const runRow = runRows[0];
          if (runRow === undefined || runRow.status === "rolled_back") {
            yield* revertRolledBackRunsInTx(sql, {
              threadId: input.threadId,
              runIds: [input.runId],
              now,
            });
            const liveState = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
            const postRevertReceipt = yield* readReceiptInTx(
              environmentId,
              input.projectId,
              input.runId,
              "capture",
            );
            if (postRevertReceipt === null) {
              yield* insertReceiptInTx({
                environmentId,
                projectId: input.projectId,
                receipt: receiptRef,
                entryIds: [],
                resultRevision: liveState.revision,
                resultGeneration: liveState.generation,
                status: "reverted",
                now,
              });
            }
            yield* updateQueueTaskInTx("cancelled", "Source run was rolled back before commit.");
            return {
              outcome: "reverted",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          if (runRow.status !== "completed") {
            const liveState = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
            yield* insertReceiptInTx({
              environmentId,
              projectId: input.projectId,
              receipt: receiptRef,
              entryIds: [],
              resultRevision: liveState.revision,
              resultGeneration: liveState.generation,
              status: "skipped",
              now,
            });
            yield* updateQueueTaskInTx("skipped", `Source run status is '${runRow.status}'.`);
            return {
              outcome: "skipped",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          if (mode !== "auto") {
            yield* updateQueueTaskInTx(
              "skipped",
              `Project memory mode changed to '${mode}' before commit.`,
            );
            return {
              outcome: "skipped",
              entries: [],
              revision: state?.revision ?? 0,
              generation: state?.generation ?? 0,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          const liveState = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
          if (liveState.generation !== input.expectedGeneration) {
            if (input.consumedNoteIds !== undefined && input.consumedNoteIds.length > 0) {
              yield* cancelRunNotesInTx(input.consumedNoteIds);
            }
            yield* insertReceiptInTx({
              environmentId,
              projectId: input.projectId,
              receipt: receiptRef,
              entryIds: [],
              resultRevision: liveState.revision,
              resultGeneration: liveState.generation,
              status: "skipped",
              now,
            });
            yield* updateQueueTaskInTx(
              "skipped",
              "Invalidated by project memory generation change.",
            );
            return {
              outcome: "generation_conflict",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          // Check immutable run origin & rollback_pending gate BEFORE revision CAS so a concurrent
          // write during a pending rollback defers cleanly without burning worker retry attempts.
          const originRows = yield* sql<{
            readonly startRevision: number;
            readonly startGeneration: number;
            readonly rollbackPending: number;
          }>`
            SELECT
              start_revision AS "startRevision",
              start_generation AS "startGeneration",
              rollback_pending AS "rollbackPending"
            FROM project_memory_capture_origins
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND run_id = ${input.runId}
            LIMIT 1
          `;
          const origin = originRows[0];
          if (origin !== undefined && Number(origin.rollbackPending) === 1) {
            // Re-queue without consuming a retry attempt so an aborted rollback can still commit cleanly.
            const deferredUntil = DateTime.formatIso(
              DateTime.add(yield* DateTime.now, { seconds: 1 }),
            );
            yield* sql`
              UPDATE project_memory_capture_queue
              SET
                status = 'pending',
                attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
                claimed_at = NULL,
                next_attempt_at = ${deferredUntil},
                last_error = 'Deferred while source run has a pending rollback.',
                updated_at = ${now}
              WHERE environment_id = ${environmentId}
                AND task_id = ${input.taskId}
                ${input.expectedTaskAttempts === undefined ? sql`` : sql`AND attempts = ${input.expectedTaskAttempts}`}
                AND status = 'running'
            `;
            return {
              outcome: "rollback_pending",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          yield* checkCas(
            liveState,
            input.projectId,
            input.expectedRevision,
            input.expectedGeneration,
          );

          // Conservative fallback (originRev = 0) when pre-upgrade runs have no recorded origin row.
          const originRev = origin === undefined ? 0 : Number(origin.startRevision);
          const originGen =
            origin === undefined ? input.expectedGeneration : Number(origin.startGeneration);
          if (originGen !== liveState.generation) {
            yield* insertReceiptInTx({
              environmentId,
              projectId: input.projectId,
              receipt: receiptRef,
              entryIds: [],
              resultRevision: liveState.revision,
              resultGeneration: liveState.generation,
              status: "skipped",
              now,
            });
            yield* updateQueueTaskInTx(
              "skipped",
              "Invalidated by project memory generation change.",
            );
            return {
              outcome: "generation_conflict",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          // Three-tier hybrid anti-zombie gate against stale tombstones (deleted_at_revision > originRev)
          const staleTombstones = yield* sql<{
            readonly deletedEntryId: string;
            readonly deletedCategory: ProjectMemoryCategory;
            readonly factKey: string | null;
            readonly contentHash: string | null;
            readonly deletedFilesJson: string;
            readonly deletedSourceRunId: string | null;
            readonly deletedByThreadId: string | null;
            readonly deletedByRunId: string | null;
            readonly deletedAtRevision: number;
            readonly replacementEntryId: string | null;
          }>`
            SELECT
              deleted_entry_id AS "deletedEntryId",
              deleted_category AS "deletedCategory",
              fact_key AS "factKey",
              content_hash AS "contentHash",
              deleted_files_json AS "deletedFilesJson",
              deleted_source_run_id AS "deletedSourceRunId",
              deleted_by_thread_id AS "deletedByThreadId",
              deleted_by_run_id AS "deletedByRunId",
              deleted_at_revision AS "deletedAtRevision",
              replacement_entry_id AS "replacementEntryId"
            FROM project_memory_tombstones
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND deleted_at_generation = ${liveState.generation}
              AND deleted_at_revision > ${originRev}
              AND delete_run_reverted_at IS NULL
          `;

          // Tier 1: Same-thread later-run deletion -> hard barrier blocks entire stale capture (defeats paraphrases)
          const hasSameThreadLaterDelete = staleTombstones.some(
            (tb) => tb.deletedByThreadId === input.threadId && tb.deletedByRunId !== input.runId,
          );
          if (hasSameThreadLaterDelete) {
            yield* insertReceiptInTx({
              environmentId,
              projectId: input.projectId,
              receipt: receiptRef,
              entryIds: [],
              resultRevision: liveState.revision,
              resultGeneration: liveState.generation,
              status: "skipped",
              now,
            });
            yield* updateQueueTaskInTx(
              "skipped",
              "Blocked by same-thread later agent deletion barrier.",
            );
            return {
              outcome: "skipped",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          // Load active agent_replace IDs & tombstoned IDs to prevent stale capture supersession/resurrection
          const protectedReplaceRows = yield* sql<{
            readonly entryId: string;
            readonly revision: number;
          }>`
            SELECT entry_id AS "entryId", revision
            FROM project_memory_entries
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND status = 'active'
              AND (source_kind = 'agent_replace' OR revision > ${originRev})
          `;
          const protectedSupersedeIds = new Set(protectedReplaceRows.map((row) => row.entryId));
          const allHistoricalTombstonedIds = new Set(
            (yield* sql<{ readonly entryId: string }>`
              SELECT deleted_entry_id AS "entryId"
              FROM project_memory_tombstones
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
            `).map((row) => row.entryId),
          );
          const parsedTombstoneFiles = staleTombstones.map((tb) => ({
            tb,
            filePaths: new Set(
              decodeStoredFiles(tb.deletedFilesJson).map((file) =>
                normalizeMemoryRelativePath(file.relativePath),
              ),
            ),
          }));

          const survivingEntries = validatedEntries.filter((draft) => {
            // Never claim any historically deleted entry ID or supersede protected/deleted entries
            if (allHistoricalTombstonedIds.has(draft.entryId)) return false;
            if (
              draft.supersedesEntryId !== null &&
              (protectedSupersedeIds.has(draft.supersedesEntryId) ||
                allHistoricalTombstonedIds.has(draft.supersedesEntryId))
            ) {
              return false;
            }
            const draftFilePaths = new Set(
              draft.files.map((file) => normalizeMemoryRelativePath(file.relativePath)),
            );
            for (const { tb, filePaths } of parsedTombstoneFiles) {
              if (
                (tb.factKey !== null && tb.factKey === draft.factKey) ||
                (tb.contentHash !== null && tb.contentHash === draft.contentHash) ||
                (draft.supersedesEntryId !== null &&
                  tb.replacementEntryId !== null &&
                  draft.supersedesEntryId === tb.replacementEntryId) ||
                (tb.deletedSourceRunId !== null && tb.deletedSourceRunId === input.runId)
              ) {
                return false;
              }
              // Tier 3: Cross-thread concurrent delete scope barrier (matches TLA scope overlap across all capture drafts).
              if (tb.deletedByThreadId !== input.threadId) {
                if (filePaths.size > 0 && draftFilePaths.size > 0) {
                  for (const pathItem of draftFilePaths) {
                    if (filePaths.has(pathItem)) return false;
                  }
                } else if (draftFilePaths.size === 0 && draft.category === tb.deletedCategory) {
                  return false;
                }
              }
            }
            return true;
          });

          if (survivingEntries.length === 0) {
            yield* markNotesConsumedInTx({
              environmentId,
              projectId: input.projectId,
              noteIds: input.consumedNoteIds,
              runId: input.runId,
              now,
            });
            yield* insertReceiptInTx({
              environmentId,
              projectId: input.projectId,
              receipt: receiptRef,
              entryIds: [],
              resultRevision: liveState.revision,
              resultGeneration: liveState.generation,
              status: "skipped",
              now,
            });
            yield* updateQueueTaskInTx(
              "skipped",
              validatedEntries.length > 0
                ? "All candidate entries blocked by conflict deletion tombstones."
                : (input.skipReason ?? null),
            );
            return {
              outcome: "skipped",
              entries: [],
              revision: liveState.revision,
              generation: liveState.generation,
              evictedEntryIds: [],
            } satisfies ProjectMemoryCommitCaptureResult;
          }

          const applied = yield* applyEntriesBatchInTx({
            environmentId,
            projectId: input.projectId,
            state: liveState,
            validatedEntries: survivingEntries,
            receipt: receiptRef,
            consumedNoteIds: input.consumedNoteIds,
            now,
          });
          yield* updateQueueTaskInTx("completed", null);

          return {
            outcome: "applied",
            ...applied,
          } satisfies ProjectMemoryCommitCaptureResult;
        }),
      )
      .pipe(
        Effect.mapError(mapStorageError(input.projectId, "Failed to commit captured memory.")),
        Effect.tap((result) =>
          result.outcome === "applied" && result.entries.length > 0
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "capture",
                updatedAt: now,
              })
            : result.outcome === "reverted"
              ? notifyRevisionChanged({
                  environmentId,
                  projectId: input.projectId,
                  reason: "rollback",
                  updatedAt: now,
                })
              : Effect.void,
        ),
      );
  });

  const add: ProjectMemoryService["Service"]["add"] = Effect.fn("ProjectMemoryService.add")(
    function* (input) {
      const batch = yield* addBatch({
        environmentId: input.environmentId,
        projectId: input.projectId,
        entries: [input],
        expectedRevision: input.expectedRevision,
        expectedGeneration: input.expectedGeneration,
        receipt: input.receipt,
        consumedNoteIds: input.consumedNoteIds,
      });
      const entry = batch.entries[0] ?? null;
      if (entry === null && !batch.deduplicated) {
        return yield* new ProjectMemoryError({
          code: "storage_error",
          message: "Project memory entry did not persist in transaction.",
          projectId: input.projectId,
        });
      }
      return {
        entry,
        revision: batch.revision,
        generation: batch.generation,
        evictedEntryIds: batch.evictedEntryIds,
        deduplicated: batch.deduplicated,
      } satisfies ProjectMemoryAddResult;
    },
  );

  const supersede: ProjectMemoryService["Service"]["supersede"] = Effect.fn(
    "ProjectMemoryService.supersede",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    yield* assertAutoCaptureModeIfNeeded(input.projectId, [input.replacement]);

    const validatedReplacement = yield* validateNormalizedDraft(
      input.projectId,
      { ...input.replacement, supersedesEntryId: input.targetEntryId },
      now,
    );

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);

          if (input.receipt !== undefined) {
            const existingReceipt = yield* readReceiptInTx(
              environmentId,
              input.projectId,
              input.receipt.runId,
              input.receipt.operation,
            );
            if (existingReceipt !== null) {
              const created =
                (yield* fetchEntriesByIds(
                  environmentId,
                  input.projectId,
                  existingReceipt.entryIds,
                ))[0] ?? null;
              const target =
                (yield* fetchEntriesByIds(environmentId, input.projectId, [
                  input.targetEntryId,
                ]))[0] ?? null;
              return {
                entry: created,
                supersededEntry: target,
                revision: state.revision,
                generation: state.generation,
                evictedEntryIds: [],
                deduplicated: true,
              } satisfies ProjectMemorySupersedeResult;
            }
          }

          yield* checkCas(state, input.projectId, input.expectedRevision, input.expectedGeneration);

          const targetRows = yield* fetchEntriesByIds(environmentId, input.projectId, [
            input.targetEntryId,
          ]);
          const targetEntry = targetRows[0];
          if (targetEntry === undefined) {
            return yield* new ProjectMemoryError({
              code: "not_found",
              message: `Project memory entry '${input.targetEntryId}' was not found.`,
              projectId: input.projectId,
            });
          }
          if (targetEntry.status !== "active") {
            return yield* new ProjectMemoryError({
              code: "revision_conflict",
              message: `Project memory entry '${input.targetEntryId}' is no longer active.`,
              projectId: input.projectId,
              actualRevision: state.revision,
            });
          }

          const nextRevision = state.revision + 1;
          const created = yield* insertActiveEntryInTx({
            environmentId,
            projectId: input.projectId,
            entry: validatedReplacement,
            revision: nextRevision,
            generation: state.generation,
            now,
          });

          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'archived',
              pinned = 0,
              pinned_at = NULL,
              archive_reason = 'superseded',
              superseded_by_entry_id = ${created.id},
              archived_at = ${now},
              updated_at = ${now},
              revision = ${nextRevision}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND entry_id = ${input.targetEntryId}
          `;

          const { pinnedAt: _clearedPinnedAt, ...targetWithoutPinnedAt } = targetEntry;
          const supersededEntry: ProjectMemoryArchivedEntry = {
            ...targetWithoutPinnedAt,
            status: "archived",
            pinned: false,
            archivedAt: now,
            archiveReason: "superseded",
            supersededByEntryId: created.id,
            revision: nextRevision,
            updatedAt: now,
          };

          const budgetOutcome = yield* enforceActiveAndArchiveBudgetsInTx({
            environmentId,
            projectId: input.projectId,
            revision: nextRevision,
            generation: state.generation,
            now,
            protectedIds: new Set([created.id, supersededEntry.id]),
          });

          yield* markNotesConsumedInTx({
            environmentId,
            projectId: input.projectId,
            noteIds: input.consumedNoteIds,
            runId: input.receipt?.runId,
            now,
          });

          if (input.receipt !== undefined) {
            yield* insertReceiptInTx({
              environmentId,
              projectId: input.projectId,
              receipt: input.receipt,
              entryIds: [created.id],
              resultRevision: nextRevision,
              resultGeneration: state.generation,
              now,
            });
          }

          yield* sql`
            UPDATE project_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          return {
            entry: created,
            supersededEntry,
            revision: nextRevision,
            generation: state.generation,
            evictedEntryIds: budgetOutcome.evictedEntryIds,
            deduplicated: false,
          } satisfies ProjectMemorySupersedeResult;
        }),
      )
      .pipe(
        Effect.mapError(
          mapStorageError(input.projectId, "Failed to supersede project memory entry."),
        ),
        Effect.tap((result) =>
          !result.deduplicated && result.entry !== null
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "supersede",
                updatedAt: now,
              })
            : Effect.void,
        ),
      );
  });

  const archive: ProjectMemoryService["Service"]["archive"] = Effect.fn(
    "ProjectMemoryService.archive",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const reason = input.reason ?? "manual";

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
          yield* checkCas(state, input.projectId, input.expectedRevision, input.expectedGeneration);

          const existing = (yield* fetchEntriesByIds(environmentId, input.projectId, [
            input.entryId,
          ]))[0];
          if (existing === undefined) {
            return yield* new ProjectMemoryError({
              code: "not_found",
              message: `Project memory entry '${input.entryId}' was not found.`,
              projectId: input.projectId,
            });
          }
          if (existing.status === "archived") {
            return {
              changed: false as const,
              result: {
                entry: existing,
                revision: state.revision,
                generation: state.generation,
              } satisfies ProjectMemoryArchiveEntryResult,
            };
          }

          const nextRevision = state.revision + 1;
          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'archived',
              pinned = 0,
              pinned_at = NULL,
              archive_reason = ${reason},
              archived_at = ${now},
              updated_at = ${now},
              revision = ${nextRevision}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND entry_id = ${input.entryId}
          `;

          yield* enforceArchiveCapInTx({
            environmentId,
            projectId: input.projectId,
            protectedIds: new Set([input.entryId]),
          });

          yield* sql`
            UPDATE project_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          const { pinnedAt: _clearedPinnedAt, ...existingWithoutPinnedAt } = existing;
          const archived: ProjectMemoryArchivedEntry = {
            ...existingWithoutPinnedAt,
            status: "archived",
            pinned: false,
            archivedAt: now,
            archiveReason: reason,
            revision: nextRevision,
            updatedAt: now,
          };

          return {
            changed: true as const,
            result: {
              entry: archived,
              revision: nextRevision,
              generation: state.generation,
            } satisfies ProjectMemoryArchiveEntryResult,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          mapStorageError(input.projectId, "Failed to archive project memory entry."),
        ),
        Effect.tap(({ changed }) =>
          changed
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "archive",
                updatedAt: now,
              })
            : Effect.void,
        ),
        Effect.map(({ result }) => result),
      );
  });

  const restore: ProjectMemoryService["Service"]["restore"] = Effect.fn(
    "ProjectMemoryService.restore",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
          yield* checkCas(state, input.projectId, input.expectedRevision, input.expectedGeneration);

          const tombstoned = yield* sql<{ readonly hit: number }>`
            SELECT 1 AS hit
            FROM project_memory_tombstones
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND deleted_entry_id = ${input.entryId}
            LIMIT 1
          `;
          if (tombstoned.length > 0) {
            return yield* new ProjectMemoryError({
              code: "revision_conflict",
              message: `Project memory entry '${input.entryId}' was permanently deleted and cannot be restored.`,
              projectId: input.projectId,
            });
          }
          const existing = (yield* fetchEntriesByIds(environmentId, input.projectId, [
            input.entryId,
          ]))[0];
          if (existing === undefined) {
            return yield* new ProjectMemoryError({
              code: "not_found",
              message: `Project memory entry '${input.entryId}' was not found.`,
              projectId: input.projectId,
            });
          }
          if (existing.status === "archived" && existing.archiveReason === "rollback_reverted") {
            return yield* new ProjectMemoryError({
              code: "rollback_reverted_locked",
              message: `Entry '${input.entryId}' belongs to a rolled-back checkpoint and cannot be restored to active.`,
              projectId: input.projectId,
            });
          }
          if (existing.status === "active") {
            return {
              changed: false as const,
              result: {
                entry: existing,
                revision: state.revision,
                generation: state.generation,
              } satisfies ProjectMemoryRestoreEntryResult,
            };
          }

          const nextRevision = state.revision + 1;
          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'active',
              archive_reason = NULL,
              archived_at = NULL,
              superseded_by_entry_id = NULL,
              cleared_generation = NULL,
              revision = ${nextRevision},
              generation = ${state.generation},
              updated_at = ${now}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND entry_id = ${input.entryId}
          `;

          yield* enforceActiveAndArchiveBudgetsInTx({
            environmentId,
            projectId: input.projectId,
            revision: nextRevision,
            generation: state.generation,
            now,
            protectedIds: new Set([input.entryId]),
          });

          yield* sql`
            UPDATE project_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          const {
            archivedAt: _archivedAt,
            archiveReason: _archiveReason,
            supersededByEntryId: _supersededByEntryId,
            ...rest
          } = existing;
          const restored: ProjectMemoryActiveEntry = {
            ...rest,
            status: "active",
            revision: nextRevision,
            generation: state.generation,
            updatedAt: now,
          };

          return {
            changed: true as const,
            result: {
              entry: restored,
              revision: nextRevision,
              generation: state.generation,
            } satisfies ProjectMemoryRestoreEntryResult,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          mapStorageError(input.projectId, "Failed to restore project memory entry."),
        ),
        Effect.tap(({ changed }) =>
          changed
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "restore",
                updatedAt: now,
              })
            : Effect.void,
        ),
        Effect.map(({ result }) => result),
      );
  });

  const clear: ProjectMemoryService["Service"]["clear"] = Effect.fn("ProjectMemoryService.clear")(
    function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
            yield* checkCas(
              state,
              input.projectId,
              input.expectedRevision,
              input.expectedGeneration,
            );

            const activeRows = yield* sql<{ readonly entryId: string }>`
              SELECT entry_id AS "entryId"
              FROM project_memory_entries
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND status = 'active'
            `;
            const clearedIds = activeRows.map((row) => row.entryId);
            if (clearedIds.length === 0) {
              return {
                projectId: input.projectId,
                clearedCount: 0,
                revision: state.revision,
                generation: state.generation,
              } satisfies ProjectMemoryClearResult;
            }

            const nextRevision = state.revision + 1;
            const nextGeneration = state.generation + 1;

            yield* sql`
              UPDATE project_memory_entries
              SET
                status = 'archived',
                pinned = 0,
                pinned_at = NULL,
                archive_reason = 'cleared',
                archived_at = ${now},
                cleared_generation = ${nextGeneration},
                updated_at = ${now},
                revision = ${nextRevision},
                generation = ${nextGeneration}
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND status = 'active'
            `;
            yield* enforceArchiveCapInTx({
              environmentId,
              projectId: input.projectId,
              protectedIds: new Set(clearedIds),
            });

            yield* sql`
              UPDATE project_memory_frozen_snapshots
              SET
                delivery_state = 'dropped',
                updated_at = ${now}
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND delivery_state IN ('pending', 'redeliverable-after-compaction')
            `;

            yield* sql`
              UPDATE project_memory_state
              SET
                revision = ${nextRevision},
                generation = ${nextGeneration},
                last_cleared_generation = ${nextGeneration},
                updated_at = ${now}
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;

            return {
              projectId: input.projectId,
              clearedCount: clearedIds.length,
              revision: nextRevision,
              generation: nextGeneration,
            } satisfies ProjectMemoryClearResult;
          }),
        )
        .pipe(
          Effect.mapError(mapStorageError(input.projectId, "Failed to clear project memory.")),
          Effect.tap((result) =>
            result.clearedCount > 0
              ? notifyRevisionChanged({
                  environmentId,
                  projectId: input.projectId,
                  reason: "clear",
                  updatedAt: now,
                })
              : Effect.void,
          ),
        );
    },
  );

  const restoreCleared: ProjectMemoryService["Service"]["restoreCleared"] = Effect.fn(
    "ProjectMemoryService.restoreCleared",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
          yield* checkCas(state, input.projectId, input.expectedRevision, input.generation);

          const targetClearedGen = input.generation ?? state.lastClearedGeneration;
          if (targetClearedGen === null) {
            return {
              projectId: input.projectId,
              restoredCount: 0,
              revision: state.revision,
              generation: state.generation,
            } satisfies ProjectMemoryRestoreClearedResult;
          }

          const candidates = yield* sql<{ readonly entryId: string }>`
            SELECT entry_id AS "entryId"
            FROM project_memory_entries
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND status = 'archived'
              AND archive_reason = 'cleared'
              AND cleared_generation = ${targetClearedGen}
            ORDER BY updated_at ASC, revision ASC, rowid ASC
          `;
          if (candidates.length === 0) {
            return {
              projectId: input.projectId,
              restoredCount: 0,
              revision: state.revision,
              generation: state.generation,
            } satisfies ProjectMemoryRestoreClearedResult;
          }

          const nextRevision = state.revision + 1;
          const nextGeneration = state.generation + 1;
          const candidateIds = candidates.map((row) => row.entryId);

          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'active',
              archive_reason = NULL,
              archived_at = NULL,
              cleared_generation = NULL,
              revision = ${nextRevision},
              generation = ${nextGeneration},
              updated_at = ${now}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND ${sql.in("entry_id", candidateIds)}
          `;

          const budgetOutcome = yield* enforceActiveAndArchiveBudgetsInTx({
            environmentId,
            projectId: input.projectId,
            revision: nextRevision,
            generation: nextGeneration,
            now,
            protectedIds: new Set(candidateIds),
          });

          const restoredCount = candidateIds.filter((id) =>
            budgetOutcome.remainingActiveIds.has(ProjectMemoryEntryId.make(id)),
          ).length;

          yield* sql`
            UPDATE project_memory_state
            SET
              revision = ${nextRevision},
              generation = ${nextGeneration},
              last_cleared_generation = NULL,
              updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          return {
            projectId: input.projectId,
            restoredCount,
            revision: nextRevision,
            generation: nextGeneration,
          } satisfies ProjectMemoryRestoreClearedResult;
        }),
      )
      .pipe(
        Effect.mapError(
          mapStorageError(input.projectId, "Failed to restore cleared project memory."),
        ),
        Effect.tap((result) =>
          result.restoredCount > 0
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "restore_cleared",
                updatedAt: now,
              })
            : Effect.void,
        ),
      );
  });

  const purge: ProjectMemoryService["Service"]["purge"] = Effect.fn("ProjectMemoryService.purge")(
    function* (input) {
      if (input.confirmProjectId !== input.projectId) {
        return yield* new ProjectMemoryError({
          code: "access_denied",
          message: "Purge confirmation project ID does not match target project.",
          projectId: input.projectId,
        });
      }
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;

      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
            yield* checkCas(
              state,
              input.projectId,
              input.expectedRevision,
              input.expectedGeneration,
            );

            const counts = yield* readCountsAndFlags(
              environmentId,
              input.projectId,
              state.lastClearedGeneration,
            );

            yield* sql`
              DELETE FROM project_memory_entries
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;
            yield* sql`
              DELETE FROM project_memory_notes
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;
            yield* sql`
              DELETE FROM project_memory_receipts
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;
            yield* sql`
              DELETE FROM project_memory_capture_queue
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;
            yield* sql`
              DELETE FROM project_memory_frozen_snapshots
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;
            // Scrub tombstone metadata on purge while retaining deleted_entry_id so tombstoned IDs remain non-reusable across generations/purges.
            yield* sql`
              UPDATE project_memory_tombstones
              SET
                fact_key = NULL,
                content_hash = NULL,
                deleted_files_json = '[]',
                deleted_source_run_id = NULL,
                deleted_by_thread_id = NULL,
                deleted_by_run_id = NULL,
                replacement_entry_id = NULL,
                reason = '',
                request_hash = NULL
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;
            yield* sql`
              DELETE FROM project_memory_capture_origins
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;

            const nextRevision = state.revision + 1;
            const nextGeneration = state.generation + 1;
            yield* sql`
              UPDATE project_memory_state
              SET
                revision = ${nextRevision},
                generation = ${nextGeneration},
                last_cleared_generation = NULL,
                updated_at = ${now}
              WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
            `;

            return {
              projectId: input.projectId,
              purgedActiveCount: counts.activeCount,
              purgedArchivedCount: counts.archivedCount,
              revision: nextRevision,
              generation: nextGeneration,
            } satisfies ProjectMemoryPurgeResult;
          }),
        )
        .pipe(Effect.mapError(mapStorageError(input.projectId, "Failed to purge project memory.")));

      yield* ProjectMemoryMarkdown.deleteManagedProjectMemoryFile({
        stateDir: serverConfig.stateDir,
        fileSystem,
        path,
        environmentId,
        projectId: input.projectId,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Failed to delete managed Markdown export during purge for project ${input.projectId}.`,
            cause,
          ),
        ),
      );

      yield* notifyRevisionChanged({
        environmentId,
        projectId: input.projectId,
        reason: "purge",
        updatedAt: now,
      });

      return result;
    },
  );

  const purgeForDeletedProject: ProjectMemoryService["Service"]["purgeForDeletedProject"] =
    Effect.fn("ProjectMemoryService.purgeForDeletedProject")(function* (projectId) {
      const defaultEnvId = yield* resolveEnvironmentId();
      const now = yield* nowIso;

      const discoveredEnvIds = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const envRows = yield* sql<{ readonly environmentId: string }>`
              SELECT DISTINCT environment_id AS "environmentId" FROM project_memory_state WHERE project_id = ${projectId}
              UNION
              SELECT DISTINCT environment_id AS "environmentId" FROM project_memory_entries WHERE project_id = ${projectId}
              UNION
              SELECT DISTINCT environment_id AS "environmentId" FROM project_memory_notes WHERE project_id = ${projectId}
              UNION
              SELECT DISTINCT environment_id AS "environmentId" FROM project_memory_receipts WHERE project_id = ${projectId}
              UNION
              SELECT DISTINCT environment_id AS "environmentId" FROM project_memory_capture_queue WHERE project_id = ${projectId}
              UNION
              SELECT DISTINCT environment_id AS "environmentId" FROM project_memory_frozen_snapshots WHERE project_id = ${projectId}
            `;

            yield* sql`DELETE FROM project_memory_entries WHERE project_id = ${projectId}`;
            yield* sql`DELETE FROM project_memory_notes WHERE project_id = ${projectId}`;
            yield* sql`DELETE FROM project_memory_receipts WHERE project_id = ${projectId}`;
            yield* sql`DELETE FROM project_memory_capture_queue WHERE project_id = ${projectId}`;
            yield* sql`DELETE FROM project_memory_frozen_snapshots WHERE project_id = ${projectId}`;
            yield* sql`DELETE FROM project_memory_tombstones WHERE project_id = ${projectId}`;
            yield* sql`DELETE FROM project_memory_capture_origins WHERE project_id = ${projectId}`;

            // Bump generation and revision on any existing state rows so late in-flight workers fail CAS.
            yield* sql`
              UPDATE project_memory_state
              SET
                revision = revision + 1,
                generation = generation + 1,
                last_cleared_generation = NULL,
                updated_at = ${now}
              WHERE project_id = ${projectId}
            `;

            return envRows.map((row) => row.environmentId as EnvironmentId);
          }),
        )
        .pipe(
          Effect.mapError(
            mapStorageError(projectId, "Failed to permanently purge deleted project memory."),
          ),
        );

      const envIds = new Set<EnvironmentId>([defaultEnvId, ...discoveredEnvIds]);
      for (const environmentId of envIds) {
        yield* ProjectMemoryMarkdown.deleteManagedProjectMemoryFile({
          stateDir: serverConfig.stateDir,
          fileSystem,
          path,
          environmentId,
          projectId,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Failed to remove managed project memory export for deleted project ${projectId}.`,
              cause,
            ),
          ),
        );
        yield* notifyRevisionChanged({
          environmentId,
          projectId,
          reason: "purge",
          updatedAt: now,
        });
      }
    });

  const resolveCanonicalKeyHint = Effect.fnUntraced(function* (
    projectId: ProjectId,
    explicit?: string | null,
  ) {
    if (explicit !== undefined) return explicit;
    if (projectStore === undefined || projectEnrichment === undefined) return null;
    const project = yield* projectStore
      .get(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return null;
    const enrichment = yield* projectEnrichment
      .peek(project.value.workspaceRoot)
      .pipe(Effect.orElseSucceed(() => ({ repositoryIdentity: null })));
    return enrichment.repositoryIdentity?.canonicalKey ?? null;
  });

  const exportMarkdown: ProjectMemoryService["Service"]["exportMarkdown"] = Effect.fn(
    "ProjectMemoryService.exportMarkdown",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const exportedAt = yield* nowIso;
    const includeArchived = input.includeArchived === true;
    const canonicalKeyHint = yield* resolveCanonicalKeyHint(
      input.projectId,
      input.canonicalKeyHint,
    );

    const snapshot = yield* Effect.gen(function* () {
      const state = yield* readStateOptional(environmentId, input.projectId);
      const entries = yield* selectEntriesByStatus({
        environmentId,
        projectId: input.projectId,
        status: includeArchived ? "all" : "active",
        order: "newest",
      });
      return {
        revision: state?.revision ?? 0,
        generation: state?.generation ?? 0,
        entries,
      };
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        mapStorageError(input.projectId, "Failed to export project memory Markdown."),
      ),
    );

    const markdown = ProjectMemoryMarkdown.renderProjectMemoryMarkdown({
      projectId: input.projectId,
      revision: snapshot.revision,
      generation: snapshot.generation,
      entries: snapshot.entries,
      includeArchived,
      canonicalKeyHint,
      exportedAt,
    });
    const managedFileName = ProjectMemoryMarkdown.managedProjectMemoryFileName(
      environmentId,
      input.projectId,
    );

    let managedRelativePath: string | null = null;
    if (input.writeManagedFile === true) {
      const written = yield* ProjectMemoryMarkdown.writeManagedProjectMemoryFile({
        stateDir: serverConfig.stateDir,
        fileSystem,
        path,
        environmentId,
        projectId: input.projectId,
        markdown,
      });
      managedRelativePath = written.managedRelativePath;
    }

    return {
      projectId: input.projectId,
      revision: snapshot.revision,
      generation: snapshot.generation,
      managedFileName,
      managedRelativePath,
      markdown,
      byteLength: utf8ByteLength(markdown),
      entryCount: snapshot.entries.length,
      canonicalKeyHint,
      exportedAt,
    } satisfies ProjectMemoryExportMarkdownResult;
  });

  const importMarkdown: ProjectMemoryService["Service"]["importMarkdown"] = Effect.fn(
    "ProjectMemoryService.importMarkdown",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const strategy = input.strategy ?? "merge";
    const resolvedCanonicalKey = yield* resolveCanonicalKeyHint(
      input.projectId,
      input.canonicalKeyHint,
    );

    const parsed = yield* ProjectMemoryMarkdown.parseProjectMemoryMarkdown({
      projectId: input.projectId,
      markdown: input.markdown,
      canonicalKeyHint: resolvedCanonicalKey,
    });

    const warnings = [...parsed.warnings];
    for (const archivedEntry of parsed.archivedEntries) {
      warnings.push(`Skipped archived entry '${archivedEntry.title}' during ${strategy} import.`);
    }

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
          yield* checkCas(state, input.projectId, input.expectedRevision, undefined);

          if (parsed.headerRevision !== null && parsed.headerRevision !== state.revision) {
            warnings.push(
              `Markdown header revision ${parsed.headerRevision} differs from live revision ${state.revision}.`,
            );
          }

          const existingActive = (yield* selectEntriesByStatus({
            environmentId,
            projectId: input.projectId,
            status: "active",
            order: "lru",
          })) as ProjectMemoryActiveEntry[];

          let addedCount = 0;
          let archivedCount = 0;
          let skippedCount = parsed.archivedEntries.length;

          const protectedIds = new Set<string>();
          const nextRevision = state.revision + 1;

          const sourceTemplate: ProjectMemorySource = {
            kind: "import",
            projectId: input.projectId,
            capturedAt: now,
          };

          if (strategy === "replace") {
            if (existingActive.length > 0) {
              yield* sql`
                UPDATE project_memory_entries
                SET
                  status = 'archived',
                  pinned = 0,
                  pinned_at = NULL,
                  archive_reason = 'import_replaced',
                  archived_at = ${now},
                  updated_at = ${now},
                  revision = ${nextRevision}
                WHERE environment_id = ${environmentId}
                  AND project_id = ${input.projectId}
                  AND status = 'active'
              `;
              archivedCount += existingActive.length;
              for (const existing of existingActive) {
                protectedIds.add(existing.id);
              }
            }

            const existingAllIds = new Set([
              ...(yield* sql<{ readonly entryId: string }>`
                SELECT entry_id AS "entryId"
                FROM project_memory_entries
                WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
              `).map((row) => row.entryId),
              ...(yield* sql<{ readonly entryId: string }>`
                SELECT deleted_entry_id AS "entryId"
                FROM project_memory_tombstones
                WHERE environment_id = ${environmentId}
                  AND project_id = ${input.projectId}
              `).map((row) => row.entryId),
            ]);

            for (const candidate of parsed.entries) {
              const entryId =
                candidate.id !== null && !existingAllIds.has(candidate.id)
                  ? ProjectMemoryEntryId.make(candidate.id)
                  : normalizeEntryId();
              existingAllIds.add(entryId);
              const validated = yield* validateNormalizedDraft(
                input.projectId,
                {
                  entryId,
                  category: candidate.category,
                  title: candidate.title,
                  body: candidate.body,
                  tags: candidate.tags,
                  files: candidate.files,
                  pinned: candidate.pinned === true,
                  source: sourceTemplate,
                  canonicalKey: parsed.headerCanonicalKey,
                },
                now,
              );
              const inserted = yield* insertActiveEntryInTx({
                environmentId,
                projectId: input.projectId,
                entry: validated,
                revision: nextRevision,
                generation: state.generation,
                now,
              });
              protectedIds.add(inserted.id);
              addedCount++;
            }
          } else {
            const existingById = new Map(
              existingActive.map((entry) => [entry.id as string, entry]),
            );
            const existingByCategoryTitle = new Map(
              existingActive.map((entry) => [`${entry.category}\0${entry.title}`, entry]),
            );
            const allExistingIds = new Set([
              ...(yield* sql<{ readonly entryId: string }>`
                SELECT entry_id AS "entryId"
                FROM project_memory_entries
                WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
              `).map((row) => row.entryId),
              ...(yield* sql<{ readonly entryId: string }>`
                SELECT deleted_entry_id AS "entryId"
                FROM project_memory_tombstones
                WHERE environment_id = ${environmentId}
                  AND project_id = ${input.projectId}
              `).map((row) => row.entryId),
            ]);

            for (const candidate of parsed.entries) {
              const matched =
                (candidate.id !== null ? existingById.get(candidate.id) : undefined) ??
                existingByCategoryTitle.get(`${candidate.category}\0${candidate.title}`);

              const resolvedPinned =
                candidate.pinned !== undefined
                  ? candidate.pinned
                  : matched !== undefined
                    ? matched.pinned === true
                    : false;

              if (
                matched !== undefined &&
                isSameActiveContent(matched, { ...candidate, pinned: resolvedPinned })
              ) {
                skippedCount++;
                continue;
              }

              const newId =
                candidate.id !== null && !allExistingIds.has(candidate.id)
                  ? ProjectMemoryEntryId.make(candidate.id)
                  : normalizeEntryId();
              allExistingIds.add(newId);

              const validated = yield* validateNormalizedDraft(
                input.projectId,
                {
                  entryId: newId,
                  category: candidate.category,
                  title: candidate.title,
                  body: candidate.body,
                  tags: candidate.tags,
                  files: candidate.files,
                  pinned: resolvedPinned,
                  source: sourceTemplate,
                  supersedesEntryId: matched?.id ?? null,
                  canonicalKey: parsed.headerCanonicalKey,
                },
                now,
              );

              const inserted = yield* insertActiveEntryInTx({
                environmentId,
                projectId: input.projectId,
                entry: validated,
                revision: nextRevision,
                generation: state.generation,
                now,
              });
              protectedIds.add(inserted.id);
              addedCount++;

              if (matched !== undefined) {
                yield* sql`
                  UPDATE project_memory_entries
                  SET
                    status = 'archived',
                    pinned = 0,
                    pinned_at = NULL,
                    archive_reason = 'import_replaced',
                    superseded_by_entry_id = ${inserted.id},
                    archived_at = ${now},
                    updated_at = ${now},
                    revision = ${nextRevision}
                  WHERE environment_id = ${environmentId}
                    AND project_id = ${input.projectId}
                    AND entry_id = ${matched.id}
                    AND status = 'active'
                `;
                archivedCount++;
                protectedIds.add(matched.id);
                existingById.delete(matched.id);
                existingByCategoryTitle.delete(`${matched.category}\0${matched.title}`);
              }
            }
          }

          if (addedCount === 0 && archivedCount === 0) {
            return {
              projectId: input.projectId,
              revision: state.revision,
              generation: state.generation,
              addedCount: 0,
              archivedCount: 0,
              skippedCount,
              warnings,
            } satisfies ProjectMemoryImportMarkdownResult;
          }

          yield* enforceActiveAndArchiveBudgetsInTx({
            environmentId,
            projectId: input.projectId,
            revision: nextRevision,
            generation: state.generation,
            now,
            protectedIds,
          });

          yield* sql`
            UPDATE project_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          return {
            projectId: input.projectId,
            revision: nextRevision,
            generation: state.generation,
            addedCount,
            archivedCount,
            skippedCount,
            warnings,
          } satisfies ProjectMemoryImportMarkdownResult;
        }),
      )
      .pipe(
        Effect.mapError(
          mapStorageError(input.projectId, "Failed to import project memory Markdown."),
        ),
        Effect.tap((result) =>
          result.addedCount > 0 || result.archivedCount > 0
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "import",
                updatedAt: now,
              })
            : Effect.void,
        ),
      );
  });

  const importManagedMarkdownFile: ProjectMemoryService["Service"]["importManagedMarkdownFile"] =
    Effect.fn("ProjectMemoryService.importManagedMarkdownFile")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const markdown = yield* ProjectMemoryMarkdown.readManagedProjectMemoryFile({
        stateDir: serverConfig.stateDir,
        fileSystem,
        path,
        environmentId,
        projectId: input.projectId,
        ...(input.relativePath === undefined ? {} : { relativePath: input.relativePath }),
      });
      return yield* importMarkdown({
        environmentId,
        projectId: input.projectId,
        expectedRevision: input.expectedRevision,
        markdown,
        ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
        ...(input.canonicalKeyHint === undefined
          ? {}
          : { canonicalKeyHint: input.canonicalKeyHint }),
      });
    });

  const recordNote: ProjectMemoryService["Service"]["recordNote"] = Effect.fn(
    "ProjectMemoryService.recordNote",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const { mode } = yield* readProjectMemoryMode(input.projectId);
    if (mode !== "auto") {
      return yield* new ProjectMemoryError({
        code: "mode_disabled",
        message: `Explicit project memory notes require 'auto' mode (current: '${mode}').`,
        projectId: input.projectId,
        denialReason: mode === "off" ? "mode_off" : "mode_read_only",
      });
    }

    const validated = yield* validateNormalizedDraft(
      input.projectId,
      {
        category: input.category ?? "LESSONS",
        title: input.title,
        body: input.body,
        tags: input.tags,
        files: input.files,
        pinned: input.pinned === true,
        source: {
          kind: "explicit_note",
          projectId: input.projectId,
          threadId: input.threadId,
          runId: input.runId ?? null,
          providerDriver: input.providerDriver ?? null,
          providerInstanceId: input.providerInstanceId ?? null,
          capturedAt: now,
        },
      },
      now,
      PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
    );
    if (
      containsHighConfidenceSecret(validated.title) ||
      containsHighConfidenceSecret(validated.body) ||
      validated.tags.some(containsHighConfidenceSecret) ||
      validated.files.some((file) => containsHighConfidenceSecret(file.relativePath))
    ) {
      return yield* new ProjectMemoryError({
        code: "secret_rejected",
        message: "Refused to store potential plaintext secret or credential in project memory.",
        projectId: input.projectId,
      });
    }

    const noteId = `pmn_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
          if (guestShared) {
            return yield* new ProjectMemoryError({
              code: "access_denied",
              message: "Project memory is isolated from guest-shared threads.",
              projectId: input.projectId,
              denialReason: "guest_share",
            });
          }
          yield* ensureAndReadStateInTx(environmentId, input.projectId, now);

          if (input.runId !== undefined && input.runId !== null) {
            const countRows = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM project_memory_notes
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND run_id = ${input.runId}
                AND status IN ('pending', 'consumed')
            `;
            if (Number(countRows[0]?.count ?? 0) >= PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN) {
              return yield* new ProjectMemoryError({
                code: "budget_exceeded",
                message: `Run '${input.runId}' exceeded ${PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN} explicit project memory notes.`,
                projectId: input.projectId,
              });
            }
          }

          yield* sql`
            INSERT INTO project_memory_notes (
              environment_id,
              note_id,
              project_id,
              thread_id,
              run_id,
              category,
              title,
              body,
              tags_json,
              files_json,
              pinned,
              provider_driver,
              provider_instance_id,
              status,
              consumed_at,
              consumed_by_run_id,
              created_at,
              updated_at
            )
            VALUES (
              ${environmentId},
              ${noteId},
              ${input.projectId},
              ${input.threadId},
              ${input.runId ?? null},
              ${validated.category},
              ${validated.title},
              ${validated.body},
              ${encodeStoredTags(validated.tags)},
              ${encodeStoredFiles(validated.files)},
              ${validated.pinned ? 1 : 0},
              ${input.providerDriver ?? null},
              ${input.providerInstanceId ?? null},
              'pending',
              NULL,
              NULL,
              ${now},
              ${now}
            )
          `;

          yield* recordThreadExposureInTx(sql, {
            environmentId,
            threadId: input.threadId,
            domain: "project",
            exposedAt: now,
          });

          return {
            noteId,
            projectId: input.projectId,
            threadId: input.threadId,
            runId: input.runId ?? null,
            category: validated.category,
            title: validated.title,
            body: validated.body,
            tags: validated.tags,
            files: validated.files,
            pinned: validated.pinned,
            providerDriver: input.providerDriver ?? null,
            providerInstanceId: input.providerInstanceId ?? null,
            status: "pending",
            consumedAt: null,
            consumedByRunId: null,
            createdAt: now,
            updatedAt: now,
          } satisfies ProjectMemoryNoteRecord;
        }),
      )
      .pipe(
        Effect.mapError(mapStorageError(input.projectId, "Failed to record project memory note.")),
        Effect.tap(() =>
          notifyRevisionChanged({
            environmentId,
            projectId: input.projectId,
            reason: "note",
            updatedAt: now,
          }),
        ),
      );
  });

  const listNotes: ProjectMemoryService["Service"]["listNotes"] = Effect.fn(
    "ProjectMemoryService.listNotes",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const notes = yield* sql<NoteDbRow>`
      SELECT
        note_id AS "noteId",
        project_id AS "projectId",
        thread_id AS "threadId",
        run_id AS "runId",
        category,
        title,
        body,
        tags_json AS "tagsJson",
        files_json AS "filesJson",
        pinned,
        provider_driver AS "providerDriver",
        provider_instance_id AS "providerInstanceId",
        status,
        consumed_at AS "consumedAt",
        consumed_by_run_id AS "consumedByRunId",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memory_notes
      WHERE environment_id = ${environmentId}
        AND project_id = ${input.projectId}
        ${input.threadId === undefined ? sql`` : sql`AND thread_id = ${input.threadId}`}
        ${input.runId === undefined ? sql`` : sql`AND run_id = ${input.runId}`}
        ${
          input.unassignedOrRunId === undefined
            ? sql``
            : sql`AND (run_id IS NULL OR run_id = ${input.unassignedOrRunId})`
        }
        ${input.status === undefined ? sql`` : sql`AND status = ${input.status}`}
      ORDER BY created_at ASC, note_id ASC
      LIMIT ${PROJECT_MEMORY_MAX_SCAN_ROWS}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(decodeDbNote)),
      Effect.mapError(mapStorageError(input.projectId, "Failed to list project memory notes.")),
    );
    if (input.callerThreadId !== undefined && notes.length > 0) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.callerThreadId!);
            if (guestShared) {
              return yield* new ProjectMemoryError({
                code: "access_denied",
                message: "Project memory is isolated from guest-shared threads.",
                projectId: input.projectId,
                denialReason: "guest_share",
              });
            }
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.callerThreadId!,
              domain: "project",
              exposedAt: now,
            });
          }),
        )
        .pipe(Effect.mapError(mapStorageError(input.projectId, "Failed to record note exposure.")));
    }
    return notes;
  });

  const getReceipt: ProjectMemoryService["Service"]["getReceipt"] = Effect.fn(
    "ProjectMemoryService.getReceipt",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    return yield* readReceiptInTx(
      environmentId,
      input.projectId,
      input.runId,
      input.operation,
    ).pipe(
      NodeSqliteClient.readOnly,
      Effect.map(Option.fromNullishOr),
      Effect.mapError(mapStorageError(input.projectId, "Failed to read project memory receipt.")),
    );
  });

  const searchEntries: ProjectMemoryService["Service"]["searchEntries"] = Effect.fn(
    "ProjectMemoryService.searchEntries",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const { mode } = yield* readProjectMemoryMode(input.projectId);
    const parsedQuery = parseSearchTerms(input.query);
    if (!parsedQuery.ok) {
      return yield* new ProjectMemoryError({
        code: "invalid_markdown",
        message: parsedQuery.reason,
        projectId: input.projectId,
      });
    }
    const parsedPrefix = normalizePathPrefix(input.pathPrefix);
    if (!parsedPrefix.ok) {
      return yield* new ProjectMemoryError({
        code: "invalid_path",
        message: parsedPrefix.reason,
        projectId: input.projectId,
      });
    }
    const limit = Math.min(
      PROJECT_MEMORY_MAX_SEARCH_LIMIT,
      Math.max(1, input.limit ?? PROJECT_MEMORY_DEFAULT_SEARCH_LIMIT),
    );
    const statusFilter = input.status ?? "all";
    const { allTerms, ftsMatch } = parsedQuery.parsed;
    const prefixValue = parsedPrefix.value;
    const now = yield* nowIso;

    const queryResult = yield* Effect.gen(function* () {
      const ftsAvailableRows =
        ftsMatch === null
          ? []
          : yield* sql<{ readonly present: number }>`
              SELECT 1 AS present
              FROM sqlite_master
              WHERE type = 'table' AND name = 'project_memory_search_fts'
              LIMIT 1
            `;
      const useFts = ftsMatch !== null && ftsAvailableRows.length > 0;
      const termsJson = encodeStoredStringArray(allTerms);

      const rows = yield* searchEntriesQuery(sql, {
        environmentId,
        projectId: input.projectId,
        statusFilter,
        category: input.category,
        useFts,
        ftsMatch,
        allTerms,
        termsJson,
        limit: prefixValue === null ? limit : null,
      });

      const filteredDecoded = rows
        .map((row) => decodeDbEntry(row))
        .filter((decoded) =>
          prefixValue === null
            ? true
            : decoded.files.some((file) =>
                matchesNormalizedPathPrefix(file.relativePath, prefixValue),
              ),
        );
      const totalMatched =
        prefixValue === null
          ? rows[0] === undefined
            ? 0
            : Number(rows[0].totalMatched)
          : filteredDecoded.length;
      const results: ProjectMemorySearchHit[] = [];
      let usedBytes = 256;
      for (const decoded of filteredDecoded.slice(0, limit)) {
        const hit: ProjectMemorySearchHit = {
          entryId: decoded.id,
          status: decoded.status,
          category: decoded.category,
          pinned: decoded.pinned === true,
          title: decoded.title,
          snippet: buildSearchSnippet(decoded.body),
          tags: decoded.tags,
          files: decoded.files,
          archiveReason: decoded.status === "archived" ? decoded.archiveReason : null,
          updatedAt: decoded.updatedAt,
        };
        const hitBytes =
          utf8ByteLength(hit.entryId) +
          utf8ByteLength(hit.title) +
          utf8ByteLength(hit.snippet) +
          utf8ByteLength(encodeStoredTags(hit.tags)) +
          utf8ByteLength(encodeStoredFiles(hit.files)) +
          128;
        if (results.length > 0 && usedBytes + hitBytes > PROJECT_MEMORY_MAX_SEARCH_RESPONSE_BYTES) {
          break;
        }
        usedBytes += hitBytes;
        results.push(hit);
      }

      return {
        projectId: input.projectId,
        mode,
        totalMatched,
        truncated: totalMatched > results.length,
        results,
      } satisfies ProjectMemorySearchEntriesResult;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError(input.projectId, "Failed to search project memory entries.")),
    );

    if (input.threadId !== undefined && queryResult.results.length > 0) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId!);
            if (guestShared) {
              return yield* new ProjectMemoryError({
                code: "access_denied",
                message: "Project memory is isolated from guest-shared threads.",
                projectId: input.projectId,
                denialReason: "guest_share",
              });
            }
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.threadId!,
              domain: "project",
              exposedAt: now,
            });
          }),
        )
        .pipe(
          Effect.mapError(
            mapStorageError(input.projectId, "Failed to record project memory exposure."),
          ),
        );
    }

    return queryResult;
  });

  const getEntriesByIds: ProjectMemoryService["Service"]["getEntriesByIds"] = Effect.fn(
    "ProjectMemoryService.getEntriesByIds",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const uniqueIds = [...new Set(input.entryIds)].slice(0, PROJECT_MEMORY_MAX_GET_BATCH_IDS);
    if (uniqueIds.length === 0) {
      return {
        projectId: input.projectId,
        entries: [],
        missingEntryIds: [],
      } satisfies ProjectMemoryGetEntriesByIdsResult;
    }
    const now = yield* nowIso;
    const { mode } = yield* readProjectMemoryMode(input.projectId);
    const shouldWriteRecall = input.updateRecall === true && mode === "auto";

    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.threadId !== undefined) {
            const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
            if (guestShared) {
              return yield* new ProjectMemoryError({
                code: "access_denied",
                message: "Project memory is isolated from guest-shared threads.",
                projectId: input.projectId,
                denialReason: "guest_share",
              });
            }
          }
          const entries = yield* fetchEntriesByIds(environmentId, input.projectId, uniqueIds);
          const foundSet = new Set(entries.map((entry) => entry.id));
          const missingEntryIds = uniqueIds.filter((id) => !foundSet.has(id));
          if (shouldWriteRecall && entries.length > 0) {
            yield* sql`
              UPDATE project_memory_entries
              SET last_recalled_at = ${now}
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND ${sql.in("entry_id", [...foundSet])}
            `;
          }
          if (input.threadId !== undefined && entries.length > 0) {
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.threadId,
              domain: "project",
              exposedAt: now,
            });
          }
          return {
            projectId: input.projectId,
            entries: entries.map((entry) =>
              shouldWriteRecall ? { ...entry, lastRecalledAt: now } : entry,
            ),
            missingEntryIds,
          } satisfies ProjectMemoryGetEntriesByIdsResult;
        }),
      )
      .pipe(
        Effect.mapError(
          mapStorageError(input.projectId, "Failed to fetch project memory entries."),
        ),
      );

    return result;
  });

  const setPinned: ProjectMemoryService["Service"]["setPinned"] = Effect.fn(
    "ProjectMemoryService.setPinned",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const { mode } = yield* readProjectMemoryMode(input.projectId);
    if (mode !== "auto") {
      return yield* new ProjectMemoryError({
        code: "mode_disabled",
        message: `Pinning project memory requires 'auto' mode (current: '${mode}').`,
        projectId: input.projectId,
        denialReason: mode === "off" ? "mode_off" : "mode_read_only",
      });
    }

    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.threadId !== undefined) {
            const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
            if (guestShared) {
              return yield* new ProjectMemoryError({
                code: "access_denied",
                message: "Project memory is isolated from guest-shared threads.",
                projectId: input.projectId,
                denialReason: "guest_share",
              });
            }
          }
          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);
          if (input.pinned) {
            const tombstoned = yield* sql<{ readonly hit: number }>`
              SELECT 1 AS hit
              FROM project_memory_tombstones
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND deleted_entry_id = ${input.entryId}
              LIMIT 1
            `;
            if (tombstoned.length > 0) {
              return yield* new ProjectMemoryError({
                code: "revision_conflict",
                message: `Project memory entry '${input.entryId}' was permanently deleted and cannot be restored.`,
                projectId: input.projectId,
              });
            }
          }
          const existing = (yield* fetchEntriesByIds(environmentId, input.projectId, [
            input.entryId,
          ]))[0];
          if (existing === undefined) {
            return yield* new ProjectMemoryError({
              code: "not_found",
              message: `Project memory entry '${input.entryId}' was not found.`,
              projectId: input.projectId,
            });
          }
          // TLC CE-3 Guard: never resurrect a rollback_reverted or user-cleared entry via pin.
          if (input.pinned && existing.status === "archived") {
            if (existing.archiveReason === "rollback_reverted") {
              return yield* new ProjectMemoryError({
                code: "rollback_reverted_locked",
                message: `Entry '${input.entryId}' belongs to a rolled-back checkpoint and cannot be pinned back to active; write a new entry if the fact is verified in current code.`,
                projectId: input.projectId,
              });
            }
            if (existing.archiveReason === "cleared") {
              return yield* new ProjectMemoryError({
                code: "access_denied",
                message: `Entry '${input.entryId}' was explicitly cleared by the user and cannot be pinned back to active by an agent.`,
                projectId: input.projectId,
              });
            }
          }
          if (
            (existing.status === "archived" && !input.pinned) ||
            (existing.status === "active" && (existing.pinned === true) === input.pinned)
          ) {
            if (input.threadId !== undefined) {
              yield* recordThreadExposureInTx(sql, {
                environmentId,
                threadId: input.threadId,
                domain: "project",
                exposedAt: now,
              });
            }
            return {
              changed: false as const,
              result: {
                entry: existing,
                demotedPinnedIds: [] as ReadonlyArray<ProjectMemoryEntryId>,
                evictedEntryIds: [] as ReadonlyArray<ProjectMemoryEntryId>,
                revision: state.revision,
              } satisfies ProjectMemorySetPinnedResult,
            };
          }

          const nextRevision = state.revision + 1;
          yield* sql`
            UPDATE project_memory_entries
            SET
              status = 'active',
              pinned = ${input.pinned ? 1 : 0},
              pinned_at = ${input.pinned ? now : null},
              archive_reason = NULL,
              archived_at = NULL,
              superseded_by_entry_id = NULL,
              cleared_generation = NULL,
              generation = ${state.generation},
              updated_at = ${now},
              revision = ${nextRevision}
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND entry_id = ${input.entryId}
          `;

          const budgetOutcome = yield* enforceActiveAndArchiveBudgetsInTx({
            environmentId,
            projectId: input.projectId,
            revision: nextRevision,
            generation: state.generation,
            now,
            protectedIds: new Set([input.entryId]),
          });
          if (input.pinned && budgetOutcome.demotedPinnedIds.includes(input.entryId)) {
            return yield* new ProjectMemoryError({
              code: "budget_exceeded",
              message: `Entry '${input.entryId}' exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.`,
              projectId: input.projectId,
            });
          }

          yield* sql`
            UPDATE project_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          const updated = (yield* fetchEntriesByIds(environmentId, input.projectId, [
            input.entryId,
          ]))[0];
          if (updated === undefined) {
            return yield* new ProjectMemoryError({
              code: "storage_error",
              message: "Failed to reload pinned project memory entry.",
              projectId: input.projectId,
            });
          }
          if (input.threadId !== undefined) {
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.threadId,
              domain: "project",
              exposedAt: now,
            });
          }
          return {
            changed: true as const,
            result: {
              entry: updated,
              demotedPinnedIds: budgetOutcome.demotedPinnedIds,
              evictedEntryIds: budgetOutcome.evictedEntryIds,
              revision: nextRevision,
            } satisfies ProjectMemorySetPinnedResult,
          };
        }),
      )
      .pipe(
        Effect.mapError(mapStorageError(input.projectId, "Failed to update project memory pin.")),
        Effect.tap(({ changed }) =>
          changed
            ? notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "pin",
                updatedAt: now,
              })
            : Effect.void,
        ),
        Effect.map(({ result }) => result),
      );
    return result;
  });

  const deleteEntryByAgent: ProjectMemoryService["Service"]["deleteEntryByAgent"] = Effect.fn(
    "ProjectMemoryService.deleteEntryByAgent",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const { mode } = yield* readProjectMemoryMode(input.projectId);
    if (mode !== "auto") {
      return yield* new ProjectMemoryError({
        code: "mode_disabled",
        message: `Deleting project memory requires 'auto' mode (current: '${mode}').`,
        projectId: input.projectId,
        denialReason: mode === "off" ? "mode_off" : "mode_read_only",
      });
    }

    const reason = input.reason.trim();
    if (
      reason.length < PROJECT_MEMORY_MIN_DELETE_REASON_CHARS ||
      reason.length > PROJECT_MEMORY_MAX_DELETE_REASON_CHARS
    ) {
      return yield* new ProjectMemoryError({
        code: "invalid_markdown",
        message: `Delete reason must be between ${PROJECT_MEMORY_MIN_DELETE_REASON_CHARS} and ${PROJECT_MEMORY_MAX_DELETE_REASON_CHARS} characters.`,
        projectId: input.projectId,
      });
    }

    if (containsHighConfidenceSecret(reason)) {
      return yield* new ProjectMemoryError({
        code: "secret_rejected",
        message: "Refused to store potential plaintext secret or credential in deletion reason.",
        projectId: input.projectId,
      });
    }

    if (input.replacement !== undefined) {
      if (
        containsHighConfidenceSecret(input.replacement.title) ||
        containsHighConfidenceSecret(input.replacement.body) ||
        (input.replacement.tags ?? []).some(containsHighConfidenceSecret) ||
        (input.replacement.files ?? []).some((file) =>
          containsHighConfidenceSecret(file.relativePath),
        )
      ) {
        return yield* new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Refused to store potential plaintext secret or credential in replacement memory.",
          projectId: input.projectId,
        });
      }
    }

    const requestHash = computeRequestHash([
      input.entryId,
      reason,
      input.replacement?.category ?? "",
      input.replacement?.title ?? "",
      input.replacement?.body ?? "",
      encodeStoredTags(input.replacement?.tags ?? []),
      encodeStoredFiles(input.replacement?.files ?? []),
      String(input.replacement?.pinned ?? false),
    ]);

    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
          if (guestShared) {
            return yield* new ProjectMemoryError({
              code: "access_denied",
              message: "Project memory is isolated from guest-shared threads.",
              projectId: input.projectId,
              denialReason: "guest_share",
            });
          }

          const state = yield* ensureAndReadStateInTx(environmentId, input.projectId, now);

          // Reject deletes attributed to a non-running, rolled-back, or rollback-pending run inside the write transaction.
          if (input.runId !== undefined && input.runId !== null) {
            const runStatusRows = yield* sql<{ readonly status: string }>`
              SELECT status
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${input.threadId} AND run_id = ${input.runId}
              LIMIT 1
            `;
            const runStatus = runStatusRows[0]?.status;
            if (runStatus !== undefined && !isActiveMemoryRunStatus(runStatus)) {
              return yield* new ProjectMemoryError({
                code: runStatus === "rolled_back" ? "revision_conflict" : "access_denied",
                message:
                  runStatus === "rolled_back"
                    ? `Run '${input.runId}' was already rolled back and cannot delete project memory.`
                    : `Run '${input.runId}' is not active (status: ${runStatus}) and cannot delete project memory.`,
                projectId: input.projectId,
              });
            }
            if (input.requireActiveRun === true && runStatus === undefined) {
              return yield* new ProjectMemoryError({
                code: "access_denied",
                message: `Run '${input.runId}' is not active on thread '${input.threadId}'.`,
                projectId: input.projectId,
              });
            }
            const pendingRbRows = yield* sql<{ readonly rollbackPending: number }>`
              SELECT rollback_pending AS "rollbackPending"
              FROM project_memory_capture_origins
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND run_id = ${input.runId}
              LIMIT 1
            `;
            if (Number(pendingRbRows[0]?.rollbackPending ?? 0) >= 1) {
              return yield* new ProjectMemoryError({
                code: "revision_conflict",
                message: `Run '${input.runId}' has a pending or reverted rollback and cannot delete project memory.`,
                projectId: input.projectId,
              });
            }
          } else if (input.requireActiveRun === true) {
            return yield* new ProjectMemoryError({
              code: "access_denied",
              message: "Project memory deletion requires an active run on the calling thread.",
              projectId: input.projectId,
            });
          }

          // Idempotent replay check per (runId, requestHash) so network retries never double-charge quota
          if (input.runId !== undefined && input.runId !== null) {
            const priorRows = yield* sql<{
              readonly tombstoneId: string;
              readonly deletedEntryId: string;
              readonly replacementEntryId: string | null;
              readonly deletedAtRevision: number;
            }>`
              SELECT
                tombstone_id AS "tombstoneId",
                deleted_entry_id AS "deletedEntryId",
                replacement_entry_id AS "replacementEntryId",
                deleted_at_revision AS "deletedAtRevision"
              FROM project_memory_tombstones
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND deleted_by_run_id = ${input.runId}
                AND request_hash = ${requestHash}
              LIMIT 1
            `;
            const prior = priorRows[0];
            if (prior !== undefined) {
              const repl =
                prior.replacementEntryId === null
                  ? null
                  : ((yield* fetchEntriesByIds(environmentId, input.projectId, [
                      ProjectMemoryEntryId.make(prior.replacementEntryId),
                    ]))[0] ?? null);
              yield* recordThreadExposureInTx(sql, {
                environmentId,
                threadId: input.threadId,
                domain: "project",
                exposedAt: now,
              });
              return {
                deletedEntryId: ProjectMemoryEntryId.make(prior.deletedEntryId),
                replacementEntry: repl !== null && repl.status === "active" ? repl : null,
                tombstoneId: ProjectMemoryTombstoneId.make(prior.tombstoneId),
                revision: Number(prior.deletedAtRevision),
                idempotentReplay: true,
              } satisfies ProjectMemoryDeleteByAgentResult;
            }

            const countRows = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM project_memory_tombstones
              WHERE environment_id = ${environmentId}
                AND project_id = ${input.projectId}
                AND deleted_by_run_id = ${input.runId}
            `;
            if (Number(countRows[0]?.count ?? 0) >= PROJECT_MEMORY_MAX_DELETES_PER_RUN) {
              return yield* new ProjectMemoryError({
                code: "rate_limit_exceeded",
                message: `Run '${input.runId}' exceeded ${PROJECT_MEMORY_MAX_DELETES_PER_RUN} project memory deletes.`,
                projectId: input.projectId,
              });
            }
          }

          const target = (yield* fetchEntriesByIds(environmentId, input.projectId, [
            input.entryId,
          ]))[0];
          if (target === undefined) {
            return yield* new ProjectMemoryError({
              code: "not_found",
              message: `Project memory entry '${input.entryId}' was not found.`,
              projectId: input.projectId,
            });
          }
          if (target.pinned === true && input.confirmPinned !== true) {
            return yield* new ProjectMemoryError({
              code: "pinned_confirmation_required",
              message: `Entry '${input.entryId}' is pinned. Pass confirmPinned=true with a verified conflict reason to delete it.`,
              projectId: input.projectId,
            });
          }

          const validatedReplacement =
            input.replacement === undefined
              ? null
              : yield* validateNormalizedDraft(
                  input.projectId,
                  {
                    category: input.replacement.category ?? target.category,
                    title: input.replacement.title,
                    body: input.replacement.body,
                    tags: input.replacement.tags,
                    files: input.replacement.files,
                    pinned: input.replacement.pinned === true,
                    source: {
                      kind: "agent_replace",
                      projectId: input.projectId,
                      threadId: input.threadId,
                      runId: input.runId ?? null,
                      providerDriver: input.providerDriver ?? null,
                      providerInstanceId: input.providerInstanceId ?? null,
                      capturedAt: now,
                    },
                  },
                  now,
                );

          const nextRevision = state.revision + 1;
          const tombstoneId = ProjectMemoryTombstoneId.make(
            `pmt_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`,
          );

          // Physically delete target entry (triggers automatically clean FTS5 search docs)
          yield* sql`
            DELETE FROM project_memory_entries
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND entry_id = ${input.entryId}
          `;

          let replacementEntry: ProjectMemoryActiveEntry | null = null;
          const protectedIds = new Set<string>();
          if (validatedReplacement !== null) {
            replacementEntry = yield* insertActiveEntryInTx({
              environmentId,
              projectId: input.projectId,
              entry: validatedReplacement,
              revision: nextRevision,
              generation: state.generation,
              now,
            });
            protectedIds.add(replacementEntry.id);
            const replBudget = yield* enforceActiveAndArchiveBudgetsInTx({
              environmentId,
              projectId: input.projectId,
              revision: nextRevision,
              generation: state.generation,
              now,
              protectedIds,
            });
            if (
              validatedReplacement.pinned &&
              replBudget.demotedPinnedIds.includes(replacementEntry.id)
            ) {
              return yield* new ProjectMemoryError({
                code: "budget_exceeded",
                message:
                  "Replacement project memory entry exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.",
                projectId: input.projectId,
              });
            }
          }

          const targetFactKey = computeFactKey({
            category: target.category,
            title: target.title,
          });
          const targetContentHash = computeMemoryContentHash({
            category: target.category,
            title: target.title,
            body: target.body,
            tags: target.tags,
          });
          yield* sql`
            INSERT INTO project_memory_tombstones (
              environment_id,
              project_id,
              tombstone_id,
              deleted_entry_id,
              deleted_category,
              fact_key,
              content_hash,
              deleted_files_json,
              deleted_source_run_id,
              deleted_by_thread_id,
              deleted_by_run_id,
              deleted_at_revision,
              deleted_at_generation,
              replacement_entry_id,
              reason,
              request_hash,
              delete_run_reverted_at,
              created_at
            )
            VALUES (
              ${environmentId},
              ${input.projectId},
              ${tombstoneId},
              ${input.entryId},
              ${target.category},
              ${targetFactKey},
              ${targetContentHash},
              ${encodeStoredFiles(target.files)},
              ${target.source.runId ?? null},
              ${input.threadId},
              ${input.runId ?? null},
              ${nextRevision},
              ${state.generation},
              ${replacementEntry?.id ?? null},
              ${reason},
              ${input.runId !== undefined && input.runId !== null ? requestHash : null},
              NULL,
              ${now}
            )
          `;

          // Invalidate any frozen snapshot that contained the deleted entry (wipes bytes & clears nonce)
          const snapshotRows = yield* sql<{
            readonly threadId: string;
            readonly appProviderThreadId: string;
            readonly providerInstanceId: string;
            readonly entryIdsJson: string;
          }>`
            SELECT
              thread_id AS "threadId",
              app_provider_thread_id AS "appProviderThreadId",
              provider_instance_id AS "providerInstanceId",
              entry_ids_json AS "entryIdsJson"
            FROM project_memory_frozen_snapshots
            WHERE environment_id = ${environmentId}
              AND project_id = ${input.projectId}
              AND content_invalidated = 0
          `;
          for (const snap of snapshotRows) {
            if (decodeStoredStringArray(snap.entryIdsJson).includes(input.entryId)) {
              yield* sql`
                UPDATE project_memory_frozen_snapshots
                SET
                  content_invalidated = 1,
                  delivery_nonce = NULL,
                  delivery_state = 'redeliverable-after-compaction',
                  rendered_content = '',
                  entry_count = 0,
                  byte_length = 0,
                  updated_at = ${now}
                WHERE environment_id = ${environmentId}
                  AND project_id = ${input.projectId}
                  AND thread_id = ${snap.threadId}
                  AND app_provider_thread_id = ${snap.appProviderThreadId}
                  AND provider_instance_id = ${snap.providerInstanceId}
              `;
            }
          }

          yield* sql`
            UPDATE project_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId} AND project_id = ${input.projectId}
          `;

          yield* recordThreadExposureInTx(sql, {
            environmentId,
            threadId: input.threadId,
            domain: "project",
            exposedAt: now,
          });

          return {
            deletedEntryId: input.entryId,
            replacementEntry,
            tombstoneId,
            revision: nextRevision,
            idempotentReplay: false,
          } satisfies ProjectMemoryDeleteByAgentResult;
        }),
      )
      .pipe(
        Effect.mapError(mapStorageError(input.projectId, "Failed to delete project memory entry.")),
        Effect.tap((outcome) =>
          outcome.idempotentReplay
            ? Effect.void
            : notifyRevisionChanged({
                environmentId,
                projectId: input.projectId,
                reason: "delete",
                updatedAt: now,
              }),
        ),
      );

    return result;
  });

  return ProjectMemoryService.of({
    resolveEnvironmentId,
    getSummary,
    listEntries,
    searchEntries,
    getEntriesByIds,
    setPinned,
    deleteEntryByAgent,
    getFrozenSnapshot,
    peekDeliverySnapshot,
    prepareDeliverySnapshot,
    markFrozenSnapshotDeliveryState,
    markFrozenSnapshotsCompacted,
    resetFrozenSnapshotForClear,
    renderActiveSnapshot,
    setMode,
    add,
    addBatch,
    commitCapture,
    supersede,
    archive,
    restore,
    clear,
    restoreCleared,
    purge,
    purgeForDeletedProject,
    exportMarkdown,
    importMarkdown,
    importManagedMarkdownFile,
    recordNote,
    listNotes,
    getReceipt,
    publishEvent,
    notifyRevisionChanged,
    subscribeEvents,
  });
});

export const layer = Layer.effect(ProjectMemoryService, make);
