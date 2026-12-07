import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { computeFactKey, computeMemoryContentHash } from "../../memory/MemorySanitization.ts";

function parseStoredTagsJson(raw: string): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is string => typeof tag === "string")
      : [];
  } catch {
    return [];
  }
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const hasColumn = Effect.fnUntraced(function* (table: string, column: string) {
    const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${table})
    `;
    return columns.some((entry) => entry.name === column);
  });

  // 1. User memory rollback gate, origin lookup index, and reverted tombstone metadata.
  yield* sql`
    CREATE TABLE IF NOT EXISTS user_memory_rollback_pending (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      reverted_at TEXT,
      PRIMARY KEY (thread_id, run_id)
    )
  `;
  if (!(yield* hasColumn("user_memory_rollback_pending", "reverted_at"))) {
    yield* sql`ALTER TABLE user_memory_rollback_pending ADD COLUMN reverted_at TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_memory_entries_origin_run_idx
    ON user_memory_entries (origin_thread_id, origin_run_id, status)
  `;
  if (!(yield* hasColumn("user_memory_tombstones", "delete_run_reverted_at"))) {
    yield* sql`ALTER TABLE user_memory_tombstones ADD COLUMN delete_run_reverted_at TEXT`;
  }
  if (!(yield* hasColumn("user_memory_entries", "superseded_by_thread_id"))) {
    yield* sql`ALTER TABLE user_memory_entries ADD COLUMN superseded_by_thread_id TEXT`;
  }
  if (!(yield* hasColumn("user_memory_entries", "superseded_by_run_id"))) {
    yield* sql`ALTER TABLE user_memory_entries ADD COLUMN superseded_by_run_id TEXT`;
  }
  if (!(yield* hasColumn("user_memory_entries", "pinned_by_thread_id"))) {
    yield* sql`ALTER TABLE user_memory_entries ADD COLUMN pinned_by_thread_id TEXT`;
  }
  if (!(yield* hasColumn("user_memory_entries", "pinned_by_run_id"))) {
    yield* sql`ALTER TABLE user_memory_entries ADD COLUMN pinned_by_run_id TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_memory_entries_superseded_by_run_idx
    ON user_memory_entries (superseded_by_thread_id, superseded_by_run_id, status)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_memory_entries_pinned_by_run_idx
    ON user_memory_entries (pinned_by_thread_id, pinned_by_run_id, status)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS user_memory_pin_claims (
      environment_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      PRIMARY KEY (environment_id, entry_id, thread_id, run_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_memory_pin_claims_run_idx
    ON user_memory_pin_claims (thread_id, run_id)
  `;
  yield* sql`
    INSERT OR IGNORE INTO user_memory_pin_claims (environment_id, entry_id, thread_id, run_id)
    SELECT environment_id, entry_id, pinned_by_thread_id, pinned_by_run_id
    FROM user_memory_entries
    WHERE status = 'active'
      AND pinned = 1
      AND pinned_by_thread_id IS NOT NULL
      AND pinned_by_run_id IS NOT NULL
  `;

  // 2. Distinguish pre-warmed (delivery_attempted = 0) snapshots from legacy pending rows (default 1).
  if (!(yield* hasColumn("project_memory_frozen_snapshots", "delivery_attempted"))) {
    yield* sql`
      ALTER TABLE project_memory_frozen_snapshots
      ADD COLUMN delivery_attempted INTEGER NOT NULL DEFAULT 1
    `;
  }
  if (!(yield* hasColumn("user_memory_frozen_snapshots", "delivery_attempted"))) {
    yield* sql`
      ALTER TABLE user_memory_frozen_snapshots
      ADD COLUMN delivery_attempted INTEGER NOT NULL DEFAULT 1
    `;
  }

  // 3. Idempotent fail-closed backfill for legacy/in-flight pending & compacted exposures.
  yield* sql`
    INSERT OR IGNORE INTO memory_thread_exposures (environment_id, thread_id, domain, first_exposed_at)
    SELECT
      environment_id,
      thread_id,
      'project',
      MIN(COALESCE(last_delivered_at, frozen_at))
    FROM project_memory_frozen_snapshots
    WHERE (entry_count > 0 OR byte_length > 0)
      AND (
        last_delivered_at IS NOT NULL
        OR delivery_state IN ('accepted', 'redeliverable-after-compaction')
        OR delivery_nonce IS NOT NULL
        OR (delivery_state = 'pending' AND delivery_attempted = 1)
      )
    GROUP BY environment_id, thread_id
  `;
  yield* sql`
    INSERT OR IGNORE INTO memory_thread_exposures (environment_id, thread_id, domain, first_exposed_at)
    SELECT
      environment_id,
      thread_id,
      'user',
      MIN(COALESCE(last_delivered_at, frozen_at))
    FROM user_memory_frozen_snapshots
    WHERE (entry_count > 0 OR byte_length > 0)
      AND (
        last_delivered_at IS NOT NULL
        OR delivery_state IN ('accepted', 'redeliverable-after-compaction')
        OR delivery_nonce IS NOT NULL
        OR (delivery_state = 'pending' AND delivery_attempted = 1)
      )
    GROUP BY environment_id, thread_id
  `;

  // 4. Normalize curly single quotes in project memory FTS5 files_text triggers & docs.
  const pmSearchDocsTable = yield* sql<{ readonly present: number }>`
    SELECT 1 AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = 'project_memory_search_docs'
    LIMIT 1
  `;
  if (pmSearchDocsTable.length > 0) {
    yield* sql`DROP TRIGGER IF EXISTS pm_entries_search_ai`;
    yield* sql`DROP TRIGGER IF EXISTS pm_entries_search_au`;
    yield* sql`
      CREATE TRIGGER pm_entries_search_ai AFTER INSERT ON project_memory_entries BEGIN
        INSERT INTO project_memory_search_docs (
          environment_id, project_id, entry_id, title, body, tags_text, files_text
        )
        VALUES (
          NEW.environment_id,
          NEW.project_id,
          NEW.entry_id,
          lower(replace(replace(NEW.title, char(8217), ''''), char(8216), '''')),
          lower(replace(replace(NEW.body,  char(8217), ''''), char(8216), '''')),
          COALESCE((
            SELECT group_concat(lower(replace(replace(value, char(8217), ''''), char(8216), '''')), char(10))
            FROM json_each(NEW.tags_json)
          ), ''),
          COALESCE((
            SELECT group_concat(lower(replace(replace(
              CASE
                WHEN json_extract(value, '$.line') IS NOT NULL
                  THEN json_extract(value, '$.relativePath') || ':' || json_extract(value, '$.line')
                ELSE json_extract(value, '$.relativePath')
              END,
              char(8217), ''''
            ), char(8216), '''')), char(10))
            FROM json_each(NEW.files_json)
          ), '')
        );
      END
    `;
    yield* sql`
      CREATE TRIGGER pm_entries_search_au
      AFTER UPDATE OF title, body, tags_json, files_json ON project_memory_entries
      WHEN OLD.title <> NEW.title OR OLD.body <> NEW.body
        OR OLD.tags_json <> NEW.tags_json OR OLD.files_json <> NEW.files_json
      BEGIN
        UPDATE project_memory_search_docs
        SET
          title = lower(replace(replace(NEW.title, char(8217), ''''), char(8216), '''')),
          body  = lower(replace(replace(NEW.body,  char(8217), ''''), char(8216), '''')),
          tags_text = COALESCE((
            SELECT group_concat(lower(replace(replace(value, char(8217), ''''), char(8216), '''')), char(10))
            FROM json_each(NEW.tags_json)
          ), ''),
          files_text = COALESCE((
            SELECT group_concat(lower(replace(replace(
              CASE
                WHEN json_extract(value, '$.line') IS NOT NULL
                  THEN json_extract(value, '$.relativePath') || ':' || json_extract(value, '$.line')
                ELSE json_extract(value, '$.relativePath')
              END,
              char(8217), ''''
            ), char(8216), '''')), char(10))
            FROM json_each(NEW.files_json)
          ), '')
        WHERE environment_id = OLD.environment_id
          AND project_id = OLD.project_id
          AND entry_id = OLD.entry_id;
      END
    `;
    yield* sql`
      UPDATE project_memory_search_docs
      SET files_text = COALESCE((
        SELECT group_concat(lower(replace(replace(
          CASE
            WHEN json_extract(value, '$.line') IS NOT NULL
              THEN json_extract(value, '$.relativePath') || ':' || json_extract(value, '$.line')
            ELSE json_extract(value, '$.relativePath')
          END,
          char(8217), ''''
        ), char(8216), '''')), char(10))
        FROM project_memory_entries AS e, json_each(e.files_json)
        WHERE e.environment_id = project_memory_search_docs.environment_id
          AND e.project_id = project_memory_search_docs.project_id
          AND e.entry_id = project_memory_search_docs.entry_id
      ), '')
      WHERE instr(files_text, char(8217)) > 0 OR instr(files_text, char(8216)) > 0
    `;
  }

  // 5. Idempotently backfill fact_key and content_hash for pre-136 project_memory_entries rows.
  const backfillPageSize = 200;
  let afterRowId = 0;
  while (true) {
    const rows = yield* sql<{
      readonly rowid: number;
      readonly environmentId: string;
      readonly projectId: string;
      readonly entryId: string;
      readonly category: string;
      readonly title: string;
      readonly body: string;
      readonly tagsJson: string;
      readonly factKey: string | null;
      readonly contentHash: string | null;
    }>`
      SELECT
        rowid,
        environment_id AS "environmentId",
        project_id AS "projectId",
        entry_id AS "entryId",
        category,
        title,
        body,
        tags_json AS "tagsJson",
        fact_key AS "factKey",
        content_hash AS "contentHash"
      FROM project_memory_entries
      WHERE rowid > ${afterRowId}
        AND (fact_key IS NULL OR content_hash IS NULL)
      ORDER BY rowid ASC
      LIMIT ${backfillPageSize}
    `;
    for (const row of rows) {
      const tags = parseStoredTagsJson(row.tagsJson);
      const factKey = row.factKey ?? computeFactKey({ category: row.category, title: row.title });
      const contentHash =
        row.contentHash ??
        computeMemoryContentHash({
          category: row.category,
          title: row.title,
          body: row.body,
          tags,
        });
      yield* sql`
        UPDATE project_memory_entries
        SET
          fact_key = COALESCE(fact_key, ${factKey}),
          content_hash = COALESCE(content_hash, ${contentHash})
        WHERE environment_id = ${row.environmentId}
          AND project_id = ${row.projectId}
          AND entry_id = ${row.entryId}
      `;
    }
    if (rows.length < backfillPageSize) break;
    afterRowId = rows.at(-1)!.rowid;
  }
});
