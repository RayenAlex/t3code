import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { msg, type M } from "gt-i18n";

import { latestResponseTokens } from "./outputProgress.ts";
import { isTerminalRun, latestDockRun, timestampMs } from "./runStructure.ts";
import {
  deriveRunStreamingState,
  deriveSessionRunOutputRate,
  type SessionOutputRate,
  type SessionTaskSnapshot,
} from "./sessionSnapshot.ts";
import { deriveContextWindowMetrics, deriveRunTelemetry } from "./telemetry.ts";
import { TASK_PLAN_DASH } from "./timing.ts";
import type { ContextWindowMetrics } from "./types.ts";

const RATE = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const COUNT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export type OutputRateMetric = {
  readonly text: string;
  readonly estimated: boolean;
  readonly value: number;
};

export type OutputRateDetails = {
  readonly title: string;
  readonly isLive: boolean;
  readonly isStreaming: boolean;
  readonly isSettled: boolean;
  readonly modelOutputTitle: string;
  readonly modelOutput: OutputRateMetric | null;
  readonly modelOutputCaption: string;
  readonly turnAvgTitle: string;
  readonly turnAvg: OutputRateMetric | null;
  readonly turnAvgCaption: string;
  readonly explanation: string;
  readonly tokensTitle: string;
  /** The whole run's tokens, shown only once every model turn has settled in full. */
  readonly tokensText: string | null;
  readonly cacheTitle: string;
  /** The cache hit share, from the same complete ledger as the token total. */
  readonly cacheText: string | null;
  readonly latestResponseTitle: string;
  /** What the run's latest running response reports so far; null once the run settles. */
  readonly latestResponseText: string | null;
  readonly contextTitle: string;
  readonly context: {
    readonly text: string;
    readonly usedPercent: number | null;
  } | null;
  /** Why a metric is missing: the run has not settled, settled only partly, or reported no usage. */
  readonly missingText: string | null;
};

function rateText(rate: number, estimated: boolean, m: M): OutputRateMetric {
  const value = m(msg`${{ value: RATE.format(rate) }} tok/s`);
  return { text: estimated ? `~${value}` : value, estimated, value: rate };
}

/** Whether the selected run is actively streaming tokens right now (same gate as view-model pills). */
export function isRunStreamingOutput(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run | null,
  nowMs: number,
  outputRate?: SessionOutputRate | null,
  environmentId?: string,
): boolean {
  const resolved =
    outputRate !== undefined
      ? outputRate
      : deriveSessionRunOutputRate(projection, run, nowMs, environmentId);
  return deriveRunStreamingState({ projection, run, nowMs, outputRate: resolved });
}

// Whole tenths of a percent without a trailing zero, so 0.62 reads 62% and 0.416 reads 41.6%.
export function formatOutputRatePercent(fraction: number): string {
  return `${Math.round(fraction * 1000) / 10}%`;
}

export function outputRateTitle(m: M): string {
  return m(msg`Output rate`);
}

/** One run's rate as a headline; null until a rate exists, never a stand-in zero. */
export function sessionOutputRateText(rate: SessionOutputRate | null, m: M): string | null {
  return rate === null ? null : rateText(rate.rate, rate.estimated, m).text;
}

/** The latest run's headline, for the strip. */
export function outputRateText(snapshot: SessionTaskSnapshot, m: M): string | null {
  return sessionOutputRateText(snapshot.outputRate, m);
}

/** What stands in for a metric without a sample: why it is missing, else a dash. */
export function outputRateBlankText(missingText: string | null): string {
  return missingText ?? TASK_PLAN_DASH;
}

// A plan from an earlier run reads the window as that run's own provider turns last reported it;
// the current window belongs to whichever run is latest.
function runContextWindow(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
  isLatest: boolean,
): ContextWindowMetrics | null {
  if (isLatest) return deriveContextWindowMetrics(projection);
  const attemptIds = new Set(
    (projection.attempts ?? [])
      .filter((attempt) => attempt.runId === run.id)
      .map((attempt) => attempt.id),
  );
  let latestMs = -1;
  let usage: { usedTokens: number; maxTokens: number | null } | null = null;
  for (const turn of projection.providerTurns ?? []) {
    if (turn.runAttemptId === null || !attemptIds.has(turn.runAttemptId)) continue;
    if (turn.tokenUsage === undefined) continue;
    const at = timestampMs(turn.tokenUsage.updatedAt);
    if (at === null || at < latestMs) continue;
    latestMs = at;
    usage = {
      usedTokens: turn.tokenUsage.usedTokens,
      maxTokens: turn.tokenUsage.maxTokens ?? null,
    };
  }
  if (usage === null) return null;
  const maxTokens = usage.maxTokens !== null && usage.maxTokens > 0 ? usage.maxTokens : null;
  return {
    usedTokens: usage.usedTokens,
    maxTokens,
    usedPercentage: maxTokens === null ? null : Math.min(100, (usage.usedTokens / maxTokens) * 100),
    remainingTokens: maxTokens === null ? null : Math.max(0, maxTokens - usage.usedTokens),
    autoCompactThreshold: null,
  };
}

