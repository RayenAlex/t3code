import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  DEFAULT_BASELINE_PATH,
  extractFileSuppressions,
  extractJsTsComments,
  parseUnifiedZeroDiff,
  runForkHygieneCheck,
  runGit,
  type ForkHygieneBaseline,
} from "./fork-hygiene-core.ts";

const gitChecked = Effect.fn("fixture.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* runGit(cwd, args);
  if (result.status !== 0) {
    return yield* Effect.die(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
});

const writeRepoFile = Effect.fn("fixture.writeRepoFile")(function* (
  repo: string,
  relPath: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const full = path.join(repo, relPath);
  yield* fs.makeDirectory(path.dirname(full), { recursive: true });
  yield* fs.writeFileString(full, content);
});

const writeBaseline = (repo: string, baseline: ForkHygieneBaseline) =>
  writeRepoFile(repo, DEFAULT_BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);

const makeFixtureRepo = Effect.fn("fixture.makeRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-hygiene-" });
  yield* gitChecked(repo, ["init", "-q", "-b", "main"]);
  yield* gitChecked(repo, ["config", "user.email", "fixture@example.com"]);
  yield* gitChecked(repo, ["config", "user.name", "Fixture"]);

  yield* writeRepoFile(
    repo,
    "apps/web/src/upstream.ts",
    [
      "// Upstream comment that already exists",
      "// oxlint-disable-next-line no-console -- upstream suppression",
      "export const upstreamValue = 1;",
      "",
    ].join("\n"),
  );
  yield* gitChecked(repo, ["add", "."]);
  yield* gitChecked(repo, ["commit", "-q", "-m", "upstream initial"]);
  yield* gitChecked(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  yield* gitChecked(repo, ["checkout", "-q", "-b", "custom-dock-base"]);
  yield* writeBaseline(repo, { version: 1, suppressions: [], forkComments: [] });
  yield* gitChecked(repo, ["add", "."]);
  yield* gitChecked(repo, ["commit", "-q", "-m", "fork init baseline"]);
  return repo;
});

