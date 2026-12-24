import { PullRequestAction, PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";

export const AtomicMergeCapability = Schema.Struct({
  supported: Schema.Boolean,
  provider: Schema.String,
  action: PullRequestAction,
  mergeMethod: PullRequestMergeMethod,
  requireManualConfirmation: Schema.Boolean,
  reason: Schema.String,
});
export type AtomicMergeCapability = typeof AtomicMergeCapability.Type;

type AtomicMergeAction = "merge" | "enable-auto-merge";

// Verified against each provider's actual merge request payload; hosts that only rely on
// PullRequestService.pinnedHead pre-reads (TOCTOU) or rewrite heads mid-action are omitted.
const ATOMIC_MERGE_MATRIX: Readonly<
  Record<string, Readonly<Partial<Record<AtomicMergeAction, ReadonlySet<PullRequestMergeMethod>>>>>
> = {
  github: {
    merge: new Set<PullRequestMergeMethod>(["merge", "squash", "rebase"]),
    "enable-auto-merge": new Set<PullRequestMergeMethod>(["merge", "squash", "rebase"]),
  },
  gitlab: {
    // GitLab rebase runs a separate non-atomic rebase before reading the new head SHA.
    merge: new Set<PullRequestMergeMethod>(["merge", "squash"]),
    "enable-auto-merge": new Set<PullRequestMergeMethod>(["merge", "squash"]),
  },
  forgejo: {
    merge: new Set<PullRequestMergeMethod>(["merge", "squash", "rebase", "fast-forward"]),
    "enable-auto-merge": new Set<PullRequestMergeMethod>([
      "merge",
      "squash",
      "rebase",
      "fast-forward",
    ]),
  },
  gitcafe: {
    merge: new Set<PullRequestMergeMethod>(["merge", "squash", "rebase", "fast-forward"]),
  },
  "tanstack-source": {
    // TanStack Source only pins `sha` on direct merge; auto-merge omits it.
    merge: new Set<PullRequestMergeMethod>(["merge", "squash"]),
  },
};

export const normalizeExpectedHeadSha = (expectedHeadSha: string): string | undefined => {
  const trimmed = expectedHeadSha.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

/** Exact case-insensitive SHA comparison; refuses prefix matching to prevent spoofed short prefixes. */
export const isExactHeadShaMatch = (
  actualHeadSha: string | undefined,
  expectedHeadSha: string,
): boolean => {
  if (actualHeadSha === undefined) return false;
  const actual = actualHeadSha.trim();
  const expected = normalizeExpectedHeadSha(expectedHeadSha);
  if (actual.length === 0 || expected === undefined) return false;
  return actual.toLowerCase() === expected.toLowerCase();
};

export const getAtomicMergeCapability = (input: {
  readonly provider: string;
  readonly action: PullRequestAction;
  readonly mergeMethod?: PullRequestMergeMethod | undefined;
}): AtomicMergeCapability => {
  const provider = input.provider.trim().toLowerCase();
  const mergeMethod: PullRequestMergeMethod = input.mergeMethod ?? "merge";
  if (input.action !== "merge" && input.action !== "enable-auto-merge") {
    return {
      supported: false,
      provider,
      action: input.action,
      mergeMethod,
      requireManualConfirmation: true,
      reason: `Action "${input.action}" does not support atomic expectedHeadSha merge enforcement; manual confirmation is required.`,
    };
  }
  const providerSupport = ATOMIC_MERGE_MATRIX[provider];
  if (providerSupport === undefined) {
    return {
      supported: false,
      provider,
      action: input.action,
      mergeMethod,
      requireManualConfirmation: true,
      reason: `Forge "${provider}" does not enforce expectedHeadSha atomically on merge; unattended auto-merge is refused and manual confirmation is required.`,
    };
  }
  const allowedMethods = providerSupport[input.action];
  if (allowedMethods === undefined || !allowedMethods.has(mergeMethod)) {
    return {
      supported: false,
      provider,
      action: input.action,
      mergeMethod,
      requireManualConfirmation: true,
      reason: `Forge "${provider}" does not enforce expectedHeadSha atomically for "${input.action}" with "${mergeMethod}"; unattended auto-merge is refused and manual confirmation is required.`,
    };
  }
  return {
    supported: true,
    provider,
    action: input.action,
    mergeMethod,
    requireManualConfirmation: false,
    reason: `Forge "${provider}" enforces expectedHeadSha atomically for "${input.action}" with "${mergeMethod}".`,
  };
};

export const supportsAtomicExpectedHeadSha = (input: {
  readonly provider: string;
  readonly action?: PullRequestAction | undefined;
  readonly mergeMethod?: PullRequestMergeMethod | undefined;
}): boolean =>
  getAtomicMergeCapability({
    provider: input.provider,
    action: input.action ?? "merge",
    mergeMethod: input.mergeMethod,
  }).supported;
