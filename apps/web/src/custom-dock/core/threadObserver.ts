import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { CustomDockThreadSnapshot, RunHistory, RunSummary, ThreadMeta } from "../host/types";
import { deriveActivitySnapshot } from "./activity";
import { derivePlanSnapshot } from "./plans";
import {
  deriveContextWindowMetrics,
  deriveRunTelemetry,
  deriveRecentRunsTelemetry,
} from "./telemetry";
import {
  collectRunTimingIntervals,
  intervalUnionMs,
  isTerminalRun,
  latestDockRun,
  mergeIntervals,
  subtractIntervals,
  subtractSegmentTtft,
  timestampMs,
  type TimeInterval,
} from "./runStructure";

type PendingWrites = {
  queued: Map<string, RunSummary>;
  written: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | null;
};
const writes = new WeakMap<RunHistory, Map<string, PendingWrites>>();

function queueSummaries(history: RunHistory, scope: ThreadMeta, summaries: readonly RunSummary[]) {
  let scopes = writes.get(history);
  if (!scopes) writes.set(history, (scopes = new Map()));
  const key = JSON.stringify([scope.environmentId, scope.threadId]);
  let state = scopes.get(key);
  if (!state) scopes.set(key, (state = { queued: new Map(), written: new Map(), timer: null }));
  for (const summary of summaries) {
    if (state.written.get(summary.runId) === JSON.stringify(summary))
      state.queued.delete(summary.runId);
    else state.queued.set(summary.runId, summary);
  }
  if (state.timer !== null || state.queued.size === 0) return;
  const pending = state;
  pending.timer = setTimeout(() => {
    pending.timer = null;
    const batch = [...pending.queued.values()];
    pending.queued.clear();
    for (const summary of batch) {
      pending.written.set(summary.runId, JSON.stringify(summary));
      const oldest = pending.written.keys().next().value;
      if (pending.written.size > 50 && oldest !== undefined) pending.written.delete(oldest);
      void history.put(scope, summary).catch(() => pending.written.delete(summary.runId));
    }
  }, 250);
}

function latestResponseTokens(projection: ThreadStructure, run: OrchestrationV2Run | null) {
  if (run === null || isTerminalRun(run) || run.activeAttemptId === null) return null;
  const attempt = projection.attempts.find(
    ({ id, runId }) => id === run.activeAttemptId && runId === run.id,
  );
  if (!attempt || attempt.status !== "running") return null;

  let latest = null;
  for (const turn of projection.providerTurns) {
    if (
      turn.runAttemptId !== attempt.id ||
      turn.providerThreadId !== attempt.providerThreadId ||
      turn.promptDropped ||
      turn.turnTokenUsage?.localCommand === true
    )
      continue;
    if (latest === null || turn.ordinal >= latest.ordinal) latest = turn;
  }
  if (latest === null || latest.status !== "running") return null;
  const report = latest.tokenUsage;
  if (report?.inputTokens === undefined || report.outputTokens === undefined) return null;
  const startedAt = timestampMs(latest.startedAt ?? run.workStartedAt ?? run.startedAt);
  const reportedAt = Date.parse(report.updatedAt);
  if (startedAt === null || !Number.isFinite(reportedAt) || reportedAt < startedAt) return null;
  return report.inputTokens + report.outputTokens;
}

export type LiveOutputProgress = {
  readonly outputTokens: number;
  readonly activeMs: number;
  readonly startedAtMs: number;
  readonly reportedAtMs: number;
  readonly settled?: boolean;
  readonly measuredDecode?: true;
};