/** One run's rates and usage, for the sheet that opens from its plan or from the strip. */
export function buildOutputRateDetails(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly runId: RunId;
  readonly nowMs: number;
  readonly environmentId?: string;
  readonly m: M;
}): OutputRateDetails {
  const { projection, runId, nowMs, environmentId, m } = input;
  const latest = latestDockRun(projection);
  const run =
    latest?.id === runId
      ? latest
      : ((projection.runs ?? []).find((candidate) => candidate.id === runId) ?? null);
  const telemetry =
    run === null ? null : deriveRunTelemetry(projection, run, nowMs, environmentId ?? "");
  const terminal = run !== null && isTerminalRun(run);
  const outputRate = deriveSessionRunOutputRate(projection, run, nowMs, environmentId);
  const modelOutput =
    outputRate === null ? null : rateText(outputRate.rate, outputRate.estimated, m);
  // Totals and shares come from a ledger every model turn settled in full; a partial one is
  // labeled as such instead of passing its sum off as the run's whole usage.
  const usage = telemetry?.status === "complete" ? telemetry.tokenUsage : null;
  const context = run === null ? null : runContextWindow(projection, run, latest?.id === run.id);
  const missingText =
    telemetry === null
      ? null
      : telemetry.status === "pending"
        ? m(msg`Pending settlement`)
        : telemetry.status === "unavailable"
          ? m(msg`Usage unavailable`)
          : telemetry.status === "partial"
            ? m(msg`Partially settled`)
            : null;
  const latestResponse = run === null ? null : latestResponseTokens(projection, run);
  const isStreaming = deriveRunStreamingState({ projection, run, nowMs, outputRate });
  return {
    title: outputRateTitle(m),
    isLive: isStreaming,
    isStreaming,
    isSettled: run !== null && terminal,
    modelOutputTitle: m(msg`Model Output TPS`),
    modelOutput,
    modelOutputCaption: isStreaming
      ? m(msg`Live model output speed (excludes tools & waits)`)
      : m(msg`Decode time (excludes tools, waits & TTFT)`),
    turnAvgTitle: m(msg`Turn Avg TPS`),
    turnAvg:
      telemetry?.turnAvgOutputTps == null || (!terminal && outputRate === null)
        ? null
        : rateText(telemetry.turnAvgOutputTps, !terminal || telemetry.tpsEstimated === true, m),
    turnAvgCaption: m(msg`Excludes tools & waits (includes TTFT)`),
    explanation: m(
      msg`Model Output TPS excludes tool execution, subagents, user waits, and first-token wait (TTFT); Turn Avg TPS excludes tools and waits while keeping first-token wait.`,
    ),
    tokensTitle: m(msg`Run tokens`),
    tokensText:
      usage?.inputTokens == null || usage.outputTokens == null
        ? null
        : m(msg`${{ value: COUNT.format(usage.inputTokens + usage.outputTokens) }} tokens`),
    cacheTitle: m(msg`Cache hit rate`),
    cacheText:
      telemetry === null || usage === null || telemetry.cacheHitRate === null
        ? null
        : formatOutputRatePercent(telemetry.cacheHitRate),
    latestResponseTitle: m(msg`Latest response`),
    latestResponseText:
      latestResponse === null ? null : m(msg`${{ value: COUNT.format(latestResponse) }} tokens`),
    contextTitle: m(msg`Context window`),
    context:
      context === null
        ? null
        : {
            text:
              (context.maxTokens === null
                ? COUNT.format(context.usedTokens)
                : m(
                    msg`${{ used: COUNT.format(context.usedTokens) }} / ${{ max: COUNT.format(context.maxTokens) }}`,
                  )) +
              (context.usedPercentage === null
                ? ""
                : ` · ${formatOutputRatePercent(context.usedPercentage / 100)}`),
            usedPercent: context.usedPercentage,
          },
    missingText,
  };
}
