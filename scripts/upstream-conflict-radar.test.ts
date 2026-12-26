import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  CONFLICT_CATEGORIES,
  HELP_TEXT,
  MAX_PARALLEL_DOMAINS,
  MECHANICAL_FORBIDDEN_STATUSES,
  POLICY_LOCK_PATHSPECS,
  POLICY_LOCK_REMINDER,
  assertDisjointPlan,
  buildMergeExecutionPlan,
  buildMergePlanReport,
  categorizeConflictPath,
  categoryStats,
  formatMergePlanReport,
  formatRadarReport,
  isNestedUpstreamMerge,
  parseMergeLog,
  parseMergeTreeOutput,
  parseMergeTreeStageEntries,
  parseMergeTreeZ,
  parseNameStatusZ,
  parseNullSeparatedPaths,
  parsePorcelainUnmerged,
  parseRadarArgs,
  planHints,
  type Layer0BucketId,
  type MergeConflictStatus,
  type MergeExecutionPlan,
  type MergePlanEntry,
  type MergePlanReport,
  type RadarReport,
} from "./upstream-conflict-radar.ts";

const TREE_SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA_A = "1111111111111111111111111111111111111111";
const SHA_B = "2222222222222222222222222222222222222222";
const SHA_C = "3333333333333333333333333333333333333333";

const MIGRATIONS_REGISTRY = "apps/server/src/persistence/Migrations.ts";
const MIGRATIONS_DIR = "apps/server/src/persistence/Migrations/";
const MIGRATIONS_REGISTRY_HINT = `${MIGRATIONS_REGISTRY} conflicts but Layer 0 schedules no migrations command: run \`node scripts/migrations-shift-upstream.ts\` first (dry run; rerun with \`--write\` once its plan is confirmed) to shift upstream's colliding new migrations, then hand-merge the Migrations.ts registry in Layer 2 (server) along with the repo-wide references the script reports`;
const withheldHint = (id: string, blocked: string, total: number) =>
  `layer0_mechanical.${id} command withheld: ${blocked} must be resolved by hand and the command rewrites every file the rule matches, so all ${total} conflicted file(s) under it are routed to layer 1/2 instead of a whole-group write`;

describe("categorizeConflictPath", () => {
  it("classifies every category and respects priority between overlapping rules", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["apps/web/src/i18n/translations/zh.json", "i18n"],
      ["apps/mobile/src/i18n/translations/en.json", "i18n"],
      ["scripts/check-zh-i18n.ts", "i18n"],
      ["apps/server/src/provider/ClaudeAdapter.test.ts", "tests"],
      ["apps/server/src/persistence/Migrations.fork.test.ts", "tests"],
      ["packages/shared/src/agentContextBudget.json", "budgets-allowlists"],
      ["apps/server/src/persistence/Migrations.ts", "migrations"],
      ["apps/server/src/persistence/Migrations/145_TurnItemFoldPlanningIndexes.ts", "migrations"],
      ["packages/contracts/src/workflow.ts", "workflows"],
      ["apps/server/src/workflow/WorkflowService.ts", "workflows"],
      ["apps/web/src/components/settings/ProviderSetupSection.tsx", "providers"],
      ["apps/server/src/provider/ClaudeAdapter.ts", "providers"],
      ["apps/server/src/orchestration/Orchestrator.ts", "orchestration"],
      ["apps/web/src/components/Sidebar.tsx", "web-mobile-ui"],
      ["apps/mobile/src/screens/HomeScreen.tsx", "web-mobile-ui"],
      ["apps/mobile-nitro/src/features/settings/SettingsScreen.tsx", "web-mobile-ui"],
      ["README.md", "other"],
    ];
    expect(cases.length).toBeGreaterThan(0);
    for (const [filePath, expected] of cases) {
      expect(categorizeConflictPath(filePath), filePath).toBe(expected);
    }
    for (const category of CONFLICT_CATEGORIES) {
      const hit = cases.some(([, expected]) => expected === category);
      expect(hit, `missing case for ${category}`).toBe(true);
    }
  });
});

describe("categoryStats", () => {
  it("computes non-empty counts and shares that sum to 1", () => {
    const files = [
      "apps/web/src/i18n/translations/zh.json",
      "apps/mobile/src/i18n/translations/zh.json",
      "README.md",
    ];
    const stats = categoryStats(files);
    expect(stats.i18n).toEqual({ count: 2, share: 0.6667 });
    expect(stats.other).toEqual({ count: 1, share: 0.3333 });
    expect(stats.migrations.count).toBe(0);
    const totalShare = CONFLICT_CATEGORIES.reduce(
      (sum, category) => sum + stats[category].share,
      0,
    );
    expect(totalShare).toBeCloseTo(1, 3);
  });

  it("returns zero shares without NaN for an empty set", () => {
    const stats = categoryStats([]);
    for (const category of CONFLICT_CATEGORIES) {
      expect(stats[category]).toEqual({ count: 0, share: 0 });
    }
  });
});

