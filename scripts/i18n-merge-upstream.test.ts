import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  attributeAddedEnglishKeys,
  extractStaticSegments,
  formatCatalogJson,
  mergeCatalogs,
  parseAppsFlag,
  parseCatalogJson,
  runMergeCommandEffect,
  runMergeProgram,
  runMixedKeyProgram,
  type Catalog,
  type JsonValue,
} from "./i18n-merge-upstream.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const mergeOne = (
  base: Catalog,
  ours: Catalog,
  theirs: Catalog,
  options?: { prefer?: "ours" | "theirs"; pruneToKeys?: ReadonlySet<string> },
) =>
  mergeCatalogs({
    file: "apps/web/src/i18n/translations/zh.json",
    locale: "zh",
    base,
    ours,
    theirs,
    prefer: options?.prefer ?? "ours",
    ...(options?.pruneToKeys ? { pruneToKeys: options.pruneToKeys } : {}),
  });

describe("i18n-merge-upstream pure logic", () => {
  it("inherits upstream-only additions and deletions when fork left them unchanged", () => {
    const result = mergeOne(
      { stale: "Old", bothUnchanged: "Same" },
      { stale: "Old", bothUnchanged: "Same" },
      { upNew: "New upstream", bothUnchanged: "Same" },
    );
    assert.deepStrictEqual(result.catalog, {
      bothUnchanged: "Same",
      upNew: "New upstream",
    });
    assert.strictEqual(result.conflicts.length, 0);
    assert.strictEqual(result.stats.inherited, 1);
    assert.strictEqual(result.stats.removed, 1);
    assert.strictEqual(result.stats.unchanged, 1);
  });

  it("preserves fork-only additions, modifications, and deletions", () => {
    const result = mergeOne(
      { mod: "Base", del: "BaseDel", modUp: "BaseUp" },
      { mod: "ForkMod", forkNew: "ForkNew", modUp: "BaseUp" },
      { mod: "Base", del: "BaseDel", modUp: "UpstreamMod" },
    );
    assert.deepStrictEqual(result.catalog, {
      mod: "ForkMod",
      forkNew: "ForkNew",
      modUp: "UpstreamMod",
    });
    assert.strictEqual(result.conflicts.length, 0);
    assert.strictEqual(result.stats.forkOnly, 2);
    assert.strictEqual(result.stats.inherited, 1);
    assert.strictEqual(result.stats.removed, 1);
  });

  it("converges identical both-added and both-modified values without conflicts", () => {
    const added = ["Agent turn stopped: ", ["_gt_1"]];
    const result = mergeOne(
      { bothMod: "old" },
      { bothMod: "new", sharedAdd: added },
      { bothMod: "new", sharedAdd: added },
    );
    assert.deepStrictEqual(result.catalog, { bothMod: "new", sharedAdd: added });
    assert.strictEqual(result.conflicts.length, 0);
    assert.strictEqual(result.stats.converged, 2);
  });

  it("reports same-key different-value conflicts with structured fields and keeps ours by default", () => {
    const result = mergeOne(
      { conflict: "base" },
      { conflict: "fork value", extra: 1 },
      { conflict: "upstream value" },
    );
    assert.deepStrictEqual(result.catalog, { conflict: "fork value", extra: 1 });
    assert.strictEqual(result.stats.conflicts, 1);
    assert.deepStrictEqual(result.conflicts, [
      {
        file: "apps/web/src/i18n/translations/zh.json",
        locale: "zh",
        key: "conflict",
        kind: "both_modified",
        base: "base",
        ours: "fork value",
        theirs: "upstream value",
        resolvedWith: "ours",
      },
    ]);
  });

  it("honors prefer=theirs and reports both_added conflicts", () => {
    const bothMod = mergeOne({ k: "b" }, { k: "o" }, { k: "t" }, { prefer: "theirs" });
    assert.deepStrictEqual(bothMod.catalog, { k: "t" });
    assert.strictEqual(bothMod.conflicts[0]?.resolvedWith, "theirs");

    const bothAdded = mergeOne({}, { k: "o" }, { k: "t" }, { prefer: "theirs" });
    assert.deepStrictEqual(bothAdded.catalog, { k: "t" });
    assert.strictEqual(bothAdded.conflicts[0]?.kind, "both_added");
  });

  it("handles delete-vs-modify conflicts without silently losing either side", () => {
    const keepOursDelete = mergeOne({ k: "base" }, {}, { k: "theirs modified" });
    assert.deepStrictEqual(keepOursDelete.catalog, {});
    assert.deepStrictEqual(keepOursDelete.conflicts[0], {
      file: "apps/web/src/i18n/translations/zh.json",
      locale: "zh",
      key: "k",
      kind: "delete_modified",
      base: "base",
      ours: null,
      theirs: "theirs modified",
      resolvedWith: "deleted",
    });

    const preferTheirsKeeps = mergeOne(
      { k: "base" },
      {},
      { k: "theirs modified" },
      { prefer: "theirs" },
    );
    assert.deepStrictEqual(preferTheirsKeeps.catalog, { k: "theirs modified" });
    assert.strictEqual(preferTheirsKeeps.conflicts[0]?.resolvedWith, "theirs");
  });

  it("compares ICU branches and object keys order-insensitively and array parts positionally", () => {
    const icuA = ["count", "plural", { one: "# item", other: "# items" }];
    const icuB = ["count", "plural", { other: "# items", one: "# item" }];
    const tagA = { i: 1, v: "bold" };
    const tagB = { v: "bold", i: 1 };
    const eqResult = mergeOne(
      { icu: icuA, tag: tagA },
      { icu: icuB, tag: tagB },
      { icu: icuB, tag: tagB },
    );
    assert.strictEqual(eqResult.conflicts.length, 0);
    assert.strictEqual(eqResult.stats.unchanged, 2);

    const arrBase = ["Hello ", ["_gt_1"]];
    const arrOurs = ["_gt_1", ["_gt_1"]];
    const arrTheirs = ["_gt_1", ["_gt_1"]];
    assert.strictEqual(
      mergeOne({ p: arrBase }, { p: arrOurs }, { p: arrTheirs }).conflicts.length,
      0,
    );

    const reorderedOurs = [["B"], " then ", ["A"]];
    const reorderedTheirs = [["A"], " then ", ["B"]];
    const arrConflict = mergeOne({ p: ["start"] }, { p: reorderedOurs }, { p: reorderedTheirs });
    assert.strictEqual(arrConflict.conflicts.length, 1);
    assert.deepStrictEqual(arrConflict.catalog.p, reorderedOurs);
  });

  it("does not mutate frozen input catalogs", () => {
    const freeze = (obj: Record<string, JsonValue>) => Object.freeze(obj);
    const result = mergeOne(freeze({ a: "x" }), freeze({ a: "ours" }), freeze({ a: "theirs" }));
    assert.strictEqual(result.conflicts.length, 1);
    assert.deepStrictEqual(result.catalog, { a: "ours" });
  });

  it("prunes keys outside pruneToKeys without emitting stale-key conflicts", () => {
    const result = mergeOne(
      { keep: "k", drop: "k" },
      { keep: "ours", drop: "stale-fork" },
      { keep: "theirs" },
      { pruneToKeys: new Set(["keep"]) },
    );
    assert.deepStrictEqual(result.catalog, { keep: "ours" });
    assert.strictEqual(result.stats.conflicts, 1);
    assert.strictEqual(result.stats.pruned, 1);
  });

  it("formats catalogs deterministically with sorted keys, 2-space indent, and stable round-trip", () => {
    const a = { z: "last", a: ["Hi ", ["_gt_1"]], m: { b: 1, a: 2 } };
    const b = { m: { a: 2, b: 1 }, a: ["Hi ", ["_gt_1"]], z: "last" };
    const formattedA = formatCatalogJson(a);
    assert.strictEqual(formattedA, formatCatalogJson(b));
    assert.ok(formattedA.endsWith("\n"));
    assert.ok(formattedA.includes('\n  "a": ['));
    assert.ok(formattedA.indexOf('"a"') < formattedA.indexOf('"m"'));
    assert.ok(formattedA.indexOf('"m"') < formattedA.indexOf('"z"'));
    assert.strictEqual(formatCatalogJson(parseCatalogJson(formattedA, "test")), formattedA);
  });

  it("extracts only static GT segments and attributes new English keys to source categories", () => {
    const segments = extractStaticSegments(["did not finish within ", ["_gt_1"], " minutes"]);
    assert.deepStrictEqual(segments, ["did not finish within ", " minutes"]);

    const attribution = attributeAddedEnglishKeys({
      addedEnValues: {
        kFork: "Fork exclusive label",
        kMixed: "Mixed upstream label",
        kBoth: "Shared mixed label",
        kUnknown: "Unmatched label",
      },
      forkOnlySources: {
        "apps/web/src/fork.ts": "gt`Fork exclusive label`; gt`Shared mixed label`;",
      },
      mixedSources: {
        "apps/web/src/mixed.ts": "gt`Mixed upstream label`; gt`Shared mixed label`;",
      },
    });
    assert.deepStrictEqual(attribution.forkOnlyKeys, ["kFork"]);
    assert.deepStrictEqual(attribution.mixedKeys, ["kBoth", "kMixed"]);
    assert.deepStrictEqual(attribution.unmatchedKeys, ["kUnknown"]);
  });

  it("parses --apps values strictly and rejects unknown apps", () => {
    assert.deepStrictEqual(parseAppsFlag("web,mobile"), ["web", "mobile"]);
    assert.deepStrictEqual(parseAppsFlag("web,web,desktop"), ["web", "desktop"]);
    assert.throws(() => parseAppsFlag("web,unknown"));
    assert.throws(() => parseAppsFlag(""));
  });
});

