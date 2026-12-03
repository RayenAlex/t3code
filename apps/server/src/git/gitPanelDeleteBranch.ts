import * as Effect from "effect/Effect";

import type {
  GitCommandError,
  GitPanelApplyInput,
  GitPanelRef,
  GitPanelSnapshot,
} from "@t3tools/contracts";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { ParsedGitPanelStatus } from "./gitPanelParsing.ts";

export interface GitPanelDeleteBranchDeps {
  readonly run: (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: Partial<GitVcsDriver.ExecuteGitInput>,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly optionalStdout: (
    cwd: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly readRefs: (cwd: string) => Effect.Effect<ReadonlyArray<GitPanelRef>, GitCommandError>;
  readonly matchesRepository: (
    cwd: string,
    common: string,
  ) => Effect.Effect<boolean, GitCommandError>;
  readonly readCheckout: (cwd: string) => Effect.Effect<
    Pick<GitPanelSnapshot, "branch" | "head" | "mergeHead" | "otherOperation"> & {
      readonly files: ParsedGitPanelStatus["files"];
    },
    GitCommandError
  >;
  readonly status: (cwd: string) => Effect.Effect<ParsedGitPanelStatus, GitCommandError>;
  readonly deleteLocalBranch: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<void, GitCommandError>;
  readonly panelError: (cwd: string, detail: string) => GitCommandError;
}

export const deleteGitPanelBranch = Effect.fn("GitCommitPanel.deleteBranch")(function* (
  deps: GitPanelDeleteBranchDeps,
  cwd: string,
  common: string,
  linked: string | null,
  current: Pick<GitPanelSnapshot, "branch" | "head" | "mergeHead">,
  action: Extract<GitPanelApplyInput["action"], { kind: "deleteBranch" }>,
) {
  const {
    run,
    optionalStdout,
    readRefs,
    matchesRepository,
    readCheckout,
    status,
    deleteLocalBranch,
    panelError,
  } = deps;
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
  const remove = deleteLocalBranch({ cwd, refName }).pipe(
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
