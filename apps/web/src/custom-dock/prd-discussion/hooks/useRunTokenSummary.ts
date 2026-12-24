import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadStateAtom } from "../../../state/threads";

export interface RunThreadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface RunThreadTokenInput extends RunThreadTarget {
  readonly state: EnvironmentThreadState;
  readonly isLoading?: boolean;
}

export type RunTokenStatus = "complete" | "partial" | "unavailable";

export interface ThreadTokenBreakdown {
  readonly status: RunTokenStatus;
  readonly totalTokens: number | null;
  readonly settledTurnCount: number;
  readonly totalTurnCount: number;
}

export interface RunTokenSummary {
  readonly status: RunTokenStatus;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly totalTokens: number | null;
  readonly settledTurnCount: number;
  readonly totalTurnCount: number;
  readonly missingThreadCount: number;
  readonly truncatedThreadCount: number;
  readonly perThreadTotals: Readonly<Record<string, ThreadTokenBreakdown>>;
}

function makeThreadMapKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}\0${threadId}`;
}

function makeTurnDedupKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  turnId: string,
): string {
  return `${environmentId}\0${threadId}\0${turnId}`;
}

function isRunningTurnStatus(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return status === "pending" || status === "running";
}

function aggregateRunTokens(threads: ReadonlyArray<RunThreadTokenInput>): RunTokenSummary {
  const uniqueThreads = new Map<string, RunThreadTokenInput>();
  for (const item of threads) {
    const key = makeThreadMapKey(item.environmentId, item.threadId);
    if (!uniqueThreads.has(key)) {
      uniqueThreads.set(key, item);
    }
  }

  if (uniqueThreads.size === 0) {
    return {
      status: "unavailable",
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      settledTurnCount: 0,
      totalTurnCount: 0,
      missingThreadCount: 0,
      truncatedThreadCount: 0,
      perThreadTotals: {},
    };
  }

  const seenTurnKeys = new Set<string>();
  const perThreadTotals: Record<string, ThreadTokenBreakdown> = {};

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let fallbackUsedTokens = 0;

  let hasInput = false;
  let hasOutput = false;
  let hasCached = false;
  let hasReasoning = false;
  let hasAnyReported = false;

  let settledTurnCount = 0;
  let totalTurnCount = 0;
  let missingThreadCount = 0;
  let truncatedThreadCount = 0;
  let anyPartial = false;
  let anyUnavailable = false;

  for (const [threadMapKey, entry] of uniqueThreads.entries()) {
    const projection = Option.getOrNull(entry.state.data);
    if (
      entry.isLoading === true ||
      entry.state.status === "empty" ||
      entry.state.status === "deleted" ||
      projection === null
    ) {
      missingThreadCount += 1;
      perThreadTotals[threadMapKey] = {
        status: "unavailable",
        totalTokens: null,
        settledTurnCount: 0,
        totalTurnCount: 0,
      };
      continue;
    }

    const threadTruncated = entry.state.history.hasMoreHistory;
    if (threadTruncated) {
      truncatedThreadCount += 1;
    }

    let threadInput = 0;
    let threadOutput = 0;
    let threadFallbackUsed = 0;
    let threadHasReported = false;
    let threadPartial = threadTruncated;
    let threadUnavailable = false;
    let threadSettledTurns = 0;
    let threadTotalTurns = 0;

    for (const turn of projection.providerTurns) {
      if (turn.promptDropped === true) continue;
      if (turn.turnTokenUsage?.localCommand === true) continue;

      const dedupKey = makeTurnDedupKey(entry.environmentId, entry.threadId, turn.id);
      if (seenTurnKeys.has(dedupKey)) continue;
      seenTurnKeys.add(dedupKey);

      totalTurnCount += 1;
      threadTotalTurns += 1;

      const ledger = turn.turnTokenUsage;
      if (ledger !== undefined) {
        if (ledger.usageScope !== "main_agent") {
          continue;
        }
        if (ledger.usageStatus === "unavailable") {
          threadUnavailable = true;
          anyUnavailable = true;
          continue;
        }
        if (ledger.usageStatus === "complete") {
          settledTurnCount += 1;
          threadSettledTurns += 1;
          inputTokens += ledger.inputTokens;
          outputTokens += ledger.outputTokens;
          threadInput += ledger.inputTokens;
          threadOutput += ledger.outputTokens;
          hasInput = true;
          hasOutput = true;
          hasAnyReported = true;
          threadHasReported = true;
          if (ledger.cachedInputTokens !== undefined) {
            cachedInputTokens += ledger.cachedInputTokens;
            hasCached = true;
          }
          if (ledger.reasoningTokens !== undefined) {
            reasoningTokens += ledger.reasoningTokens;
            hasReasoning = true;
          }
          continue;
        }

        threadPartial = true;
        anyPartial = true;
        if (ledger.inputTokens !== undefined) {
          inputTokens += ledger.inputTokens;
          threadInput += ledger.inputTokens;
          hasInput = true;
          hasAnyReported = true;
          threadHasReported = true;
        }
        if (ledger.outputTokens !== undefined) {
          outputTokens += ledger.outputTokens;
          threadOutput += ledger.outputTokens;
          hasOutput = true;
          hasAnyReported = true;
          threadHasReported = true;
        }
        if (ledger.cachedInputTokens !== undefined) {
          cachedInputTokens += ledger.cachedInputTokens;
          hasCached = true;
        }
        if (ledger.reasoningTokens !== undefined) {
          reasoningTokens += ledger.reasoningTokens;
          hasReasoning = true;
        }
        continue;
      }

      const legacy = turn.tokenUsage;
      if (legacy !== undefined) {
        if (legacy.inputTokens !== undefined && legacy.outputTokens !== undefined) {
          settledTurnCount += 1;
          threadSettledTurns += 1;
          inputTokens += legacy.inputTokens;
          outputTokens += legacy.outputTokens;
          threadInput += legacy.inputTokens;
          threadOutput += legacy.outputTokens;
          hasInput = true;
          hasOutput = true;
          hasAnyReported = true;
          threadHasReported = true;
          if (legacy.cachedInputTokens !== undefined) {
            cachedInputTokens += legacy.cachedInputTokens;
            hasCached = true;
          }
          if (legacy.reasoningOutputTokens !== undefined) {
            reasoningTokens += legacy.reasoningOutputTokens;
            hasReasoning = true;
          }
        } else {
          threadPartial = true;
          anyPartial = true;
          if (legacy.inputTokens !== undefined) {
            inputTokens += legacy.inputTokens;
            threadInput += legacy.inputTokens;
            hasInput = true;
            hasAnyReported = true;
            threadHasReported = true;
          }
          if (legacy.outputTokens !== undefined) {
            outputTokens += legacy.outputTokens;
            threadOutput += legacy.outputTokens;
            hasOutput = true;
            hasAnyReported = true;
            threadHasReported = true;
          }
          if (legacy.inputTokens === undefined && legacy.outputTokens === undefined) {
            fallbackUsedTokens += legacy.usedTokens;
            threadFallbackUsed += legacy.usedTokens;
            if (legacy.usedTokens > 0) {
              hasAnyReported = true;
              threadHasReported = true;
            }
          }
        }
        continue;
      }

      if (isRunningTurnStatus(turn.status)) {
        threadPartial = true;
        anyPartial = true;
      } else {
        threadUnavailable = true;
        anyUnavailable = true;
      }
    }

    if (threadTotalTurns === 0) {
      threadUnavailable = true;
      anyUnavailable = true;
    }

    const threadTotal = threadHasReported ? threadInput + threadOutput + threadFallbackUsed : null;
    const threadStatus: RunTokenStatus = !threadHasReported
      ? "unavailable"
      : threadPartial || threadUnavailable || threadSettledTurns < threadTotalTurns
        ? "partial"
        : "complete";

    perThreadTotals[threadMapKey] = {
      status: threadStatus,
      totalTokens: threadTotal,
      settledTurnCount: threadSettledTurns,
      totalTurnCount: threadTotalTurns,
    };
  }

  if (!hasAnyReported) {
    return {
      status: "unavailable",
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      settledTurnCount,
      totalTurnCount,
      missingThreadCount,
      truncatedThreadCount,
      perThreadTotals,
    };
  }

  const totalTokens =
    hasInput || hasOutput
      ? inputTokens + outputTokens + fallbackUsedTokens
      : fallbackUsedTokens > 0
        ? fallbackUsedTokens
        : null;

  const isPartial =
    missingThreadCount > 0 ||
    truncatedThreadCount > 0 ||
    anyPartial ||
    anyUnavailable ||
    settledTurnCount < totalTurnCount;

  return {
    status: isPartial ? "partial" : "complete",
    inputTokens: hasInput ? inputTokens : null,
    outputTokens: hasOutput ? outputTokens : null,
    cachedInputTokens: hasCached ? cachedInputTokens : null,
    reasoningTokens: hasReasoning ? reasoningTokens : null,
    totalTokens,
    settledTurnCount,
    totalTurnCount,
    missingThreadCount,
    truncatedThreadCount,
    perThreadTotals,
  };
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 10_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(2)}k`;
  }
  return String(tokens);
}

