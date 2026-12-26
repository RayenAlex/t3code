#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const MIGRATIONS_DIR = "apps/server/src/persistence/Migrations";
const MIGRATIONS_TS = `${MIGRATIONS_DIR}.ts`;
const DEFAULT_HEAD_REF = "HEAD";
const DEFAULT_UPSTREAM_REF = "origin/main";
const MERGE_HEAD_REF = "MERGE_HEAD";
const MIN_PADDED_WIDTH = 3;

export type MigrationShiftKind = "id-collision" | "same-path-aa";
export type MigrationShiftAction = "git-mv" | "write-upstream-blob";

export interface ParsedMigrationFilename {
  readonly id: number;
  readonly name: string;
  readonly paddedWidth: number;
  readonly basename: string;
  readonly path: string;
}

export interface GitTreeFile {
  readonly path: string;
  readonly oid: string;
}

export interface MigrationSidecar {
  readonly kind: MigrationShiftKind;
  readonly oldPath: string;
  readonly newPath: string;
}

export interface MigrationShift {
  readonly kind: MigrationShiftKind;
  readonly name: string;
  readonly oldId: number;
  readonly newId: number;
  readonly oldBasename: string;
  readonly newBasename: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly sidecars: ReadonlyArray<MigrationSidecar>;
}

export interface AlreadyPresentMigration {
  readonly name: string;
  readonly upstreamPath: string;
  readonly localPath: string;
  readonly identical: boolean;
}

export interface UnshiftedMigration {
  readonly name: string;
  readonly id: number;
  readonly path: string;
}

export interface ShiftFileOperation {
  readonly action: MigrationShiftAction;
  readonly oldPath: string;
  readonly newPath: string;
}

export interface MigrationShiftPlan {
  readonly localMaxId: number;
  readonly shifts: ReadonlyArray<MigrationShift>;
  readonly alreadyPresent: ReadonlyArray<AlreadyPresentMigration>;
  readonly unshifted: ReadonlyArray<UnshiftedMigration>;
  readonly ignoredUpstreamFiles: ReadonlyArray<string>;
  readonly operations: ReadonlyArray<ShiftFileOperation>;
}

export interface MigrationShiftPlanError {
  readonly kind: "invalid-filename" | "target-collision" | "id-collision";
  readonly message: string;
}

export type MigrationShiftPlanResult =
  | { readonly ok: true; readonly plan: MigrationShiftPlan }
  | { readonly ok: false; readonly error: MigrationShiftPlanError };

