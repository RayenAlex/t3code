import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as GitCommitPanel from "./GitCommitPanel.ts";

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const fixtureLayer = GitCommitPanel.layer.pipe(
  Layer.provide(Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void })),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-panel-config-" })),
  Layer.provideMerge(platform),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-git-panel-" })
    .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
  const cwd = path.join(parent, "main");
  yield* fs.makeDirectory(cwd);
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const panel = yield* GitCommitPanel.GitCommitPanel;
  const git = (args: string[], checkout = cwd) =>
    driver.execute({ operation: "test.gitCommitPanel", cwd: checkout, args });
  const put = (file: string, content: string, checkout = cwd) =>
    fs.writeFileString(path.join(checkout, file), content);
  yield* git(["init", "-b", "main"]);
  yield* git(["config", "user.name", "Git Panel Test"]);
  yield* git(["config", "user.email", "git-panel@example.invalid"]);
  yield* put("tracked.txt", "base\n");
  yield* git(["add", "--", "tracked.txt"]);
  yield* git(["commit", "-m", "initial"]);
  return { cwd, parent, path, panel, git, put, fs };
});

it.layer(fixtureLayer)("Git commit panel", (it) => {
  it.effect("deletes a merged local branch without changing HEAD, files, or remote refs", () =>
    Effect.gen(function* () {
      const { cwd, panel, git, put } = yield* fixture;
      const ref = "refs/heads/cleanup/topic";
      const remoteRef = "refs/remotes/origin/cleanup/topic";
      yield* git(["branch", "cleanup/topic"]);
      yield* git(["update-ref", remoteRef, "HEAD"]);
      yield* put("tracked.txt", "uncommitted work\n");
      const before = yield* panel.inspect({ cwd });
      const target = before.refs.find((branch) => branch.name === ref)!.oid;
      assert.strictEqual(
        (yield* panel.apply({
          cwd,
          indexVersion: before.indexVersion,
          action: { kind: "deleteBranch", ref, target },
        })).outcome,
        "branch_deleted",
      );
      const after = yield* panel.inspect({ cwd });
      assert.strictEqual(after.head, before.head);
      assert.deepEqual(after.files, before.files);
      assert.isFalse(after.refs.some((branch) => branch.name === ref));
      assert.deepEqual(
        after.refs.find((branch) => branch.name === remoteRef),
        {
          name: remoteRef,
          oid: target,
          canFetch: false,
        },
      );
    }),
  );

  it.effect("preserves checked-out, unmerged, and remote-tracking branches", () =>
    Effect.gen(function* () {
      const { cwd, parent, path, panel, git } = yield* fixture;
      yield* git(["worktree", "add", "-b", "checked-out", path.join(parent, "linked")]);
      yield* git(["switch", "-c", "unmerged"]);
      yield* git(["commit", "--allow-empty", "-m", "Only on unmerged"]);
      yield* git(["switch", "main"]);
      yield* git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
      const before = yield* panel.inspect({ cwd });
      for (const { name, oid } of before.refs) {
        const error = yield* Effect.flip(
          panel.apply({
            cwd,
            indexVersion: before.indexVersion,
            action: { kind: "deleteBranch", ref: name, target: oid },
          }),
        );
        assert.strictEqual(error._tag, "GitCommandError", name);
      }
      assert.deepEqual((yield* panel.inspect({ cwd })).refs, before.refs);
    }),
  );

  it.effect("force-deletes unmerged branches while still protecting dirty worktrees", () =>
    Effect.gen(function* () {
      const { cwd, parent, path, panel, git, put } = yield* fixture;
      yield* git(["switch", "-c", "unmerged"]);
      yield* git(["commit", "--allow-empty", "-m", "Only on unmerged"]);
      yield* git(["switch", "main"]);

      const before = yield* panel.inspect({ cwd });
      const unmergedRef = "refs/heads/unmerged";
      const unmergedOid = before.refs.find(({ name }) => name === unmergedRef)!.oid;

      const safeError = yield* Effect.flip(
        panel.apply({
          cwd,
          indexVersion: before.indexVersion,
          action: { kind: "deleteBranch", ref: unmergedRef, target: unmergedOid },
        }),
      );
      assert.include(safeError.detail, "not fully merged into this checkout");

      const forced = yield* panel.apply({
        cwd,
        indexVersion: before.indexVersion,
        action: { kind: "deleteBranch", ref: unmergedRef, target: unmergedOid, force: true },
      });
      assert.strictEqual(forced.outcome, "branch_deleted");
      assert.isFalse((yield* panel.inspect({ cwd })).refs.some(({ name }) => name === unmergedRef));

      yield* git(["branch", "upstream-base"]);
      yield* git(["switch", "-c", "ahead-of-upstream"]);
      yield* git(["branch", "--set-upstream-to=upstream-base", "ahead-of-upstream"]);
      yield* git(["commit", "--allow-empty", "-m", "Ahead of upstream"]);
      yield* git(["switch", "main"]);
      yield* git(["merge", "--ff-only", "ahead-of-upstream"]);

      const beforeUpstream = yield* panel.inspect({ cwd });
      const upstreamRef = "refs/heads/ahead-of-upstream";
      const upstreamOid = beforeUpstream.refs.find(({ name }) => name === upstreamRef)!.oid;
      const upstreamError = yield* Effect.flip(
        panel.apply({
          cwd,
          indexVersion: beforeUpstream.indexVersion,
          action: { kind: "deleteBranch", ref: upstreamRef, target: upstreamOid },
        }),
      );
      assert.include(upstreamError.detail, "not fully merged into its upstream");
      assert.strictEqual(
        (yield* panel.apply({
          cwd,
          indexVersion: beforeUpstream.indexVersion,
          action: { kind: "deleteBranch", ref: upstreamRef, target: upstreamOid, force: true },
        })).outcome,
        "branch_deleted",
      );

      const linked = path.join(parent, "linked-unmerged");
      yield* git(["worktree", "add", "-b", "linked-unmerged", linked, "HEAD"]);
      yield* git(["commit", "--allow-empty", "-m", "Unmerged on linked"], linked);
      yield* put("tracked.txt", "dirty\n", linked);

      const dirtySnap = yield* panel.inspect({ cwd });
      const linkedRef = "refs/heads/linked-unmerged";
      const linkedOid = dirtySnap.refs.find(({ name }) => name === linkedRef)!.oid;
      const dirtyError = yield* Effect.flip(
        panel.apply({
          cwd,
          indexVersion: dirtySnap.indexVersion,
          action: {
            kind: "deleteBranch",
            ref: linkedRef,
            target: linkedOid,
            detachWorktreePath: linked,
            force: true,
          },
        }),
      );
      assert.include(dirtyError.detail, "clean");

      yield* git(["restore", "--", "tracked.txt"], linked);
      const cleanSnap = yield* panel.inspect({ cwd });
      const detachedForce = yield* panel.apply({
        cwd,
        indexVersion: cleanSnap.indexVersion,
        action: {
          kind: "deleteBranch",
          ref: linkedRef,
          target: linkedOid,
          detachWorktreePath: linked,
          force: true,
        },
      });
      assert.strictEqual(detachedForce.outcome, "branch_deleted");
      assert.isNull((yield* panel.inspect({ cwd, worktreePath: linked })).branch);
      assert.isFalse((yield* panel.inspect({ cwd })).refs.some(({ name }) => name === linkedRef));
    }),
  );

  it.effect("deletes a merged branch after detaching its clean linked worktree", () =>
    Effect.gen(function* () {
      const { cwd, parent, path, panel, git, put, fs } = yield* fixture;
      const linked = path.join(parent, "linked checkout");
      const ref = "refs/heads/cleanup/topic";
      yield* git(["worktree", "add", "-b", "cleanup/topic", linked, "HEAD"]);
      yield* git(["commit", "--allow-empty", "-m", "More on main"]);
      yield* put("tracked.txt", "uncommitted on main\n");

      const before = yield* panel.inspect({ cwd });
      const target = before.refs.find(({ name }) => name === ref)!.oid;
      const result = yield* panel.apply({
        cwd,
        indexVersion: before.indexVersion,
        action: { kind: "deleteBranch", ref, target, detachWorktreePath: linked },
      });
      assert.strictEqual(result.outcome, "branch_deleted");

      const after = yield* panel.inspect({ cwd });
      assert.isFalse(after.refs.some(({ name }) => name === ref));
      assert.strictEqual(after.head, before.head);
      assert.deepEqual(after.files, before.files);
      const detached = yield* panel.inspect({ cwd, worktreePath: linked });
      assert.isNull(detached.branch);
      assert.strictEqual(detached.head, target);
      assert.strictEqual(yield* fs.readFileString(path.join(linked, "tracked.txt")), "base\n");
    }),
  );

  it.effect("keeps worktree branches attached when the requested detach is unsafe", () =>
    Effect.gen(function* () {
      const { cwd, parent, path, panel, git, put } = yield* fixture;
      const linked = path.join(parent, "linked");
      const observer = path.join(parent, "observer");
      yield* git(["worktree", "add", "-b", "topic", linked]);
      yield* git(["worktree", "add", "-b", "observer", observer]);
      const attempt = (view: string, occupied: string, ref: string) =>
        Effect.gen(function* () {
          const snapshot = yield* panel.inspect({ cwd, worktreePath: view });
          const target = snapshot.refs.find(({ name }) => name === ref)!.oid;
          const error = yield* Effect.flip(
            panel.apply({
              cwd,
              worktreePath: view,
              indexVersion: snapshot.indexVersion,
              action: { kind: "deleteBranch", ref, target, detachWorktreePath: occupied },
            }),
          );
          const checkout = yield* panel.inspect({ cwd, worktreePath: occupied });
          assert.strictEqual(checkout.branch, ref.slice("refs/heads/".length));
          assert.strictEqual(checkout.head, target);
          return error;
        });

      assert.include((yield* attempt(observer, cwd, "refs/heads/main")).detail, "linked");
      yield* put("tracked.txt", "uncommitted on topic\n", linked);
      assert.include((yield* attempt(cwd, linked, "refs/heads/topic")).detail, "clean");
      yield* git(["restore", "--", "tracked.txt"], linked);
      yield* git(["commit", "--allow-empty", "-m", "Only on topic"], linked);
      assert.include((yield* attempt(cwd, linked, "refs/heads/topic")).detail, "merged");

      yield* git(["branch", "--set-upstream-to=main", "topic"]);
      yield* git(["merge", "--ff-only", "topic"], observer);
      assert.include((yield* attempt(observer, linked, "refs/heads/topic")).detail, "upstream");
    }),
  );

  it.effect("restores the worktree branch when another checkout still holds the ref", () =>
    Effect.gen(function* () {
      const { cwd, parent, path, panel, git } = yield* fixture;
      const linked = path.join(parent, "linked");
      const duplicate = path.join(parent, "duplicate");
      const ref = "refs/heads/topic";
      yield* git(["worktree", "add", "-b", "topic", linked]);
      yield* git(["worktree", "add", "--force", duplicate, "topic"]);

      const before = yield* panel.inspect({ cwd });
      const target = before.refs.find(({ name }) => name === ref)!.oid;
      yield* Effect.flip(
        panel.apply({
          cwd,
          indexVersion: before.indexVersion,
          action: { kind: "deleteBranch", ref, target, detachWorktreePath: linked },
        }),
      );
      const after = yield* panel.inspect({ cwd });
      assert.deepEqual(after.refs, before.refs);
      assert.deepEqual(after.worktrees, before.worktrees);
    }),
  );

  it.effect("does not delete a branch whose tip moved after confirmation", () =>
    Effect.gen(function* () {
      const { cwd, panel, git } = yield* fixture;
      yield* git(["commit", "--allow-empty", "-m", "More on main"]);
      yield* git(["branch", "cleanup"]);
      const ref = "refs/heads/cleanup";
      const before = yield* panel.inspect({ cwd });
      const target = before.refs.find((branch) => branch.name === ref)!.oid;
      yield* git(["branch", "-f", "cleanup", "HEAD^"]);
      const error = yield* Effect.flip(
        panel.apply({
          cwd,
          indexVersion: before.indexVersion,
          action: { kind: "deleteBranch", ref, target },
        }),
      );
      assert.include(error.detail, "changed");
      const after = yield* panel.inspect({ cwd });
      assert.exists(after.refs.find((branch) => branch.name === ref));
    }),
  );

  it.effect(
    "switches between real worktrees and reads staged, unstaged and untracked patches",
    () =>
      Effect.gen(function* () {
        const { cwd, parent, path, panel, git, put } = yield* fixture;
        const linked = path.join(parent, "linked checkout");
        yield* git(["worktree", "add", "-b", "topic", linked]);
        yield* put("tracked.txt", "staged\n", linked);
        yield* git(["add", "--", "tracked.txt"], linked);
        yield* put("tracked.txt", "working\n", linked);
        yield* put("notes [draft].md", "one\ntwo\n", linked);

        const main = yield* panel.inspect({ cwd });
        assert.deepEqual(main.files, []);
        const target = { cwd, worktreePath: linked };
        const topic = yield* panel.inspect(target);
        assert.strictEqual(topic.branch, "topic");
        assert.deepEqual(
          topic.worktrees.map(({ branch, changed, isMain }) => [branch, changed, isMain]),
          [
            ["main", 0, true],
            ["topic", 2, false],
          ],
        );
        assert.deepEqual(
          topic.files.map(({ group, added, removed }) => [group, added, removed]),
          [
            ["staged", 1, 1],
            ["unstaged", 1, 1],
            ["untracked", 2, 0],
          ],
        );
        for (const [group, file, line] of [
          ["staged", "tracked.txt", "+staged"],
          ["unstaged", "tracked.txt", "+working"],
          ["untracked", "notes [draft].md", "+two"],
        ] as const) {
          const diff = yield* panel.diff({
            ...target,
            selection: { kind: "file", group, path: file },
          });
          assert.include(diff.patch, line);
        }
        const outside = yield* Effect.flip(panel.inspect({ cwd, worktreePath: parent }));
        assert.include(outside.detail, "worktree");
        const traversal = yield* Effect.flip(
          panel.diff({
            ...target,
            selection: { kind: "file", group: "untracked", path: "../main/tracked.txt" },
          }),
        );
        assert.include(traversal.detail, "changed");
      }),
  );

  it.effect(
    "stages literal paths, unstages without losing edits, and commits only the reviewed index",
    () =>
      Effect.gen(function* () {
        const { cwd, panel, git, put } = yield* fixture;
        yield* put("file[1].txt", "selected\n");
        yield* put("file1.txt", "not selected\n");
        const before = yield* panel.inspect({ cwd });
        const command = (
          indexVersion: string,
          action: Parameters<typeof panel.apply>[0]["action"],
        ) => panel.apply({ cwd, indexVersion, action });
        yield* command(before.indexVersion, { kind: "stage", paths: ["file[1].txt"] });
        const staged = yield* panel.inspect({ cwd });
        assert.deepEqual(
          staged.files.filter((file) => file.group === "staged").map((file) => file.path),
          ["file[1].txt"],
        );
        yield* command(staged.indexVersion, { kind: "unstage", paths: ["file[1].txt"] });
        const unstaged = yield* panel.inspect({ cwd });
        assert.strictEqual(unstaged.files.length, 2);
        yield* command(unstaged.indexVersion, { kind: "stage", paths: ["file[1].txt"] });
        const reviewed = yield* panel.inspect({ cwd });
        yield* git(["add", "--", "file1.txt"]);
        const stale = yield* Effect.flip(
          command(reviewed.indexVersion, { kind: "commit", message: "reviewed" }),
        );
        assert.include(stale.detail, "changed");
        yield* git(["reset", "--", "file1.txt"]);
        yield* put("file[1].txt", "edited after staging\n");
        yield* command(reviewed.indexVersion, { kind: "commit", message: "reviewed\n\nBody" });
        assert.strictEqual((yield* git(["show", "HEAD:file[1].txt"])).stdout, "selected\n");
        assert.strictEqual(
          (yield* git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).stdout.trim(),
          "file[1].txt",
        );
        assert.strictEqual((yield* panel.log({ cwd })).commits[0]?.subject, "reviewed");
      }),
  );

  it.effect(
    "merges into a checkout with unrelated local edits without including them in the commit",
    () =>
      Effect.gen(function* () {
        const { cwd, panel, git, put, fs, path } = yield* fixture;
        yield* git(["switch", "-c", "topic"]);
        yield* put("incoming.txt", "from topic\n");
        yield* git(["add", "incoming.txt"]);
        yield* git(["commit", "-m", "Add incoming file"]);
        yield* git(["switch", "main"]);
        yield* git(["commit", "--allow-empty", "-m", "Diverge from topic"]);
        yield* put("tracked.txt", "local edit\n");
        yield* put("project.local.yml", "local config\n");

        const ref = "refs/heads/topic";
        const before = yield* panel.inspect({ cwd });
        const target = (yield* panel.log({ cwd, ref })).target!;
        const result = yield* panel.apply({
          cwd,
          indexVersion: before.indexVersion,
          action: { kind: "merge", ref, target },
        });

        assert.strictEqual(result.outcome, "merged");
        assert.deepEqual((yield* panel.inspect({ cwd })).files, before.files);
        assert.strictEqual((yield* git(["show", "HEAD:tracked.txt"])).stdout, "base\n");
        assert.strictEqual((yield* git(["show", "HEAD:incoming.txt"])).stdout, "from topic\n");
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, "tracked.txt")), "local edit\n");
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "project.local.yml")),
          "local config\n",
        );
      }),
  );

  it.effect("refuses to merge over staged, tracked, or ignored local files", () =>
    Effect.gen(function* () {
      const { cwd, panel, git, put, fs, path } = yield* fixture;
      yield* git(["switch", "-c", "topic"]);
      yield* put("tracked.txt", "from topic\n");
      yield* put("local.txt", "from topic\n");
      yield* git(["add", "tracked.txt", "local.txt"]);
      yield* git(["commit", "-m", "Incoming changes"]);
      yield* git(["switch", "main"]);
      yield* put("tracked.txt", "local edit\n");
      yield* git(["add", "tracked.txt"]);
      const ref = "refs/heads/topic";
      const target = (yield* panel.log({ cwd, ref })).target!;
      const attempt = Effect.gen(function* () {
        const before = yield* panel.inspect({ cwd });
        const error = yield* Effect.flip(
          panel.apply({
            cwd,
            indexVersion: before.indexVersion,
            action: { kind: "merge", ref, target },
          }),
        );
        const after = yield* panel.inspect({ cwd });
        assert.strictEqual(after.head, before.head);
        assert.strictEqual(after.indexVersion, before.indexVersion);
        assert.isNull(after.mergeHead);
        assert.deepEqual(after.files, before.files);
        return error.detail;
      });

      assert.include(yield* attempt, "staged");
      yield* git(["restore", "--staged", "--", "tracked.txt"]);
      assert.include(yield* attempt, "overwrite");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "tracked.txt")), "local edit\n");
      yield* git(["restore", "--", "tracked.txt"]);
      yield* put("local.txt", "local config\n");
      assert.include(yield* attempt, "overwrite");
      yield* put(".git/info/exclude", "local.txt\n");
      assert.include(yield* attempt, "overwrite");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "local.txt")), "local config\n");
    }),
  );

  it.effect(
    "previews only incoming commits, reports conflicts, and can abort or finish a merge",
    () =>
      Effect.gen(function* () {
        const { cwd, panel, git, put } = yield* fixture;
        yield* git(["switch", "-c", "topic"]);
        yield* put("tracked.txt", "theirs\n");
        yield* git(["commit", "-am", "topic change"]);
        yield* git(["switch", "main"]);
        yield* put("tracked.txt", "ours\n");
        yield* git(["commit", "-am", "main change"]);
        yield* put("local.txt", "unrelated change\n");
        const ref = "refs/heads/topic";
        const preview = yield* panel.log({ cwd, ref });
        assert.deepEqual(
          preview.commits.map((commit) => commit.subject),
          ["topic change"],
        );
        const oid = preview.target!;
        assert.include(
          (yield* panel.diff({ cwd, selection: { kind: "commit", oid } })).patch,
          "+theirs",
        );
        const merge = Effect.gen(function* () {
          const snapshot = yield* panel.inspect({ cwd });
          return yield* panel.apply({
            cwd,
            indexVersion: snapshot.indexVersion,
            action: { kind: "merge", ref, target: oid },
          });
        });
        assert.strictEqual((yield* merge).outcome, "conflicts");
        const conflicted = yield* panel.inspect({ cwd });
        assert.strictEqual(conflicted.mergeHead, oid);
        assert.deepEqual(
          conflicted.files.filter(({ path }) => path === "tracked.txt").map((file) => file.group),
          ["conflict"],
        );
        const unresolved = yield* Effect.flip(
          panel.apply({
            cwd,
            indexVersion: conflicted.indexVersion,
            action: { kind: "stage", paths: ["tracked.txt"] },
          }),
        );
        assert.include(unresolved.detail, "conflict markers");
        yield* panel.apply({
          cwd,
          indexVersion: conflicted.indexVersion,
          action: { kind: "abortMerge" },
        });
        const aborted = yield* panel.inspect({ cwd });
        assert.strictEqual(aborted.mergeHead, null);
        assert.deepEqual(
          aborted.files.map(({ path }) => path),
          ["local.txt"],
        );
        assert.strictEqual((yield* merge).outcome, "conflicts");
        const conflict = yield* panel.inspect({ cwd });
        yield* put("tracked.txt", "ours and theirs\n");
        yield* panel.apply({
          cwd,
          indexVersion: conflict.indexVersion,
          action: { kind: "stage", paths: ["tracked.txt"] },
        });
        const resolved = yield* panel.inspect({ cwd });
        yield* panel.apply({
          cwd,
          indexVersion: resolved.indexVersion,
          action: { kind: "commit", message: "resolve topic" },
        });
        assert.strictEqual((yield* panel.log({ cwd })).commits[0]?.parents.length, 2);
      }),
  );

  it.effect("puts the upstream default first without mixing it up with the fork main", () =>
    Effect.gen(function* () {
      const { cwd, panel, git } = yield* fixture;
      yield* git(["update-ref", "refs/remotes/fork/main", "HEAD"]);
      yield* git(["switch", "-c", "upstream-update"]);
      yield* git(["commit", "--allow-empty", "-m", "Upstream only"]);
      yield* git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
      yield* git(["update-ref", "refs/remotes/origin/agent/alpha", "HEAD"]);
      yield* git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
      yield* git(["switch", "main"]);
      const snapshot = yield* panel.inspect({ cwd });
      assert.deepEqual(
        snapshot.refs
          .filter(({ name }) => name.startsWith("refs/remotes/"))
          .map(({ name }) => name),
        ["refs/remotes/origin/main", "refs/remotes/fork/main", "refs/remotes/origin/agent/alpha"],
      );
      assert.deepEqual((yield* panel.log({ cwd, ref: "refs/remotes/fork/main" })).commits, []);
      assert.deepEqual(
        (yield* panel.log({ cwd, ref: "refs/remotes/origin/main" })).commits.map(
          ({ subject }) => subject,
        ),
        ["Upstream only"],
      );
    }),
  );

  it.effect(
    "refreshes a stale incoming preview without merging or disturbing a dirty checkout",
    () =>
      Effect.gen(function* () {
        const { cwd, parent, panel, path, git, fs, put } = yield* fixture;
        const origin = path.join(parent, "upstream.git");
        yield* fs.makeDirectory(origin);
        yield* git(["init", "--bare", "-b", "main"], origin);
        yield* git(["remote", "add", "origin", origin]);
        yield* git(["push", "-u", "origin", "main"]);
        const ref = "refs/remotes/origin/main";
        const base = (yield* panel.log({ cwd })).head!;
        yield* git(["switch", "-c", "upstream-update"]);
        yield* git(["commit", "--allow-empty", "-m", "New on upstream"]);
        yield* git(["push", "origin", "HEAD:refs/heads/main"]);
        yield* git(["switch", "main"]);
        yield* git(["update-ref", ref, base]);
        yield* put("tracked.txt", "staged work\n");
        yield* git(["add", "tracked.txt"]);
        yield* put("tracked.txt", "unstaged work\n");
        const before = yield* panel.inspect({ cwd });
        assert.deepEqual((yield* panel.log({ cwd, ref })).commits, []);
        const fetched = yield* panel.apply({
          cwd,
          indexVersion: before.indexVersion,
          action: { kind: "fetchBranch", ref },
        });
        assert.strictEqual(fetched.outcome, "branch_fetched");
        const after = yield* panel.inspect({ cwd });
        assert.strictEqual(after.head, before.head);
        assert.strictEqual(after.indexVersion, before.indexVersion);
        assert.strictEqual(after.behind, 1);
        assert.strictEqual(after.refs.find((item) => item.name === "refs/heads/main")?.behind, 1);
        assert.strictEqual(
          after.refs.find((item) => item.name === "refs/heads/main")?.ahead,
          undefined,
        );
        assert.deepEqual(after.files, before.files);
        assert.deepEqual(
          (yield* panel.log({ cwd, ref })).commits.map(({ subject }) => subject),
          ["New on upstream"],
        );
      }),
  );

  it.effect("reports per-branch ahead and behind counts for diverged local branches", () =>
    Effect.gen(function* () {
      const { cwd, parent, panel, path, git, fs } = yield* fixture;
      const origin = path.join(parent, "diverged.git");
      yield* fs.makeDirectory(origin);
      yield* git(["init", "--bare", "-b", "main"], origin);
      yield* git(["remote", "add", "origin", origin]);
      yield* git(["push", "-u", "origin", "main"]);
      yield* git(["switch", "-c", "dev"]);
      yield* git(["push", "-u", "origin", "dev"]);
      yield* git(["commit", "--allow-empty", "-m", "Upstream dev commit"]);
      yield* git(["push", "origin", "dev"]);
      yield* git(["reset", "--hard", "HEAD~1"]);
      yield* git(["commit", "--allow-empty", "-m", "Local dev commit"]);
      yield* git(["switch", "main"]);

      const snapshot = yield* panel.inspect({ cwd });
      const devRef = snapshot.refs.find((item) => item.name === "refs/heads/dev");
      const mainRef = snapshot.refs.find((item) => item.name === "refs/heads/main");
      assert.strictEqual(devRef?.ahead, 1);
      assert.strictEqual(devRef?.behind, 1);
      assert.strictEqual(mainRef?.ahead, undefined);
      assert.strictEqual(mainRef?.behind, undefined);
    }),
  );

  it.effect("never merges an incoming remote tip until the fetched commit has been reviewed", () =>
    Effect.gen(function* () {
      const { cwd, parent, panel, path, git, fs } = yield* fixture;
      const origin = path.join(parent, "origin");
      yield* fs.makeDirectory(origin);
      yield* git(["init", "--bare"], origin);
      yield* git(["remote", "add", "origin", origin]);
      yield* git(["push", "-u", "origin", "main"]);
      yield* git(["switch", "-c", "topic"]);
      yield* git(["commit", "--allow-empty", "-m", "previewed"]);
      yield* git(["push", "-u", "origin", "topic"]);
      const ref = "refs/remotes/origin/topic";
      const oldTip = (yield* panel.log({ cwd })).head!;
      yield* git(["commit", "--allow-empty", "-m", "not previewed"]);
      const newTip = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      yield* git(["push", "origin", "topic"]);
      yield* git(["update-ref", ref, oldTip]);
      yield* git(["switch", "main"]);
      const snapshot = yield* panel.inspect({ cwd });
      assert.strictEqual(snapshot.upstream, "origin/main");
      const attempt = yield* panel.apply({
        cwd,
        indexVersion: snapshot.indexVersion,
        action: { kind: "merge", ref, target: oldTip },
      });
      assert.strictEqual(attempt.outcome, "review_again");
      assert.strictEqual((yield* panel.log({ cwd })).head, snapshot.head);
      assert.strictEqual((yield* panel.log({ cwd, ref })).target, newTip);
      assert.strictEqual(
        (yield* panel.apply({
          cwd,
          indexVersion: snapshot.indexVersion,
          action: { kind: "merge", ref, target: newTip },
        })).outcome,
        "merged",
      );
      const merged = yield* panel.inspect({ cwd });
      assert.strictEqual(merged.ahead, 2);
      assert.strictEqual(
        (yield* panel.apply({ cwd, indexVersion: merged.indexVersion, action: { kind: "push" } }))
          .outcome,
        "pushed",
      );
      assert.strictEqual(
        (yield* git(["--git-dir", origin, "rev-parse", "refs/heads/main"], origin)).stdout.trim(),
        newTip,
      );
      assert.strictEqual((yield* panel.inspect({ cwd })).ahead, 0);
    }),
  );

  it.effect(
    "marks orphaned remote tracking refs as non-fetchable while still allowing local merges",
    () =>
      Effect.gen(function* () {
        const { cwd, parent, panel, path, git, fs } = yield* fixture;
        const origin = path.join(parent, "origin");
        yield* fs.makeDirectory(origin);
        yield* git(["init", "--bare"], origin);
        yield* git(["remote", "add", "origin", origin]);
        yield* git(["push", "-u", "origin", "main"]);

        yield* git(["switch", "-c", "orphan-source"]);
        yield* git(["commit", "--allow-empty", "-m", "From unconfigured upstream"]);
        const orphanTip = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
        const orphanRef = "refs/remotes/upstream/main";
        yield* git(["update-ref", orphanRef, orphanTip]);
        yield* git(["switch", "main"]);
        yield* git(["branch", "-D", "orphan-source"]);

        const snapshot = yield* panel.inspect({ cwd });
        const byName = new Map(snapshot.refs.map((ref) => [ref.name, ref]));
        assert.strictEqual(byName.get("refs/heads/main")?.canFetch, undefined);
        assert.strictEqual(byName.get("refs/remotes/origin/main")?.canFetch, true);
        assert.strictEqual(byName.get(orphanRef)?.canFetch, false);

        const fetchExit = yield* Effect.exit(
          panel.apply({
            cwd,
            indexVersion: snapshot.indexVersion,
            action: { kind: "fetchBranch", ref: orphanRef },
          }),
        );
        assert.isTrue(fetchExit._tag === "Failure");

        const merged = yield* panel.apply({
          cwd,
          indexVersion: snapshot.indexVersion,
          action: { kind: "merge", ref: orphanRef, target: orphanTip },
        });
        assert.strictEqual(merged.outcome, "merged");
        assert.strictEqual((yield* panel.log({ cwd })).head, orphanTip);
      }),
  );

  it.effect(
    "counts untracked lines in-process, skips binary/oversized/symlink files, and avoids git diff --no-index during inspect",
    () =>
      Effect.gen(function* () {
        const { cwd, parent, path, put, fs } = yield* fixture;
        const outsideSecret = path.join(parent, "outside.txt");
        yield* fs.writeFileString(outsideSecret, "secret1\nsecret2\nsecret3\nsecret4\n");
        yield* put("empty.txt", "");
        yield* put("one-line.txt", "no trailing newline");
        yield* put("multi.txt", "alpha\nbeta\ngamma\n");
        yield* fs.writeFile(
          path.join(cwd, "binary.bin"),
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x41]),
        );
        yield* put("oversized.txt", "x\n".repeat(60_000));
        yield* fs.symlink(outsideSecret, path.join(cwd, "escape-link.txt"));
        yield* fs.symlink(path.join(cwd, "multi.txt"), path.join(cwd, "local-link.txt"));

        const executedArgs: Array<ReadonlyArray<string>> = [];
        const trackingPanelLayer = Layer.fresh(GitCommitPanel.layer).pipe(
          Layer.provide(
            Layer.effect(
              GitVcsDriver.GitVcsDriver,
              Effect.map(GitVcsDriver.GitVcsDriver, (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  execute: (input) => {
                    executedArgs.push(input.args);
                    return real.execute(input);
                  },
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void }),
          ),
        );

        yield* Effect.gen(function* () {
          const trackedPanel = yield* GitCommitPanel.GitCommitPanel;
          const snapshot = yield* trackedPanel.inspect({ cwd });
          const byPath = new Map(
            snapshot.files.map((file) => [file.path, { added: file.added, removed: file.removed }]),
          );

          assert.deepEqual(byPath.get("empty.txt"), { added: 0, removed: 0 });
          assert.deepEqual(byPath.get("one-line.txt"), { added: 1, removed: 0 });
          assert.deepEqual(byPath.get("multi.txt"), { added: 3, removed: 0 });
          assert.deepEqual(byPath.get("binary.bin"), { added: null, removed: null });
          assert.deepEqual(byPath.get("oversized.txt"), { added: null, removed: null });
          assert.deepEqual(byPath.get("escape-link.txt"), { added: null, removed: null });
          assert.deepEqual(byPath.get("local-link.txt"), { added: null, removed: null });
          assert.isTrue(snapshot.worktrees[0]?.isMain);

          assert.isAbove(executedArgs.length, 0);
          const noIndexDuringInspect = executedArgs.filter(
            (args) => args[0] === "diff" && args.includes("--no-index"),
          );
          assert.strictEqual(noIndexDuringInspect.length, 0);

          const patch = yield* trackedPanel.diff({
            cwd,
            selection: { kind: "file", group: "untracked", path: "multi.txt" },
          });
          assert.include(patch.patch, "+gamma");
          const noIndexAfterDiff = executedArgs.filter(
            (args) => args[0] === "diff" && args.includes("--no-index"),
          );
          assert.strictEqual(noIndexAfterDiff.length, 1);
        }).pipe(Effect.provide(trackingPanelLayer));
      }),
  );
});
