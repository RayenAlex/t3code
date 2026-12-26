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
  readonly plan?: boolean | undefined;
  readonly worktreeConflicts?: boolean | undefined;
}

export const DEFAULT_UPSTREAM = "origin/main";
export const DEFAULT_HEAD = "HEAD";

export type RadarArgsResult =
  | { readonly ok: true; readonly options: RadarOptions }
  | { readonly ok: false; readonly error: string };

export const HELP_TEXT = [
  "Usage: node scripts/upstream-conflict-radar.ts [--upstream <ref>] [--head <ref>] [--history <n>] [--json] [--plan [--worktree-conflicts]]",
  "",
  "Read-only upstream merge conflict radar (no worktree, index, or ref changes).",
  "  --upstream <ref>  upstream target ref (default: origin/main)",
  "  --head <ref>      local branch ref (default: HEAD)",
  "  --history <n>     replay conflicts of the latest n first-parent merges (default: 6; 0 disables)",
  "  --json            print structured JSON",
  "  --plan            print the 4-layer merge execution plan for the forecast conflicts (no history replay)",
  "  --worktree-conflicts  plan from the active merge's unmerged entries instead of the merge-tree forecast (implies --plan)",
  "  -h, --help        show this help",
  "",
  "Categories by priority: i18n, tests, budgets-allowlists, migrations, workflows, providers, orchestration, web-mobile-ui, other.",
  "Plan layers: layer0_mechanical (no LLM) -> layer1_contracts (single lane, before layer 2) -> layer2_domains (max 3 parallel) -> layer3_gates (none skippable).",
  "Layer 0 never takes AA/UD/DU/DD/AU/UA files, and a whole-directory command is withheld once any file it would rewrite is high-risk (see hints).",
].join("\n");