export interface MigrationReferenceMatch {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

export interface MigrationReference {
  readonly oldBasename: string;
  readonly newBasename: string;
  readonly matches: ReadonlyArray<MigrationReferenceMatch>;
}

export interface UpstreamMigrationMetadata {
  readonly longMigrationNames: ReadonlyArray<string>;
  readonly prefetchMigrationNames: ReadonlyArray<string>;
  readonly deadlineBreakingName: string | null;
  readonly upstreamDeadlineBreakingName: string | null;
  readonly registrationLines: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface MigrationShiftRunReport {
  readonly mode: "shift";
  readonly write: boolean;
  readonly mergeInProgress: boolean;
  readonly head: string;
  readonly headSha: string;
  readonly upstream: string;
  readonly upstreamSha: string;
  readonly base: string;
  readonly baseSha: string;
  readonly plan: MigrationShiftPlan;
  readonly references: ReadonlyArray<MigrationReference>;
  readonly metadata: UpstreamMigrationMetadata;
  readonly applied: ReadonlyArray<ShiftFileOperation>;
}

export interface MigrationShiftOptions {
  readonly base: string | undefined;
  readonly head: string | undefined;
  readonly upstream: string | undefined;
  readonly write: boolean;
}

export interface ShiftArgs extends MigrationShiftOptions {
  readonly json: boolean;
  readonly help: boolean;
}

export type ShiftArgsResult =
  | { readonly ok: true; readonly options: ShiftArgs }
  | { readonly ok: false; readonly error: string };

export type ShiftCommandOutcome = {
  readonly exitCode: 0 | 2;
  readonly outputLines: ReadonlyArray<string>;
  readonly errorLines: ReadonlyArray<string>;
};

export class MigrationShiftError extends Schema.TaggedError<MigrationShiftError>()(
  "MigrationShiftError",
  { message: Schema.String },
) {}

export const HELP_TEXT = [
  "Usage: node scripts/migrations-shift-upstream.ts [--base <ref>] [--head <ref>] [--upstream <ref>] [--write] [--json]",
  "",
  `Renames migrations that upstream added under ${MIGRATIONS_DIR} with a number the fork already`,
  "used. Fork migration numbers never move; colliding upstream migrations continue after the fork's",
  "highest number, and their sidecar files (NNN_Name.<detail>.ts) move with them. Without --write",
  "nothing is modified.",
  "  --base <ref>      merge base ref (default: git merge-base <head> <upstream>)",
  "  --head <ref>      local ref (default: HEAD)",
  "  --upstream <ref>  upstream ref (default: MERGE_HEAD during a merge, otherwise origin/main)",
  "  --write           apply the plan with git mv / git add (default is a read-only dry-run)",
  "  --json            print the report as JSON",
  "  -h, --help        show this help",
  "",
  "Exit codes: 0 ok, 2 invalid input, git error, or unsafe plan.",
].join("\n");

const REF_FLAGS = ["--base", "--head", "--upstream"] as const;
type MutableShiftArgs = { -readonly [K in keyof ShiftArgs]: ShiftArgs[K] };

export const parseShiftArgs = (argv: ReadonlyArray<string>): ShiftArgsResult => {
  const options: MutableShiftArgs = {
    base: undefined,
    head: undefined,
    upstream: undefined,
    write: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const flag = REF_FLAGS.find((candidate) => candidate === arg);
    if (flag !== undefined) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, error: `${arg} requires a value` };
      }
      options[flag.slice(2) as "base" | "head" | "upstream"] = value;
      index += 1;
    } else if (arg === "--write") {
      options.write = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  return { ok: true, options };
};

const MIGRATION_FILENAME_PATTERN =
  /apps\/server\/src\/persistence\/Migrations\/(\d+)_([A-Za-z0-9_]+)\.ts$/u;

export const parseMigrationFilename = (filePath: string): ParsedMigrationFilename | null => {
  const match = MIGRATION_FILENAME_PATTERN.exec(filePath);
  if (match === null) return null;
  return {
    id: Number(match[1]),
    name: match[2]!,
    paddedWidth: match[1]!.length,
    basename: filePath.slice(filePath.lastIndexOf("/") + 1),
    path: filePath,
  };
};

const basenameOf = (filePath: string): string => filePath.slice(filePath.lastIndexOf("/") + 1);
const stripExtension = (basename: string): string => basename.replace(/\.ts$/u, "");
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const padMigrationId = (id: number, paddedWidth: number): string =>
  String(id).padStart(Math.max(MIN_PADDED_WIDTH, paddedWidth), "0");

export const formatMigrationBasename = (id: number, name: string, paddedWidth: number): string =>
  `${padMigrationId(id, paddedWidth)}_${name}`;

const migrationPath = (basename: string): string => `${MIGRATIONS_DIR}/${basename}.ts`;

const toOperation = (
  kind: MigrationShiftKind,
  oldPath: string,
  newPath: string,
): ShiftFileOperation => ({
  action: kind === "same-path-aa" ? "write-upstream-blob" : "git-mv",
  oldPath,
  newPath,
});

export const shiftFileOperations = (
  shifts: ReadonlyArray<MigrationShift>,
): ReadonlyArray<ShiftFileOperation> =>
  shifts.flatMap((shift) => [
    toOperation(shift.kind, shift.oldPath, shift.newPath),
    ...shift.sidecars.map((sidecar) => toOperation(sidecar.kind, sidecar.oldPath, sidecar.newPath)),
  ]);

export const planMigrationShifts = (params: {
  readonly localFiles: ReadonlyArray<GitTreeFile>;
  readonly baseFiles: ReadonlyArray<GitTreeFile>;
  readonly upstreamFiles: ReadonlyArray<GitTreeFile>;
}): MigrationShiftPlanResult => {
  const basePaths = new Set(params.baseFiles.map((file) => file.path));
  const localPaths = new Set(params.localFiles.map((file) => file.path));
  const localMigrations = params.localFiles.flatMap((file) => {
    const parsed = parseMigrationFilename(file.path);
    return parsed === null ? [] : [{ file, parsed }];
  });
  const localById = new Map<number, string>();
  for (const entry of localMigrations) {
    const existing = localById.get(entry.parsed.id);
    if (existing !== undefined) {
      return {
        ok: false,
        error: {
          kind: "id-collision",
          message: `Duplicate local migration id ${entry.parsed.id}: ${existing} and ${entry.file.path}`,
        },
      };
    }
    localById.set(entry.parsed.id, entry.file.path);
  }
  const localByName = new Map(localMigrations.map((entry) => [entry.parsed.name, entry.file]));
  const localMaxId = localMigrations.reduce((max, entry) => Math.max(max, entry.parsed.id), 0);

  const added = params.upstreamFiles.filter((file) => !basePaths.has(file.path));
  const addedMigrations = added
    .flatMap((file) => {
      const parsed = parseMigrationFilename(file.path);
      return parsed === null ? [] : [{ file, parsed }];
    })
    .sort((a, b) => a.parsed.id - b.parsed.id || compareCodeUnits(a.file.path, b.file.path));

  const addedById = new Map<number, string>();
  for (const entry of addedMigrations) {
    const existing = addedById.get(entry.parsed.id);
    if (existing !== undefined) {
      return {
        ok: false,
        error: {
          kind: "id-collision",
          message: `Duplicate upstream migration id ${entry.parsed.id}: ${existing} and ${entry.file.path}`,
        },
      };
    }
    addedById.set(entry.parsed.id, entry.file.path);
  }

  const shifts: Array<MigrationShift> = [];
  const alreadyPresent: Array<AlreadyPresentMigration> = [];
  const unshifted: Array<UnshiftedMigration> = [];
  const keepsUpstreamPath = new Set<string>();
  const addedFinalOrder: Array<{ readonly oldId: number; readonly finalId: number }> = [];
  let nextId = localMaxId;
  addedMigrations.forEach(({ file, parsed }) => {
    const local = localByName.get(parsed.name);
    const oldBasename = stripExtension(parsed.basename);
    if (local === undefined) {
      if (parsed.id > nextId && !localById.has(parsed.id)) {
        unshifted.push({ name: parsed.name, id: parsed.id, path: file.path });
        keepsUpstreamPath.add(oldBasename);
        addedFinalOrder.push({ oldId: parsed.id, finalId: parsed.id });
        nextId = parsed.id;
        return;
      }
    } else if (local.path !== file.path || local.oid === file.oid) {
      alreadyPresent.push({
        name: parsed.name,
        upstreamPath: file.path,
        localPath: local.path,
        identical: local.oid === file.oid,
      });
      keepsUpstreamPath.add(oldBasename);
      return;
    }
    nextId += 1;
    const newBasename = formatMigrationBasename(nextId, parsed.name, parsed.paddedWidth);
    shifts.push({
      kind: local === undefined ? "id-collision" : "same-path-aa",
      name: parsed.name,
      oldId: parsed.id,
      newId: nextId,
      oldBasename,
      newBasename,
      oldPath: file.path,
      newPath: migrationPath(newBasename),
      sidecars: [],
    });
    addedFinalOrder.push({ oldId: parsed.id, finalId: nextId });
  });

  const shiftByOldBasename = new Map(shifts.map((shift) => [shift.oldBasename, shift]));
  const sidecars = new Map<string, Array<MigrationSidecar>>();
  const ignoredUpstreamFiles: Array<string> = [];
  const unsupported: Array<string> = [];
  added
    .filter((file) => parseMigrationFilename(file.path) === null)
    .forEach((file) => {
      const basename = basenameOf(file.path);
      const dot = basename.indexOf(".");
      const ownerBasename = dot === -1 ? "" : basename.slice(0, dot);
      const owner = shiftByOldBasename.get(ownerBasename);
      if (owner !== undefined) {
        const owned = sidecars.get(owner.oldBasename) ?? [];
        owned.push({
          kind: localPaths.has(file.path) ? "same-path-aa" : "id-collision",
          oldPath: file.path,
          newPath: `${MIGRATIONS_DIR}/${owner.newBasename}${basename.slice(dot)}`,
        });
        sidecars.set(owner.oldBasename, owned);
        return;
      }
      if (keepsUpstreamPath.has(ownerBasename)) return;
      if (/^\d/u.test(basename)) unsupported.push(file.path);
      else ignoredUpstreamFiles.push(file.path);
    });
  if (unsupported.length > 0) {
    return {
      ok: false,
      error: {
        kind: "invalid-filename",
        message: `Unsupported file added by upstream under ${MIGRATIONS_DIR}: ${unsupported.join(", ")} (expected NNN_Name.ts, or a sidecar NNN_Name.<detail>.ts of a migration added by upstream)`,
      },
    };
  }

  const plannedShifts = shifts.map((shift) => ({
    ...shift,
    sidecars: sidecars.get(shift.oldBasename) ?? [],
  }));
  const operations = shiftFileOperations(plannedShifts);
  const occupied = new Set(
    [...params.localFiles, ...params.baseFiles, ...params.upstreamFiles].map((file) => file.path),
  );
  const targets = new Set<string>();
  for (const operation of operations) {
    if (targets.has(operation.newPath) || occupied.has(operation.newPath)) {
      return {
        ok: false,
        error: {
          kind: "target-collision",
          message: `Shift target already exists: ${operation.newPath} (moved from ${operation.oldPath})`,
        },
      };
    }
    targets.add(operation.newPath);
  }

  const finalIdOwners = new Map<number, string>();
  const claimFinalId = (id: number, filePath: string): MigrationShiftPlanError | null => {
    const existing = finalIdOwners.get(id);
    if (existing !== undefined) {
      return {
        kind: "id-collision",
        message: `Planned migrations have duplicate numeric id ${id}: ${existing} and ${filePath}`,
      };
    }
    finalIdOwners.set(id, filePath);
    return null;
  };
  for (const entry of localMigrations) {
    const collision = claimFinalId(entry.parsed.id, entry.file.path);
    if (collision !== null) return { ok: false, error: collision };
  }
  for (const entry of unshifted) {
    const collision = claimFinalId(entry.id, entry.path);
    if (collision !== null) return { ok: false, error: collision };
  }
  for (const shift of plannedShifts) {
    const collision = claimFinalId(shift.newId, shift.newPath);
    if (collision !== null) return { ok: false, error: collision };
  }
  for (let index = 1; index < addedFinalOrder.length; index++) {
    const previous = addedFinalOrder[index - 1]!;
    const current = addedFinalOrder[index]!;
    if (previous.oldId < current.oldId && previous.finalId >= current.finalId) {
      return {
        ok: false,
        error: {
          kind: "id-collision",
          message: `Planned migration order reversed upstream ids ${previous.oldId} -> ${previous.finalId} and ${current.oldId} -> ${current.finalId}`,
        },
      };
    }
  }

  return {
    ok: true,
    plan: {
      localMaxId,
      shifts: plannedShifts,
      alreadyPresent,
      unshifted,
      ignoredUpstreamFiles,
      operations,
    },
  };
};

const MIGRATION_ENTRY_PATTERN =
  /\[\s*(\d+)\s*,\s*"([A-Za-z0-9_]+)"\s*,\s*\(\)\s*=>\s*import\("\.\/Migrations\/[^"]+"\)/gu;
const INLINE_PREFETCH_PATTERN = /pending\.some\(\s*\(\s*\[id\]\s*\)\s*=>([^)]*)\)/u;
const DEADLINE_PATTERN =
  /\b(?:const|let|var)\s+LATEST_DEADLINE_BREAKING_MIGRATION_ID\b[^=;]*=\s*(?:(\d+)\b|migrationIdByName\(\s*"([^"]+)"\s*\))/u;

const declarationMembers = (
  source: string,
  identifier: string,
): ReadonlyArray<number | string> | null => {
  const match = new RegExp(
    `\\b(?:const|let|var)\\s+${identifier}\\b[^=;]*=\\s*(?:new Set(?:<[^>]*>)?\\(\\s*)?\\[([^\\]]*)\\]`,
    "u",
  ).exec(source);
  if (match === null) return null;
  return [...match[1]!.matchAll(/"([^"]+)"|(\d+)/gu)].map((member) =>
    member[1] === undefined ? Number(member[2]) : member[1],
  );
};

