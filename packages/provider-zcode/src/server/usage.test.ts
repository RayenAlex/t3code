import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { totalTokens, type ProviderUsageScan } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";
import { vi } from "vite-plus/test";

import {
  awaitZcodeUsageCachePersisted,
  parseZcodeMessage,
  resolveZcodeUsageDatabases,
  zcodeUsageReader,
  type ZcodeMessageRow,
} from "./usage.ts";

const T0 = 1_797_964_800_000;

const RECORDED_MESSAGE = {
  role: "assistant",
  time: { created: 1_797_964_816_604, completed: 1_797_964_851_835 },
  modelId: "GLM-5.4",
  providerId: "account:bigmodel-individual-coding-plan",
  cost: 0,
  tokens: {
    total: 271_622,
    input: 270_858,
    output: 764,
    reasoning: 0,
    cache: { read: 270_464, write: 0 },
  },
} as const;
const RECORDED_TOTALS = {
  uncachedInputTokens: 394,
  cachedInputTokens: 270_464,
  cacheCreationTokens: 0,
  outputTokens: 764,
  reasoningTokens: 0,
};
const ROW: ZcodeMessageRow = { id: "msg_1", sessionId: "sess_1", timeCreated: 1_797_964_816_604 };

const parse = (source: string, row: ZcodeMessageRow = ROW) => parseZcodeMessage(source, row);
const parseData = (data: Record<string, unknown>, row: ZcodeMessageRow = ROW) =>
  parse(JSON.stringify({ ...RECORDED_MESSAGE, ...data }), row);

const message = (
  created: number,
  completed: number | undefined,
  overrides: Record<string, unknown> = {},
) => ({
  ...RECORDED_MESSAGE,
  time: { created, ...(completed === undefined ? {} : { completed }) },
  ...overrides,
});

