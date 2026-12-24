import {
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  type GitRemoteAuthCancelInput,
  type GitRemoteAuthCancelResult,
  type GitRemoteAuthCredentialSaveStatus,
  type GitRemoteAuthOperationKind,
  GitRemoteAuthPermitError,
  type GitRemoteAuthResumeInput,
  type GitRemoteAuthResumeResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsPullResult,
} from "@t3tools/contracts/git";
import type { GitPanelApplyInput, GitPanelApplyResult } from "@t3tools/contracts/gitCommitPanel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { containsControlCharacters } from "../vcs/gitRemoteAuthClassification.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as GitCommitPanel from "./GitCommitPanel.ts";
import type { GitStackedActionResumeContext } from "./GitManager.ts";
import * as GitTransientCredentialService from "./GitTransientCredentialService.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

const PERMIT_TTL_MS = 10 * 60 * 1000;
const MAX_PERMITS = 256;
const DEFAULT_MAX_ATTEMPTS = 5;

export interface GitRemoteAuthCallerContext {
  readonly sessionId: AuthSessionId;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly isTransportConfidential: boolean;
  readonly hasLiveScope?: (scope: AuthEnvironmentScope) => boolean | Effect.Effect<boolean>;
}

type PermitState = "ISSUED" | "CLAIMED" | "CANCELLED" | "CONSUMED";

type PermitOperationPayload =
  | {
      readonly kind: "panel";
      readonly applyInput: GitPanelApplyInput;
    }
  | {
      readonly kind: "pull";
      readonly cwd: string;
    }
  | {
      readonly kind: "stacked";
      readonly stackedInput: GitRunStackedActionInput;
      readonly resumeContext: GitStackedActionResumeContext;
    };

interface ActivePermitControl {
  readonly hasDelivered: () => boolean;
  readonly hasStartedLocalCheckout: () => boolean;
  readonly cancelDeferred: Deferred.Deferred<void>;
  readonly onCancelBeforeDelivery?: () => void;
}

interface StoredRemoteAuthPermit {
  readonly permitId: string;
  readonly authSessionId: AuthSessionId;
  readonly canonicalCwd: string;
  readonly gitCommonDir: string;
  readonly operationKind: GitRemoteAuthOperationKind;
  readonly failedStage: "push" | "fetch" | "pull";
  readonly sourceOid: string | null;
  readonly targetRef: string | null;
  readonly targetUpstreamRemote: string | null;
  readonly targetUpstreamMergeRef: string | null;
  readonly targetPushBranch: string | null;
  readonly canonicalTarget: GitVcsDriver.GitResolvedRemoteAuthTarget;
  readonly hooksPolicy: GitVcsDriver.RepositoryHooksPolicy;
  readonly canRetryWithCredentials: boolean;
  readonly canSwitchAccount: boolean;
  readonly expiresAtMs: number;
  readonly attemptsRemaining: number;
  readonly committedSha?: string | undefined;
  readonly payload: PermitOperationPayload;
  state: PermitState;
  cancelRequested: boolean;
  activeControl: ActivePermitControl | null;
}

const isGitRemoteAuthPermitError = Schema.is(GitRemoteAuthPermitError);

function extractWrappedPermitError(error: unknown): GitRemoteAuthPermitError | null {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current !== null && current !== undefined && typeof current === "object") {
    if (visited.has(current)) return null;
    visited.add(current);
    if (isGitRemoteAuthPermitError(current)) return current;
    if ("cause" in current) {
      current = (current as { readonly cause?: unknown }).cause;
      continue;
    }
    return null;
  }
  return null;
}

function checkCallerScope(
  caller: GitRemoteAuthCallerContext,
  scope: AuthEnvironmentScope,
): Effect.Effect<boolean> {
  if (!caller.hasLiveScope) {
    return Effect.succeed(caller.scopes.includes(scope));
  }
  const result = caller.hasLiveScope(scope);
  return Effect.isEffect(result) ? result : Effect.succeed(result);
}

export type GitRemoteAuthFailureSource =
  | {
      readonly kind: "panel";
      readonly applyInput: GitPanelApplyInput;
      readonly authSessionId: AuthSessionId;
      readonly error: GitCommandError;
    }
  | {
      readonly kind: "pull";
      readonly cwd: string;
      readonly authSessionId: AuthSessionId;
      readonly error: GitCommandError;
    }
  | {
      readonly kind: "stacked";
      readonly stackedInput: GitRunStackedActionInput;
      readonly resumeContext: GitStackedActionResumeContext;
      readonly authSessionId: AuthSessionId;
      readonly error: GitCommandError;
    };