const inlinePrefetchIds = (source: string): ReadonlyArray<number> | null => {
  const match = INLINE_PREFETCH_PATTERN.exec(source);
  return match === null
    ? null
    : [...match[1]!.matchAll(/\bid\s*===\s*(\d+)/gu)].map((comparison) => Number(comparison[1]));
};

export const extractUpstreamMigrationMetadata = (
  source: string,
  shifts: ReadonlyArray<MigrationShift>,
): UpstreamMigrationMetadata => {
  const nameById = new Map(
    [...source.matchAll(MIGRATION_ENTRY_PATTERN)].map(
      (entry) => [Number(entry[1]), entry[2]!] as const,
    ),
  );
  const shiftedNames = new Set(shifts.map((shift) => shift.name));
  const warnings: Array<string> = [];
  const resolveMembers = (
    label: string,
    members: ReadonlyArray<number | string> | null,
  ): ReadonlySet<string> => {
    if (members === null) {
      warnings.push(`${label} was not found in upstream ${MIGRATIONS_TS}; check it by hand`);
      return new Set();
    }
    const unresolved = members.filter(
      (member): member is number => typeof member === "number" && !nameById.has(member),
    );
    if (unresolved.length > 0) {
      warnings.push(
        `${label} names ids without a migrationEntries entry: ${unresolved.join(", ")}`,
      );
    }
    return new Set(
      members.flatMap((member) =>
        typeof member === "string" ? [member] : nameById.has(member) ? [nameById.get(member)!] : [],
      ),
    );
  };
  const longNames = resolveMembers(
    "LONG_MIGRATION_IDS",
    declarationMembers(source, "LONG_MIGRATION_IDS") ??
      declarationMembers(source, "LONG_MIGRATION_NAMES"),
  );
  const prefetchNames = resolveMembers(
    "The prefetch id list",
    declarationMembers(source, "PREFETCH_MIGRATION_IDS") ??
      declarationMembers(source, "PREFETCH_MIGRATION_NAMES") ??
      inlinePrefetchIds(source),
  );

  const deadline = DEADLINE_PATTERN.exec(source);
  const upstreamDeadlineBreakingName =
    deadline === null ? null : (deadline[2] ?? nameById.get(Number(deadline[1])) ?? null);
  if (deadline === null) {
    warnings.push(
      `LATEST_DEADLINE_BREAKING_MIGRATION_ID was not found in upstream ${MIGRATIONS_TS}; check it by hand`,
    );
  } else if (upstreamDeadlineBreakingName === null) {
    warnings.push(
      `LATEST_DEADLINE_BREAKING_MIGRATION_ID = ${deadline[1]} has no migrationEntries entry`,
    );
  }

  return {
    longMigrationNames: shifts
      .filter((shift) => longNames.has(shift.name))
      .map((shift) => shift.name),
    prefetchMigrationNames: shifts
      .filter((shift) => prefetchNames.has(shift.name))
      .map((shift) => shift.name),
    deadlineBreakingName:
      upstreamDeadlineBreakingName !== null && shiftedNames.has(upstreamDeadlineBreakingName)
        ? upstreamDeadlineBreakingName
        : null,
    upstreamDeadlineBreakingName,
    registrationLines: shifts.map(
      (shift) =>
        `  [${shift.newId}, "${shift.name}", () => import("./Migrations/${shift.newBasename}.ts")],`,
    ),
    warnings,
  };
};

