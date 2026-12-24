import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { GitPanelApplyInput } from "@t3tools/contracts/gitCommitPanel";
import * as Atom from "effect/reactivity/Atom";

import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import { invalidateCachedVcsRefs, invalidateVcsRefs } from "./vcsRefInvalidation.ts";
import * as Effect from "effect/Effect";

export { invalidateVcsRefs };

const VCS_REF_MUTATING_ACTIONS: ReadonlySet<GitPanelApplyInput["action"]["kind"]> = new Set([
  "commit",
  "merge",
  "abortMerge",
  "fetchBranch",
  "push",
  "deleteBranch",
]);

export function createGitEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    panelSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:git:panel-snapshot",
      tag: WS_METHODS.gitPanelInspect,
    }),
    panelLog: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:git:panel-log",
      tag: WS_METHODS.gitPanelLog,
    }),
    panelDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:git:panel-diff",
      tag: WS_METHODS.gitPanelDiff,
    }),
    panelApply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:git:panel-apply",
      tag: WS_METHODS.gitPanelApply,
      scheduler: vcsCommandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.worktreePath ?? input.cwd]),
      },
      onSettled: ({ environmentId, input }, registry) =>
        VCS_REF_MUTATING_ACTIONS.has(input.action.kind)
          ? invalidateCachedVcsRefs(registry, {
              environmentId,
              cwd: input.worktreePath ?? input.cwd,
            })
          : Effect.void,
    }),
    pullRequestResolution: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:git:resolve-pull-request",
      tag: WS_METHODS.gitResolvePullRequest,
    }),
    preparePullRequestThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:git:prepare-pull-request-thread",
      tag: WS_METHODS.gitPreparePullRequestThread,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: ({ environmentId, input }, registry) =>
        invalidateCachedVcsRefs(registry, { environmentId, cwd: input.cwd }),
    }),
    remoteAuthResume: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:git:remote-auth-resume",
      tag: WS_METHODS.gitRemoteAuthResume,
      scheduler: vcsCommandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.permitId]),
      },
    }),
    remoteAuthCancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:git:remote-auth-cancel",
      tag: WS_METHODS.gitRemoteAuthCancel,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify(["cancel", environmentId, input.permitId]),
      },
    }),
  };
}
