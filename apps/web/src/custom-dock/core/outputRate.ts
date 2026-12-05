import type { ThreadStructure, ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  TurnItemId,
} from "@t3tools/contracts";

import {
  estimateTextTokens,
  getObservedStreamSpan,
  isTerminalRun,
  isToolItem,
  recordObservedStreamSpan,
  timestampMs,
} from "./runStructure";
import {
  COMPRESSED_REASONING_RATIO,
  observedModelRate,
  RECENT_RATE_TTL_MS,
  usesCompressedReasoningSummary,
} from "./outputRateHistory";
import { deriveRunTelemetry } from "./telemetry";
import type { LiveOutputProgress } from "./threadObserver";

export { estimateTextTokens };
export { usesCompressedReasoningSummary } from "./outputRateHistory";

type ResponseItem = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;
type ReasoningItem = Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>;
type ResponseCompletion = OrchestrationV2ProviderTurnTokenUsage["responseCompletion"];

const MIN_ACTIVE_MS = 1000;
const MIN_RESPONSE_SETTLED_MS = 500;
const MIN_SPAN_MS = 100;
const MAX_TPS = 10_000;
const HELD_BURST_MS = 1000;
const HELD_BURST_FACTOR = 4;

const STREAM_WINDOW_MS = 4000;
const STREAM_FLOOR_MS = 800;
const MAX_TRACKED_ITEMS = 64;
const MIN_REPLY_TOKENS_WITH_TURN_RATE = 48;
const LIVE_DECODE_WINDOW_STEPS = 3;
type StreamChunk = { readonly t: number; delta: number };

type StreamWindowState = {
  firstObservedAtMs: number;
  firstObservedTokens: number;
  segmentStartMs: number;
  lastAtMs: number;
  lastTokens: number;
  lastRate: number | null;
  lastRateSpanMs: number;
  shownReplyRate?: { readonly rate: number; readonly mature: boolean };
  chunks: StreamChunk[];
};

const streamWindows = new Map<string, StreamWindowState>();

function setTrackedWindow(key: string, state: StreamWindowState) {
  if (!streamWindows.has(key) && streamWindows.size >= MAX_TRACKED_ITEMS) {
    const oldest = streamWindows.keys().next().value;
    if (oldest !== undefined) streamWindows.delete(oldest);
  }
  streamWindows.set(key, state);
}

/**
 * 4-second sliding window with an 800ms ramp floor anchored to real delta timestamps.
 * Never decays on silence or idle ticks, and rebases after pauses longer than 4 seconds.
 */