export const parseLsTreeZ = (stdout: string): ReadonlyArray<GitTreeFile> =>
  stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .flatMap((entry) => {
      const tab = entry.lastIndexOf("\t");
      const [, type, oid] = entry.slice(0, tab).split(" ");
      return type === "blob" && oid !== undefined ? [{ path: entry.slice(tab + 1), oid }] : [];
    });

export const parseGitGrepLines = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<MigrationReferenceMatch> | null => {
  const matches: Array<MigrationReferenceMatch> = [];
  for (const line of lines) {
    const match = /^(.+?):(\d+):(.*)$/u.exec(line);
    if (match === null) return null;
    matches.push({ file: match[1]!, line: Number(match[2]), text: match[3]! });
  }
  return matches;
};

export const parseIndexedPaths = (stdout: string): ReadonlyArray<string> =>
  stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => entry.slice(entry.lastIndexOf("\t") + 1));

export const parseLsFilesStageZ = (
  stdout: string,
): ReadonlyMap<string, ReadonlyMap<number, string>> => {
  const byPath = new Map<string, Map<number, string>>();
  stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .forEach((entry) => {
      const tab = entry.indexOf("\t");
      if (tab === -1) return;
      const parts = entry.slice(0, tab).split(" ");
      const oid = parts[1];
      const stage = Number(parts[2]);
      const filePath = entry.slice(tab + 1);
      if (oid === undefined || Number.isNaN(stage) || filePath === "") return;
      const stages = byPath.get(filePath) ?? new Map<number, string>();
      stages.set(stage, oid);
      byPath.set(filePath, stages);
    });
  return byPath;
};

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

const startsWithBytes = (bytes: Uint8Array, prefix: Uint8Array): boolean =>
  bytes.length >= prefix.length && bytesEqual(bytes.subarray(0, prefix.length), prefix);

const endsWithBytes = (bytes: Uint8Array, suffix: Uint8Array): boolean =>
  bytes.length >= suffix.length && bytesEqual(bytes.subarray(bytes.length - suffix.length), suffix);

const containsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean => {
  if (needle.length === 0) return true;
  if (haystack.length < needle.length) return false;
  const limit = haystack.length - needle.length;
  for (let offset = 0; offset <= limit; offset++) {
    let matched = true;
    for (let index = 0; index < needle.length; index++) {
      if (haystack[offset + index] !== needle[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const HEAD_LABEL_BYTES = encodeUtf8("HEAD");

interface AaSentinelLabels {
  readonly ours: string;
  readonly base: string;
  readonly theirs: string;
}

const chooseAaSentinelLabels = (
  headBlob: Uint8Array,
  upstreamBlob: Uint8Array,
): AaSentinelLabels => {
  for (let counter = 0; ; counter++) {
    const token = `__T3_AA_SENTINEL_${counter}__`;
    const tokenBytes = encodeUtf8(token);
    if (!containsBytes(headBlob, tokenBytes) && !containsBytes(upstreamBlob, tokenBytes)) {
      return {
        ours: `${token}_OURS`,
        base: `${token}_BASE`,
        theirs: `${token}_THEIRS`,
      };
    }
  }
};

const splitByteLines = (bytes: Uint8Array): ReadonlyArray<Uint8Array> => {
  const lines: Array<Uint8Array> = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 0x0a) {
      lines.push(bytes.subarray(start, index + 1));
      start = index + 1;
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  return lines;
};

const lineEolLength = (line: Uint8Array): number => {
  if (line.length >= 2 && line[line.length - 2] === 0x0d && line[line.length - 1] === 0x0a) {
    return 2;
  }
  if (line.length >= 1 && line[line.length - 1] === 0x0a) return 1;
  return 0;
};

interface ConfirmedMarkerLine {
  readonly kind: "ours" | "base" | "theirs";
  readonly marker: Uint8Array;
  readonly eol: Uint8Array;
}

const matchConfirmedMarkerLine = (
  line: Uint8Array,
  sentinels: {
    readonly ours: Uint8Array;
    readonly base: Uint8Array;
    readonly theirs: Uint8Array;
  },
): ConfirmedMarkerLine | null => {
  const eolLen = lineEolLength(line);
  const body = line.subarray(0, line.length - eolLen);
  if (body.length < 9) return null;
  const first = body[0];
  let kind: "ours" | "base" | "theirs";
  let labelBytes: Uint8Array;
  if (first === 0x3c) {
    kind = "ours";
    labelBytes = sentinels.ours;
  } else if (first === 0x7c) {
    kind = "base";
    labelBytes = sentinels.base;
  } else if (first === 0x3e) {
    kind = "theirs";
    labelBytes = sentinels.theirs;
  } else {
    return null;
  }
  let markerLen = 0;
  while (markerLen < body.length && body[markerLen] === first) markerLen += 1;
  if (markerLen < 7 || body[markerLen] !== 0x20) return null;
  const tail = body.subarray(markerLen + 1);
  if (!bytesEqual(tail, labelBytes)) return null;
  return {
    kind,
    marker: body.subarray(0, markerLen),
    eol: line.subarray(line.length - eolLen),
  };
};

const isCleanLabelBytes = (label: Uint8Array): boolean => {
  for (let index = 0; index < label.length; index++) {
    const byte = label[index]!;
    if (byte === 0x00 || byte === 0x0a || byte === 0x0d) return false;
  }
  return true;
};

export const matchesRenderedAaConflict = (
  worktreeBytes: Uint8Array,
  renderedBytes: Uint8Array,
  sentinels: AaSentinelLabels,
): boolean => {
  const actualLines = splitByteLines(worktreeBytes);
  const expectedLines = splitByteLines(renderedBytes);
  if (actualLines.length !== expectedLines.length) return false;
  const sentinelBytes = {
    ours: encodeUtf8(sentinels.ours),
    base: encodeUtf8(sentinels.base),
    theirs: encodeUtf8(sentinels.theirs),
  };
  for (let index = 0; index < expectedLines.length; index++) {
    const expectedLine = expectedLines[index]!;
    const actualLine = actualLines[index]!;
    const marker = matchConfirmedMarkerLine(expectedLine, sentinelBytes);
    if (marker === null) {
      if (!bytesEqual(actualLine, expectedLine)) return false;
      continue;
    }
    if (!startsWithBytes(actualLine, marker.marker) || !endsWithBytes(actualLine, marker.eol)) {
      return false;
    }
    const rest = actualLine.subarray(marker.marker.length, actualLine.length - marker.eol.length);
    if (marker.kind === "base" && rest.length === 0) continue;
    if (rest.length < 1 || rest[0] !== 0x20) return false;
    const label = rest.subarray(1);
    if (!isCleanLabelBytes(label)) return false;
    if (marker.kind === "ours") {
      if (!bytesEqual(label, HEAD_LABEL_BYTES)) return false;
    } else if (marker.kind === "theirs" && label.length === 0) {
      return false;
    }
  }
  return true;
};

const toPrettyJson = (value: unknown): string => JSON.stringify(value, null, 2);
const shortSha = (sha: string): string => sha.slice(0, 12);
const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
const formatNameList = (names: ReadonlyArray<string>): string =>
  `[${names.map((name) => `"${name}"`).join(", ")}]`;

const describeDeadline = (metadata: UpstreamMigrationMetadata): string => {
  const name = metadata.upstreamDeadlineBreakingName;
  if (name === null) return "not found in upstream; check it by hand";
  return metadata.deadlineBreakingName === null
    ? `upstream names "${name}" (not shifted); keep the fork's value while it still names "${name}"`
    : `upstream names "${name}", which is shifted; set it to migrationIdByName("${name}")`;
};

export const formatShiftReport = (report: MigrationShiftRunReport): ReadonlyArray<string> => {
  const { metadata, plan, references } = report;
  const lines: Array<string> = [
    `migrations-shift-upstream: ${report.write ? "WRITE" : "DRY-RUN (pass --write to apply)"} head=${report.head}@${shortSha(report.headSha)} upstream=${report.upstream}@${shortSha(report.upstreamSha)} base=${report.base}@${shortSha(report.baseSha)}`,
    `localMaxId=${plan.localMaxId} shifts=${plan.shifts.length} alreadyPresent=${plan.alreadyPresent.length} unshifted=${plan.unshifted.length}`,
  ];
  plan.shifts.forEach((shift) => {
    lines.push(
      `  shift [${shift.kind}] ${basenameOf(shift.oldPath)} -> ${basenameOf(shift.newPath)}`,
    );
    shift.sidecars.forEach((sidecar) =>
      lines.push(
        `    sidecar [${sidecar.kind}] ${basenameOf(sidecar.oldPath)} -> ${basenameOf(sidecar.newPath)}`,
      ),
    );
  });
  plan.alreadyPresent.forEach((migration) =>
    lines.push(
      `  alreadyPresent: ${migration.name} (upstream ${basenameOf(migration.upstreamPath)}, local ${basenameOf(migration.localPath)}, ${migration.identical ? "identical" : "content differs"})`,
    ),
  );
  plan.unshifted.forEach((migration) => lines.push(`  unshifted: ${basenameOf(migration.path)}`));
  plan.ignoredUpstreamFiles.forEach((file) => lines.push(`  ignored: ${file}`));
  if (plan.shifts.length > 0) {
    lines.push(
      `references to rename in files from ${report.upstream} (${MIGRATIONS_TS} excluded):`,
    );
    references.forEach((reference) => {
      lines.push(`  ${reference.oldBasename} -> ${reference.newBasename}`);
      if (reference.matches.length === 0) lines.push("    (none)");
      reference.matches.forEach((match) =>
        lines.push(`    ${match.file}:${match.line}: ${match.text.trim()}`),
      );
    });
  }
  lines.push(`metadata from upstream ${MIGRATIONS_TS}:`);
  lines.push(`  LONG_MIGRATION_NAMES += ${formatNameList(metadata.longMigrationNames)}`);
  lines.push(`  PREFETCH_MIGRATION_NAMES += ${formatNameList(metadata.prefetchMigrationNames)}`);
  lines.push(`  LATEST_DEADLINE_BREAKING_MIGRATION_ID: ${describeDeadline(metadata)}`);
  if (plan.shifts.length > 0) {
    lines.push("  migrationEntries lines:");
    metadata.registrationLines.forEach((line) => lines.push(line));
  }
  metadata.warnings.forEach((warning) => lines.push(`  WARNING: ${warning}`));
  if (report.write) {
    lines.push(`applied ${report.applied.length} operation(s):`);
    report.applied.forEach((operation) =>
      lines.push(
        `  ${operation.action} ${basenameOf(operation.oldPath)} -> ${basenameOf(operation.newPath)}`,
      ),
    );
  }
  return lines;
};

interface GitResult {
  readonly status: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  chunks.forEach((chunk) => {
    bytes.set(chunk, offset);
    offset += chunk.length;
  });
  return bytes;
};

const decodeText = (bytes: Uint8Array): string => new TextDecoder("utf-8").decode(bytes);

const spawnGit = Effect.fn("migrationsShiftUpstream.spawnGit")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
          cwd: repoRoot,
          stdin: "ignore",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.runCollect(proc.stdout),
          Stream.mkString(Stream.decodeText(proc.stderr)),
          proc.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { status: Number(exitCode), stdout: concatBytes(stdout), stderr };
    }),
  ).pipe(
    Effect.orElseSucceed(
      () => ({ status: 1, stdout: new Uint8Array(0), stderr: "failed to spawn git" }) as GitResult,
    ),
  );
});

const gitText = (repoRoot: string, args: ReadonlyArray<string>) =>
  spawnGit(repoRoot, args).pipe(
    Effect.map((result) => ({
      status: result.status,
      stdout: decodeText(result.stdout),
      stderr: result.stderr,
    })),
  );

const gitOk = Effect.fn("migrationsShiftUpstream.gitOk")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
  label: string,
) {
  const result = yield* spawnGit(repoRoot, args);
  if (result.status !== 0) {
    return yield* new MigrationShiftError({
      message: `${label} failed (git exit ${result.status}): ${result.stderr.trim()}`,
    });
  }
  return result.stdout;
});

const gitOkText = (repoRoot: string, args: ReadonlyArray<string>, label: string) =>
  gitOk(repoRoot, args, label).pipe(Effect.map(decodeText));

const resolveCommit = (repoRoot: string, ref: string) =>
  gitText(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
    Effect.map((result) => (result.status === 0 ? result.stdout.trim() : null)),
  );

