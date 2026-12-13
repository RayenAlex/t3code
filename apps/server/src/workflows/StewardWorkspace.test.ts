import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { forkStewardWorkspace, readStewardSnapshot } from "./StewardWorkspace.ts";

const testLayer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const git = Effect.fn("StewardWorkspace.test.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner.run({
    command: "git",
    args,
    cwd,
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Steward Test",
      GIT_AUTHOR_EMAIL: "steward@example.com",
      GIT_COMMITTER_NAME: "Steward Test",
      GIT_COMMITTER_EMAIL: "steward@example.com",
    },
  });
  assert.strictEqual(result.code, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
});

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-steward-ws-" });
      return yield* use(dir);
    }),
  );

const initRepo = Effect.fn("StewardWorkspace.test.initRepo")(function* (repoDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(repoDir, { recursive: true });
  yield* git(repoDir, ["init", "-b", "main"]);
  yield* fs.writeFileString(path.join(repoDir, "README.md"), "v1\n");
  yield* git(repoDir, ["add", "README.md"]);
  yield* git(repoDir, ["commit", "-m", "initial"]);
  return yield* git(repoDir, ["rev-parse", "HEAD"]);
});

it.live(
  "readStewardSnapshot reports sha, cleanliness, branch, and projectRoot across main and linked worktrees",
  () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = path.join(tmp, "repo");
        const sha1 = yield* initRepo(repo);
        const realRepo = yield* fs.realPath(repo);

        const cleanSnap = yield* readStewardSnapshot(repo);
        assert.deepStrictEqual(cleanSnap, {
          sha: sha1,
          clean: true,
          projectRoot: realRepo,
          branch: "main",
        });

        // Dirty untracked file marks clean = false without changing sha.
        yield* fs.writeFileString(path.join(repo, "untracked.txt"), "dirty\n");
        const dirtySnap = yield* readStewardSnapshot(repo);
        assert.strictEqual(dirtySnap.sha, sha1);
        assert.strictEqual(dirtySnap.clean, false);

        // Linked worktree resolves projectRoot back to main checkout.
        const linkedDir = path.join(tmp, "worktrees", "repo", "wt-0");
        yield* fs.makeDirectory(path.dirname(linkedDir), { recursive: true });
        yield* git(repo, ["worktree", "add", "-b", "feat/work", linkedDir, sha1]);
        const linkedSnap = yield* readStewardSnapshot(linkedDir);
        assert.deepStrictEqual(linkedSnap, {
          sha: sha1,
          clean: true,
          projectRoot: realRepo,
          branch: "feat/work",
        });

        // Detached HEAD reports empty branch string and remains readable.
        yield* git(linkedDir, ["checkout", "--detach", sha1]);
        const detachedSnap = yield* readStewardSnapshot(linkedDir);
        assert.strictEqual(detachedSnap.branch, "");
        assert.strictEqual(detachedSnap.sha, sha1);
        assert.strictEqual(detachedSnap.clean, true);
        assert.strictEqual(detachedSnap.projectRoot, realRepo);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "forkStewardWorkspace creates an isolated clean worktree from cleanSha without copying dirty state and satisfies existing_worktree constraints",
  () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = path.join(tmp, "repo");
        const baseSha = yield* initRepo(repo);
        const realRepo = yield* fs.realPath(repo);

        // Create an initial linked worktree under a managed-style sibling folder (<worktrees>/<repo>/<leaf>).
        const worktreesRepoDir = path.join(tmp, "worktrees", "repo");
        const oldWorktree = path.join(worktreesRepoDir, "old-epoch");
        yield* fs.makeDirectory(worktreesRepoDir, { recursive: true });
        yield* git(repo, ["worktree", "add", "-b", "steward/old", oldWorktree, baseSha]);

        // Advance old worktree with a verified clean commit, then pollute it heavily.
        yield* fs.writeFileString(path.join(oldWorktree, "README.md"), "clean-v2\n");
        yield* git(oldWorktree, ["add", "README.md"]);
        yield* git(oldWorktree, ["commit", "-m", "clean checkpoint"]);
        const cleanSha = yield* git(oldWorktree, ["rev-parse", "HEAD"]);

        // Contaminate old worktree with: a newer rogue commit, staged change, unstaged edit, and untracked file.
        yield* fs.writeFileString(path.join(oldWorktree, "rogue-committed.txt"), "rogue\n");
        yield* git(oldWorktree, ["add", "rogue-committed.txt"]);
        yield* git(oldWorktree, ["commit", "-m", "rogue write"]);
        yield* fs.writeFileString(path.join(oldWorktree, "staged.txt"), "staged\n");
        yield* git(oldWorktree, ["add", "staged.txt"]);
        yield* fs.writeFileString(path.join(oldWorktree, "README.md"), "dirty-edit\n");
        yield* fs.writeFileString(path.join(oldWorktree, "untracked-secret.txt"), "leak\n");

        const forked = yield* forkStewardWorkspace({
          projectRoot: repo,
          worktreePath: oldWorktree,
          cleanSha,
          runId: "run/with:unsafe..chars",
          epoch: 2,
        });

        const realOld = yield* fs.realPath(oldWorktree);
        const realNew = yield* fs.realPath(forked.worktreePath);
        const realWorktreesRepoDir = yield* fs.realPath(worktreesRepoDir);

        // Physically separate and preserves sibling managed worktree parent directory.
        assert.notStrictEqual(realNew, realOld);
        assert.notStrictEqual(realNew, realRepo);
        assert.strictEqual(path.dirname(realNew), realWorktreesRepoDir);
        assert.match(forked.branch, /^steward\/run-with-unsafe-chars-e2-[0-9a-f]{8}$/);

        // Verified clean at exact cleanSha, with ZERO leakage from dirty/rogue old worktree.
        const newSnap = yield* readStewardSnapshot(forked.worktreePath);
        assert.deepStrictEqual(newSnap, {
          sha: cleanSha,
          clean: true,
          projectRoot: realRepo,
          branch: forked.branch,
        });
        assert.strictEqual(
          yield* fs.readFileString(path.join(forked.worktreePath, "README.md")),
          "clean-v2\n",
        );
        assert.isFalse(yield* fs.exists(path.join(forked.worktreePath, "rogue-committed.txt")));
        assert.isFalse(yield* fs.exists(path.join(forked.worktreePath, "staged.txt")));
        assert.isFalse(yield* fs.exists(path.join(forked.worktreePath, "untracked-secret.txt")));

        // Old worktree stays untouched/abandoned (no reset, no merge-back, no deletion).
        assert.isTrue(yield* fs.exists(path.join(oldWorktree, "untracked-secret.txt")));
        assert.strictEqual(
          yield* fs.readFileString(path.join(oldWorktree, "README.md")),
          "dirty-edit\n",
        );

        // No upstream/merge tracking to old branch.
        const runner = yield* ProcessRunner.ProcessRunner;
        const upstream = yield* runner.run({
          command: "git",
          args: ["config", "--get", `branch.${forked.branch}.merge`],
          cwd: forked.worktreePath,
        });
        assert.notStrictEqual(upstream.code, 0);

        // Satisfies T3 existing_worktree constraint: registered in git worktree list of projectRoot.
        const listed = yield* git(repo, ["worktree", "list", "--porcelain", "-z"]);
        const registeredPaths = listed
          .split("\0\0")
          .map((record) => record.split("\0")[0] ?? "")
          .filter((header) => header.startsWith("worktree "))
          .map((header) => header.slice("worktree ".length));
        assert.include(registeredPaths, forked.worktreePath);

        // Forking from main checkout itself also allocates an isolated sibling outside projectRoot.
        const fromMain = yield* forkStewardWorkspace({
          projectRoot: repo,
          worktreePath: repo,
          cleanSha: baseSha,
          runId: "run-main",
          epoch: 1,
        });
        const realFromMain = yield* fs.realPath(fromMain.worktreePath);
        assert.notStrictEqual(realFromMain, realRepo);
        assert.isTrue(path.relative(realRepo, realFromMain).startsWith(".."));
        assert.strictEqual((yield* readStewardSnapshot(fromMain.worktreePath)).sha, baseSha);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live("fails closed when isolation is unavailable or inputs are invalid", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      // Non-git directory fails closed on both readStewardSnapshot and forkStewardWorkspace.
      const plainDir = path.join(tmp, "plain");
      yield* fs.makeDirectory(plainDir, { recursive: true });
      const plainSnapErr = yield* Effect.flip(readStewardSnapshot(plainDir));
      assert.match(plainSnapErr.reason, /not a Git worktree/);

      const fakeSha = "a".repeat(40);
      const plainForkErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: plainDir,
          worktreePath: plainDir,
          cleanSha: fakeSha,
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(plainForkErr.reason, /not a Git repository/);

      // Unborn repo (no commits yet) fails closed on readStewardSnapshot.
      const unbornDir = path.join(tmp, "unborn");
      yield* fs.makeDirectory(unbornDir, { recursive: true });
      yield* git(unbornDir, ["init", "-b", "main"]);
      const unbornErr = yield* Effect.flip(readStewardSnapshot(unbornDir));
      assert.match(unbornErr.reason, /no committed HEAD SHA/);

      // Valid repo: reject symbolic ref, short sha, missing sha, mismatched repo, invalid epoch.
      const repoA = path.join(tmp, "repo-a");
      const shaA = yield* initRepo(repoA);
      const repoB = path.join(tmp, "repo-b");
      yield* initRepo(repoB);

      const symbolicErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: "HEAD",
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(symbolicErr.reason, /full commit SHA/);

      const shortShaErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: shaA.slice(0, 7),
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(shortShaErr.reason, /full commit SHA/);

      const missingShaErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: "0".repeat(40),
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(missingShaErr.reason, /does not exist/);

      const crossRepoErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoB,
          cleanSha: shaA,
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(crossRepoErr.reason, /same Git repository/);

      const badEpochErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: shaA,
          runId: "run-1",
          epoch: -1,
        }),
      );
      assert.match(badEpochErr.reason, /non-negative integer/);
    }),
  ).pipe(Effect.provide(testLayer)),
);