function observeSlidingStreamRate(input: {
  readonly key: string;
  readonly startedAt: number | null;
  readonly firstAt: number | null;
  readonly lastAt: number | null;
  readonly text: string;
  readonly enforceHeldBurst: boolean;
}): number | null {
  const { key, startedAt, firstAt, lastAt, text, enforceHeldBurst } = input;
  if (firstAt === null || lastAt === null || text.length === 0) return null;
  const tokens = estimateTextTokens(text);
  if (tokens <= 0) return null;

  const existing = streamWindows.get(key);
  if (existing !== undefined && tokens === existing.lastTokens && lastAt >= existing.lastAtMs) {
    return existing.lastRate;
  }

  const rawSpan = lastAt - firstAt;
  const measurable =
    rawSpan >= MIN_SPAN_MS &&
    !(
      enforceHeldBurst &&
      rawSpan < HELD_BURST_MS &&
      startedAt !== null &&
      firstAt - startedAt > HELD_BURST_FACTOR * rawSpan
    );

  let state: StreamWindowState;
  let rebased = false;
  if (existing === undefined || lastAt < existing.lastAtMs || tokens < existing.lastTokens) {
    // When the first snapshot already spans the whole window, its text is a baseline.
    // Only future snapshots reveal how many of those tokens arrived recently.
    const baselineOnly = rawSpan > STREAM_WINDOW_MS;
    state = {
      firstObservedAtMs: lastAt,
      firstObservedTokens: tokens,
      segmentStartMs: baselineOnly ? lastAt : firstAt,
      lastAtMs: lastAt,
      lastTokens: tokens,
      lastRate: null,
      lastRateSpanMs: 0,
      chunks: baselineOnly ? [] : [{ t: lastAt, delta: tokens }],
    };
    setTrackedWindow(key, state);
    if (baselineOnly) return null;
  } else {
    state = existing;
    const deltaTokens = tokens - state.lastTokens;
    if (lastAt === state.firstObservedAtMs) state.firstObservedTokens = tokens;
    if (lastAt === state.lastAtMs) {
      const lastChunk = state.chunks.at(-1);
      if (lastChunk !== undefined) lastChunk.delta += deltaTokens;
    } else if (lastAt - state.lastAtMs > STREAM_WINDOW_MS) {
      state.segmentStartMs = lastAt;
      state.chunks = [];
      rebased = true;
    } else {
      state.chunks.push({ t: lastAt, delta: deltaTokens });
    }
    state.lastAtMs = lastAt;
    state.lastTokens = tokens;
  }
  const observedDeltaTokens = state.lastTokens - state.firstObservedTokens;
  if (state.lastAtMs > state.firstObservedAtMs && observedDeltaTokens > 0) {
    recordObservedStreamSpan(key, {
      start: state.firstObservedAtMs,
      end: state.lastAtMs,
      tokens: observedDeltaTokens,
    });
  }
  if (rebased) return state.lastRate;
  if (!measurable) return null;

  const cutoff = lastAt - STREAM_WINDOW_MS;
  while (state.chunks.length > 0 && state.chunks[0]!.t <= cutoff) {
    state.chunks.shift();
  }

  const windowTokens = state.chunks.reduce((sum, chunk) => sum + chunk.delta, 0);
  const elapsedMs = lastAt - state.segmentStartMs;
  const windowMs =
    state.chunks.length === 1 && elapsedMs > STREAM_WINDOW_MS
      ? elapsedMs
      : Math.min(STREAM_WINDOW_MS, Math.max(STREAM_FLOOR_MS, elapsedMs));
  const tps = (windowTokens * 1000) / windowMs;
  state.lastRateSpanMs = elapsedMs;
  state.lastRate = tps > 0 && tps <= MAX_TPS ? tps : null;
  return state.lastRate;
}

/** Reported output tokens over the run's post-TTFT decode time; a shorter window is noise. */
export function liveOutputTps(progress: LiveOutputProgress | null): number | null {
  const minMs = progress?.measuredDecode
    ? 1
    : progress?.settled
      ? MIN_RESPONSE_SETTLED_MS
      : MIN_ACTIVE_MS;
  if (progress === null || progress.outputTokens <= 0 || progress.activeMs < minMs) {
    return null;
  }
  return (progress.outputTokens * 1000) / progress.activeMs;
}

type MeasuredDecodeWindow = {
  lastTokens: number;
  lastMs: number;
  steps: Array<{ readonly tokens: number; readonly ms: number }>;
};

const measuredDecodeWindows = new Map<string, MeasuredDecodeWindow>();

function setMeasuredDecodeWindow(key: string, state: MeasuredDecodeWindow) {
  measuredDecodeWindows.delete(key);
  if (measuredDecodeWindows.size >= MAX_TRACKED_ITEMS) {
    const oldest = measuredDecodeWindows.keys().next().value;
    if (oldest !== undefined) measuredDecodeWindows.delete(oldest);
  }
  measuredDecodeWindows.set(key, state);
}

/** Smooths cumulative measured `liveDecode` progress over the most recent steps during an active run. */
export function liveTurnOutputTps(
  run: Pick<OrchestrationV2Run, "id" | "threadId" | "status">,
  progress: LiveOutputProgress | null,
  environmentId = "",
): number | null {
  const cumulative = liveOutputTps(progress);
  if (
    cumulative === null ||
    progress === null ||
    !progress.measuredDecode ||
    progress.settled ||
    isTerminalRun(run as OrchestrationV2Run)
  ) {
    return cumulative;
  }
  const key = `${environmentId}:${run.threadId}:${run.id}`;
  const existing = measuredDecodeWindows.get(key);
  let state: MeasuredDecodeWindow;
  if (
    existing === undefined ||
    progress.outputTokens < existing.lastTokens ||
    progress.activeMs < existing.lastMs
  ) {
    state = {
      lastTokens: progress.outputTokens,
      lastMs: progress.activeMs,
      steps: [{ tokens: progress.outputTokens, ms: progress.activeMs }],
    };
    setMeasuredDecodeWindow(key, state);
  } else if (
    progress.outputTokens === existing.lastTokens &&
    progress.activeMs === existing.lastMs
  ) {
    state = existing;
  } else {
    const deltaTokens = progress.outputTokens - existing.lastTokens;
    const deltaMs = progress.activeMs - existing.lastMs;
    if (deltaTokens <= 0 || deltaMs <= 0) {
      return cumulative;
    }
    state = existing;
    state.lastTokens = progress.outputTokens;
    state.lastMs = progress.activeMs;
    state.steps.push({ tokens: deltaTokens, ms: deltaMs });
    if (state.steps.length > LIVE_DECODE_WINDOW_STEPS) {
      state.steps.shift();
    }
  }
  let windowTokens = 0;
  let windowMs = 0;
  for (const step of state.steps) {
    windowTokens += step.tokens;
    windowMs += step.ms;
  }
  return windowTokens > 0 && windowMs > 0 ? (windowTokens * 1000) / windowMs : cumulative;
}

