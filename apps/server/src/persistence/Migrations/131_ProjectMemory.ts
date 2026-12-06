import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE project_memory_state (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 0,
      last_cleared_generation INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id)
    )
  `;

  yield* sql`
    CREATE TABLE project_memory_entries (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('DECISIONS', 'LESSONS', 'INDEX')),
      status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      files_json TEXT NOT NULL,
      source_json TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_thread_id TEXT,
      source_run_id TEXT,
      source_run_ordinal INTEGER,
      supersedes_entry_id TEXT,
      superseded_by_entry_id TEXT,
      archive_reason TEXT,
      archived_at TEXT,
      cleared_generation INTEGER,
      canonical_key TEXT,
      revision INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id, entry_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_entries_active_idx
    ON project_memory_entries (environment_id, project_id, status, updated_at DESC, revision DESC, entry_id DESC)
  `;
  yield* sql`
    CREATE INDEX project_memory_entries_category_idx
    ON project_memory_entries (environment_id, project_id, status, category, updated_at DESC, entry_id DESC)
  `;
  yield* sql`
    CREATE INDEX project_memory_entries_cleared_idx
    ON project_memory_entries (environment_id, project_id, status, archive_reason, cleared_generation)
  `;
  yield* sql`
    CREATE INDEX project_memory_entries_source_run_idx
    ON project_memory_entries (environment_id, project_id, source_run_id)
  `;

  yield* sql`
    CREATE TABLE project_memory_receipts (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      thread_id TEXT,
      entry_ids_json TEXT NOT NULL,
      result_revision INTEGER NOT NULL,
      result_generation INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('applied', 'skipped', 'reverted')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id, run_id, operation)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_receipts_project_created_idx
    ON project_memory_receipts (environment_id, project_id, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE project_memory_notes (
      environment_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      category TEXT NOT NULL CHECK (category IN ('DECISIONS', 'LESSONS', 'INDEX')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      files_json TEXT NOT NULL,
      provider_driver TEXT,
      provider_instance_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed', 'cancelled', 'dropped')),
      consumed_at TEXT,
      consumed_by_run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, note_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_notes_pending_idx
    ON project_memory_notes (environment_id, project_id, status, created_at ASC)
  `;
  yield* sql`
    CREATE INDEX project_memory_notes_thread_run_idx
    ON project_memory_notes (environment_id, thread_id, run_id, status)
  `;

  yield* sql`
    CREATE TABLE project_memory_capture_queue (
      environment_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT,
      run_ordinal INTEGER NOT NULL,
      provider_driver TEXT,
      provider_instance_id TEXT,
      checkpoint_evidence_json TEXT NOT NULL,
      explicit_note_ids_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'skipped', 'failed', 'cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_attempt_at TEXT,
      claimed_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, task_id),
      UNIQUE (environment_id, project_id, run_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_capture_queue_claim_idx
    ON project_memory_capture_queue (environment_id, status, next_attempt_at, created_at)
  `;
  yield* sql`
    CREATE INDEX project_memory_capture_queue_thread_idx
    ON project_memory_capture_queue (environment_id, thread_id, status)
  `;
  yield* sql`
    CREATE INDEX project_memory_capture_queue_project_idx
    ON project_memory_capture_queue (environment_id, project_id, status)
  `;

  yield* sql`
    CREATE TABLE project_memory_frozen_snapshots (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      native_thread_id TEXT,
      revision INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      delivery_state TEXT NOT NULL CHECK (delivery_state IN ('pending', 'accepted', 'dropped', 'redeliverable-after-compaction')),
      entry_ids_json TEXT NOT NULL,
      entry_count INTEGER NOT NULL,
      byte_length INTEGER NOT NULL,
      rendered_content TEXT NOT NULL,
      frozen_at TEXT NOT NULL,
      last_delivered_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id, thread_id, provider_instance_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_memory_frozen_snapshots_project_idx
    ON project_memory_frozen_snapshots (environment_id, project_id, frozen_at DESC)
  `;
});