describe("parseZcodeMessage", () => {
  it("subtracts cache counters from input and keeps reasoning inside output", () => {
    const record = parse(JSON.stringify(RECORDED_MESSAGE));
    assert.deepStrictEqual(record?.totals, RECORDED_TOTALS);
    assert.strictEqual(totalTokens(record!.totals), RECORDED_MESSAGE.tokens.total);

    const split = parseData({
      tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 300, write: 100 } },
    });
    assert.deepStrictEqual(split?.totals, {
      uncachedInputTokens: 600,
      cachedInputTokens: 300,
      cacheCreationTokens: 100,
      outputTokens: 200,
      reasoningTokens: 50,
    });
    assert.strictEqual(totalTokens(split!.totals), 1200);

    const clamped = parseData({
      tokens: { input: 100, output: 20, reasoning: 50, cache: { read: 150, write: 100 } },
    });
    assert.deepStrictEqual(clamped?.totals, {
      uncachedInputTokens: 0,
      cachedInputTokens: 100,
      cacheCreationTokens: 0,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it("reads the model from modelID and nested model records of older builds", () => {
    const modelOf = (data: Record<string, unknown>) => parseData(data)?.model;
    assert.strictEqual(modelOf({}), "GLM-5.4");
    assert.strictEqual(modelOf({ modelId: undefined, modelID: "GLM-5.2" }), "GLM-5.2");
    assert.strictEqual(
      modelOf({ modelId: undefined, model: { id: "GLM-5.3-Flash" } }),
      "GLM-5.3-Flash",
    );
    assert.strictEqual(
      modelOf({ modelId: undefined, model: { modelID: "GLM-5.3-Flash" } }),
      "GLM-5.3-Flash",
    );
    assert.strictEqual(modelOf({ modelId: "GLM-5.4", modelID: "GLM-5.2" }), "GLM-5.4");
    assert.isUndefined(modelOf({ modelId: undefined }));
  });

  it("keeps assistant replies that carry tokens and prices only a positive recorded cost", () => {
    const record = parse(JSON.stringify(RECORDED_MESSAGE));
    assert.strictEqual(record?.dedupeKey, JSON.stringify(["zcode", "msg_1"]));
    assert.strictEqual(record?.sessionId, "sess_1");
    assert.strictEqual(record?.reportedCostUsd, null);
    assert.strictEqual(parseData({ cost: 0.5 })?.reportedCostUsd, 0.5);
    assert.strictEqual(parseData({ cost: -1 })?.reportedCostUsd, null);

    for (const data of [
      { role: "user" },
      { cost: 0.5, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } },
      { tokens: undefined },
    ]) {
      assert.isNull(parseData(data));
    }
    assert.isNull(parse("{not json"));
  });

  it("timestamps a reply by its completion, then its creation, then its row", () => {
    const at = (time: unknown) => parseData({ time })?.timestampMs;
    assert.strictEqual(at({ created: 10, completed: 20 }), 20);
    assert.strictEqual(at({ created: 10 }), 10);
    assert.strictEqual(at({ created: 0, completed: -1 }), ROW.timeCreated);
    assert.isNull(parseData({ time: { created: "soon" } }, { ...ROW, timeCreated: null }));
  });
});

describe("resolveZcodeUsageDatabases", () => {
  it.effect("locates the database under the instance home, or where ZCode is told to keep it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* createHome();
      const locate = (environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = "darwin") =>
        resolveZcodeUsageDatabases(environment).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.HomeDirectory, "/host-home"),
        );
      const defaultDatabase = path.join(home, ".zcode", "cli", "db", "db.sqlite");

      assert.deepStrictEqual(yield* locate({ HOME: home }), [defaultDatabase]);
      assert.deepStrictEqual(yield* locate({}), [
        path.join("/host-home", ".zcode", "cli", "db", "db.sqlite"),
      ]);
      assert.deepStrictEqual(yield* locate({ USERPROFILE: home }, "win32"), [defaultDatabase]);

      const elsewhere = path.join(home, "elsewhere.sqlite");
      assert.deepStrictEqual(
        yield* locate({ HOME: home, ZCODE_SESSION_DB_PATH: ` ${elsewhere} ` }),
        [elsewhere],
      );
      assert.deepStrictEqual(yield* locate({ HOME: home, ZCODE_SESSION_DB: "~/session.sqlite" }), [
        path.join(home, "session.sqlite"),
      ]);
      assert.deepStrictEqual(
        yield* locate({ HOME: home, ZCODE_SESSION_DB_PATH: "relative.sqlite" }),
        [],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const ZCODE_MESSAGE_TABLE = `CREATE TABLE message (
  id text primary key,
  session_id text not null,
  time_created integer not null,
  time_updated integer not null,
  data text not null,
  sequence integer
)`;

interface MessageRow {
  readonly id: string;
  readonly created: number;
  readonly updated: number;
  readonly data: Record<string, unknown>;
}

const createHome = Effect.fn(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "zcode-home-" })
    .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
});

const createDatabase = Effect.fn(function* (options: { readonly wal?: boolean } = {}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* createHome();
  const dir = path.join(home, ".zcode", "cli", "db");
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  const dbPath = path.join(dir, "db.sqlite");
  const db = yield* Layer.build(NodeSqliteClient.layer({ filename: dbPath })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );
  yield* db.unsafe(ZCODE_MESSAGE_TABLE);
  if (options.wal) {
    yield* db.unsafe("PRAGMA journal_mode = WAL");
    yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
  }
  const insert = (row: MessageRow) =>
    db.unsafe(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
      [row.id, "session-1", row.created, row.updated, JSON.stringify(row.data)],
    );
  return { fileSystem, path, home, dir, dbPath, insert };
});

interface ScanOptions {
  readonly windowStartMs?: number;
  readonly fromMemory?: boolean;
  readonly maxStaleMs?: number;
  readonly stateDir?: string;
}

const scan = (
  reader: typeof zcodeUsageReader,
  environments: ReadonlyArray<NodeJS.ProcessEnv>,
  options: ScanOptions = {},
) => {
  if (reader.kind !== "scan") throw new Error("Expected a ZCode scan reader");
  return reader.scan({
    instances: environments.map((environment, index) => ({
      instanceId: ProviderInstanceId.make(`zcode-${index}`),
      config: undefined,
      environment,
      configured: true,
    })),
    settings: DEFAULT_SERVER_SETTINGS,
    windowStartMs: 0,
    retentionCutoffMs: 0,
    awaitRefresh: true,
    ...options,
  });
};