export function deriveTurnOutputProgress(
  projection: ThreadStructure,
  run: OrchestrationV2Run | null,
): LiveOutputProgress | null {
  if (run === null) return null;
  const terminal = isTerminalRun(run);
  const startedAtMs = timestampMs(run.workStartedAt ?? run.startedAt);
  if (startedAtMs === null) return null;
  const attemptIds = new Set(
    (projection.attempts ?? [])
      .filter((attempt) => attempt.runId === run.id)
      .map((attempt) => attempt.id),
  );
  const samples: Array<{
    readonly tokens: number;
    readonly startMs: number;
    readonly endMs: number;
    readonly perResponse: boolean;
  }> = [];
  let reportedAtMs = startedAtMs;
  let measuredOutputTokens = 0;
  let measuredDecodeMs = 0;
  let measuredReportedAtMs = startedAtMs;
  for (const turn of projection.providerTurns ?? []) {
    if (
      turn.runAttemptId === null ||
      !attemptIds.has(turn.runAttemptId) ||
      turn.promptDropped === true ||
      turn.turnTokenUsage?.localCommand === true ||
      (turn.turnTokenUsage !== undefined && turn.turnTokenUsage.usageScope !== "main_agent")
    )
      continue;
    const report = turn.tokenUsage;
    const liveDecode = report?.liveDecode;
    if (
      !terminal &&
      report !== undefined &&
      liveDecode !== undefined &&
      liveDecode.outputTokens > 0 &&
      liveDecode.decodeMs > 0 &&
      (turn.status === "running" || turn.status === "completed")
    ) {
      const reportTime = Date.parse(report.updatedAt);
      if (
        Number.isFinite(reportTime) &&
        reportTime >= (timestampMs(turn.startedAt) ?? startedAtMs)
      ) {
        measuredOutputTokens += liveDecode.outputTokens;
        measuredDecodeMs += liveDecode.decodeMs;
        measuredReportedAtMs = Math.max(measuredReportedAtMs, reportTime);
        continue;
      }
    }
    const settledOutput =
      turn.turnTokenUsage?.usageStatus !== "unavailable"
        ? turn.turnTokenUsage?.outputTokens
        : undefined;
    if (settledOutput !== undefined && settledOutput > 0) {
      const turnStart = timestampMs(turn.startedAt) ?? startedAtMs;
      const completedAt =
        timestampMs(turn.completedAt ?? (terminal ? run.completedAt : null) ?? turn.startedAt) ??
        turnStart;
      samples.push({
        tokens: settledOutput,
        startMs: turnStart,
        endMs: completedAt,
        perResponse: false,
      });
      reportedAtMs = Math.max(reportedAtMs, completedAt);
      continue;
    }
    if (terminal) continue;
    if (turn.status !== "running" || report?.outputTokens === undefined || report.outputTokens <= 0)
      continue;
    const turnStartedAt = timestampMs(turn.startedAt) ?? startedAtMs;
    const reportTime = Date.parse(report.updatedAt);
    if (!Number.isFinite(reportTime) || reportTime < turnStartedAt) continue;
    samples.push({
      tokens: report.outputTokens,
      startMs: turnStartedAt,
      endMs: reportTime,
      perResponse: true,
    });
    reportedAtMs = Math.max(reportedAtMs, reportTime);
  }
  if (measuredDecodeMs > 0) {
    return {
      outputTokens: measuredOutputTokens,
      activeMs: measuredDecodeMs,
      startedAtMs,
      reportedAtMs: measuredReportedAtMs,
      measuredDecode: true,
    };
  }
  if (samples.length === 0) return null;

  const windowStart = samples.reduce((min, sample) => Math.min(min, sample.startMs), startedAtMs);
  const { blockingNonModel, effectiveNonModel, streaming, verifiedStreaming } =
    collectRunTimingIntervals({
      projection,
      runId: run.id,
      rootNodeId: run.rootNodeId,
      windowStart,
      windowEnd: reportedAtMs,
    });
  const blocking = mergeIntervals(blockingNonModel);
  const modelOutput = mergeIntervals(streaming);

  let outputTokens = 0;
  let activeMs = 0;
  for (const sample of samples) {
    outputTokens += sample.tokens;
    const window = sample.perResponse
      ? liveResponseWindow(blocking, modelOutput, sample.startMs, sample.endMs)
      : ([sample.startMs, sample.endMs] as const);
    const modelSegments = subtractIntervals([window], effectiveNonModel);
    activeMs += intervalUnionMs(subtractSegmentTtft(modelSegments, streaming, verifiedStreaming));
  }

  return outputTokens > 0
    ? { outputTokens, activeMs, startedAtMs, reportedAtMs, ...(terminal ? { settled: true } : {}) }
    : null;
}