const execGit = Effect.fn("test.execGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const res = yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* spawner.spawn(
        ChildProcess.make("git", [...args], { cwd, stdin: "ignore" }),
      );
      const collect = <E>(s: Stream.Stream<Uint8Array, E>) =>
        s.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (acc, chunk) => acc + chunk,
          ),
        );
      const [stdout, stderr, code] = yield* Effect.all(
        [collect(proc.stdout), collect(proc.stderr), proc.exitCode],
        { concurrency: "unbounded" },
      );
      return { code: Number(code), stdout, stderr };
    }),
  );
  if (res.code !== 0) {
    return yield* Effect.die(new Error(`git ${args.join(" ")} failed: ${res.stderr}`));
  }
  return res.stdout.trim();
});

const writeCatalog = Effect.fn("test.writeCatalog")(function* (
  root: string,
  relPath: string,
  value: Catalog,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absPath = path.join(root, relPath);
  yield* fs.makeDirectory(path.dirname(absPath), { recursive: true });
  yield* fs.writeFileString(absPath, JSON.stringify(value, null, 2) + "\n");
});

const commitAll = Effect.fn("test.commitAll")(function* (root: string, message: string) {
  yield* execGit(root, ["add", "-A"]);
  yield* execGit(root, [
    "-c",
    "user.name=TrackB Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    message,
  ]);
});

