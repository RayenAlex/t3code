import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS model_partner_tasks (
      partner_task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      anchor_run_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (thread_id, anchor_run_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS model_partner_tasks_thread_updated_idx
    ON model_partner_tasks(thread_id, updated_at)
  `;
});
