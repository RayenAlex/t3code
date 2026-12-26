// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Migrator from "effect/sql/Migrator";

import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";

// Creating a new database can discard committed pages in a previous database's WAL.
export function missingDatabaseError(databasePath: string) {
  try {
    // SQLite keeps the WAL beside the link target, which realpath can no longer resolve.
    if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return new Migrator.MigrationError({
        kind: "Failed",
        message: `The database link at ${databasePath} points to a missing file. Quit T3 Code and preserve the -wal and -shm files beside the target. Restore the matching database or repair the link before restarting.`,
      });
    }
    const wal = NodeFS.statSync(`${databasePath}-wal`, { throwIfNoEntry: false });
    if (!wal || wal.size === 0) return;
  } catch {
    // If the WAL cannot be inspected, do not assume it is empty.
  }
  return new Migrator.MigrationError({
    // Desktop treats BadState as a version mismatch. Only restoring the file can help here.
    kind: "Failed",
    message: `The database at ${databasePath} is missing. Its write-ahead log may contain committed changes. Quit T3 Code and preserve the -wal and -shm files. Restore the matching database file or a complete backup before restarting.`,
  });
}

/** Read the history startup will see. An unreadable history is unknown. */
export function recordedMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | Migrator.MigrationError | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    if (NodeFS.existsSync(databasePath)) return null;
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    // The first V2 start imports this file before running migrations.
    return NodePath.basename(databasePath) === "statev2.sqlite"
      ? recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"))
      : [];
  }
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (hasTable === undefined) return [];
    return db
      .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
      .all()
      .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

export function recordedForkMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | Migrator.MigrationError | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    if (NodeFS.existsSync(databasePath)) return null;
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    return NodePath.basename(databasePath) === "statev2.sqlite"
      ? recordedForkMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"))
      : [];
  }
  try {
    const objects = db
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE lower(name) = lower('fork_sql_migrations')",
      )
      .all();
    if (objects.length === 0) return [];
    if (objects.length !== 1 || objects[0]?.type !== "table") {
      return new Migrator.MigrationError({
        kind: "BadState",
        message: `Expected a single table named fork_sql_migrations in sqlite_master, found ${objects.length} matching object(s) or a non-table type.`,
      });
    }
    const recorded: Array<{ readonly id: number; readonly name: string }> = [];
    const ids = new Set<number>();
    for (const row of db
      .prepare(
        "SELECT migration_id, name, typeof(migration_id) AS id_type, typeof(name) AS name_type FROM fork_sql_migrations ORDER BY migration_id",
      )
      .all()) {
      const { migration_id: id, name, id_type: idType, name_type: nameType } = row;
      if (idType !== "integer" || typeof id !== "number" || !Number.isInteger(id) || id < 1) {
        return new Migrator.MigrationError({
          kind: "BadState",
          message: "Recorded fork migration id must be a positive integer.",
        });
      }
      if (ids.has(id)) {
        return new Migrator.MigrationError({
          kind: "BadState",
          message: `Duplicate fork migration id ${id} in recorded history.`,
        });
      }
      if (nameType !== "text" || typeof name !== "string" || name.trim().length === 0) {
        return new Migrator.MigrationError({
          kind: "BadState",
          message: `Recorded fork migration ${id} name must be a non-empty string.`,
        });
      }
      ids.add(id);
      recorded.push({ id, name });
    }
    return recorded;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {}
  }
}

/** Highest migration the database holds once this build's startup migrations have run. A newer
 * build may have recorded more than this build knows. Undefined when the database is unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null || "message" in recorded
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.map(({ id }) => id));
}

/** Bytes in pages SQLite uses, without the freelist. Undefined when the database cannot be read. */
export function databaseLiveBytes(databasePath: string): number | undefined {
  try {
    const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
        )
        .get();
      return row === undefined ? undefined : Number(row.bytes);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