const EN_PATH = "apps/web/src/i18n/translations/en.json";
const ZH_PATH = "apps/web/src/i18n/translations/zh.json";

const setupForkRepo = Effect.fn("test.setupForkRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* execGit(root, ["init", "-q", "-b", "main"]);
  yield* writeCatalog(root, EN_PATH, {
    keep: "Keep",
    stale: "Stale",
    forkDel: "ForkDel",
    upMod: "UpModBase",
    bothSame: "BothBase",
    conflict: "ConflictBase",
    conflictDel: "ConflictDelBase",
  });
  yield* writeCatalog(root, ZH_PATH, {
    keep: "保留",
    stale: "过时",
    forkDel: "分叉删除",
    upMod: "上游改底",
    bothSame: "同值底",
    conflict: "冲突底",
    conflictDel: "冲突删底",
  });
  const srcDir = "apps/web/src/mixed.ts";
  yield* fs.writeFileString(path.join(root, srcDir), "export const a = 'Base label';\n");
  yield* commitAll(root, "base");
  yield* execGit(root, ["tag", "base"]);

  // Fork branch changes
  yield* writeCatalog(root, EN_PATH, {
    keep: "Keep",
    forkNew: "Fork new key",
    forkOnlyEn: "Fork only en",
    upMod: "UpModBase",
    bothSame: "Both same",
    conflict: "Fork conflict",
  });
  yield* writeCatalog(root, ZH_PATH, {
    keep: "保留",
    forkNew: "分叉新增",
    upMod: "上游改底",
    bothSame: "同值合并",
    conflict: "分叉冲突",
    staleZhOnly: "仅分叉遗留",
  });
  yield* fs.writeFileString(
    path.join(root, srcDir),
    "export const a = 'Base label'; export const b = 'Mixed new English key';\n",
  );
  yield* fs.makeDirectory(path.join(root, "apps/web/src"), { recursive: true });
  yield* fs.writeFileString(
    path.join(root, "apps/web/src/forkOnly.ts"),
    "export const c = 'Fork-only English key';\n",
  );
  yield* commitAll(root, "fork");

  // Upstream branch from base
  yield* execGit(root, ["checkout", "-q", "-b", "upstream", "base"]);
  yield* writeCatalog(root, EN_PATH, {
    keep: "Keep",
    forkDel: "ForkDel",
    upNew: "Upstream new key",
    upMod: "UpModTheirs",
    bothSame: "Both same",
    conflict: "Theirs conflict",
    conflictDel: "ConflictDelBase",
  });
  yield* writeCatalog(root, ZH_PATH, {
    keep: "保留",
    forkDel: "分叉删除",
    upNew: "上游新增",
    upMod: "上游修改后",
    bothSame: "同值合并",
    conflict: "上游冲突",
    conflictDel: "上游改但分叉删",
  });
  yield* commitAll(root, "upstream");
  yield* execGit(root, ["tag", "theirs"]);

  // Return worktree to fork branch and add an uncommitted fork change in en.json and zh.json
  yield* execGit(root, ["checkout", "-q", "main"]);
  const currentEn = parseCatalogJson(yield* fs.readFileString(path.join(root, EN_PATH)), "fork en");
  yield* writeCatalog(root, EN_PATH, {
    ...currentEn,
    uncommittedFork: "Uncommitted fork en",
  });
  const currentZh = parseCatalogJson(yield* fs.readFileString(path.join(root, ZH_PATH)), "fork zh");
  yield* writeCatalog(root, ZH_PATH, {
    ...currentZh,
    uncommittedFork: "未提交分叉",
  });
  return root;
});