export interface GitRemoteAuthResumeExecution {
  readonly result: GitRemoteAuthResumeResult;
  readonly postSuccessContext:
    | {
        readonly kind: "panel";
        readonly cwd: string;
        readonly actionKind: GitPanelApplyInput["action"]["kind"];
        readonly outcome: GitPanelApplyResult;
      }
    | {
        readonly kind: "pull";
        readonly cwd: string;
        readonly result: VcsPullResult;
      }
    | {
        readonly kind: "stacked";
        readonly input: GitRunStackedActionInput;
        readonly result: GitRunStackedActionResult;
      };
}

function panelOperationKind(
  action: GitPanelApplyInput["action"],
): GitRemoteAuthOperationKind | null {
  switch (action.kind) {
    case "push":
      return "panel_push";
    case "fetchBranch":
      return "panel_fetch_branch";
    case "merge":
      return "panel_merge";
    default:
      return null;
  }
}

function stackedOperationKind(
  action: GitRunStackedActionInput["action"],
): GitRemoteAuthOperationKind | null {
  switch (action) {
    case "push":
      return "stacked_push";
    case "commit_push":
      return "stacked_commit_push";
    case "commit_push_pr":
      return "stacked_commit_push_pr";
    case "create_pr":
      return "stacked_create_pr";
    default:
      return null;
  }
}

function directionForOperation(kind: GitRemoteAuthOperationKind): "push" | "fetch" {
  switch (kind) {
    case "panel_fetch_branch":
    case "panel_merge":
    case "pull":
      return "fetch";
    case "panel_push":
    case "stacked_push":
    case "stacked_commit_push":
    case "stacked_commit_push_pr":
    case "stacked_create_pr":
      return "push";
  }
}

function failedStageForOperation(kind: GitRemoteAuthOperationKind): "push" | "fetch" | "pull" {
  switch (kind) {
    case "pull":
      return "pull";
    case "panel_fetch_branch":
    case "panel_merge":
      return "fetch";
    default:
      return "push";
  }
}

export class GitRemoteAuthService extends Context.Service<
  GitRemoteAuthService,
  {
    readonly issuePermitForFailure: (
      source: GitRemoteAuthFailureSource,
    ) => Effect.Effect<GitCommandError, never>;
    readonly resume: (
      input: GitRemoteAuthResumeInput,
      caller: GitRemoteAuthCallerContext,
    ) => Effect.Effect<
      GitRemoteAuthResumeExecution,
        | GitCommandError
        | GitRemoteAuthPermitError
        | ReturnType<
            GitWorkflowService.GitWorkflowService["Service"]["runStackedAction"]
          > extends Effect.Effect<unknown, infer E>
        ? E
        : never
    >;
    readonly cancel: (
      input: GitRemoteAuthCancelInput,
      caller: Pick<GitRemoteAuthCallerContext, "sessionId">,
    ) => Effect.Effect<GitRemoteAuthCancelResult, GitRemoteAuthPermitError>;
  }
