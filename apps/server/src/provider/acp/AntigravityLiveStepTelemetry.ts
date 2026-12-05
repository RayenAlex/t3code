// @effect-diagnostics nodeBuiltinImport:off -- Keep the native database and its WAL read-only.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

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

async function statIfPresent(path: string) {
  try {
    return await NodeFSP.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function durationMs(data: Fields, field: number) {
  const bytes = bytesAt(data, field);
  if (bytes === undefined) return undefined;
  const duration = fields(bytes);
  const nanos = numberAt(duration, 2);
  const ms = Math.round(numberAt(duration, 1) * 1000 + nanos / 1_000_000);
  return Number.isSafeInteger(ms) && nanos < 1_000_000_000 ? ms : undefined;
}

function decodeStep(data: NodeSqlite.SQLOutputValue | undefined, usage: Usage): Usage {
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

// Capture the high-water mark before dispatch. If an existing database can't be read,
// this turn has no safe baseline and must not adopt that database's historical steps.
export const createAntigravityLiveTurnUsageReader = Effect.fn(
  "AntigravityLiveStepTelemetry.create",
)(function* (profileDirectory: string, sessionId: string) {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const root = yield* Effect.promise(() => antigravityProfileRoot(profileDirectory));
  if (root === undefined) return undefined;
  const segments = ["antigravity-acp", "conversations", `${sessionId}.db`];
  const path = NodePath.join(root, ...segments);
  let identity: string | undefined;
  let lastFingerprint: string | undefined;
  let lastProcessedIdx = -1;
  let usage: Usage = { outputTokens: 0, usedTokens: 0 };

  const read = Effect.fn("AntigravityLiveStepTelemetry.read")(function* (baseline: boolean) {
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const [db, wal] = await Promise.all([statIfPresent(path), statIfPresent(`${path}-wal`)]);
        if (db === undefined) return null;
        const fileIdentity = `${db.dev}:${db.ino}`;
        if (identity !== undefined && identity !== fileIdentity) return null;
        const fingerprint = `${db.mtimeMs}:${db.size}/${wal?.mtimeMs}:${wal?.size}`;
        if (!baseline && lastFingerprint === fingerprint) return null;
        const managed = await antigravityManagedPath(root, segments, "file");
        if (managed === undefined || managed.info.ino !== db.ino || managed.info.dev !== db.dev) {
          throw new Error("Invalid Antigravity conversation database path");
        }
        if (wal !== undefined) {
          const shm = await statIfPresent(`${path}-shm`);
          if (!wal.isFile() || !shm?.isFile()) {
            throw new Error("Antigravity WAL has no readable shared index");
          }
        }
        if (signal.aborted) return null;

        const uri = NodeURL.pathToFileURL(path);
        // Immutable mode avoids creating WAL sidecars for a checkpointed database.
        // An active WAL needs its existing shared-memory index opened read-only.
        uri.search = wal === undefined ? "?immutable=1" : "?mode=ro&readonly_shm=1";
        using database = new NodeSqlite.DatabaseSync(uri.href, { readOnly: true });
        database.exec("PRAGMA busy_timeout = 100");
        const haveTable = database
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'")
          .get();
        const previous = usage;
        if (haveTable !== undefined) {
          if (baseline) {
            const idx = database
              .prepare("SELECT COALESCE(MAX(idx), -1) AS idx FROM gen_metadata")
              .get()?.idx;
            if (typeof idx !== "number") throw new Error("Invalid Antigravity step index");
            lastProcessedIdx = idx;
          } else {
            const rows = database
              .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC")
              .iterate(lastProcessedIdx);
            let nextUsage = usage;
            let nextIdx = lastProcessedIdx;
            for (const { idx, data } of rows) {
              if (typeof idx !== "number" || !Number.isSafeInteger(idx)) continue;
              nextIdx = idx;
              nextUsage = decodeStep(data, nextUsage);
            }
            lastProcessedIdx = nextIdx;
            usage = nextUsage;
          }
        }
        identity = fileIdentity;
        lastFingerprint = fingerprint;
        return usage.outputTokens === previous.outputTokens &&
          usage.liveDecode === previous.liveDecode
          ? null
          : usage;
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });
  const baseline = yield* read(true);
  return baseline === undefined
    ? undefined
    : read(false).pipe(Effect.map((result) => result ?? null));
});