export const parseRadarArgs = (argv: ReadonlyArray<string>): RadarArgsResult => {
  const state: { -readonly [K in keyof RadarOptions]: RadarOptions[K] } = {
    upstream: DEFAULT_UPSTREAM,
    head: DEFAULT_HEAD,
    history: 6,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      state.json = true;
    } else if (arg === "--plan") {
      state.plan = true;
    } else if (arg === "--worktree-conflicts") {
      state.worktreeConflicts = true;
      state.plan = true;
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

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const TEST_DIRECTORY_PATTERN = /\/(?:__tests__|tests?)\//u;

const isTestPath = (filePath: string): boolean =>
  TEST_FILE_PATTERN.test(filePath) || TEST_DIRECTORY_PATTERN.test(filePath);

export const categorizeConflictPath = (filePath: string): ConflictCategory => {
  const lower = filePath.toLowerCase();
  if (lower.includes("i18n") || /\/translations\/[^/]+\.json$/u.test(filePath)) return "i18n";
  if (isTestPath(filePath)) return "tests";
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

export const MERGE_CONFLICT_STATUSES = ["UU", "AA", "UD", "DU", "DD", "AU", "UA"] as const;

export type MergeConflictStatus = (typeof MERGE_CONFLICT_STATUSES)[number];

export const LAYER0_BUCKET_IDS = ["i18nCatalogs", "budgetJson", "migrations", "lockfile"] as const;

export type Layer0BucketId = (typeof LAYER0_BUCKET_IDS)[number];

export const LAYER2_DOMAIN_IDS = ["server", "web", "mobile"] as const;

export type Layer2DomainId = (typeof LAYER2_DOMAIN_IDS)[number];

export const MAX_PARALLEL_DOMAINS = 3;

export type RecommendedEffort = "medium" | "high";

export interface MergePlanEntry {
  readonly path: string;
  readonly status?: MergeConflictStatus | undefined;
}

export interface MergeConflictFile {
  readonly path: string;
  readonly status: MergeConflictStatus;
}

export interface MechanicalBucket {
  readonly id: Layer0BucketId;
  readonly files: ReadonlyArray<MergeConflictFile>;
  readonly recommendedCommand: string;
  readonly note?: string;
}

export interface MechanicalQuarantine {
  readonly id: Layer0BucketId;
  readonly files: ReadonlyArray<MergeConflictFile>;
}

export interface DomainBucket {
  readonly id: Layer2DomainId;
  readonly files: ReadonlyArray<MergeConflictFile>;
  readonly recommendedEffort: RecommendedEffort;
}

export interface PlanGate {
  readonly id: string;
  readonly command: string;
}

export interface HighRiskFile {
  readonly path: string;
  readonly status: MergeConflictStatus;
  readonly reason: string;
  readonly escalatedFrom: Layer0BucketId | null;
}

export interface PolicyLockFile {
  readonly path: string;
  readonly patterns: ReadonlyArray<string>;
}

export interface MergeExecutionPlan {
  readonly maxParallelDomains: number;
  readonly inputPaths: ReadonlyArray<string>;
  readonly layer0_mechanical: ReadonlyArray<MechanicalBucket>;
  readonly quarantinedBuckets: ReadonlyArray<MechanicalQuarantine>;
  readonly layer1_contracts: ReadonlyArray<MergeConflictFile>;
  readonly layer2_domains: ReadonlyArray<DomainBucket>;
  readonly layer3_gates: ReadonlyArray<PlanGate>;
  readonly highRiskFiles: ReadonlyArray<HighRiskFile>;
  readonly policyLockFiles: ReadonlyArray<PolicyLockFile>;
}

export interface MergeExecutionPlanOptions {
  readonly mergeBase?: string | undefined;
}

export interface MergePlanReport {
  readonly source: "forecast" | "worktree";
  readonly head: string;
  readonly upstream: string;
  readonly headSha: string | null;
  readonly upstreamSha: string | null;
  readonly mergeBase: string | null;
  readonly mergeActive: boolean;
  readonly hints: ReadonlyArray<string>;
  readonly plan: MergeExecutionPlan;
}

export const POLICY_LOCK_REMINDER =
  "register the reviewed commit as FORK_HYGIENE_APPROVED_POLICY_SHA before pushing, or the fork-hygiene CI policy check fails";

export const POLICY_LOCK_PATHSPECS: ReadonlyArray<string> = [
  ".github/workflows/fork-hygiene.yml",
  ":(glob)vite.config.*",
  ":(glob)vitest.config.*",
  ":(glob)**/.oxlintrc*",
  ":(glob)**/.oxlintignore",
  ":(glob)**/.eslintignore",
  ":(glob)**/.gitattributes",
  ":(glob)**/.gitignore",
  ":(glob)**/package.json",
  ":(glob)**/.npmrc",
  ":(glob)**/*pnpmfile.*",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "patches/",
  "vite-plus-plugins/",
  "oxlint-plugin-t3code/",
  "infra/task-cache/",
  ".task-cache.json",
  "packages/shared/src/HostProcess.ts",
  "packages/shared/src/testing/",
  "scripts/lib/",
  "scripts/check-fork-hygiene.ts",
  "scripts/check-fork-hygiene.test.ts",
  "scripts/fork-hygiene-core.ts",
  "scripts/fork-hygiene-policy.sh",
  "scripts/fork-release-windows.sh",
  "scripts/fork-release-windows.test.py",
];

const DEFAULT_CONFLICT_STATUS: MergeConflictStatus = "UU";
const MERGE_BASE_PLACEHOLDER = "<mergeBase>";
const AGENT_CONTEXT_BUDGET_TEST = "apps/server/src/provider/AgentContextBudget.test.ts";
const GLOB_MAGIC = ":(glob)";

export const MECHANICAL_FORBIDDEN_STATUSES: ReadonlySet<MergeConflictStatus> =
  new Set<MergeConflictStatus>(["UD", "DU", "DD", "AU", "UA"]);

const HIGH_RISK_REASONS: Record<MergeConflictStatus, string | null> = {
  UU: null,
  AA: "added by both sides with different content",
  UD: "deleted by theirs (upstream) and modified by ours (HEAD)",
  DU: "deleted by ours (HEAD) and modified by theirs (upstream)",
  DD: "deleted by both sides",
  AU: "added by ours (HEAD) in an asymmetric conflict",
  UA: "added by theirs (upstream) in an asymmetric conflict",
};

const HIGH_EFFORT_MARKERS: ReadonlyArray<string> = [
  "orchestration-v2/",
  "safeData/",
  "antigravityExternal/",
  "projectMemory/",
  "persistence/",
  "ProviderSettings",
  "ProviderInstance",
  "useComposerSend",
];

interface MechanicalRule {
  readonly id: Layer0BucketId;
  readonly scope: "file" | "group";
  readonly pattern: RegExp;
  readonly command: (mergeBase: string) => string;
  readonly note?: string;
}

const LAYER0_RULES: ReadonlyArray<MechanicalRule> = [
  {
    id: "i18nCatalogs",
    scope: "group",
    pattern: /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/u,
    command: (mergeBase) =>
      `node scripts/i18n-merge-upstream.ts --base ${mergeBase} --ours HEAD --theirs MERGE_HEAD --write`,
  },
  {
    id: "budgetJson",
    scope: "file",
    pattern: /^apps\/server\/src\/provider\/agentContextBudget\.json$/u,
    command: () => "git checkout --theirs -- apps/server/src/provider/agentContextBudget.json",
  },
  {
    id: "migrations",
    scope: "group",
    pattern: /^apps\/server\/src\/persistence\/Migrations\/[^/]+\.ts$/u,
    command: () => "node scripts/migrations-shift-upstream.ts --write",
  },
  {
    id: "lockfile",
    scope: "file",
    pattern: /^pnpm-lock\.yaml$/u,
    command: () => "vp i",
    note: "align workspace dependency versions across package.json files first, then run once for the whole workspace",
  },
];

const DOMAIN_APP_PATTERN = /^apps\/(?:server|web|mobile-nitro|mobile|desktop|marketing)\//u;

const comparePaths = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const isMergeConflictStatus = (value: string): value is MergeConflictStatus =>
  (MERGE_CONFLICT_STATUSES as ReadonlyArray<string>).includes(value);

const isContractsPath = (path: string): boolean =>
  path.startsWith("packages/") || !DOMAIN_APP_PATTERN.test(path);

const domainOf = (path: string): Layer2DomainId => {
  if (path.startsWith("apps/server/")) return "server";
  if (path.startsWith("apps/web/")) return "web";
  return "mobile";
};

const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

interface PolicyLockMatcher {
  readonly pattern: string;
  readonly matches: (path: string) => boolean;
}

const compilePathspec = (pathspec: string): PolicyLockMatcher => {
  if (!pathspec.startsWith(GLOB_MAGIC)) {
    const matches: PolicyLockMatcher["matches"] = pathspec.endsWith("/")
      ? (path) => path.startsWith(pathspec)
      : (path) => path === pathspec || path.startsWith(`${pathspec}/`);
    return { pattern: pathspec, matches };
  }
  const glob = pathspec.slice(GLOB_MAGIC.length);
  const pattern = new RegExp(
    `^${glob
      .split("**/")
      .map((segment) => segment.split("*").map(escapeRegExp).join("[^/]*"))
      .join("(?:[\\s\\S]*/)?")}$`,
    "u",
  );
  return { pattern: glob, matches: (path) => pattern.test(path) };
};

const POLICY_LOCK_MATCHERS: ReadonlyArray<PolicyLockMatcher> =
  POLICY_LOCK_PATHSPECS.map(compilePathspec);

const listPolicyLockFiles = (paths: ReadonlyArray<string>): ReadonlyArray<PolicyLockFile> =>
  paths.flatMap((path) => {
    const patterns = POLICY_LOCK_MATCHERS.filter((matcher) => matcher.matches(path)).map(
      (matcher) => matcher.pattern,
    );
    return patterns.length > 0 ? [{ path, patterns }] : [];
  });

const SHELL_SAFE_PATTERN = /^[A-Za-z0-9_@%+=:,./-]+$/u;

const shellQuote = (value: string): string =>
  SHELL_SAFE_PATTERN.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

const buildGates = (paths: ReadonlyArray<string>): ReadonlyArray<PlanGate> => {
  const testFiles = paths.filter(
    (path) => TEST_FILE_PATTERN.test(path) && path !== AGENT_CONTEXT_BUDGET_TEST,
  );
  return [
    {
      id: "targeted-tests",
      command:
        testFiles.length > 0
          ? `vp test run ${testFiles.map(shellQuote).join(" ")}`
          : "vp test run <tests covering the resolved files>",
    },
    { id: "check", command: "vp run check" },
    { id: "i18n-check", command: "node scripts/i18n-check.ts" },
    { id: "agent-context-budget-test", command: `vp test run ${AGENT_CONTEXT_BUDGET_TEST}` },
    { id: "commit", command: "git commit" },
    { id: "fork-hygiene", command: "node scripts/check-fork-hygiene.ts" },
  ];
};

const recommendedEffortFor = (files: ReadonlyArray<MergeConflictFile>): RecommendedEffort =>
  files.some(
    (file) =>
      HIGH_RISK_REASONS[file.status] !== null ||
      HIGH_EFFORT_MARKERS.some((marker) => file.path.includes(marker)),
  )
    ? "high"
    : "medium";

const toMechanicalBucket = (
  rule: MechanicalRule,
  files: ReadonlyArray<MergeConflictFile>,
  mergeBase: string,
): MechanicalBucket =>
  rule.note === undefined
    ? { id: rule.id, files, recommendedCommand: rule.command(mergeBase) }
    : { id: rule.id, files, recommendedCommand: rule.command(mergeBase), note: rule.note };

export const assertDisjointPlan = (plan: MergeExecutionPlan): void => {
  const fail = (detail: string): never => {
    throw new Error(`Merge execution plan invariant violated: ${detail}`);
  };
  const escalated = [
    ...plan.layer1_contracts,
    ...plan.layer2_domains.flatMap((bucket) => bucket.files),
  ];
  for (const bucket of plan.layer0_mechanical) {
    const risky = bucket.files.find((file) => MECHANICAL_FORBIDDEN_STATUSES.has(file.status));
    if (risky !== undefined) {
      fail(
        `${risky.path} (${risky.status}) is a high-risk conflict status and must never enter layer0_mechanical.${bucket.id}`,
      );
    }
    const rule = LAYER0_RULES.find((candidate) => candidate.id === bucket.id);
    if (rule?.scope !== "group") continue;
    const stray = escalated.find((file) => rule.pattern.test(file.path));
    if (stray !== undefined) {
      fail(
        `${stray.path} was escalated out of the group-wide ${bucket.id} rule, so layer0_mechanical.${bucket.id} must be empty`,
      );
    }
  }
  for (const quarantine of plan.quarantinedBuckets) {
    if (plan.layer0_mechanical.some((bucket) => bucket.id === quarantine.id)) {
      fail(`layer0_mechanical.${quarantine.id} is quarantined and must be empty`);
    }
  }
  const buckets: ReadonlyArray<readonly [name: string, files: ReadonlyArray<MergeConflictFile>]> = [
    ...plan.layer0_mechanical.map(
      (bucket) => [`layer0_mechanical.${bucket.id}`, bucket.files] as const,
    ),
    ["layer1_contracts", plan.layer1_contracts] as const,
    ...plan.layer2_domains.map((bucket) => [`layer2_domains.${bucket.id}`, bucket.files] as const),
  ];
  const inputPaths = new Set(plan.inputPaths);
  const ownerOf = new Map<string, string>();
  for (const [name, files] of buckets) {
    for (const file of files) {
      if (!inputPaths.has(file.path)) {
        fail(`${file.path} is bucketed in ${name} but is not an input conflict path`);
      }
      const owner = ownerOf.get(file.path);
      if (owner !== undefined) {
        fail(`${file.path} is bucketed in both ${owner} and ${name}`);
      }
      ownerOf.set(file.path, name);
    }
  }
  const missing = plan.inputPaths.filter((path) => !ownerOf.has(path));
  if (missing.length > 0) {
    fail(`${missing.length} input conflict path(s) are in no bucket: ${missing.join(", ")}`);
  }
  if (plan.maxParallelDomains > MAX_PARALLEL_DOMAINS) {
    fail(
      `maxParallelDomains ${plan.maxParallelDomains} exceeds the hard cap of ${MAX_PARALLEL_DOMAINS}`,
    );
  }
  if (plan.layer2_domains.length > plan.maxParallelDomains) {
    fail(
      `${plan.layer2_domains.length} layer2 domain buckets exceed maxParallelDomains ${plan.maxParallelDomains}`,
    );
  }
};

export const buildMergeExecutionPlan = (
  entries: ReadonlyArray<MergePlanEntry>,
  options?: MergeExecutionPlanOptions,
): MergeExecutionPlan => {
  const statuses = new Map<string, MergeConflictStatus>();
  for (const entry of entries) {
    if (entry.path.length === 0) continue;
    const status = entry.status ?? DEFAULT_CONFLICT_STATUS;
    const previous = statuses.get(entry.path);
    if (
      previous === undefined ||
      (!MECHANICAL_FORBIDDEN_STATUSES.has(previous) && MECHANICAL_FORBIDDEN_STATUSES.has(status))
    ) {
      statuses.set(entry.path, status);
    }
  }
  const sorted = [...statuses].toSorted(([left], [right]) => comparePaths(left, right));

  const mechanical: Record<Layer0BucketId, MergeConflictFile[]> = {
    i18nCatalogs: [],
    budgetJson: [],
    migrations: [],
    lockfile: [],
  };
  const domains: Record<Layer2DomainId, MergeConflictFile[]> = { server: [], web: [], mobile: [] };
  const contracts: MergeConflictFile[] = [];
  const escalatedFrom = new Map<string, Layer0BucketId>();
  const ruleOf = new Map<string, MechanicalRule>();
  const groups = new Map<Layer0BucketId, MergeConflictFile[]>();

  for (const [path, status] of sorted) {
    const rule = LAYER0_RULES.find((candidate) => candidate.pattern.test(path));
    if (rule === undefined) continue;
    ruleOf.set(path, rule);
    if (rule.scope === "group") {
      const members = groups.get(rule.id) ?? [];
      members.push({ path, status });
      groups.set(rule.id, members);
    }
  }

  const quarantinedBuckets: ReadonlyArray<MechanicalQuarantine> = LAYER0_RULES.flatMap((rule) => {
    const files = groups.get(rule.id);
    return files !== undefined &&
      files.some((file) => MECHANICAL_FORBIDDEN_STATUSES.has(file.status))
      ? [{ id: rule.id, files }]
      : [];
  });
  const quarantined = new Set(quarantinedBuckets.map((bucket) => bucket.id));

  for (const [path, status] of sorted) {
    const rule = ruleOf.get(path);
    if (
      rule !== undefined &&
      !MECHANICAL_FORBIDDEN_STATUSES.has(status) &&
      !quarantined.has(rule.id)
    ) {
      mechanical[rule.id].push({ path, status });
      continue;
    }
    if (rule !== undefined) escalatedFrom.set(path, rule.id);
    const target = isContractsPath(path) ? contracts : domains[domainOf(path)];
    target.push({ path, status });
  }

  const mergeBase = options?.mergeBase ?? MERGE_BASE_PLACEHOLDER;
  const inputPaths = sorted.map(([path]) => path);
  const highRiskFiles = sorted.flatMap(([path, status]) => {
    const reason = HIGH_RISK_REASONS[status];
    if (reason === null) return [];
    return [{ path, status, reason, escalatedFrom: escalatedFrom.get(path) ?? null }];
  });
  const plan: MergeExecutionPlan = {
    maxParallelDomains: MAX_PARALLEL_DOMAINS,
    inputPaths,
    layer0_mechanical: LAYER0_RULES.flatMap((rule) => {
      const files = mechanical[rule.id];
      return files.length === 0 ? [] : [toMechanicalBucket(rule, files, mergeBase)];
    }),
    quarantinedBuckets,
    layer1_contracts: contracts,
    layer2_domains: LAYER2_DOMAIN_IDS.flatMap((id) => {
      const files = domains[id];
      return files.length === 0
        ? []
        : [{ id, files, recommendedEffort: recommendedEffortFor(files) }];
    }),
    layer3_gates: buildGates(inputPaths),
    highRiskFiles,
    policyLockFiles: listPolicyLockFiles(inputPaths),
  };
  assertDisjointPlan(plan);
  return plan;
};

export const parsePorcelainUnmerged = (stdout: string): ReadonlyArray<MergeConflictFile> => {
  const tokens = stdout.split("\0");
  const records: MergeConflictFile[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    const [x = "", y = ""] = token;
    const carriesOriginPath = x === "R" || x === "C" || y === "R" || y === "C";
    index += carriesOriginPath ? 2 : 1;
    const status = token.slice(0, 2);
    const path = token.slice(3);
    if (token[2] === " " && path.length > 0 && isMergeConflictStatus(status)) {
      records.push({ status, path });
    }
  }
  return records.toSorted((left, right) => comparePaths(left.path, right.path));
};

export type MergeTreeEntriesOutcome =
  | {
      readonly ok: true;
      readonly treeOid: string;
      readonly entries: ReadonlyArray<MergeConflictFile>;
    }
  | { readonly ok: false; readonly error: string };

const STAGE_ENTRY_PATTERN = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9])\t([\s\S]+)$/u;

const STAGE_SET_STATUSES: ReadonlyMap<string, MergeConflictStatus> = new Map([
  ["1,2,3", "UU"],
  ["2,3", "AA"],
  ["1,2", "UD"],
  ["1,3", "DU"],
  ["1", "DD"],
  ["2", "AU"],
  ["3", "UA"],
]);

export const parseMergeTreeStageEntries = (result: {
  readonly status: number;
  readonly stdout: string;
  readonly stderr?: string;
}): MergeTreeEntriesOutcome => {
  if (result.status !== 0 && result.status !== 1) {
    return {
      ok: false,
      error: `git merge-tree failed (${result.status}): ${(result.stderr ?? "").trim()}`,
    };
  }
  const tokens = result.stdout.split("\0");
  if (tokens.pop() !== "") {
    return { ok: false, error: "git merge-tree output is not NUL-terminated" };
  }
  if (tokens.at(-1) === "") tokens.pop();
  const [treeOid = "", ...records] = tokens;
  if (!TREE_OID_PATTERN.test(treeOid)) {
    return {
      ok: false,
      error: `git merge-tree exited ${result.status} without a valid tree OID on stdout`,
    };
  }
  if (result.status === 0 && records.length > 0) {
    return {
      ok: false,
      error: `git merge-tree exited 0 but listed ${records.length} conflicted stage entries`,
    };
  }
  if (result.status === 1 && records.length === 0) {
    return {
      ok: false,
      error: "git merge-tree exited 1 without any conflicted stage entries",
    };
  }
  const stagesByPath = new Map<string, Set<string>>();
  for (const record of records) {
    const match = STAGE_ENTRY_PATTERN.exec(record);
    if (match === null) {
      return {
        ok: false,
        error: `git merge-tree emitted a malformed conflicted-file record: ${JSON.stringify(record)}`,
      };
    }
    const stage = match[3]!;
    const path = match[4]!;
    const stages = stagesByPath.get(path) ?? new Set<string>();
    if (stages.has(stage)) {
      return { ok: false, error: `git merge-tree listed stage ${stage} twice for ${path}` };
    }
    stages.add(stage);
    stagesByPath.set(path, stages);
  }
  const entries: MergeConflictFile[] = [];
  for (const [path, stages] of stagesByPath) {
    const stageSet = [...stages].toSorted().join(",");
    const status = STAGE_SET_STATUSES.get(stageSet);
    if (status === undefined) {
      return {
        ok: false,
        error: `git merge-tree listed an unknown stage set (${stageSet}) for ${path}`,
      };
    }
    entries.push({ path, status });
  }
  return {
    ok: true,
    treeOid,
    entries: entries.toSorted((left, right) => comparePaths(left.path, right.path)),
  };
};

const abbreviateSha = (sha: string | null): string => (sha === null ? "n/a" : sha.slice(0, 12));

const fileLines = (files: ReadonlyArray<MergeConflictFile>): string[] =>
  files.map((file) => `    - ${file.status} ${file.path}`);

export const formatMergePlanReport = (report: MergePlanReport): string => {
  const { plan } = report;
  const countFiles = (buckets: ReadonlyArray<{ readonly files: ReadonlyArray<unknown> }>): number =>
    buckets.reduce((sum, bucket) => sum + bucket.files.length, 0);
  return [
    `Merge execution plan: ${report.head} -> ${report.upstream} (source: ${report.source}, merge active: ${report.mergeActive ? "yes" : "no"})`,
    `  head=${abbreviateSha(report.headSha)} upstream=${abbreviateSha(report.upstreamSha)} merge-base=${abbreviateSha(report.mergeBase)}`,
    ...report.hints.map((hint) => `  hint: ${hint}`),
    "",
    `Conflicts: ${plan.inputPaths.length} files (layer0 mechanical: ${countFiles(plan.layer0_mechanical)}, layer1 contracts: ${plan.layer1_contracts.length}, layer2 domains: ${countFiles(plan.layer2_domains)})`,
    "",
    "Layer 0 mechanical (no LLM):",
    ...plan.layer0_mechanical.flatMap((bucket) => [
      `  ${bucket.id} (${bucket.files.length}):`,
      ...fileLines(bucket.files),
      `    command: ${bucket.recommendedCommand}`,
      ...(bucket.note === undefined ? [] : [`    note: ${bucket.note}`]),
    ]),
    ...(plan.layer0_mechanical.length === 0 ? ["  none"] : []),
    "",
    `Layer 1 contracts (single lane, finish before Layer 2): ${plan.layer1_contracts.length}`,
    ...fileLines(plan.layer1_contracts),
    ...(plan.layer1_contracts.length === 0 ? ["  none"] : []),
    "",
    `Layer 2 domains (max ${plan.maxParallelDomains} parallel):`,
    ...plan.layer2_domains.flatMap((bucket) => [
      `  ${bucket.id} (${bucket.files.length}, effort: ${bucket.recommendedEffort}):`,
      ...fileLines(bucket.files),
    ]),
    ...(plan.layer2_domains.length === 0 ? ["  none"] : []),
    "",
    "Layer 3 gates (single pass, none skippable):",
    ...plan.layer3_gates.map((gate) => `  - ${gate.id}: ${gate.command}`),
    "",
    `High-risk files: ${plan.highRiskFiles.length}`,
    ...plan.highRiskFiles.map(
      (file) =>
        `  - ${file.status} ${file.path}: ${file.reason}${file.escalatedFrom === null ? "" : ` (escalated out of layer0 ${file.escalatedFrom})`}`,
    ),
    "",
    `Policy-lock files: ${plan.policyLockFiles.length}`,
    ...plan.policyLockFiles.map((file) => `  - ${file.path} (${file.patterns.join(", ")})`),
    ...(plan.policyLockFiles.length === 0 ? [] : [`  ${POLICY_LOCK_REMINDER}`]),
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

const runMergeTreeConflictEntries = Effect.fn("conflictRadar.runMergeTreeConflictEntries")(
  function* (
    repoRoot: string,
    left: string,
    right: string,
  ): Effect.fn.Return<MergeTreeEntriesOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
    return parseMergeTreeStageEntries(
      yield* runGit(repoRoot, ["merge-tree", "--write-tree", "-z", "--no-messages", left, right]),
    );
  },
);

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

type MergePlanReportOutcome =
  | { readonly ok: true; readonly report: MergePlanReport }
  | { readonly ok: false; readonly error: string };

const resolveMergeHead = Effect.fn("conflictRadar.resolveMergeHead")(function* (
  repoRoot: string,
): Effect.fn.Return<string | null, never, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* gitOk(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    "MERGE_HEAD^{commit}",
  ]);
  return result.ok ? result.stdout.trim() : null;
});

