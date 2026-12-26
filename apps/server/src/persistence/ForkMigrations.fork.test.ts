import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  FORK_MIGRATIONS_TABLE,
  FORK_MIGRATION_HEAD,
  ForkMigrationEntries,
  type ForkMigrationEntry,
  checkForkMigrationHistory,
  checkForkMigrations,
  forkMigrationEntries,
  runForkMigrations,
  validateForkMigrationManifest,
} from "./ForkMigrations.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkDatabaseFile,
  checkMigrations,
  migrationIdByName,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";
import { recordedForkMigrations } from "./databaseMigrationHead.ts";
import { initializeV2Database } from "./initializeV2Database.ts";

const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

class BetaTestError extends Schema.TaggedError<BetaTestError>()("BetaTestError", {}) {}

const makeEntry = (
  id: number,
  name: string,
  body: Effect.Effect<void, SqlError.SqlError | BetaTestError, SqlClient.SqlClient>,
  requiresMainMigrationId = BUILD_MIGRATION_HEAD,
): ForkMigrationEntry => ({
  id,
  name,
  requiresMainMigrationId,
  load: () => Promise.resolve({ default: body }),
});

const forkRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return [];
  return yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM fork_sql_migrations ORDER BY migration_id
  `;
});

const readForkRows = (dbPath: string) =>
  forkRows.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

const tableExists = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
    return rows.length > 0;
  });

const createMainMigratedDatabase = (dbPath: string) =>
  runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    Effect.asVoid,
  );

const seedForkTableRows = (
  dbPath: string,
  rows: ReadonlyArray<{ readonly id: number; readonly name: string }>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE fork_sql_migrations (
        migration_id integer PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      )
    `;
    for (const row of rows) {
      yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (${row.id}, ${row.name})`;
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })), Effect.asVoid);

const openServerDb = (dbPath: string, entries: ReadonlyArray<ForkMigrationEntry>) =>
  Effect.void.pipe(
    Effect.provide(
      Sqlite.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.succeed(ForkMigrationEntries, entries)),
      ),
    ),
    Effect.asVoid,
  );

const preflightTrial = {
  updateCommand: "t3 update --yes",
  cacheBytes: 0,
  launcherVersion: "0.0.46-nightly.20261014.3093",
};

describe("ForkMigrations manifest and history", () => {
  it("ships an empty default fork manifest and head zero", () => {
    expect(forkMigrationEntries).toEqual([]);
    expect(FORK_MIGRATION_HEAD).toBe(0);
    expect(validateForkMigrationManifest([], BUILD_MIGRATION_HEAD)).toEqual({});
  });

  it("rejects invalid manifests with explicit reasons", () => {
    const alpha = makeEntry(1, "Alpha", Effect.void);
    const beta = makeEntry(2, "Beta", Effect.void);
    expect(
      validateForkMigrationManifest(
        [alpha, makeEntry(3, "Gamma", Effect.void)],
        BUILD_MIGRATION_HEAD,
      ).reason,
    ).toContain("contiguous");
    expect(validateForkMigrationManifest([beta], BUILD_MIGRATION_HEAD).reason).toBeDefined();
    expect(
      validateForkMigrationManifest([alpha, { ...beta, name: "Alpha" }], BUILD_MIGRATION_HEAD)
        .reason,
    ).toContain("Duplicate");
    expect(
      validateForkMigrationManifest([makeEntry(1, "  ", Effect.void)], BUILD_MIGRATION_HEAD).reason,
    ).toBeDefined();
    for (const invalidDep of [BUILD_MIGRATION_HEAD + 1, -1, 1.5]) {
      expect(
        validateForkMigrationManifest(
          [makeEntry(1, "Alpha", Effect.void, invalidDep)],
          BUILD_MIGRATION_HEAD,
        ).reason,
      ).toBeDefined();
    }
    expect(
      validateForkMigrationManifest(
        [makeEntry(1, "Alpha", Effect.void, BUILD_MIGRATION_HEAD)],
        BUILD_MIGRATION_HEAD,
      ).reason,
    ).toBeUndefined();
  });

  it("validates recorded fork history for unknown, missing, and renamed rows", () => {
    const entries = [makeEntry(1, "Alpha", Effect.void), makeEntry(2, "Beta", Effect.void)];
    expect(
      checkForkMigrationHistory(
        [
          { id: 1, name: "Alpha" },
          { id: 99, name: "FutureFork" },
        ],
        entries,
        BUILD_MIGRATION_HEAD,
      ).reason,
    ).toContain("99_FutureFork");
    expect(
      checkForkMigrationHistory([{ id: 0, name: "Zero" }], entries, BUILD_MIGRATION_HEAD).reason,
    ).toBeDefined();
    expect(
      checkForkMigrationHistory([{ id: 2, name: "Beta" }], entries, BUILD_MIGRATION_HEAD).reason,
    ).toBeDefined();
    expect(
      checkForkMigrationHistory(
        [
          { id: 1, name: "WrongName" },
          { id: 2, name: "Beta" },
        ],
        entries,
        BUILD_MIGRATION_HEAD,
      ).reason,
    ).toContain("1_Alpha");
    expect(
      checkForkMigrationHistory([{ id: 1, name: "Alpha" }], entries, BUILD_MIGRATION_HEAD),
    ).toMatchObject({ latest: 1, head: 2, pendingCount: 1 });
    expect(
      checkForkMigrationHistory(
        [
          { id: 1, name: "Alpha" },
          { id: 2, name: "Beta" },
        ],
        entries,
        BUILD_MIGRATION_HEAD,
      ),
    ).toMatchObject({ latest: 2, head: 2, pendingCount: 0 });
  });

  it.effect(
    "checkForkMigrations tolerates absent table without creating it and rejects unknown rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const absent = yield* checkForkMigrations(BUILD_MIGRATION_HEAD);
        expect(absent).toEqual({ latest: 0, head: 1, pendingCount: 1 });
        assert.isFalse(yield* tableExists(FORK_MIGRATIONS_TABLE));

        yield* sql`CREATE TABLE fork_sql_migrations (migration_id integer PRIMARY KEY NOT NULL, name VARCHAR(255) NOT NULL)`;
        yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (99, 'FutureFork')`;
        const error = yield* Effect.flip(checkForkMigrations(BUILD_MIGRATION_HEAD));
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(error.kind, "BadState");
        assert.include(error.message, "99_FutureFork");
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        Effect.provideService(ForkMigrationEntries, [makeEntry(1, "Alpha", Effect.void)]),
      ),
  );

  it.effect(
    "runForkMigrations refuses unmet main migration dependencies before running anything",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          runForkMigrations({
            mainLatest: BUILD_MIGRATION_HEAD - 1,
            mainBuildHead: BUILD_MIGRATION_HEAD,
            totalSteps: 1,
          }),
        );
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(error.kind, "BadState");
        assert.include(error.message, "requires main migration");
        assert.isFalse(yield* tableExists(FORK_MIGRATIONS_TABLE));
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        Effect.provideService(ForkMigrationEntries, [
          makeEntry(1, "NeedsHead", Effect.void, BUILD_MIGRATION_HEAD),
        ]),
      ),
  );
});

