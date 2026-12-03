import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  TurnItemId,
} from "@t3tools/contracts";

import {
  collectRunTimingIntervals,
  estimateTextTokens,
  intervalUnionMs,
  isModelOutputItem,
  isTerminalRun,
  subtractIntervals,
  timestampMs,
  type TimeInterval,
} from "./runStructure";
import type { LiveOutputProgress } from "./threadObserver";

export { estimateTextTokens };

type ResponseItem = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;
type ReasoningItem = Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>;
type ResponseCompletion = OrchestrationV2ProviderTurnTokenUsage["responseCompletion"];

const MIN_ACTIVE_MS = 200;
const MIN_SPAN_MS = 100;
const MAX_TPS = 10_000;
const HELD_BURST_MS = 1000;
const HELD_BURST_FACTOR = 4;

/** Reported output tokens over the run's model time; a shorter window is noise. */
export function liveOutputTps(progress: LiveOutputProgress | null): number | null {
  if (progress === null || progress.outputTokens <= 0 || progress.activeMs < MIN_ACTIVE_MS) {
    return null;
  }
  return (progress.outputTokens * 1000) / progress.activeMs;
}

/**
 * Streaming text-estimation fallback for non-Codex / ACP providers that do not
 * emit mid-turn token usage or `outputTiming` spans.
 */
export function deriveLiveStreamTps(input: {
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly runId: OrchestrationV2Run["id"] | null;
  readonly runStartedAtMs: number | null;
  readonly providerProgress: LiveOutputProgress | null;
  readonly serverNowMs: number;
}): number | null {
  const { projection, runId, runStartedAtMs, providerProgress, serverNowMs } = input;
  if (runStartedAtMs === null) return null;

  let activeItemRate: number | null = null;
  let measuredTokens = 0;
  const measuredIntervals: TimeInterval[] = [];

  if (projection !== null && runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === runId);
    const { blockingToolAndWait } = collectRunTimingIntervals({
      projection,
      runId,
      rootNodeId: run?.rootNodeId ?? null,
      windowStart: runStartedAtMs,
      windowEnd: serverNowMs,
    });

    for (const item of projection.turnItems) {
      if (item.runId !== runId || !isModelOutputItem(item)) continue;
      const text = item.type === "proposed_plan" ? item.markdown : item.text;
      if (text.length === 0) continue;
      const tokens = estimateTextTokens(text);
      const startedAt = timestampMs(item.startedAt);
      const completedAt = timestampMs(item.completedAt);
      const updatedAt = timestampMs(item.updatedAt);
      const active = item.streaming || item.status === "running";
      // Bound by server-stamped delta/completion time so tool runs or pauses never decay TPS.
      const itemEnd = active ? (updatedAt ?? completedAt) : (completedAt ?? updatedAt);
      if (startedAt === null || itemEnd === null || itemEnd <= startedAt) continue;

      const effectiveIntervals = subtractIntervals([[startedAt, itemEnd]], blockingToolAndWait);
      const durationMs = intervalUnionMs(effectiveIntervals);
      if (durationMs <= 0) continue;

      measuredTokens += tokens;
      measuredIntervals.push(...effectiveIntervals);
      if (active && tokens >= 2 && durationMs >= MIN_ACTIVE_MS) {
        activeItemRate = (tokens * 1000) / durationMs;
      }
    }
  }

  if (activeItemRate !== null) {
    return activeItemRate;
  }

  if (measuredTokens >= 2) {
    const measuredMs = intervalUnionMs(measuredIntervals);
    if (measuredMs >= MIN_ACTIVE_MS) return (measuredTokens * 1000) / measuredMs;
  }

  return liveOutputTps(providerProgress);
}

/** The run's latest reply that is not a background note. */
export function latestRunResponse(
  items: readonly ThreadStructureTurnItem[],
  runId: OrchestrationV2Run["id"],
): Extract<ThreadStructureTurnItem, { readonly type: "assistant_message" }> | undefined {
  let response:
    | Extract<ThreadStructureTurnItem, { readonly type: "assistant_message" }>
    | undefined;
  for (const item of items) {
    if (item.type !== "assistant_message" || item.runId !== runId || item.delivery === "async") {
      continue;
    }
    if (response === undefined || item.ordinal >= response.ordinal) response = item;
  }
  return response;
}