export interface RunLiveRate {
  readonly source: "request" | "estimate" | "turn" | "recent";
  readonly rate: number;
}
const heldLiveRates = new Map<string, RunLiveRate>();

export function selectRunLiveRate(
  projection: OrchestrationV2ThreadProjection | null,
  run: OrchestrationV2Run,
  environmentId: string,
  turnRate: number | null,
  recentRate: number | null,
  latest?: {
    readonly responseId: TurnItemId | undefined;
    readonly reasoningId: TurnItemId | undefined;
  },
): RunLiveRate | null {
  if (isTerminalRun(run)) return null;
  const key = `${environmentId}:${run.threadId}:${run.id}`;
  const held = heldLiveRates.get(key) ?? null;
  const remember = (source: RunLiveRate["source"], rate: number): RunLiveRate => {
    if (held?.source === source && held.rate === rate) return held;
    const value = { source, rate };
    heldLiveRates.delete(key);
    if (heldLiveRates.size >= MAX_TRACKED_ITEMS) {
      const oldest = heldLiveRates.keys().next().value;
      if (oldest !== undefined) heldLiveRates.delete(oldest);
    }
    heldLiveRates.set(key, value);
    return value;
  };

  if (projection !== null) {
    const items = projection.turnItems;
    const response =
      latest === undefined
        ? latestRunResponse(items, run.id)
        : latest.responseId === undefined
          ? undefined
          : items.findLast(
              (item): item is ResponseItem =>
                item.type === "assistant_message" && item.id === latest.responseId,
            );
    const completion =
      response === undefined
        ? undefined
        : projection.providerTurns.find((turn) => turn.id === response.providerTurnId)?.tokenUsage
            ?.responseCompletion;
    const reasoning =
      latest === undefined
        ? latestRunReasoning(items, run.id)
        : latest.reasoningId === undefined
          ? undefined
          : items.findLast(
              (item): item is ReasoningItem =>
                item.type === "reasoning" && item.id === latest.reasoningId,
            );
    const thinkingRate = () => {
      if (
        reasoning === undefined ||
        (turnRate !== null && !reasoning.streaming) ||
        usesCompressedReasoningSummary(projection, run, environmentId)
      ) {
        return null;
      }
      return turnRate === null
        ? sampleReasoningRate(items, run.id, reasoning.id, run, environmentId)
        : reasoningEstimate(reasoning, environmentId, turnRate);
    };
    // With a turn rate available, the prior reply's completion still belongs to the earlier step.
    const showThinking =
      reasoning !== undefined &&
      (response === undefined ||
        (!response.streaming &&
          reasoning.ordinal > response.ordinal &&
          (turnRate !== null || completion?.itemId !== response.id)));
    if (showThinking) {
      const rate = thinkingRate();
      if (rate !== null) return remember("estimate", rate);
    } else if (response?.streaming) {
      const thinkingBaseline =
        recentRate === null &&
        turnRate === null &&
        reasoning !== undefined &&
        reasoning.ordinal < response.ordinal &&
        isReplyRateWarmingUp(response)
          ? thinkingRate()
          : null;
      const estimate = streamedEstimate(
        response,
        environmentId,
        turnRate !== null,
        held !== null || recentRate !== null || thinkingBaseline !== null,
      );
      if (estimate !== null) {
        if (estimate.mature) return remember("estimate", estimate.rate);
        // A short reply may be a tool preamble. Wait for a mature sample before holding it across items.
        if (!hasToolAfterResponse(items, response))
          return { source: "estimate", rate: estimate.rate };
      }
      if (thinkingBaseline !== null) return remember("estimate", thinkingBaseline);
    } else if (response !== undefined) {
      const requestRate = deriveResponseRate(
        response,
        responseSample(response, run, environmentId, false, false),
        completion,
      );
      if (requestRate !== null) return remember("request", requestRate);
      if (turnRate === null && !hasToolAfterResponse(items, response)) {
        const estimate = streamWindows.get(
          responseStreamKey(response, environmentId),
        )?.shownReplyRate;
        if (estimate !== undefined) {
          return estimate.mature
            ? remember("estimate", estimate.rate)
            : (held ?? { source: "estimate", rate: estimate.rate });
        }
      }
    }
  }

  if (turnRate !== null) return remember("turn", turnRate);
  if (held !== null) return held;
  return recentRate === null ? null : remember("recent", recentRate);
}