describe("git output parsers", () => {
  it("parses clean and conflicting merge-tree -z output", () => {
    expect(parseMergeTreeZ(`${TREE_SHA}\0`)).toEqual({
      treeOid: TREE_SHA,
      conflictedFiles: [],
    });
    expect(parseMergeTreeZ(`${TREE_SHA}\0b.ts\0dir/a.ts\0dir/a.ts\0`)).toEqual({
      treeOid: TREE_SHA,
      conflictedFiles: ["b.ts", "dir/a.ts"].toSorted(),
    });
    expect(parseMergeTreeZ("")).toEqual({ treeOid: null, conflictedFiles: [] });
    expect(parseMergeTreeZ("not-a-tree\0x.ts\0").treeOid).toBeNull();
  });

  it("accepts only valid 40 or 64 hex tree OIDs matching exit status 0 or 1", () => {
    const sha256Oid = "a".repeat(64);
    expect(parseMergeTreeOutput({ status: 0, stdout: `${TREE_SHA}\0` })).toEqual({
      ok: true,
      treeOid: TREE_SHA,
      conflictedFiles: [],
    });
    expect(parseMergeTreeOutput({ status: 0, stdout: `${sha256Oid}\0` })).toEqual({
      ok: true,
      treeOid: sha256Oid,
      conflictedFiles: [],
    });
    expect(parseMergeTreeOutput({ status: 1, stdout: `${TREE_SHA}\0b.ts\0a.ts\0b.ts\0` })).toEqual({
      ok: true,
      treeOid: TREE_SHA,
      conflictedFiles: ["a.ts", "b.ts"],
    });

    const rejected: ReadonlyArray<{ status: number; stdout: string; stderr?: string }> = [
      { status: 0, stdout: "" },
      { status: 1, stdout: "" },
      { status: 1, stdout: `${TREE_SHA}\0` },
      { status: 1, stdout: TREE_SHA },
      { status: 0, stdout: `${TREE_SHA}\0a.ts\0` },
      { status: 1, stdout: `not-a-tree\0a.ts\0` },
      { status: 1, stdout: `${"g".repeat(40)}\0a.ts\0` },
      { status: 1, stdout: `${TREE_SHA.slice(0, 39)}\0a.ts\0` },
      { status: 1, stdout: `\0${TREE_SHA}\0a.ts\0` },
      { status: 2, stdout: `${TREE_SHA}\0a.ts\0`, stderr: "fatal: merge failed" },
      { status: 128, stdout: "", stderr: "fatal: bad revision" },
      { status: 128, stdout: `${TREE_SHA}\0` },
    ];
    for (const input of rejected) {
      const parsed = parseMergeTreeOutput(input);
      expect(parsed.ok, JSON.stringify({ status: input.status, len: input.stdout.length })).toBe(
        false,
      );
      if (!parsed.ok) expect(parsed.error.length).toBeGreaterThan(0);
    }
  });

  it("maps merge-tree stage sets to the real unmerged status of every path", () => {
    const record = (stage: number, filePath: string, oid = TREE_SHA) =>
      `100644 ${oid} ${stage}\t${filePath}`;
    const conflicted = [
      TREE_SHA,
      record(1, "c.txt", SHA_A),
      record(2, "c.txt", SHA_B),
      record(3, "c.txt", SHA_C),
      record(1, "en.json"),
      record(2, "en.json", SHA_A),
      record(1, "old.json"),
      record(2, "b.json"),
      record(3, "a.json"),
      record(2, "new.json", SHA_A),
      record(3, "new.json", SHA_B),
      record(1, "gone.json"),
      record(3, "gone.json", SHA_B),
    ].join("\0");
    const expected = {
      ok: true,
      treeOid: TREE_SHA,
      entries: [
        { path: "a.json", status: "UA" },
        { path: "b.json", status: "AU" },
        { path: "c.txt", status: "UU" },
        { path: "en.json", status: "UD" },
        { path: "gone.json", status: "DU" },
        { path: "new.json", status: "AA" },
        { path: "old.json", status: "DD" },
      ],
    };
    expect(parseMergeTreeStageEntries({ status: 1, stdout: `${conflicted}\0` })).toEqual(expected);
    expect(parseMergeTreeStageEntries({ status: 1, stdout: `${conflicted}\0\0` })).toEqual(
      expected,
    );

    const sha256Oid = "a".repeat(64);
    expect(parseMergeTreeStageEntries({ status: 0, stdout: `${TREE_SHA}\0` })).toEqual({
      ok: true,
      treeOid: TREE_SHA,
      entries: [],
    });
    expect(parseMergeTreeStageEntries({ status: 0, stdout: `${sha256Oid}\0\0` })).toEqual({
      ok: true,
      treeOid: sha256Oid,
      entries: [],
    });

    const oddPath = "we\nird/package.json";
    expect(
      parseMergeTreeStageEntries({
        status: 1,
        stdout: `${TREE_SHA}\0${record(1, oddPath)}\0${record(2, oddPath, SHA_A)}\0`,
      }),
    ).toEqual({ ok: true, treeOid: TREE_SHA, entries: [{ path: oddPath, status: "UD" }] });
  });

  it("fails closed on illegal exits, truncated output, malformed stage records, and unknown stage sets", () => {
    type Input = { readonly status: number; readonly stdout: string; readonly stderr?: string };
    const record = (stage: number, filePath: string, oid = TREE_SHA) =>
      `100644 ${oid} ${stage}\t${filePath}`;
    const out = (rest: string) => `${TREE_SHA}\0${rest}`;
    const rejected: ReadonlyArray<readonly [string, Input]> = [
      ["exit code", { status: 2, stdout: out(""), stderr: "fatal: merge failed" }],
      ["exit 128", { status: 128, stdout: "", stderr: "fatal: bad revision" }],
      ["empty stdout", { status: 1, stdout: "" }],
      ["missing tree OID", { status: 1, stdout: `\0${record(1, "a.ts")}\0` }],
      ["invalid tree OID", { status: 1, stdout: `not-a-tree\0${record(1, "a.ts")}\0` }],
      ["short tree OID", { status: 1, stdout: `${TREE_SHA.slice(0, 39)}\0${record(1, "a.ts")}\0` }],
      [
        "output not NUL-terminated",
        { status: 1, stdout: out(`${record(1, "a.ts")}\0${record(2, "b.ts", SHA_A)}`) },
      ],
      ["clean exit with records", { status: 0, stdout: out(`${record(1, "a.ts")}\0`) }],
      ["conflict exit without records", { status: 1, stdout: out("") }],
      ["blank record before entries", { status: 1, stdout: out(`\0${record(1, "a.ts")}\0`) }],
      [
        "blank record between entries",
        { status: 1, stdout: out(`${record(1, "a.ts")}\0\0${record(2, "a.ts", SHA_A)}\0`) },
      ],
      ["name-only paths", { status: 1, stdout: out("a.ts\0b.ts\0") }],
      ["missing tab", { status: 1, stdout: out(`100644 ${SHA_A} 1 a.ts\0`) }],
      ["short mode", { status: 1, stdout: out(`10064 ${SHA_A} 1\ta.ts\0`) }],
      ["non-octal mode", { status: 1, stdout: out(`980644 ${SHA_A} 1\ta.ts\0`) }],
      ["short blob OID", { status: 1, stdout: out(`100644 ${SHA_A.slice(0, 39)} 1\ta.ts\0`) }],
      ["empty path", { status: 1, stdout: out(`100644 ${SHA_A} 1\t\0`) }],
      ["stage outside 1-3", { status: 1, stdout: out(`${record(0, "a.ts")}\0`) }],
      [
        "unknown stage set",
        { status: 1, stdout: out(`${record(1, "a.ts")}\0${record(4, "a.ts", SHA_A)}\0`) },
      ],
      [
        "duplicated stage",
        { status: 1, stdout: out(`${record(1, "a.ts")}\0${record(1, "a.ts", SHA_A)}\0`) },
      ],
    ];
    for (const [label, input] of rejected) {
      const parsed = parseMergeTreeStageEntries(input);
      expect(parsed.ok, label).toBe(false);
      if (!parsed.ok) expect(parsed.error.length, label).toBeGreaterThan(0);
    }
  });

  it("parses remerge-diff null-separated paths without blank or duplicate entries", () => {
    expect(parseNullSeparatedPaths("")).toEqual([]);
    expect(parseNullSeparatedPaths("b.ts\0a.ts\0\0a.ts\0")).toEqual(["a.ts", "b.ts"]);
  });

  it("parses name-status -z counting only A, M, R and using rename target paths", () => {
    const raw = [
      "A",
      "new.ts",
      "M",
      "mod.ts",
      "D",
      "gone.ts",
      "R100",
      "old.ts",
      "renamed.ts",
      "",
    ].join("\0");
    const parsed = parseNameStatusZ(raw);
    expect(parsed.added).toBe(1);
    expect(parsed.modified).toBe(1);
    expect(parsed.renamed).toBe(1);
    expect(parsed.paths).toEqual(["mod.ts", "new.ts", "renamed.ts"]);
    expect(parsed.paths).not.toContain("old.ts");
    expect(parsed.paths).not.toContain("gone.ts");
    expect(parsed.added + parsed.modified + parsed.renamed).toBe(parsed.paths.length);

    expect(parseNameStatusZ("")).toEqual({ added: 0, modified: 0, renamed: 0, paths: [] });
  });

  it("parses first-parent merge log records and skips non-merge lines", () => {
    const raw = [
      `${SHA_A}\x1f${SHA_B} ${SHA_C}\x1fMerge upstream/main (c3) into custom-dock-base`,
      "",
      `${SHA_C}\x1f${SHA_B}\x1fSingle parent line`,
      "",
    ].join("\x1e\n");
    const parsed = parseMergeLog(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      sha: SHA_A,
      parents: [SHA_B, SHA_C],
      subject: "Merge upstream/main (c3) into custom-dock-base",
    });
    expect(parseMergeLog("")).toEqual([]);
  });
});

describe("isNestedUpstreamMerge", () => {
  it("flags merge ^2 that is itself a merge commit bringing unseen commits", () => {
    expect(isNestedUpstreamMerge([SHA_A, SHA_B], 343)).toBe(true);
  });

  it("does not flag a direct upstream commit parent or a merge with zero incoming commits", () => {
    expect(isNestedUpstreamMerge([SHA_A], 343)).toBe(false);
    expect(isNestedUpstreamMerge([SHA_A, SHA_B], 0)).toBe(false);
  });
});

describe("parseRadarArgs", () => {
  it("applies documented defaults", () => {
    expect(parseRadarArgs([])).toEqual({
      ok: true,
      options: { upstream: "origin/main", head: "HEAD", history: 6, json: false, help: false },
    });
  });

  it("parses explicit options including history 0 and help", () => {
    const parsed = parseRadarArgs([
      "--upstream",
      "upstream/main",
      "--head",
      "feature/x",
      "--history",
      "0",
      "--json",
    ]);
    expect(parsed).toEqual({
      ok: true,
      options: {
        upstream: "upstream/main",
        head: "feature/x",
        history: 0,
        json: true,
        help: false,
      },
    });
    const help = parseRadarArgs(["--help"]);
    expect(help.ok && help.options.help).toBe(true);
  });

  it("rejects invalid history values, missing values, and unknown flags", () => {
    for (const argv of [
      ["--history", "-1"],
      ["--history", "abc"],
      ["--history", "1.5"],
      ["--history"],
      ["--upstream"],
      ["--fetch"],
    ]) {
      expect(parseRadarArgs(argv).ok, argv.join(" ")).toBe(false);
    }
  });
});

describe("formatRadarReport", () => {
  it("renders forecast, divergence, and nested merge inner conflict counts", () => {
    const categories = categoryStats(["README.md"]);
    const report: RadarReport = {
      upstream: "origin/main",
      head: "HEAD",
      upstreamSha: SHA_A,
      headSha: SHA_B,
      mergeBase: SHA_C,
      divergence: { total: 1, added: 1, modified: 0, renamed: 0, categories },
      forecast: {
        clean: false,
        total: 1,
        files: ["apps/web/src/i18n/translations/zh.json"],
        categories: categoryStats(["apps/web/src/i18n/translations/zh.json"]),
      },
      history: {
        requested: 1,
        totalConflicts: 6,
        nestedMergeCount: 1,
        categories: categoryStats(["apps/web/src/i18n/translations/zh.json"]),
        merges: [
          {
            sha: SHA_A,
            shortSha: SHA_A.slice(0, 12),
            subject: "Merge upstream/main",
            firstParent: SHA_B,
            secondParent: SHA_C,
            conflictCount: 6,
            conflictFiles: ["apps/web/src/i18n/translations/zh.json"],
            remergeChangedCount: 9,
            categories,
            nestedMerge: true,
            innerConflictCount: 4,
            innerConflictFiles: [],
            innerRemergeChangedCount: 7,
          },
        ],
      },
    };
    const text = formatRadarReport(report);
    expect(text).toContain("Forecast merge conflicts: 1 files");
    expect(text).toContain("nestedMerge: inner 4 conflicts");
    expect(text).toContain("6 conflicts (remerge changed: 9)");
  });
});