/** The run's latest thinking block for live estimation when no turn token rate is reported. */
export function latestRunReasoning(
  items: readonly ThreadStructureTurnItem[],
  runId: OrchestrationV2Run["id"],
): Extract<ThreadStructureTurnItem, { readonly type: "reasoning" }> | undefined {
  let reasoning: Extract<ThreadStructureTurnItem, { readonly type: "reasoning" }> | undefined;
  for (const item of items) {
    if (item.type !== "reasoning" || item.runId !== runId) continue;
    if (reasoning === undefined || item.ordinal >= reasoning.ordinal) reasoning = item;
  }
  return reasoning;
}

type ResponseSample =
  | { readonly kind: "estimate"; readonly tps: number }
  | {
      readonly kind: "timing";
      readonly firstDeltaAtMs: number;
      readonly lastDeltaAtMs: number;
    };

/** Reads one reply where it sits near the end of the thread; the rest is never scanned. */
export function sampleResponseRate(
  items: readonly OrchestrationV2TurnItem[],
  responseId: TurnItemId,
  run: OrchestrationV2Run,
): ResponseSample | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.id === responseId && item.type === "assistant_message") {
      return responseSample(item, run);
    }
  }
  return null;
}

function reasoningEstimate(item: ReasoningItem): number | null {
  const first = timestampMs(item.startedAt);
  const last = item.streaming
    ? timestampMs(item.updatedAt)
    : (timestampMs(item.completedAt) ?? timestampMs(item.updatedAt));
  if (first === null || last === null) return null;
  const durationMs = last - first;
  if (durationMs < MIN_SPAN_MS) return null;
  const tps = (estimateTextTokens(item.text) * 1000) / durationMs;
  return tps > 0 && tps <= MAX_TPS ? tps : null;
}

/** Reads the active or most recent measurable thinking block near the end of an active run. */
export function sampleReasoningRate(
  items: readonly OrchestrationV2TurnItem[],
  runId: OrchestrationV2Run["id"],
  reasoningId: TurnItemId,
  run: OrchestrationV2Run,
): number | null {
  if (isTerminalRun(run)) return null;
  let sawTarget = false;
  let fallback: { readonly ordinal: number; readonly tps: number } | null = null;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.runId !== runId || item.type !== "reasoning") continue;
    const tps = reasoningEstimate(item);
    if (item.id === reasoningId) {
      sawTarget = true;
      if (tps !== null) return tps;
      continue;
    }
    if (tps !== null) {
      if (sawTarget) return tps;
      if (fallback === null || item.ordinal >= fallback.ordinal) {
        fallback = { ordinal: item.ordinal, tps };
      }
    }
  }
  return fallback?.tps ?? null;
}

function streamedEstimate(response: ResponseItem): number | null {
  const timing = response.outputTiming;
  const startedAt = timestampMs(response.startedAt);
  const first = timing?.firstDeltaAtMs ?? startedAt;
  const last = timing?.lastDeltaAtMs ?? timestampMs(response.updatedAt);
  if (first === null || last === null) return null;
  const durationMs = last - first;
  // Drop a burst too short to measure, or held back long after the reply opened.
  if (
    durationMs < MIN_SPAN_MS ||
    (durationMs < HELD_BURST_MS &&
      startedAt !== null &&
      first - startedAt > HELD_BURST_FACTOR * durationMs)
  ) {
    return null;
  }
  const tps = (estimateTextTokens(response.text) * 1000) / durationMs;
  return tps > 0 && tps <= MAX_TPS ? tps : null;
}

function responseSample(response: ResponseItem, run: OrchestrationV2Run): ResponseSample | null {
  if (response.streaming && !isTerminalRun(run)) {
    const tps = streamedEstimate(response);
    if (tps !== null) return { kind: "estimate", tps };
  }
  const timing = response.outputTiming;
  return timing === undefined
    ? null
    : {
        kind: "timing",
        firstDeltaAtMs: timing.firstDeltaAtMs,
        lastDeltaAtMs: timing.lastDeltaAtMs,
      };
}

/** Tokens of the request behind this reply, from its first text to the request's end. */
export function deriveResponseRate(
  response: Pick<ResponseItem, "id" | "status" | "streaming">,
  sample: ResponseSample | null,
  completion: ResponseCompletion | undefined,
): number | null {
  if (
    sample?.kind !== "timing" ||
    response.status !== "completed" ||
    response.streaming ||
    completion?.itemId !== response.id ||
    completion.completedAtMs < sample.lastDeltaAtMs
  ) {
    return null;
  }
  const spanMs = completion.completedAtMs - sample.firstDeltaAtMs;
  const tps = (completion.outputTokens * 1000) / spanMs;
  return spanMs >= MIN_SPAN_MS && tps > 0 && tps <= MAX_TPS ? tps : null;
}