it.layer(NodeServices.layer)("i18n-merge-upstream git integration", (it) => {
  it.effect(
    "merges across refs and worktree by key without touching disk in dry-run, then writes deterministically",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* setupForkRepo();
          const zhAbs = path.join(root, ZH_PATH);
          const enAbs = path.join(root, EN_PATH);
          const beforeZh = yield* fs.readFileString(zhAbs);

          const dry = yield* runMergeProgram(root, {
            base: "base",
            theirs: "theirs",
            ours: "worktree",
            apps: ["web"],
            write: false,
            prefer: "ours",
            pruneActiveKeys: false,
          });
          assert.strictEqual(yield* fs.readFileString(zhAbs), beforeZh);
          assert.strictEqual(dry.writtenFiles.length, 0);
          assert.strictEqual(dry.conflicts.length, 3);
          assert.deepStrictEqual(dry.conflicts.map((c) => `${c.locale}:${c.key}`).sort(), [
            "en:conflict",
            "zh:conflict",
            "zh:conflictDel",
          ]);
          const delConflict = dry.conflicts.find((c) => c.key === "conflictDel")!;
          assert.strictEqual(delConflict.kind, "delete_modified");
          assert.strictEqual(delConflict.ours, null);
          assert.strictEqual(delConflict.theirs, "上游改但分叉删");
          assert.strictEqual(delConflict.resolvedWith, "deleted");

          const writeOpts = {
            base: "base",
            theirs: "theirs",
            ours: "worktree",
            apps: ["web"] as const,
            write: true,
            prefer: "ours" as const,
            pruneActiveKeys: false,
          };
          const written = yield* runMergeProgram(root, writeOpts);
          assert.ok(written.writtenFiles.includes(ZH_PATH));
          assert.ok(written.writtenFiles.includes(EN_PATH));

          const mergedEn = parseCatalogJson(yield* fs.readFileString(enAbs), "merged en");
          assert.deepStrictEqual(mergedEn, {
            keep: "Keep",
            forkNew: "Fork new key",
            forkOnlyEn: "Fork only en",
            uncommittedFork: "Uncommitted fork en",
            upNew: "Upstream new key",
            upMod: "UpModTheirs",
            bothSame: "Both same",
            conflict: "Fork conflict",
          });

          const mergedZh = parseCatalogJson(yield* fs.readFileString(zhAbs), "merged zh");
          assert.deepStrictEqual(mergedZh, {
            keep: "保留",
            forkNew: "分叉新增",
            upNew: "上游新增",
            upMod: "上游修改后",
            bothSame: "同值合并",
            conflict: "分叉冲突",
            staleZhOnly: "仅分叉遗留",
            uncommittedFork: "未提交分叉",
          });

          const secondWrite = yield* runMergeProgram(root, writeOpts);
          assert.deepStrictEqual(secondWrite.changedFiles, []);
          assert.deepStrictEqual(secondWrite.writtenFiles, []);

          const pruned = yield* runMergeProgram(root, {
            ...writeOpts,
            write: false,
            pruneActiveKeys: true,
          });
          assert.strictEqual(pruned.conflicts.filter((c) => c.key === "staleZhOnly").length, 0);
          assert.ok(pruned.totals.pruned > 0);

          const report = yield* runMixedKeyProgram(root, "base", "worktree", ["web"]);
          const appReport = report.apps[0]!;
          assert.strictEqual(appReport.app, "web");
          assert.ok(appReport.forkOnly.files.includes("apps/web/src/forkOnly.ts"));
          assert.ok(appReport.mixed.files.includes("apps/web/src/mixed.ts"));
        }),
      ),
  );

  it.effect("sets exit code 1 on conflicts and applies prefer/prune options only with write", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* setupForkRepo();
        const originalExitCode = process.exitCode;
        const restoreExit = Effect.sync(() => {
          process.exitCode = originalExitCode;
        });
        const baseFlags = {
          base: "base",
          theirs: "theirs",
          ours: "worktree",
          apps: "web",
          prefer: "ours" as const,
          json: false,
          reportMixedKeys: false,
        };

        yield* Effect.gen(function* () {
          process.exitCode = 0;
          yield* runMergeCommandEffect(root, {
            ...baseFlags,
            write: false,
            pruneActiveKeys: false,
          });
          assert.strictEqual(process.exitCode, 1);

          process.exitCode = 0;
          yield* runMergeCommandEffect(root, {
            ...baseFlags,
            prefer: "theirs",
            write: true,
            pruneActiveKeys: false,
          });
          assert.strictEqual(process.exitCode, 1);
          const zhTheirs = parseCatalogJson(
            yield* fs.readFileString(path.join(root, ZH_PATH)),
            "theirs zh",
          );
          assert.strictEqual(zhTheirs["conflict"], "上游冲突");
          assert.strictEqual(zhTheirs["conflictDel"], "上游改但分叉删");

          yield* runMergeCommandEffect(root, {
            ...baseFlags,
            prefer: "ours",
            write: true,
            pruneActiveKeys: true,
          });
          const zhPruned = parseCatalogJson(
            yield* fs.readFileString(path.join(root, ZH_PATH)),
            "pruned zh",
          );
          assert.ok(!("staleZhOnly" in zhPruned));
        }).pipe(Effect.ensuring(restoreExit));
      }),
    ),
  );

  it.effect("runs real CLI entry in read-only dry-run with expected exit codes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
        const scriptPath = path.join(repoRoot, "scripts/i18n-merge-upstream.ts");

        const runCli = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const proc = yield* spawner.spawn(
                ChildProcess.make(process.execPath, [scriptPath, ...args], {
                  cwd: repoRoot,
                  stdin: "ignore",
                }),
              );
              const collect = <E>(s: Stream.Stream<Uint8Array, E>) =>
                s.pipe(
                  Stream.decodeText(),
                  Stream.runFold(
                    () => "",
                    (acc, chunk) => acc + chunk,
                  ),
                );
              const [stdout, , code] = yield* Effect.all(
                [collect(proc.stdout), collect(proc.stderr), proc.exitCode],
                { concurrency: "unbounded" },
              );
              return { code: Number(code), stdout };
            }),
          );

        const clean = yield* runCli([
          "--base",
          "HEAD",
          "--theirs",
          "HEAD",
          "--ours",
          "HEAD",
          "--apps",
          "mobile",
          "--json",
        ]);
        assert.strictEqual(clean.code, 0);
        const parsed = decodeJson(clean.stdout) as {
          mode: string;
          write: boolean;
          totals: { unchanged: number };
        };
        assert.strictEqual(parsed.mode, "merge");
        assert.strictEqual(parsed.write, false);
        assert.ok(parsed.totals.unchanged > 0);

        const badRef = yield* runCli([
          "--base",
          "refs/i18n-merge-does-not-exist",
          "--theirs",
          "HEAD",
          "--json",
        ]);
        assert.strictEqual(badRef.code, 2);

        const missingTheirs = yield* runCli(["--base", "HEAD"]);
        assert.strictEqual(missingTheirs.code, 2);
      }),
    ),
  );

  const runMergeExpectExit = Effect.fn("test.runMergeExpectExit")(function* (
    root: string,
    flags: {
      readonly base: string;
      readonly theirs: string;
      readonly ours: string;
      readonly write: boolean;
      readonly prefer?: "ours" | "theirs";
    },
    expectedCode: number,
  ) {
    const originalExitCode = process.exitCode;
    return yield* Effect.gen(function* () {
      process.exitCode = 0;
      yield* runMergeCommandEffect(root, {
        base: flags.base,
        theirs: flags.theirs,
        ours: flags.ours,
        apps: "web",
        write: flags.write,
        prefer: flags.prefer ?? "ours",
        pruneActiveKeys: false,
        reportMixedKeys: false,
        json: false,
      });
      assert.strictEqual(process.exitCode, expectedCode);
    }).pipe(Effect.ensuring(Effect.sync(() => (process.exitCode = originalExitCode))));
  });

  it.effect(
    "exits with code 2 on unreachable refs for base, theirs, or non-worktree ours and writes nothing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* setupForkRepo();
          const enAbs = path.join(root, EN_PATH);
          const zhAbs = path.join(root, ZH_PATH);
          const beforeEn = yield* fs.readFileString(enAbs);
          const beforeZh = yield* fs.readFileString(zhAbs);
          const missing = "refs/i18n-merge-missing-ref";

          for (const refs of [
            { base: missing, theirs: "theirs", ours: "worktree" },
            { base: "base", theirs: missing, ours: "worktree" },
            { base: "base", theirs: "theirs", ours: missing },
          ]) {
            yield* runMergeExpectExit(root, { ...refs, write: true }, 2);
            assert.strictEqual(yield* fs.readFileString(enAbs), beforeEn);
            assert.strictEqual(yield* fs.readFileString(zhAbs), beforeZh);
          }
        }),
      ),
  );

  it.effect(
    "exits with code 2 and zero writes when git show fails on a path listed by ls-tree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* setupForkRepo();
          const blobSha = yield* execGit(root, ["rev-parse", `theirs:${ZH_PATH}`]);
          const objectPath = path.join(
            root,
            ".git",
            "objects",
            blobSha.slice(0, 2),
            blobSha.slice(2),
          );
          assert.isTrue(yield* fs.exists(objectPath));
          yield* fs.remove(objectPath);

          const listed = yield* execGit(root, ["ls-tree", "--name-only", "theirs", "--", ZH_PATH]);
          assert.strictEqual(listed, ZH_PATH);

          const enAbs = path.join(root, EN_PATH);
          const zhAbs = path.join(root, ZH_PATH);
          const beforeEn = yield* fs.readFileString(enAbs);
          const beforeZh = yield* fs.readFileString(zhAbs);

          yield* runMergeExpectExit(
            root,
            { base: "base", theirs: "theirs", ours: "worktree", write: true, prefer: "theirs" },
            2,
          );
          assert.strictEqual(yield* fs.readFileString(enAbs), beforeEn);
          assert.strictEqual(yield* fs.readFileString(zhAbs), beforeZh);
        }),
      ),
  );

  it.effect(
    "exits with code 2 and zero writes on invalid JSON or non-ENOENT worktree IO errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          yield* execGit(root, ["init", "-q", "-b", "main"]);
          yield* writeCatalog(root, EN_PATH, { keep: "Base" });
          yield* writeCatalog(root, ZH_PATH, { keep: "底" });
          yield* commitAll(root, "base");
          yield* execGit(root, ["tag", "base"]);

          yield* execGit(root, ["checkout", "-q", "-b", "upstream"]);
          yield* writeCatalog(root, EN_PATH, { keep: "Base", upNew: "Upstream only" });
          yield* commitAll(root, "upstream-good");
          yield* fs.writeFileString(path.join(root, ZH_PATH), "{ not valid json\n");
          yield* commitAll(root, "upstream-bad-json");
          yield* execGit(root, ["tag", "theirs"]);
          yield* execGit(root, ["checkout", "-q", "main"]);

          const enAbs = path.join(root, EN_PATH);
          const zhAbs = path.join(root, ZH_PATH);
          const beforeEn = yield* fs.readFileString(enAbs);
          const beforeZh = yield* fs.readFileString(zhAbs);

          yield* runMergeExpectExit(
            root,
            { base: "base", theirs: "theirs", ours: "worktree", write: true },
            2,
          );
          assert.strictEqual(yield* fs.readFileString(enAbs), beforeEn);
          assert.strictEqual(yield* fs.readFileString(zhAbs), beforeZh);

          yield* fs.remove(zhAbs);
          yield* fs.makeDirectory(zhAbs);
          yield* runMergeExpectExit(
            root,
            { base: "base", theirs: "base", ours: "worktree", write: true },
            2,
          );
          assert.strictEqual(yield* fs.readFileString(enAbs), beforeEn);

          yield* fs.remove(zhAbs);
          yield* fs.writeFileString(zhAbs, "{ broken worktree json");
          yield* runMergeExpectExit(
            root,
            { base: "base", theirs: "base", ours: "worktree", write: true },
            2,
          );
          assert.strictEqual(yield* fs.readFileString(enAbs), beforeEn);
        }),
      ),
  );

  it.effect(
    "fills missing tree files with empty catalog and keeps semantically identical ours bytes untouched",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          yield* execGit(root, ["init", "-q", "-b", "main"]);
          yield* writeCatalog(root, EN_PATH, { greet: "Hello", keep: "Same" });
          yield* writeCatalog(root, ZH_PATH, { greet: "你好", keep: "一致" });
          yield* commitAll(root, "base");
          yield* execGit(root, ["tag", "base"]);

          yield* execGit(root, ["checkout", "-q", "-b", "upstream"]);
          const frPath = "apps/web/src/i18n/translations/fr.json";
          yield* writeCatalog(root, frPath, { greet: "Bonjour" });
          yield* commitAll(root, "upstream-add-fr");
          yield* execGit(root, ["tag", "theirs"]);
          yield* execGit(root, ["checkout", "-q", "main"]);

          const customZhRaw = '{\n    "keep": "一致",\n    "greet": "你好"\n}\n';
          const zhAbs = path.join(root, ZH_PATH);
          yield* fs.writeFileString(zhAbs, customZhRaw);

          const opts = {
            base: "base",
            ours: "worktree",
            apps: ["web"] as const,
            write: true,
            prefer: "ours" as const,
            pruneActiveKeys: false,
          };
          const dryNoFr = yield* runMergeProgram(root, { ...opts, theirs: "base" });
          assert.deepStrictEqual(dryNoFr.changedFiles, []);
          assert.deepStrictEqual(dryNoFr.writtenFiles, []);
          assert.strictEqual(yield* fs.readFileString(zhAbs), customZhRaw);

          const firstWrite = yield* runMergeProgram(root, { ...opts, theirs: "theirs" });
          assert.deepStrictEqual(firstWrite.changedFiles, [frPath]);
          assert.deepStrictEqual(firstWrite.writtenFiles, [frPath]);
          assert.deepStrictEqual(
            parseCatalogJson(yield* fs.readFileString(path.join(root, frPath)), "merged fr"),
            { greet: "Bonjour" },
          );
          assert.strictEqual(yield* fs.readFileString(zhAbs), customZhRaw);

          const secondWrite = yield* runMergeProgram(root, { ...opts, theirs: "theirs" });
          assert.deepStrictEqual(secondWrite.writtenFiles, []);
        }),
      ),
  );

  it.effect(
    "overwrites worktree conflict markers when --ours HEAD --prefer ours --write resolves to ours",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          yield* execGit(root, ["init", "-q", "-b", "main"]);
          yield* writeCatalog(root, EN_PATH, { conflict: "Base", keep: "Same" });
          yield* writeCatalog(root, ZH_PATH, { conflict: "基线", keep: "一致" });
          yield* commitAll(root, "base");
          yield* execGit(root, ["tag", "base"]);

          yield* execGit(root, ["checkout", "-q", "-b", "upstream"]);
          yield* writeCatalog(root, EN_PATH, { conflict: "Upstream", keep: "Same" });
          yield* writeCatalog(root, ZH_PATH, { conflict: "上游", keep: "一致" });
          yield* commitAll(root, "theirs");
          yield* execGit(root, ["tag", "theirs"]);

          yield* execGit(root, ["checkout", "-q", "main"]);
          yield* writeCatalog(root, EN_PATH, { conflict: "Fork", keep: "Same" });
          yield* writeCatalog(root, ZH_PATH, { conflict: "分叉", keep: "一致" });
          yield* commitAll(root, "ours");

          const zhAbs = path.join(root, ZH_PATH);
          const enAbs = path.join(root, EN_PATH);
          yield* fs.writeFileString(
            zhAbs,
            '{\n<<<<<<< HEAD\n  "conflict": "分叉",\n=======\n  "conflict": "上游",\n>>>>>>> theirs\n  "keep": "一致"\n}\n',
          );
          yield* fs.writeFileString(
            enAbs,
            '{\n<<<<<<< HEAD\n  "conflict": "Fork",\n=======\n  "conflict": "Upstream",\n>>>>>>> theirs\n  "keep": "Same"\n}\n',
          );

          const report = yield* runMergeProgram(root, {
            base: "base",
            ours: "HEAD",
            theirs: "theirs",
            apps: ["web"],
            write: true,
            prefer: "ours",
            pruneActiveKeys: false,
          });
          assert.strictEqual(report.conflicts.length, 2);
          assert.deepStrictEqual(report.changedFiles, [EN_PATH, ZH_PATH]);
          assert.deepStrictEqual(report.writtenFiles, [EN_PATH, ZH_PATH]);
          assert.deepStrictEqual(parseCatalogJson(yield* fs.readFileString(zhAbs), "resolved zh"), {
            conflict: "分叉",
            keep: "一致",
          });
          assert.deepStrictEqual(parseCatalogJson(yield* fs.readFileString(enAbs), "resolved en"), {
            conflict: "Fork",
            keep: "Same",
          });

          const rerun = yield* runMergeProgram(root, {
            base: "base",
            ours: "HEAD",
            theirs: "theirs",
            apps: ["web"],
            write: true,
            prefer: "ours",
            pruneActiveKeys: false,
          });
          assert.deepStrictEqual(rerun.changedFiles, []);
          assert.deepStrictEqual(rerun.writtenFiles, []);
        }),
      ),
  );
});
