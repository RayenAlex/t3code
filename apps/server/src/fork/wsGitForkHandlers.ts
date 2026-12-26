import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { type CommandId } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  type GitRemoteAuthCancelInput,
  GitRemoteAuthPermitError,
  type GitRemoteAuthResumeInput,
} from "@t3tools/contracts/git";
import type { GitPanelApplyInput } from "@t3tools/contracts/gitCommitPanel";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SessionStore from "../auth/SessionStore.ts";
import * as GitCommitPanel from "../git/GitCommitPanel.ts";
import * as GitRemoteAuthService from "../git/GitRemoteAuthService.ts";
import { linkCreatedPullRequest } from "../git/linkCreatedPullRequest.ts";
import { refreshPushedPullRequests } from "../git/refreshPushedPullRequests.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type { WsConnectionSecurityContext } from "./wsHelpers.ts";

export const makeGitForkWsHandlers = Effect.fn("wsGitFork.makeHandlers")(function* (options: {
  readonly getCurrentSession: () => EnvironmentAuth.AuthenticatedSession;
  readonly getConnectionSecurity: () => WsConnectionSecurityContext;
  readonly refreshStatusForCwd: (cwd: string) => Effect.Effect<void>;
  readonly serverCommandId: (tag: string) => Effect.Effect<CommandId>;
}) {
  const gitCommitPanel = yield* GitCommitPanel.GitCommitPanel;
  const gitRemoteAuth = yield* Effect.serviceOption(GitRemoteAuthService.GitRemoteAuthService);
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const orchestrationEngine = yield* Orchestrator.OrchestratorV2;
  const projectService = yield* ProjectService.ProjectService;
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const sessions = yield* SessionStore.SessionStore;

  return {
    [WS_METHODS.gitPanelInspect]: gitCommitPanel.inspect,
    [WS_METHODS.gitPanelLog]: gitCommitPanel.log,
    [WS_METHODS.gitPanelDiff]: gitCommitPanel.diff,
    [WS_METHODS.gitPanelApply]: (input: GitPanelApplyInput) =>
      gitCommitPanel
        .apply(input, {
          remoteExecOptions: {
            allowInteractiveCredentialHelper: options.getConnectionSecurity().isDesktopLocal,
          },
        })
        .pipe(
          Effect.catchIf(
            (error): error is GitCommandError =>
              error._tag === "GitCommandError" &&
              error.remoteAuth !== undefined &&
              Option.isSome(gitRemoteAuth),
            (error) =>
              Option.getOrThrow(gitRemoteAuth)
                .issuePermitForFailure({
                  kind: "panel",
                  applyInput: input,
                  authSessionId: options.getCurrentSession().sessionId,
                  error,
                })
                .pipe(Effect.flatMap((enriched) => Effect.fail(enriched))),
          ),
          Effect.tap(({ path, detachedWorktreePath }) =>
            Effect.forEach(
              detachedWorktreePath === undefined ? [path] : [path, detachedWorktreePath],
              (cwd) =>
                vcsStatusBroadcaster
                  .refreshStatus(cwd, { localOnly: input.action.kind !== "push" })
                  .pipe(Effect.ignoreCause({ log: true })),
              { concurrency: 2, discard: true },
            ).pipe(Effect.forkDetach),
          ),
        ),
    [WS_METHODS.gitRemoteAuthResume]: Effect.fn("ws.gitRemoteAuth.resume")(function* (
      input: GitRemoteAuthResumeInput,
    ) {
      if (Option.isNone(gitRemoteAuth)) {
        return yield* new GitRemoteAuthPermitError({
          reason: "not_found_or_expired",
          detail: "Interactive Git authentication resume is unavailable on this server.",
        });
      }
      const session = options.getCurrentSession();
      const execution = yield* gitRemoteAuth.value.resume(input, {
        sessionId: session.sessionId,
        scopes: session.scopes,
        isTransportConfidential: options.getConnectionSecurity().isTransportConfidential,
        hasLiveScope: (scope) =>
          sessions.activeScopesOf(session.sessionId).pipe(
            Effect.map((maybeScopes) =>
              Option.match(maybeScopes, {
                onNone: () => false,
                onSome: (scopes) => scopes.includes(scope),
              }),
            ),
            Effect.orElseSucceed(() => false),
          ),
      });
      if (execution.postSuccessContext.kind === "panel") {
        const { outcome, actionKind } = execution.postSuccessContext;
        yield* Effect.forEach(
          outcome.detachedWorktreePath === undefined
            ? [outcome.path]
            : [outcome.path, outcome.detachedWorktreePath],
          (cwd) =>
            vcsStatusBroadcaster
              .refreshStatus(cwd, { localOnly: actionKind !== "push" })
              .pipe(Effect.ignoreCause({ log: true })),
          { concurrency: 2, discard: true },
        ).pipe(Effect.forkDetach);
      } else if (execution.postSuccessContext.kind === "pull") {
        yield* options
          .refreshStatusForCwd(execution.postSuccessContext.cwd)
          .pipe(Effect.ignore({ log: true }));
      } else {
        const { input: stackedInput, result: stackedResult } = execution.postSuccessContext;
        if (stackedInput.threadId !== undefined) {
          yield* linkCreatedPullRequest({
            threadId: stackedInput.threadId,
            cwd: stackedInput.cwd,
            result: stackedResult,
            commandId: options.serverCommandId("pr-created-link"),
          }).pipe(
            Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
            Effect.provideService(ProjectService.ProjectService, projectService),
            Effect.provideService(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              repositoryIdentityResolver,
            ),
          );
        }
        yield* refreshPushedPullRequests(stackedInput, stackedResult).pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
          Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
          Effect.provideService(PullRequestService.PullRequestService, pullRequests),
        );
        yield* options.refreshStatusForCwd(stackedInput.cwd);
      }
      return execution.result;
    }),
    [WS_METHODS.gitRemoteAuthCancel]: (input: GitRemoteAuthCancelInput) =>
      Option.isNone(gitRemoteAuth)
        ? Effect.succeed({ cancelled: false })
        : gitRemoteAuth.value.cancel(input, {
            sessionId: options.getCurrentSession().sessionId,
          }),
  };
});