const MIGRATIONS_REGISTRY_PATH = "apps/server/src/persistence/Migrations.ts";

const MIGRATIONS_REGISTRY_HINT = `${MIGRATIONS_REGISTRY_PATH} conflicts but Layer 0 schedules no migrations command: run \`node scripts/migrations-shift-upstream.ts\` first (dry run; rerun with \`--write\` once its plan is confirmed) to shift upstream's colliding new migrations, then hand-merge the Migrations.ts registry in Layer 2 (server) along with the repo-wide references the script reports`;

const quarantineHint = (quarantine: MechanicalQuarantine): string => {
  const blocked = quarantine.files.filter((file) => MECHANICAL_FORBIDDEN_STATUSES.has(file.status));
  const blockedList = blocked.map((file) => `${file.status} ${file.path}`).join(", ");
  return `layer0_mechanical.${quarantine.id} command withheld: ${blockedList} must be resolved by hand and the command rewrites every file the rule matches, so all ${quarantine.files.length} conflicted file(s) under it are routed to layer 1/2 instead of a whole-group write`;
};

export const planHints = (plan: MergeExecutionPlan): ReadonlyArray<string> => {
  const scheduled = new Set(plan.layer0_mechanical.map((bucket) => bucket.id));
  const quarantined = new Set(plan.quarantinedBuckets.map((bucket) => bucket.id));
  return [
    ...plan.quarantinedBuckets.map(quarantineHint),
    ...(plan.inputPaths.includes(MIGRATIONS_REGISTRY_PATH) &&
    !scheduled.has("migrations") &&
    !quarantined.has("migrations")
      ? [MIGRATIONS_REGISTRY_HINT]
      : []),
    ...(plan.policyLockFiles.length > 0
      ? [
          `${plan.policyLockFiles.length} policy-locked path(s) in conflict: ${POLICY_LOCK_REMINDER}`,
        ]
      : []),
  ];
};

