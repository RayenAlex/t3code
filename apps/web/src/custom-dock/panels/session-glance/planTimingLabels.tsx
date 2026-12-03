import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../components/ui/tooltip";
import { tickTextContent } from "../../../lib/tickTextContent";
import type en from "../../copy/en.json";
import type { LiveActivityAction } from "../../core/activity";
import { estimatePlanTiming } from "../../core/plans";
import { useDockCopy, useDockRuntime, type DockSnapshot } from "../../host/panelContext";
import type { PlanStep } from "../../host/types";

// oxlint-disable-next-line t3code/no-em-dash-copy -- the telemetry contract uses this glyph for a missing metric, not punctuation in copy
export const DASH = "\u2014";
const NUMBER = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
export const COMPACT = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});
const PERCENT = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const PHASE = {
  needs_you: "bg-warning-foreground",
  error: "bg-destructive-foreground",
  stuck: "bg-warning-foreground",
  working: "bg-info-foreground",
  background: "bg-guest-foreground",
  done: "bg-success-foreground",
  idle: "bg-muted-foreground",
};

export function number(value: number | null | undefined) {
  return value == null ? DASH : NUMBER.format(value);
}

export function percent(value: number | null | undefined) {
  return value == null ? DASH : PERCENT.format(value);
}

export function stepProgressPercent(step: PlanStep) {
  if (step.stage === "Done") return 100;
  return step.stage === "Now" ? Math.min(99, Math.max(0, step.progressPercent)) : 0;
}

export function measuredStepTime(
  elapsedMs: number,
  copy: typeof en,
  messages: ReturnType<typeof useMessages>,
) {
  return elapsedMs > 0 && elapsedMs < 1000
    ? copy.taskSeconds.replace("{count}", number(elapsedMs / 1000))
    : formatWorkingDurationLabel(elapsedMs, messages);
}

export function formatLiveAction(
  action: LiveActivityAction | null,
  copy: ReturnType<typeof useDockCopy>,
): string | null {
  if (action === null) return null;
  switch (action.kind) {
    case "needs_you":
      return copy.needs_you;
    case "queued":
      return copy.actionQueued;
    case "starting":
      return copy.actionStarting;
    case "thinking":
      return copy.actionThinking;
    case "replying":
      return copy.actionReplying;
    case "command":
      return action.detail
        ? copy.actionCommand.replace("{detail}", action.detail)
        : copy.actionCommandBare;
    case "file_change":
      return action.detail
        ? copy.actionFileChange.replace("{detail}", action.detail)
        : copy.actionFileChangeBare;
    case "search":
      return action.detail
        ? copy.actionSearch.replace("{detail}", action.detail)
        : copy.actionSearchBare;
    case "tool":
      return action.detail
        ? copy.actionTool.replace("{detail}", action.detail)
        : copy.actionToolBare;
    case "subagent":
      return action.detail
        ? copy.actionSubagent.replace("{detail}", action.detail)
        : copy.actionSubagentBare;
  }
}

export type ReadPlanTiming = (nowMs: number) => {
  readonly serverNowMs: number;
  readonly timing: ReturnType<typeof estimatePlanTiming>;
};

/**
 * Memoizes `estimatePlanTiming` once per 1-second tick across a parent's ETA,
 * active-step, and pending-step DOM labels so N steps cost O(1) calls/s.
 */
export function createPlanTimingReader(input: {
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly environmentId: EnvironmentId | undefined;
}): ReadPlanTiming {
  let cachedBucket = -1;
  let cachedResult: ReturnType<ReadPlanTiming> | null = null;
  return (nowMs: number) => {
    const bucket = Math.floor(nowMs / 1000);
    if (cachedResult !== null && cachedBucket === bucket) {
      return cachedResult;
    }
    const serverNowMs =
      input.environmentId === undefined ? nowMs : toServerClock(input.environmentId, nowMs);
    cachedBucket = bucket;
    cachedResult = {
      serverNowMs,
      timing: estimatePlanTiming({
        steps: input.steps,
        runStartedAtMs: input.runStartedAtMs,
        nowMs: serverNowMs,
        paused: input.paused,
      }),
    };
    return cachedResult;
  };
}

