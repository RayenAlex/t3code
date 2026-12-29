import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

import {
  STALLED_AFTER_MS,
  countRunToolCalls,
  deriveActivitySnapshot,
  deriveRunLiveliness,
} from "./activity.ts";
import { deriveLiveOutputProgress } from "./outputProgress.ts";
import { selectLiveStreamRate, type RunLiveRate } from "./outputRate.ts";
import { derivePlanSnapshot } from "./plans.ts";
import {
  isHumanRequest,
  isTerminalRun,
  latestDockRun,
  runRequestScope,
  timestampMs,
} from "./runStructure.ts";

/** `estimated` marks a live or estimated rate, which a reader sees with a `~`; a settled measured rate has none. */
export type SessionOutputRate = {
  readonly rate: number;
  readonly estimated: boolean;
  readonly source?: RunLiveRate["source"];
};

export type SessionRunRef = {
  readonly id: RunId;
  readonly status: OrchestrationV2RunStatus;
};

/** Single source of truth for whether the latest run is actively producing tokens right now. */
export function deriveRunStreamingState(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly run: OrchestrationV2Run | null;
  readonly nowMs: number;
  readonly outputRate: SessionOutputRate | null;
}): boolean {
  const { projection, run, nowMs, outputRate } = input;
  if (run === null || isTerminalRun(run)) return false;
  if (outputRate === null || outputRate.source === "recent") return false;
  const latest = latestDockRun(projection);
  if (latest === null || latest.id !== run.id) return false;
  const state = deriveRunLiveliness(projection);
  if (!state.active || state.waitingForUser || state.waiting) return false;
  return state.lastUpdateMs === null || nowMs - state.lastUpdateMs < STALLED_AFTER_MS;
}

export type SessionTaskSnapshot = {
  readonly plans: ReturnType<typeof derivePlanSnapshot>;
  /** The latest run's phase and live action. */
  readonly activity: ReturnType<typeof deriveActivitySnapshot>;
  readonly latestRun: SessionRunRef | null;
  /** The run the card describes: a retained plan's own run, else the latest. Its steps, footer and rate agree. */
  readonly cardRun: SessionRunRef | null;
  /** The card shows a plan an earlier run left behind while a newer run has since run. */
  readonly historicalPlan: boolean;
  readonly toolCount: number;
  readonly runStartedAtMs: number | null;
  readonly endedElapsedMs: number | null;
  readonly hasRunTime: boolean;
  /** The earliest request the latest run itself waits on, where the strip's and footer's clocks hold. */
  readonly pausedAtMs: number | null;
  /** The latest run's output rate, for the strip; null until anything can measure or estimate one. */
  readonly outputRate: SessionOutputRate | null;
  /** The card run's output rate, so a historical plan never borrows a newer turn's speed. */
  readonly cardOutputRate: SessionOutputRate | null;
  readonly outputRateStreaming: boolean;
  readonly cardOutputRateStreaming: boolean;
};

function runRef(run: OrchestrationV2Run | null): SessionRunRef | null {
  return run === null ? null : { id: run.id, status: run.status };
}

export function deriveSessionRunOutputRate(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run | null,
  nowMs: number,
  environmentId: string | undefined,
): SessionOutputRate | null {
  if (run === null) return null;
  const startMs = timestampMs(run.workStartedAt ?? run.startedAt);
  if (startMs === null) return null;
  const terminal = isTerminalRun(run);
  const selected = selectLiveStreamRate({
    projection,
    runId: run.id,
    runStartedAtMs: startMs,
    providerProgress: terminal ? null : deriveLiveOutputProgress(projection, run),
    serverNowMs: nowMs,
    ...(environmentId === undefined ? {} : { environmentId }),
  });
  return selected === null
    ? null
    : {
        rate: selected.rate,
        estimated: !terminal || selected.source !== "request",
        source: selected.source,
      };
}

/**
 * Everything the task coordination card reads from a full thread projection, resolved against
 * server time `nowMs`. A retained plan reports its own run, so its steps sit beside that run's
 * tool count, time and rate rather than the latest run's.
 */
export function deriveSessionTaskSnapshot(
  projection: OrchestrationV2ThreadProjection,
  nowMs: number,
  options: { readonly retainCompletedPlan?: boolean; readonly environmentId?: string } = {},
): SessionTaskSnapshot {
  const plans = derivePlanSnapshot(projection, nowMs, options);
  const activity = deriveActivitySnapshot(projection, nowMs);
  const run = latestDockRun(projection);
  const planRun = plans.retainedCompletedPlan
    ? ((projection.runs ?? []).find((candidate) => candidate.ordinal === plans.todoRunOrdinal) ??
      null)
    : null;
  const cardRun = planRun ?? run;
  const cardTerminal = cardRun !== null && isTerminalRun(cardRun);
  const cardStartMs =
    cardRun === null ? null : timestampMs(cardRun.workStartedAt ?? cardRun.startedAt);
  const cardEndMs = cardTerminal ? timestampMs(cardRun.completedAt) : null;
  const runStartedAtMs = cardTerminal ? null : cardStartMs;
  const endedElapsedMs =
    cardStartMs !== null && cardEndMs !== null ? Math.max(0, cardEndMs - cardStartMs) : null;

  // Only the latest run's own open requests hold its clocks; one an earlier run left pending does not.
  const ownsRequest = run === null ? null : runRequestScope({ projection, run });
  let pausedAtMs: number | null = null;
  for (const request of projection.runtimeRequests ?? []) {
    if (request.status !== "pending" || !isHumanRequest(request)) continue;
    if (ownsRequest !== null && !ownsRequest(request)) continue;
    const at = timestampMs(request.createdAt);
    if (at !== null && (pausedAtMs === null || at < pausedAtMs)) pausedAtMs = at;
  }

  const outputRate = deriveSessionRunOutputRate(projection, run, nowMs, options.environmentId);
  const cardOutputRate =
    cardRun === run
      ? outputRate
      : deriveSessionRunOutputRate(projection, cardRun, nowMs, options.environmentId);
  return {
    plans,
    activity,
    latestRun: runRef(run),
    cardRun: runRef(cardRun),
    historicalPlan: cardRun !== null && run !== null && cardRun.id !== run.id,
    toolCount:
      cardRun === null
        ? 0
        : cardRun.id === run?.id
          ? activity.toolCount
          : countRunToolCalls(
              (projection.turnItems ?? []).filter((item) => item.runId === cardRun.id),
            ),
    runStartedAtMs,
    endedElapsedMs,
    hasRunTime: runStartedAtMs !== null || endedElapsedMs !== null,
    pausedAtMs,
    outputRate,
    cardOutputRate,
    outputRateStreaming: deriveRunStreamingState({ projection, run, nowMs, outputRate }),
    cardOutputRateStreaming: deriveRunStreamingState({
      projection,
      run: cardRun,
      nowMs,
      outputRate: cardOutputRate,
    }),
  };
}
