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

  yield* sql`
    CREATE TABLE user_memory_state (
      environment_id TEXT NOT NULL PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE user_memory_entries (
      environment_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
      pinned INTEGER NOT NULL DEFAULT 0,
      pinned_at TEXT,
      last_recalled_at TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      source_json TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      origin_project_id TEXT,
      origin_thread_id TEXT,
      origin_run_id TEXT,
      supersedes_entry_id TEXT,
      superseded_by_entry_id TEXT,
      archive_reason TEXT,
      archived_at TEXT,
      fact_key TEXT,
      content_hash TEXT,
      revision INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, entry_id)
    )
  `;
  yield* sql`
    CREATE INDEX user_memory_entries_active_idx
    ON user_memory_entries (environment_id, status, pinned DESC, updated_at DESC, revision DESC, entry_id DESC)
  `;
  yield* sql`
    CREATE INDEX user_memory_entries_content_hash_idx
    ON user_memory_entries (environment_id, status, content_hash)
  `;

  yield* sql`
    CREATE TABLE user_memory_tombstones (
      environment_id TEXT NOT NULL,
      tombstone_id TEXT NOT NULL,
      deleted_entry_id TEXT NOT NULL,
      fact_key TEXT,
      content_hash TEXT,
      deleted_by_thread_id TEXT,
      deleted_by_run_id TEXT,
      deleted_at_revision INTEGER NOT NULL,
      deleted_at_generation INTEGER NOT NULL,
      replacement_entry_id TEXT,
      reason TEXT NOT NULL,
      request_hash TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, tombstone_id)
    )
  `;
  yield* sql`
    CREATE INDEX user_memory_tombstones_run_idx
    ON user_memory_tombstones (environment_id, deleted_by_run_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX user_memory_tombstones_idempotency_idx
    ON user_memory_tombstones (environment_id, deleted_by_run_id, request_hash)
    WHERE deleted_by_run_id IS NOT NULL AND request_hash IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE user_memory_frozen_snapshots (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      app_provider_thread_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      native_thread_id TEXT,
      revision INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      delivery_state TEXT NOT NULL CHECK (delivery_state IN ('pending', 'accepted', 'dropped', 'redeliverable-after-compaction')),
      entry_ids_json TEXT NOT NULL,
      entry_count INTEGER NOT NULL,
      pinned_count INTEGER NOT NULL DEFAULT 0,
      collapsed_count INTEGER NOT NULL DEFAULT 0,
      archived_count INTEGER NOT NULL DEFAULT 0,
      byte_length INTEGER NOT NULL,
      rendered_content TEXT NOT NULL,
      delivery_nonce TEXT,
      content_invalidated INTEGER NOT NULL DEFAULT 0,
      frozen_at TEXT NOT NULL,
      last_delivered_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id, app_provider_thread_id, provider_instance_id)
    )
  `;

  yield* sql`SAVEPOINT um_fts_setup`;
  yield* Effect.gen(function* () {
    yield* sql`
      CREATE TABLE user_memory_search_docs (
        doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
        environment_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags_text TEXT NOT NULL,
        UNIQUE (environment_id, entry_id)
      )
    `;
    yield* sql`
      CREATE VIRTUAL TABLE user_memory_search_fts USING fts5(
        title,
        body,
        tags_text,
        content = 'user_memory_search_docs',
        content_rowid = 'doc_id',
        tokenize = 'trigram case_sensitive 1'
      )
    `;
    yield* sql`
      CREATE TRIGGER um_search_docs_ai AFTER INSERT ON user_memory_search_docs BEGIN
        INSERT INTO user_memory_search_fts (rowid, title, body, tags_text)
        VALUES (NEW.doc_id, NEW.title, NEW.body, NEW.tags_text);
      END
    `;
    yield* sql`
      CREATE TRIGGER um_search_docs_au
      AFTER UPDATE OF title, body, tags_text ON user_memory_search_docs
      WHEN OLD.title <> NEW.title OR OLD.body <> NEW.body OR OLD.tags_text <> NEW.tags_text
      BEGIN
        INSERT INTO user_memory_search_fts (user_memory_search_fts, rowid, title, body, tags_text)
        VALUES ('delete', OLD.doc_id, OLD.title, OLD.body, OLD.tags_text);
        INSERT INTO user_memory_search_fts (rowid, title, body, tags_text)
        VALUES (NEW.doc_id, NEW.title, NEW.body, NEW.tags_text);
      END
    `;
    yield* sql`
      CREATE TRIGGER um_search_docs_ad AFTER DELETE ON user_memory_search_docs BEGIN
        INSERT INTO user_memory_search_fts (user_memory_search_fts, rowid, title, body, tags_text)
        VALUES ('delete', OLD.doc_id, OLD.title, OLD.body, OLD.tags_text);
      END
    `;
    yield* sql`
      CREATE TRIGGER um_entries_search_ai AFTER INSERT ON user_memory_entries BEGIN
        INSERT INTO user_memory_search_docs (environment_id, entry_id, title, body, tags_text)
        VALUES (
          NEW.environment_id,
          NEW.entry_id,
          lower(replace(replace(NEW.title, char(8217), ''''), char(8216), '''')),
          lower(replace(replace(NEW.body,  char(8217), ''''), char(8216), '''')),
          COALESCE((
            SELECT group_concat(lower(replace(replace(value, char(8217), ''''), char(8216), '''')), char(10))
            FROM json_each(NEW.tags_json)
          ), '')
        );
      END
    `;
    yield* sql`
      CREATE TRIGGER um_entries_search_au
      AFTER UPDATE OF title, body, tags_json ON user_memory_entries
      WHEN OLD.title <> NEW.title OR OLD.body <> NEW.body OR OLD.tags_json <> NEW.tags_json
      BEGIN
        UPDATE user_memory_search_docs
        SET
          title = lower(replace(replace(NEW.title, char(8217), ''''), char(8216), '''')),
          body  = lower(replace(replace(NEW.body,  char(8217), ''''), char(8216), '''')),
          tags_text = COALESCE((
            SELECT group_concat(lower(replace(replace(value, char(8217), ''''), char(8216), '''')), char(10))
            FROM json_each(NEW.tags_json)
          ), '')
        WHERE environment_id = OLD.environment_id
          AND entry_id = OLD.entry_id;
      END
    `;
    yield* sql`
      CREATE TRIGGER um_entries_search_ad AFTER DELETE ON user_memory_entries BEGIN
        DELETE FROM user_memory_search_docs
        WHERE environment_id = OLD.environment_id
          AND entry_id = OLD.entry_id;
      END
    `;
  }).pipe(
    Effect.catchIf(isSqliteLogicError, (cause) =>
      Effect.gen(function* () {
        yield* sql`ROLLBACK TO SAVEPOINT um_fts_setup`;
        yield* Effect.logWarning(
          "User memory FTS5 trigram index unavailable; search will use deterministic table scan.",
          cause,
        );
      }),
    ),
  );
  yield* sql`RELEASE SAVEPOINT um_fts_setup`;
});
