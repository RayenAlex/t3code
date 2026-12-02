import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  GitCommandError,
  type GitPanelApplyInput,
  type GitPanelApplyResult,
  type GitPanelCommit,
  type GitPanelDiff,
  type GitPanelDiffInput,
  type GitPanelFile,
  type GitPanelLog,
  type GitPanelLogInput,
  type GitPanelRef,
  type GitPanelSnapshot,
  type GitPanelTarget,
} from "@t3tools/contracts";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

export class GitCommitPanel extends Context.Service<
  GitCommitPanel,
  {
    readonly inspect: (input: GitPanelTarget) => Effect.Effect<GitPanelSnapshot, GitCommandError>;
    readonly log: (input: GitPanelLogInput) => Effect.Effect<GitPanelLog, GitCommandError>;
    readonly diff: (input: GitPanelDiffInput) => Effect.Effect<GitPanelDiff, GitCommandError>;
    readonly apply: (
      input: GitPanelApplyInput,
    ) => Effect.Effect<GitPanelApplyResult, GitCommandError>;
  }
>()("t3/git/GitCommitPanel") {}

const PATCH_BYTES = 96 * 1024;
const LOG_LIMIT = 80;
const REMOTE_REFS = "refs/remotes/";
const MAX_UNTRACKED_STATS = 24;
const SAFE_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const STALE_CHECKOUT =
  "The branch or index changed. Refresh and review the new state before retrying.";