const row = (id: string, created: number, completed?: number, updated = completed ?? created) => ({
  id,
  created,
  updated,
  data: message(created, completed),
});

const dedupeKeysOf = (sources: ReadonlyArray<ProviderUsageScan>) =>
  sources[0]?.files?.flatMap((file) => file.records.map((record) => record.dedupeKey)) ?? [];

interface SqlCounts {
  statements: number;
  bodies: number;
}

const trackWorkerSql = (counts: SqlCounts) => {
  const original = NodeWorkerThreads.Worker.prototype.postMessage;
  return Effect.acquireRelease(
    Effect.sync(() =>
      vi.spyOn(NodeWorkerThreads.Worker.prototype, "postMessage").mockImplementation(function (
        this: NodeWorkerThreads.Worker,
        message,
        transferList,
      ) {
        if (typeof message === "object" && message !== null && "sql" in message) {
          counts.statements++;
          const bodyRead = typeof message.sql === "string" && message.sql.includes("rowid IN");
          if (bodyRead && "params" in message && Array.isArray(message.params)) {
            counts.bodies += message.params.length;
          }
        }
        return original.call(this, message, transferList);
      }),
    ),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
};

const trackMainThreadBodyReads = (counts: SqlCounts) => {
  const original = NodeSqlite.StatementSync.prototype.all;
  return Effect.acquireRelease(
    Effect.sync(() =>
      vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
        this: NodeSqlite.StatementSync,
        ...params
      ) {
        if (this.sourceSQL.includes("rowid IN")) counts.bodies += params.length;
        return original.apply(this, params);
      }),
    ),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
};

const reset = (counts: SqlCounts) => {
  counts.statements = 0;
  counts.bodies = 0;
};

