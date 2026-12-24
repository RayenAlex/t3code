// oxlint-disable effecttsgo/node-builtin-import -- FileSystem does not expose O_NOFOLLOW/O_NONBLOCK open flags needed for symlink-safe untracked stats.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  GIT_PANEL_LOG_LIMIT,
  GIT_PANEL_MAX_COMMIT_MESSAGE_LENGTH,
  GIT_PANEL_MAX_PATHS,
  type GitPanelApplyInput,
  type GitPanelApplyResult,
  type GitPanelDiff,
  type GitPanelDiffInput,
  type GitPanelLog,
  type GitPanelLogInput,
  type GitPanelSnapshot,
  type GitPanelTarget,
} from "@t3tools/contracts/gitCommitPanel";
import { GitCommandError } from "@t3tools/contracts/git";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { deleteGitPanelBranch } from "./gitPanelDeleteBranch.ts";
import {
  REMOTE_REFS,
  countUntrackedLines,
  isObjectId,
  parseLog,
  parseRefs,
  parseRemotes,
  parseStats,
  parseStatus,
  resolveRemoteTrackingBranch,
} from "./gitPanelParsing.ts";

export interface GitPanelApplyOptions {
  readonly remoteExecOptions?: GitVcsDriver.GitRemoteExecutionOptions;
  readonly skipIndexVersionCheck?: boolean;
}

export class GitCommitPanel extends Context.Service<
  GitCommitPanel,
  {
    readonly inspect: (input: GitPanelTarget) => Effect.Effect<GitPanelSnapshot, GitCommandError>;
    readonly log: (input: GitPanelLogInput) => Effect.Effect<GitPanelLog, GitCommandError>;
    readonly diff: (input: GitPanelDiffInput) => Effect.Effect<GitPanelDiff, GitCommandError>;
    readonly apply: (
      input: GitPanelApplyInput,
      options?: GitPanelApplyOptions,
    ) => Effect.Effect<GitPanelApplyResult, GitCommandError>;
  }
>()("t3/git/GitCommitPanel") {}

const PATCH_BYTES = 96 * 1024;
const MAX_UNTRACKED_STATS = 24;
const SAFE_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const STALE_CHECKOUT =
  "The branch or index changed. Refresh and review the new state before retrying.";
const literal = (name: string) => `:(top,literal)${name}`;

