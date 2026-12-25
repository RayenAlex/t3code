import { NodeId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelPartnerAcceptanceSnapshot } from "@t3tools/contracts/modelPartner";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class ModelPartnerAcceptanceStoreError extends Schema.TaggedError<ModelPartnerAcceptanceStoreError>()(
  "ModelPartnerAcceptanceStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read or save the model partner acceptance.";
  }
}

/** One request's acceptance: null until its list is first set. */
export interface ModelPartnerAcceptanceRecord {
  readonly partnerTaskId: string;
  readonly snapshot: ModelPartnerAcceptanceSnapshot | null;
}

const snapshotCodec = Schema.fromJsonString(ModelPartnerAcceptanceSnapshot);
const decodeSnapshot = Schema.decodeUnknownEffect(snapshotCodec);
const encodeSnapshot = Schema.encodeEffect(snapshotCodec);

export interface ModelPartnerAcceptanceStoreShape {
  /** A request nobody set a list for yet reads as an empty record under its task id. */
  readonly load: (
    threadId: ThreadId,
    anchorRunId: RunId,
  ) => Effect.Effect<ModelPartnerAcceptanceRecord, ModelPartnerAcceptanceStoreError>;
  readonly save: (input: {
    readonly threadId: ThreadId;
    readonly anchorRunId: RunId;
    readonly snapshot: ModelPartnerAcceptanceSnapshot;
    readonly reviewSubagentId: NodeId | null;
    readonly updatedAt: string;
  }) => Effect.Effect<ModelPartnerAcceptanceRecord, ModelPartnerAcceptanceStoreError>;
}

export class ModelPartnerAcceptanceStore extends Context.Service<
  ModelPartnerAcceptanceStore,
  ModelPartnerAcceptanceStoreShape
>()("t3/orchestration-v2/ModelPartnerAcceptanceStore") {}

interface StoredRow {
  readonly partnerTaskId: string;
  readonly snapshotJson: string | null;
}

/**
 * The id the budget gate gave the same request when it has one, so acceptance and budget name the
 * same task; otherwise one of this store's own. `model_partner_tasks` is only ever read here.
 */
const partnerTaskIdOf = Effect.fn("ModelPartnerAcceptanceStore.partnerTaskId")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  anchorRunId: RunId,
) {
  const rows = yield* sql<{ readonly partnerTaskId: string }>`
    SELECT partner_task_id AS "partnerTaskId" FROM model_partner_tasks
    WHERE thread_id = ${threadId} AND anchor_run_id = ${anchorRunId} LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) => new ModelPartnerAcceptanceStoreError({ cause })),
  );
  return rows[0]?.partnerTaskId ?? `partner-acceptance:${threadId}:${anchorRunId}`;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const load: ModelPartnerAcceptanceStoreShape["load"] = Effect.fn(
    "ModelPartnerAcceptanceStore.load",
  )(function* (threadId, anchorRunId) {
    const rows = yield* sql<StoredRow>`
      SELECT partner_task_id AS "partnerTaskId", snapshot_json AS "snapshotJson"
      FROM model_partner_acceptance
      WHERE thread_id = ${threadId} AND anchor_run_id = ${anchorRunId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new ModelPartnerAcceptanceStoreError({ cause })),
    );
    const row = rows[0];
    if (row === undefined) {
      return {
        partnerTaskId: yield* partnerTaskIdOf(sql, threadId, anchorRunId),
        snapshot: null,
      };
    }
    return {
      partnerTaskId: row.partnerTaskId,
      snapshot:
        row.snapshotJson === null
          ? null
          : yield* decodeSnapshot(row.snapshotJson).pipe(
              Effect.mapError((cause) => new ModelPartnerAcceptanceStoreError({ cause })),
            ),
    };
  });

  const save: ModelPartnerAcceptanceStoreShape["save"] = Effect.fn(
    "ModelPartnerAcceptanceStore.save",
  )(function* (input) {
    const snapshotJson = yield* encodeSnapshot(input.snapshot).pipe(
      Effect.mapError((cause) => new ModelPartnerAcceptanceStoreError({ cause })),
    );
    const partnerTaskId = yield* partnerTaskIdOf(sql, input.threadId, input.anchorRunId);
    yield* sql`
      INSERT INTO model_partner_acceptance (
        acceptance_id, thread_id, anchor_run_id, partner_task_id, review_subagent_id,
        snapshot_json, created_at, updated_at
      )
      VALUES (
        ${`${input.threadId}:${input.anchorRunId}`}, ${input.threadId}, ${input.anchorRunId},
        ${partnerTaskId}, ${input.reviewSubagentId}, ${snapshotJson}, ${input.updatedAt},
        ${input.updatedAt}
      )
      ON CONFLICT (thread_id, anchor_run_id) DO UPDATE SET
        partner_task_id = excluded.partner_task_id,
        review_subagent_id = excluded.review_subagent_id,
        snapshot_json = excluded.snapshot_json,
        updated_at = excluded.updated_at
    `.pipe(
      Effect.asVoid,
      Effect.mapError((cause) => new ModelPartnerAcceptanceStoreError({ cause })),
    );
    // Housekeeping keeps at most the 20 most recent requests per thread; it must not fail the save.
    yield* sql`
      DELETE FROM model_partner_acceptance
      WHERE thread_id = ${input.threadId}
        AND acceptance_id <> ${`${input.threadId}:${input.anchorRunId}`}
        AND acceptance_id NOT IN (
          SELECT acceptance_id FROM model_partner_acceptance
          WHERE thread_id = ${input.threadId}
          ORDER BY updated_at DESC, acceptance_id DESC
          LIMIT 20
        )
    `.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("model-partner-acceptance.prune-failed", {
          threadId: input.threadId,
          cause,
        }),
      ),
    );
    return { partnerTaskId, snapshot: input.snapshot };
  });

  return ModelPartnerAcceptanceStore.of({ load, save });
});

export const layer: Layer.Layer<ModelPartnerAcceptanceStore, never, SqlClient.SqlClient> =
  Layer.effect(ModelPartnerAcceptanceStore, make);
