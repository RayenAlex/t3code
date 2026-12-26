import { formatDatabaseMigrationProgress } from "@t3tools/shared/databaseMigrationLog";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

export const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

export interface ForkMigrationEntry {
  readonly id: number;
  readonly name: string;
  readonly requiresMainMigrationId: number;
  readonly load: () => Promise<{
    readonly default: Effect.Effect<void, unknown, SqlClient.SqlClient>;
  }>;
}

interface MigrationRow {
  readonly id: number;
  readonly name: string;
}

export const forkMigrationEntries: ReadonlyArray<ForkMigrationEntry> = [];

export const FORK_MIGRATION_HEAD =
  forkMigrationEntries.length === 0 ? 0 : Math.max(...forkMigrationEntries.map((e) => e.id));

export const ForkMigrationEntries = Context.Reference<ReadonlyArray<ForkMigrationEntry>>(
  "t3/persistence/ForkMigrations/Entries",
  { defaultValue: () => forkMigrationEntries },
);

export type ForkManifestValidation = { readonly reason: string } | { readonly reason?: undefined };

export function validateForkMigrationManifest(
  entries: ReadonlyArray<ForkMigrationEntry>,
  mainBuildHead: number,
): ForkManifestValidation {
  const names = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const expectedId = index + 1;
    if (entry.id !== expectedId) {
      return {
        reason: `Fork migration ids must be contiguous starting at 1 (expected ${expectedId}, got ${entry.id}).`,
      };
    }
    if (entry.name.trim().length === 0) {
      return { reason: `Fork migration ${entry.id} must have a non-empty name.` };
    }
    if (names.has(entry.name)) {
      return { reason: `Duplicate fork migration name "${entry.name}" at id ${entry.id}.` };
    }
    names.add(entry.name);
    if (
      !Number.isInteger(entry.requiresMainMigrationId) ||
      entry.requiresMainMigrationId < 0 ||
      entry.requiresMainMigrationId > mainBuildHead
    ) {
      return {
        reason: `Fork migration ${entry.id}_${entry.name} requires main migration ${entry.requiresMainMigrationId}, outside the supported range 0..${mainBuildHead}.`,
      };
    }
  }
  return {};
}

export type ForkMigrationHistoryResult =
  | { readonly reason: string }
  | {
      readonly reason?: undefined;
      readonly history: ReadonlyArray<MigrationRow>;
      readonly latest: number;
      readonly head: number;
      readonly pendingCount: number;
    };