describe("ForkMigrations execution and Sqlite entry points", () => {
  it.effect("runs main 1..191 then fork 1..2 on a fresh database, idempotently", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-fresh-" }),
        "statev2.sqlite",
      );
      let alphaRuns = 0;
      let betaRuns = 0;
      const entries = [
        makeEntry(
          1,
          "ForkAlpha",
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            alphaRuns += 1;
            yield* sql`CREATE TABLE fork_alpha_probe (value TEXT NOT NULL)`;
            yield* sql`INSERT INTO fork_alpha_probe (value) VALUES ('alpha')`;
          }),
          100,
        ),
        makeEntry(
          2,
          "ForkBeta",
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            betaRuns += 1;
            yield* sql`CREATE TABLE fork_beta_probe (value TEXT NOT NULL)`;
            yield* sql`INSERT INTO fork_beta_probe (value) VALUES ('beta')`;
          }),
        ),
      ];

      const runOnce = Effect.gen(function* () {
        yield* runMigrations();
        return yield* checkMigrations();
      });

      const initial = yield* checkMigrations().pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
        Effect.provideService(ForkMigrationEntries, entries),
      );
      expect(initial).toMatchObject({
        latest: 0,
        forkLatest: 0,
        forkHead: 2,
        hasPendingMigrations: true,
      });

      const afterFirst = yield* runOnce.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
        Effect.provideService(ForkMigrationEntries, entries),
      );
      expect(afterFirst).toMatchObject({
        latest: BUILD_MIGRATION_HEAD,
        forkLatest: 2,
        forkHead: 2,
        hasPendingMigrations: false,
      });
      expect(alphaRuns).toBe(1);
      expect(betaRuns).toBe(1);
      expect(yield* readForkRows(dbPath)).toEqual([
        { id: 1, name: "ForkAlpha" },
        { id: 2, name: "ForkBeta" },
      ]);

      const afterSecond = yield* runOnce.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
        Effect.provideService(ForkMigrationEntries, entries),
      );
      expect(afterSecond.hasPendingMigrations).toBe(false);
      expect(alphaRuns).toBe(1);
      expect(betaRuns).toBe(1);
      const alphaRows = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`SELECT value FROM fork_alpha_probe`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      expect(alphaRows).toEqual([{ value: "alpha" }]);
      const mainLedger = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly id: number; readonly name: string }>`
          SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      expect(mainLedger.map((row) => [row.id, row.name])).toEqual(migrationManifest);
    }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );

  it.effect(
    "runs pending fork migrations once via Server layerFromPath when main is already at head",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-server-" }),
          "statev2.sqlite",
        );
        yield* createMainMigratedDatabase(dbPath);
        assert.deepStrictEqual(yield* readForkRows(dbPath), []);

        let alphaRuns = 0;
        const entries = [
          makeEntry(
            1,
            "ForkAlpha",
            Effect.gen(function* () {
              alphaRuns += 1;
              const sql = yield* SqlClient.SqlClient;
              yield* sql`CREATE TABLE server_fork_probe (id INTEGER PRIMARY KEY)`;
            }),
          ),
        ];

        yield* openServerDb(dbPath, entries);
        expect(Sqlite.lastSetup.migrated).toBe(true);
        expect(alphaRuns).toBe(1);
        expect(yield* readForkRows(dbPath)).toEqual([{ id: 1, name: "ForkAlpha" }]);

        yield* openServerDb(dbPath, entries);
        expect(Sqlite.lastSetup.migrated).toBe(false);
        expect(alphaRuns).toBe(1);
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "runs pending fork migrations via CLI layerCliConfig and respects server ownership",
    () =>
      Effect.gen(function* () {
        const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-cli-" });

        yield* Effect.gen(function* () {
          const { dbPath } = yield* ServerConfig.ServerConfig;
          yield* createMainMigratedDatabase(dbPath);
          assert.deepStrictEqual(yield* readForkRows(dbPath), []);

          let cliRuns = 0;
          const entries = [
            makeEntry(
              1,
              "ForkCli",
              Effect.gen(function* () {
                cliRuns += 1;
                const sql = yield* SqlClient.SqlClient;
                yield* sql`CREATE TABLE cli_fork_probe (id INTEGER PRIMARY KEY)`;
              }),
            ),
          ];
          const cliLayer = Sqlite.layerCliConfig.pipe(
            Layer.provide(Layer.succeed(ForkMigrationEntries, entries)),
          );

          yield* Effect.void.pipe(Effect.provide(cliLayer));
          expect(Sqlite.lastSetup.migrated).toBe(true);
          expect(cliRuns).toBe(1);

          yield* Effect.void.pipe(Effect.provide(cliLayer));
          expect(Sqlite.lastSetup.migrated).toBe(false);
          expect(cliRuns).toBe(1);

          const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
          const lockedEntries = [
            ...entries,
            makeEntry(
              2,
              "ForkLocked",
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`CREATE TABLE locked_fork_probe (id INTEGER PRIMARY KEY)`;
              }),
            ),
          ];
          const lockedLayer = Sqlite.layerCliConfig.pipe(
            Layer.provide(Layer.succeed(ForkMigrationEntries, lockedEntries)),
          );
          const ownedFailure = yield* Effect.gen(function* () {
            yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath);
            return yield* Effect.exit(Effect.void.pipe(Effect.provide(lockedLayer)));
          }).pipe(Effect.scoped);
          assert.isTrue(Exit.isFailure(ownedFailure));
          if (Exit.isFailure(ownedFailure)) {
            assert.instanceOf(Cause.squash(ownedFailure.cause), Sqlite.ServerOwnsDatabaseError);
          }
          expect(yield* readForkRows(dbPath)).toEqual([{ id: 1, name: "ForkCli" }]);
          assert.isFalse(
            yield* tableExists("locked_fork_probe").pipe(
              Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
            ),
          );
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(baseLayer))), Effect.scoped);
      }),
  );

  it.effect(
    "resumes after a failed fork migration without re-running committed fork migrations",
    () =>
      Effect.gen(function* () {
        let alphaRuns = 0;
        let shouldFailBeta = true;
        const entries = [
          makeEntry(
            1,
            "Alpha",
            Effect.gen(function* () {
              alphaRuns += 1;
              const sql = yield* SqlClient.SqlClient;
              yield* sql`CREATE TABLE fork_alpha_ok (value TEXT NOT NULL)`;
              yield* sql`INSERT INTO fork_alpha_ok (value) VALUES ('kept')`;
            }),
          ),
          makeEntry(
            2,
            "Beta",
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`CREATE TABLE fork_beta_partial (value TEXT NOT NULL)`;
              if (shouldFailBeta) {
                return yield* new BetaTestError();
              }
              yield* sql`INSERT INTO fork_beta_partial (value) VALUES ('done')`;
            }),
          ),
        ];

        yield* Effect.gen(function* () {
          yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
          const error = yield* Effect.flip(runMigrations());
          if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
          assert.equal(error.kind, "Failed");
          assert.include(error.message, "2_Beta");

          assert.deepStrictEqual(yield* forkRows, [{ id: 1, name: "Alpha" }]);
          expect(alphaRuns).toBe(1);
          expect(yield* tableExists("fork_alpha_ok")).toBe(true);
          expect(yield* tableExists("fork_beta_partial")).toBe(false);

          shouldFailBeta = false;
          yield* runMigrations();
          assert.deepStrictEqual(yield* forkRows, [
            { id: 1, name: "Alpha" },
            { id: 2, name: "Beta" },
          ]);
          expect(alphaRuns).toBe(1);
          const betaRows = yield* (yield* SqlClient.SqlClient)`SELECT value FROM fork_beta_partial`;
          expect(betaRows).toEqual([{ value: "done" }]);
        }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
          Effect.provideService(ForkMigrationEntries, entries),
        );
      }).pipe(Effect.provide(baseLayer)),
  );
});

describe("ForkMigrations protection in file checks, maintenance, import, and preflight", () => {
  it.effect(
    "rejects unknown, gapped, and renamed fork rows across checks, maintenance, and layers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-reject-" });
        const dbPath = path.join(directory, "statev2.sqlite");
        yield* createMainMigratedDatabase(dbPath);
        const entries = [makeEntry(1, "Alpha", Effect.void)];

        yield* seedForkTableRows(dbPath, [{ id: 99, name: "FutureFork" }]);

        const checkError = yield* Effect.flip(checkMigrations()).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
          Effect.provideService(ForkMigrationEntries, entries),
        );
        if (checkError._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(checkError.kind, "BadState");

        const fileError = yield* Effect.flip(
          checkDatabaseFile(dbPath).pipe(Effect.provideService(ForkMigrationEntries, entries)),
        );
        assert.equal(fileError._tag, "MigrationError");
        assert.include(fileError.message, "99_FutureFork");

        const serverError = yield* Effect.flip(openServerDb(dbPath, entries));
        assert.equal(serverError._tag, "MigrationError");
        assert.deepStrictEqual(recordedForkMigrations(dbPath), [{ id: 99, name: "FutureFork" }]);

        yield* Effect.gen(function* () {
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const target = yield* maintenance.inspect(dbPath);
          const refused = yield* Effect.flip(maintenance.compact(dbPath, target));
          assert.equal(refused._tag, "MigrationError");
          assert.include(refused.message, "FutureFork");
        }).pipe(
          Effect.provide(DatabaseMaintenance.layer),
          Effect.provideService(ForkMigrationEntries, entries),
          Effect.scoped,
        );

        const gappedPath = path.join(directory, "gapped.sqlite");
        yield* createMainMigratedDatabase(gappedPath);
        yield* seedForkTableRows(gappedPath, [{ id: 2, name: "Beta" }]);
        const gapError = yield* Effect.flip(
          checkDatabaseFile(gappedPath).pipe(
            Effect.provideService(ForkMigrationEntries, [
              makeEntry(1, "Alpha", Effect.void),
              makeEntry(2, "Beta", Effect.void),
            ]),
          ),
        );
        assert.include(gapError.message, "1_Alpha");

        const renamedPath = path.join(directory, "renamed.sqlite");
        yield* createMainMigratedDatabase(renamedPath);
        yield* seedForkTableRows(renamedPath, [{ id: 1, name: "WrongName" }]);
        const renameError = yield* Effect.flip(
          checkDatabaseFile(renamedPath).pipe(Effect.provideService(ForkMigrationEntries, entries)),
        );
        assert.include(renameError.message, "1_Alpha");

        const illegalManifestError = yield* Effect.flip(
          checkDatabaseFile(renamedPath).pipe(
            Effect.provideService(ForkMigrationEntries, [
              makeEntry(1, "Alpha", Effect.void, BUILD_MIGRATION_HEAD + 5),
            ]),
          ),
        );
        assert.equal(illegalManifestError._tag, "MigrationError");
      }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );

  it.effect(
    "checkDatabaseFile and startup reject an uncheckpointed WAL fork migration without checkpointing it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-wal-" });
        const dbPath = path.join(directory, "statev2.sqlite");
        yield* openServerDb(dbPath, []);
        yield* seedForkTableRows(dbPath, [{ id: 1, name: "FutureForkOne" }]);
        const entries = [
          makeEntry(1, "FutureForkOne", Effect.void),
          makeEntry(2, "FutureForkTwo", Effect.void),
        ];

        const snapshot = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          const main = yield* fs.readFile(dbPath);
          yield* sql`PRAGMA wal_autocheckpoint = 0`;
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (${99}, ${"FutureForkInWal"})`;
          const wal = yield* fs.readFile(`${dbPath}-wal`);
          return { main, wal };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        yield* fs.writeFile(dbPath, snapshot.main);
        yield* fs.writeFile(`${dbPath}-wal`, snapshot.wal);

        const fileError = yield* Effect.flip(
          checkDatabaseFile(dbPath).pipe(Effect.provideService(ForkMigrationEntries, entries)),
        );
        assert.equal(fileError._tag, "MigrationError");
        assert.include(fileError.message, "99_FutureForkInWal");
        assert.deepStrictEqual(yield* fs.readFile(dbPath), snapshot.main);
        assert.deepStrictEqual(yield* fs.readFile(`${dbPath}-wal`), snapshot.wal);

        const startupError = yield* Effect.flip(openServerDb(dbPath, entries));
        assert.equal(startupError._tag, "MigrationError");
        assert.deepStrictEqual(yield* fs.readFile(dbPath), snapshot.main);
        assert.deepStrictEqual(yield* fs.readFile(`${dbPath}-wal`), snapshot.wal);
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "initializeV2Database rejects a legacy snapshot containing unsupported fork migrations",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-import-" });
        const legacyPath = path.join(directory, "state.sqlite");
        const destinationPath = path.join(directory, "statev2.sqlite");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
          yield* sql`CREATE TABLE legacy_projects (project_id TEXT PRIMARY KEY)`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath })));
        yield* seedForkTableRows(legacyPath, [{ id: 99, name: "FutureForkFromLegacy" }]);

        const error = yield* Effect.flip(initializeV2Database(destinationPath));
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.include(error.message, "99_FutureForkFromLegacy");
        assert.isFalse(yield* fs.exists(destinationPath));
      }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );

  it.effect(
    "servicePreflight blocks bad fork history and protects trials with pending fork migrations",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-preflight-" });
        const dbPath = path.join(directory, "statev2.sqlite");
        yield* createMainMigratedDatabase(dbPath);
        const entries = [makeEntry(1, "Alpha", Effect.void)];
        const version = "9.8.7";

        expect(
          runServicePreflight({
            databasePath: dbPath,
            launcherProtocol: 3,
            trial: preflightTrial,
            version,
            forkMigrationEntries: [],
          }).status,
        ).toBe("ready");

        const pendingTrial = runServicePreflight({
          databasePath: dbPath,
          launcherProtocol: 3,
          trial: preflightTrial,
          version,
          forkMigrationEntries: entries,
        });
        assert.equal(pendingTrial.status, "blocked");
        assert.include(pendingTrial.status === "blocked" ? pendingTrial.reason : "", "2 minutes");

        expect(
          runServicePreflight({
            databasePath: dbPath,
            launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
            trial: preflightTrial,
            version,
            forkMigrationEntries: entries,
          }).status,
        ).toBe("ready");

        yield* seedForkTableRows(dbPath, [{ id: 1, name: "Alpha" }]);
        expect(
          runServicePreflight({
            databasePath: dbPath,
            launcherProtocol: 3,
            trial: preflightTrial,
            version,
            forkMigrationEntries: entries,
          }).status,
        ).toBe("ready");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM fork_sql_migrations`;
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (99, 'FutureFork')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        const unknown = runServicePreflight({
          databasePath: dbPath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          trial: preflightTrial,
          version,
          forkMigrationEntries: entries,
        });
        assert.equal(unknown.status, "blocked");
        assert.include(unknown.status === "blocked" ? unknown.reason : "", "99_FutureFork");
        expect(
          runServicePreflight({
            databasePath: dbPath,
            launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
            version,
            forkMigrationEntries: entries,
          }).status,
        ).toBe("blocked");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM fork_sql_migrations`;
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (1, 'WrongName')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        const renamed = runServicePreflight({
          databasePath: dbPath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          version,
          forkMigrationEntries: entries,
        });
        assert.equal(renamed.status, "blocked");
        assert.include(renamed.status === "blocked" ? renamed.reason : "", "1_Alpha");
      }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );
});

const createLedgerTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE fork_sql_migrations (
      migration_id integer PRIMARY KEY NOT NULL,
      created_at datetime NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    )
  `;
});

const assertForkLedgerRejected = (
  dbPath: string,
  entries: ReadonlyArray<ForkMigrationEntry>,
  expectedFragment?: string,
) =>
  Effect.gen(function* () {
    const checkError = yield* Effect.flip(checkMigrations()).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      Effect.provideService(ForkMigrationEntries, entries),
    );
    if (checkError._tag !== "MigrationError")
      assert.fail("expected MigrationError from checkMigrations");
    assert.equal(checkError.kind, "BadState");

    const fileError = yield* Effect.flip(
      checkDatabaseFile(dbPath).pipe(Effect.provideService(ForkMigrationEntries, entries)),
    );
    assert.equal(fileError._tag, "MigrationError");
    if (expectedFragment !== undefined) assert.include(fileError.message, expectedFragment);

    const preflight = runServicePreflight({
      databasePath: dbPath,
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      version: "9.8.7",
      forkMigrationEntries: entries,
    });
    assert.equal(preflight.status, "blocked");
    if (expectedFragment !== undefined && preflight.status === "blocked") {
      assert.include(preflight.reason, expectedFragment);
    }
  });

describe("ForkMigrations adversarial SQLite cases", () => {
  it.effect(
    "runForkMigrations fails on an aborted fork ledger insert and never runs later forks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createLedgerTable;
        yield* sql.unsafe(`
        CREATE TRIGGER fork_abort_first BEFORE INSERT ON fork_sql_migrations
        WHEN NEW.migration_id = 1
        BEGIN SELECT RAISE(ABORT, 'simulated fork insert abort'); END
      `);
        let alphaRuns = 0;
        let betaRuns = 0;
        const entries = [
          makeEntry(
            1,
            "Alpha",
            Effect.sync(() => void (alphaRuns += 1)),
          ),
          makeEntry(
            2,
            "Beta",
            Effect.gen(function* () {
              betaRuns += 1;
              yield* sql`CREATE TABLE fork_beta_should_not_run (id INTEGER PRIMARY KEY)`;
            }),
          ),
        ];

        const error = yield* Effect.flip(
          runForkMigrations({
            mainLatest: BUILD_MIGRATION_HEAD,
            mainBuildHead: BUILD_MIGRATION_HEAD,
            totalSteps: 2,
          }).pipe(Effect.provideService(ForkMigrationEntries, entries)),
        );
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(error.kind, "Failed");
        assert.include(error.message, "1_Alpha");
        expect(alphaRuns).toBe(0);
        expect(betaRuns).toBe(0);
        assert.deepStrictEqual(yield* forkRows, []);
        assert.isFalse(yield* tableExists("fork_beta_should_not_run"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("runMigrations fails on an aborted fork ledger insert and never runs later forks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
      yield* createLedgerTable;
      yield* sql.unsafe(`
        CREATE TRIGGER fork_abort_first BEFORE INSERT ON fork_sql_migrations
        WHEN NEW.migration_id = 1
        BEGIN SELECT RAISE(ABORT, 'simulated fork insert abort'); END
      `);
      let alphaRuns = 0;
      let betaRuns = 0;
      const entries = [
        makeEntry(
          1,
          "Alpha",
          Effect.sync(() => void (alphaRuns += 1)),
        ),
        makeEntry(
          2,
          "Beta",
          Effect.sync(() => void (betaRuns += 1)),
        ),
      ];

      const error = yield* Effect.flip(
        runMigrations().pipe(Effect.provideService(ForkMigrationEntries, entries)),
      );
      if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
      assert.equal(error.kind, "Failed");
      assert.include(error.message, "1_Alpha");
      expect(alphaRuns).toBe(0);
      expect(betaRuns).toBe(0);
      assert.deepStrictEqual(yield* forkRows, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runMigrations fails on an aborted main head insert and never runs dependent forks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        yield* sql.unsafe(`
        CREATE TRIGGER main_abort_head BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.migration_id = ${BUILD_MIGRATION_HEAD}
        BEGIN SELECT RAISE(ABORT, 'simulated main insert abort'); END
      `);
        let forkRuns = 0;
        const entries = [
          makeEntry(
            1,
            "NeedsHead",
            Effect.gen(function* () {
              forkRuns += 1;
              yield* sql`CREATE TABLE fork_dependent_should_not_run (id INTEGER PRIMARY KEY)`;
            }),
            BUILD_MIGRATION_HEAD,
          ),
        ];

        const error = yield* Effect.flip(runMigrations()).pipe(
          Effect.provideService(ForkMigrationEntries, entries),
        );
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(error.kind, "Failed");
        assert.include(error.message, `${BUILD_MIGRATION_HEAD}_`);
        expect(forkRuns).toBe(0);
        assert.isFalse(yield* tableExists("fork_dependent_should_not_run"));
        assert.deepStrictEqual(yield* forkRows, []);
        const mainRows = yield* sql<{ readonly maxId: number }>`
        SELECT MAX(migration_id) AS maxId FROM effect_sql_migrations
      `;
        expect(mainRows[0]?.maxId).toBe(BUILD_MIGRATION_HEAD - 1);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects duplicate fork migration ids with and without conflicting names", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-dup-" });
      const entries = [makeEntry(1, "Alpha", Effect.void)];
      const cases: ReadonlyArray<{
        readonly file: string;
        readonly rows: ReadonlyArray<{ readonly id: number; readonly name: string }>;
      }> = [
        {
          file: "dup-wrong.sqlite",
          rows: [
            { id: 1, name: "Wrong" },
            { id: 1, name: "Alpha" },
          ],
        },
        {
          file: "dup-same.sqlite",
          rows: [
            { id: 1, name: "Alpha" },
            { id: 1, name: "Alpha" },
          ],
        },
      ];

      for (const item of cases) {
        const dbPath = path.join(directory, item.file);
        yield* createMainMigratedDatabase(dbPath);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE fork_sql_migrations (migration_id integer NOT NULL, name VARCHAR(255) NOT NULL)`;
          for (const row of item.rows) {
            yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (${row.id}, ${row.name})`;
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })), Effect.asVoid);

        expect(
          checkForkMigrationHistory(item.rows, entries, BUILD_MIGRATION_HEAD).reason,
        ).toContain("Duplicate");
        yield* assertForkLedgerRejected(dbPath, entries, "Duplicate");
      }
    }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );

  it.effect(
    "rejects case-variant table names, same-name views, and TEXT migration_id values consistently",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-shape-" });
        const entries = [makeEntry(1, "Alpha", Effect.void)];

        const uppercasePath = path.join(directory, "uppercase.sqlite");
        yield* createMainMigratedDatabase(uppercasePath);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE FORK_SQL_MIGRATIONS (migration_id integer PRIMARY KEY NOT NULL, name VARCHAR(255) NOT NULL)`;
          yield* sql`INSERT INTO FORK_SQL_MIGRATIONS (migration_id, name) VALUES (99, 'Future')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: uppercasePath })), Effect.asVoid);
        yield* assertForkLedgerRejected(uppercasePath, [], "99_Future");

        const viewPath = path.join(directory, "view.sqlite");
        yield* createMainMigratedDatabase(viewPath);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE fork_view_source (migration_id integer, name text)`;
          yield* sql`CREATE VIEW fork_sql_migrations AS SELECT migration_id, name FROM fork_view_source`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: viewPath })), Effect.asVoid);
        yield* assertForkLedgerRejected(viewPath, entries);
        const recordedView = recordedForkMigrations(viewPath);
        assert.isTrue(
          recordedView !== null && typeof recordedView === "object" && "message" in recordedView,
        );

        const textIdPath = path.join(directory, "text-id.sqlite");
        yield* createMainMigratedDatabase(textIdPath);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE fork_sql_migrations (migration_id TEXT NOT NULL, name VARCHAR(255) NOT NULL)`;
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES ('01', 'Alpha')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: textIdPath })), Effect.asVoid);
        yield* assertForkLedgerRejected(textIdPath, entries);
        const recordedTextId = recordedForkMigrations(textIdPath);
        assert.isTrue(
          recordedTextId !== null &&
            typeof recordedTextId === "object" &&
            "message" in recordedTextId,
        );
      }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );

  it.effect("runForkMigrations restores DatabaseMigrationProgress to its prior value", () =>
    Effect.gen(function* () {
      const progressRef = yield* Ref.make<{
        readonly current: number;
        readonly total: number;
      } | null>({ current: 1, total: 5 });
      const progressService = { current: progressRef };
      const entries = [makeEntry(1, "Alpha", Effect.void), makeEntry(2, "Beta", Effect.void)];
      const runStandalone = runForkMigrations({
        mainLatest: BUILD_MIGRATION_HEAD,
        mainBuildHead: BUILD_MIGRATION_HEAD,
        progressOffset: 0,
        totalSteps: 2,
      }).pipe(
        Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, progressService),
        Effect.provideService(ForkMigrationEntries, entries),
      );

      yield* runStandalone;
      assert.deepStrictEqual(yield* Ref.get(progressRef), { current: 1, total: 5 });

      yield* Ref.set(progressRef, null);
      yield* runStandalone;
      assert.isNull(yield* Ref.get(progressRef));
      assert.deepStrictEqual(yield* forkRows, [
        { id: 1, name: "Alpha" },
        { id: 2, name: "Beta" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runForkMigrations fails when BEFORE INSERT RAISE(IGNORE) drops ledger row 1 and never runs row 2",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createLedgerTable;
        yield* sql.unsafe(`
        CREATE TRIGGER fork_ignore_first BEFORE INSERT ON fork_sql_migrations
        WHEN NEW.migration_id = 1
        BEGIN SELECT RAISE(IGNORE); END
      `);
        let betaRuns = 0;
        const entries = [
          makeEntry(
            1,
            "Alpha",
            sql`CREATE TABLE fork_alpha_ignore_guard (id INTEGER PRIMARY KEY)`.pipe(Effect.asVoid),
          ),
          makeEntry(
            2,
            "Beta",
            Effect.gen(function* () {
              betaRuns += 1;
              yield* sql`CREATE TABLE fork_beta_ignore_guard (id INTEGER PRIMARY KEY)`;
            }),
          ),
        ];

        const error = yield* Effect.flip(
          runForkMigrations({
            mainLatest: BUILD_MIGRATION_HEAD,
            mainBuildHead: BUILD_MIGRATION_HEAD,
            totalSteps: 2,
          }).pipe(Effect.provideService(ForkMigrationEntries, entries)),
        );
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(error.kind, "Failed");
        assert.include(error.message, "1_Alpha");
        expect(betaRuns).toBe(0);
        assert.deepStrictEqual(yield* forkRows, []);
        assert.isFalse(yield* tableExists("fork_alpha_ignore_guard"));
        assert.isFalse(yield* tableExists("fork_beta_ignore_guard"));

        yield* sql`DROP TRIGGER fork_ignore_first`;
        const retried = yield* runForkMigrations({
          mainLatest: BUILD_MIGRATION_HEAD,
          mainBuildHead: BUILD_MIGRATION_HEAD,
          totalSteps: 2,
        }).pipe(Effect.provideService(ForkMigrationEntries, entries));
        assert.deepStrictEqual(retried, [
          [1, "Alpha"],
          [2, "Beta"],
        ]);
        assert.isTrue(yield* tableExists("fork_alpha_ignore_guard"));
        assert.isTrue(yield* tableExists("fork_beta_ignore_guard"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runMigrations fails when BEFORE INSERT RAISE(IGNORE) drops main row 190 and never runs 191 or forks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ignoredMainId = migrationIdByName("ModelPartnerTasks");
        const stopBefore = ignoredMainId - 1;
        yield* runMigrations({ toMigrationInclusive: stopBefore });
        yield* sql.unsafe(`
        CREATE TRIGGER main_ignore_prev BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.migration_id = ${ignoredMainId}
        BEGIN SELECT RAISE(IGNORE); END
      `);
        let forkRuns = 0;
        const entries = [
          makeEntry(
            1,
            "NeedsHead",
            Effect.sync(() => void (forkRuns += 1)),
            BUILD_MIGRATION_HEAD,
          ),
        ];

        const error = yield* Effect.flip(
          runMigrations().pipe(Effect.provideService(ForkMigrationEntries, entries)),
        );
        if (error._tag !== "MigrationError") assert.fail("expected MigrationError");
        assert.equal(error.kind, "Failed");
        assert.include(error.message, `${ignoredMainId}_`);
        expect(forkRuns).toBe(0);
        assert.isFalse(yield* tableExists("model_partner_tasks"));
        const rows = yield* sql<{ readonly id: number }>`
          SELECT migration_id AS id FROM effect_sql_migrations WHERE migration_id >= ${ignoredMainId}
        `;
        assert.deepStrictEqual(rows, []);

        yield* sql`DROP TRIGGER main_ignore_prev`;
        yield* runMigrations().pipe(Effect.provideService(ForkMigrationEntries, entries));
        expect(forkRuns).toBe(1);
        assert.isTrue(yield* tableExists("model_partner_tasks"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "rejects SQLite REAL 1.0 migration_id across checkMigrations, checkDatabaseFile, and preflight",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const dbPath = path.join(directory, "real-id.sqlite");
        const entries = [makeEntry(1, "Alpha", Effect.void)];

        yield* createMainMigratedDatabase(dbPath);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE fork_sql_migrations (migration_id REAL NOT NULL, name VARCHAR(255) NOT NULL)`;
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (1.0, 'Alpha')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })), Effect.asVoid);

        yield* assertForkLedgerRejected(dbPath, entries);
        const recordedReal = recordedForkMigrations(dbPath);
        assert.isTrue(
          recordedReal !== null && typeof recordedReal === "object" && "message" in recordedReal,
        );
      }).pipe(Effect.provide(baseLayer), Effect.scoped),
  );
});
