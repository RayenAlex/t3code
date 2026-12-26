#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const CONFLICT_CATEGORIES = [
  "i18n",
  "tests",
  "budgets-allowlists",
  "migrations",
  "workflows",
  "providers",
  "orchestration",
  "web-mobile-ui",
  "other",
] as const;

export type ConflictCategory = (typeof CONFLICT_CATEGORIES)[number];

export interface CategoryStat {
  readonly count: number;
  readonly share: number;
}

export interface ConflictSummary {
  readonly total: number;
  readonly files: ReadonlyArray<string>;
  readonly categories: Record<ConflictCategory, CategoryStat>;
}

export interface DivergenceSummary {
  readonly total: number;
  readonly added: number;
  readonly modified: number;
  readonly renamed: number;
  readonly categories: Record<ConflictCategory, CategoryStat>;
}

export interface MergeHistoryEntry {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly firstParent: string;
  readonly secondParent: string;
  readonly conflictCount: number;
  readonly conflictFiles: ReadonlyArray<string>;
  readonly remergeChangedCount: number;
  readonly categories: Record<ConflictCategory, CategoryStat>;
  readonly nestedMerge: boolean;
  readonly innerConflictCount: number | null;
  readonly innerConflictFiles: ReadonlyArray<string> | null;
  readonly innerRemergeChangedCount: number | null;
}

export interface RadarReport {
  readonly upstream: string;
  readonly head: string;
  readonly upstreamSha: string;
  readonly headSha: string;
  readonly mergeBase: string;
  readonly divergence: DivergenceSummary;
  readonly forecast: ConflictSummary & { readonly clean: boolean };
  readonly history: {
    readonly requested: number;
    readonly totalConflicts: number;
    readonly nestedMergeCount: number;
    readonly categories: Record<ConflictCategory, CategoryStat>;
    readonly merges: ReadonlyArray<MergeHistoryEntry>;
  };
}

export interface RadarOptions {
  readonly upstream: string;
  readonly head: string;
  readonly history: number;
  readonly json: boolean;
  readonly help: boolean;
}

export type RadarArgsResult =
  | { readonly ok: true; readonly options: RadarOptions }
  | { readonly ok: false; readonly error: string };

export const HELP_TEXT = [
  "Usage: node scripts/upstream-conflict-radar.ts [--upstream <ref>] [--head <ref>] [--history <n>] [--json]",
  "",
  "Read-only upstream merge conflict radar (no worktree, index, or ref changes).",
  "  --upstream <ref>  upstream target ref (default: origin/main)",
  "  --head <ref>      local branch ref (default: HEAD)",
  "  --history <n>     replay conflicts of the latest n first-parent merges (default: 6; 0 disables)",
  "  --json            print structured JSON",
  "  -h, --help        show this help",
  "",
  "Categories by priority: i18n, tests, budgets-allowlists, migrations, workflows, providers, orchestration, web-mobile-ui, other.",
].join("\n");

export const parseRadarArgs = (argv: ReadonlyArray<string>): RadarArgsResult => {
  const state = { upstream: "origin/main", head: "HEAD", history: 6, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      state.json = true;
    } else if (arg === "-h" || arg === "--help") {
      state.help = true;
    } else if (arg === "--upstream" || arg === "--head" || arg === "--history") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, error: `${arg} requires a value` };
      }
      i += 1;
      if (arg === "--upstream") state.upstream = next;
      else if (arg === "--head") state.head = next;
      else {
        if (!/^\d+$/u.test(next)) {
          return { ok: false, error: `--history expects a non-negative integer, got: ${next}` };
        }
        state.history = Number(next);
      }
    } else {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  return { ok: true, options: state };
};