export function ClockLabel({
  elapsedMs,
  startedAtMs,
  environmentId,
  stopwatch = false,
}: {
  readonly elapsedMs: number;
  readonly startedAtMs: number | null;
  readonly environmentId?: EnvironmentId;
  readonly stopwatch?: boolean;
}) {
  const messages = useMessages();
  const formatDuration = (durationMs: number) => {
    if (!stopwatch) return formatWorkingDurationLabel(durationMs, messages);
    const seconds = Math.floor(Math.max(0, durationMs) / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  return (
    <span
      className="tabular-nums"
      ref={tickTextContent(
        (now) =>
          formatDuration(
            startedAtMs === null
              ? elapsedMs
              : Math.max(
                  0,
                  (environmentId === undefined ? now : toServerClock(environmentId, now)) -
                    startedAtMs,
                ),
          ),
        startedAtMs !== null,
      )}
    >
      {formatDuration(elapsedMs)}
    </span>
  );
}

export function FooterMetric({
  separated,
  children,
}: {
  readonly separated?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {separated && (
        <span aria-hidden="true" className="opacity-55">
          ·
        </span>
      )}
      <span className="truncate">{children}</span>
    </span>
  );
}

export function Card({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-2.5 rounded-xl border border-border bg-card p-3">
      <h3 className="text-xs font-semibold">{title}</h3>
      {children}
    </section>
  );
}

export function Measure({
  name,
  children,
}: {
  readonly name: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3">
      <dt className="text-xs text-muted-foreground">{name}</dt>
      <dd className="shrink-0 text-right font-mono text-xs font-medium tabular-nums">{children}</dd>
    </div>
  );
}

export function Phase({ phase }: { readonly phase: DockSnapshot["activity"]["phase"] }) {
  const copy = useDockCopy();
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-medium">
      <span className={`size-1.5 rounded-full ${PHASE[phase]}`} />
      {copy[phase]}
    </span>
  );
}

function LiveEtaLabel({
  steps,
  fallbackEtaMs,
  runStartedAtMs,
  paused,
  readPlanTiming,
}: {
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly fallbackEtaMs: number | null;
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly readPlanTiming: ReadPlanTiming;
}) {
  const messages = useMessages();
  const formatEta = (etaMs: number | null) =>
    etaMs === null ? DASH : formatWorkingDurationLabel(etaMs, messages);
  const isLive = runStartedAtMs !== null && !paused && steps.some((step) => step.stage === "Now");
  return (
    <span
      className="tabular-nums"
      ref={tickTextContent((nowMs) => {
        const { timing } = readPlanTiming(nowMs);
        return formatEta(timing.referenceEtaMs ?? fallbackEtaMs);
      }, isLive)}
    >
      {formatEta(fallbackEtaMs)}
    </span>
  );
}

export function PlanProgressBar({
  snapshot,
  readPlanTiming,
}: {
  readonly snapshot: DockSnapshot;
  readonly readPlanTiming: ReadPlanTiming;
}) {
  const copy = useDockCopy();
  const messages = useMessages();
  const { runStartedAtMs } = useDockRuntime();
  const { steps, overallPercent, referenceEtaMs } = snapshot.plans;
  const paused = snapshot.activity.phase === "needs_you";
  const done = steps.filter((step) => step.stage === "Done").length;
  const total = steps.length;
  if (total === 0) return null;
  const isComplete = done === total;
  const pct = isComplete ? 100 : Math.min(99, Math.max(0, overallPercent));
  return (
    <div className="space-y-1">
      <Tooltip<string>>
        {({ payload }) => (
          <>
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-label={`${done}/${total}`}
              className="flex h-1 w-full"
              style={{ columnGap: `min(var(--spacing), ${25 / total}%)` }}
            >
              {steps.map((step) => {
                const isDone = step.stage === "Done";
                const waiting = paused && step.stage === "Now";
                const status = waiting ? copy.needs_you : copy[step.stage];
                const timing = isDone ? step.durationMs : step.estimatedDurationMs;
                const timeLabel =
                  timing === null
                    ? null
                    : isDone
                      ? measuredStepTime(timing, copy, messages)
                      : `~${formatWorkingDurationLabel(timing, messages)}`;
                const fill = isDone
                  ? "bg-success-foreground"
                  : waiting
                    ? "bg-warning-foreground"
                    : "bg-info-foreground";
                return (
                  <TooltipTrigger
                    key={step.id}
                    render={<div data-plan-segment={step.id} />}
                    payload={`${step.label} · ${status}${timeLabel === null ? "" : ` · ${timeLabel}`}`}
                    className={`min-w-0 basis-0 overflow-hidden rounded-full ${waiting ? "bg-warning-foreground/20" : "bg-muted-foreground/20"}`}
                    style={{ flexGrow: step.weight > 0 ? step.weight : 1 }}
                  >
                    {step.stage !== "Next" && (
                      <div
                        className={`h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none ${fill}`}
                        style={{ width: `${stepProgressPercent(step)}%` }}
                      />
                    )}
                  </TooltipTrigger>
                );
              })}
            </div>
            <TooltipPopup role="tooltip">{payload}</TooltipPopup>
          </>
        )}
      </Tooltip>
      <div className="flex items-baseline justify-between gap-2 text-2xs text-muted-foreground">
        <span className={paused ? "text-warning-foreground" : undefined}>
          {paused ? (
            copy.taskEtaPaused
          ) : isComplete ? (
            copy.taskNoRemaining
          ) : referenceEtaMs !== null ? (
            <span aria-description={copy.etaHelp}>
              {copy.eta}: ~
              <LiveEtaLabel
                steps={steps}
                fallbackEtaMs={referenceEtaMs}
                runStartedAtMs={runStartedAtMs}
                paused={paused}
                readPlanTiming={readPlanTiming}
              />
            </span>
          ) : null}
        </span>
        <span className="shrink-0 font-mono font-semibold text-foreground tabular-nums">
          {pct}%
        </span>
      </div>
    </div>
  );
}

export function ActiveStepDurationLabel({
  step,
  runStartedAtMs,
  paused,
  readPlanTiming,
}: {
  readonly step: PlanStep;
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly readPlanTiming: ReadPlanTiming;
}) {
  const messages = useMessages();
  const rawAnchor = step.durationAnchorAt === null ? null : Date.parse(step.durationAnchorAt);
  const anchorMs = rawAnchor !== null && Number.isFinite(rawAnchor) ? rawAnchor : null;
  const isLive = runStartedAtMs !== null && !paused && anchorMs !== null;
  const formatBadge = (elapsedMs: number, estimatedMs: number | null) => {
    const elapsedText = formatWorkingDurationLabel(elapsedMs, messages);
    return estimatedMs !== null && estimatedMs > 0
      ? `${elapsedText} / ~${formatWorkingDurationLabel(estimatedMs, messages)}`
      : elapsedText;
  };
  return (
    <span
      className="tabular-nums"
      ref={tickTextContent((nowMs) => {
        const { serverNowMs, timing } = readPlanTiming(nowMs);
        const elapsedMs = isLive
          ? Math.max(0, serverNowMs - anchorMs)
          : (step.activeElapsedMs ?? 0);
        const estimatedMs = timing.stepEstimatedMs.get(step.id) ?? step.estimatedDurationMs;
        return formatBadge(elapsedMs, estimatedMs);
      }, isLive)}
    >
      {formatBadge(step.activeElapsedMs ?? 0, step.estimatedDurationMs)}
    </span>
  );
}

export function PendingStepEstimateLabel({
  step,
  steps,
  runStartedAtMs,
  paused,
  readPlanTiming,
  fallback,
}: {
  readonly step: PlanStep;
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly readPlanTiming: ReadPlanTiming;
  readonly fallback: string;
}) {
  const messages = useMessages();
  const formatEst = (estimatedMs: number | null) =>
    estimatedMs !== null && estimatedMs > 0
      ? `~${formatWorkingDurationLabel(estimatedMs, messages)}`
      : fallback;
  const isLive =
    runStartedAtMs !== null && !paused && steps.some((candidate) => candidate.stage === "Now");
  return (
    <span
      className="tabular-nums"
      ref={tickTextContent((nowMs) => {
        const { timing } = readPlanTiming(nowMs);
        const estimatedMs = timing.stepEstimatedMs.get(step.id) ?? step.estimatedDurationMs;
        return formatEst(estimatedMs);
      }, isLive)}
    >
      {formatEst(step.estimatedDurationMs)}
    </span>
  );
}
