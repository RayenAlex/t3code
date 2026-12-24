import { UsageTokenTotals } from "@t3tools/contracts/usage";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { ZcodeSettings } from "../settings.ts";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export interface ZcodeMessageRow {
  readonly id: unknown;
  readonly sessionId: unknown;
  readonly timeCreated: unknown;
}

export function parseZcodeMessage(source: string, row: ZcodeMessageRow): UsageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const message = object(parsed);
  if (message.role !== "assistant") return null;
  const modelReference = object(message.model);
  const model =
    text(message.modelId) ||
    text(message.modelID) ||
    text(modelReference.id) ||
    text(modelReference.modelID);
  const time = object(message.time);
  const timestampMs = [time.completed, time.created, row.timeCreated].find(positiveFinite);
  if (!model || timestampMs === undefined) return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const inputIncludingCache = tokenCount(usage.input);
  const cachedInputTokens = Math.min(inputIncludingCache, tokenCount(cache.read));
  const cacheCreationTokens = Math.min(
    inputIncludingCache - cachedInputTokens,
    tokenCount(cache.write),
  );
  const outputIncludingReasoning = tokenCount(usage.output);
  const totals = {
    uncachedInputTokens: inputIncludingCache - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: outputIncludingReasoning,
    reasoningTokens: Math.min(outputIncludingReasoning, tokenCount(usage.reasoning)),
  };
  if (totalTokens(totals) === 0) return null;
  const id = text(row.id);
  return {
    provider: "zcode",
    timestampMs,
    model,
    sessionId: text(row.sessionId),
    totals,
    reportedCostUsd: positiveFinite(message.cost) ? message.cost : null,
    speed: "standard",
    dedupeKey: id ? JSON.stringify(["zcode", id]) : null,
  };
}

interface CachedRow {
  readonly id: unknown;
  readonly updated: unknown;
  readonly size: unknown;
  readonly record: UsageRecord | null;
}

interface CachedDatabase {
  readonly stamp: string;
  readonly coveredSinceMs: number;
  readonly scannedAtMs: number;
  readonly records: readonly UsageRecord[];
}

interface ListedRow {
  readonly row_id: number;
  readonly id: unknown;
  readonly session_id: unknown;
  readonly created: unknown;
  readonly updated: unknown;
  readonly size: unknown;
}

interface MessageRow extends ListedRow {
  readonly data: unknown;
}

const CACHE_FILE_NAME = "usage-zcode-cache-v1.json";
const CACHE_VERSION = 1 as const;
const PERSIST_DEBOUNCE_MS = 2_000;
const MESSAGE_PAGE_SIZE = 256;
const PARTIAL_MESSAGE = "Some ZCode history could not be read.";

const decodeCacheFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(CACHE_VERSION),
      databases: Schema.Record(
        Schema.String,
        Schema.Struct({
          stamp: Schema.String,
          since: Schema.Finite,
          records: Schema.Array(
            Schema.Struct({
              timestampMs: Schema.Finite,
              model: Schema.String,
              sessionId: Schema.String,
              totals: UsageTokenTotals,
              reportedCostUsd: Schema.NullOr(Schema.Finite),
              dedupeKey: Schema.NullOr(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);

const rowCache = new Map<string, { version: string; rows: Map<number, CachedRow> }>();
const databaseCache = new Map<string, CachedDatabase>();
const loadedStateDirs = new Set<string>();
const persistStateByDir = new Map<
  string,
  {
    dirty: boolean;
    lock: Semaphore.Semaphore;
    debounceFiber: Fiber.Fiber<void> | undefined;
    pendingPersists: Set<Fiber.Fiber<void>>;
    write: Effect.Effect<void> | undefined;
  }
>();
const readLock = Semaphore.makeUnsafe(1);

const loadDiskCache = Effect.fn("zcodeUsageReader.loadDiskCache")(function* (stateDir: string) {
  if (loadedStateDirs.has(stateDir)) return;
  loadedStateDirs.add(stateDir);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const document = yield* fileSystem.readFileString(path.join(stateDir, CACHE_FILE_NAME)).pipe(
    Effect.flatMap(decodeCacheFile),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  if (document === null) return;
  for (const [dbPath, { stamp, since, records }] of Object.entries(document.databases)) {
    if (databaseCache.has(dbPath)) continue;
    databaseCache.set(dbPath, {
      stamp,
      coveredSinceMs: since,
      scannedAtMs: 0,
      records: records.map((record) => ({
        ...record,
        provider: "zcode" as const,
        speed: "standard" as const,
      })),
    });
  }
});

function encodeCacheFile(): string {
  return JSON.stringify({
    version: CACHE_VERSION,
    databases: Object.fromEntries(
      [...databaseCache].map(([dbPath, database]) => [
        dbPath,
        {
          stamp: database.stamp,
          since: database.coveredSinceMs,
          records: database.records,
        },
      ]),
    ),
  });
}

const schedulePersist = Effect.fnUntraced(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let state = persistStateByDir.get(stateDir);
  if (state === undefined) {
    state = {
      dirty: false,
      lock: Semaphore.makeUnsafe(1),
      debounceFiber: undefined,
      pendingPersists: new Set(),
      write: undefined,
    };
    persistStateByDir.set(stateDir, state);
  }
  state.dirty = true;
  if (state.debounceFiber !== undefined) return;
  const cachePath = path.join(stateDir, CACHE_FILE_NAME);
  const persistState = state;
  const write = Effect.gen(function* () {
    if (!persistState.dirty) return;
    persistState.dirty = false;
    yield* Effect.sync(encodeCacheFile).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() =>
        Effect.sync(() => {
          persistState.dirty = true;
        }),
      ),
    );
  }).pipe(persistState.lock.withPermit);
  const trackWrite = Effect.forkDetach(write).pipe(
    Effect.map((fiber) => {
      persistState.pendingPersists.add(fiber);
      fiber.addObserver(() => persistState.pendingPersists.delete(fiber));
      return fiber;
    }),
  );
  persistState.write = trackWrite.pipe(Effect.flatMap(Fiber.await), Effect.asVoid);
  persistState.debounceFiber = yield* Effect.forkDetach(
    Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          persistState.debounceFiber = undefined;
        }),
      ),
      Effect.andThen(trackWrite),
      Effect.asVoid,
    ),
  );
});