function deriveLiveOutputProgress(
  projection: ThreadStructure,
  run: OrchestrationV2Run | null,
): LiveOutputProgress | null {
  return run === null || isTerminalRun(run) ? null : deriveTurnOutputProgress(projection, run);
}

const MIN_RESPONSE_WINDOW_MS = 200;

// Live turn.tokenUsage reports the latest single response. Its tokens were produced before the tool or wait
// that ended that response, so a report landing after a tool belongs to the response that called it unless
// the model has started again since.
function liveResponseWindow(
  blocking: ReadonlyArray<TimeInterval>,
  modelOutput: ReadonlyArray<TimeInterval>,
  turnStartMs: number,
  reportedAtMs: number,
): TimeInterval {
  const lastBlockingEnd = blocking.findLast(
    ([, end]) => end >= turnStartMs && end <= reportedAtMs,
  )?.[1];
  if (lastBlockingEnd === undefined) return [turnStartMs, reportedAtMs];
  if (
    reportedAtMs - lastBlockingEnd >= MIN_RESPONSE_WINDOW_MS &&
    modelOutput.some(([start]) => start >= lastBlockingEnd && start <= reportedAtMs)
  ) {
    return [lastBlockingEnd, reportedAtMs];
  }
  const leadingToolStart = blocking.findLast(([start]) => start <= reportedAtMs)?.[0];
  if (leadingToolStart === undefined) return [turnStartMs, reportedAtMs];
  const previousEnd = blocking.findLast(([, end]) => end <= leadingToolStart)?.[1];
  return [
    previousEnd === undefined ? turnStartMs : Math.max(turnStartMs, previousEnd),
    leadingToolStart,
  ];
}

export function deriveDockSnapshot(
  projection: ThreadStructure,
  scope: ThreadMeta,
  nowMs: number,
  cached: readonly RunSummary[],
) {
  const recentRuns = deriveRecentRunsTelemetry(projection, cached, nowMs, scope.environmentId);
  const run = latestDockRun(projection);
  return {
    threadMeta: scope,
    contextWindow: deriveContextWindowMetrics(projection),
    currentRun: run
      ? (recentRuns.find(({ runId }) => runId === run.id) ??
        deriveRunTelemetry(projection, run, nowMs, scope.environmentId))
      : null,
    latestResponseTokens: latestResponseTokens(projection, run),
    liveOutputProgress: deriveLiveOutputProgress(projection, run),
    recentRuns,
    plans: derivePlanSnapshot(projection, nowMs),
    activity: deriveActivitySnapshot(projection, nowMs),
  } satisfies CustomDockThreadSnapshot & {
    latestResponseTokens: number | null;
    liveOutputProgress: LiveOutputProgress | null;
  };
}

export function rememberDockRuns(
  history: RunHistory,
  scope: ThreadMeta,
  runs: ThreadStructure["runs"],
  recentRuns: CustomDockThreadSnapshot["recentRuns"],
) {
  const finished = new Map(
    runs
      .filter(
        (run) => isTerminalRun(run) && run.status !== "rolled_back" && run.completedAt !== null,
      )
      .map((run) => [run.id, run.completedAt]),
  );
  queueSummaries(
    history,
    scope,
    recentRuns.flatMap((telemetry) => {
      const completedAt = finished.get(telemetry.runId);
      return telemetry.status === "complete" && completedAt
        ? [
            {
              ...telemetry,
              status: "complete" as const,
              completedAt: DateTime.formatIso(completedAt),
            },
          ]
        : [];
    }),
  );
}
