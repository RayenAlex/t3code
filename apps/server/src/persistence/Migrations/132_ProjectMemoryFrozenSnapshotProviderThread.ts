import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE project_memory_frozen_snapshots_next (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      app_provider_thread_id TEXT NOT NULL DEFAULT '',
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
      PRIMARY KEY (environment_id, project_id, thread_id, app_provider_thread_id, provider_instance_id)
    )
  `;

  yield* sql`
    INSERT INTO project_memory_frozen_snapshots_next (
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
      byte_length,
      rendered_content,
      frozen_at,
      last_delivered_at,
      updated_at
    )
    SELECT
      environment_id,
      project_id,
      thread_id,
      '',
      provider_instance_id,
      native_thread_id,
      revision,
      generation,
      delivery_state,
      entry_ids_json,
      entry_count,
      byte_length,
      rendered_content,
      frozen_at,
      last_delivered_at,
      updated_at
    FROM project_memory_frozen_snapshots
  `;

  yield* sql`DROP TABLE project_memory_frozen_snapshots`;
  yield* sql`ALTER TABLE project_memory_frozen_snapshots_next RENAME TO project_memory_frozen_snapshots`;

  yield* sql`
    CREATE INDEX project_memory_frozen_snapshots_project_idx
    ON project_memory_frozen_snapshots (environment_id, project_id, frozen_at DESC)
  `;
  yield* sql`
    CREATE INDEX project_memory_frozen_snapshots_provider_thread_idx
    ON project_memory_frozen_snapshots (environment_id, project_id, app_provider_thread_id, provider_instance_id)
  `;
});