export const buildMergePlanReport = Effect.fn("conflictRadar.buildMergePlanReport")(function* (
  repoRoot: string,
  options: RadarOptions,
): Effect.fn.Return<MergePlanReportOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const mergeHead = yield* resolveMergeHead(repoRoot);
  if (options.worktreeConflicts === true) {
    const status = yield* gitOk(repoRoot, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
    ]);
    if (!status.ok) return status;
    const headShaRes = yield* gitOk(repoRoot, ["rev-parse", "HEAD"]);
    if (!headShaRes.ok) return headShaRes;
    const mergeBaseRes =
      mergeHead === null ? null : yield* gitOk(repoRoot, ["merge-base", "HEAD", "MERGE_HEAD"]);
    if (mergeBaseRes !== null && !mergeBaseRes.ok) return mergeBaseRes;
    const mergeBase = mergeBaseRes !== null && mergeBaseRes.ok ? mergeBaseRes.stdout.trim() : null;
    const plan = buildMergeExecutionPlan(parsePorcelainUnmerged(status.stdout), {
      mergeBase: mergeBase ?? undefined,
    });
    return {
      ok: true,
      report: {
        source: "worktree",
        head: "HEAD",
        upstream: "MERGE_HEAD",
        headSha: headShaRes.stdout.trim(),
        upstreamSha: mergeHead,
        mergeBase,
        mergeActive: mergeHead !== null,
        hints: [
          ...(mergeHead === null
            ? [
                "no MERGE_HEAD: no merge is in progress, so the worktree has no live unmerged entries",
              ]
            : []),
          ...planHints(plan),
        ],
        plan,
      },
    };
  }
  const headShaRes = yield* gitOk(repoRoot, ["rev-parse", options.head]);
  if (!headShaRes.ok) return headShaRes;
  const upstreamShaRes = yield* gitOk(repoRoot, ["rev-parse", options.upstream]);
  if (!upstreamShaRes.ok) return upstreamShaRes;
  const mergeBaseRes = yield* gitOk(repoRoot, ["merge-base", options.head, options.upstream]);
  if (!mergeBaseRes.ok) return mergeBaseRes;
  const mergeTree = yield* runMergeTreeConflictEntries(repoRoot, options.head, options.upstream);
  if (!mergeTree.ok) return { ok: false, error: mergeTree.error };
  const mergeBase = mergeBaseRes.stdout.trim();
  const plan = buildMergeExecutionPlan(mergeTree.entries, { mergeBase });
  return {
    ok: true,
    report: {
      source: "forecast",
      head: options.head,
      upstream: options.upstream,
      headSha: headShaRes.stdout.trim(),
      upstreamSha: upstreamShaRes.stdout.trim(),
      mergeBase,
      mergeActive: mergeHead !== null,
      hints: [
        ...(mergeHead !== null &&
        options.head === DEFAULT_HEAD &&
        options.upstream === DEFAULT_UPSTREAM
          ? [
              "MERGE_HEAD is present: pass --worktree-conflicts to plan from the active merge's real unmerged entries",
            ]
          : []),
        ...planHints(plan),
      ],
      plan,
    },
  };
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
  if (parsed.options.plan === true) {
    const planResult = yield* buildMergePlanReport(repoRoot, parsed.options);
    if (!planResult.ok) {
      yield* Console.error(planResult.error);
      process.exitCode = 1;
      return;
    }
    yield* Console.log(
      parsed.options.json
        ? toPrettyJson(planResult.report)
        : formatMergePlanReport(planResult.report),
    );
    return;
  }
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