/** Live streaming rate for Session Glance telemetry. */
export function deriveLiveStreamTps(input: {
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly runId: OrchestrationV2Run["id"] | null;
  readonly runStartedAtMs: number | null;
  readonly providerProgress: LiveOutputProgress | null;
  readonly serverNowMs: number;
  readonly environmentId?: string;
}): number | null {
  const {
    projection,
    runId,
    runStartedAtMs,
    providerProgress,
    serverNowMs,
    environmentId = "",
  } = input;
  if (runStartedAtMs === null) return null;

  const run = projection?.runs.find((candidate) => candidate.id === runId);
  if (projection === null || run === undefined) return liveOutputTps(providerProgress);
  if (isTerminalRun(run)) {
    return deriveRunTelemetry(projection, run, serverNowMs, environmentId).activeOutputTps;
  }
  const providerRate = liveTurnOutputTps(run, providerProgress, environmentId);
  const recentRate =
    providerRate === null
      ? deriveRecentSameModelRate(projection, run, serverNowMs, environmentId)
      : null;
  return selectRunLiveRate(projection, run, environmentId, providerRate, recentRate)?.rate ?? null;
}

/** The run's latest reply that is not a background note. */
export function latestRunResponse<T extends ThreadStructureTurnItem>(
  items: readonly T[],
  runId: OrchestrationV2Run["id"],
): Extract<T, { readonly type: "assistant_message" }> | undefined {
  let response: Extract<T, { readonly type: "assistant_message" }> | undefined;
  for (const item of items) {
    if (item.type !== "assistant_message" || item.runId !== runId || item.delivery === "async") {
      continue;
    }
    if (response === undefined || item.ordinal >= response.ordinal) {
      response = item as Extract<T, { readonly type: "assistant_message" }>;
    }
  }
  return response;
}

/** The run's latest thinking block for live estimation. */
export function latestRunReasoning<T extends ThreadStructureTurnItem>(
  items: readonly T[],
  runId: OrchestrationV2Run["id"],
): Extract<T, { readonly type: "reasoning" }> | undefined {
  let reasoning: Extract<T, { readonly type: "reasoning" }> | undefined;
  for (const item of items) {
    if (item.type !== "reasoning" || item.runId !== runId) continue;
    if (reasoning === undefined || item.ordinal >= reasoning.ordinal) {
      reasoning = item as Extract<T, { readonly type: "reasoning" }>;
    }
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
  environmentId = "",
  hasTurnRate = false,
  hasRecentRate = false,
): ResponseSample | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.id === responseId && item.type === "assistant_message") {
      return responseSample(item, run, environmentId, hasTurnRate, hasRecentRate);
    }
  }
  return null;
}

function reasoningEstimate(
  item: ReasoningItem,
  environmentId: string,
  turnRate: number | null = null,
): number | null {
  const key = `reasoning:${environmentId}:${item.threadId}:${item.id}`;
  // ACP can close a block at the next tool call and include text that never streamed.
  if (!item.streaming) return streamWindows.get(key)?.lastRate ?? null;
  const first = timestampMs(item.startedAt);
  const last = timestampMs(item.updatedAt);
  const rate = observeSlidingStreamRate({
    key,
    startedAt: first,
    firstAt: first,
    lastAt: last,
    text: item.text,
    enforceHeldBurst: false,
  });
  if (turnRate === null || rate === null) return rate;
  if (
    first === null ||
    last === null ||
    last - first < STREAM_FLOOR_MS ||
    (streamWindows.get(key)?.lastTokens ?? 0) < MIN_REPLY_TOKENS_WITH_TURN_RATE ||
    rate * COMPRESSED_REASONING_RATIO < turnRate
  ) {
    return null;
  }
  return rate;
}