const requireCommit = Effect.fn("migrationsShiftUpstream.requireCommit")(function* (
  repoRoot: string,
  ref: string,
) {
  const result = yield* gitText(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (result.status !== 0) {
    const detail = result.stderr.trim().split("\n")[0];
    return yield* new MigrationShiftError({
      message: `Invalid git ref: ${ref}${detail === undefined || detail === "" ? "" : ` (${detail})`}`,
    });
  }
  return result.stdout.trim();
});

const mergeBaseOf = Effect.fn("migrationsShiftUpstream.mergeBaseOf")(function* (
  repoRoot: string,
  headSha: string,
  upstreamSha: string,
) {
  const result = yield* gitText(repoRoot, ["merge-base", headSha, upstreamSha]);
  if (result.status !== 0) {
    return yield* new MigrationShiftError({
      message: `Could not compute the merge base of ${headSha} and ${upstreamSha}: ${result.stderr.trim()}`,
    });
  }
  return result.stdout.trim();
});

const listMigrationDir = Effect.fn("migrationsShiftUpstream.listMigrationDir")(function* (
  repoRoot: string,
  sha: string,
) {
  const stdout = yield* gitOkText(
    repoRoot,
    ["ls-tree", "-z", sha, "--", `${MIGRATIONS_DIR}/`],
    `git ls-tree ${sha}`,
  );
  return parseLsTreeZ(stdout).filter((file) => file.path.endsWith(".ts"));
});

const scanReferences = Effect.fn("migrationsShiftUpstream.scanReferences")(function* (
  repoRoot: string,
  upstreamSha: string,
  shifts: ReadonlyArray<MigrationShift>,
): Effect.fn.Return<
  ReadonlyArray<MigrationReference>,
  MigrationShiftError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  if (shifts.length === 0) return [];
  const patterns = shifts.flatMap((shift) => ["-e", shift.oldBasename] as const);
  const result = yield* gitText(repoRoot, [
    "grep",
    "-n",
    "-I",
    "--fixed-strings",
    "--no-color",
    ...patterns,
    upstreamSha,
    "--",
    ".",
    `:(exclude)${MIGRATIONS_TS}`,
  ]);
  if (result.status !== 0 && result.status !== 1) {
    return yield* new MigrationShiftError({
      message: `git grep failed (git exit ${result.status}): ${result.stderr.trim()}`,
    });
  }
  const prefix = `${upstreamSha}:`;
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  if (lines.some((line) => !line.startsWith(prefix))) {
    return yield* new MigrationShiftError({
      message: `git grep printed a line without the prefix ${prefix}`,
    });
  }
  const matches = parseGitGrepLines(lines.map((line) => line.slice(prefix.length)));
  if (matches === null) {
    return yield* new MigrationShiftError({ message: "git grep printed an unreadable line" });
  }
  return shifts.map((shift) => ({
    oldBasename: shift.oldBasename,
    newBasename: shift.newBasename,
    matches: matches.filter(
      (match) => match.file !== shift.oldPath && match.text.includes(shift.oldBasename),
    ),
  }));
});

const readUpstreamMetadata = Effect.fn("migrationsShiftUpstream.readUpstreamMetadata")(function* (
  repoRoot: string,
  upstreamSha: string,
  shifts: ReadonlyArray<MigrationShift>,
) {
  const source = yield* gitOkText(
    repoRoot,
    ["cat-file", "blob", `${upstreamSha}:${MIGRATIONS_TS}`],
    `git cat-file blob ${upstreamSha}:${MIGRATIONS_TS}`,
  );
  return extractUpstreamMigrationMetadata(source, shifts);
});

interface BlobContext {
  readonly conflicted: ReadonlySet<string>;
  readonly headBlobs: ReadonlyMap<string, Uint8Array>;
  readonly upstreamBlobs: ReadonlyMap<string, Uint8Array>;
}

const writeWorktreeFile = Effect.fn("migrationsShiftUpstream.writeWorktreeFile")(function* (
  repoRoot: string,
  relPath: string,
  bytes: Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFile(path.join(repoRoot, relPath), bytes).pipe(
    Effect.mapError(
      (cause) =>
        new MigrationShiftError({
          message: `Could not write ${relPath}: ${describeCause(cause)}`,
        }),
    ),
  );
});

const applyOperation = Effect.fn("migrationsShiftUpstream.applyOperation")(function* (
  repoRoot: string,
  operation: ShiftFileOperation,
  context: BlobContext,
) {
  if (operation.action === "git-mv") {
    yield* gitOkText(
      repoRoot,
      ["mv", "--", operation.oldPath, operation.newPath],
      `git mv ${operation.oldPath} ${operation.newPath}`,
    );
    return;
  }
  if (context.conflicted.has(operation.oldPath)) {
    yield* writeWorktreeFile(
      repoRoot,
      operation.oldPath,
      context.headBlobs.get(operation.oldPath)!,
    );
    yield* gitOkText(repoRoot, ["add", "--", operation.oldPath], `git add ${operation.oldPath}`);
  }
  yield* writeWorktreeFile(
    repoRoot,
    operation.newPath,
    context.upstreamBlobs.get(operation.oldPath)!,
  );
  yield* gitOkText(repoRoot, ["add", "--", operation.newPath], `git add ${operation.newPath}`);
});

const readWorktreeBytes = Effect.fn("migrationsShiftUpstream.readWorktreeBytes")(function* (
  repoRoot: string,
  relPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFile(path.join(repoRoot, relPath)).pipe(
    Effect.mapError(
      (cause) =>
        new MigrationShiftError({
          message: `Could not read ${relPath}: ${describeCause(cause)}`,
        }),
    ),
  );
});

const readConflictStyle = Effect.fn("migrationsShiftUpstream.readConflictStyle")(function* (
  repoRoot: string,
) {
  const result = yield* gitText(repoRoot, ["config", "--get", "merge.conflictStyle"]);
  if (result.status === 1) return "merge" as const;
  if (result.status !== 0) {
    return yield* new MigrationShiftError({
      message: `git config --get merge.conflictStyle failed (git exit ${result.status}): ${result.stderr.trim()}`,
    });
  }
  const style = result.stdout.trim();
  if (style === "merge" || style === "diff3" || style === "zdiff3") return style;
  return yield* new MigrationShiftError({
    message: `Unsupported git merge.conflictStyle "${style}" while verifying AA conflict safety`,
  });
});

const renderUntouchedAaConflict = Effect.fn("migrationsShiftUpstream.renderUntouchedAaConflict")(
  function* (
    repoRoot: string,
    headBlob: Uint8Array,
    upstreamBlob: Uint8Array,
    conflictStyle: "merge" | "diff3" | "zdiff3",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sentinels = chooseAaSentinelLabels(headBlob, upstreamBlob);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const tmpDir = yield* fs.makeTempDirectoryScoped().pipe(
          Effect.mapError(
            (cause) =>
              new MigrationShiftError({
                message: `Could not create temp directory for AA verification: ${describeCause(cause)}`,
              }),
          ),
        );
        const oursPath = path.join(tmpDir, "ours");
        const basePath = path.join(tmpDir, "base");
        const theirsPath = path.join(tmpDir, "theirs");
        yield* Effect.all([
          fs.writeFile(oursPath, headBlob),
          fs.writeFile(basePath, new Uint8Array(0)),
          fs.writeFile(theirsPath, upstreamBlob),
        ]).pipe(
          Effect.mapError(
            (cause) =>
              new MigrationShiftError({
                message: `Could not prepare temp files for AA verification: ${describeCause(cause)}`,
              }),
          ),
        );
        const styleArgs =
          conflictStyle === "diff3" ? ["--diff3"] : conflictStyle === "zdiff3" ? ["--zdiff3"] : [];
        const rendered = yield* spawnGit(repoRoot, [
          "merge-file",
          "-p",
          "-L",
          sentinels.ours,
          "-L",
          sentinels.base,
          "-L",
          sentinels.theirs,
          ...styleArgs,
          oursPath,
          basePath,
          theirsPath,
        ]);
        if (rendered.status < 0 || rendered.status >= 128) {
          return yield* new MigrationShiftError({
            message: `git merge-file failed (git exit ${rendered.status}): ${rendered.stderr.trim()}`,
          });
        }
        return { bytes: rendered.stdout, sentinels };
      }),
    );
  },
);