const objectId = (value: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const literal = (name: string) => `:(top,literal)${name}`;

function panelError(cwd: string, detail: string) {
  return new GitCommandError({ operation: "GitCommitPanel", command: "git", cwd, detail });
}

function parseStatus(stdout: string) {
  let head: string | null = null;
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: Array<Pick<GitPanelFile, "path" | "group" | "change">> = [];
  const index: Array<readonly string[]> = [];
  for (const record of stdout.split("\0")) {
    if (record.startsWith("# branch.oid ")) {
      const value = record.slice(13);
      head = objectId(value) ? value : null;
    } else if (record.startsWith("# branch.head ")) {
      const value = record.slice(14);
      branch = value === "(detached)" ? null : value;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice(18);
    } else if (record.startsWith("# branch.ab ")) {
      const counts = /^\+(\d+) -(\d+)$/.exec(record.slice(12));
      ahead = Number(counts?.[1] ?? 0);
      behind = Number(counts?.[2] ?? 0);
    } else if (record.startsWith("? ")) {
      files.push({ path: record.slice(2), group: "untracked", change: "?" });
    } else if (record.startsWith("1 ")) {
      const fields = record.split(" ", 8);
      const name = record.slice(fields.join(" ").length + 1);
      const [x, y] = fields[1] ?? "..";
      if (x && x !== ".") {
        files.push({ path: name, group: "staged", change: x });
        index.push([name, x, fields[4] ?? "", fields[7] ?? ""]);
      }
      if (y && y !== ".") files.push({ path: name, group: "unstaged", change: y });
    } else if (record.startsWith("u ")) {
      const fields = record.split(" ", 10);
      const name = record.slice(fields.join(" ").length + 1);
      files.push({ path: name, group: "conflict", change: fields[1] ?? "U" });
      index.push([name, ...fields.slice(1, 6), ...fields.slice(7)]);
    }
  }
  return { branch, head, upstream, ahead, behind, files, index };
}

function parseStats(stdout: string) {
  const stats = new Map<string, { added: number | null; removed: number | null }>();
  for (const record of stdout.split("\0")) {
    const [added, removed] = record.split("\t", 2);
    if (added === undefined || removed === undefined) continue;
    const name = record.slice(added.length + removed.length + 2);
    // An unmerged entry can emit an empty counters row before its worktree diff.
    if (/^(?:\d+|-)\t(?:\d+|-)\t/.test(record)) {
      stats.set(name, {
        added: added === "-" ? null : Number(added),
        removed: removed === "-" ? null : Number(removed),
      });
    }
  }
  return stats;
}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const known = yield* KnownWorkspaces.KnownWorkspaces;
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const run = (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: Partial<GitVcsDriver.ExecuteGitInput>,
  ) => git.execute({ ...options, cwd, args, operation: "GitCommitPanel" });

  const optionalStdout = Effect.fn("GitCommitPanel.optionalStdout")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* run(cwd, args, { allowNonZeroExit: true });
    return result.exitCode === 0 ? result.stdout.replace(/\r?\n$/, "") : null;
  });

  const commonDir = Effect.fn("GitCommitPanel.commonDir")(function* (cwd: string) {
    const dir = yield* optionalStdout(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    return dir === null ? null : yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => null));
  });

  const matchesRepository = Effect.fn("GitCommitPanel.matchesRepository")(function* (
    cwd: string,
    common: string,
  ) {
    return (
      (yield* commonDir(cwd)) === common &&
      (yield* optionalStdout(cwd, ["rev-parse", "--is-inside-work-tree"])) === "true"
    );
  });

  const resolve = Effect.fn("GitCommitPanel.resolve")(function* (input: GitPanelTarget) {
    yield* known
      .assertContains(input.cwd)
      .pipe(
        Effect.mapError(() => panelError(input.cwd, "This project is not an available workspace.")),
      );
    const [root, common] = yield* Effect.all(
      [optionalStdout(input.cwd, ["rev-parse", "--show-toplevel"]), commonDir(input.cwd)],
      { concurrency: 2 },
    );
    if (root === null || common === null) {
      return yield* panelError(input.cwd, "This workspace is not a Git checkout.");
    }
    const paths = yield* git.listWorktreePaths(root);
    const cwd = yield* fs
      .realPath(input.worktreePath ?? root)
      .pipe(
        Effect.mapError(() =>
          panelError(input.cwd, "The selected worktree is no longer available."),
        ),
      );
    if (
      !paths.some((candidate) => path.relative(candidate, cwd) === "") ||
      (cwd !== root && !(yield* matchesRepository(cwd, common)))
    ) {
      return yield* panelError(cwd, "The selected directory is not a worktree of this repository.");
    }
    return { cwd, paths, common };
  });

  const status = Effect.fn("GitCommitPanel.status")(function* (cwd: string) {
    const result = yield* run(cwd, [
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--ignore-submodules=dirty",
    ]);
    return parseStatus(result.stdout);
  });

  const readCheckout = Effect.fn("GitCommitPanel.readCheckout")(function* (cwd: string) {
    const [current, merge, gitDir] = yield* Effect.all(
      [
        status(cwd),
        optionalStdout(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]),
        run(cwd, ["rev-parse", "--absolute-git-dir"]).pipe(
          Effect.map(({ stdout }) => stdout.replace(/\r?\n$/, "")),
        ),
      ],
      { concurrency: 3 },
    );
    const otherOperation = (yield* Effect.forEach(
      ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"],
      (marker) => fs.exists(path.join(gitDir, marker)),
      { concurrency: 3 },
    ).pipe(
      Effect.mapError(() => panelError(cwd, "Could not check for an in-progress Git operation.")),
    )).some(Boolean);
    const mergeHead = merge !== null && objectId(merge) ? merge : null;
    const { index, ...rest } = current;
    const indexMaterial = [
      current.head ?? "",
      current.branch ?? "",
      mergeHead ?? "",
      otherOperation ? "1" : "0",
      ...index.map((entry) => entry.join("\0")),
    ].join("\0\0");
    const indexVersion = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(indexMaterial))
      .pipe(
        Effect.map(Hex.encode),
        Effect.mapError(() => panelError(cwd, "Could not verify the checkout version.")),
      );
    return { ...rest, mergeHead, otherOperation, indexVersion };
  });

  const readRefs = Effect.fn("GitCommitPanel.readRefs")(function* (cwd: string) {
    const { stdout } = yield* run(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)",
      "refs/heads/",
      REMOTE_REFS,
    ]);
    const refs: GitPanelRef[] = [];
    const defaultRefs = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const [name, oid, symref] = line.split("\0");
      if (!name || !oid || !objectId(oid)) continue;
      if (!symref) refs.push({ name, oid });
      else if (name.startsWith(REMOTE_REFS) && name.endsWith("/HEAD")) defaultRefs.add(symref);
    }
    return defaultRefs.size === 0
      ? refs
      : refs.toSorted((a, b) => Number(defaultRefs.has(b.name)) - Number(defaultRefs.has(a.name)));
  });

  const fetchTrackingBranch = Effect.fn("GitCommitPanel.fetchTrackingBranch")(function* (
    cwd: string,
    ref: string,
  ) {
    const shortRef = ref.slice(REMOTE_REFS.length);
    const { stdout } = yield* run(cwd, ["remote"]);
    const remoteName = stdout
      .split(/\r?\n/)
      .filter((remote) => remote && shortRef.startsWith(`${remote}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!remoteName) return yield* panelError(cwd, "The selected branch has no configured remote.");
    yield* git.fetchRemoteTrackingBranch({
      cwd,
      remoteName,
      remoteBranch: shortRef.slice(remoteName.length + 1),
    });
  });

  const untrackedDiff = Effect.fn("GitCommitPanel.untrackedDiff")(function* (
    cwd: string,
    file: string,
    mode: "patch" | "numstat",
  ) {
    if (file.endsWith("/"))
      return yield* panelError(cwd, "Nested repositories are not previewable as files.");
    const parent = yield* fs
      .realPath(path.dirname(path.join(cwd, file)))
      .pipe(Effect.mapError(() => panelError(cwd, "The selected file is no longer available.")));
    if (!KnownWorkspaces.isWithinRoot(path, parent, cwd)) {
      return yield* panelError(cwd, "The selected file is outside this checkout.");
    }
    const entry = yield* fs
      .lstat(path.join(parent, path.basename(file)))
      .pipe(Effect.mapError(() => panelError(cwd, "The selected file is no longer available.")));
    if (entry.type !== "File" && entry.type !== "SymbolicLink") {
      return yield* panelError(cwd, "Only regular files and symbolic links can be previewed.");
    }
    const result = yield* run(
      cwd,
      [
        "diff",
        "--no-index",
        ...SAFE_DIFF,
        ...(mode === "numstat" ? ["--numstat", "-z"] : []),
        "--",
        "/dev/null",
        file,
      ],
      { maxOutputBytes: PATCH_BYTES, appendTruncationMarker: true, allowNonZeroExit: true },
    );
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      return yield* panelError(cwd, "Could not read the untracked file.");
    }
    return result;
  });

  const inspect: GitCommitPanel["Service"]["inspect"] = Effect.fn("GitCommitPanel.inspect")(
    function* (input) {
      const { cwd, paths, common } = yield* resolve(input);
      const [current, refs, staged, unstaged] = yield* Effect.all(
        [
          readCheckout(cwd),
          readRefs(cwd),
          run(cwd, ["diff", "--cached", ...SAFE_DIFF, "--numstat", "-z"]),
          run(cwd, ["diff", ...SAFE_DIFF, "--numstat", "-z"]),
        ],
        { concurrency: 4 },
      );
      const stagedStats = parseStats(staged.stdout);
      const unstagedStats = parseStats(unstaged.stdout);
      const untrackedStats = new Map(
        yield* Effect.forEach(
          current.files.filter((file) => file.group === "untracked").slice(0, MAX_UNTRACKED_STATS),
          (file) =>
            untrackedDiff(cwd, file.path, "numstat").pipe(
              Effect.map(
                ({ stdout }) => [file.path, parseStats(stdout).values().next().value] as const,
              ),
              Effect.orElseSucceed(() => [file.path, undefined] as const),
            ),
          { concurrency: 3 },
        ),
      );
      const worktrees = yield* Effect.forEach(
        paths,
        (candidate) =>
          Effect.gen(function* () {
            const item =
              path.relative(candidate, cwd) === ""
                ? current
                : (yield* matchesRepository(candidate, common))
                  ? yield* status(candidate)
                  : null;
            return {
              path: candidate,
              branch: item?.branch ?? null,
              changed: item ? new Set(item.files.map((file) => file.path)).size : null,
              conflicts: item?.files.filter((file) => file.group === "conflict").length ?? 0,
            };
          }).pipe(
            Effect.orElseSucceed(() => ({
              path: candidate,
              branch: null,
              changed: null,
              conflicts: 0,
            })),
          ),
        { concurrency: 3 },
      );
      return {
        ...current,
        path: cwd,
        refs,
        worktrees,
        files: current.files.map((file) => ({
          ...file,
          ...({
            staged: stagedStats,
            unstaged: unstagedStats,
            untracked: untrackedStats,
            conflict: unstagedStats,
          }[file.group].get(file.path) ?? { added: null, removed: null }),
        })),
      };
    },
  );

  const log: GitCommitPanel["Service"]["log"] = Effect.fn("GitCommitPanel.log")(function* (input) {
    const { cwd } = yield* resolve(input);
    const head = yield* optionalStdout(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const target =
      input.ref === undefined
        ? head
        : ((yield* readRefs(cwd)).find((ref) => ref.name === input.ref)?.oid ?? null);
    if (input.ref !== undefined && target === null) {
      return yield* panelError(cwd, "The selected branch no longer exists.");
    }
    if (target === null) return { head, target, commits: [], more: false };
    const range = input.ref !== undefined && head !== null ? `${head}..${target}` : target;
    const { stdout } = yield* run(cwd, [
      "log",
      "--topo-order",
      "-z",
      `--max-count=${LOG_LIMIT + 1}`,
      "--no-show-signature",
      "--format=%H%x00%P%x00%an%x00%aI%x00%s",
      range,
      "--",
    ]);
    const fields = stdout.split("\0");
    const commits: GitPanelCommit[] = [];
    for (let i = 0; i + 4 < fields.length; i += 5) {
      const [oid = "", parents = "", author = "", date = "", subject = ""] = fields.slice(i, i + 5);
      if (objectId(oid))
        commits.push({ oid, parents: parents.split(" ").filter(objectId), author, date, subject });
    }
    return { head, target, commits: commits.slice(0, LOG_LIMIT), more: commits.length > LOG_LIMIT };
  });

  const diff: GitCommitPanel["Service"]["diff"] = Effect.fn("GitCommitPanel.diff")(
    function* (input) {
      const { cwd } = yield* resolve(input);
      const selection = input.selection;
      const options = { maxOutputBytes: PATCH_BYTES, appendTruncationMarker: true };
      if (selection.kind === "commit") {
        const result = yield* run(
          cwd,
          [
            "show",
            "--format=",
            "--no-show-signature",
            "--diff-merges=first-parent",
            ...SAFE_DIFF,
            "--stat",
            "--patch",
            `${selection.oid}^{commit}`,
            "--",
          ],
          options,
        );
        return { patch: result.stdout, truncated: result.stdoutTruncated };
      }
      const current = yield* status(cwd);
      if (
        !current.files.some(
          (file) => file.path === selection.path && file.group === selection.group,
        )
      ) {
        return yield* panelError(cwd, "The selected file changed. Refresh the file list.");
      }
      const result =
        selection.group === "untracked"
          ? yield* untrackedDiff(cwd, selection.path, "patch")
          : yield* run(
              cwd,
              [
                "diff",
                ...SAFE_DIFF,
                ...(selection.group === "staged"
                  ? ["--cached"]
                  : selection.group === "conflict"
                    ? ["--cc"]
                    : []),
                "--",
                literal(selection.path),
              ],
              options,
            );
      return { patch: result.stdout, truncated: result.stdoutTruncated };
    },
  );

  const deleteBranch = Effect.fn("GitCommitPanel.deleteBranch")(function* (
    cwd: string,
    common: string,
    linked: string | null,
    current: Pick<GitPanelSnapshot, "branch" | "head" | "mergeHead">,
    action: Extract<GitPanelApplyInput["action"], { kind: "deleteBranch" }>,
  ) {
    const prefix = "refs/heads/";
    if (!action.ref.startsWith(prefix)) {
      return yield* panelError(cwd, "Only local branches can be deleted here.");
    }
    if (current.mergeHead !== null) {
      return yield* panelError(cwd, "Finish or abort the merge before deleting a branch.");
    }
    const refName = action.ref.slice(prefix.length);
    if (refName === current.branch) {
      return yield* panelError(cwd, "The current branch cannot be deleted.");
    }
    const hasReviewedTip = readRefs(cwd).pipe(
      Effect.map((refs) =>
        refs.some(({ name, oid }) => name === action.ref && oid === action.target),
      ),
    );
    const staleBranch = panelError(
      cwd,
      "The selected branch changed or no longer exists. Refresh before deleting it.",
    );
    if (!(yield* hasReviewedTip)) return yield* staleBranch;
    const remove = git
      .deleteLocalBranch({ cwd, refName })
      .pipe(
        Effect.mapError((error) =>
          error.detail === "git branch delete failed"
            ? panelError(
                cwd,
                "Git refused to delete the branch. Check that it is merged and not checked out in any worktree.",
              )
            : error,
        ),
      );
    if (linked === null) {
      yield* remove;
    } else {
      if (!(yield* matchesRepository(linked, common))) {
        return yield* panelError(linked, "The selected linked worktree is no longer available.");
      }
      const checkout = yield* readCheckout(linked);
      if (checkout.branch !== refName || checkout.head !== action.target) {
        return yield* staleBranch;
      }
      if (checkout.files.length > 0 || checkout.mergeHead || checkout.otherOperation) {
        return yield* panelError(
          linked,
          "Detaching requires a clean linked worktree with no Git operation in progress.",
        );
      }
      const mergedInto = (commit: string) =>
        run(cwd, ["merge-base", "--is-ancestor", action.target, commit], {
          allowNonZeroExit: true,
        }).pipe(Effect.map(({ exitCode }) => exitCode === 0));
      if (current.head === null || !(yield* mergedInto(current.head))) {
        return yield* panelError(
          cwd,
          "The branch must be merged into this checkout before detaching it.",
        );
      }
      // Git branch -d uses the upstream in preference to the current HEAD.
      const upstream = yield* optionalStdout(linked, [
        "rev-parse",
        "--verify",
        "--quiet",
        "@{upstream}^{commit}",
      ]);
      if (upstream !== null && !(yield* mergedInto(upstream))) {
        return yield* panelError(cwd, "The branch is not fully merged into its upstream.");
      }
      if (!(yield* hasReviewedTip)) return yield* staleBranch;
      yield* Effect.gen(function* () {
        yield* run(linked, ["switch", "--detach", "--no-recurse-submodules"]);
        if (!(yield* hasReviewedTip)) return yield* staleBranch;
        yield* remove;
      }).pipe(
        Effect.tapError((error) =>
          Effect.gen(function* () {
            if (!(yield* matchesRepository(linked, common))) return yield* error;
            const after = yield* status(linked);
            if (after.branch === refName) return;
            if (
              after.branch !== null ||
              after.head !== action.target ||
              after.files.length > 0 ||
              !(yield* hasReviewedTip)
            ) {
              return yield* error;
            }
            // Restore the original checkout even if another worktree also holds the branch.
            yield* run(linked, [
              "switch",
              "--ignore-other-worktrees",
              "--no-guess",
              "--no-recurse-submodules",
              "--",
              refName,
            ]);
          }).pipe(
            Effect.mapError(() =>
              panelError(
                linked,
                "Branch deletion failed after the linked worktree changed. Refresh to review both.",
              ),
            ),
          ),
        ),
        Effect.uninterruptible,
      );
    }
    return {
      path: cwd,
      outcome: "branch_deleted",
      ...(linked === null ? {} : { detachedWorktreePath: linked }),
    } as const;
  });

  const apply: GitCommitPanel["Service"]["apply"] = Effect.fn("GitCommitPanel.apply")(
    function* (input) {
      const { cwd, common, paths } = yield* resolve(input);
      const detachPath =
        input.action.kind === "deleteBranch" ? input.action.detachWorktreePath : undefined;
      const linked =
        detachPath === undefined
          ? null
          : yield* fs.realPath(detachPath).pipe(Effect.orElseSucceed(() => null));
      if (
        detachPath !== undefined &&
        (linked === null ||
          path.relative(cwd, linked) === "" ||
          !paths.slice(1).some((candidate) => path.relative(candidate, linked) === ""))
      ) {
        return yield* panelError(cwd, "Select a different linked worktree to detach.");
      }
      const workspaces = linked === null ? [cwd] : [cwd, linked].sort();
      return yield* workspaces.reduceRight(
        (operation, workspace) => withWorkspaceLease(workspace, operation),
        Effect.gen(function* () {
          if (!(yield* matchesRepository(cwd, common))) {
            return yield* panelError(cwd, "The selected worktree is no longer available.");
          }
          const current = yield* readCheckout(cwd);
          if (current.indexVersion !== input.indexVersion)
            return yield* panelError(cwd, STALE_CHECKOUT);
          if (current.otherOperation)
            return yield* panelError(
              cwd,
              "Finish the other Git operation before making changes here.",
            );
          const action = input.action;
          switch (action.kind) {
            case "stage":
            case "unstage": {
              const eligible = new Set(
                current.files
                  .filter((file) =>
                    action.kind === "unstage"
                      ? file.group === "staged"
                      : file.group !== "staged" && !file.path.endsWith("/"),
                  )
                  .map((file) => file.path),
              );
              const files = [...new Set(action.paths)];
              if (files.some((file) => !eligible.has(file)))
                return yield* panelError(cwd, STALE_CHECKOUT);
              const conflicts = new Set(
                current.files.filter((file) => file.group === "conflict").map((file) => file.path),
              );
              for (const file of files.filter((name) => conflicts.has(name))) {
                const checked = yield* run(
                  cwd,
                  ["diff", "--ours", "--check", ...SAFE_DIFF, "--", literal(file)],
                  {
                    allowNonZeroExit: true,
                    env: { LC_ALL: "C" },
                  },
                );
                if (checked.stdout.includes("leftover conflict marker")) {
                  return yield* panelError(
                    cwd,
                    "Remove the conflict markers before staging the resolution.",
                  );
                }
              }
              const fromStdin = ["--pathspec-from-file=-", "--pathspec-file-nul"];
              yield* run(
                cwd,
                action.kind === "stage"
                  ? ["add", ...fromStdin]
                  : ["reset", "--quiet", ...fromStdin],
                {
                  stdin: files.map((name) => `${literal(name)}\0`).join(""),
                },
              );
              return { path: cwd, outcome: "updated" } as const;
            }
            case "commit": {
              if (current.files.some((file) => file.group === "conflict")) {
                return yield* panelError(cwd, "Resolve all conflicts before committing.");
              }
              if (
                current.branch === null ||
                (current.mergeHead === null &&
                  !current.files.some((file) => file.group === "staged"))
              ) {
                return yield* panelError(
                  cwd,
                  "A branch and staged changes are required to commit.",
                );
              }
              const [subject = "", ...body] = action.message.trim().split(/\r?\n/);
              yield* git.commit(cwd, subject, body.join("\n")).pipe(
                Effect.catchTags({
                  GitNothingToCommitError: (cause) => Effect.fail(panelError(cwd, cause.detail)),
                }),
              );
              return { path: cwd, outcome: "committed" } as const;
            }
            case "deleteBranch":
              return yield* deleteBranch(cwd, common, linked, current, action);
            case "push": {
              if (current.branch === null || current.head === null || current.mergeHead !== null) {
                return yield* panelError(
                  cwd,
                  "Finish the merge or switch to a branch with a commit before pushing.",
                );
              }
              const result = yield* git.pushCurrentBranch(cwd, current.branch);
              return {
                path: cwd,
                outcome: result.status === "pushed" ? "pushed" : "up_to_date",
              } as const;
            }
            case "abortMerge": {
              if (current.mergeHead === null)
                return yield* panelError(cwd, "No merge is in progress.");
              yield* run(cwd, ["merge", "--abort"]);
              return { path: cwd, outcome: "updated" } as const;
            }
            case "fetchBranch": {
              if (
                !action.ref.startsWith(REMOTE_REFS) ||
                !(yield* readRefs(cwd)).some(({ name }) => name === action.ref)
              ) {
                return yield* panelError(
                  cwd,
                  "Select an existing remote tracking branch to refresh.",
                );
              }
              yield* fetchTrackingBranch(cwd, action.ref);
              return { path: cwd, outcome: "branch_fetched" } as const;
            }
            case "merge": {
              if (!current.head || !current.branch || current.mergeHead) {
                return yield* panelError(
                  cwd,
                  "Switch to a branch with a commit and finish any in-progress merge first.",
                );
              }
              if (current.files.some(({ group }) => group === "staged" || group === "conflict")) {
                return yield* panelError(
                  cwd,
                  "Commit or unstage your staged changes before merging.",
                );
              }
              const unchanged = () =>
                readRefs(cwd).pipe(
                  Effect.map((refs) =>
                    refs.some((ref) => ref.name === action.ref && ref.oid === action.target),
                  ),
                );
              if (!(yield* unchanged())) return { path: cwd, outcome: "review_again" } as const;
              if (action.ref.startsWith(REMOTE_REFS)) {
                yield* fetchTrackingBranch(cwd, action.ref);
                if (!(yield* unchanged())) return { path: cwd, outcome: "review_again" } as const;
                const afterFetch = yield* readCheckout(cwd);
                if (afterFetch.indexVersion !== current.indexVersion) {
                  return yield* panelError(cwd, STALE_CHECKOUT);
                }
              }
              const ancestry = yield* run(
                cwd,
                ["merge-base", "--is-ancestor", action.target, current.head],
                {
                  allowNonZeroExit: true,
                },
              );
              if (ancestry.exitCode === 0) return { path: cwd, outcome: "up_to_date" } as const;
              // Use the reviewed object, not a ref that a parallel fetch can move.
              const result = yield* run(
                cwd,
                [
                  "merge",
                  "--no-edit",
                  "--no-autostash",
                  "--no-overwrite-ignore",
                  "--no-squash",
                  "--commit",
                  "--",
                  action.target,
                ],
                { allowNonZeroExit: true, env: { LANGUAGE: "C", LC_ALL: "C" } },
              );
              if (result.exitCode === 0) return { path: cwd, outcome: "merged" } as const;
              const after = yield* readCheckout(cwd);
              if (after.mergeHead && after.files.some((file) => file.group === "conflict")) {
                return { path: cwd, outcome: "conflicts" } as const;
              }
              if (result.stderr.includes("would be overwritten by merge:")) {
                return yield* panelError(
                  cwd,
                  "This merge would overwrite local files. Commit, stash, or move the affected files before merging.",
                );
              }
              return yield* panelError(
                cwd,
                "Git could not merge the selected branch. Check for unrelated history, concurrent changes, or failing Git hooks.",
              );
            }
          }
        }),
      );
    },
  );

  return GitCommitPanel.of({ inspect, log, diff, apply });
});

export const layer = Layer.effect(GitCommitPanel, make);
