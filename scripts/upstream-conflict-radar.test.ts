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
  categorizeConflictPath,
  categoryStats,
  formatRadarReport,
  isNestedUpstreamMerge,
  parseMergeLog,
  parseMergeTreeOutput,
  parseMergeTreeZ,
  parseNameStatusZ,
  parseNullSeparatedPaths,
  parseRadarArgs,
  type RadarReport,
} from "./upstream-conflict-radar.ts";

const TREE_SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA_A = "1111111111111111111111111111111111111111";
const SHA_B = "2222222222222222222222222222222222222222";
const SHA_C = "3333333333333333333333333333333333333333";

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