describe("zcodeUsageReader", () => {
  it.effect("reads each session database once and keeps replies inside the window", () =>
    Effect.gen(function* () {
      const { fileSystem, path, home, dir, dbPath, insert } = yield* createDatabase({ wal: true });
      yield* insert(row("inside-reply", T0 + 1_000, T0 + 2_000));
      yield* insert(row("straddling-reply", T0 - 5_000, T0 + 3_000, T0 + 3_000));
      yield* insert(row("earlier-reply", T0 - 9_000, T0 - 8_000));
      yield* insert(row("edited-earlier-reply", T0 - 9_000, T0 - 8_000, T0 + 9_000));
      yield* insert({ ...row("question", T0 + 500), data: { ...RECORDED_MESSAGE, role: "user" } });
      yield* insert({
        ...row("empty-reply", T0 + 600),
        data: message(T0 + 600, undefined, { tokens: { input: 0, output: 0 } }),
      });
      const aliasHome = path.join(home, "alias");
      yield* fileSystem.makeDirectory(aliasHome);
      yield* fileSystem.symlink(path.join(home, ".zcode"), path.join(aliasHome, ".zcode"));
      const worker = { statements: 0, bodies: 0 };
      yield* trackWorkerSql(worker);
      const mainThread = { statements: 0, bodies: 0 };
      yield* trackMainThreadBodyReads(mainThread);

      const sources = yield* scan(zcodeUsageReader, [{ HOME: home }, { HOME: aliasHome }], {
        windowStartMs: T0,
      });
      assert.deepStrictEqual(
        sources.map((source) => source.dir),
        [dir],
      );
      const [file] = sources[0]?.files ?? [];
      assert.strictEqual(file?.path, dbPath);
      assert.deepStrictEqual(
        file?.records.map((record) => [record.dedupeKey, record.timestampMs, record.model]),
        [
          [JSON.stringify(["zcode", "inside-reply"]), T0 + 2_000, "GLM-5.4"],
          [JSON.stringify(["zcode", "straddling-reply"]), T0 + 3_000, "GLM-5.4"],
        ],
      );
      assert.deepStrictEqual(file?.records[0]?.totals, RECORDED_TOTALS);
      assert.isAbove(worker.bodies, 0);
      assert.strictEqual(mainThread.bodies, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a missing database instead of reading", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* createHome();
      const sources = yield* scan(zcodeUsageReader, [{ HOME: home }]);
      assert.deepStrictEqual(sources, [
        { dir: path.join(home, ".zcode", "cli", "db"), files: null },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reports a partial source while the database cannot be read, even after an earlier good read",
    () =>
      Effect.gen(function* () {
        const { fileSystem, home, dir, dbPath, insert } = yield* createDatabase();
        yield* insert(row("reply-a", T0 + 1_000, T0 + 2_000));
        assert.isUndefined(
          (yield* scan(zcodeUsageReader, [{ HOME: home }], { maxStaleMs: 60_000 }))[0]?.status,
        );

        yield* fileSystem.remove(dbPath);
        yield* fileSystem.writeFileString(dbPath, "not a database");
        const partial: ProviderUsageScan = {
          dir,
          files: [{ path: dbPath, records: [] }],
          status: "partial",
          message: "Some ZCode history could not be read.",
        };
        assert.deepStrictEqual(yield* scan(zcodeUsageReader, [{ HOME: home }]), [partial]);
        assert.deepStrictEqual(
          yield* scan(zcodeUsageReader, [{ HOME: home }], { maxStaleMs: 60_000 }),
          [partial],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("parses a database again only once it changed", () =>
    Effect.gen(function* () {
      const { home, insert } = yield* createDatabase({ wal: true });
      yield* insert(row("reply-a", T0 + 1_000, T0 + 2_000));
      const sql = { statements: 0, bodies: 0 };
      yield* trackWorkerSql(sql);

      const first = yield* scan(zcodeUsageReader, [{ HOME: home }]);
      assert.deepStrictEqual(dedupeKeysOf(first), [JSON.stringify(["zcode", "reply-a"])]);
      assert.strictEqual(sql.bodies, 1);

      reset(sql);
      yield* scan(zcodeUsageReader, [{ HOME: home }]);
      assert.strictEqual(sql.statements, 0);
      const provisional = yield* scan(zcodeUsageReader, [{ HOME: home }], { fromMemory: true });
      assert.strictEqual(provisional[0]?.refreshing, true);

      yield* insert(row("reply-b", T0 + 3_000, T0 + 4_000));
      const next = yield* scan(zcodeUsageReader, [{ HOME: home }]);
      assert.strictEqual(dedupeKeysOf(next).length, 2);
      assert.strictEqual(sql.bodies, 1);

      reset(sql);
      const narrowed = yield* scan(zcodeUsageReader, [{ HOME: home }], {
        windowStartMs: T0 + 3_000,
      });
      assert.deepStrictEqual(dedupeKeysOf(narrowed), [JSON.stringify(["zcode", "reply-b"])]);
      assert.strictEqual(sql.statements, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reloads a persisted snapshot only while the database stays untouched", () =>
    Effect.gen(function* () {
      const { fileSystem, path, home, insert } = yield* createDatabase();
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zcode-state-" });
      yield* insert(row("reply-a", T0 + 1_000, T0 + 2_000));
      yield* scan(zcodeUsageReader, [{ HOME: home }], { stateDir });
      yield* awaitZcodeUsageCachePersisted(stateDir);
      assert.include(
        yield* fileSystem.readFileString(path.join(stateDir, "usage-zcode-cache-v1.json")),
        "reply-a",
      );

      vi.resetModules();
      const usage = yield* Effect.promise(() => import("./usage.ts"));
      const sql = { statements: 0, bodies: 0 };
      yield* trackWorkerSql(sql);
      const reloaded = yield* scan(usage.zcodeUsageReader, [{ HOME: home }], { stateDir });
      assert.deepStrictEqual(dedupeKeysOf(reloaded), [JSON.stringify(["zcode", "reply-a"])]);
      assert.strictEqual(sql.statements, 0);

      yield* insert(row("reply-b", T0 + 3_000, T0 + 4_000));
      const changed = yield* scan(usage.zcodeUsageReader, [{ HOME: home }], { stateDir });
      assert.strictEqual(dedupeKeysOf(changed).length, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
