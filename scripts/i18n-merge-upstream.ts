#!/usr/bin/env node
// Three-way semantic merge for General Translation JSON catalogs across fork and upstream refs.
// Defaults to dry-run: pass --write to write merged catalogs into the working tree.
// Key formatting follows GT's `sortJsonString` (sorted keys, 2-space indent) plus trailing newline.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

export type Catalog = Readonly<Record<string, JsonValue>>;
export type MergePrefer = "ours" | "theirs";
export type SupportedApp = "web" | "mobile" | "desktop";
export type ConflictKind = "both_added" | "both_modified" | "delete_modified";

export type MergeConflict = {
  readonly file: string;
  readonly locale: string;
  readonly key: string;
  readonly kind: ConflictKind;
  readonly base: JsonValue | null;
  readonly ours: JsonValue | null;
  readonly theirs: JsonValue | null;
  readonly resolvedWith: MergePrefer | "deleted";
};

export type MergeStats = {
  readonly unchanged: number;
  readonly inherited: number;
  readonly forkOnly: number;
  readonly removed: number;
  readonly converged: number;
  readonly conflicts: number;
  readonly pruned: number;
};

export type CatalogMergeResult = {
  readonly catalog: Catalog;
  readonly conflicts: ReadonlyArray<MergeConflict>;
  readonly stats: MergeStats;
};

export type MergeRunReport = {
  readonly mode: "merge";
  readonly write: boolean;
  readonly prefer: MergePrefer;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
  readonly pruneActiveKeys: boolean;
  readonly catalogs: number;
  readonly changedFiles: ReadonlyArray<string>;
  readonly writtenFiles: ReadonlyArray<string>;
  readonly totals: MergeStats;
  readonly conflicts: ReadonlyArray<MergeConflict>;
};

export type MixedKeyCategory = {
  readonly keyCount: number;
  readonly keys: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
};

export type MixedKeyAppReport = {
  readonly app: SupportedApp;
  readonly newEnKeyCount: number;
  readonly forkOnly: MixedKeyCategory;
  readonly mixed: MixedKeyCategory;
  readonly unmatched: { readonly keyCount: number; readonly keys: ReadonlyArray<string> };
};

export type MixedKeyReport = {
  readonly mode: "report-mixed-keys";
  readonly base: string;
  readonly ours: string;
  readonly apps: ReadonlyArray<MixedKeyAppReport>;
};

export type MixedKeyAttribution = {
  readonly forkOnlyKeys: ReadonlyArray<string>;
  readonly mixedKeys: ReadonlyArray<string>;
  readonly unmatchedKeys: ReadonlyArray<string>;
  readonly matchedFilesByKey: Readonly<Record<string, ReadonlyArray<string>>>;
};

export class MergeInputError extends Schema.TaggedError<MergeInputError>()("MergeInputError", {
  message: Schema.String,
}) {}

const SUPPORTED_APPS: ReadonlyArray<SupportedApp> = ["web", "mobile", "desktop"];
const TRANSLATIONS_REL_DIR = "src/i18n/translations";
const DEFAULT_MIXED_BASE_REF = "origin/main";
const PREVIEW_MAX_CHARS = 120;
const MIN_SEGMENT_CHARS = 4;
const GIT_CONCURRENCY = 16;
const ICU_KINDS = new Set(["plural", "select", "selectordinal"]);

const CatalogSchema = Schema.Record(Schema.String, Schema.Json);
const decodeCatalog = Schema.decodeUnknownSync(CatalogSchema);

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const toPrettyJson = (value: unknown): string => JSON.stringify(value, null, 2);

export function parseCatalogJson(raw: string, label: string): Catalog {
  try {
    return decodeCatalog(JSON.parse(raw));
  } catch (cause) {
    throw new Error(`Invalid GT catalog JSON in ${label}: ${String(cause)}`, { cause });
  }
}

