import * as NodePath from "@effect/platform-node/NodePath";
import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  antigravityManagedPath,
  antigravityProfileRoot,
  NATIVE_SESSION_ID,
} from "./AntigravityProfilePaths.ts";
import { bytesAt, fields, nested, numberAt, type Fields } from "./AntigravityProtobuf.ts";

type Usage = Pick<
  OrchestrationV2ProviderTurnTokenUsage,
  "usedTokens" | "reasoningOutputTokens" | "liveDecode"
> & { readonly outputTokens: number };

function durationMs(data: Fields, field: number) {
  const bytes = bytesAt(data, field);
  if (bytes === undefined) return undefined;
  const duration = fields(bytes);
  const nanos = numberAt(duration, 2);
  const ms = Math.round(numberAt(duration, 1) * 1000 + nanos / 1_000_000);
  return Number.isSafeInteger(ms) && nanos < 1_000_000_000 ? ms : undefined;
}

function decodeStep(data: unknown, usage: Usage): Usage {
  if (!(data instanceof Uint8Array)) return usage;
  try {
    const model = nested(fields(data), 1);
    const counters = nested(model, 4);
    if (counters.size === 0) return usage;
    const output = numberAt(counters, 3);
    const outputTokens = usage.outputTokens + output;
    const reasoningOutputTokens = (usage.reasoningOutputTokens ?? 0) + numberAt(counters, 9);
    const usedTokens = numberAt(counters, 2) + numberAt(counters, 5) + output;
    if (![outputTokens, reasoningOutputTokens, usedTokens].every(Number.isSafeInteger)) {
      return usage;
    }
    const decodeMs = durationMs(model, 12);
    const ttftMs = durationMs(model, 11);
    let liveDecode = usage.liveDecode;
    if (
      output > 0 &&
      decodeMs !== undefined &&
      decodeMs >= 100 &&
      !(ttftMs !== undefined && decodeMs < 1000 && ttftMs > 4 * decodeMs) &&
      output <= 10 * decodeMs
    ) {
      liveDecode = {
        outputTokens: (liveDecode?.outputTokens ?? 0) + output,
        decodeMs: (liveDecode?.decodeMs ?? 0) + decodeMs,
      };
    }
    return {
      outputTokens,
      reasoningOutputTokens,
      usedTokens,
      ...(liveDecode === undefined ? {} : { liveDecode }),
    };
  } catch {
    return usage;
  }
}

export const createAntigravityLiveTurnUsageReader = Effect.fn(
  "AntigravityLiveStepTelemetry.create",
)(function* (profileDirectory: string, sessionId: string) {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const root = yield* Effect.promise(() => antigravityProfileRoot(profileDirectory));
  if (root === undefined) return undefined;
  const dbSegments = ["antigravity-acp", "conversations", `${sessionId}.db`];
  const walSegments = ["antigravity-acp", "conversations", `${sessionId}.db-wal`];
  const shmSegments = ["antigravity-acp", "conversations", `${sessionId}.db-shm`];
  let identity: string | undefined;
  let lastFingerprint: string | undefined;
  let lastProcessedIdx = -1;
  let usage: Usage = { outputTokens: 0, usedTokens: 0 };

  const read = Effect.fn("AntigravityLiveStepTelemetry.read")(function* (baseline: boolean) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbPath = path.join(root, ...dbSegments);
        const walPath = `${dbPath}-wal`;

        const dbExists = yield* fs.exists(dbPath).pipe(Effect.orElseSucceed(() => false));
        const managedDb = yield* Effect.promise(() =>
          antigravityManagedPath(root, dbSegments, "file"),
        );
        if (managedDb === undefined) {
          return dbExists ? undefined : null;
        }
        const fileIdentity = `${managedDb.info.dev}:${managedDb.info.ino}`;
        if (identity !== undefined && identity !== fileIdentity) return null;

        const walExists = yield* fs.exists(walPath).pipe(Effect.orElseSucceed(() => false));
        const managedWal = walExists
          ? yield* Effect.promise(() => antigravityManagedPath(root, walSegments, "file"))
          : undefined;
        if (walExists && managedWal === undefined) return undefined;
        if (managedWal !== undefined) {
          const managedShm = yield* Effect.promise(() =>
            antigravityManagedPath(root, shmSegments, "file"),
          );
          if (managedShm === undefined) return undefined;
        }

        const fingerprint = `${managedDb.info.mtimeMs}:${managedDb.info.size}/${managedWal?.info.mtimeMs}:${managedWal?.info.size}`;
        if (!baseline && lastFingerprint === fingerprint) return null;

        const uri = yield* path.toFileUrl(managedDb.path);
        uri.search = managedWal === undefined ? "?immutable=1" : "?mode=ro&readonly_shm=1";

        const previous = usage;
        const result = yield* NodeSqliteClient.readOnly(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql.unsafe("PRAGMA busy_timeout = 100");
            const tables = yield* sql.unsafe<{ readonly name?: unknown }>(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'",
            );
            if (tables.length > 0) {
              if (baseline) {
                const rows = yield* sql.unsafe<{ readonly idx?: unknown }>(
                  "SELECT COALESCE(MAX(idx), -1) AS idx FROM gen_metadata",
                );
                const idx = rows[0]?.idx;
                if (typeof idx !== "number") return Option.none<Usage | null>();
                lastProcessedIdx = idx;
              } else {
                const rows = yield* sql.unsafe<{ readonly idx?: unknown; readonly data?: unknown }>(
                  "SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC",
                  [lastProcessedIdx],
                );
                let nextUsage = usage;
                let nextIdx = lastProcessedIdx;
                for (const row of rows) {
                  if (typeof row.idx !== "number" || !Number.isSafeInteger(row.idx)) continue;
                  nextIdx = row.idx;
                  nextUsage = decodeStep(row.data, nextUsage);
                }
                lastProcessedIdx = nextIdx;
                usage = nextUsage;
              }
            }
            identity = fileIdentity;
            lastFingerprint = fingerprint;
            return Option.some(
              usage.outputTokens === previous.outputTokens &&
                usage.liveDecode === previous.liveDecode
                ? null
                : usage,
            );
          }),
        ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: uri.href, readonly: true })));
        return Option.getOrUndefined(result);
      }),
    ).pipe(
      Effect.provide([NodeFileSystem.layer, NodePath.layer]),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const baseline = yield* read(true);
  return baseline === undefined
    ? undefined
    : read(false).pipe(Effect.map((result) => result ?? null));
});
