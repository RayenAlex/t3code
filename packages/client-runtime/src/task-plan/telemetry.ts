import type { ThreadStructure } from "../state/models.ts";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "../state/contextWindow.ts";
import { rememberSettledModelRate, usesCompressedReasoningSummary } from "./outputRateHistory.ts";
import type { ContextWindowMetrics, RunSummary, RunTelemetry } from "./types.ts";
import {
  collectRunTimingIntervals,
  estimateTextTokens,
  getObservedStreamSpan,
  intervalUnionMs,
  isTerminalRun,
  subtractIntervals,
  subtractSegmentTtft,
  timestampMs,
  type TimeInterval,
} from "./runStructure.ts";
export function deriveContextWindowSnapshot(
  projection: ThreadStructure | null,
  providerId: ProviderThreadId | null = projection?.thread.activeProviderThreadId ?? null,
): ContextWindowSnapshot | null {
  if (projection === null) return null;
  if (providerId === null) {
    return deriveLatestContextWindowSnapshot([], latestProviderTurnTokenUsage([], projection));
  }
  const provider = projection.providerThreads.find(({ id }) => id === providerId);
  if (!provider) return null;
  const isMainProvider = providerId === projection.thread.activeProviderThreadId;
  const usage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection),
    isMainProvider ? projection : null,
    provider,
  );
  const entries =
    isMainProvider && projection.visibleTurnItems.length > 0
      ? projection.visibleTurnItems
      : projection.turnItems
          .filter(
            (item) =>
              item.type === "compaction" &&
              item.status === "completed" &&
              (item.providerThreadId == null || item.providerThreadId === providerId),
          )
          .map((item) => ({ item }));
  const discarded = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  return deriveLatestContextWindowSnapshot(
    discarded.size === 0
      ? entries
      : entries.filter(({ item }) => item.runId === null || !discarded.has(item.runId)),
    usage,
    provider,
  );
}

export function deriveContextWindowMetrics(
  projection: ThreadStructure,
): ContextWindowMetrics | null {
  const snapshot = deriveContextWindowSnapshot(projection);
  if (!snapshot) return null;
  const maxTokens = snapshot.maxTokens && snapshot.maxTokens > 0 ? snapshot.maxTokens : null;
  return {
    usedTokens: snapshot.usedTokens,
    maxTokens,
    usedPercentage: maxTokens === null ? null : snapshot.usedPercentage,
    remainingTokens: maxTokens === null ? null : snapshot.remainingTokens,
    autoCompactThreshold: maxTokens === null ? null : (snapshot.autoCompactThreshold ?? null),
  };
}

function sumReported(values: readonly (number | undefined)[], requireAll = false): number | null {
  let total: number | null = null;
  for (const value of values) {
    if (value === undefined) {
      if (requireAll) return null;
    } else {
      total = (total ?? 0) + value;
    }
  }
  return total;
}

function ledger(rows: readonly TurnTokenUsage[]) {
  const inputTokens = sumReported(rows.map((row) => row.inputTokens));
  const cachedInputTokens = sumReported(rows.map((row) => row.cachedInputTokens));
  const cacheWriteInputTokens = sumReported(rows.map((row) => row.cacheCreationTokens));
  const outputTokens = sumReported(rows.map((row) => row.outputTokens));
  const reasoningOutputTokens = sumReported(rows.map((row) => row.reasoningTokens));
  const uncachedInputTokens = sumReported(
    rows.map((row) =>
      row.inputTokens === undefined ||
      row.cachedInputTokens === undefined ||
      row.cacheCreationTokens === undefined
        ? undefined
        : Math.max(0, row.inputTokens - row.cachedInputTokens - row.cacheCreationTokens),
    ),
    true,
  );
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    uncachedInputTokens,
  };
}

const MIN_SETTLED_MS = 1000;
const MIN_DECODE_SETTLED_MS = 500;
const SPAN_BOUNDARY_JITTER_MS = 50;

