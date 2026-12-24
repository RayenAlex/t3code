import {
  type EnvironmentId,
  ProjectId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ProjectMemoryDeliveryState,
  PROJECT_MEMORY_MAX_DELETE_REASON_CHARS,
  PROJECT_MEMORY_MIN_DELETE_REASON_CHARS,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  USER_MEMORY_DEFAULT_SEARCH_LIMIT,
  USER_MEMORY_MAX_ACTIVE_ENTRIES,
  USER_MEMORY_MAX_DELETES_PER_RUN,
  USER_MEMORY_MAX_ENTRY_BODY_BYTES,
  USER_MEMORY_MAX_ENTRY_BODY_CHARS,
  USER_MEMORY_MAX_ENTRY_TITLE_CHARS,
  USER_MEMORY_MAX_GET_BATCH_IDS,
  USER_MEMORY_MAX_PINNED_ENTRIES,
  USER_MEMORY_MAX_PINNED_SNAPSHOT_BYTES,
  USER_MEMORY_MAX_SEARCH_LIMIT,
  USER_MEMORY_MAX_SEARCH_RESPONSE_BYTES,
  USER_MEMORY_MAX_SNAPSHOT_BYTES,
  USER_MEMORY_MAX_TAGS_PER_ENTRY,
  USER_MEMORY_MAX_TAG_CHARS,
  type UserMemoryActiveEntry,
  type UserMemoryArchiveReason,
  type UserMemoryArchivedEntry,
  type UserMemoryEntry,
  UserMemoryEntryId,
  UserMemoryError,
  type UserMemoryFrozenSnapshot,
  UserMemorySource,
  UserMemoryTombstoneId,
} from "@t3tools/contracts/userMemory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveUserMemoryMode } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
} from "../memory/MemorySanitization.ts";
import { buildSearchSnippet, parseSearchTerms } from "../memory/MemorySearch.ts";
import {
  estimateOuterWrapperOverheadBytes,
  layoutSnapshot,
  type SnapshotLayoutResult,
} from "../memory/MemorySnapshot.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_LOCAL_ENVIRONMENT_ID = "environment:local" as EnvironmentId;
const USER_MEMORY_OUTER_WRAPPER_BYTES = estimateOuterWrapperOverheadBytes("user_memory");

const isUserMemoryError = Schema.is(UserMemoryError);

const StoredStringArraySchema = Schema.fromJsonString(Schema.Array(Schema.String));
const StoredSourceSchema = Schema.fromJsonString(UserMemorySource);

const encodeStoredStringArray = Schema.encodeSync(StoredStringArraySchema);
const decodeStoredStringArray = Schema.decodeUnknownSync(StoredStringArraySchema);
const encodeStoredSource = Schema.encodeSync(StoredSourceSchema);
const decodeStoredSource = Schema.decodeUnknownSync(StoredSourceSchema);

function decodeStoredStringArraySafe(raw: string): ReadonlyArray<string> {
  try {
    return decodeStoredStringArray(raw);
  } catch {
    return [];
  }
}

export interface UserMemorySearchHit {
  readonly id: UserMemoryEntryId;
  readonly status: "active" | "archived";
  readonly pinned: boolean;
  readonly title: string;
  readonly snippet: string;
  readonly tags: ReadonlyArray<string>;
  readonly updatedAt: string;
  readonly archiveReason?: UserMemoryArchiveReason | null | undefined;
}

export interface UserMemorySearchResult {
  readonly hits: ReadonlyArray<UserMemorySearchHit>;
  readonly totalMatched: number;
  readonly truncated: boolean;
  readonly usedFts: boolean;
}

export interface UserMemoryGetByIdsResult {
  readonly entries: ReadonlyArray<UserMemoryEntry>;
  readonly missingEntryIds: ReadonlyArray<UserMemoryEntryId>;
}

export interface UserMemoryWriteResult {
  readonly entry: UserMemoryActiveEntry;
  readonly deduplicated: boolean;
  readonly demotedPinnedIds: ReadonlyArray<UserMemoryEntryId>;
  readonly evictedEntryIds: ReadonlyArray<UserMemoryEntryId>;
  readonly revision: number;
}

export interface UserMemoryDeleteByAgentResult {
  readonly deletedEntryId: UserMemoryEntryId;
  readonly replacementEntry: UserMemoryActiveEntry | null;
  readonly tombstoneId: UserMemoryTombstoneId;
  readonly revision: number;
  readonly idempotentReplay: boolean;
}

export interface UserMemoryPeekDeliveryResult {
  readonly snapshot: UserMemoryFrozenSnapshot | null;
  readonly shouldDeliver: boolean;
}

export interface UserMemoryPrepareDeliveryResult {
  readonly snapshot: UserMemoryFrozenSnapshot | null;
  readonly shouldDeliver: boolean;
  readonly previousDeliveryState: ProjectMemoryDeliveryState | null;
  readonly previousDeliveryNonce?: string | null | undefined;
}

interface StateRow {
  readonly environmentId: string;
  readonly revision: number;
  readonly generation: number;
  readonly updatedAt: string;
}

interface EntryDbRow {
  readonly entryId: string;
  readonly status: "active" | "archived";
  readonly pinned: number;
  readonly pinnedAt: string | null;
  readonly lastRecalledAt: string | null;
  readonly title: string;
  readonly body: string;
  readonly tagsJson: string;
  readonly sourceJson: string;
  readonly supersedesEntryId: string | null;
  readonly supersededByEntryId: string | null;
  readonly archiveReason: UserMemoryArchiveReason | null;
  readonly archivedAt: string | null;
  readonly revision: number;
  readonly generation: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface FrozenSnapshotDbRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly appProviderThreadId: string;
  readonly providerInstanceId: string;
  readonly nativeThreadId: string | null;
  readonly revision: number;
  readonly generation: number;
  readonly deliveryState: ProjectMemoryDeliveryState;
  readonly entryCount: number;
  readonly pinnedCount: number;
  readonly collapsedCount: number;
  readonly archivedCount: number;
  readonly byteLength: number;
  readonly renderedContent: string;
  readonly deliveryNonce: string | null;
  readonly deliveryAttempted?: number | null;
  readonly contentInvalidated: number;
  readonly frozenAt: string;
  readonly lastDeliveredAt: string | null;
}

function decodeDbEntry(row: EntryDbRow): UserMemoryEntry {
  const base = {
    id: UserMemoryEntryId.make(row.entryId),
    title: row.title,
    body: row.body,
    tags: decodeStoredStringArray(row.tagsJson),
    pinned: Number(row.pinned) === 1,
    ...(row.pinnedAt === null ? {} : { pinnedAt: row.pinnedAt }),
    ...(row.lastRecalledAt === null ? {} : { lastRecalledAt: row.lastRecalledAt }),
    source: decodeStoredSource(row.sourceJson),
    ...(row.supersedesEntryId === null
      ? {}
      : { supersedesEntryId: UserMemoryEntryId.make(row.supersedesEntryId) }),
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
      ...(row.supersededByEntryId === null
        ? {}
        : { supersededByEntryId: UserMemoryEntryId.make(row.supersededByEntryId) }),
    } satisfies UserMemoryArchivedEntry;
  }
  return {
    ...base,
    status: "active",
  } satisfies UserMemoryActiveEntry;
}

function decodeFrozenSnapshotRow(row: FrozenSnapshotDbRow): UserMemoryFrozenSnapshot {
  return {
    environmentId: row.environmentId as EnvironmentId,
    threadId: row.threadId as ThreadId,
    appProviderThreadId: row.appProviderThreadId as ProviderThreadId,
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
  };
}

function layoutUserMemorySnapshot(input: {
  readonly revision: number;
  readonly generation: number;
  readonly entries: ReadonlyArray<UserMemoryActiveEntry>;
  readonly archivedCount: number;
  readonly protectedIds?: ReadonlySet<string> | undefined;
}): SnapshotLayoutResult {
  return layoutSnapshot({
    domain: "user",
    revision: input.revision,
    generation: input.generation,
    archivedCount: input.archivedCount,
    protectedIds: input.protectedIds,
    entries: input.entries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      body: entry.body,
      tags: entry.tags,
      pinned: entry.pinned,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      lastRecalledAt: entry.lastRecalledAt ?? null,
    })),
    budget: {
      maxActiveEntries: USER_MEMORY_MAX_ACTIVE_ENTRIES,
      maxPinnedEntries: USER_MEMORY_MAX_PINNED_ENTRIES,
      maxPinnedBytes: USER_MEMORY_MAX_PINNED_SNAPSHOT_BYTES,
      maxOuterBytes: USER_MEMORY_MAX_SNAPSHOT_BYTES,
      outerWrapperBytes: USER_MEMORY_OUTER_WRAPPER_BYTES,
    },
  });
}

function normalizeTags(raw: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of raw) {
    const trimmed = tag.trim();
    if (trimmed.length === 0 || trimmed.length > USER_MEMORY_MAX_TAG_CHARS) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= USER_MEMORY_MAX_TAGS_PER_ENTRY) break;
  }
  return out;
}

const readStateOptionalWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
) {
  const rows = yield* sql<StateRow>`
    SELECT
      environment_id AS "environmentId",
      revision,
      generation,
      updated_at AS "updatedAt"
    FROM user_memory_state
    WHERE environment_id = ${environmentId}
    LIMIT 1
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        ...row,
        revision: Number(row.revision),
        generation: Number(row.generation),
      };
});

const ensureAndReadStateWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
  now: string,
) {
  yield* sql`
    INSERT INTO user_memory_state (environment_id, revision, generation, updated_at)
    VALUES (${environmentId}, 0, 0, ${now})
    ON CONFLICT (environment_id) DO NOTHING
  `;
  const state = yield* readStateOptionalWithSql(sql, environmentId);
  if (state === null) {
    return yield* new UserMemoryError({
      code: "storage_error",
      message: "Failed to initialize user memory state row.",
    });
  }
  return state;
});

const selectActiveEntriesWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
) {
  const rows = yield* sql<EntryDbRow>`
    SELECT
      entry_id AS "entryId",
      status,
      pinned,
      pinned_at AS "pinnedAt",
      last_recalled_at AS "lastRecalledAt",
      title,
      body,
      tags_json AS "tagsJson",
      source_json AS "sourceJson",
      supersedes_entry_id AS "supersedesEntryId",
      superseded_by_entry_id AS "supersededByEntryId",
      archive_reason AS "archiveReason",
      archived_at AS "archivedAt",
      revision,
      generation,
      created_at AS "createdAt",
      updated_at AS "updatedAt"
    FROM user_memory_entries
    WHERE environment_id = ${environmentId}
      AND status = 'active'
    ORDER BY updated_at ASC, revision ASC, entry_id ASC
  `;
  return rows.map((row) => decodeDbEntry(row) as UserMemoryActiveEntry);
});

const enforceActiveBudgetWithSql = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly revision: number;
    readonly generation: number;
    readonly now: string;
    readonly protectedIds?: ReadonlySet<string> | undefined;
  },
) {
  const activeEntries = yield* selectActiveEntriesWithSql(sql, input.environmentId);
  const archivedRows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM user_memory_entries
    WHERE environment_id = ${input.environmentId}
      AND status = 'archived'
  `;
  const layout = layoutUserMemorySnapshot({
    revision: input.revision,
    generation: input.generation,
    entries: activeEntries,
    archivedCount: Number(archivedRows[0]?.count ?? 0),
    protectedIds: input.protectedIds,
  });

  if (layout.demotedPinnedIds.length > 0) {
    yield* sql`
      UPDATE user_memory_entries
      SET
        pinned = 0,
        pinned_at = NULL,
        pinned_by_thread_id = NULL,
        pinned_by_run_id = NULL,
        updated_at = ${input.now},
        revision = ${input.revision}
      WHERE environment_id = ${input.environmentId}
        AND ${sql.in("entry_id", layout.demotedPinnedIds)}
        AND status = 'active'
    `;
    yield* sql`
      DELETE FROM user_memory_pin_claims
      WHERE environment_id = ${input.environmentId}
        AND ${sql.in("entry_id", layout.demotedPinnedIds)}
    `;
  }
  if (layout.evictedActiveIds.length > 0) {
    // Permanent archive retention: overflow is moved to archived, never auto hard-deleted.
    yield* sql`
      UPDATE user_memory_entries
      SET
        status = 'archived',
        pinned = 0,
        pinned_at = NULL,
        pinned_by_thread_id = NULL,
        pinned_by_run_id = NULL,
        archive_reason = 'budget_evicted',
        archived_at = ${input.now},
        updated_at = ${input.now},
        revision = ${input.revision}
      WHERE environment_id = ${input.environmentId}
        AND ${sql.in("entry_id", layout.evictedActiveIds)}
        AND status = 'active'
    `;
    yield* sql`
      DELETE FROM user_memory_pin_claims
      WHERE environment_id = ${input.environmentId}
        AND ${sql.in("entry_id", layout.evictedActiveIds)}
    `;
  }
  return {
    demotedPinnedIds: layout.demotedPinnedIds.map((id) => UserMemoryEntryId.make(id)),
    evictedEntryIds: layout.evictedActiveIds.map((id) => UserMemoryEntryId.make(id)),
  };
});

