import type { ThreadStructure, ThreadStructureTurnItem } from "../state/models.ts";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export function timestampMs(
  value: DateTime.Utc | string | number | null | undefined,
): number | null {
  if (value == null) return null;
  const ms =
    typeof value === "string"
      ? Date.parse(value)
      : typeof value === "number"
        ? value
        : DateTime.toEpochMillis(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isTerminalRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    run.status === "cancelled" ||
    run.status === "rolled_back"
  );
}

export function latestDockRun(projection: ThreadStructure): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  let active: OrchestrationV2Run | null = null;
  for (const run of projection.runs) {
    if (run.status === "rolled_back") continue;
    if (!latest || run.ordinal >= latest.ordinal) latest = run;
    if (
      !isTerminalRun(run) &&
      (run.status !== "queued" || run.startedAt !== null) &&
      (!active || run.ordinal >= active.ordinal)
    )
      active = run;
  }
  return active ?? latest;
}

export function isHumanRequest(request: OrchestrationV2RuntimeRequest): boolean {
  return request.kind !== "dynamic_tool_call" && request.kind !== "auth_refresh";
}

export function isToolItem(item: ThreadStructureTurnItem): boolean {
  return (
    item.type === "command_execution" ||
    item.type === "file_change" ||
    item.type === "file_search" ||
    item.type === "web_search" ||
    item.type === "dynamic_tool"
  );
}

function isBlockingToolItem(item: ThreadStructureTurnItem): boolean {
  return (
    isToolItem(item) &&
    !item.toolNonExecutionKind &&
    !(item.type === "command_execution" && item.monitor === true)
  );
}

export function estimateTextTokens(text: string): number {
  let cjk = 0;
  let alnumSpace = 0;
  let symbols = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 32
    ) {
      alnumSpace += 1;
    } else {
      symbols += 1;
    }
  }
  return cjk / 1.5 + alnumSpace / 4 + symbols / 1.6;
}

