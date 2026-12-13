import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE workflow_steward (
    run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0,
    epoch INTEGER NOT NULL DEFAULT 1,
    phase TEXT NOT NULL DEFAULT 'running',
    max_received_seq INTEGER NOT NULL DEFAULT 0,
    last_consumed_seq INTEGER NOT NULL DEFAULT 0,
    state_json TEXT NOT NULL,
    CHECK (last_consumed_seq BETWEEN 0 AND max_received_seq),
    CHECK (phase <> 'delivered' OR last_consumed_seq = max_received_seq)
  )`;
  yield* sql`CREATE TABLE workflow_steward_receipts (
    run_id TEXT NOT NULL REFERENCES workflow_steward(run_id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    request_json TEXT NOT NULL,
    seq INTEGER,
    consumed_by TEXT,
    PRIMARY KEY (run_id, message_id),
    UNIQUE (run_id, seq)
  )`;
  yield* sql`CREATE INDEX workflow_steward_recovery ON workflow_steward(phase)
    WHERE phase IN ('stopping', 'signing')`;
});