/** Reads the active or most recent measurable thinking block near the end of an active run. */
export function sampleReasoningRate(
  items: readonly OrchestrationV2TurnItem[],
  runId: OrchestrationV2Run["id"],
  reasoningId: TurnItemId,
  run: OrchestrationV2Run,
  environmentId = "",
): number | null {
  if (isTerminalRun(run)) return null;
  let sawTarget = false;
  let fallback: { readonly ordinal: number; readonly tps: number } | null = null;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.runId !== runId || item.type !== "reasoning") continue;
    const tps = reasoningEstimate(item, environmentId);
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

function responseStreamKey(response: Pick<ResponseItem, "threadId" | "id">, environmentId: string) {
  return `response:${environmentId}:${response.threadId}:${response.id}`;
}

function hasToolAfterResponse(
  items: readonly ThreadStructureTurnItem[],
  response: Pick<ResponseItem, "runId" | "ordinal">,
): boolean {
  return items.some(
    (item) => item.runId === response.runId && item.ordinal > response.ordinal && isToolItem(item),
  );
}

function responseStreamTimes(response: ResponseItem) {
  const timing = response.outputTiming;
  const startedAt = timestampMs(response.startedAt);
  return {
    startedAt,
    firstAt: timing?.firstDeltaAtMs ?? startedAt,
    lastAt: timing?.lastDeltaAtMs ?? timestampMs(response.updatedAt),
  };
}

function isReplyRateWarmingUp(response: ResponseItem): boolean {
  const { firstAt, lastAt } = responseStreamTimes(response);
  return firstAt === null || lastAt === null || lastAt - firstAt < STREAM_FLOOR_MS;
}

function streamedEstimate(
  response: ResponseItem,
  environmentId: string,
  hasTurnRate: boolean,
  hasRecentRate: boolean,
) {
  const key = responseStreamKey(response, environmentId);
  const times = responseStreamTimes(response);
  const rate = observeSlidingStreamRate({
    key,
    ...times,
    text: response.text,
    enforceHeldBurst: true,
  });
  if (rate === null || times.firstAt === null || times.lastAt === null) return null;

  const state = streamWindows.get(key);
  if (state === undefined) return null;
  if ((hasTurnRate || hasRecentRate) && state.lastAtMs - times.firstAt < STREAM_FLOOR_MS) {
    return null;
  }
  if (
    hasTurnRate &&
    (response.outputTiming === undefined || state.lastTokens < MIN_REPLY_TOKENS_WITH_TURN_RATE)
  )
    return null;

  const estimate = { rate, mature: state.lastRateSpanMs >= STREAM_FLOOR_MS };
  state.shownReplyRate = estimate;
  return estimate;
}

