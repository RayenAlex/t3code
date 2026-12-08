import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

function isSqliteLogicError(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object") return false;
  if ("reason" in cause && cause.reason !== null && typeof cause.reason === "object") {
    const inner = (cause.reason as { readonly cause?: unknown }).cause;
    if (Predicate.hasProperty(inner, "errcode") && inner.errcode === 1) return true;
  }
  return Predicate.hasProperty(cause, "errcode") && cause.errcode === 1;
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // 1. Extend project_memory_entries with pinning, recall metadata, and fact/content hashes
  yield* sql`ALTER TABLE project_memory_entries ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE project_memory_entries ADD COLUMN pinned_at TEXT`;
  yield* sql`ALTER TABLE project_memory_entries ADD COLUMN last_recalled_at TEXT`;
  yield* sql`ALTER TABLE project_memory_entries ADD COLUMN fact_key TEXT`;
  yield* sql`ALTER TABLE project_memory_entries ADD COLUMN content_hash TEXT`;
  yield* sql`
    CREATE INDEX project_memory_entries_pinned_idx
    ON project_memory_entries (environment_id, project_id, status, pinned DESC, updated_at DESC, entry_id DESC)
  `;

  // 2. Extend explicit notes with optional pinned intent
  yield* sql`ALTER TABLE project_memory_notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`;

  // 3. Extend frozen snapshots with delivery nonce CAS, invalidation flag, and layout counts
  yield* sql`ALTER TABLE project_memory_frozen_snapshots ADD COLUMN delivery_nonce TEXT`;
  yield* sql`ALTER TABLE project_memory_frozen_snapshots ADD COLUMN content_invalidated INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE project_memory_frozen_snapshots ADD COLUMN pinned_count INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE project_memory_frozen_snapshots ADD COLUMN collapsed_count INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE project_memory_frozen_snapshots ADD COLUMN archived_count INTEGER NOT NULL DEFAULT 0`;

  // 4. Immutable per-run causal origin & rollback_pending gate
  yield* sql`
    CREATE TABLE project_memory_capture_origins (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      start_revision INTEGER NOT NULL,
      start_generation INTEGER NOT NULL,
      rollback_pending INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id, run_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_capture_origins_thread_idx
    ON project_memory_capture_origins (environment_id, thread_id, run_id)
  `;
  // Backfill conservative start_revision = 0 for any pre-upgrade in-flight capture tasks.
  yield* sql`
    INSERT OR IGNORE INTO project_memory_capture_origins (
      environment_id, project_id, run_id, thread_id, start_revision, start_generation, rollback_pending, created_at
    )
    SELECT
      q.environment_id,
      q.project_id,
      q.run_id,
      q.thread_id,
      0,
      COALESCE(s.generation, 0),
      0,
      q.created_at
    FROM project_memory_capture_queue AS q
    LEFT JOIN project_memory_state AS s
      ON s.environment_id = q.environment_id AND s.project_id = q.project_id
    WHERE q.status IN ('pending', 'running')
  `;

  // 5. Body-less tombstones for permanent conflict deletion & anti-zombie concurrency gating
  yield* sql`
    CREATE TABLE project_memory_tombstones (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      tombstone_id TEXT NOT NULL,
      deleted_entry_id TEXT NOT NULL,
      deleted_category TEXT NOT NULL,
      fact_key TEXT,
      content_hash TEXT,
      deleted_files_json TEXT NOT NULL DEFAULT '[]',
      deleted_source_run_id TEXT,
      deleted_by_thread_id TEXT,
      deleted_by_run_id TEXT,
      deleted_at_revision INTEGER NOT NULL,
      deleted_at_generation INTEGER NOT NULL,
      replacement_entry_id TEXT,
      reason TEXT NOT NULL,
      request_hash TEXT,
      delete_run_reverted_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id, tombstone_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_tombstones_rev_idx
    ON project_memory_tombstones (environment_id, project_id, deleted_at_generation, deleted_at_revision)
  `;
  yield* sql`
    CREATE INDEX project_memory_tombstones_entry_idx
    ON project_memory_tombstones (environment_id, project_id, deleted_entry_id)
  `;
  yield* sql`
    CREATE INDEX project_memory_tombstones_run_idx
    ON project_memory_tombstones (environment_id, project_id, deleted_by_run_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX project_memory_tombstones_idempotency_idx
    ON project_memory_tombstones (environment_id, project_id, deleted_by_run_id, request_hash)
    WHERE deleted_by_run_id IS NOT NULL AND request_hash IS NOT NULL
  `;

  // 6. Monotonic thread exposure latch (survives /clear and snapshot invalidation)
  yield* sql`
    CREATE TABLE memory_thread_exposures (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('project', 'user')),
      first_exposed_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id, domain)
    )
  `;
  yield* sql`
    CREATE INDEX memory_thread_exposures_thread_idx
    ON memory_thread_exposures (thread_id)
  `;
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
        OR delivery_state IN ('accepted', 'pending', 'redeliverable-after-compaction')
        OR delivery_nonce IS NOT NULL
      )
    GROUP BY environment_id, thread_id
  `;

  // 7. VACUUM-safe doc_id bridge + external-content FTS5 trigram index inside a SAVEPOINT.
  // Only SQLITE_ERROR (missing FTS5/trigram tokenizer) falls back to table scan; I/O errors fail migration.
  yield* sql`SAVEPOINT pm_fts_setup`;
  yield* Effect.gen(function* () {
    yield* sql`
      CREATE TABLE project_memory_search_docs (
        doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
        environment_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags_text TEXT NOT NULL,
        files_text TEXT NOT NULL,
        UNIQUE (environment_id, project_id, entry_id)
      )
    `;
    yield* sql`
      CREATE VIRTUAL TABLE project_memory_search_fts USING fts5(
        title,
        body,
        tags_text,
        files_text,
        content = 'project_memory_search_docs',
        content_rowid = 'doc_id',
        tokenize = 'trigram case_sensitive 1'
      )
    `;
    yield* sql`
      CREATE TRIGGER pm_search_docs_ai AFTER INSERT ON project_memory_search_docs BEGIN
        INSERT INTO project_memory_search_fts (rowid, title, body, tags_text, files_text)
        VALUES (NEW.doc_id, NEW.title, NEW.body, NEW.tags_text, NEW.files_text);
      END
    `;
    yield* sql`
      CREATE TRIGGER pm_search_docs_au
      AFTER UPDATE OF title, body, tags_text, files_text ON project_memory_search_docs
      WHEN OLD.title <> NEW.title OR OLD.body <> NEW.body
        OR OLD.tags_text <> NEW.tags_text OR OLD.files_text <> NEW.files_text
      BEGIN
        INSERT INTO project_memory_search_fts (project_memory_search_fts, rowid, title, body, tags_text, files_text)
        VALUES ('delete', OLD.doc_id, OLD.title, OLD.body, OLD.tags_text, OLD.files_text);
        INSERT INTO project_memory_search_fts (rowid, title, body, tags_text, files_text)
        VALUES (NEW.doc_id, NEW.title, NEW.body, NEW.tags_text, NEW.files_text);
      END
    `;
    yield* sql`
      CREATE TRIGGER pm_search_docs_ad AFTER DELETE ON project_memory_search_docs BEGIN
        INSERT INTO project_memory_search_fts (project_memory_search_fts, rowid, title, body, tags_text, files_text)
        VALUES ('delete', OLD.doc_id, OLD.title, OLD.body, OLD.tags_text, OLD.files_text);
      END
    `;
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
      CREATE TRIGGER pm_entries_search_ad AFTER DELETE ON project_memory_entries BEGIN
        DELETE FROM project_memory_search_docs
        WHERE environment_id = OLD.environment_id
          AND project_id = OLD.project_id
          AND entry_id = OLD.entry_id;
      END
    `;
    yield* sql`
      INSERT INTO project_memory_search_docs (
        environment_id, project_id, entry_id, title, body, tags_text, files_text
      )
      SELECT
        e.environment_id,
        e.project_id,
        e.entry_id,
        lower(replace(replace(e.title, char(8217), ''''), char(8216), '''')),
        lower(replace(replace(e.body,  char(8217), ''''), char(8216), '''')),
        COALESCE((
          SELECT group_concat(lower(replace(replace(value, char(8217), ''''), char(8216), '''')), char(10))
          FROM json_each(e.tags_json)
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
          FROM json_each(e.files_json)
        ), '')
      FROM project_memory_entries AS e
    `;
  }).pipe(
    Effect.catchIf(isSqliteLogicError, (cause) =>
      Effect.gen(function* () {
        yield* sql`ROLLBACK TO SAVEPOINT pm_fts_setup`;
        yield* Effect.logWarning(
          "Project memory FTS5 trigram index unavailable; search will use deterministic table scan.",
          cause,
        );
      }),
    ),
  );
  yield* sql`RELEASE SAVEPOINT pm_fts_setup`;
});
