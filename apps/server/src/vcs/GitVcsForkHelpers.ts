import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

export interface GitVcsForkExecOptions {
  readonly timeoutMs?: number | null;
  readonly pushes?: boolean;
  readonly allowNonZeroExit?: boolean;
  readonly gitArgsPrefix?: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly appendTruncationMarker?: boolean;
  readonly fallbackErrorDetail?: string;
}

export function remoteInteractiveEnv(
  options?: Pick<
    GitVcsDriver.GitRemoteExecutionOptions,
    "nonInteractive" | "allowInteractiveCredentialHelper" | "env"
  >,
): NodeJS.ProcessEnv {
  const forceAllNonInteractive =
    options?.nonInteractive !== false && options?.allowInteractiveCredentialHelper !== true;
  return {
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    ...(forceAllNonInteractive ? { GCM_INTERACTIVE: "never" } : {}),
    ...options?.env,
  };
}

export const matchRefspecPattern = (pattern: string, refName: string): string | null => {
  const starIdx = pattern.indexOf("*");
  if (starIdx < 0) {
    return pattern === refName ? "" : null;
  }
  if (pattern.indexOf("*", starIdx + 1) >= 0) {
    return null;
  }
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  if (
    refName.length < prefix.length + suffix.length ||
    !refName.startsWith(prefix) ||
    !refName.endsWith(suffix)
  ) {
    return null;
  }
  return refName.slice(prefix.length, refName.length - suffix.length);
};

const normalizeRefspecRef = (rawRef: string): string => {
  if (rawRef.startsWith("refs/")) return rawRef;
  if (
    rawRef.startsWith("heads/") ||
    rawRef.startsWith("tags/") ||
    rawRef.startsWith("remotes/") ||
    rawRef.startsWith("notes/")
  ) {
    return `refs/${rawRef}`;
  }
  return `refs/heads/${rawRef}`;
};

export const resolveRemoteTrackingRefsForPush = (
  remoteBranch: string,
  fetchRefspecs: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const remoteFullRef = normalizeRefspecRef(remoteBranch);
  const negativePatterns: string[] = [];
  const positiveSpecs: Array<{ readonly src: string; readonly dst: string }> = [];

  for (const rawSpec of fetchRefspecs) {
    const trimmed = rawSpec.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("^")) {
      const negPattern = trimmed.slice(1).trim();
      if (negPattern.length > 0) {
        negativePatterns.push(normalizeRefspecRef(negPattern));
      }
      continue;
    }
    const withoutForce = trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    const colonIdx = withoutForce.indexOf(":");
    if (colonIdx <= 0) continue;
    const rawSrc = withoutForce.slice(0, colonIdx);
    const rawDst = withoutForce.slice(colonIdx + 1);
    if (rawSrc.length === 0 || rawDst.length === 0) continue;
    positiveSpecs.push({
      src: normalizeRefspecRef(rawSrc),
      dst: normalizeRefspecRef(rawDst),
    });
  }

  for (const negPattern of negativePatterns) {
    if (matchRefspecPattern(negPattern, remoteFullRef) !== null) {
      return [];
    }
  }

  for (const { src, dst } of positiveSpecs) {
    const srcHasStar = src.includes("*");
    const dstHasStar = dst.includes("*");
    if (srcHasStar !== dstHasStar) continue;
    const matched = matchRefspecPattern(src, remoteFullRef);
    if (matched === null) continue;
    const resolvedDst = srcHasStar ? dst.replace("*", matched) : dst;
    if (resolvedDst.startsWith("refs/")) {
      return [resolvedDst];
    }
  }
  return [];
};

export const makeFetchCooldownState = (options: {
  readonly capacity: number;
  readonly failureCooldown: (consecutiveFailures: number) => Duration.Duration;
}) => {
  const failures = new Map<string, { count: number; retryAt: number; gen: number }>();
  const cooldownGens = new Map<string, number>();
  const currentGen = (key: string): number => cooldownGens.get(key) ?? 0;
  const recordFailure = Effect.fn("GitVcsDriver.recordStatusRemoteRefreshFailure")(function* (
    key: string,
    bgFetchGen: number,
  ) {
    if (bgFetchGen < currentGen(key)) {
      return;
    }
    const nextCount = (failures.get(key)?.count ?? 0) + 1;
    const now = yield* Clock.currentTimeMillis;
    if (bgFetchGen < currentGen(key)) {
      return;
    }
    failures.delete(key);
    failures.set(key, {
      count: nextCount,
      retryAt: now + Duration.toMillis(options.failureCooldown(nextCount)),
      gen: bgFetchGen,
    });
    if (failures.size > options.capacity) {
      const oldestKey = failures.keys().next().value;
      if (oldestKey !== undefined) {
        failures.delete(oldestKey);
      }
    }
  });
  return {
    currentGen,
    getFailure: (key: string) => failures.get(key),
    deleteFailureIfCurrent: (key: string, gen: number) => {
      if (gen >= currentGen(key)) failures.delete(key);
    },
    recordFailure,
    bump: (key: string) => {
      cooldownGens.set(key, currentGen(key) + 1);
      failures.delete(key);
    },
  };
};