export const awaitZcodeUsageCachePersisted = (stateDir: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const state = persistStateByDir.get(stateDir);
    if (state === undefined) return Effect.void;
    const waiting = state.debounceFiber;
    state.debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...state.pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          state.dirty && state.write !== undefined ? state.write : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });

const timeOf = (time: Option.Option<Date>): number =>
  Option.match(time, { onNone: () => -1, onSome: (value) => value.getTime() });

const fileIdentity = (info: FileSystem.File.Info): string =>
  `${info.dev}:${Option.getOrElse(info.ino, () => 0n)}:${timeOf(info.birthtime)}`;

const fileStamp = (info: FileSystem.File.Info): string => `${info.size}:${timeOf(info.mtime)}`;

interface DatabaseRead {
  readonly missing: boolean;
  readonly error: boolean;
  readonly records: readonly UsageRecord[];
}

const readDatabase = Effect.fn("readZcodeUsage")(function* (
  dbPath: string,
  sinceMs: number,
  retentionCutoffMs: number,
  stateDir: string | undefined,
): Effect.fn.Return<DatabaseRead, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const main = yield* fileSystem.stat(dbPath).pipe(Effect.option);
  if (Option.isNone(main)) {
    if (databaseCache.delete(dbPath) && stateDir !== undefined) yield* schedulePersist(stateDir);
    return { missing: true, error: false, records: [] };
  }
  const wal = yield* fileSystem.stat(`${dbPath}-wal`).pipe(Effect.option);
  const identity = fileIdentity(main.value);
  const stamp = `${identity}/${fileStamp(main.value)}/${Option.match(wal, {
    onNone: () => "none",
    onSome: fileStamp,
  })}`;
  const cached = databaseCache.get(dbPath);
  if (cached !== undefined && cached.stamp === stamp && cached.coveredSinceMs <= sinceMs) {
    return { missing: false, error: false, records: cached.records };
  }
  const records: UsageRecord[] = [];
  let missingTable = false;
  let sqlFailed = false;
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tables = new Set(
      (yield* sql.unsafe<{ readonly name: unknown }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )).map((row) => row.name),
    );
    if (!tables.has("message")) {
      missingTable = true;
      return;
    }
    const listed = yield* sql.unsafe<ListedRow>(
      `SELECT rowid AS row_id, id, session_id, time_created AS created, time_updated AS updated,
         octet_length(data) AS size
       FROM message WHERE time_updated >= ? ORDER BY rowid`,
      [sinceMs],
    );
    const previous = rowCache.get(dbPath);
    const reusable = previous?.version === identity ? previous.rows : undefined;
    const rows = new Map<number, CachedRow>();
    const misses: ListedRow[] = [];
    for (const row of listed) {
      const hit = reusable?.get(row.row_id);
      if (hit && hit.id === row.id && hit.updated === row.updated && hit.size === row.size) {
        rows.set(row.row_id, hit);
      } else {
        misses.push(row);
      }
    }
    for (let start = 0; start < misses.length; start += MESSAGE_PAGE_SIZE) {
      const page = misses.slice(start, start + MESSAGE_PAGE_SIZE);
      const messages = yield* sql
        .unsafe<MessageRow>(
          `SELECT rowid AS row_id, id, session_id, time_created AS created, time_updated AS updated,
             octet_length(data) AS size, data
           FROM message WHERE rowid IN (${page.map(() => "?").join(", ")}) ORDER BY rowid`,
          page.map((row) => row.row_id),
        )
        .pipe(Effect.withTracerEnabled(false));
      const parsed = new Map<number, UsageRecord | null>();
      for (const message of messages) {
        parsed.set(
          message.row_id,
          parseZcodeMessage(text(message.data), {
            id: message.id,
            sessionId: message.session_id,
            timeCreated: message.created,
          }),
        );
      }
      for (const row of page) {
        rows.set(row.row_id, {
          id: row.id,
          updated: row.updated,
          size: row.size,
          record: parsed.get(row.row_id) ?? null,
        });
      }
      yield* Effect.yieldNow;
    }
    for (const row of listed) {
      const record = rows.get(row.row_id)?.record;
      if (record !== null && record !== undefined && record.timestampMs >= sinceMs) {
        records.push(record);
      }
    }
    for (const [rowId, entry] of reusable ?? []) {
      const { updated } = entry;
      if (typeof updated === "number" && updated < sinceMs && updated >= retentionCutoffMs) {
        rows.set(rowId, entry);
      }
    }
    rowCache.set(dbPath, { version: identity, rows });
  }).pipe(
    (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: dbPath, readonly: true, writerWorker: true }).pipe(
        Layer.catch(() => NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
      ),
    ),
    Effect.catchTags({
      SqlError: () => {
        sqlFailed = true;
        return Effect.void;
      },
    }),
  );
  if (sqlFailed) {
    if (databaseCache.delete(dbPath) && stateDir !== undefined) yield* schedulePersist(stateDir);
  } else if (!missingTable) {
    databaseCache.set(dbPath, {
      stamp,
      coveredSinceMs: sinceMs,
      scannedAtMs: yield* Clock.currentTimeMillis,
      records,
    });
    if (stateDir !== undefined) yield* schedulePersist(stateDir);
  }
  return { missing: false, error: missingTable || sqlFailed, records: sqlFailed ? [] : records };
}, readLock.withPermit);