describe("historical conflict vs remerge separation", () => {
  it.effect("counts real two-parent conflicts via merge-tree instead of remerge-diff files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();

      const git = (args: ReadonlyArray<string>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const proc = yield* spawner.spawn(
              ChildProcess.make("git", ["-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                stdin: "ignore",
              }),
            );
            const [stdout, stderr, status] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(proc.stdout)),
                Stream.mkString(Stream.decodeText(proc.stderr)),
                proc.exitCode,
              ],
              { concurrency: "unbounded" },
            );
            return { status: Number(status), stdout, stderr };
          }),
        );

      const gitOkOut = (args: ReadonlyArray<string>) =>
        git(args).pipe(
          Effect.flatMap((res) =>
            res.status === 0
              ? Effect.succeed(res.stdout.trim())
              : Effect.die(new Error(`git ${args.join(" ")} failed: ${res.stderr}`)),
          ),
        );

      yield* gitOkOut(["init", "-q", "-b", "main"]);
      yield* gitOkOut(["config", "user.email", "radar@example.com"]);
      yield* gitOkOut(["config", "user.name", "radar"]);
      yield* fs.writeFileString(path.join(dir, "conflict-a.txt"), "base\n");
      yield* fs.writeFileString(path.join(dir, "conflict-b.txt"), "base\n");
      yield* fs.writeFileString(path.join(dir, "clean.txt"), "base\n");
      yield* gitOkOut(["add", "."]);
      yield* gitOkOut(["commit", "-qm", "base"]);
      const base = yield* gitOkOut(["rev-parse", "HEAD"]);

      yield* gitOkOut(["checkout", "-qb", "topic"]);
      yield* fs.writeFileString(path.join(dir, "conflict-a.txt"), "topic-a\n");
      yield* fs.writeFileString(path.join(dir, "conflict-b.txt"), "topic-b\n");
      yield* gitOkOut(["commit", "-qam", "topic"]);

      yield* gitOkOut(["checkout", "-qb", "local", base]);
      yield* fs.writeFileString(path.join(dir, "conflict-a.txt"), "local-a\n");
      yield* fs.writeFileString(path.join(dir, "conflict-b.txt"), "local-b\n");
      yield* gitOkOut(["commit", "-qam", "local"]);
      const localHead = yield* gitOkOut(["rev-parse", "HEAD"]);
      const topicHead = yield* gitOkOut(["rev-parse", "topic"]);

      const mergeAttempt = yield* git(["merge", "topic"]);
      expect(mergeAttempt.status).toBe(1);
      yield* fs.writeFileString(path.join(dir, "conflict-a.txt"), "resolved-a\n");
      yield* fs.writeFileString(path.join(dir, "conflict-b.txt"), "resolved-b\n");
      yield* fs.writeFileString(path.join(dir, "clean.txt"), "semantic-adaptation\n");
      yield* gitOkOut(["add", "."]);
      yield* gitOkOut(["commit", "-qm", "evil merge with manual adaptation"]);
      const mergeSha = yield* gitOkOut(["rev-parse", "HEAD"]);

      const treeRun = yield* git([
        "merge-tree",
        "--write-tree",
        "--name-only",
        "-z",
        "--no-messages",
        localHead,
        topicHead,
      ]);
      const parsedTree = parseMergeTreeOutput(treeRun);
      expect(parsedTree.ok).toBe(true);
      if (parsedTree.ok) {
        expect(parsedTree.conflictedFiles).toEqual(["conflict-a.txt", "conflict-b.txt"]);
        expect(parsedTree.conflictedFiles).not.toContain("clean.txt");
      }

      const remergeRun = yield* git([
        "show",
        "--remerge-diff",
        "--name-only",
        "-z",
        "--format=",
        mergeSha,
      ]);
      expect(remergeRun.status).toBe(0);
      const remergeFiles = parseNullSeparatedPaths(remergeRun.stdout);
      expect(remergeFiles).toEqual(["clean.txt", "conflict-a.txt", "conflict-b.txt"]);
      expect(remergeFiles.length).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const bucketAssignments = (plan: MergeExecutionPlan): string[] =>
  [
    ...plan.layer0_mechanical.flatMap((bucket) =>
      bucket.files.map((file) => `layer0_mechanical.${bucket.id}\0${file.path}`),
    ),
    ...plan.layer1_contracts.map((file) => `layer1_contracts\0${file.path}`),
    ...plan.layer2_domains.flatMap((bucket) =>
      bucket.files.map((file) => `layer2_domains.${bucket.id}\0${file.path}`),
    ),
  ].toSorted();

const bucketOf = (plan: MergeExecutionPlan, path: string): string => {
  const assignment = bucketAssignments(plan).find((entry) => entry.endsWith(`\0${path}`));
  if (assignment === undefined) throw new Error(`${path} is in no bucket`);
  return assignment.slice(0, assignment.indexOf("\0"));
};

const MIXED_80_FIXTURE: ReadonlyArray<readonly [bucket: string, paths: ReadonlyArray<string>]> = [
  [
    "layer0_mechanical.i18nCatalogs",
    [
      "apps/web/src/i18n/translations/de.json",
      "apps/web/src/i18n/translations/en.json",
      "apps/web/src/i18n/translations/ja.json",
      "apps/web/src/i18n/translations/zh.json",
      "apps/mobile/src/i18n/translations/de.json",
      "apps/mobile/src/i18n/translations/en.json",
      "apps/mobile/src/i18n/translations/ja.json",
      "apps/mobile/src/i18n/translations/zh.json",
      "apps/desktop/src/i18n/translations/en.json",
      "apps/desktop/src/i18n/translations/zh.json",
    ],
  ],
  ["layer0_mechanical.budgetJson", ["apps/server/src/provider/agentContextBudget.json"]],
  [
    "layer0_mechanical.migrations",
    [
      "apps/server/src/persistence/Migrations/140_Alpha.ts",
      "apps/server/src/persistence/Migrations/141_Beta.ts",
      "apps/server/src/persistence/Migrations/142_Gamma.ts",
      "apps/server/src/persistence/Migrations/143_Delta.ts",
      "apps/server/src/persistence/Migrations/144_Epsilon.test.ts",
    ],
  ],
  ["layer0_mechanical.lockfile", ["pnpm-lock.yaml"]],
  [
    "layer1_contracts",
    [
      ".github/workflows/ci.yml",
      ".github/workflows/fork-hygiene.yml",
      "docs/internals/03_providers.md",
      "evals/README.md",
      "evals/project-memory/cases.ts",
      "knip.jsonc",
      "oxlint.config.ts",
      "oxlint-plugin-t3code/index.ts",
      "package.json",
      "packages/client-runtime/package.json",
      "packages/client-runtime/src/rpc/client.ts",
      "packages/contracts/src/magpieGlmQuota.ts",
      "packages/contracts/src/projectMemory.ts",
      "packages/contracts/src/thread.ts",
      "packages/contracts/src/workflow.ts",
      "packages/shared/src/HostProcess.ts",
      "README.md",
      "scripts/check-zh-i18n.ts",
      "scripts/fork-hygiene-core.ts",
      "scripts/i18n-check.ts",
      "scripts/upstream-conflict-radar.ts",
      "SECURITY.md",
      "vite.config.ts",
    ],
  ],
  [
    "layer2_domains.server",
    [
      "apps/server/package.json",
      "apps/server/src/git/GitService.ts",
      "apps/server/src/orchestration-v2/Orchestrator.ts",
      "apps/server/src/persistence/Migrations.ts",
      "apps/server/src/projectMemory/ProjectMemoryService.ts",
      "apps/server/src/provider/ClaudeAdapter.test.ts",
      "apps/server/src/provider/ClaudeAdapter.ts",
      "apps/server/src/provider/ProviderInstance.ts",
      "apps/server/src/provider/ProviderSettings.ts",
      "apps/server/src/provider/agentContextBudget.fork.json",
      "apps/server/src/provider/antigravityExternal/AntigravityRelay.ts",
      "apps/server/src/persistence/MigrationsFork.ts",
      "apps/server/src/persistence/NodeSqliteClient.ts",
      "apps/server/src/safeData/SafeDataService.ts",
      "apps/server/vite.config.ts",
    ],
  ],
  [
    "layer2_domains.web",
    [
      "apps/web/package.json",
      "apps/web/src/components/Sidebar.test.tsx",
      "apps/web/src/components/Sidebar.tsx",
      "apps/web/src/components/settings/ProviderSetupSection.tsx",
      "apps/web/src/custom-dock/host/externalUrl.ts",
      "apps/web/src/hooks/useComposerSend.ts",
      "apps/web/src/hooks/useLocalStorage.ts",
      "apps/web/src/i18n/translations/README.md",
      "apps/web/src/i18n/zh.json",
      "apps/web/src/routes/_chat.tsx",
      "apps/web/vite.config.ts",
    ],
  ],
  [
    "layer2_domains.mobile",
    [
      "apps/desktop/package.json",
      "apps/desktop/src/i18n.ts",
      "apps/desktop/src/main.ts",
      "apps/desktop/src/preload.ts",
      "apps/marketing/package.json",
      "apps/marketing/src/App.tsx",
      "apps/marketing/src/i18n/zh.json",
      "apps/marketing/vite.config.ts",
      "apps/mobile-nitro/package.json",
      "apps/mobile-nitro/src/App.tsx",
      "apps/mobile-nitro/src/features/settings/SettingsScreen.tsx",
      "apps/mobile/package.json",
      "apps/mobile/src/i18n/translations/messages/nested.json",
      "apps/mobile/src/screens/HomeScreen.tsx",
    ],
  ],
];