export function isJsonValueEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const bArr = b as ReadonlyArray<JsonValue>;
    return (a as ReadonlyArray<JsonValue>).every((item, index) =>
      isJsonValueEqual(item, bArr[index]!),
    );
  }
  if (typeof a === "object") {
    if (typeof b !== "object" || Array.isArray(b)) return false;
    const aRecord = a as Readonly<Record<string, JsonValue>>;
    const bRecord = b as Readonly<Record<string, JsonValue>>;
    const aKeys = Object.keys(aRecord);
    if (aKeys.length !== Object.keys(bRecord).length) return false;
    return aKeys.every(
      (key) => Object.hasOwn(bRecord, key) && isJsonValueEqual(aRecord[key]!, bRecord[key]!),
    );
  }
  return false;
}

function sortJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return (value as ReadonlyArray<JsonValue>).map(sortJsonValue);
  if (value !== null && typeof value === "object") {
    const record = value as Readonly<Record<string, JsonValue>>;
    return Object.fromEntries(
      Object.keys(record)
        .sort(compareCodeUnits)
        .map((key) => [key, sortJsonValue(record[key]!)] as const),
    );
  }
  return value;
}

export function formatCatalogJson(catalog: Catalog): string {
  return `${toPrettyJson(sortJsonValue(catalog))}\n`;
}

interface KeyDecision {
  readonly include: boolean;
  readonly value?: JsonValue;
  readonly stat: "unchanged" | "inherited" | "forkOnly" | "removed" | "converged" | "conflict";
  readonly conflict?: Omit<MergeConflict, "file" | "locale">;
}

function conflictDecision(
  key: string,
  kind: ConflictKind,
  baseVal: JsonValue | null,
  oursVal: JsonValue | null,
  theirsVal: JsonValue | null,
  hasPreferred: boolean,
  prefer: MergePrefer,
): KeyDecision {
  return {
    include: hasPreferred,
    ...(hasPreferred ? { value: prefer === "ours" ? oursVal! : theirsVal! } : {}),
    stat: "conflict",
    conflict: {
      key,
      kind,
      base: baseVal,
      ours: oursVal,
      theirs: theirsVal,
      resolvedWith: hasPreferred ? prefer : "deleted",
    },
  };
}

function decideKey(
  key: string,
  base: Catalog,
  ours: Catalog,
  theirs: Catalog,
  prefer: MergePrefer,
): KeyDecision {
  const hasBase = Object.hasOwn(base, key);
  const hasOurs = Object.hasOwn(ours, key);
  const hasTheirs = Object.hasOwn(theirs, key);
  const baseVal = hasBase ? base[key]! : null;
  const oursVal = hasOurs ? ours[key]! : null;
  const theirsVal = hasTheirs ? theirs[key]! : null;

  if (!hasBase) {
    if (hasOurs && hasTheirs) {
      return isJsonValueEqual(oursVal, theirsVal)
        ? { include: true, value: oursVal, stat: "converged" }
        : conflictDecision(key, "both_added", null, oursVal, theirsVal, true, prefer);
    }
    if (hasOurs) return { include: true, value: oursVal, stat: "forkOnly" };
    if (hasTheirs) return { include: true, value: theirsVal, stat: "inherited" };
    return { include: false, stat: "removed" };
  }

  const oursChanged = !hasOurs || !isJsonValueEqual(oursVal, baseVal);
  const theirsChanged = !hasTheirs || !isJsonValueEqual(theirsVal, baseVal);
  if (!oursChanged && !theirsChanged) return { include: true, value: baseVal, stat: "unchanged" };
  if (oursChanged && !theirsChanged) {
    return hasOurs
      ? { include: true, value: oursVal, stat: "forkOnly" }
      : { include: false, stat: "removed" };
  }
  if (!oursChanged && theirsChanged) {
    return hasTheirs
      ? { include: true, value: theirsVal, stat: "inherited" }
      : { include: false, stat: "removed" };
  }
  if (!hasOurs && !hasTheirs) return { include: false, stat: "removed" };
  if (hasOurs && hasTheirs && isJsonValueEqual(oursVal, theirsVal)) {
    return { include: true, value: oursVal, stat: "converged" };
  }
  return conflictDecision(
    key,
    !hasOurs || !hasTheirs ? "delete_modified" : "both_modified",
    baseVal,
    oursVal,
    theirsVal,
    prefer === "ours" ? hasOurs : hasTheirs,
    prefer,
  );
}