const invalidateFrozenSnapshotsReferencingEntriesInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly entryIds: ReadonlySet<string>;
    readonly now: string;
  },
) {
  if (input.entryIds.size === 0) {
    return 0;
  }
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
    FROM user_memory_frozen_snapshots
    WHERE environment_id = ${input.environmentId}
      AND content_invalidated = 0
  `;
  let invalidatedSnapshotCount = 0;
  for (const snap of snapshotRows) {
    const snapIds = decodeStoredStringArraySafe(snap.entryIdsJson);
    if (snapIds.some((id) => input.entryIds.has(id))) {
      yield* sql`
        UPDATE user_memory_frozen_snapshots
        SET
          content_invalidated = 1,
          delivery_nonce = NULL,
          delivery_state = 'redeliverable-after-compaction',
          rendered_content = '',
          entry_count = 0,
          byte_length = 0,
          updated_at = ${input.now}
        WHERE environment_id = ${input.environmentId}
          AND thread_id = ${snap.threadId}
          AND app_provider_thread_id = ${snap.appProviderThreadId}
          AND provider_instance_id = ${snap.providerInstanceId}
      `;
      invalidatedSnapshotCount += 1;
    }
  }
  return invalidatedSnapshotCount;
});

export interface UserMemorySearchQueryRow extends EntryDbRow {
  readonly totalMatched: number;
  readonly matchScore: number;
}

export const searchEntriesQuery = (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly statusFilter: "all" | "active" | "archived";
    readonly useFts: boolean;
    readonly ftsMatch: string | null;
    readonly allTerms: ReadonlyArray<string>;
    readonly termsJson: string;
    readonly limit: number;
  },
) => {
  const ftsCandidatePredicate =
    input.useFts && input.ftsMatch !== null
      ? sql`
          AND e.entry_id IN (
            SELECT d.entry_id
            FROM user_memory_search_fts
            CROSS JOIN user_memory_search_docs AS d
            WHERE user_memory_search_fts.rowid = d.doc_id
              AND user_memory_search_fts MATCH ${input.ftsMatch}
              AND d.environment_id = ${input.environmentId}
          )
        `
      : sql``;

  const termsPredicate =
    input.allTerms.length === 0
      ? sql``
      : sql`
          AND NOT EXISTS (
            SELECT 1
            FROM json_each(${input.termsJson}) AS t
            WHERE instr(lower(replace(replace(e.title, char(8217), ''''), char(8216), '''')), t.value) = 0
              AND instr(lower(replace(replace(e.body,  char(8217), ''''), char(8216), '''')), t.value) = 0
              AND NOT EXISTS (
                SELECT 1 FROM json_each(e.tags_json) AS tg
                WHERE instr(lower(replace(replace(tg.value, char(8217), ''''), char(8216), '''')), t.value) > 0
              )
          )
        `;

  const scoreExpr =
    input.allTerms.length === 0
      ? sql`0`
      : sql`COALESCE((
          SELECT SUM(
            CASE WHEN instr(lower(replace(replace(e.title, char(8217), ''''), char(8216), '''')), t.value) > 0 THEN 6 ELSE 0 END +
            CASE WHEN EXISTS (
              SELECT 1 FROM json_each(e.tags_json) AS tg
              WHERE instr(lower(replace(replace(tg.value, char(8217), ''''), char(8216), '''')), t.value) > 0
            ) THEN 4 ELSE 0 END +
            CASE WHEN instr(lower(replace(replace(e.body,  char(8217), ''''), char(8216), '''')), t.value) > 0 THEN 2 ELSE 0 END
          )
          FROM json_each(${input.termsJson}) AS t
        ), 0)`;

  return sql<UserMemorySearchQueryRow>`
    WITH matched AS (
      SELECT
        e.entry_id AS "entryId",
        e.status,
        e.pinned,
        e.pinned_at AS "pinnedAt",
        e.last_recalled_at AS "lastRecalledAt",
        e.title,
        e.body,
        e.tags_json AS "tagsJson",
        e.source_json AS "sourceJson",
        e.supersedes_entry_id AS "supersedesEntryId",
        e.superseded_by_entry_id AS "supersededByEntryId",
        e.archive_reason AS "archiveReason",
        e.archived_at AS "archivedAt",
        e.revision,
        e.generation,
        e.created_at AS "createdAt",
        e.updated_at AS "updatedAt",
        (${scoreExpr}) AS "matchScore"
      FROM user_memory_entries AS e
      WHERE e.environment_id = ${input.environmentId}
        ${input.statusFilter === "all" ? sql`` : sql`AND e.status = ${input.statusFilter}`}
        ${ftsCandidatePredicate}
        ${termsPredicate}
    )
    SELECT
      m.*,
      COUNT(*) OVER() AS "totalMatched"
    FROM matched AS m
    ORDER BY
      m."matchScore" DESC,
      CASE WHEN m.status = 'active' THEN 0 ELSE 1 END ASC,
      m.pinned DESC,
      m."updatedAt" DESC,
      m."entryId" DESC
    LIMIT ${input.limit}
  `;
};

/** Marks runs as rollback_pending before external Git/provider revert to block racing user-memory writes. */
export const markUserMemoryRunsRollbackPendingInTx = Effect.fn(
  "UserMemoryService.markRunsRollbackPendingInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
    readonly now?: string;
  },
) {
  if (input.runIds.length === 0) return;
  const now = input.now ?? DateTime.formatIso(yield* DateTime.now);
  for (const runId of input.runIds) {
    yield* sql`
      INSERT INTO user_memory_rollback_pending (thread_id, run_id, created_at, reverted_at)
      VALUES (${input.threadId}, ${runId}, ${now}, NULL)
      ON CONFLICT (thread_id, run_id) DO NOTHING
    `;
  }
});

/** Clears pending rollback markers when external rollback aborts before retiring the runs. */
export const clearUserMemoryRunsRollbackPendingInTx = Effect.fn(
  "UserMemoryService.clearRunsRollbackPendingInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
  },
) {
  if (input.runIds.length === 0) return;
  yield* sql`
    DELETE FROM user_memory_rollback_pending
    WHERE thread_id = ${input.threadId}
      AND ${sql.in("run_id", input.runIds)}
      AND reverted_at IS NULL
  `;
});

const markUserMemoryRunsRollbackRevertedInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
    readonly now: string;
  },
) {
  if (input.runIds.length === 0) return;
  for (const runId of input.runIds) {
    yield* sql`
      INSERT INTO user_memory_rollback_pending (thread_id, run_id, created_at, reverted_at)
      VALUES (${input.threadId}, ${runId}, ${input.now}, ${input.now})
      ON CONFLICT (thread_id, run_id) DO UPDATE SET
        reverted_at = COALESCE(user_memory_rollback_pending.reverted_at, excluded.reverted_at)
    `;
  }
});

/**
 * Inside the enclosing transaction, archives committed user-memory writes/replacements attributed to
 * rolled-back runs, preserves tombstones with rollback metadata, bumps environment revision, and
 * invalidates frozen snapshots referencing any reverted entry.
 */
export const revertUserMemoryRolledBackRunsInTx = Effect.fn(
  "UserMemoryService.revertRolledBackRunsInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
    readonly now: string;
  },
) {
  if (input.runIds.length === 0) {
    return {
      revertedEntryCount: 0,
      invalidatedSnapshotCount: 0,
    };
  }

  yield* markUserMemoryRunsRollbackRevertedInTx(sql, {
    threadId: input.threadId,
    runIds: input.runIds,
    now: input.now,
  });

  yield* sql`
    UPDATE user_memory_tombstones
    SET delete_run_reverted_at = COALESCE(delete_run_reverted_at, ${input.now})
    WHERE deleted_by_thread_id = ${input.threadId}
      AND ${sql.in("deleted_by_run_id", input.runIds)}
  `;

  const affectedEntries = yield* sql<{
    readonly environmentId: string;
    readonly entryId: string;
    readonly status: "active" | "archived";
    readonly archiveReason: string | null;
  }>`
    SELECT
      environment_id AS "environmentId",
      entry_id AS "entryId",
      status,
      archive_reason AS "archiveReason"
    FROM user_memory_entries
    WHERE origin_thread_id = ${input.threadId}
      AND ${sql.in("origin_run_id", input.runIds)}
      AND source_kind IN ('explicit', 'agent_replace')
      AND (
        status = 'active'
        OR (status = 'archived' AND COALESCE(archive_reason, '') <> 'rollback_reverted')
      )
  `;

  const pinClaimRows = yield* sql<{
    readonly environmentId: string;
    readonly entryId: string;
  }>`
    SELECT DISTINCT
      c.environment_id AS "environmentId",
      c.entry_id AS "entryId"
    FROM user_memory_pin_claims AS c
    JOIN user_memory_entries AS e
      ON e.environment_id = c.environment_id
      AND e.entry_id = c.entry_id
    WHERE c.thread_id = ${input.threadId}
      AND ${sql.in("c.run_id", input.runIds)}
      AND e.status = 'active'
      AND e.pinned = 1
  `;

  const pinUpgradeEntries = yield* sql<{
    readonly environmentId: string;
    readonly entryId: string;
  }>`
    SELECT
      environment_id AS "environmentId",
      entry_id AS "entryId"
    FROM user_memory_entries
    WHERE pinned_by_thread_id = ${input.threadId}
      AND ${sql.in("pinned_by_run_id", input.runIds)}
      AND status = 'active'
      AND pinned = 1
  `;

  yield* sql`
    DELETE FROM user_memory_pin_claims
    WHERE thread_id = ${input.threadId}
      AND ${sql.in("run_id", input.runIds)}
  `;

  const supersededByRunEnvRows = yield* sql<{ readonly environmentId: string }>`
    SELECT DISTINCT environment_id AS "environmentId"
    FROM user_memory_entries
    WHERE superseded_by_thread_id = ${input.threadId}
      AND ${sql.in("superseded_by_run_id", input.runIds)}
      AND status = 'archived'
      AND archive_reason = 'superseded'
  `;

  const grouped = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly activeEntryIds: Array<string>;
      readonly archivedEntryIds: Array<string>;
      readonly pinUpgradeEntryIds: Array<string>;
    }
  >();
  const ensureGroup = (environmentId: string) => {
    let group = grouped.get(environmentId);
    if (group === undefined) {
      group = {
        environmentId: environmentId as EnvironmentId,
        activeEntryIds: [],
        archivedEntryIds: [],
        pinUpgradeEntryIds: [],
      };
      grouped.set(environmentId, group);
    }
    return group;
  };
  for (const row of affectedEntries) {
    const group = ensureGroup(row.environmentId);
    if (row.status === "active") {
      group.activeEntryIds.push(row.entryId);
    } else {
      group.archivedEntryIds.push(row.entryId);
    }
  }
  const seenPinUpgrades = new Set<string>();
  for (const row of [...pinClaimRows, ...pinUpgradeEntries]) {
    const key = `${row.environmentId}\0${row.entryId}`;
    if (seenPinUpgrades.has(key)) continue;
    seenPinUpgrades.add(key);
    ensureGroup(row.environmentId).pinUpgradeEntryIds.push(row.entryId);
  }
  for (const row of supersededByRunEnvRows) {
    ensureGroup(row.environmentId);
  }

  let revertedEntryCount = 0;
  let invalidatedSnapshotCount = 0;
  for (const group of grouped.values()) {
    const state = yield* ensureAndReadStateWithSql(sql, group.environmentId, input.now);
    const nextRevision = state.revision + 1;
    if (group.activeEntryIds.length > 0) {
      yield* sql`
        UPDATE user_memory_entries
        SET
          status = 'archived',
          pinned = 0,
          pinned_at = NULL,
          pinned_by_thread_id = NULL,
          pinned_by_run_id = NULL,
          archive_reason = 'rollback_reverted',
          archived_at = ${input.now},
          updated_at = ${input.now},
          revision = ${nextRevision}
        WHERE environment_id = ${group.environmentId}
          AND ${sql.in("entry_id", group.activeEntryIds)}
          AND status = 'active'
      `;
    }
    if (group.archivedEntryIds.length > 0) {
      yield* sql`
        UPDATE user_memory_entries
        SET
          archive_reason = 'rollback_reverted',
          pinned = 0,
          pinned_at = NULL,
          pinned_by_thread_id = NULL,
          pinned_by_run_id = NULL,
          updated_at = ${input.now},
          revision = ${nextRevision}
        WHERE environment_id = ${group.environmentId}
          AND ${sql.in("entry_id", group.archivedEntryIds)}
          AND status = 'archived'
      `;
    }

    const revertedIds = [...group.activeEntryIds, ...group.archivedEntryIds];
    if (revertedIds.length > 0) {
      yield* sql`
        DELETE FROM user_memory_pin_claims
        WHERE environment_id = ${group.environmentId}
          AND ${sql.in("entry_id", revertedIds)}
      `;
    }
    const revertedIdSet = new Set(revertedIds);
    const candidateUnpinIds = group.pinUpgradeEntryIds.filter((id) => !revertedIdSet.has(id));
    let revertedPinIds: ReadonlyArray<string> = [];
    if (candidateUnpinIds.length > 0) {
      const survivingClaimRows = yield* sql<{
        readonly entryId: string;
        readonly threadId: string;
        readonly runId: string;
      }>`
        SELECT
          entry_id AS "entryId",
          thread_id AS "threadId",
          run_id AS "runId"
        FROM user_memory_pin_claims
        WHERE environment_id = ${group.environmentId}
          AND ${sql.in("entry_id", candidateUnpinIds)}
      `;
      const survivingByEntry = new Map<
        string,
        { readonly threadId: string; readonly runId: string }
      >();
      for (const claim of survivingClaimRows) {
        if (!survivingByEntry.has(claim.entryId)) {
          survivingByEntry.set(claim.entryId, {
            threadId: claim.threadId,
            runId: claim.runId,
          });
        }
      }
      for (const [entryId, claim] of survivingByEntry) {
        yield* sql`
          UPDATE user_memory_entries
          SET
            pinned_by_thread_id = ${claim.threadId},
            pinned_by_run_id = ${claim.runId}
          WHERE environment_id = ${group.environmentId}
            AND entry_id = ${entryId}
            AND status = 'active'
            AND pinned = 1
        `;
      }
      const unpinIds = candidateUnpinIds.filter((id) => !survivingByEntry.has(id));
      if (unpinIds.length > 0) {
        const unpinnedRows = yield* sql<{ readonly entryId: string }>`
          UPDATE user_memory_entries
          SET
            pinned = 0,
            pinned_at = NULL,
            pinned_by_thread_id = NULL,
            pinned_by_run_id = NULL,
            updated_at = ${input.now},
            revision = ${nextRevision}
          WHERE environment_id = ${group.environmentId}
            AND ${sql.in("entry_id", unpinIds)}
            AND status = 'active'
            AND pinned = 1
          RETURNING entry_id AS "entryId"
        `;
        revertedPinIds = unpinnedRows.map((row) => row.entryId);
      }
    }

    // Restore active entries superseded by a reverted entry or a rolled-back dedupe supersede,
    // unless tombstoned, rolled back, or already duplicated by another surviving active entry.
    const runIdSet = new Set<string>(input.runIds);
    const supersedeMatchClause =
      revertedIds.length > 0
        ? sql`(
            ${sql.in("superseded_by_entry_id", revertedIds)}
            OR (
              superseded_by_thread_id = ${input.threadId}
              AND ${sql.in("superseded_by_run_id", input.runIds)}
            )
          )`
        : sql`(
            superseded_by_thread_id = ${input.threadId}
            AND ${sql.in("superseded_by_run_id", input.runIds)}
          )`;
    const supersededPredecessors = yield* sql<{
      readonly entryId: string;
      readonly originThreadId: string | null;
      readonly originRunId: string | null;
    }>`
      SELECT
        entry_id AS "entryId",
        origin_thread_id AS "originThreadId",
        origin_run_id AS "originRunId"
      FROM user_memory_entries
      WHERE environment_id = ${group.environmentId}
        AND status = 'archived'
        AND archive_reason = 'superseded'
        AND ${supersedeMatchClause}
        AND NOT EXISTS (
          SELECT 1
          FROM user_memory_tombstones AS tb
          WHERE tb.environment_id = user_memory_entries.environment_id
            AND tb.deleted_entry_id = user_memory_entries.entry_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM user_memory_entries AS act
          WHERE act.environment_id = user_memory_entries.environment_id
            AND act.status = 'active'
            AND act.content_hash = user_memory_entries.content_hash
            AND act.entry_id <> user_memory_entries.entry_id
        )
    `;
    const restoredPredecessorIds = supersededPredecessors
      .filter(
        (row) =>
          row.originThreadId !== input.threadId ||
          row.originRunId === null ||
          !runIdSet.has(row.originRunId),
      )
      .map((row) => row.entryId);

    let evictedOnRestoreIds: ReadonlyArray<UserMemoryEntryId> = [];
    if (restoredPredecessorIds.length > 0) {
      yield* sql`
        UPDATE user_memory_entries
        SET
          status = 'active',
          archive_reason = NULL,
          archived_at = NULL,
          superseded_by_entry_id = NULL,
          superseded_by_thread_id = NULL,
          superseded_by_run_id = NULL,
          generation = ${state.generation},
          updated_at = ${input.now},
          revision = ${nextRevision}
        WHERE environment_id = ${group.environmentId}
          AND ${sql.in("entry_id", restoredPredecessorIds)}
          AND status = 'archived'
          AND archive_reason = 'superseded'
      `;
      const restoreBudget = yield* enforceActiveBudgetWithSql(sql, {
        environmentId: group.environmentId,
        revision: nextRevision,
        generation: state.generation,
        now: input.now,
        protectedIds: new Set(restoredPredecessorIds),
      });
      evictedOnRestoreIds = restoreBudget.evictedEntryIds;
    }

    if (revertedIds.length > 0 || revertedPinIds.length > 0 || restoredPredecessorIds.length > 0) {
      invalidatedSnapshotCount += yield* invalidateFrozenSnapshotsReferencingEntriesInTx(sql, {
        environmentId: group.environmentId,
        entryIds: new Set([...revertedIds, ...revertedPinIds, ...evictedOnRestoreIds]),
        now: input.now,
      });

      yield* sql`
        UPDATE user_memory_state
        SET revision = ${nextRevision}, updated_at = ${input.now}
        WHERE environment_id = ${group.environmentId}
      `;
      revertedEntryCount +=
        revertedIds.length + revertedPinIds.length + restoredPredecessorIds.length;
    }
  }

  return {
    revertedEntryCount,
    invalidatedSnapshotCount,
  };
});

export class UserMemoryService extends Context.Service<
  UserMemoryService,
  {
    readonly resolveEnvironmentId: (
      explicit?: EnvironmentId,
    ) => Effect.Effect<EnvironmentId, UserMemoryError>;
    readonly searchEntries: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId?: ThreadId;
      readonly query?: string;
      readonly status?: "all" | "active" | "archived";
      readonly limit?: number;
      readonly forceTableScan?: boolean;
    }) => Effect.Effect<UserMemorySearchResult, UserMemoryError>;
    readonly getEntriesByIds: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId?: ThreadId;
      readonly originProjectId?: ProjectId | null;
      readonly entryIds: ReadonlyArray<UserMemoryEntryId>;
      readonly updateRecalledAt?: boolean;
    }) => Effect.Effect<UserMemoryGetByIdsResult, UserMemoryError>;
    readonly writeEntry: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly originProjectId?: ProjectId | null;
      readonly runId?: RunId | null;
      readonly providerDriver?: string | null;
      readonly providerInstanceId?: ProviderInstanceId | null;
      readonly title: string;
      readonly body: string;
      readonly tags?: ReadonlyArray<string>;
      readonly pinned?: boolean;
      readonly supersedesEntryId?: UserMemoryEntryId | null;
      readonly confirmPinned?: boolean;
      readonly requireActiveRun?: boolean;
    }) => Effect.Effect<UserMemoryWriteResult, UserMemoryError>;
    readonly deleteEntryByAgent: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly originProjectId?: ProjectId | null;
      readonly runId?: RunId | null;
      readonly providerDriver?: string | null;
      readonly providerInstanceId?: ProviderInstanceId | null;
      readonly entryId: UserMemoryEntryId;
      readonly reason: string;
      readonly confirmPinned?: boolean;
      readonly requireActiveRun?: boolean;
      readonly replacement?:
        | {
            readonly title: string;
            readonly body: string;
            readonly tags?: ReadonlyArray<string> | undefined;
            readonly pinned?: boolean | undefined;
          }
        | undefined;
    }) => Effect.Effect<UserMemoryDeleteByAgentResult, UserMemoryError>;
    readonly peekDeliverySnapshot: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly nativeThreadId?: string | null;
      readonly freshContext?: boolean;
      readonly forceRedeliverIfAccepted?: boolean;
    }) => Effect.Effect<UserMemoryPeekDeliveryResult, UserMemoryError>;
    readonly prepareDeliverySnapshot: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly nativeThreadId?: string | null;
      readonly freshContext?: boolean;
      readonly forceRedeliverIfAccepted?: boolean;
      readonly markInFlight?: boolean;
    }) => Effect.Effect<UserMemoryPrepareDeliveryResult, UserMemoryError>;
    readonly markFrozenSnapshotDeliveryState: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly deliveryState: ProjectMemoryDeliveryState;
      readonly nativeThreadId?: string | null;
      readonly expectedRevision?: number;
      readonly expectedGeneration?: number;
      readonly expectedDeliveryNonce?: string | null;
      readonly onlyIfCurrentStateIn?: ReadonlyArray<ProjectMemoryDeliveryState>;
    }) => Effect.Effect<boolean, UserMemoryError>;
    readonly markFrozenSnapshotsCompacted: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
    }) => Effect.Effect<boolean, UserMemoryError>;
    readonly resetFrozenSnapshotForClear: (input: {
      readonly environmentId?: EnvironmentId;
      readonly threadId: ThreadId;
      readonly appProviderThreadId: ProviderThreadId;
      readonly providerInstanceId: ProviderInstanceId;
    }) => Effect.Effect<boolean, UserMemoryError>;
  }
>()("t3/userMemory/UserMemoryService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const environmentIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const mapStorageError =
    (message: string) =>
    (cause: unknown): UserMemoryError =>
      isUserMemoryError(cause)
        ? cause
        : new UserMemoryError({
            code: "storage_error",
            message,
          });

  const resolveEnvironmentId: UserMemoryService["Service"]["resolveEnvironmentId"] = Effect.fn(
    "UserMemoryService.resolveEnvironmentId",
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
      if (raw.length > 0) return raw as EnvironmentId;
    }
    return DEFAULT_LOCAL_ENVIRONMENT_ID;
  });

  const readThreadProjectId = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly projectId: string }>`
      SELECT project_id AS "projectId"
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStorageError("Failed to read thread project attribution.")));
    const projectId = rows[0]?.projectId;
    return projectId !== undefined && projectId.length > 0 ? ProjectId.make(projectId) : null;
  });

  const readUserMemoryMode = Effect.fnUntraced(function* (input: {
    readonly originProjectId?: ProjectId | null | undefined;
    readonly threadId?: ThreadId | undefined;
  }) {
    const projectId =
      input.originProjectId !== undefined
        ? input.originProjectId
        : input.threadId !== undefined
          ? yield* readThreadProjectId(input.threadId)
          : null;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(mapStorageError("Failed to read user memory settings.")),
    );
    return resolveUserMemoryMode(settings, projectId).mode;
  });

  const readStateOptional = (environmentId: EnvironmentId) =>
    readStateOptionalWithSql(sql, environmentId);

  const ensureAndReadStateInTx = (environmentId: EnvironmentId, now: string) =>
    ensureAndReadStateWithSql(sql, environmentId, now);

  const assertRunWritableInTx = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId | null | undefined;
    readonly requireActiveRun?: boolean | undefined;
    readonly actionLabel: "modify" | "delete";
  }) {
    // Thread-level pending rollback fence blocks writes (including runId = null) while a rollback is uncommitted.
    const threadPendingUmRows = yield* sql<{ readonly runId: string }>`
      SELECT p.run_id AS "runId"
      FROM user_memory_rollback_pending AS p
      LEFT JOIN orchestration_v2_projection_runs AS r
        ON r.thread_id = p.thread_id AND r.run_id = p.run_id
      WHERE p.thread_id = ${input.threadId}
        AND p.reverted_at IS NULL
        AND COALESCE(r.status, '') <> 'rolled_back'
      LIMIT 1
    `;
    if (threadPendingUmRows.length > 0) {
      return yield* new UserMemoryError({
        code: "revision_conflict",
        message: `Thread '${input.threadId}' has a pending rollback (run '${threadPendingUmRows[0]!.runId}') and cannot ${input.actionLabel} user memory.`,
      });
    }
    const threadPendingPmRows = yield* sql<{ readonly runId: string }>`
      SELECT o.run_id AS "runId"
      FROM project_memory_capture_origins AS o
      LEFT JOIN orchestration_v2_projection_runs AS r
        ON r.thread_id = o.thread_id AND r.run_id = o.run_id
      WHERE o.thread_id = ${input.threadId}
        AND o.rollback_pending = 1
        AND COALESCE(r.status, '') <> 'rolled_back'
      LIMIT 1
    `;
    if (threadPendingPmRows.length > 0) {
      return yield* new UserMemoryError({
        code: "revision_conflict",
        message: `Thread '${input.threadId}' has a pending rollback (run '${threadPendingPmRows[0]!.runId}') and cannot ${input.actionLabel} user memory.`,
      });
    }

    if (input.runId !== undefined && input.runId !== null) {
      const runStatusRows = yield* sql<{ readonly status: string }>`
        SELECT status
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${input.threadId} AND run_id = ${input.runId}
        LIMIT 1
      `;
      const runStatus = runStatusRows[0]?.status;
      if (runStatus !== undefined && !isActiveMemoryRunStatus(runStatus)) {
        return yield* new UserMemoryError({
          code: runStatus === "rolled_back" ? "revision_conflict" : "access_denied",
          message:
            runStatus === "rolled_back"
              ? `Run '${input.runId}' was already rolled back and cannot ${input.actionLabel} user memory.`
              : `Run '${input.runId}' is not active (status: ${runStatus}) and cannot ${input.actionLabel} user memory.`,
        });
      }
      if (input.requireActiveRun === true && runStatus === undefined) {
        return yield* new UserMemoryError({
          code: "access_denied",
          message: `Run '${input.runId}' is not active on thread '${input.threadId}'.`,
        });
      }
      const pendingRows = yield* sql<{ readonly runId: string }>`
        SELECT run_id AS "runId"
        FROM user_memory_rollback_pending
        WHERE thread_id = ${input.threadId} AND run_id = ${input.runId}
        LIMIT 1
      `;
      if (pendingRows.length > 0) {
        return yield* new UserMemoryError({
          code: "revision_conflict",
          message: `Run '${input.runId}' has a pending rollback and cannot ${input.actionLabel} user memory.`,
        });
      }
      return;
    }
    if (input.requireActiveRun === true) {
      return yield* new UserMemoryError({
        code: "access_denied",
        message:
          input.actionLabel === "delete"
            ? "User memory deletion requires an active run on the calling thread."
            : "User memory write requires an active run on the calling thread.",
      });
    }
  });

  const fetchEntriesByIds = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    entryIds: ReadonlyArray<UserMemoryEntryId>,
  ) {
    if (entryIds.length === 0) return [] as ReadonlyArray<UserMemoryEntry>;
    const rows = yield* sql<EntryDbRow>`
      SELECT
        entry_id AS "entryId",
        status,
        pinned,
        pinned_at AS "pinnedAt",
        last_recalled_at AS "lastRecalledAt",
        title,
        body,
        tags_json AS "tagsJson",
        source_json AS "sourceJson",
        supersedes_entry_id AS "supersedesEntryId",
        superseded_by_entry_id AS "supersededByEntryId",
        archive_reason AS "archiveReason",
        archived_at AS "archivedAt",
        revision,
        generation,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM user_memory_entries
      WHERE environment_id = ${environmentId}
        AND ${sql.in("entry_id", entryIds)}
    `;
    const byId = new Map(rows.map((row) => [row.entryId, decodeDbEntry(row)]));
    const ordered: UserMemoryEntry[] = [];
    for (const id of entryIds) {
      const entry = byId.get(id);
      if (entry !== undefined) ordered.push(entry);
    }
    return ordered;
  });

  const selectActiveEntriesInTx = (environmentId: EnvironmentId) =>
    selectActiveEntriesWithSql(sql, environmentId);

  const readFrozenSnapshotRow = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly appProviderThreadId: ProviderThreadId;
    readonly providerInstanceId: ProviderInstanceId;
  }) {
    const rows = yield* sql<FrozenSnapshotDbRow>`
      SELECT
        environment_id AS "environmentId",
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
      FROM user_memory_frozen_snapshots
      WHERE environment_id = ${input.environmentId}
        AND thread_id = ${input.threadId}
        AND app_provider_thread_id = ${input.appProviderThreadId}
        AND provider_instance_id = ${input.providerInstanceId}
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const buildActiveSnapshotRenderInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly revision: number;
    readonly generation: number;
  }) {
    const entries = yield* selectActiveEntriesInTx(input.environmentId);
    const archivedRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM user_memory_entries
      WHERE environment_id = ${input.environmentId}
        AND status = 'archived'
    `;
    const archivedCount = Number(archivedRows[0]?.count ?? 0);
    const layout = layoutUserMemorySnapshot({
      revision: input.revision,
      generation: input.generation,
      entries,
      archivedCount,
    });
    return {
      entryIds: layout.activeEntryIds.map((id) => UserMemoryEntryId.make(id)),
      entryCount: layout.activeEntryIds.length,
      pinnedCount: layout.pinnedCount,
      collapsedCount: layout.collapsedCount,
      archivedCount: layout.archivedCount,
      byteLength: layout.innerByteLength,
      renderedContent: layout.renderedContent,
    };
  });

  const enforceActiveBudgetInTx = (input: {
    readonly environmentId: EnvironmentId;
    readonly revision: number;
    readonly generation: number;
    readonly now: string;
    readonly protectedIds?: ReadonlySet<string> | undefined;
  }) => enforceActiveBudgetWithSql(sql, input);

  const findActiveEntryByContentHashInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly contentHash: string;
    readonly excludeEntryId?: UserMemoryEntryId | undefined;
  }) {
    const rows = yield* sql<
      EntryDbRow & {
        readonly pinnedByThreadId: string | null;
        readonly pinnedByRunId: string | null;
      }
    >`
      SELECT
        entry_id AS "entryId",
        status,
        pinned,
        pinned_at AS "pinnedAt",
        pinned_by_thread_id AS "pinnedByThreadId",
        pinned_by_run_id AS "pinnedByRunId",
        last_recalled_at AS "lastRecalledAt",
        title,
        body,
        tags_json AS "tagsJson",
        source_json AS "sourceJson",
        supersedes_entry_id AS "supersedesEntryId",
        superseded_by_entry_id AS "supersededByEntryId",
        archive_reason AS "archiveReason",
        archived_at AS "archivedAt",
        revision,
        generation,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM user_memory_entries
      WHERE environment_id = ${input.environmentId}
        AND status = 'active'
        AND content_hash = ${input.contentHash}
        ${input.excludeEntryId === undefined ? sql`` : sql`AND entry_id <> ${input.excludeEntryId}`}
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined
      ? null
      : {
          entry: decodeDbEntry(row) as UserMemoryActiveEntry,
          pinnedByThreadId: row.pinnedByThreadId,
          pinnedByRunId: row.pinnedByRunId,
        };
  });

  const validateSupersedeTargetInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly supersedesEntryId: UserMemoryEntryId;
    readonly confirmPinned?: boolean | undefined;
  }) {
    const target = (yield* fetchEntriesByIds(input.environmentId, [input.supersedesEntryId]))[0];
    if (target === undefined) {
      return yield* new UserMemoryError({
        code: "not_found",
        message: `User memory entry '${input.supersedesEntryId}' was not found.`,
      });
    }
    if (target.status !== "active") {
      return yield* new UserMemoryError({
        code: "revision_conflict",
        message: `User memory entry '${input.supersedesEntryId}' is no longer active.`,
      });
    }
    if (target.pinned && input.confirmPinned !== true) {
      return yield* new UserMemoryError({
        code: "pinned_confirmation_required",
        message: `User memory entry '${input.supersedesEntryId}' is pinned. Pass confirmPinned=true to supersede it.`,
      });
    }
    return target;
  });

  const upgradeExistingEntryPinnedInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly existing: UserMemoryActiveEntry;
    readonly revision: number;
    readonly generation: number;
    readonly now: string;
    readonly budgetExceededMessage: string;
  }) {
    yield* sql`
      UPDATE user_memory_entries
      SET
        pinned = 1,
        pinned_at = ${input.now},
        pinned_by_thread_id = ${input.runId === null ? null : input.threadId},
        pinned_by_run_id = ${input.runId},
        updated_at = ${input.now},
        revision = ${input.revision}
      WHERE environment_id = ${input.environmentId}
        AND entry_id = ${input.existing.id}
        AND status = 'active'
    `;
    if (input.runId !== null) {
      yield* sql`
        INSERT OR IGNORE INTO user_memory_pin_claims (
          environment_id,
          entry_id,
          thread_id,
          run_id
        )
        VALUES (
          ${input.environmentId},
          ${input.existing.id},
          ${input.threadId},
          ${input.runId}
        )
      `;
    } else {
      yield* sql`
        DELETE FROM user_memory_pin_claims
        WHERE environment_id = ${input.environmentId}
          AND entry_id = ${input.existing.id}
      `;
    }
    const budget = yield* enforceActiveBudgetInTx({
      environmentId: input.environmentId,
      revision: input.revision,
      generation: input.generation,
      now: input.now,
      protectedIds: new Set([input.existing.id]),
    });
    if (budget.demotedPinnedIds.includes(input.existing.id)) {
      return yield* new UserMemoryError({
        code: "budget_exceeded",
        message: input.budgetExceededMessage,
      });
    }
    return {
      entry: {
        ...input.existing,
        pinned: true,
        pinnedAt: input.now,
        revision: input.revision,
        updatedAt: input.now,
      } satisfies UserMemoryActiveEntry,
      demotedPinnedIds: budget.demotedPinnedIds,
      evictedEntryIds: budget.evictedEntryIds,
    };
  });

  const transferPinOwnershipIfNeededInTx = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly entryId: UserMemoryEntryId;
    readonly existingPinnedByThreadId: string | null;
    readonly existingPinnedByRunId: string | null;
    readonly nextThreadId: ThreadId;
    readonly nextRunId: RunId | null;
  }) {
    if (input.existingPinnedByRunId === null) return;
    if (input.nextRunId === null) {
      yield* sql`
        DELETE FROM user_memory_pin_claims
        WHERE environment_id = ${input.environmentId}
          AND entry_id = ${input.entryId}
      `;
      yield* sql`
        UPDATE user_memory_entries
        SET
          pinned_by_thread_id = NULL,
          pinned_by_run_id = NULL
        WHERE environment_id = ${input.environmentId}
          AND entry_id = ${input.entryId}
          AND status = 'active'
          AND pinned = 1
      `;
      return;
    }
    if (
      input.existingPinnedByRunId === input.nextRunId &&
      input.existingPinnedByThreadId === input.nextThreadId
    ) {
      return;
    }
    if (input.existingPinnedByThreadId !== null) {
      yield* sql`
        INSERT OR IGNORE INTO user_memory_pin_claims (
          environment_id,
          entry_id,
          thread_id,
          run_id
        )
        VALUES (
          ${input.environmentId},
          ${input.entryId},
          ${input.existingPinnedByThreadId},
          ${input.existingPinnedByRunId}
        )
      `;
    }
    yield* sql`
      INSERT OR IGNORE INTO user_memory_pin_claims (
        environment_id,
        entry_id,
        thread_id,
        run_id
      )
      VALUES (
        ${input.environmentId},
        ${input.entryId},
        ${input.nextThreadId},
        ${input.nextRunId}
      )
    `;
  });

  const validateEntryFields = Effect.fnUntraced(function* (input: {
    readonly title: string;
    readonly body: string;
    readonly tags?: ReadonlyArray<string> | undefined;
  }) {
    const title = input.title.trim();
    const body = input.body.trim();
    const tags = normalizeTags(input.tags);
    if (title.length === 0 || title.length > USER_MEMORY_MAX_ENTRY_TITLE_CHARS) {
      return yield* new UserMemoryError({
        code: "budget_exceeded",
        message: `User memory title must be between 1 and ${USER_MEMORY_MAX_ENTRY_TITLE_CHARS} characters.`,
      });
    }
    if (
      body.length === 0 ||
      body.length > USER_MEMORY_MAX_ENTRY_BODY_CHARS ||
      utf8ByteLength(body) > USER_MEMORY_MAX_ENTRY_BODY_BYTES
    ) {
      return yield* new UserMemoryError({
        code: "budget_exceeded",
        message: `User memory body must be between 1 and ${USER_MEMORY_MAX_ENTRY_BODY_BYTES} UTF-8 bytes.`,
      });
    }
    if (
      containsHighConfidenceSecret(title) ||
      containsHighConfidenceSecret(body) ||
      tags.some(containsHighConfidenceSecret)
    ) {
      return yield* new UserMemoryError({
        code: "secret_rejected",
        message: "Refused to store potential plaintext secret or credential in user memory.",
      });
    }
    return { title, body, tags };
  });

  const searchEntries: UserMemoryService["Service"]["searchEntries"] = Effect.fn(
    "UserMemoryService.searchEntries",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const parsedQuery = parseSearchTerms(input.query);
    if (!parsedQuery.ok) {
      return yield* new UserMemoryError({
        code: "budget_exceeded",
        message: parsedQuery.reason,
      });
    }
    const limit = Math.min(
      USER_MEMORY_MAX_SEARCH_LIMIT,
      Math.max(1, input.limit ?? USER_MEMORY_DEFAULT_SEARCH_LIMIT),
    );
    const statusFilter = input.status ?? "all";
    const { allTerms, ftsMatch } = parsedQuery.parsed;

    const queryResult = yield* Effect.gen(function* () {
      const ftsAvailableRows =
        input.forceTableScan === true || ftsMatch === null
          ? []
          : yield* sql<{ readonly present: number }>`
              SELECT 1 AS present
              FROM sqlite_master
              WHERE type = 'table' AND name = 'user_memory_search_fts'
              LIMIT 1
            `;
      const useFts = ftsMatch !== null && ftsAvailableRows.length > 0;
      const termsJson = encodeStoredStringArray(allTerms);

      const rows = yield* searchEntriesQuery(sql, {
        environmentId,
        statusFilter,
        useFts,
        ftsMatch,
        allTerms,
        termsJson,
        limit,
      });

      const totalMatched = rows.length > 0 ? Number(rows[0]!.totalMatched) : 0;
      const hits: UserMemorySearchHit[] = [];
      let usedBytes = 256;
      let truncated = totalMatched > rows.length;

      for (const row of rows) {
        const entry = decodeDbEntry(row);
        const hit: UserMemorySearchHit = {
          id: entry.id,
          status: entry.status,
          pinned: entry.pinned,
          title: entry.title,
          snippet: buildSearchSnippet(entry.body, 180),
          tags: entry.tags,
          updatedAt: entry.updatedAt,
          ...(entry.status === "archived" ? { archiveReason: entry.archiveReason } : {}),
        };
        const hitBytes =
          utf8ByteLength(hit.id) +
          utf8ByteLength(hit.title) +
          utf8ByteLength(hit.snippet) +
          utf8ByteLength(encodeStoredStringArray(hit.tags)) +
          96;
        if (hits.length > 0 && usedBytes + hitBytes > USER_MEMORY_MAX_SEARCH_RESPONSE_BYTES) {
          truncated = true;
          break;
        }
        hits.push(hit);
        usedBytes += hitBytes;
      }

      return {
        hits,
        totalMatched,
        truncated,
        usedFts: useFts,
      } satisfies UserMemorySearchResult;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("Failed to search user memory entries.")),
    );

    if (input.threadId !== undefined && queryResult.hits.length > 0) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId!);
            if (guestShared) {
              return yield* new UserMemoryError({
                code: "access_denied",
                message: "User memory is isolated from guest-shared threads.",
                denialReason: "guest_share",
              });
            }
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.threadId!,
              domain: "user",
              exposedAt: now,
            });
          }),
        )
        .pipe(Effect.mapError(mapStorageError("Failed to record user memory exposure.")));
    }

    return queryResult;
  });

  const getEntriesByIds: UserMemoryService["Service"]["getEntriesByIds"] = Effect.fn(
    "UserMemoryService.getEntriesByIds",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const uniqueIds = [...new Set(input.entryIds)].slice(0, USER_MEMORY_MAX_GET_BATCH_IDS);
    if (uniqueIds.length === 0) {
      return { entries: [], missingEntryIds: [] } satisfies UserMemoryGetByIdsResult;
    }
    const mode = yield* readUserMemoryMode({
      originProjectId: input.originProjectId,
      threadId: input.threadId,
    });
    const shouldWriteRecall = input.updateRecalledAt !== false && mode === "auto";

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.threadId !== undefined) {
            const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
            if (guestShared) {
              return yield* new UserMemoryError({
                code: "access_denied",
                message: "User memory is isolated from guest-shared threads.",
                denialReason: "guest_share",
              });
            }
          }
          const entries = yield* fetchEntriesByIds(environmentId, uniqueIds);
          const foundSet = new Set(entries.map((entry) => entry.id));
          const missingEntryIds = uniqueIds.filter((id) => !foundSet.has(id));
          if (shouldWriteRecall && entries.length > 0) {
            yield* sql`
              UPDATE user_memory_entries
              SET last_recalled_at = ${now}
              WHERE environment_id = ${environmentId}
                AND ${sql.in("entry_id", [...foundSet])}
            `;
          }
          if (input.threadId !== undefined && entries.length > 0) {
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.threadId,
              domain: "user",
              exposedAt: now,
            });
          }
          return {
            entries: entries.map((entry) =>
              shouldWriteRecall ? { ...entry, lastRecalledAt: now } : entry,
            ),
            missingEntryIds,
          } satisfies UserMemoryGetByIdsResult;
        }),
      )
      .pipe(Effect.mapError(mapStorageError("Failed to fetch user memory entries.")));
  });

  const writeEntry: UserMemoryService["Service"]["writeEntry"] = Effect.fn(
    "UserMemoryService.writeEntry",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const mode = yield* readUserMemoryMode({
      originProjectId: input.originProjectId,
      threadId: input.threadId,
    });
    if (mode !== "auto") {
      return yield* new UserMemoryError({
        code: "mode_disabled",
        message: `Writing user memory requires 'auto' mode (current: '${mode}').`,
        denialReason: mode === "off" ? "mode_off" : "mode_read_only",
      });
    }

    const validated = yield* validateEntryFields(input);
    const factKey = computeFactKey({ title: validated.title });
    const contentHash = computeMemoryContentHash({
      title: validated.title,
      body: validated.body,
      tags: validated.tags,
    });
    const pinned = input.pinned === true;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
          if (guestShared) {
            return yield* new UserMemoryError({
              code: "access_denied",
              message: "User memory is isolated from guest-shared threads.",
              denialReason: "guest_share",
            });
          }
          const state = yield* ensureAndReadStateInTx(environmentId, now);
          yield* assertRunWritableInTx({
            threadId: input.threadId,
            runId: input.runId,
            requireActiveRun: input.requireActiveRun,
            actionLabel: "modify",
          });

          const supersedesEntryId = input.supersedesEntryId ?? null;
          const existingMatch = yield* findActiveEntryByContentHashInTx({
            environmentId,
            contentHash,
          });
          if (existingMatch !== null) {
            const existing = existingMatch.entry;
            const shouldSupersedeOther =
              supersedesEntryId !== null && supersedesEntryId !== existing.id;
            if (shouldSupersedeOther) {
              yield* validateSupersedeTargetInTx({
                environmentId,
                supersedesEntryId,
                confirmPinned: input.confirmPinned,
              });
              const nextRevision = state.revision + 1;
              yield* sql`
                UPDATE user_memory_entries
                SET
                  status = 'archived',
                  pinned = 0,
                  pinned_at = NULL,
                  pinned_by_thread_id = NULL,
                  pinned_by_run_id = NULL,
                  archive_reason = 'superseded',
                  superseded_by_entry_id = ${existing.id},
                  superseded_by_thread_id = ${input.threadId},
                  superseded_by_run_id = ${input.runId ?? null},
                  archived_at = ${now},
                  updated_at = ${now},
                  revision = ${nextRevision}
                WHERE environment_id = ${environmentId}
                  AND entry_id = ${supersedesEntryId}
                  AND status = 'active'
              `;
              yield* sql`
                DELETE FROM user_memory_pin_claims
                WHERE environment_id = ${environmentId}
                  AND entry_id = ${supersedesEntryId}
              `;
              let returnedEntry = existing;
              let demotedPinnedIds: ReadonlyArray<UserMemoryEntryId> = [];
              let evictedEntryIds: ReadonlyArray<UserMemoryEntryId> = [];
              if (pinned && !existing.pinned) {
                const upgraded = yield* upgradeExistingEntryPinnedInTx({
                  environmentId,
                  threadId: input.threadId,
                  runId: input.runId ?? null,
                  existing,
                  revision: nextRevision,
                  generation: state.generation,
                  now,
                  budgetExceededMessage:
                    "User memory entry exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.",
                });
                returnedEntry = upgraded.entry;
                demotedPinnedIds = upgraded.demotedPinnedIds;
                evictedEntryIds = upgraded.evictedEntryIds;
              } else {
                if (pinned && existing.pinned) {
                  yield* transferPinOwnershipIfNeededInTx({
                    environmentId,
                    entryId: existing.id,
                    existingPinnedByThreadId: existingMatch.pinnedByThreadId,
                    existingPinnedByRunId: existingMatch.pinnedByRunId,
                    nextThreadId: input.threadId,
                    nextRunId: input.runId ?? null,
                  });
                }
                const budget = yield* enforceActiveBudgetInTx({
                  environmentId,
                  revision: nextRevision,
                  generation: state.generation,
                  now,
                  protectedIds: new Set([existing.id]),
                });
                demotedPinnedIds = budget.demotedPinnedIds;
                evictedEntryIds = budget.evictedEntryIds;
              }
              yield* invalidateFrozenSnapshotsReferencingEntriesInTx(sql, {
                environmentId,
                entryIds: new Set([supersedesEntryId, ...evictedEntryIds]),
                now,
              });
              yield* sql`
                UPDATE user_memory_state
                SET revision = ${nextRevision}, updated_at = ${now}
                WHERE environment_id = ${environmentId}
              `;
              yield* recordThreadExposureInTx(sql, {
                environmentId,
                threadId: input.threadId,
                domain: "user",
                exposedAt: now,
              });
              return {
                entry: returnedEntry,
                deduplicated: true,
                demotedPinnedIds,
                evictedEntryIds,
                revision: nextRevision,
              } satisfies UserMemoryWriteResult;
            }

            if (pinned && !existing.pinned) {
              const upgradeRevision = state.revision + 1;
              const upgraded = yield* upgradeExistingEntryPinnedInTx({
                environmentId,
                threadId: input.threadId,
                runId: input.runId ?? null,
                existing,
                revision: upgradeRevision,
                generation: state.generation,
                now,
                budgetExceededMessage:
                  "User memory entry exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.",
              });
              yield* sql`
                UPDATE user_memory_state
                SET revision = ${upgradeRevision}, updated_at = ${now}
                WHERE environment_id = ${environmentId}
              `;
              yield* recordThreadExposureInTx(sql, {
                environmentId,
                threadId: input.threadId,
                domain: "user",
                exposedAt: now,
              });
              return {
                entry: upgraded.entry,
                deduplicated: true,
                demotedPinnedIds: upgraded.demotedPinnedIds,
                evictedEntryIds: upgraded.evictedEntryIds,
                revision: upgradeRevision,
              } satisfies UserMemoryWriteResult;
            }
            if (pinned && existing.pinned) {
              yield* transferPinOwnershipIfNeededInTx({
                environmentId,
                entryId: existing.id,
                existingPinnedByThreadId: existingMatch.pinnedByThreadId,
                existingPinnedByRunId: existingMatch.pinnedByRunId,
                nextThreadId: input.threadId,
                nextRunId: input.runId ?? null,
              });
            }
            yield* recordThreadExposureInTx(sql, {
              environmentId,
              threadId: input.threadId,
              domain: "user",
              exposedAt: now,
            });
            return {
              entry: existing,
              deduplicated: true,
              demotedPinnedIds: [],
              evictedEntryIds: [],
              revision: state.revision,
            } satisfies UserMemoryWriteResult;
          }

          if (supersedesEntryId !== null) {
            yield* validateSupersedeTargetInTx({
              environmentId,
              supersedesEntryId,
              confirmPinned: input.confirmPinned,
            });
          }

          const nextRevision = state.revision + 1;
          const entryId = UserMemoryEntryId.make(
            `ume_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`,
          );
          const source: UserMemorySource = {
            kind: "explicit",
            originProjectId: input.originProjectId ?? null,
            originThreadId: input.threadId,
            originRunId: input.runId ?? null,
            providerDriver: input.providerDriver ?? null,
            providerInstanceId: input.providerInstanceId ?? null,
            capturedAt: now,
          };

          yield* sql`
            INSERT INTO user_memory_entries (
              environment_id,
              entry_id,
              status,
              pinned,
              pinned_at,
              last_recalled_at,
              title,
              body,
              tags_json,
              source_json,
              source_kind,
              origin_project_id,
              origin_thread_id,
              origin_run_id,
              supersedes_entry_id,
              superseded_by_entry_id,
              archive_reason,
              archived_at,
              fact_key,
              content_hash,
              revision,
              generation,
              created_at,
              updated_at
            )
            VALUES (
              ${environmentId},
              ${entryId},
              'active',
              ${pinned ? 1 : 0},
              ${pinned ? now : null},
              NULL,
              ${validated.title},
              ${validated.body},
              ${encodeStoredStringArray(validated.tags)},
              ${encodeStoredSource(source)},
              ${source.kind},
              ${input.originProjectId ?? null},
              ${input.threadId},
              ${input.runId ?? null},
              ${supersedesEntryId},
              NULL,
              NULL,
              NULL,
              ${factKey},
              ${contentHash},
              ${nextRevision},
              ${state.generation},
              ${now},
              ${now}
            )
          `;

          if (supersedesEntryId !== null) {
            yield* sql`
              UPDATE user_memory_entries
              SET
                status = 'archived',
                pinned = 0,
                pinned_at = NULL,
                pinned_by_thread_id = NULL,
                pinned_by_run_id = NULL,
                archive_reason = 'superseded',
                superseded_by_entry_id = ${entryId},
                superseded_by_thread_id = ${input.threadId},
                superseded_by_run_id = ${input.runId ?? null},
                archived_at = ${now},
                updated_at = ${now},
                revision = ${nextRevision}
              WHERE environment_id = ${environmentId}
                AND entry_id = ${supersedesEntryId}
                AND status = 'active'
            `;
            yield* sql`
              DELETE FROM user_memory_pin_claims
              WHERE environment_id = ${environmentId}
                AND entry_id = ${supersedesEntryId}
            `;
          }

          const budget = yield* enforceActiveBudgetInTx({
            environmentId,
            revision: nextRevision,
            generation: state.generation,
            now,
            protectedIds: new Set([entryId]),
          });
          if (pinned && budget.demotedPinnedIds.includes(entryId)) {
            return yield* new UserMemoryError({
              code: "budget_exceeded",
              message:
                "User memory entry exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.",
            });
          }

          if (supersedesEntryId !== null) {
            yield* invalidateFrozenSnapshotsReferencingEntriesInTx(sql, {
              environmentId,
              entryIds: new Set([supersedesEntryId]),
              now,
            });
          }

          yield* sql`
            UPDATE user_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId}
          `;

          yield* recordThreadExposureInTx(sql, {
            environmentId,
            threadId: input.threadId,
            domain: "user",
            exposedAt: now,
          });

          const created: UserMemoryActiveEntry = {
            id: entryId,
            status: "active",
            title: validated.title,
            body: validated.body,
            tags: validated.tags,
            pinned,
            ...(pinned ? { pinnedAt: now } : {}),
            source,
            ...(supersedesEntryId !== null ? { supersedesEntryId } : {}),
            revision: nextRevision,
            generation: state.generation,
            createdAt: now,
            updatedAt: now,
          };

          return {
            entry: created,
            deduplicated: false,
            demotedPinnedIds: budget.demotedPinnedIds,
            evictedEntryIds: budget.evictedEntryIds,
            revision: nextRevision,
          } satisfies UserMemoryWriteResult;
        }),
      )
      .pipe(Effect.mapError(mapStorageError("Failed to write user memory entry.")));
  });

  const deleteEntryByAgent: UserMemoryService["Service"]["deleteEntryByAgent"] = Effect.fn(
    "UserMemoryService.deleteEntryByAgent",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const mode = yield* readUserMemoryMode({
      originProjectId: input.originProjectId,
      threadId: input.threadId,
    });
    if (mode !== "auto") {
      return yield* new UserMemoryError({
        code: "mode_disabled",
        message: `Deleting user memory requires 'auto' mode (current: '${mode}').`,
        denialReason: mode === "off" ? "mode_off" : "mode_read_only",
      });
    }

    const reason = input.reason.trim();
    if (
      reason.length < PROJECT_MEMORY_MIN_DELETE_REASON_CHARS ||
      reason.length > PROJECT_MEMORY_MAX_DELETE_REASON_CHARS
    ) {
      return yield* new UserMemoryError({
        code: "budget_exceeded",
        message: `Delete reason must be between ${PROJECT_MEMORY_MIN_DELETE_REASON_CHARS} and ${PROJECT_MEMORY_MAX_DELETE_REASON_CHARS} characters.`,
      });
    }

    if (containsHighConfidenceSecret(reason)) {
      return yield* new UserMemoryError({
        code: "secret_rejected",
        message: "Refused to store potential plaintext secret or credential in deletion reason.",
      });
    }

    const validatedReplacement =
      input.replacement === undefined ? null : yield* validateEntryFields(input.replacement);

    const requestHash = computeRequestHash([
      input.entryId,
      reason,
      input.replacement?.title ?? "",
      input.replacement?.body ?? "",
      encodeStoredStringArray(input.replacement?.tags ?? []),
      String(input.replacement?.pinned ?? false),
    ]);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const guestShared = yield* hasGuestShareInAncestryInTx(sql, input.threadId);
          if (guestShared) {
            return yield* new UserMemoryError({
              code: "access_denied",
              message: "User memory is isolated from guest-shared threads.",
              denialReason: "guest_share",
            });
          }
          const state = yield* ensureAndReadStateInTx(environmentId, now);

          yield* assertRunWritableInTx({
            threadId: input.threadId,
            runId: input.runId,
            requireActiveRun: input.requireActiveRun,
            actionLabel: "delete",
          });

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
              FROM user_memory_tombstones
              WHERE environment_id = ${environmentId}
                AND deleted_by_run_id = ${input.runId}
                AND request_hash = ${requestHash}
              LIMIT 1
            `;
            const prior = priorRows[0];
            if (prior !== undefined) {
              const repl =
                prior.replacementEntryId === null
                  ? null
                  : ((yield* fetchEntriesByIds(environmentId, [
                      UserMemoryEntryId.make(prior.replacementEntryId),
                    ]))[0] ?? null);
              yield* recordThreadExposureInTx(sql, {
                environmentId,
                threadId: input.threadId,
                domain: "user",
                exposedAt: now,
              });
              return {
                deletedEntryId: UserMemoryEntryId.make(prior.deletedEntryId),
                replacementEntry: repl !== null && repl.status === "active" ? repl : null,
                tombstoneId: UserMemoryTombstoneId.make(prior.tombstoneId),
                revision: Number(prior.deletedAtRevision),
                idempotentReplay: true,
              } satisfies UserMemoryDeleteByAgentResult;
            }

            const countRows = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM user_memory_tombstones
              WHERE environment_id = ${environmentId}
                AND deleted_by_run_id = ${input.runId}
            `;
            if (Number(countRows[0]?.count ?? 0) >= USER_MEMORY_MAX_DELETES_PER_RUN) {
              return yield* new UserMemoryError({
                code: "rate_limit_exceeded",
                message: `Run '${input.runId}' exceeded ${USER_MEMORY_MAX_DELETES_PER_RUN} user memory deletes.`,
              });
            }
          }

          const target = (yield* fetchEntriesByIds(environmentId, [input.entryId]))[0];
          if (target === undefined) {
            return yield* new UserMemoryError({
              code: "not_found",
              message: `User memory entry '${input.entryId}' was not found.`,
            });
          }
          if (target.pinned && input.confirmPinned !== true) {
            return yield* new UserMemoryError({
              code: "pinned_confirmation_required",
              message: `User memory entry '${input.entryId}' is pinned. Pass confirmPinned=true to delete it.`,
            });
          }

          const nextRevision = state.revision + 1;
          const tombstoneId = UserMemoryTombstoneId.make(
            `umt_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`,
          );

          yield* sql`
            DELETE FROM user_memory_entries
            WHERE environment_id = ${environmentId}
              AND entry_id = ${input.entryId}
          `;
          yield* sql`
            DELETE FROM user_memory_pin_claims
            WHERE environment_id = ${environmentId}
              AND entry_id = ${input.entryId}
          `;

          let replacementEntry: UserMemoryActiveEntry | null = null;
          if (validatedReplacement !== null) {
            const replPinned = input.replacement?.pinned === true;
            const replContentHash = computeMemoryContentHash({
              title: validatedReplacement.title,
              body: validatedReplacement.body,
              tags: validatedReplacement.tags,
            });
            const existingReplMatch = yield* findActiveEntryByContentHashInTx({
              environmentId,
              contentHash: replContentHash,
              excludeEntryId: input.entryId,
            });
            if (existingReplMatch !== null) {
              const existingRepl = existingReplMatch.entry;
              if (replPinned && !existingRepl.pinned) {
                const upgraded = yield* upgradeExistingEntryPinnedInTx({
                  environmentId,
                  threadId: input.threadId,
                  runId: input.runId ?? null,
                  existing: existingRepl,
                  revision: nextRevision,
                  generation: state.generation,
                  now,
                  budgetExceededMessage:
                    "Replacement user memory entry exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.",
                });
                replacementEntry = upgraded.entry;
              } else {
                if (replPinned && existingRepl.pinned) {
                  yield* transferPinOwnershipIfNeededInTx({
                    environmentId,
                    entryId: existingRepl.id,
                    existingPinnedByThreadId: existingReplMatch.pinnedByThreadId,
                    existingPinnedByRunId: existingReplMatch.pinnedByRunId,
                    nextThreadId: input.threadId,
                    nextRunId: input.runId ?? null,
                  });
                }
                replacementEntry = existingRepl;
              }
            } else {
              const replId = UserMemoryEntryId.make(
                `ume_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`,
              );
              const replSource: UserMemorySource = {
                kind: "agent_replace",
                originProjectId: input.originProjectId ?? null,
                originThreadId: input.threadId,
                originRunId: input.runId ?? null,
                providerDriver: input.providerDriver ?? null,
                providerInstanceId: input.providerInstanceId ?? null,
                capturedAt: now,
              };
              const replFactKey = computeFactKey({ title: validatedReplacement.title });
              yield* sql`
                INSERT INTO user_memory_entries (
                  environment_id,
                  entry_id,
                  status,
                  pinned,
                  pinned_at,
                  last_recalled_at,
                  title,
                  body,
                  tags_json,
                  source_json,
                  source_kind,
                  origin_project_id,
                  origin_thread_id,
                  origin_run_id,
                  supersedes_entry_id,
                  superseded_by_entry_id,
                  archive_reason,
                  archived_at,
                  fact_key,
                  content_hash,
                  revision,
                  generation,
                  created_at,
                  updated_at
                )
                VALUES (
                  ${environmentId},
                  ${replId},
                  'active',
                  ${replPinned ? 1 : 0},
                  ${replPinned ? now : null},
                  NULL,
                  ${validatedReplacement.title},
                  ${validatedReplacement.body},
                  ${encodeStoredStringArray(validatedReplacement.tags)},
                  ${encodeStoredSource(replSource)},
                  ${replSource.kind},
                  ${input.originProjectId ?? null},
                  ${input.threadId},
                  ${input.runId ?? null},
                  NULL,
                  NULL,
                  NULL,
                  NULL,
                  ${replFactKey},
                  ${replContentHash},
                  ${nextRevision},
                  ${state.generation},
                  ${now},
                  ${now}
                )
              `;
              replacementEntry = {
                id: replId,
                status: "active",
                title: validatedReplacement.title,
                body: validatedReplacement.body,
                tags: validatedReplacement.tags,
                pinned: replPinned,
                ...(replPinned ? { pinnedAt: now } : {}),
                source: replSource,
                revision: nextRevision,
                generation: state.generation,
                createdAt: now,
                updatedAt: now,
              };
              const replBudget = yield* enforceActiveBudgetInTx({
                environmentId,
                revision: nextRevision,
                generation: state.generation,
                now,
                protectedIds: new Set([replId]),
              });
              if (replPinned && replBudget.demotedPinnedIds.includes(replId)) {
                return yield* new UserMemoryError({
                  code: "budget_exceeded",
                  message:
                    "Replacement user memory entry exceeds the pinned snapshot byte budget after XML escaping and cannot be pinned.",
                });
              }
            }
          }

          yield* sql`
            INSERT INTO user_memory_tombstones (
              environment_id,
              tombstone_id,
              deleted_entry_id,
              fact_key,
              content_hash,
              deleted_by_thread_id,
              deleted_by_run_id,
              deleted_at_revision,
              deleted_at_generation,
              replacement_entry_id,
              reason,
              request_hash,
              created_at
            )
            VALUES (
              ${environmentId},
              ${tombstoneId},
              ${input.entryId},
              ${computeFactKey({ title: target.title })},
              ${computeMemoryContentHash({
                title: target.title,
                body: target.body,
                tags: target.tags,
              })},
              ${input.threadId},
              ${input.runId ?? null},
              ${nextRevision},
              ${state.generation},
              ${replacementEntry?.id ?? null},
              ${reason},
              ${input.runId !== undefined && input.runId !== null ? requestHash : null},
              ${now}
            )
          `;

          // Invalidate any frozen snapshot containing the deleted entry so stale snapshots never redeliver.
          yield* invalidateFrozenSnapshotsReferencingEntriesInTx(sql, {
            environmentId,
            entryIds: new Set([input.entryId]),
            now,
          });

          yield* sql`
            UPDATE user_memory_state
            SET revision = ${nextRevision}, updated_at = ${now}
            WHERE environment_id = ${environmentId}
          `;

          yield* recordThreadExposureInTx(sql, {
            environmentId,
            threadId: input.threadId,
            domain: "user",
            exposedAt: now,
          });

          return {
            deletedEntryId: input.entryId,
            replacementEntry,
            tombstoneId,
            revision: nextRevision,
            idempotentReplay: false,
          } satisfies UserMemoryDeleteByAgentResult;
        }),
      )
      .pipe(Effect.mapError(mapStorageError("Failed to delete user memory entry.")));
  });

  const hasActiveEntryInTx = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const rows = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit
      FROM user_memory_entries
      WHERE environment_id = ${environmentId}
        AND status = 'active'
      LIMIT 1
    `;
    return rows.length > 0;
  });

  const evaluateFrozenAction = (input: {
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
    return { kind: action.kind, existing } as const;
  };

  const peekDeliverySnapshot: UserMemoryService["Service"]["peekDeliverySnapshot"] = Effect.fn(
    "UserMemoryService.peekDeliverySnapshot",
  )(function* (input) {
    const environmentId = yield* resolveEnvironmentId(input.environmentId);
    const now = yield* nowIso;
    const nativeThreadId = input.nativeThreadId ?? null;
    return yield* Effect.gen(function* () {
      const state = yield* readStateOptional(environmentId);
      const currentRevision = state?.revision ?? 0;
      const currentGeneration = state?.generation ?? 0;
      const existing = yield* readFrozenSnapshotRow({
        environmentId,
        threadId: input.threadId,
        appProviderThreadId: input.appProviderThreadId,
        providerInstanceId: input.providerInstanceId,
      });
      const hasActiveEntries =
        existing !== null && Number(existing.entryCount) === 0
          ? yield* hasActiveEntryInTx(environmentId)
          : false;
      const action = evaluateFrozenAction({
        existing,
        currentGeneration,
        nativeThreadId,
        freshContext: input.freshContext === true,
        forceRedeliverIfAccepted: input.forceRedeliverIfAccepted === true,
        hasActiveEntries,
      });
      if (action.kind === "empty" || action.kind === "already_accepted") {
        return {
          snapshot: decodeFrozenSnapshotRow(action.existing),
          shouldDeliver: false,
        } satisfies UserMemoryPeekDeliveryResult;
      }
      if (action.kind === "deliver_existing" || action.kind === "redeliver_existing") {
        return {
          snapshot: decodeFrozenSnapshotRow(action.existing),
          shouldDeliver: true,
        } satisfies UserMemoryPeekDeliveryResult;
      }
      const rendered = yield* buildActiveSnapshotRenderInTx({
        environmentId,
        revision: currentRevision,
        generation: currentGeneration,
      });
      if (rendered.renderedContent.length === 0) {
        return { snapshot: null, shouldDeliver: false } satisfies UserMemoryPeekDeliveryResult;
      }
      return {
        snapshot: {
          environmentId,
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
          deliveryNonce: null,
          contentInvalidated: false,
          frozenAt: now,
          lastDeliveredAt: existing?.lastDeliveredAt ?? null,
        },
        shouldDeliver: true,
      } satisfies UserMemoryPeekDeliveryResult;
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("Failed to inspect frozen user memory snapshot.")),
    );
  });

  const prepareDeliverySnapshot: UserMemoryService["Service"]["prepareDeliverySnapshot"] =
    Effect.fn("UserMemoryService.prepareDeliverySnapshot")(function* (input) {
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
              } satisfies UserMemoryPrepareDeliveryResult;
            }
            const state = yield* readStateOptional(environmentId);
            const currentRevision = state?.revision ?? 0;
            const currentGeneration = state?.generation ?? 0;
            const existing = yield* readFrozenSnapshotRow({
              environmentId,
              threadId: input.threadId,
              appProviderThreadId: input.appProviderThreadId,
              providerInstanceId: input.providerInstanceId,
            });
            const previousDeliveryState = existing?.deliveryState ?? null;
            const previousDeliveryNonce = existing?.deliveryNonce ?? null;
            const hasActiveEntries =
              existing !== null && Number(existing.entryCount) === 0
                ? yield* hasActiveEntryInTx(environmentId)
                : false;
            const action = evaluateFrozenAction({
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
              } satisfies UserMemoryPrepareDeliveryResult;
            }
            if (action.kind === "already_accepted") {
              if (nativeThreadId !== null && action.existing.nativeThreadId === null) {
                yield* sql`
                  UPDATE user_memory_frozen_snapshots
                  SET native_thread_id = ${nativeThreadId}, updated_at = ${now}
                  WHERE environment_id = ${environmentId}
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
              } satisfies UserMemoryPrepareDeliveryResult;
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
                  : `umn_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`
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
                  UPDATE user_memory_frozen_snapshots
                  SET
                    delivery_state = ${targetState},
                    delivery_nonce = ${nextNonce},
                    delivery_attempted = ${nextDeliveryAttempted},
                    native_thread_id = ${nextNativeThreadId},
                    updated_at = ${now}
                  WHERE environment_id = ${environmentId}
                    AND thread_id = ${input.threadId}
                    AND app_provider_thread_id = ${input.appProviderThreadId}
                    AND provider_instance_id = ${input.providerInstanceId}
                `;
              }
              if (markInFlight && action.existing.renderedContent.length > 0) {
                yield* recordThreadExposureInTx(sql, {
                  environmentId,
                  threadId: input.threadId,
                  domain: "user",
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
              } satisfies UserMemoryPrepareDeliveryResult;
            }

            const rendered = yield* buildActiveSnapshotRenderInTx({
              environmentId,
              revision: currentRevision,
              generation: currentGeneration,
            });
            if (rendered.renderedContent.length === 0) {
              if (existing !== null && existing.deliveryState !== "dropped") {
                yield* sql`
                  UPDATE user_memory_frozen_snapshots
                  SET delivery_state = 'dropped', delivery_nonce = NULL, updated_at = ${now}
                  WHERE environment_id = ${environmentId}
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
              } satisfies UserMemoryPrepareDeliveryResult;
            }

            const preservedLastDeliveredAt = existing?.lastDeliveredAt ?? null;
            const deliveryAttempted = markInFlight ? 1 : 0;
            const deliveryNonce = markInFlight
              ? `umn_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`
              : null;
            yield* sql`
              INSERT INTO user_memory_frozen_snapshots (
                environment_id,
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
              ON CONFLICT (environment_id, thread_id, app_provider_thread_id, provider_instance_id)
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
                domain: "user",
                exposedAt: now,
              });
            }

            return {
              snapshot: {
                environmentId,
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
            } satisfies UserMemoryPrepareDeliveryResult;
          }),
        )
        .pipe(Effect.mapError(mapStorageError("Failed to freeze user memory snapshot.")));
    });

  const markFrozenSnapshotDeliveryState: UserMemoryService["Service"]["markFrozenSnapshotDeliveryState"] =
    Effect.fn("UserMemoryService.markFrozenSnapshotDeliveryState")(function* (input) {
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
              UPDATE user_memory_frozen_snapshots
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
        .pipe(Effect.mapError(mapStorageError("Failed to update user memory delivery state.")));
    });

  const markFrozenSnapshotsCompacted: UserMemoryService["Service"]["markFrozenSnapshotsCompacted"] =
    Effect.fn("UserMemoryService.markFrozenSnapshotsCompacted")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const state = yield* readStateOptional(environmentId);
            const currentGeneration = state?.generation ?? 0;
            const rows = yield* sql<{ readonly updated: number }>`
              UPDATE user_memory_frozen_snapshots
              SET delivery_state = 'redeliverable-after-compaction', updated_at = ${now}
              WHERE environment_id = ${environmentId}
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
            mapStorageError("Failed to mark user memory snapshot for compaction redelivery."),
          ),
        );
    });

  const resetFrozenSnapshotForClear: UserMemoryService["Service"]["resetFrozenSnapshotForClear"] =
    Effect.fn("UserMemoryService.resetFrozenSnapshotForClear")(function* (input) {
      const environmentId = yield* resolveEnvironmentId(input.environmentId);
      const now = yield* nowIso;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly updated: number }>`
              UPDATE user_memory_frozen_snapshots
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
                AND thread_id = ${input.threadId}
                AND app_provider_thread_id = ${input.appProviderThreadId}
                AND provider_instance_id = ${input.providerInstanceId}
              RETURNING 1 AS updated
            `;
            return rows.length > 0;
          }),
        )
        .pipe(Effect.mapError(mapStorageError("Failed to reset user memory snapshot on clear.")));
    });

  return UserMemoryService.of({
    resolveEnvironmentId,
    searchEntries,
    getEntriesByIds,
    writeEntry,
    deleteEntryByAgent,
    peekDeliverySnapshot,
    prepareDeliverySnapshot,
    markFrozenSnapshotDeliveryState,
    markFrozenSnapshotsCompacted,
    resetFrozenSnapshotForClear,
  });
});

export const layer = Layer.effect(UserMemoryService, make);