function panelError(cwd: string, detail: string) {
  return new GitCommandError({ operation: "GitCommitPanel", command: "git", cwd, detail });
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
    const mergeHead = merge !== null && isObjectId(merge) ? merge : null;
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

  const readRemotes = Effect.fn("GitCommitPanel.readRemotes")(function* (cwd: string) {
    const { stdout } = yield* run(cwd, ["remote"]);
    return parseRemotes(stdout);
  });

  const readRefs = Effect.fn("GitCommitPanel.readRefs")(function* (cwd: string) {
    const { stdout } = yield* run(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)",
      "refs/heads/",
      REMOTE_REFS,
    ]);
    return parseRefs(stdout);
  });

  const fetchTrackingBranch = Effect.fn("GitCommitPanel.fetchTrackingBranch")(function* (
    cwd: string,
    ref: string,
    remoteExecOptions?: GitVcsDriver.GitRemoteExecutionOptions,
  ) {
    const tracking = resolveRemoteTrackingBranch(ref, yield* readRemotes(cwd));
    if (tracking === null) {
      return yield* panelError(cwd, "The selected branch has no configured remote.");
    }
    yield* git.fetchRemoteTrackingBranch({ cwd, ...tracking, ...remoteExecOptions });
  });

  const readUntrackedStats = Effect.fn("GitCommitPanel.readUntrackedStats")(function* (
    cwd: string,
    file: string,
  ) {
    if (file.endsWith("/")) return undefined;
    const parent = yield* fs
      .realPath(path.dirname(path.join(cwd, file)))
      .pipe(Effect.orElseSucceed(() => null));
    if (parent === null || !KnownWorkspaces.isWithinRoot(path, parent, cwd)) {
      return undefined;
    }
    const fullPath = path.join(parent, path.basename(file));
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              const before = await NodeFSP.lstat(fullPath, { bigint: true });
              if (!before.isFile()) return null;
              const handle = await NodeFSP.open(
                fullPath,
                NodeFS.constants.O_RDONLY |
                  (NodeFS.constants.O_NOFOLLOW ?? 0) |
                  (NodeFS.constants.O_NONBLOCK ?? 0),
              );
              let accepted = false;
              try {
                const info = await handle.stat({ bigint: true });
                if (
                  !info.isFile() ||
                  info.dev !== before.dev ||
                  info.ino !== before.ino ||
                  info.size > BigInt(PATCH_BYTES)
                ) {
                  return null;
                }
                accepted = true;
                return { handle, size: Number(info.size) };
              } finally {
                if (!accepted) await handle.close();
              }
            },
            catch: () => panelError(cwd, "Could not inspect the untracked file."),
          }),
          (resource) =>
            resource
              ? Effect.promise(() => resource.handle.close().catch(() => undefined))
              : Effect.void,
        );
        if (opened === null) return undefined;
        return yield* Effect.tryPromise({
          try: async () => {
            const buffer = new Uint8Array(Math.min(opened.size + 1, PATCH_BYTES + 1));
            let offset = 0;
            while (offset < buffer.length) {
              const { bytesRead } = await opened.handle.read(
                buffer,
                offset,
                buffer.length - offset,
                null,
              );
              if (bytesRead === 0) break;
              offset += bytesRead;
            }
            if (offset > PATCH_BYTES) return undefined;
            return countUntrackedLines(buffer.subarray(0, offset));
          },
          catch: () => panelError(cwd, "Could not read the untracked file."),
        });
      }),
    ).pipe(Effect.orElseSucceed(() => undefined));
  });

  const untrackedDiff = Effect.fn("GitCommitPanel.untrackedDiff")(function* (
    cwd: string,
    file: string,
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
    const result = yield* run(cwd, ["diff", "--no-index", ...SAFE_DIFF, "--", "/dev/null", file], {
      maxOutputBytes: PATCH_BYTES,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
    });
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      return yield* panelError(cwd, "Could not read the untracked file.");
    }
    return result;
  });

  const inspect: GitCommitPanel["Service"]["inspect"] = Effect.fn("GitCommitPanel.inspect")(
    function* (input) {
      const { cwd, paths, common } = yield* resolve(input);
      const [current, rawRefs, remotes, staged, unstaged] = yield* Effect.all(
        [
          readCheckout(cwd),
          run(
            cwd,
            [
              "for-each-ref",
              "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream:track,nobracket)",
              "refs/heads/",
              REMOTE_REFS,
            ],
            { env: { LANGUAGE: "C", LC_ALL: "C" } },
          ),
          readRemotes(cwd),
          run(cwd, ["diff", "--cached", ...SAFE_DIFF, "--numstat", "-z"]),
          run(cwd, ["diff", ...SAFE_DIFF, "--numstat", "-z"]),
        ],
        { concurrency: 5 },
      );
      const refs = parseRefs(rawRefs.stdout, remotes);
      const stagedStats = parseStats(staged.stdout);
      const unstagedStats = parseStats(unstaged.stdout);
      const untrackedStats = new Map(
        yield* Effect.forEach(
          current.files.filter((file) => file.group === "untracked").slice(0, MAX_UNTRACKED_STATS),
          (file) =>
            readUntrackedStats(cwd, file.path).pipe(
              Effect.map((stats) => [file.path, stats] as const),
            ),
          { concurrency: 4 },
        ),
      );
      const worktrees = yield* Effect.forEach(
        paths,
        (candidate, index) =>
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
              isMain: index === 0,
            };
          }).pipe(
            Effect.orElseSucceed(() => ({
              path: candidate,
              branch: null,
              changed: null,
              conflicts: 0,
              isMain: index === 0,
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
      `--max-count=${GIT_PANEL_LOG_LIMIT + 1}`,
      "--no-show-signature",
      "--format=%H%x00%P%x00%an%x00%aI%x00%s",
      range,
      "--",
    ]);
    return { head, target, ...parseLog(stdout, GIT_PANEL_LOG_LIMIT) };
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
          ? yield* untrackedDiff(cwd, selection.path)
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

  const deleteBranchDeps = {
    run,
    optionalStdout,
    readRefs,
    matchesRepository,
    readCheckout,
    status,
    deleteLocalBranch: git.deleteLocalBranch,
    panelError,
  };

  const apply: GitCommitPanel["Service"]["apply"] = Effect.fn("GitCommitPanel.apply")(
    function* (input, applyOptions) {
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
          if (
            applyOptions?.skipIndexVersionCheck !== true &&
            current.indexVersion !== input.indexVersion
          )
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
              const files = [...new Set(action.paths)];
              if (files.length === 0 || files.length > GIT_PANEL_MAX_PATHS) {
                return yield* panelError(
                  cwd,
                  `Select between 1 and ${GIT_PANEL_MAX_PATHS} files at a time.`,
                );
              }
              const eligible = new Set(
                current.files
                  .filter((file) =>
                    action.kind === "unstage"
                      ? file.group === "staged"
                      : file.group !== "staged" && !file.path.endsWith("/"),
                  )
                  .map((file) => file.path),
              );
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
              const message = action.message.trim();
              if (message.length === 0 || message.length > GIT_PANEL_MAX_COMMIT_MESSAGE_LENGTH) {
                return yield* panelError(
                  cwd,
                  `Commit messages must be between 1 and ${GIT_PANEL_MAX_COMMIT_MESSAGE_LENGTH} characters.`,
                );
              }
              const [subject = "", ...body] = message.split(/\r?\n/);
              yield* git.commit(cwd, subject, body.join("\n")).pipe(
                Effect.catchTags({
                  GitNothingToCommitError: (cause) => Effect.fail(panelError(cwd, cause.detail)),
                }),
              );
              return { path: cwd, outcome: "committed" } as const;
            }
            case "deleteBranch":
              return yield* deleteGitPanelBranch(
                deleteBranchDeps,
                cwd,
                common,
                linked,
                current,
                action,
              );
            case "push": {
              if (current.branch === null || current.head === null || current.mergeHead !== null) {
                return yield* panelError(
                  cwd,
                  "Finish the merge or switch to a branch with a commit before pushing.",
                );
              }
              if (applyOptions?.remoteExecOptions?.beforeRemoteExecution) {
                yield* applyOptions.remoteExecOptions.beforeRemoteExecution;
              }
              const result = yield* git.pushCurrentBranch(
                cwd,
                current.branch,
                applyOptions?.remoteExecOptions,
              );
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
              if (applyOptions?.remoteExecOptions?.beforeRemoteExecution) {
                yield* applyOptions.remoteExecOptions.beforeRemoteExecution;
              }
              yield* fetchTrackingBranch(cwd, action.ref, applyOptions?.remoteExecOptions);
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
                const tracking = resolveRemoteTrackingBranch(action.ref, yield* readRemotes(cwd));
                if (tracking !== null) {
                  if (applyOptions?.remoteExecOptions?.beforeRemoteExecution) {
                    yield* applyOptions.remoteExecOptions.beforeRemoteExecution;
                  }
                  yield* git.fetchRemoteTrackingBranch({
                    cwd,
                    ...tracking,
                    ...applyOptions?.remoteExecOptions,
                  });
                  if (!(yield* unchanged())) return { path: cwd, outcome: "review_again" } as const;
                  const afterFetch = yield* readCheckout(cwd);
                  if (afterFetch.indexVersion !== current.indexVersion) {
                    return yield* panelError(cwd, STALE_CHECKOUT);
                  }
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
              if (applyOptions?.remoteExecOptions?.onBeforeLocalCheckout) {
                yield* applyOptions.remoteExecOptions.onBeforeLocalCheckout;
              }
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