export function mergeCatalogs(params: {
  readonly file: string;
  readonly locale: string;
  readonly base: Catalog;
  readonly ours: Catalog;
  readonly theirs: Catalog;
  readonly prefer: MergePrefer;
  readonly pruneToKeys?: ReadonlySet<string>;
}): CatalogMergeResult {
  const { file, locale, base, ours, theirs, prefer, pruneToKeys } = params;
  const allKeys = Array.from(
    new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]),
  ).sort(compareCodeUnits);
  const pruned = pruneToKeys ? Object.keys(ours).filter((k) => !pruneToKeys.has(k)).length : 0;

  const entries: Array<readonly [string, JsonValue]> = [];
  const conflicts: Array<MergeConflict> = [];
  const counts: Record<keyof MergeStats, number> = {
    unchanged: 0,
    inherited: 0,
    forkOnly: 0,
    removed: 0,
    converged: 0,
    conflicts: 0,
    pruned,
  };

  for (const key of allKeys) {
    if (pruneToKeys && !pruneToKeys.has(key)) continue;
    const decision = decideKey(key, base, ours, theirs, prefer);
    counts[decision.stat === "conflict" ? "conflicts" : decision.stat] += 1;
    if (decision.stat === "conflict" && decision.conflict) {
      conflicts.push({ file, locale, ...decision.conflict });
    }
    if (decision.include) entries.push([key, decision.value as JsonValue]);
  }

  return { catalog: Object.fromEntries(entries), conflicts, stats: counts };
}

export function extractStaticSegments(value: JsonValue): ReadonlyArray<string> {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    const items = value as ReadonlyArray<JsonValue>;
    if (items.length === 1 && typeof items[0] === "string") return [];
    if (
      items.length === 3 &&
      typeof items[0] === "string" &&
      typeof items[1] === "string" &&
      ICU_KINDS.has(items[1]) &&
      items[2] !== null &&
      typeof items[2] === "object" &&
      !Array.isArray(items[2])
    ) {
      return Object.values(items[2] as Readonly<Record<string, JsonValue>>).flatMap((branch) =>
        extractStaticSegments(branch),
      );
    }
    return items.flatMap((item) => extractStaticSegments(item));
  }
  if (value !== null && typeof value === "object" && "c" in value) {
    return extractStaticSegments((value as { readonly c: JsonValue }).c);
  }
  return [];
}

function pickMatchSegment(value: JsonValue): string | null {
  const segments = extractStaticSegments(value).map((s) => s.trim());
  const significant = segments.filter((s) => s.length >= MIN_SEGMENT_CHARS);
  const pool = significant.length > 0 ? significant : segments.filter((s) => s.length > 0);
  if (pool.length === 0) return null;
  return pool.reduce((longest, current) => (current.length > longest.length ? current : longest));
}

export function attributeAddedEnglishKeys(params: {
  readonly addedEnValues: Readonly<Record<string, JsonValue>>;
  readonly forkOnlySources: Readonly<Record<string, string>>;
  readonly mixedSources: Readonly<Record<string, string>>;
}): MixedKeyAttribution {
  const forkOnlyKeys: Array<string> = [];
  const mixedKeys: Array<string> = [];
  const unmatchedKeys: Array<string> = [];
  const matchedFilesByKey: Record<string, ReadonlyArray<string>> = {};

  for (const key of Object.keys(params.addedEnValues).sort(compareCodeUnits)) {
    const segment = pickMatchSegment(params.addedEnValues[key]!);
    const matchFiles = (sources: Readonly<Record<string, string>>) =>
      segment
        ? Object.keys(sources)
            .filter((file) => sources[file]!.includes(segment))
            .sort(compareCodeUnits)
        : [];
    const forkFiles = matchFiles(params.forkOnlySources);
    const mixedFiles = matchFiles(params.mixedSources);
    matchedFilesByKey[key] = [...forkFiles, ...mixedFiles];
    if (mixedFiles.length > 0) mixedKeys.push(key);
    else if (forkFiles.length > 0) forkOnlyKeys.push(key);
    else unmatchedKeys.push(key);
  }

  return { forkOnlyKeys, mixedKeys, unmatchedKeys, matchedFilesByKey };
}