const verifyPostShiftIndexIds = Effect.fn("migrationsShiftUpstream.verifyPostShiftIndexIds")(
  function* (repoRoot: string, operations: ReadonlyArray<ShiftFileOperation>) {
    const indexedPaths = parseIndexedPaths(
      yield* gitOkText(
        repoRoot,
        ["ls-files", "-z", "--", `${MIGRATIONS_DIR}/`],
        `git ls-files ${MIGRATIONS_DIR}/`,
      ),
    );
    const simulated = new Set(indexedPaths);
    for (const operation of operations) {
      if (operation.action === "git-mv") {
        simulated.delete(operation.oldPath);
        simulated.add(operation.newPath);
      } else {
        simulated.add(operation.oldPath);
        simulated.add(operation.newPath);
      }
    }
    const owners = new Map<number, string>();
    for (const filePath of [...simulated].sort(compareCodeUnits)) {
      const parsed = parseMigrationFilename(filePath);
      if (parsed === null) continue;
      const existing = owners.get(parsed.id);
      if (existing !== undefined) {
        return yield* new MigrationShiftError({
          message: `Post-shift index would contain duplicate migration id ${parsed.id}: ${existing} and ${filePath}`,
        });
      }
      owners.set(parsed.id, filePath);
    }
  },
);

const applyShifts = Effect.fn("migrationsShiftUpstream.applyShifts")(function* (
  repoRoot: string,
  options: {
    readonly headSha: string;
    readonly upstreamSha: string;
    readonly headOids: ReadonlyMap<string, string>;
    readonly upstreamOids: ReadonlyMap<string, string>;
    readonly operations: ReadonlyArray<ShiftFileOperation>;
  },
) {
  const moves = options.operations.filter((operation) => operation.action === "git-mv");
  const blobs = options.operations.filter(
    (operation) => operation.action === "write-upstream-blob",
  );
  if (moves.length > 0) {
    const moveStages = parseLsFilesStageZ(
      yield* gitOkText(
        repoRoot,
        ["ls-files", "--stage", "-z", "--", ...moves.map((operation) => operation.oldPath)],
        "git ls-files --stage",
      ),
    );
    const missing = moves.filter((operation) => !moveStages.has(operation.oldPath));
    if (missing.length > 0) {
      return yield* new MigrationShiftError({
        message: `Not tracked in the index, so it cannot be moved; merge ${options.upstreamSha} first: ${missing.map((operation) => operation.oldPath).join(", ")}`,
      });
    }
    const unmergedMoves = moves.filter((operation) => {
      const stages = moveStages.get(operation.oldPath);
      return stages === undefined || !stages.has(0) || stages.size !== 1;
    });
    if (unmergedMoves.length > 0) {
      return yield* new MigrationShiftError({
        message: `Cannot git mv unmerged migration path(s): ${unmergedMoves.map((operation) => operation.oldPath).join(", ")}`,
      });
    }
  }
  yield* verifyPostShiftIndexIds(repoRoot, options.operations);
  const blobStages =
    blobs.length === 0
      ? new Map<string, ReadonlyMap<number, string>>()
      : parseLsFilesStageZ(
          yield* gitOkText(
            repoRoot,
            ["ls-files", "--stage", "-z", "--", ...blobs.map((operation) => operation.oldPath)],
            "git ls-files --stage",
          ),
        );
  const conflictStyle =
    blobs.length === 0 ? ("merge" as const) : yield* readConflictStyle(repoRoot);
  const conflicted = new Set<string>();
  const headBlobs = new Map<string, Uint8Array>();
  const upstreamBlobs = new Map<string, Uint8Array>();
  yield* Effect.forEach(blobs, (operation) =>
    Effect.gen(function* () {
      const stages = blobStages.get(operation.oldPath);
      const expectedHeadOid = options.headOids.get(operation.oldPath);
      const expectedUpstreamOid = options.upstreamOids.get(operation.oldPath);
      const headBlob = yield* gitOk(
        repoRoot,
        ["cat-file", "blob", `${options.headSha}:${operation.oldPath}`],
        `git cat-file blob ${options.headSha}:${operation.oldPath}`,
      );
      const upstreamBlob = yield* gitOk(
        repoRoot,
        ["cat-file", "blob", `${options.upstreamSha}:${operation.oldPath}`],
        `git cat-file blob ${options.upstreamSha}:${operation.oldPath}`,
      );
      const isUnmerged = stages !== undefined && (stages.has(1) || stages.has(2) || stages.has(3));
      const worktreeBytes = yield* readWorktreeBytes(repoRoot, operation.oldPath);
      if (isUnmerged) {
        if (
          stages.has(1) ||
          stages.get(2) !== expectedHeadOid ||
          stages.get(3) !== expectedUpstreamOid
        ) {
          return yield* new MigrationShiftError({
            message: `${operation.oldPath} is unmerged but does not match an untouched AA conflict between HEAD and MERGE_HEAD`,
          });
        }
        if (!bytesEqual(worktreeBytes, headBlob)) {
          const expectedConflict = yield* renderUntouchedAaConflict(
            repoRoot,
            headBlob,
            upstreamBlob,
            conflictStyle,
          );
          if (
            !matchesRenderedAaConflict(
              worktreeBytes,
              expectedConflict.bytes,
              expectedConflict.sentinels,
            )
          ) {
            return yield* new MigrationShiftError({
              message: `${operation.oldPath} has manual edits in the worktree during an AA conflict; resolve or revert it before --write`,
            });
          }
        }
        conflicted.add(operation.oldPath);
        headBlobs.set(operation.oldPath, headBlob);
      } else {
        if (stages === undefined || stages.get(0) !== expectedHeadOid) {
          return yield* new MigrationShiftError({
            message: `${operation.oldPath} has staged changes in the index that differ from HEAD; resolve or revert them before --write`,
          });
        }
        if (!bytesEqual(worktreeBytes, headBlob)) {
          return yield* new MigrationShiftError({
            message: `${operation.oldPath} has uncommitted changes in the worktree; resolve or revert them before --write`,
          });
        }
      }
      upstreamBlobs.set(operation.oldPath, upstreamBlob);
    }),
  );
  const applied: Array<ShiftFileOperation> = [];
  yield* Effect.forEach(options.operations, (operation) =>
    applyOperation(repoRoot, operation, { conflicted, headBlobs, upstreamBlobs }).pipe(
      Effect.tap(() => Effect.sync(() => applied.push(operation))),
    ),
  ).pipe(
    Effect.mapError(
      (error) =>
        new MigrationShiftError({
          message: `${error.message} (applied ${applied.length} of ${options.operations.length} operation(s)${applied.length === 0 ? "" : `: ${applied.map((done) => done.newPath).join(", ")}`})`,
        }),
    ),
  );
  return applied;
});

