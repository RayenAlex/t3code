import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const GIT_PANEL_MAX_PATHS = 2000;
export const GIT_PANEL_MAX_COMMIT_MESSAGE_LENGTH = 10_000;
export const GIT_PANEL_LOG_LIMIT = 80;

const FilePath = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384));
const ObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const BranchRef = Schema.String.check(Schema.isPattern(/^refs\/(?:heads|remotes)\/[^\0]+$/));
const LocalBranchRef = Schema.String.check(Schema.isPattern(/^refs\/heads\/[^\0]+$/));
const RemoteBranchRef = Schema.String.check(Schema.isPattern(/^refs\/remotes\/[^\0]+$/));
const IndexVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const GitPanelTarget = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  worktreePath: Schema.optional(FilePath),
});
export type GitPanelTarget = typeof GitPanelTarget.Type;

const FileGroup = Schema.Literals(["staged", "unstaged", "untracked", "conflict"]);
export const GitPanelFile = Schema.Struct({
  path: FilePath,
  group: FileGroup,
  change: Schema.String,
  added: Schema.NullOr(NonNegativeInt),
  removed: Schema.NullOr(NonNegativeInt),
});
export type GitPanelFile = typeof GitPanelFile.Type;

const GitPanelRef = Schema.Struct({
  name: BranchRef,
  oid: ObjectId,
  canFetch: Schema.optionalKey(Schema.Boolean),
  ahead: Schema.optionalKey(NonNegativeInt),
  behind: Schema.optionalKey(NonNegativeInt),
});
export type GitPanelRef = typeof GitPanelRef.Type;

export const GitPanelSnapshot = Schema.Struct({
  path: FilePath,
  branch: Schema.NullOr(Schema.String),
  head: Schema.NullOr(ObjectId),
  upstream: Schema.NullOr(Schema.String),
  ahead: NonNegativeInt,
  behind: NonNegativeInt,
  mergeHead: Schema.NullOr(ObjectId),
  otherOperation: Schema.Boolean,
  indexVersion: IndexVersion,
  files: Schema.Array(GitPanelFile),
  refs: Schema.Array(GitPanelRef),
  worktrees: Schema.Array(
    Schema.Struct({
      path: FilePath,
      branch: Schema.NullOr(Schema.String),
      changed: Schema.NullOr(NonNegativeInt),
      conflicts: NonNegativeInt,
      isMain: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type GitPanelSnapshot = typeof GitPanelSnapshot.Type;

export const GitPanelLogInput = Schema.Struct({
  ...GitPanelTarget.fields,
  ref: Schema.optional(BranchRef),
});
export type GitPanelLogInput = typeof GitPanelLogInput.Type;

const GitPanelCommit = Schema.Struct({
  oid: ObjectId,
  parents: Schema.Array(ObjectId),
  author: Schema.String,
  date: Schema.String,
  subject: Schema.String,
});
export type GitPanelCommit = typeof GitPanelCommit.Type;

export const GitPanelLog = Schema.Struct({
  head: Schema.NullOr(ObjectId),
  target: Schema.NullOr(ObjectId),
  commits: Schema.Array(GitPanelCommit),
  more: Schema.Boolean,
});
export type GitPanelLog = typeof GitPanelLog.Type;

export const GitPanelDiffInput = Schema.Struct({
  ...GitPanelTarget.fields,
  selection: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("file"), path: FilePath, group: FileGroup }),
    Schema.Struct({ kind: Schema.Literal("commit"), oid: ObjectId }),
  ]),
});
export type GitPanelDiffInput = typeof GitPanelDiffInput.Type;

export const GitPanelDiff = Schema.Struct({ patch: Schema.String, truncated: Schema.Boolean });
export type GitPanelDiff = typeof GitPanelDiff.Type;

const FilePaths = Schema.Array(FilePath).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(GIT_PANEL_MAX_PATHS),
);
export const GitPanelApplyInput = Schema.Struct({
  ...GitPanelTarget.fields,
  indexVersion: IndexVersion,
  action: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("stage"), paths: FilePaths }),
    Schema.Struct({ kind: Schema.Literal("unstage"), paths: FilePaths }),
    Schema.Struct({
      kind: Schema.Literal("commit"),
      message: TrimmedNonEmptyString.check(Schema.isMaxLength(GIT_PANEL_MAX_COMMIT_MESSAGE_LENGTH)),
    }),
    Schema.Struct({ kind: Schema.Literal("fetchBranch"), ref: RemoteBranchRef }),
    Schema.Struct({ kind: Schema.Literal("merge"), ref: BranchRef, target: ObjectId }),
    Schema.Struct({
      kind: Schema.Literal("deleteBranch"),
      ref: LocalBranchRef,
      target: ObjectId,
      detachWorktreePath: Schema.optional(FilePath),
      force: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({ kind: Schema.Literal("abortMerge") }),
    Schema.Struct({ kind: Schema.Literal("push") }),
  ]),
});
export type GitPanelApplyInput = typeof GitPanelApplyInput.Type;

export const GitPanelApplyResult = Schema.Struct({
  path: FilePath,
  detachedWorktreePath: Schema.optional(FilePath),
  outcome: Schema.Literals([
    "updated",
    "committed",
    "merged",
    "conflicts",
    "review_again",
    "pushed",
    "up_to_date",
    "branch_deleted",
    "branch_fetched",
  ]),
});
export type GitPanelApplyResult = typeof GitPanelApplyResult.Type;