const gitExec = Effect.fn("i18nMerge.gitExec")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* spawner.spawn(
        ChildProcess.make("git", [...args], { cwd: repoRoot, stdin: "ignore" }),
      );
      const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (acc, chunk) => acc + chunk,
          ),
        );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collect(proc.stdout), collect(proc.stderr), proc.exitCode],
        { concurrency: "unbounded" },
      );
      return { code: Number(exitCode), stdout, stderr };
    }),
  ).pipe(
    Effect.catch((cause) =>
      Effect.succeed({ code: -1, stdout: "", stderr: `git spawn failed: ${String(cause)}` }),
    ),
  );
});

const isNotFoundCause = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  const record = cause as {
    readonly code?: unknown;
    readonly reason?: { readonly _tag?: unknown };
  };
  return record.code === "ENOENT" || record.reason?._tag === "NotFound";
};

const toMergeInputError =
  (label: string) =>
  (cause: unknown): MergeInputError =>
    new MergeInputError({
      message: `Failed to read ${label}: ${cause instanceof Error ? cause.message : String(cause)}`,
    });

const parseCatalogEffect = (raw: string, label: string) =>
  Effect.try({
    try: () => parseCatalogJson(raw, label),
    catch: (cause) =>
      new MergeInputError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

const readCatalogAt = Effect.fn("i18nMerge.readCatalogAt")(function* (
  repoRoot: string,
  ref: string,
  relPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const label = `${ref}:${relPath}`;
  if (ref === "worktree") {
    const absPath = path.join(repoRoot, relPath);
    const raw = yield* fs.readFileString(absPath).pipe(
      Effect.catchIf(isNotFoundCause, () => Effect.succeed(null)),
      Effect.mapError(toMergeInputError(label)),
    );
    return raw === null ? ({} as Catalog) : yield* parseCatalogEffect(raw, label);
  }
  const listed = yield* gitExec(repoRoot, ["ls-tree", "--name-only", ref, "--", relPath]);
  if (listed.code !== 0) {
    return yield* new MergeInputError({
      message: `git ls-tree failed for ${label}: ${listed.stderr.trim()}`,
    });
  }
  if (listed.stdout.trim() === "") return {} as Catalog;
  const shown = yield* gitExec(repoRoot, ["show", `${ref}:${relPath}`]);
  if (shown.code !== 0) {
    return yield* new MergeInputError({
      message: `git show failed for ${label}: ${shown.stderr.trim()}`,
    });
  }
  return yield* parseCatalogEffect(shown.stdout, label);
});

const readWorktreeTargetCatalog = Effect.fn("i18nMerge.readWorktreeTargetCatalog")(function* (
  repoRoot: string,
  relPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absPath = path.join(repoRoot, relPath);
  const raw = yield* fs.readFileString(absPath).pipe(
    Effect.catchIf(isNotFoundCause, () => Effect.succeed(null)),
    Effect.mapError(toMergeInputError(`worktree:${relPath}`)),
  );
  if (raw === null) return {} as Catalog;
  return yield* parseCatalogEffect(raw, `worktree:${relPath}`).pipe(
    Effect.orElseSucceed(() => null),
  );
});

const listCatalogPaths = Effect.fn("i18nMerge.listCatalogPaths")(function* (
  repoRoot: string,
  ref: string,
  app: SupportedApp,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const relDir = `apps/${app}/${TRANSLATIONS_REL_DIR}`;
  if (ref === "worktree") {
    const absDir = path.join(repoRoot, relDir);
    const names = yield* fs.readDirectory(absDir).pipe(
      Effect.catchIf(isNotFoundCause, () => Effect.succeed<ReadonlyArray<string>>([])),
      Effect.mapError(toMergeInputError(`${ref}:${relDir}`)),
    );
    return names
      .filter((name) => name.endsWith(".json"))
      .sort(compareCodeUnits)
      .map((name) => `${relDir}/${name}`);
  }
  const res = yield* gitExec(repoRoot, ["ls-tree", "-r", "--name-only", ref, "--", relDir]);
  if (res.code !== 0) {
    return yield* new MergeInputError({
      message: `git ls-tree failed for ${ref}:${relDir}: ${res.stderr.trim()}`,
    });
  }
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".json"))
    .sort(compareCodeUnits);
});