export const categorizeConflictPath = (filePath: string): ConflictCategory => {
  const lower = filePath.toLowerCase();
  if (lower.includes("i18n") || /\/translations\/[^/]+\.json$/u.test(filePath)) return "i18n";
  if (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(filePath) ||
    /\/(?:__tests__|tests?)\//u.test(filePath)
  ) {
    return "tests";
  }
  if (lower.includes("budget") || lower.includes("allowlist") || lower.includes("allow-list")) {
    return "budgets-allowlists";
  }
  if (/(^|\/)Migrations(?:\/|\.ts$)/u.test(filePath) || lower.includes("/migrations/")) {
    return "migrations";
  }
  if (lower.includes("workflow")) return "workflows";
  if (lower.includes("provider")) return "providers";
  if (lower.includes("orchestration") || lower.includes("orchestrator")) return "orchestration";
  if (/^apps\/(?:web|mobile|mobile-nitro)\//u.test(filePath)) return "web-mobile-ui";
  return "other";
};

const emptyCategoryCounts = (): Record<ConflictCategory, number> => ({
  i18n: 0,
  tests: 0,
  "budgets-allowlists": 0,
  migrations: 0,
  workflows: 0,
  providers: 0,
  orchestration: 0,
  "web-mobile-ui": 0,
  other: 0,
});

export const categoryStats = (
  paths: ReadonlyArray<string>,
): Record<ConflictCategory, CategoryStat> => {
  const counts = emptyCategoryCounts();
  for (const path of paths) {
    counts[categorizeConflictPath(path)] += 1;
  }
  const total = paths.length;
  return Object.fromEntries(
    CONFLICT_CATEGORIES.map((category) => [
      category,
      {
        count: counts[category],
        share: total === 0 ? 0 : Math.round((counts[category]! / total) * 10_000) / 10_000,
      },
    ]),
  ) as Record<ConflictCategory, CategoryStat>;
};

const uniqueSorted = (values: ReadonlyArray<string>): string[] =>
  [...new Set(values.filter((value) => value.length > 0))].toSorted();

export const parseNullSeparatedPaths = (stdout: string): string[] =>
  uniqueSorted(stdout.split("\0").filter((entry) => entry.length > 0));

export type MergeTreeOutcome =
  | { readonly ok: true; readonly treeOid: string; readonly conflictedFiles: string[] }
  | { readonly ok: false; readonly error: string };

const TREE_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export const parseMergeTreeZ = (
  stdout: string,
): { readonly treeOid: string | null; readonly conflictedFiles: string[] } => {
  const [first = "", ...rest] = stdout.split("\0");
  return {
    treeOid: TREE_OID_PATTERN.test(first) ? first : null,
    conflictedFiles: uniqueSorted(rest),
  };
};

export const parseMergeTreeOutput = (result: {
  readonly status: number;
  readonly stdout: string;
  readonly stderr?: string;
}): MergeTreeOutcome => {
  if (result.status !== 0 && result.status !== 1) {
    return {
      ok: false,
      error: `git merge-tree failed (${result.status}): ${(result.stderr ?? "").trim()}`,
    };
  }
  const parsed = parseMergeTreeZ(result.stdout);
  if (parsed.treeOid === null) {
    return {
      ok: false,
      error: `git merge-tree exited ${result.status} without a valid tree OID on stdout`,
    };
  }
  if (result.status === 0 && parsed.conflictedFiles.length > 0) {
    return {
      ok: false,
      error: `git merge-tree exited 0 but listed ${parsed.conflictedFiles.length} conflicted paths`,
    };
  }
  if (result.status === 1 && parsed.conflictedFiles.length === 0) {
    return {
      ok: false,
      error: "git merge-tree exited 1 without any conflicted paths",
    };
  }
  return { ok: true, treeOid: parsed.treeOid, conflictedFiles: parsed.conflictedFiles };
};

export const parseNameStatusZ = (
  stdout: string,
): {
  readonly added: number;
  readonly modified: number;
  readonly renamed: number;
  readonly paths: string[];
} => {
  const tokens = stdout.split("\0");
  const records: Array<{ kind: string; path: string }> = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index] ?? "";
    const kind = status[0] ?? "";
    if (kind === "R") {
      const nextPath = tokens[index + 2];
      if (nextPath) records.push({ kind, path: nextPath });
      index += 3;
      continue;
    }
    const filePath = tokens[index + 1];
    if ((kind === "A" || kind === "M") && filePath) {
      records.push({ kind, path: filePath });
    }
    index += 2;
  }
  return {
    added: records.filter((record) => record.kind === "A").length,
    modified: records.filter((record) => record.kind === "M").length,
    renamed: records.filter((record) => record.kind === "R").length,
    paths: uniqueSorted(records.map((record) => record.path)),
  };
};