function responseSample(
  response: ResponseItem,
  run: OrchestrationV2Run,
  environmentId: string,
  hasTurnRate: boolean,
  hasRecentRate: boolean,
): ResponseSample | null {
  if (response.streaming && !isTerminalRun(run)) {
    const estimate = streamedEstimate(response, environmentId, hasTurnRate, hasRecentRate);
    return estimate === null ? null : { kind: "estimate", tps: estimate.rate };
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
  response: Pick<ResponseItem, "id" | "status" | "streaming"> & {
    readonly startedAt?: ResponseItem["startedAt"];
  },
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
  const startedAt = timestampMs(response.startedAt);
  if (
    spanMs < MIN_RESPONSE_SETTLED_MS ||
    (spanMs < HELD_BURST_MS &&
      startedAt !== null &&
      sample.firstDeltaAtMs - startedAt > HELD_BURST_FACTOR * spanMs)
  ) {
    return null;
  }
  const tps = (completion.outputTokens * 1000) / spanMs;
  return tps > 0 && tps <= MAX_TPS ? tps : null;
}

/**
 * Fallback settled rate for completed replies when the provider reports no output token count
 * (e.g. ZCode / ACP agents whose usage_update omits outputTokens). Requires verified outputTiming
 * or observed live streaming deltas so delayed completedAt stamps never fabricate bogus low rates.
 */
export function deriveSettledEstimatedResponseRate(
  items: readonly OrchestrationV2TurnItem[],
  responseId: TurnItemId,
  run: OrchestrationV2Run,
  environmentId = "",
): number | null {
  if (!isTerminalRun(run)) return null;
  let response: ResponseItem | undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.id === responseId && item.type === "assistant_message") {
      response = item;
      break;
    }
  }
  if (
    response === undefined ||
    response.status !== "completed" ||
    response.streaming ||
    response.text.length === 0
  ) {
    return null;
  }
  const startedAt = timestampMs(response.startedAt);
  const observed = getObservedStreamSpan(responseStreamKey(response, environmentId));
  let firstAt: number | null;
  let lastAt: number | null;
  let tokens: number;
  if (response.outputTiming !== undefined) {
    firstAt = response.outputTiming.firstDeltaAtMs;
    lastAt = response.outputTiming.lastDeltaAtMs;
    tokens = estimateTextTokens(response.text);
  } else if (observed !== null) {
    firstAt = observed.start;
    lastAt = observed.end;
    tokens = observed.tokens;
  } else {
    return null;
  }
  const spanMs = lastAt - firstAt;
  const runStartAt = timestampMs(run.workStartedAt ?? run.startedAt);
  const burstAnchor = startedAt ?? runStartAt;
  if (
    spanMs < MIN_RESPONSE_SETTLED_MS ||
    (spanMs < HELD_BURST_MS &&
      burstAnchor !== null &&
      firstAt - burstAnchor > HELD_BURST_FACTOR * spanMs)
  ) {
    return null;
  }
  if (tokens <= 0) return null;
  const tps = (tokens * 1000) / spanMs;
  return tps > 0 && tps <= MAX_TPS ? tps : null;
}

/** Reuses a recent rate for the same environment, provider instance, and model. */
export function deriveRecentSameModelRate(
  projection: ThreadStructure,
  activeRun: OrchestrationV2Run,
  nowMs?: number,
  environmentId = "",
): number | null {
  return recentSameModelRate(projection, activeRun, environmentId, nowMs)?.tps ?? null;
}

export function recentSameModelRate(
  projection: ThreadStructure,
  activeRun: OrchestrationV2Run,
  environmentId: string,
  nowMs?: number,
): { readonly tps: number; readonly expiresAtMs: number } | null {
  if (isTerminalRun(activeRun)) return null;
  const activeStartMs = timestampMs(
    activeRun.workStartedAt ?? activeRun.startedAt ?? activeRun.requestedAt,
  );
  const model = activeRun.modelSelection?.model;
  if (activeStartMs === null || !model) return null;
  const referenceMs = Math.max(activeStartMs, nowMs ?? activeStartMs);
  const observed = observedModelRate(activeRun, environmentId, activeStartMs, referenceMs);

  let latestCandidate: { readonly run: OrchestrationV2Run; readonly completedAtMs: number } | null =
    null;
  for (const candidate of projection.runs) {
    if (
      candidate.id === activeRun.id ||
      candidate.status !== "completed" ||
      candidate.providerInstanceId !== activeRun.providerInstanceId ||
      candidate.modelSelection?.model !== model
    ) {
      continue;
    }
    const completedAtMs = timestampMs(candidate.completedAt);
    if (
      completedAtMs === null ||
      completedAtMs > activeStartMs ||
      completedAtMs + RECENT_RATE_TTL_MS <= referenceMs
    ) {
      continue;
    }
    if (
      latestCandidate === null ||
      completedAtMs > latestCandidate.completedAtMs ||
      (completedAtMs === latestCandidate.completedAtMs &&
        candidate.ordinal > latestCandidate.run.ordinal)
    ) {
      latestCandidate = { run: candidate, completedAtMs };
    }
  }
  if (latestCandidate !== null) {
    const tps = deriveRunTelemetry(
      projection,
      latestCandidate.run,
      0,
      environmentId,
    ).activeOutputTps;
    if (tps !== null) {
      return { tps, expiresAtMs: latestCandidate.completedAtMs + RECENT_RATE_TTL_MS };
    }
  }
  return observed === null
    ? null
    : { tps: observed.tps, expiresAtMs: observed.completedAtMs + RECENT_RATE_TTL_MS };
}