describe("buildMergeExecutionPlan", () => {
  it("buckets a mixed 80-file input into four disjoint layers with nothing lost or doubled", () => {
    const expected = MIXED_80_FIXTURE.flatMap(([bucket, paths]) =>
      paths.map((path) => `${bucket}\0${path}`),
    );
    const paths = expected.map((entry) => entry.slice(entry.indexOf("\0") + 1));
    expect(paths.length).toBe(80);
    expect(new Set(paths).size).toBe(80);

    const plan = buildMergeExecutionPlan(paths.toReversed().map((path) => ({ path })));

    expect(plan.inputPaths).toEqual(paths.toSorted());
    expect(bucketAssignments(plan)).toEqual(expected.toSorted());
    expect(new Set(bucketAssignments(plan)).size).toBe(80);
    expect(() => assertDisjointPlan(plan)).not.toThrow();
    expect(plan.maxParallelDomains).toBe(MAX_PARALLEL_DOMAINS);
    expect(plan.layer2_domains.length).toBeLessThanOrEqual(plan.maxParallelDomains);

    expect(plan.layer0_mechanical.map((bucket) => [bucket.id, bucket.files.length])).toEqual([
      ["i18nCatalogs", 10],
      ["budgetJson", 1],
      ["migrations", 5],
      ["lockfile", 1],
    ]);
    expect(plan.quarantinedBuckets).toEqual([]);
    expect(plan.highRiskFiles).toEqual([]);
    expect(plan.layer0_mechanical[0]?.recommendedCommand).toBe(
      "node scripts/i18n-merge-upstream.ts --base <mergeBase> --ours HEAD --theirs MERGE_HEAD --write",
    );
    expect(plan.layer0_mechanical[1]?.recommendedCommand).toBe(
      "git checkout --theirs -- apps/server/src/provider/agentContextBudget.json",
    );
    expect(plan.layer0_mechanical[2]?.recommendedCommand).toBe(
      "node scripts/migrations-shift-upstream.ts --write",
    );
    expect(plan.layer0_mechanical[3]).toMatchObject({ id: "lockfile", recommendedCommand: "vp i" });
    expect(plan.layer0_mechanical[3]?.note).toContain("once");
    expect(plan.layer0_mechanical[0]).not.toHaveProperty("note");

    expect(plan.layer1_contracts.length).toBe(23);
    expect(
      plan.layer2_domains.map((bucket) => [
        bucket.id,
        bucket.files.length,
        bucket.recommendedEffort,
      ]),
    ).toEqual([
      ["server", 15, "high"],
      ["web", 11, "high"],
      ["mobile", 14, "medium"],
    ]);

    expect(plan.layer3_gates).toEqual([
      {
        id: "targeted-tests",
        command:
          "vp test run apps/server/src/persistence/Migrations/144_Epsilon.test.ts apps/server/src/provider/ClaudeAdapter.test.ts apps/web/src/components/Sidebar.test.tsx",
      },
      { id: "check", command: "vp run check" },
      { id: "i18n-check", command: "node scripts/i18n-check.ts" },
      {
        id: "agent-context-budget-test",
        command: "vp test run apps/server/src/provider/AgentContextBudget.test.ts",
      },
      { id: "commit", command: "git commit" },
      { id: "fork-hygiene", command: "node scripts/check-fork-hygiene.ts" },
    ]);

    expect(
      [
        ...plan.layer0_mechanical.flatMap((bucket) => bucket.files),
        ...plan.layer1_contracts,
        ...plan.layer2_domains.flatMap((bucket) => bucket.files),
      ].every((file) => file.status === "UU"),
    ).toBe(true);

    const substituted = buildMergeExecutionPlan(
      [{ path: "apps/web/src/i18n/translations/zh.json" }],
      { mergeBase: SHA_A },
    );
    expect(substituted.layer0_mechanical[0]?.recommendedCommand).toBe(
      `node scripts/i18n-merge-upstream.ts --base ${SHA_A} --ours HEAD --theirs MERGE_HEAD --write`,
    );
  });

  it("routes boundary paths to exactly one bucket", () => {
    const cases: ReadonlyArray<readonly [path: string, bucket: string]> = [
      ["apps/desktop/src/i18n/translations/zh.json", "layer0_mechanical.i18nCatalogs"],
      ["apps/marketing/src/i18n/translations/zh.json", "layer2_domains.mobile"],
      ["apps/web/src/i18n/translations/zh/nested.json", "layer2_domains.web"],
      ["apps/web/src/i18n/zh.json", "layer2_domains.web"],
      ["apps/server/src/provider/agentContextBudget.fork.json", "layer2_domains.server"],
      ["packages/shared/src/agentContextBudget.json", "layer1_contracts"],
      ["apps/server/src/persistence/Migrations.ts", "layer2_domains.server"],
      ["apps/server/src/persistence/Migrations/212_Fork.ts", "layer0_mechanical.migrations"],
      ["apps/server/src/persistence/Migrations/212_Fork.test.ts", "layer0_mechanical.migrations"],
      ["apps/server/src/persistence/MigrationsFork.ts", "layer2_domains.server"],
      ["apps/server/src/persistence/Migrations/nested/212_Fork.ts", "layer2_domains.server"],
      ["pnpm-lock.yaml", "layer0_mechanical.lockfile"],
      ["apps/mobile/pnpm-lock.yaml", "layer2_domains.mobile"],
      ["packages/contracts/package.json", "layer1_contracts"],
      ["knip.jsonc", "layer1_contracts"],
      ["apps/tooling/bin.ts", "layer1_contracts"],
      ["apps/mobile-nitro/src/App.tsx", "layer2_domains.mobile"],
      ["apps/marketing/vite.config.ts", "layer2_domains.mobile"],
      ["apps/server/src/provider/ProviderSettings.ts", "layer2_domains.server"],
    ];
    const plan = buildMergeExecutionPlan(cases.map(([path]) => ({ path })));
    expect(() => assertDisjointPlan(plan)).not.toThrow();
    for (const [path, bucket] of cases) {
      expect(bucketOf(plan, path), path).toBe(bucket);
    }
    expect(plan.layer2_domains.map((bucket) => bucket.id)).toEqual(["server", "web", "mobile"]);
  });

  it("keeps every high-risk status out of the mechanical layer and escalates it to a code layer", () => {
    expect([...MECHANICAL_FORBIDDEN_STATUSES].toSorted()).toEqual(["AU", "DD", "DU", "UA", "UD"]);
    const mechanical: ReadonlyArray<
      readonly [path: string, bucket: Layer0BucketId, fallback: string]
    > = [
      ["apps/web/src/i18n/translations/zh.json", "i18nCatalogs", "layer2_domains.web"],
      ["apps/server/src/provider/agentContextBudget.json", "budgetJson", "layer2_domains.server"],
      ["apps/server/src/persistence/Migrations/212_Fork.ts", "migrations", "layer2_domains.server"],
      ["pnpm-lock.yaml", "lockfile", "layer1_contracts"],
    ];
    for (const [path, bucket, fallback] of mechanical) {
      for (const status of MECHANICAL_FORBIDDEN_STATUSES) {
        const plan = buildMergeExecutionPlan([{ path, status }]);
        expect(plan.layer0_mechanical, `${status} ${path}`).toEqual([]);
        expect(bucketOf(plan, path), `${status} ${path}`).toBe(fallback);
        expect(plan.highRiskFiles, `${status} ${path}`).toEqual([
          { path, status, reason: expect.any(String), escalatedFrom: bucket },
        ]);
        expect(() => assertDisjointPlan(plan)).not.toThrow();
      }
      for (const status of ["UU", "AA"] as const) {
        const plan = buildMergeExecutionPlan([{ path, status }]);
        expect(bucketOf(plan, path), `${status} ${path}`).toBe(`layer0_mechanical.${bucket}`);
      }
      const added = buildMergeExecutionPlan([{ path, status: "AA" }]);
      expect(added.highRiskFiles).toEqual([
        { path, status: "AA", reason: expect.any(String), escalatedFrom: null },
      ]);
    }

    const mixed = buildMergeExecutionPlan([
      { path: "apps/server/src/persistence/Migrations.ts", status: "UD" },
      { path: "apps/server/src/persistence/Migrations/212_Fork.ts", status: "AA" },
      { path: "apps/server/src/persistence/Migrations/213_Local.ts" },
      { path: "apps/server/src/provider/ClaudeAdapter.ts" },
    ]);
    expect(mixed.layer0_mechanical[0]?.files.map((file) => [file.path, file.status])).toEqual([
      ["apps/server/src/persistence/Migrations/212_Fork.ts", "AA"],
      ["apps/server/src/persistence/Migrations/213_Local.ts", "UU"],
    ]);
    expect(mixed.quarantinedBuckets).toEqual([]);
    expect(bucketOf(mixed, "apps/server/src/persistence/Migrations.ts")).toBe(
      "layer2_domains.server",
    );
    expect(mixed.layer2_domains[0]?.recommendedEffort).toBe("high");
    expect(mixed.highRiskFiles.map((file) => [file.path, file.status, file.escalatedFrom])).toEqual(
      [
        ["apps/server/src/persistence/Migrations.ts", "UD", null],
        ["apps/server/src/persistence/Migrations/212_Fork.ts", "AA", null],
      ],
    );
  });

  it("quarantines a whole group when one member is high-risk, while file-scoped rules only lose that file", () => {
    const plan = buildMergeExecutionPlan([
      { path: "apps/web/src/i18n/translations/zh.json" },
      { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
      { path: "apps/mobile/src/i18n/translations/de.json", status: "AA" },
      { path: "apps/server/src/persistence/Migrations/140_Old.ts", status: "DD" },
      { path: "apps/server/src/persistence/Migrations/141_Keep.ts" },
      { path: "apps/server/src/persistence/Migrations/142_New.ts", status: "UA" },
      { path: "apps/server/src/persistence/Migrations.ts" },
      { path: "apps/server/src/provider/agentContextBudget.json" },
      { path: "apps/server/src/provider/ClaudeAdapter.ts" },
    ]);
    expect(plan.layer0_mechanical.map((bucket) => bucket.id)).toEqual(["budgetJson"]);
    expect(JSON.stringify(plan.layer0_mechanical)).not.toContain("--write");
    expect(plan.quarantinedBuckets).toEqual([
      {
        id: "i18nCatalogs",
        files: [
          { path: "apps/mobile/src/i18n/translations/de.json", status: "AA" },
          { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
          { path: "apps/web/src/i18n/translations/zh.json", status: "UU" },
        ],
      },
      {
        id: "migrations",
        files: [
          { path: "apps/server/src/persistence/Migrations/140_Old.ts", status: "DD" },
          { path: "apps/server/src/persistence/Migrations/141_Keep.ts", status: "UU" },
          { path: "apps/server/src/persistence/Migrations/142_New.ts", status: "UA" },
        ],
      },
    ]);
    expect(bucketAssignments(plan)).toEqual(
      [
        "layer0_mechanical.budgetJson\0apps/server/src/provider/agentContextBudget.json",
        "layer2_domains.mobile\0apps/mobile/src/i18n/translations/de.json",
        "layer2_domains.server\0apps/server/src/persistence/Migrations.ts",
        "layer2_domains.server\0apps/server/src/persistence/Migrations/140_Old.ts",
        "layer2_domains.server\0apps/server/src/persistence/Migrations/141_Keep.ts",
        "layer2_domains.server\0apps/server/src/persistence/Migrations/142_New.ts",
        "layer2_domains.server\0apps/server/src/provider/ClaudeAdapter.ts",
        "layer2_domains.web\0apps/web/src/i18n/translations/en.json",
        "layer2_domains.web\0apps/web/src/i18n/translations/zh.json",
      ].toSorted(),
    );
    expect(plan.highRiskFiles).toEqual([
      {
        path: "apps/mobile/src/i18n/translations/de.json",
        status: "AA",
        reason: "added by both sides with different content",
        escalatedFrom: "i18nCatalogs",
      },
      {
        path: "apps/server/src/persistence/Migrations/140_Old.ts",
        status: "DD",
        reason: "deleted by both sides",
        escalatedFrom: "migrations",
      },
      {
        path: "apps/server/src/persistence/Migrations/142_New.ts",
        status: "UA",
        reason: "added by theirs (upstream) in an asymmetric conflict",
        escalatedFrom: "migrations",
      },
      {
        path: "apps/web/src/i18n/translations/en.json",
        status: "UD",
        reason: "deleted by theirs (upstream) and modified by ours (HEAD)",
        escalatedFrom: "i18nCatalogs",
      },
    ]);
    expect(plan.layer2_domains.map((bucket) => [bucket.id, bucket.recommendedEffort])).toEqual([
      ["server", "high"],
      ["web", "high"],
      ["mobile", "high"],
    ]);
    expect(() => assertDisjointPlan(plan)).not.toThrow();

    const calmGroup = buildMergeExecutionPlan([
      { path: "apps/web/src/i18n/translations/zh.json" },
      { path: "apps/mobile/src/i18n/translations/de.json", status: "AA" },
      { path: "apps/server/src/persistence/Migrations/140_Old.ts", status: "AA" },
    ]);
    expect(calmGroup.quarantinedBuckets).toEqual([]);
    expect(bucketAssignments(calmGroup)).toEqual([
      "layer0_mechanical.i18nCatalogs\0apps/mobile/src/i18n/translations/de.json",
      "layer0_mechanical.i18nCatalogs\0apps/web/src/i18n/translations/zh.json",
      "layer0_mechanical.migrations\0apps/server/src/persistence/Migrations/140_Old.ts",
    ]);
  });

  it("routes the Migrations.ts registry to the server domain at high effort, whatever its status", () => {
    for (const status of ["UU", ...MECHANICAL_FORBIDDEN_STATUSES] as const) {
      const plan = buildMergeExecutionPlan([
        { path: "apps/server/src/persistence/Migrations.ts", status },
      ]);
      expect(bucketOf(plan, "apps/server/src/persistence/Migrations.ts"), status).toBe(
        "layer2_domains.server",
      );
      expect(plan.layer2_domains[0]?.recommendedEffort, status).toBe("high");
      expect(plan.quarantinedBuckets, status).toEqual([]);
      expect(() => assertDisjointPlan(plan)).not.toThrow();
    }
  });

  it("dedupes repeated paths and never downgrades a high-risk status", () => {
    const plan = buildMergeExecutionPlan([
      { path: "" },
      { path: "apps/web/src/i18n/translations/zh.json", status: "AA" },
      { path: "apps/web/src/i18n/translations/zh.json", status: "UD" },
      { path: "apps/server/src/provider/ClaudeAdapter.ts" },
      { path: "apps/server/src/provider/ClaudeAdapter.ts", status: "UU" },
      { path: "pnpm-lock.yaml", status: "UA" },
      { path: "pnpm-lock.yaml", status: "UU" },
      { path: "apps/server/src/provider/agentContextBudget.json", status: "UU" },
      { path: "apps/server/src/provider/agentContextBudget.json", status: "AU" },
    ]);
    expect(plan.inputPaths).toEqual([
      "apps/server/src/provider/ClaudeAdapter.ts",
      "apps/server/src/provider/agentContextBudget.json",
      "apps/web/src/i18n/translations/zh.json",
      "pnpm-lock.yaml",
    ]);
    expect(plan.layer0_mechanical).toEqual([]);
    expect(bucketOf(plan, "apps/web/src/i18n/translations/zh.json")).toBe("layer2_domains.web");
    expect(bucketOf(plan, "apps/server/src/provider/agentContextBudget.json")).toBe(
      "layer2_domains.server",
    );
    expect(bucketOf(plan, "pnpm-lock.yaml")).toBe("layer1_contracts");
    expect(plan.highRiskFiles.map((file) => [file.path, file.status, file.escalatedFrom])).toEqual([
      ["apps/server/src/provider/agentContextBudget.json", "AU", "budgetJson"],
      ["apps/web/src/i18n/translations/zh.json", "UD", "i18nCatalogs"],
      ["pnpm-lock.yaml", "UA", "lockfile"],
    ]);
    expect(() => assertDisjointPlan(plan)).not.toThrow();

    const empty = buildMergeExecutionPlan([]);
    expect(empty.inputPaths).toEqual([]);
    expect(() => assertDisjointPlan(empty)).not.toThrow();
    expect(empty.layer0_mechanical).toEqual([]);
    expect(empty.layer2_domains).toEqual([]);
    expect(empty.layer3_gates[0]?.command).toBe("vp test run <tests covering the resolved files>");
  });
  it("shell-quotes conflicted test paths holding spaces or quotes and leaves clean paths untouched", () => {
    const plan = buildMergeExecutionPlan([
      { path: "apps/web/src/components/Sidebar.test.tsx" },
      { path: "apps/web/src/components/My Component (v2).test.tsx" },
      { path: "apps/web/src/it's.test.ts" },
      { path: "apps/web/src/hooks/useComposerSend.ts" },
    ]);
    expect(plan.layer3_gates[0]?.command).toBe(
      "vp test run 'apps/web/src/components/My Component (v2).test.tsx' apps/web/src/components/Sidebar.test.tsx 'apps/web/src/it'\\''s.test.ts'",
    );
  });
});

describe("planHints", () => {
  const hintsFor = (entries: ReadonlyArray<MergePlanEntry>) =>
    planHints(buildMergeExecutionPlan(entries));

  it("explains each withheld group command by naming its high-risk files, never the command", () => {
    const hints = hintsFor([
      { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
      { path: "apps/mobile/src/i18n/translations/de.json", status: "AA" },
      { path: `${MIGRATIONS_DIR}140_Old.ts`, status: "DD" },
      { path: `${MIGRATIONS_DIR}141_Keep.ts` },
      { path: "apps/server/src/provider/agentContextBudget.json", status: "UA" },
    ]);
    expect(hints).toEqual([
      withheldHint("i18nCatalogs", "UD apps/web/src/i18n/translations/en.json", 2),
      withheldHint("migrations", `DD ${MIGRATIONS_DIR}140_Old.ts`, 2),
    ]);
    expect(hints.join("\n")).not.toContain("--write");
  });

  it("points at the shift script only while Migrations.ts conflicts and its command is neither scheduled nor withheld", () => {
    expect(hintsFor([])).toEqual([]);
    expect(hintsFor([{ path: `${MIGRATIONS_DIR}145_Upstream.ts` }])).toEqual([]);
    expect(hintsFor([{ path: MIGRATIONS_REGISTRY }])).toEqual([MIGRATIONS_REGISTRY_HINT]);
    expect(
      hintsFor([{ path: MIGRATIONS_REGISTRY }, { path: `${MIGRATIONS_DIR}145_Upstream.ts` }]),
    ).toEqual([]);
    expect(
      hintsFor([
        { path: MIGRATIONS_REGISTRY },
        { path: `${MIGRATIONS_DIR}145_Upstream.ts`, status: "DD" },
      ]),
    ).toEqual([withheldHint("migrations", `DD ${MIGRATIONS_DIR}145_Upstream.ts`, 1)]);
    expect(hintsFor([{ path: MIGRATIONS_REGISTRY }, { path: "pnpm-lock.yaml" }])).toEqual([
      MIGRATIONS_REGISTRY_HINT,
      `1 policy-locked path(s) in conflict: ${POLICY_LOCK_REMINDER}`,
    ]);
  });
});

describe("assertDisjointPlan", () => {
  it("rejects overlap, omission, foreign paths, a raised cap, high-risk or half-escalated mechanical buckets", () => {
    const plan = buildMergeExecutionPlan([
      { path: "apps/web/src/i18n/translations/zh.json" },
      { path: "apps/server/src/provider/ClaudeAdapter.ts" },
      { path: "apps/web/src/components/Sidebar.tsx" },
      { path: "apps/mobile/src/screens/HomeScreen.tsx" },
      { path: "packages/contracts/src/thread.ts" },
    ]);
    expect(() => assertDisjointPlan(plan)).not.toThrow();

    const overlap: MergeExecutionPlan = {
      ...plan,
      layer1_contracts: [
        ...plan.layer1_contracts,
        { path: "apps/server/src/provider/ClaudeAdapter.ts", status: "UU" },
      ],
    };
    expect(() => assertDisjointPlan(overlap)).toThrow(
      /bucketed in both layer1_contracts and layer2_domains\.server/u,
    );

    const omitted: MergeExecutionPlan = {
      ...plan,
      layer1_contracts: plan.layer1_contracts.filter(
        (file) => file.path !== "packages/contracts/src/thread.ts",
      ),
    };
    expect(() => assertDisjointPlan(omitted)).toThrow(
      /1 input conflict path\(s\) are in no bucket: packages\/contracts\/src\/thread\.ts/u,
    );

    const foreign: MergeExecutionPlan = {
      ...plan,
      layer1_contracts: [...plan.layer1_contracts, { path: "README.md", status: "UU" }],
    };
    expect(() => assertDisjointPlan(foreign)).toThrow(
      /README\.md is bucketed in layer1_contracts but is not an input conflict path/u,
    );

    const raisedCap: MergeExecutionPlan = {
      ...plan,
      maxParallelDomains: MAX_PARALLEL_DOMAINS + 1,
    };
    expect(() => assertDisjointPlan(raisedCap)).toThrow(
      new RegExp(
        `maxParallelDomains ${MAX_PARALLEL_DOMAINS + 1} exceeds the hard cap of ${MAX_PARALLEL_DOMAINS}`,
        "u",
      ),
    );

    const extra = { path: "apps/web/src/components/Header.tsx", status: "UU" as const };
    const crowded: MergeExecutionPlan = {
      ...plan,
      inputPaths: [...plan.inputPaths, extra.path],
      layer2_domains: [
        ...plan.layer2_domains,
        { id: "web", files: [extra], recommendedEffort: "medium" },
      ],
    };
    expect(() => assertDisjointPlan(crowded)).toThrow(
      new RegExp(`4 layer2 domain buckets exceed maxParallelDomains ${MAX_PARALLEL_DOMAINS}`, "u"),
    );

    const mechanicalDelete: MergeExecutionPlan = {
      ...plan,
      layer0_mechanical: [
        {
          id: "i18nCatalogs",
          files: [{ path: "apps/web/src/i18n/translations/zh.json", status: "UD" }],
          recommendedCommand: "anything",
        },
      ],
    };
    expect(() => assertDisjointPlan(mechanicalDelete)).toThrow(
      /zh\.json \(UD\) is a high-risk conflict status and must never enter layer0_mechanical\.i18nCatalogs/u,
    );

    const withLockfile = buildMergeExecutionPlan([{ path: "pnpm-lock.yaml" }]);
    for (const status of ["AU", "UA", "DD", "DU"] as const) {
      const mechanicalAdded: MergeExecutionPlan = {
        ...withLockfile,
        layer0_mechanical: [
          {
            id: "lockfile",
            files: [{ path: "pnpm-lock.yaml", status }],
            recommendedCommand: "vp i",
          },
        ],
      };
      expect(() => assertDisjointPlan(mechanicalAdded), status).toThrow(
        new RegExp(
          `pnpm-lock\\.yaml \\(${status}\\) is a high-risk conflict status and must never enter layer0_mechanical\\.lockfile`,
          "u",
        ),
      );
    }

    const halfEscalated: MergeExecutionPlan = {
      ...plan,
      layer2_domains: plan.layer2_domains.map((bucket) =>
        bucket.id === "web"
          ? {
              ...bucket,
              files: [
                ...bucket.files,
                { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
              ],
            }
          : bucket,
      ),
    };
    expect(() => assertDisjointPlan(halfEscalated)).toThrow(
      /apps\/web\/src\/i18n\/translations\/en\.json was escalated out of the group-wide i18nCatalogs rule, so layer0_mechanical\.i18nCatalogs must be empty/u,
    );

    const declaredQuarantine: MergeExecutionPlan = {
      ...plan,
      quarantinedBuckets: [
        {
          id: "i18nCatalogs",
          files: [{ path: "apps/web/src/i18n/translations/en.json", status: "UD" }],
        },
      ],
    };
    expect(() => assertDisjointPlan(declaredQuarantine)).toThrow(
      /layer0_mechanical\.i18nCatalogs is quarantined and must be empty/u,
    );

    const fileScoped = buildMergeExecutionPlan([
      { path: "pnpm-lock.yaml" },
      { path: "apps/server/src/provider/agentContextBudget.json", status: "UA" },
    ]);
    expect(() => assertDisjointPlan(fileScoped)).not.toThrow();
  });
});

describe("policyLockFiles", () => {
  it("mirrors the fork-hygiene policy pathspecs, including root-only config globs", () => {
    const hits: ReadonlyArray<readonly [path: string, patterns: ReadonlyArray<string>]> = [
      ["pnpm-lock.yaml", ["pnpm-lock.yaml"]],
      ["pnpm-workspace.yaml", ["pnpm-workspace.yaml"]],
      ["apps/web/package.json", ["**/package.json"]],
      ["vite.config.ts", ["vite.config.*"]],
      ["vitest.config.mts", ["vitest.config.*"]],
      [".github/workflows/fork-hygiene.yml", [".github/workflows/fork-hygiene.yml"]],
      ["scripts/fork-hygiene-policy.sh", ["scripts/fork-hygiene-policy.sh"]],
      ["scripts/fork-release-windows.test.py", ["scripts/fork-release-windows.test.py"]],
      ["scripts/lib/git.ts", ["scripts/lib/"]],
      ["packages/shared/src/testing/fixtures.ts", ["packages/shared/src/testing/"]],
      ["oxlint-plugin-t3code/package.json", ["**/package.json", "oxlint-plugin-t3code/"]],
      ["infra/task-cache/x.json", ["infra/task-cache/"]],
      ["patches/foo.patch", ["patches/"]],
      ["apps/web/.oxlintrc.json", ["**/.oxlintrc*"]],
      ["apps/web/.npmrc", ["**/.npmrc"]],
    ];
    const plan = buildMergeExecutionPlan(hits.map(([path]) => ({ path })));
    expect(plan.policyLockFiles).toEqual(
      hits
        .map(([path, patterns]) => ({ path, patterns }))
        .toSorted((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
    );
    expect(
      buildMergeExecutionPlan(
        [
          "apps/web/vite.config.ts",
          "apps/web/vitest.config.ts",
          "apps/server/pnpm-lock.yaml",
          "scripts/fork-hygiene-not-listed.ts",
          "scripts/upstream-conflict-radar.ts",
          "oxlint.config.ts",
          "packages/shared/src/other.ts",
          ".github/workflows/ci.yml",
          "apps/web/src/i18n/translations/zh.json",
        ].map((path) => ({ path })),
      ).policyLockFiles,
    ).toEqual([]);
  });

  it("matches glob pathspecs across newlines and directory pathspecs only as directory prefixes", () => {
    const paths = [
      "apps/web/package.json",
      "we\nird/package.json",
      ".oxlintrc.json",
      "a\nb/.oxlintrc.json",
      "patches",
      "patches/foo.patch",
      "patches-old/foo.patch",
      "pnpm-lock.yaml",
    ];
    const plan = buildMergeExecutionPlan(paths.map((path) => ({ path })));
    expect(plan.policyLockFiles).toEqual([
      { path: ".oxlintrc.json", patterns: ["**/.oxlintrc*"] },
      { path: "a\nb/.oxlintrc.json", patterns: ["**/.oxlintrc*"] },
      { path: "apps/web/package.json", patterns: ["**/package.json"] },
      { path: "patches/foo.patch", patterns: ["patches/"] },
      { path: "pnpm-lock.yaml", patterns: ["pnpm-lock.yaml"] },
      { path: "we\nird/package.json", patterns: ["**/package.json"] },
    ]);
  });

  it.effect("keeps every pathspec listed by scripts/fork-hygiene-policy.sh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const policyPath = yield* path.fromFileUrl(
        new URL("./fork-hygiene-policy.sh", import.meta.url),
      );
      const policy = yield* fs.readFileString(policyPath);
      const block = /policy_paths=\(\n([\s\S]*?)\n\)/u.exec(policy)?.[1] ?? "";
      const listed = block
        .split("\n")
        .map((line) => line.trim().replaceAll("'", ""))
        .filter((line) => line.length > 0);
      expect(listed.length).toBeGreaterThan(20);
      expect(POLICY_LOCK_PATHSPECS).toEqual(listed);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("recommendedEffort", () => {
  it("grades ordinary buckets medium and delete, add-add, or orchestration and security buckets high", () => {
    const effortOf = (paths: ReadonlyArray<string>, status?: MergeConflictStatus) =>
      buildMergeExecutionPlan(paths.map((path) => ({ path, status }))).layer2_domains.map(
        (bucket) => [bucket.id, bucket.recommendedEffort],
      );

    expect(
      effortOf([
        "apps/server/src/provider/ClaudeAdapter.ts",
        "apps/web/src/components/Sidebar.tsx",
        "apps/mobile/src/screens/HomeScreen.tsx",
        "apps/desktop/src/main.ts",
        "apps/marketing/src/App.tsx",
        "apps/mobile-nitro/src/App.tsx",
      ]),
    ).toEqual([
      ["server", "medium"],
      ["web", "medium"],
      ["mobile", "medium"],
    ]);

    for (const status of [...MECHANICAL_FORBIDDEN_STATUSES, "AA"] as const) {
      expect(effortOf(["apps/server/src/provider/ClaudeAdapter.ts"], status), status).toEqual([
        ["server", "high"],
      ]);
      expect(effortOf(["apps/mobile/src/screens/HomeScreen.tsx"], status), status).toEqual([
        ["mobile", "high"],
      ]);
    }

    const hot: ReadonlyArray<readonly [path: string, domain: string]> = [
      ["apps/server/src/orchestration-v2/RunExecutionService.ts", "server"],
      ["apps/server/src/safeData/SafeDataService.ts", "server"],
      ["apps/server/src/provider/antigravityExternal/AntigravityRelay.ts", "server"],
      ["apps/server/src/projectMemory/ProjectMemoryAccessPolicy.ts", "server"],
      ["apps/server/src/persistence/NodeSqliteClient.ts", "server"],
      ["apps/web/src/components/settings/ProviderSettingsPanel.tsx", "web"],
      ["apps/web/src/components/settings/ProviderInstanceCard.tsx", "web"],
      ["apps/web/src/hooks/useComposerSend.ts", "web"],
    ];
    for (const [path, domain] of hot) {
      expect(effortOf([path]), path).toEqual([[domain, "high"]]);
    }

    expect(
      effortOf([
        "apps/server/src/provider/ClaudeAdapter.ts",
        "apps/server/src/persistence/NodeSqliteClient.ts",
        "apps/web/src/components/Sidebar.tsx",
      ]),
    ).toEqual([
      ["server", "high"],
      ["web", "medium"],
    ]);
  });
});

describe("parsePorcelainUnmerged", () => {
  it("reads all 7 unmerged statuses from status -z and skips plain, untracked, and rename records", () => {
    const raw = [
      "A  both.txt",
      "UU del2.txt",
      "UD gone.txt",
      "R  new.txt",
      "added.txt",
      "D  old.txt",
      "?? merge.log",
      " M c.txt",
      "M  staged.txt",
      "RM renamed-modified.txt",
      "orig.txt",
      "CM copied.txt",
      "cp-orig.txt",
      "R  moved.txt",
      "UU phantom.txt",
      "AA dir/with space/aa.txt",
      "DU du.txt",
      "DD dd.txt",
      "AU au.txt",
      "UA ua.txt",
      "UU",
      "",
    ].join("\0");
    expect(parsePorcelainUnmerged(raw)).toEqual([
      { status: "AU", path: "au.txt" },
      { status: "DD", path: "dd.txt" },
      { status: "UU", path: "del2.txt" },
      { status: "AA", path: "dir/with space/aa.txt" },
      { status: "DU", path: "du.txt" },
      { status: "UD", path: "gone.txt" },
      { status: "UA", path: "ua.txt" },
    ]);
    for (const status of ["UU", "AA", "UD", "DU", "DD", "AU", "UA"] as const) {
      expect(parsePorcelainUnmerged(`${status} x.ts\0`)).toEqual([{ status, path: "x.ts" }]);
    }
    expect(parsePorcelainUnmerged("")).toEqual([]);
  });

  it("treats the second path as the rename or copy origin whenever either status column is R or C", () => {
    expect(parsePorcelainUnmerged(" R dest\0UU fake\0")).toEqual([]);
    expect(parsePorcelainUnmerged("MC copied.ts\0UU fake\0AA real.ts\0")).toEqual([
      { status: "AA", path: "real.ts" },
    ]);
    expect(parsePorcelainUnmerged("RM moved.ts\0UD fake.txt\0UA real.ts\0")).toEqual([
      { status: "UA", path: "real.ts" },
    ]);
  });
});

describe("merge plan CLI surface", () => {
  it("parses --plan and --worktree-conflicts without changing the documented defaults", () => {
    expect(parseRadarArgs(["--plan"])).toEqual({
      ok: true,
      options: {
        upstream: "origin/main",
        head: "HEAD",
        history: 6,
        json: false,
        help: false,
        plan: true,
      },
    });
    expect(
      parseRadarArgs(["--plan", "--worktree-conflicts", "--json", "--history", "0", "--head", "x"]),
    ).toEqual({
      ok: true,
      options: {
        upstream: "origin/main",
        head: "x",
        history: 0,
        json: true,
        help: false,
        plan: true,
        worktreeConflicts: true,
      },
    });
    expect(parseRadarArgs(["--worktree-conflicts"]).ok).toBe(true);
    const implied = parseRadarArgs(["--worktree-conflicts"]);
    expect(implied.ok && implied.options.plan).toBe(true);
    expect(parseRadarArgs(["--plan", "--fetch"]).ok).toBe(false);
    expect(HELP_TEXT).toContain("--plan");
    expect(HELP_TEXT).toContain("--worktree-conflicts");
  });

  it("renders every layer, gate, risk, and policy lock as text and JSON", () => {
    const plan = buildMergeExecutionPlan(
      [
        { path: "apps/web/src/i18n/translations/zh.json" },
        { path: "pnpm-lock.yaml" },
        { path: "packages/contracts/src/thread.ts" },
        { path: "apps/web/src/hooks/useComposerSend.ts" },
        { path: "apps/web/src/components/Sidebar.test.tsx" },
        { path: "apps/server/src/persistence/Migrations/212_Fork.ts", status: "UD" },
        { path: "vite.config.ts" },
      ],
      { mergeBase: SHA_A },
    );
    const report: MergePlanReport = {
      source: "worktree",
      head: "HEAD",
      upstream: "MERGE_HEAD",
      headSha: SHA_B,
      upstreamSha: SHA_C,
      mergeBase: SHA_A,
      mergeActive: true,
      hints: ["hint one"],
      plan,
    };
    const text = formatMergePlanReport(report);
    const expectedLines = [
      "Merge execution plan: HEAD -> MERGE_HEAD (source: worktree, merge active: yes)",
      `  head=${SHA_B.slice(0, 12)} upstream=${SHA_C.slice(0, 12)} merge-base=${SHA_A.slice(0, 12)}`,
      "  hint: hint one",
      "Conflicts: 7 files (layer0 mechanical: 2, layer1 contracts: 2, layer2 domains: 3)",
      "Layer 0 mechanical (no LLM):",
      "  i18nCatalogs (1):",
      "    - UU apps/web/src/i18n/translations/zh.json",
      `    command: node scripts/i18n-merge-upstream.ts --base ${SHA_A} --ours HEAD --theirs MERGE_HEAD --write`,
      "  lockfile (1):",
      "    - UU pnpm-lock.yaml",
      "    command: vp i",
      "    note: align workspace dependency versions across package.json files first, then run once for the whole workspace",
      "Layer 1 contracts (single lane, finish before Layer 2): 2",
      "    - UU packages/contracts/src/thread.ts",
      "Layer 2 domains (max 3 parallel):",
      "  server (1, effort: high):",
      "  web (2, effort: high):",
      "Layer 3 gates (single pass, none skippable):",
      "  - targeted-tests: vp test run apps/web/src/components/Sidebar.test.tsx",
      "  - check: vp run check",
      "  - i18n-check: node scripts/i18n-check.ts",
      "  - agent-context-budget-test: vp test run apps/server/src/provider/AgentContextBudget.test.ts",
      "  - commit: git commit",
      "  - fork-hygiene: node scripts/check-fork-hygiene.ts",
      "High-risk files: 1",
      "  - UD apps/server/src/persistence/Migrations/212_Fork.ts: deleted by theirs (upstream) and modified by ours (HEAD) (escalated out of layer0 migrations)",
      "Policy-lock files: 2",
      "  - pnpm-lock.yaml (pnpm-lock.yaml)",
      "  - vite.config.ts (vite.config.*)",
      `  ${POLICY_LOCK_REMINDER}`,
    ];
    const lines = text.split("\n");
    for (const line of expectedLines) {
      expect(lines, line).toContain(line);
    }

    const json = JSON.parse(JSON.stringify(report));
    expect(json.plan.layer0_mechanical.map((bucket: { id: string }) => bucket.id)).toEqual([
      "i18nCatalogs",
      "lockfile",
    ]);
    expect(json.plan.layer0_mechanical[0]).not.toHaveProperty("note");
    expect(json.plan.layer0_mechanical[1].note).toContain("once");
    expect(json.plan.layer2_domains).toEqual([
      expect.objectContaining({ id: "server", recommendedEffort: "high" }),
      expect.objectContaining({ id: "web", recommendedEffort: "high" }),
    ]);
    expect(json.plan.maxParallelDomains).toBe(MAX_PARALLEL_DOMAINS);
    expect(json.hints).toEqual(["hint one"]);

    const emptyText = formatMergePlanReport({
      ...report,
      source: "forecast",
      upstream: "origin/main",
      upstreamSha: null,
      mergeActive: false,
      hints: [],
      plan: buildMergeExecutionPlan([]),
    });
    expect(emptyText).toContain(
      "Merge execution plan: HEAD -> origin/main (source: forecast, merge active: no)",
    );
    expect(emptyText).toContain("upstream=n/a");
    expect(emptyText).toContain(
      "Conflicts: 0 files (layer0 mechanical: 0, layer1 contracts: 0, layer2 domains: 0)",
    );
    expect(emptyText).toContain("Layer 0 mechanical (no LLM):\n  none");
    expect(emptyText).toContain("Layer 2 domains (max 3 parallel):\n  none");
    expect(emptyText).toContain(
      "  - targeted-tests: vp test run <tests covering the resolved files>",
    );
    expect(emptyText).not.toContain(POLICY_LOCK_REMINDER);
  });
});

describe("merge plan report against git", () => {
  it.effect(
    "plans identical real statuses from the forecast and the live merge, quarantining mixed-risk groups",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const dir = yield* fs.makeTempDirectoryScoped();

        const git = Effect.fn("radarPlanTest.git")(function* (args: ReadonlyArray<string>) {
          const proc = yield* spawner.spawn(
            ChildProcess.make("git", ["-c", "core.hooksPath=/dev/null", ...args], {
              cwd: dir,
              stdin: "ignore",
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(proc.stdout)),
              Stream.mkString(Stream.decodeText(proc.stderr)),
              proc.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return { status: Number(exitCode), stdout: stdout.trim(), stderr };
        });
        const gitOk = (args: ReadonlyArray<string>) =>
          git(args).pipe(
            Effect.flatMap((result) =>
              result.status === 0
                ? Effect.succeed(result.stdout)
                : Effect.die(new Error(`git ${args.join(" ")} failed: ${result.stderr}`)),
            ),
          );
        const write = (relPath: string, content: string) =>
          fs.writeFileString(path.join(dir, relPath), content);
        const planOptions = (extra: ReadonlyArray<string>) => {
          const parsed = parseRadarArgs(["--plan", "--history", "0", ...extra]);
          if (!parsed.ok) throw new Error(parsed.error);
          return parsed.options;
        };
        const migrationsRegistry = MIGRATIONS_REGISTRY;
        const conflictedPaths = [
          "a.json",
          migrationsRegistry,
          "apps/web/src/i18n/translations/en.json",
          "apps/web/src/i18n/translations/zh.json",
          "b.json",
          "c.txt",
          "old.json",
          "packages/contracts/src/thread.ts",
        ];
        const expectedStatuses = [
          { path: "a.json", status: "UA" },
          { path: migrationsRegistry, status: "UU" },
          { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
          { path: "apps/web/src/i18n/translations/zh.json", status: "UU" },
          { path: "b.json", status: "AU" },
          { path: "c.txt", status: "UU" },
          { path: "old.json", status: "DD" },
          { path: "packages/contracts/src/thread.ts", status: "UU" },
        ];
        const expectedAssignments = [
          "layer1_contracts\0a.json",
          `layer2_domains.server\0${migrationsRegistry}`,
          "layer2_domains.web\0apps/web/src/i18n/translations/en.json",
          "layer2_domains.web\0apps/web/src/i18n/translations/zh.json",
          "layer1_contracts\0b.json",
          "layer1_contracts\0c.txt",
          "layer1_contracts\0old.json",
          "layer1_contracts\0packages/contracts/src/thread.ts",
        ].toSorted();
        const quarantineHint = withheldHint(
          "i18nCatalogs",
          "UD apps/web/src/i18n/translations/en.json",
          2,
        );
        const migrationsHint = MIGRATIONS_REGISTRY_HINT;
        const expectRealStatuses = (report: MergePlanReport) => {
          const { plan } = report;
          expect(plan.inputPaths).toEqual(conflictedPaths);
          expect(bucketAssignments(plan)).toEqual(expectedAssignments);
          const routed = [
            ...plan.layer0_mechanical.flatMap((bucket) => bucket.files),
            ...plan.layer1_contracts,
            ...plan.layer2_domains.flatMap((bucket) => bucket.files),
          ];
          expect(routed).toHaveLength(expectedStatuses.length);
          for (const expected of expectedStatuses) {
            expect(
              routed.find((file) => file.path === expected.path),
              expected.path,
            ).toEqual(expected);
          }
          expect(plan.layer0_mechanical).toEqual([]);
          expect(plan.quarantinedBuckets).toEqual([
            {
              id: "i18nCatalogs",
              files: [
                { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
                { path: "apps/web/src/i18n/translations/zh.json", status: "UU" },
              ],
            },
          ]);
          expect(plan.layer2_domains).toEqual([
            {
              id: "server",
              files: [{ path: migrationsRegistry, status: "UU" }],
              recommendedEffort: "high",
            },
            {
              id: "web",
              files: [
                { path: "apps/web/src/i18n/translations/en.json", status: "UD" },
                { path: "apps/web/src/i18n/translations/zh.json", status: "UU" },
              ],
              recommendedEffort: "high",
            },
          ]);
          expect(plan.highRiskFiles).toEqual([
            {
              path: "a.json",
              status: "UA",
              reason: "added by theirs (upstream) in an asymmetric conflict",
              escalatedFrom: null,
            },
            {
              path: "apps/web/src/i18n/translations/en.json",
              status: "UD",
              reason: "deleted by theirs (upstream) and modified by ours (HEAD)",
              escalatedFrom: "i18nCatalogs",
            },
            {
              path: "b.json",
              status: "AU",
              reason: "added by ours (HEAD) in an asymmetric conflict",
              escalatedFrom: null,
            },
            {
              path: "old.json",
              status: "DD",
              reason: "deleted by both sides",
              escalatedFrom: null,
            },
          ]);
          expect(report.hints).toEqual([quarantineHint, migrationsHint]);
          expect(() => assertDisjointPlan(plan)).not.toThrow();
          const text = formatMergePlanReport(report);
          expect(text).toContain(
            "Conflicts: 8 files (layer0 mechanical: 0, layer1 contracts: 5, layer2 domains: 3)",
          );
          expect(text).toContain("Layer 0 mechanical (no LLM):\n  none");
          expect(text).not.toContain("i18n-merge-upstream.ts");
          expect(text).not.toContain("migrations-shift-upstream.ts --write");
          expect(JSON.parse(JSON.stringify(report)).plan.quarantinedBuckets).toHaveLength(1);
        };

        yield* gitOk(["init", "-q", "-b", "main"]);
        yield* gitOk(["config", "user.email", "radar@example.com"]);
        yield* gitOk(["config", "user.name", "radar"]);
        yield* fs.makeDirectory(path.join(dir, "apps/web/src/i18n/translations"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(dir, "packages/contracts/src"), { recursive: true });
        yield* fs.makeDirectory(path.join(dir, "apps/server/src/persistence"), { recursive: true });
        yield* write("c.txt", "base\n");
        yield* write("old.json", "unique old content that rename detection can follow\n");
        yield* write("apps/web/src/i18n/translations/zh.json", "{}\n");
        yield* write("apps/web/src/i18n/translations/en.json", '{"k":"base"}\n');
        yield* write("packages/contracts/src/thread.ts", "export const a = 1;\n");
        yield* write(migrationsRegistry, "export const migrations = [140];\n");
        yield* gitOk(["add", "."]);
        yield* gitOk(["commit", "-qm", "base"]);
        const base = yield* gitOk(["rev-parse", "HEAD"]);

        yield* gitOk(["checkout", "-qb", "topic"]);
        yield* gitOk(["mv", "old.json", "a.json"]);
        yield* gitOk(["rm", "-q", "apps/web/src/i18n/translations/en.json"]);
        yield* write("c.txt", "topic\n");
        yield* write("apps/web/src/i18n/translations/zh.json", '{"a":1}\n');
        yield* write("packages/contracts/src/thread.ts", "export const a = 2;\n");
        yield* write(migrationsRegistry, "export const migrations = [140, 145];\n");
        yield* gitOk(["add", "."]);
        yield* gitOk(["commit", "-qm", "topic"]);
        const topic = yield* gitOk(["rev-parse", "HEAD"]);
        yield* gitOk(["update-ref", "refs/remotes/origin/main", topic]);

        yield* gitOk(["checkout", "-qb", "fork", base]);
        yield* gitOk(["mv", "old.json", "b.json"]);
        yield* write("c.txt", "fork\n");
        yield* write("apps/web/src/i18n/translations/en.json", '{"k":"fork"}\n');
        yield* write("apps/web/src/i18n/translations/zh.json", '{"a":3}\n');
        yield* write("packages/contracts/src/thread.ts", "export const a = 3;\n");
        yield* write(migrationsRegistry, "export const migrations = [140, 146];\n");
        yield* gitOk(["add", "."]);
        yield* gitOk(["commit", "-qm", "fork"]);

        const forecast = yield* buildMergePlanReport(dir, planOptions([]));
        expect(forecast.ok).toBe(true);
        if (!forecast.ok) return;
        expect(forecast.report.source).toBe("forecast");
        expect(forecast.report.mergeActive).toBe(false);
        expect(forecast.report.upstream).toBe("origin/main");
        expect(forecast.report.upstreamSha).toBe(topic);
        expect(forecast.report.mergeBase).toBe(base);
        expectRealStatuses(forecast.report);
        expect(forecast.report.plan.layer3_gates[0]?.command).toBe(
          "vp test run <tests covering the resolved files>",
        );

        const idle = yield* buildMergePlanReport(dir, planOptions(["--worktree-conflicts"]));
        expect(idle.ok && idle.report.plan.inputPaths).toEqual([]);
        if (idle.ok) {
          expect(idle.report.source).toBe("worktree");
          expect(idle.report.mergeActive).toBe(false);
          expect(idle.report.hints).toEqual([
            "no MERGE_HEAD: no merge is in progress, so the worktree has no live unmerged entries",
          ]);
        }

        const merge = yield* git(["merge", "topic"]);
        expect(merge.status).toBe(1);

        const worktree = yield* buildMergePlanReport(dir, planOptions(["--worktree-conflicts"]));
        expect(worktree.ok).toBe(true);
        if (!worktree.ok) return;
        expect(worktree.report.source).toBe("worktree");
        expect(worktree.report.mergeActive).toBe(true);
        expect(worktree.report.upstream).toBe("MERGE_HEAD");
        expect(worktree.report.upstreamSha).toBe(topic);
        expect(worktree.report.mergeBase).toBe(base);
        expectRealStatuses(worktree.report);
        expect(worktree.report.plan).toEqual(forecast.report.plan);

        const duringMerge = yield* buildMergePlanReport(dir, planOptions([]));
        expect(duringMerge.ok && duringMerge.report.mergeActive).toBe(true);
        if (duringMerge.ok) {
          expect(duringMerge.report.source).toBe("forecast");
          expect(duringMerge.report.hints).toEqual([
            "MERGE_HEAD is present: pass --worktree-conflicts to plan from the active merge's real unmerged entries",
            quarantineHint,
            migrationsHint,
          ]);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