const EMPTY_THREAD_INPUTS_ATOM = Atom.make<ReadonlyArray<RunThreadTokenInput>>([]).pipe(
  Atom.withLabel("prd-discussion:token-inputs:empty"),
);

const runTokenInputsAtomFamily = Atom.family((targetsKey: string) => {
  const targets = JSON.parse(targetsKey) as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>;
  return Atom.make((get): ReadonlyArray<RunThreadTokenInput> =>
    targets.map((target) => {
      const result = get(environmentThreadStateAtom(target.environmentId, target.threadId));
      return {
        environmentId: target.environmentId,
        threadId: target.threadId,
        state: AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE),
        isLoading: result.waiting,
      };
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`prd-discussion:token-inputs:${targetsKey}`));
});

function serializeThreadTargetsKey(targets: ReadonlyArray<RunThreadTarget>): string {
  if (targets.length === 0) return "[]";
  const deduped = new Map<string, RunThreadTarget>();
  for (const target of targets) {
    deduped.set(makeThreadMapKey(target.environmentId, target.threadId), target);
  }
  const sorted = [...deduped.values()].sort((a, b) =>
    `${a.environmentId}\0${a.threadId}`.localeCompare(`${b.environmentId}\0${b.threadId}`),
  );
  return JSON.stringify(
    sorted.map((item) => ({
      environmentId: item.environmentId,
      threadId: item.threadId,
    })),
  );
}

export function useRunTokenSummary(
  targets: ReadonlyArray<RunThreadTarget>,
  active = true,
): RunTokenSummary {
  const key = active ? serializeThreadTargetsKey(targets) : "[]";
  const inputs = useAtomValue(
    key === "[]" ? EMPTY_THREAD_INPUTS_ATOM : runTokenInputsAtomFamily(key),
  );
  return aggregateRunTokens(inputs);
}