const verifyGitRef = Effect.fn("i18nMerge.verifyGitRef")(function* (repoRoot: string, ref: string) {
  if (ref === "worktree") return true;
  return (yield* gitExec(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`])).code === 0;
});

const sumStats = (items: ReadonlyArray<MergeStats>): MergeStats =>
  items.reduce<MergeStats>(
    (acc, s) => ({
      unchanged: acc.unchanged + s.unchanged,
      inherited: acc.inherited + s.inherited,
      forkOnly: acc.forkOnly + s.forkOnly,
      removed: acc.removed + s.removed,
      converged: acc.converged + s.converged,
      conflicts: acc.conflicts + s.conflicts,
      pruned: acc.pruned + s.pruned,
    }),
    { unchanged: 0, inherited: 0, forkOnly: 0, removed: 0, converged: 0, conflicts: 0, pruned: 0 },
  );

export interface MergeRunOptions {
  readonly base: string;
  readonly theirs: string;
  readonly ours: string;
  readonly apps: ReadonlyArray<SupportedApp>;
  readonly write: boolean;
  readonly prefer: MergePrefer;
  readonly pruneActiveKeys: boolean;
}

export const runMergeProgram = Effect.fn("i18nMerge.runMergeProgram")(function* (
  repoRoot: string,
  options: MergeRunOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const ref of [options.base, options.theirs, options.ours]) {
    if (!(yield* verifyGitRef(repoRoot, ref))) {
      return yield* new MergeInputError({ message: `Invalid git ref: ${ref}` });
    }
  }

  const statsList: Array<MergeStats> = [];
  let catalogs = 0;
  const conflicts: Array<MergeConflict> = [];
  const changedFiles: Array<string> = [];
  const writtenFiles: Array<string> = [];
  const writePlan: Array<{
    readonly absPath: string;
    readonly relPath: string;
    readonly serialized: string;
  }> = [];
  const refs: ReadonlyArray<string> = [options.base, options.ours, options.theirs];

  for (const app of options.apps) {
    const pathLists = yield* Effect.forEach(refs, (ref) => listCatalogPaths(repoRoot, ref, app));
    const enPath = `apps/${app}/${TRANSLATIONS_REL_DIR}/en.json`;
    const allPaths = Array.from(new Set(pathLists.flat())).sort(compareCodeUnits);
    const orderedPaths = allPaths.includes(enPath)
      ? [enPath, ...allPaths.filter((p) => p !== enPath)]
      : allPaths;

    let mergedEnKeys: ReadonlySet<string> | undefined;
    for (const relPath of orderedPaths) {
      const locale = relPath
        .split("/")
        .pop()!
        .replace(/\.json$/u, "");
      const [base, ours, theirs] = yield* Effect.all([
        readCatalogAt(repoRoot, options.base, relPath),
        readCatalogAt(repoRoot, options.ours, relPath),
        readCatalogAt(repoRoot, options.theirs, relPath),
      ]);
      const pruneToKeys = options.pruneActiveKeys && locale !== "en" ? mergedEnKeys : undefined;
      const merged = mergeCatalogs({
        file: relPath,
        locale,
        base,
        ours,
        theirs,
        prefer: options.prefer,
        ...(pruneToKeys ? { pruneToKeys } : {}),
      });
      if (locale === "en") mergedEnKeys = new Set(Object.keys(merged.catalog));

      const worktreeTarget =
        options.ours === "worktree" ? ours : yield* readWorktreeTargetCatalog(repoRoot, relPath);
      const changed =
        worktreeTarget === null ? true : !isJsonValueEqual(worktreeTarget, merged.catalog);
      statsList.push(merged.stats);
      catalogs += 1;
      conflicts.push(...merged.conflicts);
      if (changed) {
        changedFiles.push(relPath);
        if (options.write) {
          writePlan.push({
            absPath: path.join(repoRoot, relPath),
            relPath,
            serialized: formatCatalogJson(merged.catalog),
          });
        }
      }
    }
  }

  for (const item of writePlan) {
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(item.absPath), { recursive: true });
      yield* fs.writeFileString(item.absPath, item.serialized);
    }).pipe(Effect.mapError(toMergeInputError(item.relPath)));
    writtenFiles.push(item.relPath);
  }

  return {
    mode: "merge" as const,
    write: options.write,
    prefer: options.prefer,
    base: options.base,
    ours: options.ours,
    theirs: options.theirs,
    pruneActiveKeys: options.pruneActiveKeys,
    catalogs,
    changedFiles,
    writtenFiles,
    totals: sumStats(statsList),
    conflicts,
  } satisfies MergeRunReport;
});

const isSourceFile = (relPath: string): boolean =>
  (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) &&
  !relPath.includes(".test.") &&
  !relPath.endsWith(".d.ts");

const diffPathsByFilter = Effect.fn("i18nMerge.diffPathsByFilter")(function* (
  repoRoot: string,
  baseRef: string,
  oursRef: string,
  filter: "A" | "M",
  relDir: string,
) {
  const args = ["diff", "--name-only", "-z", `--diff-filter=${filter}`, baseRef];
  if (oursRef !== "worktree") args.push(oursRef);
  args.push("--", relDir);
  const res = yield* gitExec(repoRoot, args);
  return res.code === 0
    ? res.stdout
        .split("\0")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
});

const readSourceAt = Effect.fn("i18nMerge.readSourceAt")(function* (
  repoRoot: string,
  ref: string,
  relPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (ref === "worktree") {
    const absPath = path.join(repoRoot, relPath);
    return (yield* fs.exists(absPath)) ? yield* fs.readFileString(absPath) : null;
  }
  const res = yield* gitExec(repoRoot, ["show", `${ref}:${relPath}`]);
  return res.code === 0 ? res.stdout : null;
});

const readSourceContents = Effect.fn("i18nMerge.readSourceContents")(function* (
  repoRoot: string,
  ref: string,
  paths: ReadonlyArray<string>,
) {
  const pairs = yield* Effect.forEach(
    paths,
    (relPath) =>
      readSourceAt(repoRoot, ref, relPath).pipe(
        Effect.map((content) => (content !== null ? ([relPath, content] as const) : null)),
      ),
    { concurrency: GIT_CONCURRENCY },
  );
  return Object.fromEntries(
    pairs.filter((pair): pair is readonly [string, string] => pair !== null),
  );
});

export const runMixedKeyProgram = Effect.fn("i18nMerge.runMixedKeyProgram")(function* (
  repoRoot: string,
  baseRef: string,
  oursRef: string,
  apps: ReadonlyArray<SupportedApp>,
) {
  for (const ref of [baseRef, oursRef]) {
    if (!(yield* verifyGitRef(repoRoot, ref))) {
      return yield* new MergeInputError({ message: `Invalid git ref for report: ${ref}` });
    }
  }

  const reports: Array<MixedKeyAppReport> = [];
  for (const app of apps) {
    const relSrc = `apps/${app}/src`;
    const enRelPath = `apps/${app}/${TRANSLATIONS_REL_DIR}/en.json`;
    const [addedPaths, modifiedPaths] = yield* Effect.all([
      diffPathsByFilter(repoRoot, baseRef, oursRef, "A", relSrc),
      diffPathsByFilter(repoRoot, baseRef, oursRef, "M", relSrc),
    ]);
    const forkOnlyPaths = Array.from(new Set(addedPaths.filter(isSourceFile))).sort(
      compareCodeUnits,
    );
    const mixedPaths = Array.from(new Set(modifiedPaths.filter(isSourceFile))).sort(
      compareCodeUnits,
    );

    const [baseEnRaw, oursEnRaw] = yield* Effect.all([
      readCatalogAt(repoRoot, baseRef, enRelPath),
      readCatalogAt(repoRoot, oursRef, enRelPath),
    ]);
    const addedEnValues: Record<string, JsonValue> = {};
    for (const key of Object.keys(oursEnRaw).sort(compareCodeUnits)) {
      if (!Object.hasOwn(baseEnRaw, key)) addedEnValues[key] = oursEnRaw[key]!;
    }

    const forkOnlySources = yield* readSourceContents(repoRoot, oursRef, forkOnlyPaths);
    const mixedSources = yield* readSourceContents(repoRoot, oursRef, mixedPaths);
    const attribution = attributeAddedEnglishKeys({ addedEnValues, forkOnlySources, mixedSources });

    reports.push({
      app,
      newEnKeyCount: Object.keys(addedEnValues).length,
      forkOnly: {
        keyCount: attribution.forkOnlyKeys.length,
        keys: attribution.forkOnlyKeys,
        files: forkOnlyPaths,
      },
      mixed: {
        keyCount: attribution.mixedKeys.length,
        keys: attribution.mixedKeys,
        files: mixedPaths,
      },
      unmatched: {
        keyCount: attribution.unmatchedKeys.length,
        keys: attribution.unmatchedKeys,
      },
    });
  }
  return {
    mode: "report-mixed-keys" as const,
    base: baseRef,
    ours: oursRef,
    apps: reports,
  } satisfies MixedKeyReport;
});

export function parseAppsFlag(raw: string): ReadonlyArray<SupportedApp> {
  const names = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const invalid = names.filter((name) => !SUPPORTED_APPS.includes(name as SupportedApp));
  if (names.length === 0 || invalid.length > 0) {
    throw new Error(
      `Invalid --apps value "${raw}". Supported apps: ${SUPPORTED_APPS.join(", ")} (comma-separated).`,
    );
  }
  return Array.from(new Set(names as Array<SupportedApp>));
}

function previewValue(value: JsonValue | null): string {
  if (value === null) return "<absent-or-null>";
  const json = JSON.stringify(value);
  return json.length > PREVIEW_MAX_CHARS ? `${json.slice(0, PREVIEW_MAX_CHARS)}…` : json;
}

function formatMergeText(report: MergeRunReport): ReadonlyArray<string> {
  const lines: Array<string> = [
    `i18n-merge-upstream: ${report.write ? "WRITE" : "DRY-RUN (pass --write to apply)"} base=${report.base} ours=${report.ours} theirs=${report.theirs} prefer=${report.prefer} prune=${report.pruneActiveKeys}`,
    `catalogs=${report.catalogs} changedFiles=${report.changedFiles.length} writtenFiles=${report.writtenFiles.length}`,
    `totals: inherited=${report.totals.inherited} forkOnly=${report.totals.forkOnly} removed=${report.totals.removed} converged=${report.totals.converged} conflicts=${report.totals.conflicts} pruned=${report.totals.pruned}`,
  ];
  for (const file of report.changedFiles) lines.push(`  changed: ${file}`);
  for (const conflict of report.conflicts) {
    lines.push(
      `  CONFLICT [${conflict.kind}] ${conflict.file} key=${conflict.key} resolvedWith=${conflict.resolvedWith}`,
    );
    lines.push(
      `      base=${previewValue(conflict.base)} ours=${previewValue(conflict.ours)} theirs=${previewValue(conflict.theirs)}`,
    );
  }
  if (report.conflicts.length > 0) {
    lines.push(
      `WARNING: ${report.conflicts.length} conflict(s) kept --prefer ${report.prefer}; review the list above or rerun with --prefer theirs.`,
    );
  }
  return lines;
}

function formatMixedKeyText(report: MixedKeyReport): ReadonlyArray<string> {
  const lines: Array<string> = [
    `i18n-merge-upstream mixed-key report: base=${report.base} ours=${report.ours}`,
  ];
  for (const app of report.apps) {
    lines.push(
      `${app.app}: newEnKeys=${app.newEnKeyCount} forkOnlyKeys=${app.forkOnly.keyCount} (in ${app.forkOnly.files.length} fork-only files) mixedKeys=${app.mixed.keyCount} (in ${app.mixed.files.length} modified upstream files) unmatchedKeys=${app.unmatched.keyCount}`,
    );
    for (const file of app.mixed.files) lines.push(`  mixed file: ${file}`);
  }
  return lines;
}

export type MergeFlags = {
  readonly base?: string | undefined;
  readonly theirs?: string | undefined;
  readonly ours: string;
  readonly apps: string;
  readonly write: boolean;
  readonly prefer: MergePrefer;
  readonly pruneActiveKeys: boolean;
  readonly reportMixedKeys: boolean;
  readonly json: boolean;
};

export const runMergeCommandEffect = Effect.fn("i18nMerge.runMergeCommand")(function* (
  repoRoot: string,
  flags: MergeFlags,
) {
  const printError = (message: string) => Console.error(message);
  const appsResult = yield* Effect.try({
    try: () => parseAppsFlag(flags.apps),
    catch: (cause) =>
      new MergeInputError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  }).pipe(
    Effect.asSome,
    Effect.catchTags({
      MergeInputError: (err) =>
        printError(err.message).pipe(Effect.as(Option.none<ReadonlyArray<SupportedApp>>())),
    }),
  );
  if (Option.isNone(appsResult)) {
    process.exitCode = 2;
    return;
  }
  const apps = appsResult.value;

  if (flags.reportMixedKeys) {
    const report = yield* runMixedKeyProgram(
      repoRoot,
      flags.base ?? DEFAULT_MIXED_BASE_REF,
      flags.ours,
      apps,
    ).pipe(
      Effect.catchTags({
        MergeInputError: (err) =>
          printError(`Mixed-key report failed: ${err.message}`).pipe(Effect.as(null)),
      }),
    );
    if (report === null) {
      process.exitCode = 2;
      return;
    }
    if (flags.json) yield* Console.log(toPrettyJson(report));
    else for (const line of formatMixedKeyText(report)) yield* Console.log(line);
    return;
  }

  if (flags.base === undefined || flags.theirs === undefined) {
    yield* printError("Merge mode requires --base <ref> and --theirs <ref>. Use --help for usage.");
    process.exitCode = 2;
    return;
  }

  const report = yield* runMergeProgram(repoRoot, {
    base: flags.base,
    theirs: flags.theirs,
    ours: flags.ours,
    apps,
    write: flags.write,
    prefer: flags.prefer,
    pruneActiveKeys: flags.pruneActiveKeys,
  }).pipe(
    Effect.catchTags({
      MergeInputError: (err) => printError(`Merge failed: ${err.message}`).pipe(Effect.as(null)),
    }),
  );
  if (report === null) {
    process.exitCode = 2;
    return;
  }

  if (flags.json) yield* Console.log(toPrettyJson(report));
  else for (const line of formatMergeText(report)) yield* Console.log(line);
  if (report.conflicts.length > 0) process.exitCode = 1;
});

const optionalStringFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);
const booleanFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));

export const i18nMergeUpstreamCommand = Command.make(
  "i18n-merge-upstream",
  {
    base: optionalStringFlag(
      "base",
      "Merge base git ref (defaults to origin/main in report mode).",
    ),
    theirs: optionalStringFlag(
      "theirs",
      "Upstream git ref to merge from (required in merge mode).",
    ),
    ours: Flag.String("ours").pipe(
      Flag.withDescription('Fork ref or "worktree" (default: worktree).'),
      Flag.withDefault("worktree"),
    ),
    apps: Flag.String("apps").pipe(
      Flag.withDescription("Comma-separated apps to process: web,mobile,desktop."),
      Flag.withDefault("web,mobile,desktop"),
    ),
    write: booleanFlag("write", "Write merged catalogs to the working tree (default is dry-run)."),
    prefer: Flag.Literals("prefer", ["ours", "theirs"] as const).pipe(
      Flag.withDescription("Side to keep on conflicting values (default: ours)."),
      Flag.withDefault("ours"),
    ),
    pruneActiveKeys: booleanFlag(
      "prune-active-keys",
      "Drop non-en keys absent from merged en.json.",
    ),
    reportMixedKeys: booleanFlag(
      "report-mixed-keys",
      "Report new keys in fork-only vs mixed files.",
    ),
    json: booleanFlag("json", "Output structured JSON to stdout."),
  },
  (flags) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      yield* runMergeCommandEffect(repoRoot, {
        base: Option.getOrUndefined(flags.base),
        theirs: Option.getOrUndefined(flags.theirs),
        ours: flags.ours,
        apps: flags.apps,
        write: flags.write,
        prefer: flags.prefer,
        pruneActiveKeys: flags.pruneActiveKeys,
        reportMixedKeys: flags.reportMixedKeys,
        json: flags.json,
      });
    }),
).pipe(Command.withDescription("Deterministically three-way merge GT translation JSON catalogs."));

if (import.meta.main) {
  Command.run(i18nMergeUpstreamCommand, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