>()("t3/git/GitRemoteAuthService") {}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitCommitPanel = yield* GitCommitPanel.GitCommitPanel;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const transientCredentials = yield* GitTransientCredentialService.GitTransientCredentialService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const permits = new Map<string, StoredRemoteAuthPermit>();
  let verifiedGenCounter = 0;

  const canonicalize = (rawPath: string) =>
    fileSystem.realPath(rawPath).pipe(Effect.orElseSucceed(() => path.resolve(rawPath)));

  const readGitCommonDir = (cwd: string) =>
    git
      .execute({
        operation: "GitRemoteAuthService.commonDir",
        cwd,
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0 && result.stdout.trim().length > 0
            ? canonicalize(result.stdout.trim())
            : Effect.succeed(null),
        ),
        Effect.orElseSucceed(() => null),
      );

  const readHeadOid = (cwd: string) =>
    git
      .execute({
        operation: "GitRemoteAuthService.headOid",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", "HEAD"],
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 && result.stdout.trim().length > 0 ? result.stdout.trim() : null,
        ),
        Effect.orElseSucceed(() => null),
      );

  const prunePermits = (nowMs: number) => {
    for (const [id, entry] of permits) {
      if (
        entry.state !== "CLAIMED" &&
        (entry.expiresAtMs <= nowMs || entry.state === "CONSUMED" || entry.state === "CANCELLED")
      ) {
        if (entry.expiresAtMs <= nowMs || permits.size > MAX_PERMITS) {
          permits.delete(id);
        }
      }
    }
    while (permits.size >= MAX_PERMITS) {
      let evicted = false;
      for (const [id, entry] of permits) {
        if (entry.state !== "CLAIMED") {
          permits.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  };

  const issuePermitInternal = Effect.fnUntraced(function* (
    source: GitRemoteAuthFailureSource,
    attemptsRemaining: number,
  ) {
    const remoteAuth = source.error.remoteAuth;
    if (!remoteAuth) return source.error;

    const operationKind =
      source.kind === "panel"
        ? panelOperationKind(source.applyInput.action)
        : source.kind === "pull"
          ? "pull"
          : stackedOperationKind(source.stackedInput.action);
    if (operationKind === null) {
      return source.error;
    }

    const rawCwd =
      source.kind === "panel"
        ? (source.applyInput.worktreePath ?? source.applyInput.cwd)
        : source.kind === "pull"
          ? source.cwd
          : source.stackedInput.cwd;

    const direction = directionForOperation(operationKind);
    const explicitRemoteName = remoteAuth.remoteName;
    const rawHooksPolicy = yield* GitVcsDriver.RepositoryHooks;
    const hooksPolicy: GitVcsDriver.RepositoryHooksPolicy =
      rawHooksPolicy._tag === "approved-push"
        ? { _tag: "approved-push", digest: rawHooksPolicy.digest }
        : { _tag: "none" };
    const [canonicalCwd, gitCommonDir, canonicalTarget, sourceOid, statusDetails] =
      yield* Effect.all([
        canonicalize(rawCwd),
        readGitCommonDir(rawCwd),
        git.resolveRemoteAuthTarget({
          cwd: rawCwd,
          direction,
          ...(explicitRemoteName ? { remoteName: explicitRemoteName } : {}),
        }),
        readHeadOid(rawCwd),
        git.statusDetails(rawCwd).pipe(Effect.orElseSucceed(() => null)),
      ]);

    if (!gitCommonDir || !canonicalTarget) {
      return source.error;
    }

    let targetRef: string | null = null;
    if (source.kind === "panel" && source.applyInput.action.kind === "fetchBranch") {
      targetRef = source.applyInput.action.ref;
    } else if (source.kind === "panel" && source.applyInput.action.kind === "merge") {
      targetRef = statusDetails?.branch ?? null;
    } else if (source.kind === "stacked") {
      targetRef = source.resumeContext.currentBranch ?? statusDetails?.branch ?? null;
    } else {
      targetRef = statusDetails?.branch ?? null;
    }

    const pushTarget =
      direction === "push" && targetRef !== null
        ? yield* git
            .resolvePushTarget(rawCwd, {
              branch: targetRef,
              hasUpstream: statusDetails?.hasUpstream ?? false,
            })
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const targetPushBranch = pushTarget?.branchName ?? null;

    const [targetUpstreamRemote, targetUpstreamMergeRef] =
      operationKind === "pull" && targetRef
        ? yield* Effect.all([
            git
              .readConfigValue(rawCwd, `branch.${targetRef}.remote`)
              .pipe(Effect.orElseSucceed(() => null)),
            git
              .readConfigValue(rawCwd, `branch.${targetRef}.merge`)
              .pipe(Effect.orElseSucceed(() => null)),
          ])
        : ([null, null] as const);

    const committedSha =
      source.kind === "stacked" && source.resumeContext.commitStep.status === "created"
        ? source.resumeContext.commitStep.commitSha
        : undefined;

    const nowMs = yield* Clock.currentTimeMillis;
    prunePermits(nowMs);
    if (permits.size >= MAX_PERMITS) {
      return source.error;
    }

    const permitId = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
    const payload: PermitOperationPayload =
      source.kind === "panel"
        ? { kind: "panel", applyInput: source.applyInput }
        : source.kind === "pull"
          ? { kind: "pull", cwd: source.cwd }
          : {
              kind: "stacked",
              stackedInput: source.stackedInput,
              resumeContext: source.resumeContext,
            };

    const permit: StoredRemoteAuthPermit = {
      permitId,
      authSessionId: source.authSessionId,
      canonicalCwd,
      gitCommonDir,
      operationKind,
      failedStage: failedStageForOperation(operationKind),
      sourceOid,
      targetRef,
      targetUpstreamRemote,
      targetUpstreamMergeRef,
      targetPushBranch,
      canonicalTarget,
      hooksPolicy,
      canRetryWithCredentials: remoteAuth.canRetryWithCredentials,
      canSwitchAccount: remoteAuth.canSwitchAccount,
      expiresAtMs: nowMs + PERMIT_TTL_MS,
      attemptsRemaining,
      ...(committedSha ? { committedSha } : {}),
      payload,
      state: "ISSUED",
      cancelRequested: false,
      activeControl: null,
    };
    permits.set(permitId, permit);

    const enrichedMetadata = {
      ...remoteAuth,
      permitId,
      operationKind,
      ...(statusDetails?.branch ? { branchName: statusDetails.branch } : {}),
      ...(statusDetails?.upstreamRef ? { upstreamRef: statusDetails.upstreamRef } : {}),
      ...(statusDetails?.hasUpstream
        ? { aheadCount: statusDetails.aheadCount, behindCount: statusDetails.behindCount }
        : {}),
      ...(committedSha ? { committedSha } : {}),
      ...(attemptsRemaining < DEFAULT_MAX_ATTEMPTS ? { previousAttemptFailed: true } : {}),
    };

    const ErrorCtor = source.error.constructor as new (
      args: ConstructorParameters<typeof GitCommandError>[0],
    ) => GitCommandError;
    return new ErrorCtor({
      operation: source.error.operation,
      command: source.error.command,
      cwd: source.error.cwd,
      ...(source.error.argumentCount !== undefined
        ? { argumentCount: source.error.argumentCount }
        : {}),
      ...(source.error.exitCode !== undefined ? { exitCode: source.error.exitCode } : {}),
      ...(source.error.stdoutLength !== undefined
        ? { stdoutLength: source.error.stdoutLength }
        : {}),
      ...(source.error.stderrLength !== undefined
        ? { stderrLength: source.error.stderrLength }
        : {}),
      ...(source.error.outputLength !== undefined
        ? { outputLength: source.error.outputLength }
        : {}),
      ...(source.error.reason !== undefined ? { reason: source.error.reason } : {}),
      detail: source.error.detail,
      remoteAuth: enrichedMetadata,
      ...(source.error.cause !== undefined ? { cause: source.error.cause } : {}),
    });
  });

  const issuePermitForFailure: GitRemoteAuthService["Service"]["issuePermitForFailure"] = Effect.fn(
    "GitRemoteAuthService.issuePermitForFailure",
  )(function* (source) {
    return yield* issuePermitInternal(source, DEFAULT_MAX_ATTEMPTS);
  });

  const verifyNoStateDrift = Effect.fnUntraced(function* (permit: StoredRemoteAuthPermit) {
    const rawCwd =
      permit.payload.kind === "panel"
        ? (permit.payload.applyInput.worktreePath ?? permit.payload.applyInput.cwd)
        : permit.payload.kind === "pull"
          ? permit.payload.cwd
          : permit.payload.stackedInput.cwd;

    const direction = directionForOperation(permit.operationKind);
    const [canonicalCwd, gitCommonDir, currentTarget] = yield* Effect.all([
      canonicalize(rawCwd),
      readGitCommonDir(rawCwd),
      git.resolveRemoteAuthTarget({
        cwd: rawCwd,
        direction,
        remoteName: permit.canonicalTarget.remoteName,
      }),
    ]);

    if (
      canonicalCwd !== permit.canonicalCwd ||
      gitCommonDir !== permit.gitCommonDir ||
      !currentTarget ||
      currentTarget.multiPushUrl ||
      currentTarget.remoteName !== permit.canonicalTarget.remoteName ||
      currentTarget.strippedUrl !== permit.canonicalTarget.strippedUrl ||
      currentTarget.transport !== permit.canonicalTarget.transport ||
      currentTarget.host.toLowerCase() !== permit.canonicalTarget.host.toLowerCase() ||
      currentTarget.normalizedPath !== permit.canonicalTarget.normalizedPath
    ) {
      return yield* new GitRemoteAuthPermitError({
        reason: "state_drifted",
        detail: "The repository or remote target changed before retry. Start the operation again.",
        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
      });
    }

    if (permit.operationKind === "panel_fetch_branch") {
      if (permit.targetRef) {
        const refCheck = yield* git.execute({
          operation: "GitRemoteAuthService.verifyFetchRef",
          cwd: rawCwd,
          args: ["show-ref", "--verify", "--quiet", permit.targetRef],
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        });
        if (refCheck.exitCode !== 0) {
          return yield* new GitRemoteAuthPermitError({
            reason: "state_drifted",
            detail: "The remote tracking branch changed or was removed. Refresh and try again.",
          });
        }
      }
      return;
    }

    if (
      permit.operationKind === "pull" ||
      permit.operationKind === "panel_push" ||
      permit.operationKind === "panel_merge" ||
      permit.payload.kind === "stacked"
    ) {
      const [headOid, currentBranch, currentStatus] = yield* Effect.all([
        readHeadOid(rawCwd),
        git.readCurrentBranch(rawCwd).pipe(Effect.orElseSucceed(() => null)),
        direction === "push"
          ? git.statusDetails(rawCwd).pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null),
      ]);
      if (
        (permit.operationKind !== "pull" && headOid !== permit.sourceOid) ||
        (permit.targetRef !== null && currentBranch !== permit.targetRef)
      ) {
        return yield* new GitRemoteAuthPermitError({
          reason: "state_drifted",
          detail:
            "The checked-out branch or HEAD commit changed before retry. Start the operation again.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }
      if (direction === "push" && currentBranch) {
        const currentPushTarget = yield* git
          .resolvePushTarget(rawCwd, {
            branch: currentBranch,
            hasUpstream: currentStatus?.hasUpstream ?? false,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (
          (currentPushTarget !== null &&
            currentPushTarget.remoteName !== permit.canonicalTarget.remoteName) ||
          (permit.targetPushBranch !== null &&
            currentPushTarget?.branchName !== permit.targetPushBranch)
        ) {
          return yield* new GitRemoteAuthPermitError({
            reason: "state_drifted",
            detail:
              "The push destination remote or target branch changed before retry. Start the operation again.",
            ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
          });
        }
      }
      if (permit.operationKind === "pull" && currentBranch) {
        const [currentUpstreamRemote, currentUpstreamMergeRef] = yield* Effect.all([
          git
            .readConfigValue(rawCwd, `branch.${currentBranch}.remote`)
            .pipe(Effect.orElseSucceed(() => null)),
          git
            .readConfigValue(rawCwd, `branch.${currentBranch}.merge`)
            .pipe(Effect.orElseSucceed(() => null)),
        ]);
        if (
          currentUpstreamRemote !== permit.targetUpstreamRemote ||
          currentUpstreamMergeRef !== permit.targetUpstreamMergeRef
        ) {
          return yield* new GitRemoteAuthPermitError({
            reason: "state_drifted",
            detail:
              "The upstream tracking configuration changed before retry. Start the pull again.",
          });
        }
      }
    }
  });

  const resume: GitRemoteAuthService["Service"]["resume"] = Effect.fn(
    "GitRemoteAuthService.resume",
  )(function* (input, caller) {
    const nowMs = yield* Clock.currentTimeMillis;
    const permit = permits.get(input.permitId);
    if (!permit) {
      return yield* new GitRemoteAuthPermitError({
        reason: "not_found_or_expired",
        detail: "This authentication session expired. Run the Git operation again.",
      });
    }
    if (permit.authSessionId !== caller.sessionId) {
      return yield* new GitRemoteAuthPermitError({
        reason: "session_mismatch",
        detail: "This authentication prompt belongs to a different session.",
      });
    }
    if (permit.state === "CANCELLED" || permit.cancelRequested) {
      permit.state = "CANCELLED";
      return yield* new GitRemoteAuthPermitError({
        reason: "cancelled",
        detail: "Authentication was cancelled.",
        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
      });
    }
    if (permit.state === "CLAIMED") {
      return yield* new GitRemoteAuthPermitError({
        reason: "already_claimed",
        detail: "Authentication retry is already running.",
        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
      });
    }
    if (permit.state !== "ISSUED" || nowMs > permit.expiresAtMs) {
      permit.state = "CONSUMED";
      return yield* new GitRemoteAuthPermitError({
        reason: "not_found_or_expired",
        detail: "This authentication session expired. Run the Git operation again.",
        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
      });
    }

    let normalizedUsername = "";
    if (input.mode === "credentials") {
      if (!permit.canRetryWithCredentials && !permit.canSwitchAccount) {
        return yield* new GitRemoteAuthPermitError({
          reason: "unsupported_transport",
          detail: "Password authentication is not supported for this remote failure.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }
      if (
        permit.canonicalTarget.transport !== "http" &&
        permit.canonicalTarget.transport !== "https"
      ) {
        return yield* new GitRemoteAuthPermitError({
          reason: "unsupported_transport",
          detail: "Password authentication is only supported for HTTP and HTTPS remotes.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }
      if (!caller.isTransportConfidential) {
        return yield* new GitRemoteAuthPermitError({
          reason: "insecure_transport",
          detail: "Refusing to send credentials over an unencrypted remote connection.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }
      normalizedUsername = (input.username ?? "").trim();
      const rawSecret = input.secret === undefined ? "" : Redacted.value(input.secret);
      if (
        rawSecret.length === 0 ||
        containsControlCharacters(normalizedUsername) ||
        containsControlCharacters(rawSecret)
      ) {
        return yield* new GitRemoteAuthPermitError({
          reason: "invalid_credential_input",
          detail: "Enter a valid credential without control characters.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }
    }

    // Synchronous atomic CAS transition ISSUED -> CLAIMED before any async scope/drift await
    // so concurrent callers or mid-await cancel/expiry cannot race a double claim.
    permit.state = "CLAIMED";

    const runClaimed = Effect.gen(function* () {
      const hasWriteScope = yield* checkCallerScope(caller, AuthSourceControlWriteScope);
      if (!hasWriteScope) {
        return yield* new GitRemoteAuthPermitError({
          reason: "permission_denied",
          detail: "This session does not have source control write permission.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }

      if (input.remember === true) {
        const hasSettingsScope = yield* checkCallerScope(caller, AuthSettingsWriteScope);
        if (!hasSettingsScope) {
          const checkTimeMs = yield* Clock.currentTimeMillis;
          if (
            !permit.cancelRequested &&
            checkTimeMs <= permit.expiresAtMs &&
            permit.state === "CLAIMED"
          ) {
            permit.state = "ISSUED";
          }
          return yield* new GitRemoteAuthPermitError({
            reason: "permission_denied",
            detail: "Saving Git credentials requires settings write permission.",
            ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
          });
        }
      }

      const postScopeNowMs = yield* Clock.currentTimeMillis;
      if (permit.cancelRequested || permit.state === "CANCELLED") {
        permit.state = "CANCELLED";
        return yield* new GitRemoteAuthPermitError({
          reason: "cancelled",
          detail: "Authentication was cancelled.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }
      if (postScopeNowMs > permit.expiresAtMs) {
        return yield* new GitRemoteAuthPermitError({
          reason: "not_found_or_expired",
          detail: "This authentication session expired. Run the Git operation again.",
          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
        });
      }

      let enteredLocalCheckout = false;

      const beforeRemoteExecution = Effect.gen(function* () {
        if (permit.cancelRequested) {
          return yield* new GitRemoteAuthPermitError({
            reason: "cancelled",
            detail: "Authentication was cancelled.",
            ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
          });
        }
        const nowBeforeExecMs = yield* Clock.currentTimeMillis;
        if (nowBeforeExecMs > permit.expiresAtMs) {
          return yield* new GitRemoteAuthPermitError({
            reason: "not_found_or_expired",
            detail: "This authentication session expired. Run the Git operation again.",
            ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
          });
        }
        const liveWriteScope = yield* checkCallerScope(caller, AuthSourceControlWriteScope);
        if (!liveWriteScope) {
          return yield* new GitRemoteAuthPermitError({
            reason: "permission_denied",
            detail: "This session does not have source control write permission.",
            ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
          });
        }
        yield* verifyNoStateDrift(permit);
      }).pipe(
        Effect.catchIf(isGitRemoteAuthPermitError, (permitError) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitRemoteAuthService.verifyBeforeExecute",
              command: "git",
              cwd: permit.canonicalCwd,
              detail: permitError.detail,
              cause: permitError,
            }),
          ),
        ),
      );

      const onBeforeLocalCheckout = Effect.gen(function* () {
        if (permit.cancelRequested) {
          return yield* new GitCommandError({
            operation: "GitRemoteAuthService.onBeforeLocalCheckout",
            command: "git",
            cwd: permit.canonicalCwd,
            detail: "Authentication was cancelled.",
            cause: new GitRemoteAuthPermitError({
              reason: "cancelled",
              detail: "Authentication was cancelled.",
              ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
            }),
          });
        }
        enteredLocalCheckout = true;
      });

      const executeWithOptions = Effect.fn("executeWithOptions")(function* (
        remoteExecOptions: GitVcsDriver.GitRemoteExecutionOptions,
      ) {
        const pinnedRemoteOptions: GitVcsDriver.GitRemoteExecutionOptions = {
          ...remoteExecOptions,
          ...(permit.targetRef !== null && permit.operationKind !== "panel_fetch_branch"
            ? { expectedBranch: permit.targetRef }
            : {}),
          expectedRemoteName: permit.canonicalTarget.remoteName,
          ...(permit.targetUpstreamMergeRef !== null
            ? { expectedUpstreamMergeRef: permit.targetUpstreamMergeRef }
            : {}),
          ...(permit.targetPushBranch !== null
            ? { expectedPushBranch: permit.targetPushBranch }
            : {}),
          ...(remoteExecOptions.overrideRemoteUrl
            ? { overrideRemoteUrl: remoteExecOptions.overrideRemoteUrl }
            : {}),
          beforeRemoteExecution,
          onBeforeLocalCheckout,
        };
        if (permit.payload.kind === "panel") {
          const panelResult = yield* gitCommitPanel.apply(permit.payload.applyInput, {
            remoteExecOptions: pinnedRemoteOptions,
            skipIndexVersionCheck: true,
          });
          return {
            kind: "panel" as const,
            cwd: permit.payload.applyInput.worktreePath ?? permit.payload.applyInput.cwd,
            actionKind: permit.payload.applyInput.action.kind,
            panelResult,
          };
        }
        if (permit.payload.kind === "pull") {
          const pullResult = yield* gitWorkflow.pullCurrentBranch(
            permit.payload.cwd,
            pinnedRemoteOptions,
          );
          return {
            kind: "pull" as const,
            cwd: permit.payload.cwd,
            pullResult,
          };
        }
        const stackedInput = permit.payload.stackedInput;
        const stackedResult = yield* gitWorkflow.runStackedAction(stackedInput, {
          actionId: stackedInput.actionId,
          remoteExecOptions: pinnedRemoteOptions,
          resumeFromPush: permit.payload.resumeContext,
        });
        return {
          kind: "stacked" as const,
          stackedInput,
          stackedResult,
        };
      });

      let hasDeliveredCredential = false;
      let redirectRejected = false;
      const cancelBeforeDeliveryDeferred = yield* Deferred.make<void>();

      const executionEffect =
        input.mode === "credentials" && input.secret !== undefined
          ? transientCredentials.withTransientCredential(
              {
                protocol: permit.canonicalTarget.transport as "http" | "https",
                host: permit.canonicalTarget.host,
                normalizedPath: permit.canonicalTarget.normalizedPath,
                username: normalizedUsername,
                secret: input.secret,
                strippedUrl: permit.canonicalTarget.strippedUrl,
                rawConfiguredUrls: permit.canonicalTarget.rawConfiguredUrls,
              },
              (credCtx) => {
                permit.activeControl = {
                  hasDelivered: credCtx.hasDelivered,
                  hasStartedLocalCheckout: () => enteredLocalCheckout,
                  cancelDeferred: cancelBeforeDeliveryDeferred,
                  onCancelBeforeDelivery: credCtx.disposeNow,
                };
                if (permit.cancelRequested) {
                  credCtx.disposeNow();
                  return Effect.fail(
                    new GitRemoteAuthPermitError({
                      reason: "cancelled",
                      detail: "Authentication was cancelled.",
                      ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
                    }),
                  );
                }
                const gitExec = executeWithOptions({
                  nonInteractive: true,
                  gitArgsPrefix: credCtx.gitArgsPrefix,
                  env: credCtx.env,
                  overrideRemoteUrl: credCtx.overrideRemoteUrl,
                  previousRemoteAuthAttemptFailed: true,
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      hasDeliveredCredential = credCtx.hasDelivered();
                      redirectRejected = credCtx.wasRedirectRejected();
                      permit.activeControl = null;
                    }),
                  ),
                );
                return Effect.raceFirst(
                  gitExec,
                  Deferred.await(cancelBeforeDeliveryDeferred).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new GitRemoteAuthPermitError({
                          reason: "cancelled",
                          detail: "Authentication was cancelled.",
                          ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
                        }),
                      ),
                    ),
                  ),
                );
              },
            )
          : (() => {
              permit.activeControl = {
                hasDelivered: () => false,
                hasStartedLocalCheckout: () => enteredLocalCheckout,
                cancelDeferred: cancelBeforeDeliveryDeferred,
              };
              if (permit.cancelRequested) {
                return Effect.fail(
                  new GitRemoteAuthPermitError({
                    reason: "cancelled",
                    detail: "Authentication was cancelled.",
                    ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
                  }),
                );
              }
              const retryAliasOverride =
                permit.canonicalTarget.transport === "http" ||
                permit.canonicalTarget.transport === "https"
                  ? transientCredentials.createStrippedRemoteOverride(
                      permit.canonicalTarget.strippedUrl,
                    )
                  : null;
              return Effect.raceFirst(
                executeWithOptions({
                  nonInteractive: true,
                  ...(retryAliasOverride
                    ? {
                        overrideRemoteUrl: retryAliasOverride.overrideRemoteUrl,
                        env: retryAliasOverride.env,
                      }
                    : {}),
                  previousRemoteAuthAttemptFailed: true,
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      permit.activeControl = null;
                    }),
                  ),
                ),
                Deferred.await(cancelBeforeDeliveryDeferred).pipe(
                  Effect.flatMap(() =>
                    Effect.fail(
                      new GitRemoteAuthPermitError({
                        reason: "cancelled",
                        detail: "Authentication was cancelled.",
                        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
                      }),
                    ),
                  ),
                ),
              );
            })();

      const executed = yield* executionEffect.pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, permit.hooksPolicy),
        Effect.catchIf(
          (error): error is GitCommandError =>
            typeof error === "object" &&
            error !== null &&
            "_tag" in error &&
            error._tag === "GitCommandError",
          (gitError) =>
            Effect.gen(function* () {
              const abortPermitError = extractWrappedPermitError(gitError.cause);
              if (abortPermitError) {
                return yield* abortPermitError;
              }
              if (redirectRejected) {
                return yield* new GitRemoteAuthPermitError({
                  reason: "state_drifted",
                  detail:
                    "The remote redirected to an untrusted host or downgraded HTTPS to HTTP. Authentication was aborted.",
                  ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
                });
              }
              if (
                gitError.remoteAuth !== undefined &&
                !permit.cancelRequested &&
                permit.attemptsRemaining > 1
              ) {
                const nextSource: GitRemoteAuthFailureSource =
                  permit.payload.kind === "panel"
                    ? {
                        kind: "panel",
                        applyInput: permit.payload.applyInput,
                        authSessionId: permit.authSessionId,
                        error: gitError,
                      }
                    : permit.payload.kind === "pull"
                      ? {
                          kind: "pull",
                          cwd: permit.payload.cwd,
                          authSessionId: permit.authSessionId,
                          error: gitError,
                        }
                      : {
                          kind: "stacked",
                          stackedInput: permit.payload.stackedInput,
                          resumeContext: permit.payload.resumeContext,
                          authSessionId: permit.authSessionId,
                          error: gitError,
                        };
                const reissued = yield* issuePermitInternal(
                  nextSource,
                  permit.attemptsRemaining - 1,
                );
                return yield* reissued;
              }
              return yield* gitError;
            }),
        ),
      );

      const terminalRemoteSuccess =
        executed.kind === "panel"
          ? executed.panelResult.outcome === "pushed" ||
            executed.panelResult.outcome === "branch_fetched" ||
            executed.panelResult.outcome === "merged"
          : executed.kind === "pull"
            ? executed.pullResult.status === "pulled"
            : executed.stackedResult.push.status === "pushed";

      // Allocate verifiedGen synchronously at remote operation completion before any async
      // SettingsWrite scope lookup so concurrent saves cannot invert ordering.
      const verifiedGen = terminalRemoteSuccess ? ++verifiedGenCounter : 0;

      let credentialSaveStatus: GitRemoteAuthCredentialSaveStatus = "not_requested";
      if (input.mode === "credentials" && input.remember === true) {
        if (permit.cancelRequested || !hasDeliveredCredential || !terminalRemoteSuccess) {
          credentialSaveStatus = "not_requested";
        } else if (!(yield* checkCallerScope(caller, AuthSettingsWriteScope))) {
          credentialSaveStatus = "skipped_no_permission";
        } else if (permit.canonicalTarget.helperState === "not_configured") {
          credentialSaveStatus = "not_configured";
        } else if (input.secret !== undefined) {
          credentialSaveStatus = yield* transientCredentials.persistHostCredential({
            protocol: permit.canonicalTarget.transport as "http" | "https",
            host: permit.canonicalTarget.host,
            path: permit.canonicalTarget.path,
            normalizedPath: permit.canonicalTarget.normalizedPath,
            helperScope: permit.canonicalTarget.helperScope,
            username: normalizedUsername,
            secret: input.secret,
            verifiedGen,
            requireTrustedHelper: permit.canonicalTarget.helperState === "trusted_available",
            expectedHelperState: permit.canonicalTarget.helperState,
            isCancelledNow: () => permit.cancelRequested,
            canSaveNow: Effect.fn("GitRemoteAuthService.canSaveNow")(function* () {
              if (permit.cancelRequested) return "cancelled" as const;
              const allowed = yield* checkCallerScope(caller, AuthSettingsWriteScope);
              return allowed ? ("ok" as const) : ("no_permission" as const);
            }),
          });
        }
      }

      if (executed.kind === "panel") {
        return {
          result: {
            outcome: { _tag: "panel", result: executed.panelResult },
            credentialSaveStatus,
          },
          postSuccessContext: {
            kind: "panel" as const,
            cwd: executed.cwd,
            actionKind: executed.actionKind,
            outcome: executed.panelResult,
          },
        } satisfies GitRemoteAuthResumeExecution;
      }
      if (executed.kind === "pull") {
        return {
          result: {
            outcome: { _tag: "pull", result: executed.pullResult },
            credentialSaveStatus,
          },
          postSuccessContext: {
            kind: "pull" as const,
            cwd: executed.cwd,
            result: executed.pullResult,
          },
        } satisfies GitRemoteAuthResumeExecution;
      }
      return {
        result: {
          outcome: { _tag: "stacked", result: executed.stackedResult },
          credentialSaveStatus,
        },
        postSuccessContext: {
          kind: "stacked" as const,
          input: executed.stackedInput,
          result: executed.stackedResult,
        },
      } satisfies GitRemoteAuthResumeExecution;
    });

    return yield* runClaimed.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (permit.state === "CLAIMED") {
            permit.state = "CONSUMED";
          }
          permit.activeControl = null;
        }),
      ),
    );
  });

  const cancel: GitRemoteAuthService["Service"]["cancel"] = Effect.fn(
    "GitRemoteAuthService.cancel",
  )(function* (input, caller) {
    const permit = permits.get(input.permitId);
    if (!permit) {
      return { cancelled: false };
    }
    if (permit.authSessionId !== caller.sessionId) {
      return yield* new GitRemoteAuthPermitError({
        reason: "session_mismatch",
        detail: "This authentication prompt belongs to a different session.",
      });
    }
    permit.cancelRequested = true;
    if (permit.state === "ISSUED") {
      permit.state = "CANCELLED";
      return {
        cancelled: true,
        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
      };
    }
    if (permit.state === "CLAIMED") {
      if (
        permit.activeControl &&
        !permit.activeControl.hasDelivered() &&
        !permit.activeControl.hasStartedLocalCheckout()
      ) {
        permit.activeControl.onCancelBeforeDelivery?.();
        yield* Deferred.succeed(permit.activeControl.cancelDeferred, undefined).pipe(Effect.ignore);
        permit.state = "CANCELLED";
      } else if (!permit.activeControl) {
        permit.state = "CANCELLED";
      }
      return {
        cancelled: true,
        ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
      };
    }
    return {
      cancelled: false,
      ...(permit.committedSha ? { committedSha: permit.committedSha } : {}),
    };
  });

  return GitRemoteAuthService.of({
    issuePermitForFailure,
    resume,
    cancel,
  });
});

export const layer = Layer.effect(GitRemoteAuthService, make);
