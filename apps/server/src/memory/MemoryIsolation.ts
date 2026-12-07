import { type EnvironmentId, type ThreadId, ThreadId as ThreadIdSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export type MemoryExposureDomain = "project" | "user";

const MAX_ANCESTRY_DEPTH = 64;

interface AncestryThreadRow {
  readonly threadId: string;
  readonly payloadJson: string;
}

interface ParsedAncestryPayload {
  readonly guestShare?: unknown;
  readonly lineage?: {
    readonly parentThreadId?: string | null;
    readonly rootThreadId?: string | null;
  } | null;
  readonly forkedFrom?: { readonly threadId?: string | null } | null;
}

function parseAncestryPayload(raw: string): ParsedAncestryPayload {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as ParsedAncestryPayload;
    }
  } catch {
    // Treat malformed JSON conservatively.
  }
  return {};
}

function collectParentThreadIds(payload: ParsedAncestryPayload): ReadonlyArray<ThreadId> {
  const parents: ThreadId[] = [];
  const seen = new Set<string>();
  const push = (candidate: unknown) => {
    if (typeof candidate !== "string" || candidate.length === 0 || seen.has(candidate)) return;
    seen.add(candidate);
    parents.push(ThreadIdSchema.make(candidate));
  };
  push(payload.lineage?.parentThreadId);
  push(payload.forkedFrom?.threadId);
  push(payload.lineage?.rootThreadId);
  return parents;
}

/** Walks thread + parent/fork/root ancestry inside the caller's SQLite transaction. */
const collectThreadAncestryInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const visited = new Set<string>();
  const queue: ThreadId[] = [threadId];
  const rowsById = new Map<string, AncestryThreadRow>();

  while (queue.length > 0 && visited.size < MAX_ANCESTRY_DEPTH) {
    const currentId = queue.shift();
    if (currentId === undefined || visited.has(currentId)) continue;
    visited.add(currentId);

    const rows = yield* sql<AncestryThreadRow>`
      SELECT thread_id AS "threadId", payload_json AS "payloadJson"
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${currentId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) continue;
    rowsById.set(currentId, row);

    const payload = parseAncestryPayload(row.payloadJson);
    for (const parentId of collectParentThreadIds(payload)) {
      if (!visited.has(parentId)) {
        queue.push(parentId);
      }
    }
  }

  return {
    ancestryIds: [...visited].map((id) => ThreadIdSchema.make(id)),
    rowsById,
  };
});

/** True if this thread or any ancestor has an active or historical guestShare record. */
export const hasGuestShareInAncestryInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const { ancestryIds, rowsById } = yield* collectThreadAncestryInTx(sql, threadId);
  for (const row of rowsById.values()) {
    const payload = parseAncestryPayload(row.payloadJson);
    if (payload.guestShare !== undefined && payload.guestShare !== null) {
      return true;
    }
  }
  if (ancestryIds.length === 0) return false;
  const guestEvents = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_events
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND ${sql.in("stream_id", ancestryIds)}
      AND event_type = 'thread.guest-share-updated'
    LIMIT 1
  `;
  if (guestEvents.length > 0) return true;
  const guestMessages = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_messages
    WHERE ${sql.in("thread_id", ancestryIds)}
      AND json_extract(payload_json, '$.context.guest') IS NOT NULL
    LIMIT 1
  `;
  return guestMessages.length > 0;
});

/**
 * Monotonic, irrevocable exposure latch persisted inside the same SQLite write transaction as
 * snapshot reservation or MCP memory reads. Survives `/clear` and snapshot deletion.
 */
export const recordThreadExposureInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly domain: MemoryExposureDomain;
    readonly exposedAt: string;
  },
) {
  yield* sql`
    INSERT OR IGNORE INTO memory_thread_exposures (
      environment_id,
      thread_id,
      domain,
      first_exposed_at
    )
    VALUES (
      ${input.environmentId},
      ${input.threadId},
      ${input.domain},
      ${input.exposedAt}
    )
  `;
});

/**
 * Authoritative Guest Share safety check executed inside the same SQLite write transaction
 * as `thread.guest-share.open` (as well as pre-flight checks). Checks monotonic exposures
 * across both Project Memory and User Memory plus legacy snapshots/notes/tool invocations.
 */
export const hasMemoryExposureInAncestryInTx = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const { ancestryIds } = yield* collectThreadAncestryInTx(sql, threadId);
  if (ancestryIds.length === 0) return false;

  const exposureRows = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM memory_thread_exposures
    WHERE ${sql.in("thread_id", ancestryIds)}
    LIMIT 1
  `;
  if (exposureRows.length > 0) return true;

  const pmSnapshotRows = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM project_memory_frozen_snapshots
    WHERE ${sql.in("thread_id", ancestryIds)}
      AND entry_count > 0
      AND (
        last_delivered_at IS NOT NULL
        OR delivery_state = 'accepted'
        OR delivery_nonce IS NOT NULL
      )
    LIMIT 1
  `;
  if (pmSnapshotRows.length > 0) return true;

  const umSnapshotRows = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM user_memory_frozen_snapshots
    WHERE ${sql.in("thread_id", ancestryIds)}
      AND entry_count > 0
      AND (
        last_delivered_at IS NOT NULL
        OR delivery_state = 'accepted'
        OR delivery_nonce IS NOT NULL
      )
    LIMIT 1
  `;
  if (umSnapshotRows.length > 0) return true;

  const noteRows = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM project_memory_notes
    WHERE ${sql.in("thread_id", ancestryIds)}
    LIMIT 1
  `;
  if (noteRows.length > 0) return true;

  // Legacy pre-latch note tool invocations; new search/get/pin/delete tools record memory_thread_exposures only on non-empty exposure.
  const toolRows = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_turn_items
    WHERE ${sql.in("thread_id", ancestryIds)}
      AND (
        json_extract(payload_json, '$.toolName') LIKE '%t3\\_project\\_memory\\_note\\_%' ESCAPE '\\'
        OR json_extract(payload_json, '$.input.name') LIKE '%t3\\_project\\_memory\\_note\\_%' ESCAPE '\\'
      )
    LIMIT 1
  `;
  return toolRows.length > 0;
});