export function checkForkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  entries: ReadonlyArray<ForkMigrationEntry> = forkMigrationEntries,
  mainBuildHead?: number,
): ForkMigrationHistoryResult {
  const manifest = validateForkMigrationManifest(entries, mainBuildHead ?? Number.MAX_SAFE_INTEGER);
  if (manifest.reason !== undefined) return { reason: manifest.reason };

  const manifestNames = new Map<number, string>(entries.map((entry) => [entry.id, entry.name]));
  const head = entries.at(-1)?.id ?? 0;
  const names = new Map<number, string>();
  for (const row of recorded) {
    if (typeof row.id !== "number" || !Number.isInteger(row.id) || row.id < 1) {
      return { reason: "Recorded fork migration id must be a positive integer." };
    }
    if (typeof row.name !== "string" || row.name.trim().length === 0) {
      return { reason: `Recorded fork migration ${row.id} name must be a non-empty string.` };
    }
    if (names.has(row.id)) {
      return { reason: `Duplicate fork migration id ${row.id} in recorded history.` };
    }
    names.set(row.id, row.name);
  }
  const unknown = recorded.find(({ id }) => !manifestNames.has(id));
  if (unknown) {
    return {
      reason: `This T3 Code build does not support fork database migration ${unknown.id}_${unknown.name} (latest supported fork migration is ${head}). Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  const latest = recorded.reduce((max, { id }) => Math.max(max, id), 0);
  for (let id = 1; id <= latest; id += 1) {
    const expected = manifestNames.get(id) ?? "";
    const actual = names.get(id);
    if (actual !== expected) {
      return {
        reason: `Fork migration history mismatch at ${id}: expected ${id}_${expected}, recorded ${actual ?? "nothing"}. Start the build that wrote the database.`,
      };
    }
  }
  return {
    history: recorded,
    latest,
    head,
    pendingCount: entries.filter((entry) => entry.id > latest).length,
  };
}

export const checkForkMigrations = Effect.fn("checkForkMigrations")(function* (
  mainBuildHead: number,
) {
  const entries = yield* ForkMigrationEntries;
  const sql = yield* SqlClient.SqlClient;
  const objects = yield* sql<{ readonly type: unknown }>`
    SELECT type, name FROM sqlite_master WHERE lower(name) = lower(${FORK_MIGRATIONS_TABLE})
  `;
  if (objects.length !== 1 && objects.length !== 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `Found multiple sqlite_master objects matching ${FORK_MIGRATIONS_TABLE}.`,
    });
  }
  if (objects.length === 1 && objects[0]?.type !== "table") {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `Expected ${FORK_MIGRATIONS_TABLE} to be a table, but sqlite_master records a different object type.`,
    });
  }
  const rawRows =
    objects.length === 0
      ? []
      : yield* sql<{
          readonly id: unknown;
          readonly name: unknown;
          readonly idType: unknown;
          readonly nameType: unknown;
        }>`
          SELECT
            migration_id AS id,
            name,
            typeof(migration_id) AS idType,
            typeof(name) AS nameType
          FROM fork_sql_migrations
          ORDER BY migration_id
        `;
  const recorded: Array<MigrationRow> = [];
  for (const row of rawRows) {
    if (
      row.idType !== "integer" ||
      typeof row.id !== "number" ||
      !Number.isInteger(row.id) ||
      row.id < 1
    ) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: "Recorded fork migration id must be a positive integer.",
      });
    }
    if (row.nameType !== "text" || typeof row.name !== "string" || row.name.trim().length === 0) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: `Recorded fork migration ${row.id} name must be a non-empty string.`,
      });
    }
    recorded.push({ id: row.id, name: row.name });
  }
  const result = checkForkMigrationHistory(recorded, entries, mainBuildHead);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  return { latest: result.latest, head: result.head, pendingCount: result.pendingCount };
});

export interface RunForkMigrationsOptions {
  readonly mainLatest: number;
  readonly mainBuildHead: number;
  readonly progressOffset?: number;
  readonly totalSteps: number;
}

const runFork = Migrator.make({});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* ({
  mainLatest,
  mainBuildHead,
  progressOffset = 0,
  totalSteps,
}: RunForkMigrationsOptions): Effect.fn.Return<
  ReadonlyArray<readonly [id: number, name: string]>,
  Migrator.MigrationError | SqlError.SqlError,
  SqlClient.SqlClient
> {
  const entries = yield* ForkMigrationEntries;
  const { latest } = yield* checkForkMigrations(mainBuildHead);
  const pending = entries.filter((entry) => entry.id > latest);
  if (pending.length === 0) return [];

  for (const entry of pending) {
    if (entry.requiresMainMigrationId > mainLatest) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: `Fork migration ${entry.id}_${entry.name} requires main migration ${entry.requiresMainMigrationId}, but main database migration is at ${mainLatest}.`,
      });
    }
  }

  const sql = yield* SqlClient.SqlClient;
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const previousProgress = Option.isSome(progress) ? yield* Ref.get(progress.value.current) : null;
  return yield* Effect.gen(function* () {
    const executedForkMigrations: Array<readonly [id: number, name: string]> = [];
    for (const [index, entry] of pending.entries()) {
      const step = { current: progressOffset + index + 1, total: totalSteps };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
        Effect.annotateLogs({
          migration: `fork:${entry.id}_${entry.name}`,
          progress: `${step.current} of ${step.total}`,
        }),
      );
      const loader: Migrator.Loader = Effect.succeed([
        [entry.id, entry.name, Effect.promise(entry.load)] as const,
      ]);
      const ran = yield* sql.withTransaction(
        Effect.gen(function* () {
          const stepRan = yield* runFork({ table: FORK_MIGRATIONS_TABLE, loader });
          const ranValid =
            stepRan.length === 0 ||
            (stepRan.length === 1 &&
              stepRan.every(([id, name]) => id === entry.id && name === entry.name));
          const verified = yield* checkForkMigrations(mainBuildHead);
          if (!ranValid || verified.latest < entry.id) {
            return yield* new Migrator.MigrationError({
              kind: "Failed",
              message: `Fork migration ${entry.id}_${entry.name} was not committed to ${FORK_MIGRATIONS_TABLE}.`,
            });
          }
          return stepRan;
        }),
      );
      executedForkMigrations.push(...ran);
    }
    return executedForkMigrations;
  }).pipe(
    Effect.ensuring(
      Option.isSome(progress) ? Ref.set(progress.value.current, previousProgress) : Effect.void,
    ),
  );
});