export const parseMergeLog = (
  stdout: string,
): ReadonlyArray<{ sha: string; parents: ReadonlyArray<string>; subject: string }> =>
  stdout
    .split("\x1e")
    .map((record) => record.trim())
    .filter((record) => record.length > 0)
    .flatMap((record) => {
      const [sha, parentList = "", subject = ""] = record.split("\x1f");
      const parents = parentList.split(" ").filter((parent) => parent.length > 0);
      return sha && parents.length >= 2 ? [{ sha, parents, subject }] : [];
    });

export const isNestedUpstreamMerge = (
  secondParentParents: ReadonlyArray<string>,
  secondParentCommitsNotInFirst: number,
): boolean => secondParentParents.length >= 2 && secondParentCommitsNotInFirst > 0;

const summarizeConflicts = (files: ReadonlyArray<string>): ConflictSummary => ({
  total: files.length,
  files: uniqueSorted(files),
  categories: categoryStats(files),
});

const formatCategoryLine = (stats: Record<ConflictCategory, CategoryStat>): string => {
  const nonZero = CONFLICT_CATEGORIES.filter((category) => stats[category].count > 0).map(
    (category) =>
      `${category}: ${stats[category].count} (${(stats[category].share * 100).toFixed(1)}%)`,
  );
  return nonZero.length > 0 ? nonZero.join(", ") : "none";
};

export const formatRadarReport = (report: RadarReport): string => {
  const forecastGroupLines = CONFLICT_CATEGORIES.flatMap((category) =>
    report.forecast.files
      .filter((file) => categorizeConflictPath(file) === category)
      .map((file) => `    - [${category}] ${file}`),
  );
  const mergeLines = report.history.merges.flatMap((merge) => [
    `  - ${merge.shortSha} ${merge.subject}: ${merge.conflictCount} conflicts (remerge changed: ${merge.remergeChangedCount})${merge.nestedMerge ? ` [nestedMerge: inner ${merge.innerConflictCount ?? 0} conflicts, inner remerge changed: ${merge.innerRemergeChangedCount ?? 0}]` : ""}`,
    `      ${formatCategoryLine(merge.categories)}`,
  ]);
  return [
    `Upstream conflict radar: ${report.head} -> ${report.upstream}`,
    `  head=${report.headSha.slice(0, 12)} upstream=${report.upstreamSha.slice(0, 12)} merge-base=${report.mergeBase.slice(0, 12)}`,
    "",
    `Divergence (${report.mergeBase.slice(0, 12)}..${report.head}): ${report.divergence.total} files (A:${report.divergence.added} M:${report.divergence.modified} R:${report.divergence.renamed})`,
    `  categories: ${formatCategoryLine(report.divergence.categories)}`,
    "",
    `Forecast merge conflicts: ${report.forecast.total} files${report.forecast.clean ? " (clean)" : ""}`,
    `  categories: ${formatCategoryLine(report.forecast.categories)}`,
    ...forecastGroupLines,
    "",
    `History replay (last ${report.history.merges.length} of requested ${report.history.requested} first-parent merges):`,
    `  total conflicts: ${report.history.totalConflicts}, nested merges: ${report.history.nestedMergeCount}`,
    `  aggregate categories: ${formatCategoryLine(report.history.categories)}`,
    ...mergeLines,
  ].join("\n");
};

interface GitResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runGit = Effect.fn("conflictRadar.runGit")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd: repoRoot }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(proc.stdout)),
          Stream.mkString(Stream.decodeText(proc.stderr)),
          proc.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { status: exitCode, stdout, stderr };
    }),
  ).pipe(
    Effect.orElseSucceed(
      () => ({ status: 1, stdout: "", stderr: "failed to spawn git" }) as GitResult,
    ),
  );
});

type GitOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly error: string };

const gitOk = Effect.fn("conflictRadar.gitOk")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
): Effect.fn.Return<GitOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* runGit(repoRoot, args);
  return result.status === 0
    ? { ok: true, stdout: result.stdout }
    : {
        ok: false,
        error: `git ${args.join(" ")} failed (${result.status}): ${result.stderr.trim()}`,
      };
});

const toPrettyJson = (value: unknown): string => JSON.stringify(value, null, 2);

const runMergeTreeConflicts = Effect.fn("conflictRadar.runMergeTreeConflicts")(function* (
  repoRoot: string,
  left: string,
  right: string,
): Effect.fn.Return<MergeTreeOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* runGit(repoRoot, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "-z",
    "--no-messages",
    left,
    right,
  ]);
  return parseMergeTreeOutput(result);
});

const listRemergeFiles = Effect.fn("conflictRadar.listRemergeFiles")(function* (
  repoRoot: string,
  sha: string,
): Effect.fn.Return<
  string[] | { readonly error: string },
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const remerge = yield* gitOk(repoRoot, [
    "show",
    "--remerge-diff",
    "--name-only",
    "-z",
    "--format=",
    sha,
  ]);
  return remerge.ok ? parseNullSeparatedPaths(remerge.stdout) : { error: remerge.error };
});

type MergeEntryOutcome =
  | { readonly ok: true; readonly entry: MergeHistoryEntry }
  | { readonly ok: false; readonly error: string };

const analyzeMergeEntry = Effect.fn("conflictRadar.analyzeMergeEntry")(function* (
  repoRoot: string,
  merge: { sha: string; parents: ReadonlyArray<string>; subject: string },
): Effect.fn.Return<MergeEntryOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const firstParent = merge.parents[0]!;
  const secondParent = merge.parents[1]!;
  const outerTree = yield* runMergeTreeConflicts(repoRoot, firstParent, secondParent);
  if (!outerTree.ok) return { ok: false, error: outerTree.error };
  const remergeFiles = yield* listRemergeFiles(repoRoot, merge.sha);
  if (!Array.isArray(remergeFiles)) return { ok: false, error: remergeFiles.error };
  const conflictFiles = outerTree.conflictedFiles;

  const secondParentsRaw = yield* gitOk(repoRoot, [
    "rev-list",
    "--parents",
    "-n",
    "1",
    secondParent,
  ]);
  if (!secondParentsRaw.ok) return secondParentsRaw;
  const trimmedParents = secondParentsRaw.stdout.trim();
  const secondParentParents = trimmedParents === "" ? [] : trimmedParents.split(/\s+/u).slice(1);

  let nestedMerge = false;
  let innerConflictFiles: ReadonlyArray<string> | null = null;
  let innerRemergeChangedCount: number | null = null;
  if (secondParentParents.length >= 2) {
    const incoming = yield* gitOk(repoRoot, [
      "rev-list",
      "--count",
      secondParent,
      "--not",
      firstParent,
    ]);
    if (!incoming.ok) return incoming;
    nestedMerge = isNestedUpstreamMerge(secondParentParents, Number(incoming.stdout.trim()) || 0);
    if (nestedMerge) {
      const innerTree = yield* runMergeTreeConflicts(
        repoRoot,
        secondParentParents[0]!,
        secondParentParents[1]!,
      );
      if (!innerTree.ok) return { ok: false, error: innerTree.error };
      innerConflictFiles = innerTree.conflictedFiles;
      const innerRemerge = yield* listRemergeFiles(repoRoot, secondParent);
      if (!Array.isArray(innerRemerge)) return { ok: false, error: innerRemerge.error };
      innerRemergeChangedCount = innerRemerge.length;
    }
  }

  return {
    ok: true,
    entry: {
      sha: merge.sha,
      shortSha: merge.sha.slice(0, 12),
      subject: merge.subject,
      firstParent,
      secondParent,
      conflictCount: conflictFiles.length,
      conflictFiles,
      remergeChangedCount: remergeFiles.length,
      categories: categoryStats(conflictFiles),
      nestedMerge,
      innerConflictCount: innerConflictFiles === null ? null : innerConflictFiles.length,
      innerConflictFiles,
      innerRemergeChangedCount,
    },
  };
});