export function deriveRunTelemetry(
  projection: ThreadStructure,
  run: OrchestrationV2Run,
  nowMs: number,
  environmentId = "",
) {
  const terminal = isTerminalRun(run);
  const started = timestampMs(run.startedAt);
  const requested = timestampMs(run.requestedAt);
  const workStart = timestampMs(run.workStartedAt) ?? started;
  const completed = timestampMs(run.completedAt);
  const end = terminal ? completed : nowMs;
  const elapsedMs = workStart == null || end == null ? 0 : Math.max(0, end - workStart);
  const queueMs = started == null || requested == null ? null : Math.max(0, started - requested);
  const attempts = (projection.attempts ?? []).filter((attempt) => attempt.runId === run.id);
  const attemptIds = new Set(attempts.map((attempt) => attempt.id));
  const turns = (projection.providerTurns ?? []).filter(
    (turn) => turn.runAttemptId !== null && attemptIds.has(turn.runAttemptId),
  );
  const { waits, tools, streaming, verifiedStreaming, effectiveNonModel } =
    workStart != null && end != null && elapsedMs > 0
      ? collectRunTimingIntervals({
          projection,
          runId: run.id,
          rootNodeId: run.rootNodeId,
          windowStart: workStart,
          windowEnd: end,
          runStartedAtMs: workStart,
        })
      : { waits: [], tools: [], streaming: [], verifiedStreaming: [], effectiveNonModel: [] };
  const waitingUserMs = intervalUnionMs(waits);
  const toolMs = intervalUnionMs(tools);
  const modelSegments =
    workStart != null && end != null && elapsedMs > 0
      ? subtractIntervals([[workStart, end]], effectiveNonModel)
      : [];
  const activeWorkMs = intervalUnionMs(modelSegments);
  const decodeWorkMs = intervalUnionMs(
    subtractSegmentTtft(modelSegments, streaming, verifiedStreaming),
  );
  const delivered = turns.filter(
    (turn) =>
      turn.promptDropped !== true &&
      (turn.turnTokenUsage === undefined || turn.turnTokenUsage.usageScope === "main_agent"),
  );
  const modelTurns = delivered.filter((turn) => turn.turnTokenUsage?.localCommand !== true);
  const rows = modelTurns.flatMap((turn) => {
    const usage = turn.turnTokenUsage;
    return usage && usage.usageStatus !== "unavailable" ? [usage] : [];
  });
  const isLocalCommandOnly = delivered.length > 0 && modelTurns.length === 0;
  const localCommand = delivered.length !== modelTurns.length;
  const hasSettlement = rows.length > 0;
  const tokenUsage = hasSettlement ? ledger(rows) : null;
  const otherUsage = rows.flatMap((row) => (row.otherUsage ? [row.otherUsage] : []));
  const status = isLocalCommandOnly
    ? "complete"
    : !hasSettlement
      ? terminal
        ? "unavailable"
        : "pending"
      : rows.length === modelTurns.length && rows.every((row) => row.usageStatus === "complete")
        ? "complete"
        : "partial";
  const input = sumReported(
    rows.map((row) => row.inputTokens),
    true,
  );
  const cache = sumReported(
    rows.map((row) => row.cachedInputTokens),
    true,
  );
  const cacheHitRate = input != null && input > 0 && cache != null ? cache / input : null;
  const allModelTurnsSettled = modelTurns.length > 0 && rows.length === modelTurns.length;
  const output = allModelTurnsSettled
    ? sumReported(
        rows.map((row) => row.outputTokens),
        true,
      )
    : null;
  let estimatedTurnOutput = 0;
  let estimatedReliableOutput = 0;
  const reliableEstimatedStreaming: TimeInterval[] = [];
  if (terminal && output == null) {
    for (const item of projection.turnItems ?? []) {
      if (
        item.runId !== run.id ||
        item.status !== "completed" ||
        (item.type !== "assistant_message" &&
          item.type !== "reasoning" &&
          item.type !== "proposed_plan") ||
        item.streaming
      ) {
        continue;
      }
      const content =
        item.type === "proposed_plan"
          ? "markdown" in item && typeof item.markdown === "string"
            ? item.markdown
            : ""
          : "text" in item && typeof item.text === "string"
            ? item.text
            : "";
      if (content.length === 0) continue;
      const itemTokens = estimateTextTokens(content);
      estimatedTurnOutput += itemTokens;

      const rawTiming =
        item.type === "assistant_message" && "outputTiming" in item ? item.outputTiming : undefined;
      const timing =
        rawTiming !== null &&
        typeof rawTiming === "object" &&
        "firstDeltaAtMs" in rawTiming &&
        "lastDeltaAtMs" in rawTiming &&
        typeof rawTiming.firstDeltaAtMs === "number" &&
        typeof rawTiming.lastDeltaAtMs === "number"
          ? { firstDeltaAtMs: rawTiming.firstDeltaAtMs, lastDeltaAtMs: rawTiming.lastDeltaAtMs }
          : undefined;
      const span =
        timing !== undefined
          ? { start: timing.firstDeltaAtMs, end: timing.lastDeltaAtMs, tokens: itemTokens }
          : item.type === "proposed_plan"
            ? null
            : getObservedStreamSpan(
                `${item.type === "assistant_message" ? "response" : "reasoning"}:${environmentId}:${item.threadId}:${item.id}`,
              );
      if (
        span !== null &&
        span.tokens > 0 &&
        workStart !== null &&
        end !== null &&
        span.start >= workStart - SPAN_BOUNDARY_JITTER_MS &&
        span.end <= end + SPAN_BOUNDARY_JITTER_MS &&
        span.end > span.start
      ) {
        reliableEstimatedStreaming.push([span.start, span.end]);
        estimatedReliableOutput += span.tokens;
      }
    }
  }
  const rate = (tokens: number | null, ms: number, minMs = MIN_SETTLED_MS) =>
    tokens != null && tokens > 0 && ms >= minMs ? (tokens * 1000) / ms : null;
  const reliableStreamingMs = intervalUnionMs(reliableEstimatedStreaming);
  const nativeDecode =
    terminal &&
    modelTurns.length > 0 &&
    modelTurns.every((turn) => turn.tokenUsage?.liveDecode !== undefined)
      ? modelTurns.reduce(
          (total, turn) => {
            const sample = turn.tokenUsage!.liveDecode!;
            return {
              outputTokens: total.outputTokens + sample.outputTokens,
              decodeMs: total.decodeMs + sample.decodeMs,
            };
          },
          { outputTokens: 0, decodeMs: 0 },
        )
      : null;
  const tpsEstimated = nativeDecode === null && output == null && estimatedTurnOutput > 0;
  const activeOutputTps =
    nativeDecode !== null
      ? rate(nativeDecode.outputTokens, nativeDecode.decodeMs, 1)
      : output != null
        ? rate(output, decodeWorkMs, terminal ? MIN_DECODE_SETTLED_MS : MIN_SETTLED_MS)
        : estimatedReliableOutput > 0
          ? rate(estimatedReliableOutput, reliableStreamingMs, MIN_DECODE_SETTLED_MS)
          : null;
  const turnAvgOutputTps =
    output != null
      ? rate(output, activeWorkMs)
      : tpsEstimated
        ? rate(estimatedTurnOutput, activeWorkMs)
        : null;
  if (run.status === "completed" && environmentId) {
    if (rows.some((row) => (row.reasoningTokens ?? 0) > 0)) {
      usesCompressedReasoningSummary(projection, run, environmentId);
    }
    if (activeOutputTps !== null && !tpsEstimated) {
      rememberSettledModelRate(run, environmentId, activeOutputTps);
    }
  }
  const telemetry = {
    runId: run.id,
    status,
    elapsedMs,
    queueMs,
    waitingUserMs,
    toolMs,
    activeWorkMs,
    tokenUsage,
    otherUsage,
    localCommand,
    isLocalCommandOnly,
    cacheHitRate,
    turnAvgOutputTps,
    activeOutputTps,
    ...(tpsEstimated ? { tpsEstimated: true } : {}),
  } satisfies RunTelemetry & { localCommand: boolean };
  return telemetry;
}

export function deriveRecentRunsTelemetry(
  projection: ThreadStructure,
  cachedHistory: readonly RunSummary[],
  nowMs: number,
  environmentId = "",
): readonly RunTelemetry[] {
  const rows = new Map<
    RunTelemetry["runId"],
    { time: number; telemetry: RunTelemetry | OrchestrationV2Run }
  >(
    cachedHistory.map((summary) => [
      summary.runId,
      { time: timestampMs(summary.completedAt) ?? 0, telemetry: summary },
    ]),
  );
  for (const run of projection.runs) {
    if (run.status === "rolled_back") rows.delete(run.id);
    else
      rows.set(run.id, {
        time: timestampMs(run.completedAt) ?? timestampMs(run.requestedAt) ?? 0,
        telemetry: run,
      });
  }
  return [...rows.values()]
    .sort((a, b) => a.time - b.time)
    .slice(-12)
    .map(({ telemetry }) =>
      "runId" in telemetry
        ? telemetry
        : deriveRunTelemetry(projection, telemetry, nowMs, environmentId),
    );
}
