import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS model_partner_acceptance (
      acceptance_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      anchor_run_id TEXT NOT NULL,
      partner_task_id TEXT NOT NULL,
      review_subagent_id TEXT,
      snapshot_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (thread_id, anchor_run_id)
    )
  `;
});