export const runMigrationShiftProgram = Effect.fn("migrationsShiftUpstream.run")(function* (
  repoRoot: string,
  options: MigrationShiftOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mergeHead = yield* resolveCommit(repoRoot, MERGE_HEAD_REF);
  if (options.write && mergeHead === null) {
    return yield* new MigrationShiftError({
      message:
        "--write requires an active merge (MERGE_HEAD not found); run git merge --no-commit <upstream> first",
    });
  }
  const headRef = options.head ?? DEFAULT_HEAD_REF;
  const upstreamRef =
    options.upstream ?? (mergeHead === null ? DEFAULT_UPSTREAM_REF : MERGE_HEAD_REF);
  const verified = yield* Effect.forEach(
    options.base === undefined ? [headRef, upstreamRef] : [headRef, upstreamRef, options.base],
    (ref) => requireCommit(repoRoot, ref),
  );
  const headSha = verified[0]!;
  const upstreamSha = verified[1]!;
  if (options.write) {
    const actualHeadSha = yield* requireCommit(repoRoot, DEFAULT_HEAD_REF);
    if (headSha !== actualHeadSha) {
      return yield* new MigrationShiftError({
        message: `--write requires --head to match the active merge HEAD (${shortSha(actualHeadSha)}), got ${headRef} (${shortSha(headSha)})`,
      });
    }
    if (upstreamSha !== mergeHead) {
      return yield* new MigrationShiftError({
        message: `--write requires --upstream to match the active MERGE_HEAD (${shortSha(mergeHead!)}), got ${upstreamRef} (${shortSha(upstreamSha)})`,
      });
    }
  }
  const baseSha =
    options.base === undefined ? yield* mergeBaseOf(repoRoot, headSha, upstreamSha) : verified[2]!;
  const trees = yield* Effect.forEach([baseSha, headSha, upstreamSha], (sha) =>
    listMigrationDir(repoRoot, sha),
  );
  const planned = planMigrationShifts({
    baseFiles: trees[0]!,
    localFiles: trees[1]!,
    upstreamFiles: trees[2]!,
  });
  if (!planned.ok) {
    return yield* new MigrationShiftError({ message: planned.error.message });
  }
  const existingWorktree = yield* Effect.filter(planned.plan.operations, (operation) =>
    fs.exists(path.join(repoRoot, operation.newPath)),
  );
  if (existingWorktree.length > 0) {
    return yield* new MigrationShiftError({
      message: `Shift target already exists in the worktree (already applied?): ${existingWorktree.map((operation) => operation.newPath).join(", ")}`,
    });
  }
  const indexedTargets =
    planned.plan.operations.length === 0
      ? new Set<string>()
      : new Set(
          parseIndexedPaths(
            yield* gitOkText(
              repoRoot,
              [
                "ls-files",
                "-z",
                "--",
                ...planned.plan.operations.map((operation) => operation.newPath),
              ],
              "git ls-files",
            ),
          ),
        );
  const existingIndex = planned.plan.operations.filter((operation) =>
    indexedTargets.has(operation.newPath),
  );
  if (existingIndex.length > 0) {
    return yield* new MigrationShiftError({
      message: `Shift target already exists in the index (staged or already applied?): ${existingIndex.map((operation) => operation.newPath).join(", ")}`,
    });
  }
  const headOids = new Map(trees[1]!.map((file) => [file.path, file.oid] as const));
  const upstreamOids = new Map(trees[2]!.map((file) => [file.path, file.oid] as const));
  const references = yield* scanReferences(repoRoot, upstreamSha, planned.plan.shifts);
  const metadata = yield* readUpstreamMetadata(repoRoot, upstreamSha, planned.plan.shifts);
  const applied = options.write
    ? yield* applyShifts(repoRoot, {
        headSha,
        upstreamSha,
        headOids,
        upstreamOids,
        operations: planned.plan.operations,
      })
    : [];
  return {
    mode: "shift",
    write: options.write,
    mergeInProgress: mergeHead !== null,
    head: headRef,
    headSha,
    upstream: upstreamRef,
    upstreamSha,
    base: options.base ?? "merge-base",
    baseSha,
    plan: planned.plan,
    references,
    metadata,
    applied,
  } satisfies MigrationShiftRunReport;
});

export const runMigrationShiftCommand = Effect.fn("migrationsShiftUpstream.command")(function* (
  repoRoot: string,
  args: ShiftArgs,
) {
  const outcome = yield* Effect.result(runMigrationShiftProgram(repoRoot, args));
  if (Result.isSuccess(outcome)) {
    const success: ShiftCommandOutcome = {
      exitCode: 0,
      outputLines: args.json
        ? [toPrettyJson({ ok: true, ...outcome.success })]
        : formatShiftReport(outcome.success),
      errorLines: [],
    };
    return success;
  }
  const { message } = outcome.failure;
  const failure: ShiftCommandOutcome = args.json
    ? {
        exitCode: 2,
        outputLines: [toPrettyJson({ ok: false, error: message })],
        errorLines: [],
      }
    : {
        exitCode: 2,
        outputLines: [],
        errorLines: [`migrations-shift-upstream: ${message}`],
      };
  return failure;
});

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const parsed = parseShiftArgs(process.argv.slice(2));
  if (!parsed.ok) {
    yield* Console.error(parsed.error);
    yield* Console.error(HELP_TEXT);
    process.exitCode = 2;
    return;
  }
  if (parsed.options.help) {
    yield* Console.log(HELP_TEXT);
    return;
  }
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const outcome = yield* runMigrationShiftCommand(repoRoot, parsed.options);
  yield* Effect.forEach(outcome.outputLines, (line) => Console.log(line));
  yield* Effect.forEach(outcome.errorLines, (line) => Console.error(line));
  if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
});

if (import.meta.main) {
  program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