type RadarReportOutcome =
  | { readonly ok: true; readonly report: RadarReport }
  | { readonly ok: false; readonly error: string };

const buildRadarReport = Effect.fn("conflictRadar.buildRadarReport")(function* (
  repoRoot: string,
  options: RadarOptions,
): Effect.fn.Return<RadarReportOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const headShaRes = yield* gitOk(repoRoot, ["rev-parse", options.head]);
  if (!headShaRes.ok) return headShaRes;
  const upstreamShaRes = yield* gitOk(repoRoot, ["rev-parse", options.upstream]);
  if (!upstreamShaRes.ok) return upstreamShaRes;
  const mergeBaseRes = yield* gitOk(repoRoot, ["merge-base", options.head, options.upstream]);
  if (!mergeBaseRes.ok) return mergeBaseRes;
  const headSha = headShaRes.stdout.trim();
  const upstreamSha = upstreamShaRes.stdout.trim();
  const mergeBase = mergeBaseRes.stdout.trim();

  const diffRes = yield* gitOk(repoRoot, [
    "diff",
    "--name-status",
    "-M",
    "-z",
    mergeBase,
    options.head,
  ]);
  if (!diffRes.ok) return diffRes;
  const diff = parseNameStatusZ(diffRes.stdout);

  const mergeTree = yield* runMergeTreeConflicts(repoRoot, options.head, options.upstream);
  if (!mergeTree.ok) return { ok: false, error: mergeTree.error };
  const forecast = summarizeConflicts(mergeTree.conflictedFiles);

  const mergesRes: GitOutcome =
    options.history > 0
      ? yield* gitOk(repoRoot, [
          "log",
          "--merges",
          "--first-parent",
          "-n",
          String(options.history),
          "--format=%H%x1f%P%x1f%s%x1e",
          options.head,
        ])
      : { ok: true, stdout: "" };
  if (!mergesRes.ok) return mergesRes;
  const mergesRaw = yield* Effect.forEach(
    parseMergeLog(mergesRes.stdout),
    (merge) => analyzeMergeEntry(repoRoot, merge),
    { concurrency: 1 },
  );
  const failedMerge = mergesRaw.filter(
    (result): result is { readonly ok: false; readonly error: string } => !result.ok,
  )[0];
  if (failedMerge) return failedMerge;
  const entries = mergesRaw.flatMap((result) => (result.ok ? [result.entry] : []));
  const allHistoryConflicts = entries.flatMap((entry) => entry.conflictFiles);

  const report: RadarReport = {
    upstream: options.upstream,
    head: options.head,
    upstreamSha,
    headSha,
    mergeBase,
    divergence: {
      total: diff.paths.length,
      added: diff.added,
      modified: diff.modified,
      renamed: diff.renamed,
      categories: categoryStats(diff.paths),
    },
    forecast: { ...forecast, clean: forecast.total === 0 },
    history: {
      requested: options.history,
      totalConflicts: allHistoryConflicts.length,
      nestedMergeCount: entries.filter((entry) => entry.nestedMerge).length,
      categories: categoryStats(allHistoryConflicts),
      merges: entries,
    },
  };
  return { ok: true, report };
});

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const parsed = parseRadarArgs(process.argv.slice(2));
  if (!parsed.ok) {
    yield* Console.error(parsed.error);
    yield* Console.error(HELP_TEXT);
    process.exitCode = 1;
    return;
  }
  if (parsed.options.help) {
    yield* Console.log(HELP_TEXT);
    return;
  }
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const result = yield* buildRadarReport(repoRoot, parsed.options);
  if (!result.ok) {
    yield* Console.error(result.error);
    process.exitCode = 1;
    return;
  }
  yield* Console.log(
    parsed.options.json ? toPrettyJson(result.report) : formatRadarReport(result.report),
  );
});

if (import.meta.main) {
  program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