const zcodeHome = Effect.fn("zcodeHome")(function* (environment: NodeJS.ProcessEnv) {
  const platform = yield* HostProcess.Platform;
  return (
    (platform === "win32" ? environment.USERPROFILE : environment.HOME) ||
    (yield* HostProcess.HomeDirectory)
  );
});

export const resolveZcodeUsageDatabases = Effect.fn("resolveZcodeUsageDatabases")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const override = (environment.ZCODE_SESSION_DB_PATH || environment.ZCODE_SESSION_DB)?.trim();
  const home = yield* zcodeHome(environment);
  if (override) {
    if (!path.isAbsolute(override) && !override.startsWith("~/")) return [];
    return [path.resolve(expandHomePath(override, home))];
  }
  return [path.join(home, ".zcode", "cli", "db", "db.sqlite")];
});

export type ZcodeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const zcodeUsageReader: ProviderUsageReader<ZcodeSettings, ZcodeUsageReaderEnv> = {
  kind: "scan",
  provider: "zcode",
  awaitPersisted: awaitZcodeUsageCachePersisted,
  scan: Effect.fn("zcodeUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory,
    maxStaleMs,
    stateDir,
  }) {
    if (stateDir !== undefined) yield* loadDiskCache(stateDir);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const databases = new Set<string>();
    for (const instance of instances) {
      for (const database of yield* resolveZcodeUsageDatabases(instance.environment)) {
        databases.add(
          yield* fileSystem.realPath(database).pipe(Effect.orElseSucceed(() => database)),
        );
      }
    }
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(
      [...databases].sort(),
      (dbPath) =>
        Effect.gen(function* () {
          const dir = path.dirname(dbPath);
          const files = (records: readonly UsageRecord[]) => [
            {
              path: dbPath,
              records: records.filter((record) => record.timestampMs >= windowStartMs),
            },
          ];
          const cached = databaseCache.get(dbPath);
          if (cached !== undefined && cached.coveredSinceMs <= windowStartMs) {
            if (
              maxStaleMs !== undefined &&
              maxStaleMs > 0 &&
              nowMs - cached.scannedAtMs <= maxStaleMs
            ) {
              return { dir, files: files(cached.records) };
            }
            if (fromMemory === true) {
              return { dir, files: files(cached.records), refreshing: true as const };
            }
          }
          const result = yield* readDatabase(dbPath, windowStartMs, retentionCutoffMs, stateDir);
          if (result.missing) return { dir, files: null };
          return {
            dir,
            files: files(result.records),
            ...(result.error ? { status: "partial" as const, message: PARTIAL_MESSAGE } : {}),
          };
        }),
      { concurrency: "unbounded" },
    );
  }),
};