function estimateSerializedTokens(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return estimateTextTokens(value);
  try {
    return estimateTextTokens(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export function estimateToolCallInputTokens(item: ThreadStructureTurnItem): number {
  if (item.toolNonExecutionKind) return 0;
  const envelope = 16;
  switch (item.type) {
    case "command_execution":
      return envelope + estimateTextTokens(item.input);
    case "file_change": {
      let total = envelope + estimateTextTokens(item.fileName);
      if (item.oldStr !== undefined || item.newStr !== undefined) {
        total += estimateTextTokens(item.oldStr ?? "") + estimateTextTokens(item.newStr ?? "");
      } else if (item.diffStr !== undefined) {
        total += estimateTextTokens(item.diffStr);
      }
      if (item.changes !== undefined && item.changes.length > 0) {
        total += estimateSerializedTokens(item.changes);
      }
      return total;
    }
    case "dynamic_tool":
      return (
        envelope + estimateTextTokens(item.toolName ?? "") + estimateSerializedTokens(item.input)
      );
    case "file_search":
      return envelope + estimateTextTokens(item.pattern ?? "");
    case "web_search":
      return (
        envelope +
        (item.patterns ?? []).reduce((sum, pattern) => sum + estimateTextTokens(pattern), 0)
      );
    case "todo_list":
      return (
        envelope + estimateSerializedTokens(item.steps) + estimateTextTokens(item.explanation ?? "")
      );
    case "user_input_request":
      return envelope + estimateSerializedTokens(item.questions);
    default:
      return 0;
  }
}

function isModelOutputItem<T extends { readonly type: string }>(
  item: T,
): item is Extract<T, { readonly type: "assistant_message" | "reasoning" | "proposed_plan" }> {
  return (
    item.type === "assistant_message" || item.type === "reasoning" || item.type === "proposed_plan"
  );
}

export type TimeInterval = readonly [start: number, end: number];
export type ObservedStreamSpan = {
  readonly start: number;
  readonly end: number;
  readonly tokens: number;
};

const MAX_OBSERVED_STREAM_SPANS = 64;
const observedStreamSpans = new Map<string, ObservedStreamSpan>();

export function recordObservedStreamSpan(key: string, span: ObservedStreamSpan) {
  if (!observedStreamSpans.has(key) && observedStreamSpans.size >= MAX_OBSERVED_STREAM_SPANS) {
    const oldest = observedStreamSpans.keys().next().value;
    if (oldest !== undefined) observedStreamSpans.delete(oldest);
  }
  observedStreamSpans.set(key, span);
}

export function getObservedStreamSpan(key: string): ObservedStreamSpan | null {
  return observedStreamSpans.get(key) ?? null;
}

export function mergeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  const valid = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  const merged: TimeInterval[] = [];
  for (const [start, end] of valid) {
    const previous = merged.at(-1);
    if (previous !== undefined && start <= previous[1]) {
      merged[merged.length - 1] = [previous[0], Math.max(previous[1], end)];
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function intervalUnionMs(intervals: readonly TimeInterval[]): number {
  let total = 0;
  for (const [start, end] of mergeIntervals(intervals)) {
    total += end - start;
  }
  return total;
}

const TTFT_MIN_DECODE_MS = 500;
const SILENT_SEGMENT_MAX_TTFT_RATIO = 0.85;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function subtractSegmentTtft(
  segments: ReadonlyArray<TimeInterval>,
  modelOutput: ReadonlyArray<TimeInterval>,
  verifiedOutput: ReadonlyArray<TimeInterval> = [],
): TimeInterval[] {
  const observedTtfts: number[] = [];
  const classified = segments.map(([segStart, segEnd]) => {
    const hasVerifiedEarlierOverlap = verifiedOutput.some(
      ([outStart, outEnd]) => outStart < segStart && outEnd > segStart,
    );
    let firstStartInSeg: number | null = null;
    let hasEarlierOverlap = hasVerifiedEarlierOverlap;
    if (!hasVerifiedEarlierOverlap) {
      for (const [outStart, outEnd] of modelOutput) {
        if (outEnd <= segStart || outStart >= segEnd) continue;
        if (outStart >= segStart) {
          if (firstStartInSeg === null || outStart < firstStartInSeg) {
            firstStartInSeg = outStart;
          }
        } else {
          hasEarlierOverlap = true;
        }
      }
      if (firstStartInSeg !== null && firstStartInSeg > segStart) {
        observedTtfts.push(firstStartInSeg - segStart);
      }
    }
    return {
      segStart,
      segEnd,
      firstStartInSeg,
      hasEarlierOverlap,
      hasVerifiedEarlierOverlap,
    };
  });

  const inferredTtft = observedTtfts.length > 0 ? median(observedTtfts) : null;
  const singleSegment = segments.length === 1;
  const trimmed: TimeInterval[] = [];

  for (const {
    segStart,
    segEnd,
    firstStartInSeg,
    hasEarlierOverlap,
    hasVerifiedEarlierOverlap,
  } of classified) {
    if (hasVerifiedEarlierOverlap) {
      trimmed.push([segStart, segEnd]);
      continue;
    }
    if (firstStartInSeg !== null) {
      const decodeMs = segEnd - firstStartInSeg;
      if (singleSegment && decodeMs < TTFT_MIN_DECODE_MS) {
        trimmed.push([segStart, segEnd]);
      } else if (decodeMs > 0) {
        trimmed.push([firstStartInSeg, segEnd]);
      }
      continue;
    }
    if (hasEarlierOverlap || inferredTtft === null) {
      trimmed.push([segStart, segEnd]);
      continue;
    }
    const segDur = segEnd - segStart;
    if (segDur < TTFT_MIN_DECODE_MS) {
      continue;
    }
    const trimMs = Math.min(inferredTtft, segDur * SILENT_SEGMENT_MAX_TTFT_RATIO);
    if (segEnd > segStart + trimMs) {
      trimmed.push([segStart + trimMs, segEnd]);
    }
  }

  return trimmed;
}

export function subtractIntervals(
  base: readonly TimeInterval[],
  excluded: readonly TimeInterval[],
): TimeInterval[] {
  const mergedBase = mergeIntervals(base);
  const mergedExcluded = mergeIntervals(excluded);
  if (mergedBase.length === 0 || mergedExcluded.length === 0) return mergedBase;
  const result: TimeInterval[] = [];
  let j = 0;
  for (const [baseStart, baseEnd] of mergedBase) {
    let cursor = baseStart;
    while (j < mergedExcluded.length && mergedExcluded[j]![1] <= baseStart) {
      j += 1;
    }
    let k = j;
    while (k < mergedExcluded.length && mergedExcluded[k]![0] < baseEnd) {
      const [exStart, exEnd] = mergedExcluded[k]!;
      if (exStart > cursor) {
        result.push([cursor, Math.min(exStart, baseEnd)]);
      }
      cursor = Math.max(cursor, exEnd);
      if (cursor >= baseEnd) break;
      k += 1;
    }
    if (cursor < baseEnd) {
      result.push([cursor, baseEnd]);
    }
  }
  return result;
}

export type RunRequestScope = (request: OrchestrationV2RuntimeRequest) => boolean;

/**
 * Which runtime requests are a run's own: one that names the run's node, or a provider turn one of
 * its attempts made, and that arose once the run's work had begun. A request an earlier run left
 * pending therefore never reads as this run waiting on someone.
 */
export function runRequestScope(input: {
  readonly projection: Pick<ThreadStructure, "attempts" | "nodes" | "providerTurns">;
  readonly run: Pick<OrchestrationV2Run, "id" | "rootNodeId"> &
    Partial<Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">>;
  readonly startedAtMs?: number | null;
}): RunRequestScope {
  const { projection, run } = input;
  const attempts = (projection.attempts ?? []).filter((attempt) => attempt.runId === run.id);
  const attemptIds = new Set(attempts.map((attempt) => attempt.id));
  const turnIds = new Set<string>();
  const otherRunTurnIds = new Set<string>();
  for (const turn of projection.providerTurns ?? []) {
    if (turn.runAttemptId === null) continue;
    if (attemptIds.has(turn.runAttemptId)) turnIds.add(turn.id);
    else otherRunTurnIds.add(turn.id);
  }
  const nodeIds = new Set(attempts.map((attempt) => attempt.rootNodeId));
  if (run.rootNodeId != null) nodeIds.add(run.rootNodeId);
  for (const node of projection.nodes ?? []) if (node.runId === run.id) nodeIds.add(node.id);
  const boundaryMs = input.startedAtMs ?? timestampMs(run.workStartedAt ?? run.startedAt);
  return (request) => {
    const requestedAtMs = timestampMs(request.createdAt);
    if (boundaryMs !== null && requestedAtMs !== null && requestedAtMs < boundaryMs) return false;
    return request.providerTurnId != null
      ? turnIds.has(request.providerTurnId) ||
          (!otherRunTurnIds.has(request.providerTurnId) && nodeIds.has(request.nodeId))
      : nodeIds.has(request.nodeId);
  };
}

export function collectRunTimingIntervals(input: {
  readonly projection: Pick<
    ThreadStructure,
    "attempts" | "nodes" | "providerTurns" | "runtimeRequests" | "turnItems"
  >;
  readonly runId: OrchestrationV2Run["id"];
  readonly rootNodeId: OrchestrationV2Run["rootNodeId"];
  readonly windowStart?: number | null;
  readonly windowEnd: number | null;
  /** Requests older than this belong to an earlier run; omitted, every request the nodes match counts. */
  readonly runStartedAtMs?: number | null;
}): {
  readonly waits: TimeInterval[];
  readonly hasPendingWait: boolean;
  readonly tools: TimeInterval[];
  readonly blockingToolAndWait: TimeInterval[];
  readonly blockingNonModel: TimeInterval[];
  readonly streaming: TimeInterval[];
  readonly verifiedStreaming: TimeInterval[];
  readonly effectiveNonModel: TimeInterval[];
} {
  const { projection, runId, rootNodeId, windowStart = null, windowEnd } = input;
  const waits: TimeInterval[] = [];
  const tools: TimeInterval[] = [];
  const blockingToolAndWait: TimeInterval[] = [];
  const subagents: TimeInterval[] = [];
  const blockingNonModel: TimeInterval[] = [];
  const streaming: TimeInterval[] = [];
  const verifiedStreaming: TimeInterval[] = [];
  const trustedSubagentStreaming: TimeInterval[] = [];
  let hasPendingWait = false;

  if (windowStart != null && windowEnd != null && windowEnd <= windowStart) {
    return {
      waits,
      hasPendingWait,
      tools,
      blockingToolAndWait,
      blockingNonModel,
      streaming,
      verifiedStreaming,
      effectiveNonModel: [],
    };
  }

  const ownsRequest = runRequestScope({
    projection,
    run: { id: runId, rootNodeId },
    startedAtMs: input.runStartedAtMs === undefined ? null : input.runStartedAtMs,
  });

  function pushClipped(target: TimeInterval[], from: number | null, to: number | null) {
    if (from == null || to == null) return;
    const start = windowStart == null ? from : Math.max(from, windowStart);
    const finish = windowEnd == null ? to : Math.min(to, windowEnd);
    if (finish > start) target.push([start, finish]);
  }

  for (const request of projection.runtimeRequests ?? []) {
    if (ownsRequest(request) && isHumanRequest(request)) {
      if (request.status === "pending") hasPendingWait = true;
      const from = timestampMs(request.createdAt);
      const to =
        timestampMs(request.resolvedAt) ?? (request.status === "pending" ? windowEnd : null);
      pushClipped(waits, from, to);
      pushClipped(blockingToolAndWait, from, to);
      pushClipped(blockingNonModel, from, to);
    }
  }

  for (const item of projection.turnItems ?? []) {
    if (item.runId !== runId) continue;
    if (isToolItem(item) && !item.toolNonExecutionKind) {
      const from = timestampMs(item.startedAt);
      const to =
        timestampMs(item.completedAt) ??
        (item.status === "running" || item.status === "waiting" ? windowEnd : null);
      pushClipped(tools, from, to);
      if (isBlockingToolItem(item)) {
        pushClipped(blockingToolAndWait, from, to);
        pushClipped(blockingNonModel, from, to);
      }
      continue;
    }
    if (item.type === "subagent") {
      const from = timestampMs(item.startedAt);
      const to =
        timestampMs(item.completedAt) ??
        (item.status === "pending" || item.status === "running" || item.status === "waiting"
          ? windowEnd
          : null);
      pushClipped(subagents, from, to);
      pushClipped(blockingNonModel, from, to);
      continue;
    }
    if (isModelOutputItem(item)) {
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
      const from = timing?.firstDeltaAtMs ?? timestampMs(item.startedAt);
      const updated = "updatedAt" in item ? timestampMs(item.updatedAt) : null;
      const active = item.streaming || item.status === "running";
      const to =
        timing !== undefined
          ? timing.lastDeltaAtMs
          : active
            ? (updated ?? timestampMs(item.completedAt) ?? windowEnd)
            : (timestampMs(item.completedAt) ?? updated);
      pushClipped(streaming, from, to);
      if (timing !== undefined) {
        pushClipped(verifiedStreaming, timing.firstDeltaAtMs, timing.lastDeltaAtMs);
        pushClipped(trustedSubagentStreaming, timing.firstDeltaAtMs, timing.lastDeltaAtMs);
      } else if (item.streaming && updated !== null) {
        pushClipped(trustedSubagentStreaming, from, updated);
      }
    }
  }

  const effectiveNonModel = mergeIntervals([
    ...subtractIntervals(blockingToolAndWait, verifiedStreaming),
    ...subtractIntervals(subagents, trustedSubagentStreaming),
  ]);
  return {
    waits: mergeIntervals(waits),
    hasPendingWait,
    tools,
    blockingToolAndWait,
    blockingNonModel,
    streaming,
    verifiedStreaming,
    effectiveNonModel,
  };
}