it.layer(NodeServices.layer)("fork-hygiene checker", (it) => {
  describe("git and AST boundary fixtures", () => {
    it.effect("rejects non-UTF-8 paths in staged and committed Git objects", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          yield* writeRepoFile(
            repo,
            "fixture.tsx",
            "// @ts-nocheck\nexport const panel = <div />;\n",
          );
          const blob = yield* gitChecked(repo, ["hash-object", "-w", "fixture.tsx"]);
          const indexRecord = Buffer.concat([
            Buffer.from(`100644 ${blob}\tpanel-`),
            Uint8Array.of(0xff),
            Buffer.from(".tsx\0"),
          ]);
          const update = yield* spawner.spawn(
            ChildProcess.make("git", ["update-index", "-z", "--index-info"], {
              cwd: repo,
              stdin: Stream.make(indexRecord),
            }),
          );
          expect(Number(yield* update.exitCode)).toBe(0);
          const staged = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
          yield* gitChecked(repo, ["commit", "-qm", "record raw Git path"]);
          const committed = yield* runForkHygieneCheck({ repoRoot: repo, mode: "commit" });

          for (const result of [staged, committed]) {
            expect(result.ok).toBe(false);
            expect(result.violations).toContainEqual(
              expect.objectContaining({
                kind: "invalid-diff",
                detail: expect.stringContaining("invalid UTF-8"),
              }),
            );
          }
        }),
      ),
    );

    it.effect("rejects changed TSX paths that cannot be read as regular files", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const file = "panel.tsx";
          yield* fs.symlink("missing.tsx", path.join(repo, file));
          const worktree = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          yield* gitChecked(repo, ["add", "--", file]);
          const staged = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
          yield* gitChecked(repo, ["commit", "-qm", "record non-regular path"]);
          const committed = yield* runForkHygieneCheck({ repoRoot: repo, mode: "commit" });

          for (const result of [worktree, staged, committed]) {
            expect(result.ok).toBe(false);
            expect(result.violations).toContainEqual(
              expect.objectContaining({ kind: "unreadable-file", path: file }),
            );
          }
        }),
      ),
    );

    it.effect("reads staged paths beginning with a Git stage selector", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const file = "1:panel.tsx";
          yield* writeRepoFile(repo, file, "// @ts-nocheck\nexport const panel = <div />;\n");
          yield* gitChecked(repo, ["add", "--", file]);

          const result = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
          expect(result.checkedFiles).toContain(file);
          expect(result.violations).toContainEqual(
            expect.objectContaining({ path: file, kind: "a1-ts-directive" }),
          );
        }),
      ),
    );

    it.effect("rejects a candidate that disables a trusted iframe lint rule", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const policyScript = yield* path.fromFileUrl(
            new URL("./fork-hygiene-policy.sh", import.meta.url),
          );
          yield* fs.copyFile(policyScript, path.join(repo, "scripts/fork-hygiene-policy.sh"));
          const config =
            'export default { lint: { rules: { "t3code/no-same-origin-script-iframe": "error" } } };';
          yield* writeRepoFile(repo, "vite.config.ts", config);
          yield* gitChecked(repo, ["add", "."]);
          yield* gitChecked(repo, ["commit", "-qm", "record trusted lint policy"]);
          const trusted = yield* gitChecked(repo, ["rev-parse", "HEAD"]);
          yield* writeRepoFile(repo, "vite.config.ts", config.replace('"error"', '"off"'));
          yield* gitChecked(repo, ["add", "."]);
          yield* gitChecked(repo, ["commit", "-qm", "change lint policy"]);

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const guard = yield* spawner.spawn(
            ChildProcess.make("bash", [policyScript, trusted, "HEAD"], { cwd: repo }),
          );
          const [status, stderr] = yield* Effect.all(
            [guard.exitCode, Stream.mkString(Stream.decodeText(guard.stderr))],
            { concurrency: "unbounded" },
          );
          expect(Number(status)).toBe(1);
          expect(stderr).toContain("Fork hygiene policy inputs differ from the trusted ref");
          expect(stderr).toContain("vite.config.ts");
        }),
      ),
    );

    it.effect("rejects a locked iframe opening tag switched from srcDoc to src", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const file = "apps/web/src/custom-dock/panel.tsx";
          const source = [
            "export function Panel({ doc, url }) {",
            "  return (",
            "    // oxlint-disable-next-line react/iframe-missing-sandbox -- Locked wrapper.",
            "    <iframe",
            "      srcDoc={doc}",
            '      title="Panel"',
            "    />",
            "  );",
            "}",
            "",
          ].join("\n");
          yield* writeRepoFile(repo, file, source);
          const initial = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "worktree",
            allowBaselineExpansion: true,
          });
          expect(initial.observedBaseline.suppressions).toHaveLength(1);
          yield* writeBaseline(repo, initial.observedBaseline);
          yield* gitChecked(repo, ["add", "."]);
          yield* gitChecked(repo, ["commit", "-qm", "record approved iframe"]);
          const trusted = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          expect(trusted.ok).toBe(true);

          yield* writeRepoFile(repo, file, source.replace("srcDoc={doc}", "src={url}"));
          const changed = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          expect(changed.ok).toBe(false);
          expect(changed.violations).toContainEqual(
            expect.objectContaining({ kind: "a1-new-suppression", path: file }),
          );
        }),
      ),
    );

    it("fingerprints multiline expressions and skips formatting between tokens", () => {
      const source = "// oxlint-disable-next-line no-console\nconsole.log(\n  `a > b`,\n);";
      const readFingerprint = (code: string) =>
        extractFileSuppressions("test.ts", code)[0]?.statementFingerprint;
      const original = readFingerprint(source);
      expect(original).toBeDefined();
      expect(readFingerprint(source.replace("  `", "\t`"))).toBe(original);
      expect(readFingerprint(source.replace("a > b", "a  > b"))).not.toBe(original);
    });

    it("rejects malformed Git patch headers", () => {
      expect(() =>
        parseUnifiedZeroDiff(":100644 100644 abcd abce M\0test.ts\0\0diff --git invalid\n"),
      ).toThrow("Unrecognized Git diff header");
    });

    it("checks the replacement patch when a Git path changes file type", () => {
      const header = "diff --git a/file.ts b/file.ts\n";
      const [file] = parseUnifiedZeroDiff(
        ":120000 100644 abcd abce T\0file.ts\0\0" +
          header +
          "deleted file mode 120000\n@@ -1 +0,0 @@\n-old.ts\n" +
          header +
          "new file mode 100644\n@@ -0,0 +1 @@\n+export {};\n",
      );
      expect(file).toMatchObject({ path: "file.ts", oldPath: null, addedLines: new Set([1]) });
    });

    it.effect("checks TSX paths containing Git quote characters in every mode", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const file = 'apps/web/src/custom-dock/panel"\\\t\n页面.tsx';
          yield* writeRepoFile(repo, file, "// @ts-nocheck\nexport const panel = <div />;\n");
          const untracked = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          yield* gitChecked(repo, ["add", "--", file]);
          const staged = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
          yield* gitChecked(repo, ["commit", "-qm", "add quoted TSX"]);
          const committed = yield* runForkHygieneCheck({ repoRoot: repo, mode: "commit" });
          for (const result of [untracked, staged, committed]) {
            expect(result.ok).toBe(false);
            expect(result.violations).toContainEqual(
              expect.objectContaining({ path: file, kind: "a1-ts-directive" }),
            );
          }
        }),
      ),
    );

    it.effect("requires the trusted policy baseline unless explicitly bootstrapping", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const beforePolicy = yield* runForkHygieneCheck({ repoRoot: repo, mode: "commit" });
          const explicitMissing = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "worktree",
            trustedBaselineRef: "missing-ref",
          });
          for (const result of [beforePolicy, explicitMissing]) {
            expect(result.ok).toBe(false);
            expect(result.violations).toContainEqual(
              expect.objectContaining({ kind: "missing-trusted-baseline" }),
            );
          }
          const bootstrap = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "commit",
            allowBaselineExpansion: true,
          });
          expect(bootstrap.ok).toBe(true);
        }),
      ),
    );

    it.effect("handles partial staging by reading only git index blobs in staged mode", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const file = "apps/web/src/custom-dock/panel.ts";
          yield* writeRepoFile(repo, file, "export const clean = 1;\n");
          yield* gitChecked(repo, ["add", file]);

          yield* writeRepoFile(
            repo,
            file,
            "// @ts-ignore unstaged violation\nexport const clean = 1;\n",
          );
          const stagedClean = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
          expect(stagedClean.ok).toBe(true);

          const worktreeDirty = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          expect(worktreeDirty.ok).toBe(false);
          expect(worktreeDirty.violations.some((v) => v.kind === "a1-ts-directive")).toBe(true);

          yield* writeRepoFile(
            repo,
            file,
            "// @ts-ignore staged violation\nexport const clean = 1;\n",
          );
          yield* gitChecked(repo, ["add", file]);
          yield* writeRepoFile(repo, file, "export const clean = 1;\n");

          const stagedDirty = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
          expect(stagedDirty.ok).toBe(false);
          expect(stagedDirty.violations.some((v) => v.kind === "a1-ts-directive")).toBe(true);
        }),
      ),
    );

    it.effect("blocks swapping target rule on an existing suppression directive", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const file = "apps/web/src/custom-dock/effect.ts";
          yield* writeRepoFile(
            repo,
            file,
            [
              "// oxlint-disable-next-line t3code/rule-a -- grandfathered",
              "export const run = () => 1;",
              "",
            ].join("\n"),
          );
          const initial = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "worktree",
            allowBaselineExpansion: true,
          });
          yield* writeBaseline(repo, initial.observedBaseline);
          yield* gitChecked(repo, ["add", "."]);
          yield* gitChecked(repo, ["commit", "-q", "-m", "record baseline"]);

          yield* writeRepoFile(
            repo,
            file,
            [
              "// oxlint-disable-next-line t3code/rule-b -- swapped target rule",
              "export const run = () => 1;",
              "",
            ].join("\n"),
          );
          const swapped = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          expect(swapped.ok).toBe(false);
          expect(swapped.violations[0]?.kind).toBe("a1-new-suppression");
        }),
      ),
    );

    it.effect(
      "blocks adding a rule or changing the suppressed statement while the comment line is unchanged",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const repo = yield* makeFixtureRepo();
            const file = "apps/web/src/custom-dock/sync.ts";
            yield* writeRepoFile(
              repo,
              file,
              [
                "// oxlint-disable-next-line t3code/rule-a -- grandfathered",
                "export const target = () => 1;",
                "",
              ].join("\n"),
            );
            const initial = yield* runForkHygieneCheck({
              repoRoot: repo,
              mode: "worktree",
              allowBaselineExpansion: true,
            });
            yield* writeBaseline(repo, initial.observedBaseline);
            yield* gitChecked(repo, ["add", "."]);
            yield* gitChecked(repo, ["commit", "-q", "-m", "record baseline"]);

            yield* writeRepoFile(
              repo,
              file,
              [
                "// oxlint-disable-next-line t3code/rule-a -- grandfathered",
                "export const target = () => 2;",
                "",
              ].join("\n"),
            );
            const statementChanged = yield* runForkHygieneCheck({
              repoRoot: repo,
              mode: "worktree",
            });
            expect(statementChanged.ok).toBe(false);
            expect(statementChanged.violations[0]?.kind).toBe("a1-new-suppression");

            yield* writeRepoFile(
              repo,
              file,
              [
                "// oxlint-disable-next-line t3code/rule-a, t3code/rule-b -- added second rule",
                "export const target = () => 1;",
                "",
              ].join("\n"),
            );
            const ruleAdded = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
            expect(ruleAdded.ok).toBe(false);
            expect(ruleAdded.violations.some((v) => v.detail.includes("t3code/rule-b"))).toBe(true);
          }),
        ),
    );

    it.effect(
      "ignores pure upstream merge commits while catching fork violations added during conflict resolution",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const repo = yield* makeFixtureRepo();
            yield* gitChecked(repo, ["checkout", "-q", "main"]);
            yield* writeRepoFile(
              repo,
              "apps/web/src/upstream-new.ts",
              [
                "// Upstream explanatory comment",
                "// @ts-ignore upstream file",
                "export const upstreamNew = 2;",
                "",
              ].join("\n"),
            );
            yield* writeRepoFile(
              repo,
              "apps/web/src/shared.ts",
              "export const shared = 'upstream';\n",
            );
            yield* gitChecked(repo, ["add", "."]);
            yield* gitChecked(repo, ["commit", "-q", "-m", "upstream advance"]);
            yield* gitChecked(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

            yield* gitChecked(repo, ["checkout", "-q", "custom-dock-base"]);
            yield* gitChecked(repo, ["merge", "-q", "--no-ff", "--no-commit", "origin/main"]);
            const stagedMerge = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
            expect(stagedMerge.ok).toBe(true);
            expect(stagedMerge.mergeBase).toBe(
              yield* gitChecked(repo, ["rev-parse", "origin/main"]),
            );
            yield* gitChecked(repo, ["commit", "-q", "-m", "Merge origin/main"]);
            const pureMerge = yield* runForkHygieneCheck({
              repoRoot: repo,
              mode: "commit",
              commitRef: "HEAD",
            });
            expect(pureMerge.ok).toBe(true);

            yield* gitChecked(repo, ["checkout", "-q", "main"]);
            yield* writeRepoFile(
              repo,
              "apps/web/src/shared.ts",
              "export const shared = 'upstream-v2';\n",
            );
            yield* gitChecked(repo, ["add", "."]);
            yield* gitChecked(repo, ["commit", "-q", "-m", "upstream conflict side"]);
            yield* gitChecked(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

            yield* gitChecked(repo, ["checkout", "-q", "custom-dock-base"]);
            yield* writeRepoFile(
              repo,
              "apps/web/src/shared.ts",
              "export const shared = 'fork-v1';\n",
            );
            yield* gitChecked(repo, ["add", "."]);
            yield* gitChecked(repo, ["commit", "-q", "-m", "fork conflict side"]);

            const mergeRes = yield* runGit(repo, ["merge", "origin/main"]);
            expect(mergeRes.status).not.toBe(0);

            yield* writeRepoFile(
              repo,
              "apps/web/src/shared.ts",
              ["/* oxlint-disable */", "export const shared = 'resolved';", ""].join("\n"),
            );
            yield* gitChecked(repo, ["add", "apps/web/src/shared.ts"]);
            const stagedConflict = yield* runForkHygieneCheck({ repoRoot: repo, mode: "staged" });
            expect(stagedConflict.violations.some((v) => v.kind === "a1-blanket-disable")).toBe(
              true,
            );
            yield* gitChecked(repo, [
              "commit",
              "-q",
              "-m",
              "Resolve conflict with blanket disable",
            ]);

            const conflictCheck = yield* runForkHygieneCheck({
              repoRoot: repo,
              mode: "commit",
              commitRef: "HEAD",
            });
            expect(conflictCheck.ok).toBe(false);
            expect(conflictCheck.violations.some((v) => v.kind === "a1-blanket-disable")).toBe(
              true,
            );
          }),
        ),
    );

    it.effect("recomputes net diff cleanly after rebasing onto an updated origin/main", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          yield* writeRepoFile(
            repo,
            "apps/web/src/custom-dock/clean.ts",
            "export const value = 42;\n",
          );
          yield* gitChecked(repo, ["add", "."]);
          yield* gitChecked(repo, ["commit", "-q", "-m", "fork clean commit"]);

          yield* gitChecked(repo, ["checkout", "-q", "main"]);
          yield* writeRepoFile(
            repo,
            "apps/web/src/upstream-rebased.ts",
            ["// Upstream comment", "export const upstreamRebased = true;", ""].join("\n"),
          );
          yield* gitChecked(repo, ["add", "."]);
          yield* gitChecked(repo, ["commit", "-q", "-m", "upstream move"]);
          yield* gitChecked(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

          yield* gitChecked(repo, ["checkout", "-q", "custom-dock-base"]);
          yield* gitChecked(repo, ["rebase", "-q", "origin/main"]);

          const afterRebase = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "commit",
            commitRef: "HEAD",
          });
          expect(afterRebase.ok).toBe(true);
        }),
      ),
    );

    it.effect(
      "does not flag unchanged upstream comments or suppressions on a pure file rename",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const repo = yield* makeFixtureRepo();
            yield* fs.makeDirectory(path.join(repo, "apps/web/src/custom-dock"), {
              recursive: true,
            });
            yield* gitChecked(repo, [
              "mv",
              "apps/web/src/upstream.ts",
              "apps/web/src/custom-dock/renamed-upstream.ts",
            ]);
            yield* gitChecked(repo, ["commit", "-q", "-m", "pure rename"]);

            const result = yield* runForkHygieneCheck({
              repoRoot: repo,
              mode: "commit",
              commitRef: "HEAD",
            });
            expect(result.ok).toBe(true);
          }),
        ),
    );

    it.effect("catches multiline JSX comments in fork-owned TSX files", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          yield* writeRepoFile(
            repo,
            "apps/web/src/custom-dock/Widget.tsx",
            [
              "export function Widget() {",
              "  return (",
              "    <div>",
              "      {/*",
              "        Multiline JSX explanatory comment",
              "      */}",
              "      <span>ok</span>",
              "    </div>",
              "  );",
              "}",
              "",
            ].join("\n"),
          );
          const result = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          expect(result.ok).toBe(false);
          expect(result.violations.some((v) => v.kind === "fork-explanatory-comment")).toBe(true);
        }),
      ),
    );

    it.effect("ignores comment-like strings, template literals, regexes, and JSX text", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const content = [
            "export const a = '// @ts-ignore fake string';",
            "export const b = `/* oxlint-disable */`;",
            "export const c = /\\/\\/ @effect-diagnostics nodeBuiltinImport:off/;",
            "export function Demo() {",
            "  return <div>// not a comment /* also text */</div>;",
            "}",
            "",
          ].join("\n");
          expect(extractJsTsComments("apps/web/src/custom-dock/Fake.tsx", content)).toHaveLength(0);

          yield* writeRepoFile(repo, "apps/web/src/custom-dock/Fake.tsx", content);
          const result = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
          expect(result.ok).toBe(true);
        }),
      ),
    );

    it.effect("rejects baseline expansion compared to trusted baseline ref", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const trustedRef = yield* gitChecked(repo, ["rev-parse", "HEAD"]);
          yield* writeRepoFile(
            repo,
            "apps/web/src/custom-dock/sneaky.ts",
            ["// oxlint-disable-next-line t3code/fake -- smuggled", "export const x = 1;", ""].join(
              "\n",
            ),
          );
          const expanded = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "worktree",
            allowBaselineExpansion: true,
          });
          yield* writeBaseline(repo, expanded.observedBaseline);
          yield* gitChecked(repo, ["add", "."]);

          const result = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "staged",
            trustedBaselineRef: trustedRef,
          });
          expect(result.ok).toBe(false);
          expect(result.violations.some((v) => v.kind === "baseline-expanded")).toBe(true);
        }),
      ),
    );

    it.effect("fails explicitly when the configured base ref is missing", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* makeFixtureRepo();
          const result = yield* runForkHygieneCheck({
            repoRoot: repo,
            mode: "worktree",
            baseRef: "refs/remotes/origin/nonexistent-main",
          });
          expect(result.ok).toBe(false);
          expect(result.violations[0]?.kind).toBe("missing-base-ref");
        }),
      ),
    );

    it.effect(
      "blocks file-level Effect diagnostics, range disables, and @ts-expect-error in prod while allowing reasoned @ts-expect-error in type-negative tests",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const repo = yield* makeFixtureRepo();
            yield* writeRepoFile(
              repo,
              "apps/server/src/safeData/bad.ts",
              [
                "// @effect-diagnostics nodeBuiltinImport:off -- file-level disable",
                "/* eslint-disable no-console */",
                "// @ts-expect-error -- not allowed in prod",
                "export const x = 1;",
                "",
              ].join("\n"),
            );
            const prodResult = yield* runForkHygieneCheck({ repoRoot: repo, mode: "worktree" });
            expect(prodResult.ok).toBe(false);
            expect(prodResult.violations.map((v) => v.kind)).toEqual(
              expect.arrayContaining(["a1-file-or-range-disable", "a1-ts-directive"]),
            );

            yield* fs.remove(path.join(repo, "apps/server/src/safeData/bad.ts"));
            yield* writeRepoFile(
              repo,
              "apps/server/src/safeData/types.typecheck.test.ts",
              [
                "// @ts-expect-error -- verifies invalid generic parameter is rejected",
                "const x: number = 'bad';",
                "",
              ].join("\n"),
            );
            const typeTestResult = yield* runForkHygieneCheck({
              repoRoot: repo,
              mode: "worktree",
            });
            expect(typeTestResult.ok).toBe(true);
          }),
        ),
    );
  });
});
