import { Tabs } from "@base-ui/react/tabs";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/shell";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { useMessages } from "gt-react";
import {
  Activity,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  FileCode2,
  GitCompare,
  ListTodo,
  Pause,
  Timer,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { useStore } from "zustand";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { tickTextContent } from "../../lib/tickTextContent";
import { useRightPanelStore } from "../../rightPanelStore";
import { estimatePlanTiming, type LiveActivityAction } from "../core/plans";
import { liveOutputTps } from "../core/streamRate";
import type { LiveOutputProgress } from "../core/threadObserver";
import { DockTab, DockTabList } from "../host/DockTabs";
import {
  dockPreferences,
  useDockCopy,
  useDockRuntime,
  type DockSnapshot,
} from "../host/panelContext";
import type {
  CustomDockPanelDefinition,
  PlanStep,
  RunTelemetry,
  TokenCounters,
} from "../host/types";
import en from "../copy/en.json";
import { SessionGlanceCharts } from "./session-glance-charts";

const Markdown = lazy(() => import("../../components/ChatMarkdown"));
const STAGES = ["Done", "Now", "Next"] as const;
// oxlint-disable-next-line t3code/no-em-dash-copy -- the telemetry contract uses this glyph for a missing metric, not punctuation in copy
const DASH = "\u2014";
const NUMBER = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const COMPACT = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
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
const SEGMENTS = [
  ["cachedInputTokens", "cacheRead", "var(--chart-2,var(--success-foreground))"],
  ["cacheWriteInputTokens", "cacheWrite", "var(--chart-3,var(--warning-foreground))"],
  ["uncachedInputTokens", "uncached", "var(--chart-4,var(--info-foreground))"],
  ["outputTokens", "output", "var(--chart-5,var(--guest-foreground))"],
] as const;

function number(value: number | null | undefined) {
  return value == null ? DASH : NUMBER.format(value);
}

function percent(value: number | null | undefined) {
  return value == null ? DASH : PERCENT.format(value);
}

function ClockLabel({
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

function LiveRateLabel({
  progress,
  readLiveTps,
  template,
  fallback,
}: {
  readonly progress: LiveOutputProgress | null;
  readonly readLiveTps?: ((nowMs: number) => number | null) | undefined;
  readonly template: string;
  readonly fallback: string;
}) {
  const formatRate = (rate: number | null) =>
    rate === null ? fallback : template.replace("{value}", number(rate));
  const initial = liveOutputTps(progress);
  return (
    <span
      className="tabular-nums"
      ref={tickTextContent((nowMs) => {
        const rate = readLiveTps ? readLiveTps(nowMs) : liveOutputTps(progress);
        return formatRate(rate);
      }, readLiveTps !== undefined)}
    >
      {formatRate(initial)}
    </span>
  );
}

function Phase({ phase }: { readonly phase: DockSnapshot["activity"]["phase"] }) {
  const copy = useDockCopy();
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-medium">
      <span className={`size-1.5 rounded-full ${PHASE[phase]}`} />
      {copy[phase]}
    </span>
  );
}

function stepProgressPercent(step: PlanStep) {
  if (step.stage === "Done") return 100;
  return step.stage === "Now" ? Math.min(99, Math.max(0, step.progressPercent)) : 0;
}

function measuredStepTime(
  elapsedMs: number,
  copy: typeof en,
  messages: ReturnType<typeof useMessages>,
) {
  return elapsedMs > 0 && elapsedMs < 1000
    ? copy.taskSeconds.replace("{count}", number(elapsedMs / 1000))
    : formatWorkingDurationLabel(elapsedMs, messages);
}

function PlanProgressBar({ snapshot }: { readonly snapshot: DockSnapshot }) {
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
                const done = step.stage === "Done";
                const waiting = paused && step.stage === "Now";
                const status = waiting ? copy.needs_you : copy[step.stage];
                const timing = done ? step.durationMs : step.estimatedDurationMs;
                const timeLabel =
                  timing === null
                    ? null
                    : done
                      ? measuredStepTime(timing, copy, messages)
                      : `~${formatWorkingDurationLabel(timing, messages)}`;
                const fill = done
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
                environmentId={snapshot.threadMeta.environmentId}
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

function LiveEtaLabel({
  steps,
  fallbackEtaMs,
  runStartedAtMs,
  paused,
  environmentId,
}: {
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly fallbackEtaMs: number | null;
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const messages = useMessages();
  const formatEta = (etaMs: number | null) =>
    etaMs === null ? DASH : formatWorkingDurationLabel(etaMs, messages);
  const isLive = runStartedAtMs !== null && !paused && steps.some((step) => step.stage === "Now");
  return (
    <span
      className="tabular-nums"
      ref={tickTextContent((nowMs) => {
        const serverNow = environmentId === undefined ? nowMs : toServerClock(environmentId, nowMs);
        const { referenceEtaMs } = estimatePlanTiming({
          steps,
          runStartedAtMs,
          nowMs: serverNow,
          paused,
        });
        return formatEta(referenceEtaMs ?? fallbackEtaMs);
      }, isLive)}
    >
      {formatEta(fallbackEtaMs)}
    </span>
  );
}

function ActiveStepDurationLabel({
  step,
  steps,
  runStartedAtMs,
  paused,
  environmentId,
}: {
  readonly step: PlanStep;
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly environmentId?: EnvironmentId | undefined;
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
        const serverNow = environmentId === undefined ? nowMs : toServerClock(environmentId, nowMs);
        const elapsedMs = isLive ? Math.max(0, serverNow - anchorMs) : (step.activeElapsedMs ?? 0);
        const estimatedMs =
          estimatePlanTiming({
            steps,
            runStartedAtMs,
            nowMs: serverNow,
            paused,
          }).stepEstimatedMs.get(step.id) ?? step.estimatedDurationMs;
        return formatBadge(elapsedMs, estimatedMs);
      }, isLive)}
    >
      {formatBadge(step.activeElapsedMs ?? 0, step.estimatedDurationMs)}
    </span>
  );
}

function PendingStepEstimateLabel({
  step,
  steps,
  runStartedAtMs,
  paused,
  environmentId,
  fallback,
}: {
  readonly step: PlanStep;
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly environmentId?: EnvironmentId | undefined;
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
        const serverNow = environmentId === undefined ? nowMs : toServerClock(environmentId, nowMs);
        const estimatedMs =
          estimatePlanTiming({
            steps,
            runStartedAtMs,
            nowMs: serverNow,
            paused,
          }).stepEstimatedMs.get(step.id) ?? step.estimatedDurationMs;
        return formatEst(estimatedMs);
      }, isLive)}
    >
      {formatEst(step.estimatedDurationMs)}
    </span>
  );
}

function formatLiveAction(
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

function SessionGlanceBar() {
  const copy = useDockCopy();
  const { snapshot, runOrdinal, runStartedAtMs } = useDockRuntime();
  const metrics = useStore(dockPreferences, (state) => state.visibleMetrics);
  if (!snapshot) return null;
  const { phase, liveAction } = snapshot.activity;
  const liveLabel = formatLiveAction(liveAction, copy);
  const Status =
    phase === "done"
      ? CircleCheck
      : phase === "error" || phase === "needs_you" || phase === "stuck"
        ? CircleAlert
        : CircleDot;
  const statusTone =
    phase === "done"
      ? "text-success-foreground"
      : phase === "error"
        ? "text-destructive-foreground"
        : phase === "needs_you" || phase === "stuck"
          ? "text-warning-foreground"
          : phase === "working"
            ? "text-info-foreground"
            : "text-muted-foreground";
  const steps = snapshot.plans.steps;
  const done = steps.filter((step) => step.stage === "Done").length;
  const run = snapshot.currentRun;
  const counters = run?.tokenUsage;
  const totalTokens =
    counters?.inputTokens != null && counters.outputTokens != null
      ? counters.inputTokens + counters.outputTokens
      : null;
  const showTokens = metrics.includes("tokens") && totalTokens !== null;
  const showCache = metrics.includes("cache") && run?.cacheHitRate != null;
  const usageState =
    run?.status === "pending"
      ? copy.pending
      : run?.isLocalCommandOnly
        ? copy.local
        : run?.status === "unavailable"
          ? copy.unavailable
          : null;
  const latestResponseTokens = snapshot.latestResponseTokens;
  const showLatestResponse =
    metrics.includes("tokens") && !showTokens && latestResponseTokens != null;
  const showUsageState =
    (metrics.includes("tokens") || metrics.includes("cache")) &&
    !showTokens &&
    !showCache &&
    !showLatestResponse;
  const showClock = runStartedAtMs !== null;
  const showPrimaryLiveAction = steps.length === 0 && liveLabel !== null;
  const showSecondaryLiveAction = steps.length > 0 && liveLabel !== null;
  const hasProgress = runOrdinal !== null || steps.length > 0 || liveLabel !== null;
  const showRightMetrics =
    showTokens || showCache || showLatestResponse || (showUsageState && usageState);
  return (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap">
        <Status className={`size-3.5 shrink-0 ${statusTone}`} aria-hidden="true" />
        <span className={hasProgress ? "sr-only" : "truncate"}>{copy[phase]}</span>
        {runOrdinal !== null && (
          <span className="shrink-0">{copy.footerRun.replace("{count}", number(runOrdinal))}</span>
        )}
        {steps.length > 0 && (
          <FooterMetric separated={runOrdinal !== null}>
            {copy.footerSteps
              .replace("{done}", number(done))
              .replace("{total}", number(steps.length))}
          </FooterMetric>
        )}
        {showPrimaryLiveAction && (
          <FooterMetric separated={runOrdinal !== null}>{liveLabel}</FooterMetric>
        )}
        {showClock && (
          <FooterMetric separated={hasProgress}>
            <ClockLabel
              elapsedMs={run?.elapsedMs ?? 0}
              startedAtMs={runStartedAtMs}
              environmentId={snapshot.threadMeta.environmentId}
            />
          </FooterMetric>
        )}
        {showSecondaryLiveAction && (
          <span className="hidden min-w-0 @sm/dock-bar:inline-flex">
            <FooterMetric separated={hasProgress || showClock}>{liveLabel}</FooterMetric>
          </span>
        )}
      </span>
      {showRightMetrics && (
        <span className="flex min-w-0 max-w-3/5 shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
          {showTokens && (
            <FooterMetric>
              {(run?.status === "partial" ? copy.footerReportedTokens : copy.footerTokens).replace(
                "{value}",
                COMPACT.format(totalTokens),
              )}
            </FooterMetric>
          )}
          {showCache && (
            <span className={showTokens ? "hidden shrink-0 @xs/dock-bar:inline-flex" : "shrink-0"}>
              <FooterMetric separated={showTokens}>
                {copy.footerCache.replace("{value}", percent(run.cacheHitRate))}
              </FooterMetric>
            </span>
          )}
          {showLatestResponse && (
            <FooterMetric separated={showCache}>
              {copy.footerLatestResponse.replace("{value}", COMPACT.format(latestResponseTokens))}
            </FooterMetric>
          )}
          {showUsageState && usageState && <FooterMetric>{usageState}</FooterMetric>}
        </span>
      )}
    </>
  );
}

function FooterMetric({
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

function Card({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="space-y-2.5 rounded-xl border border-border bg-card p-3">
      <h3 className="text-xs font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Measure({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3">
      <dt className="text-xs text-muted-foreground">{name}</dt>
      <dd className="shrink-0 text-right font-mono text-xs font-medium tabular-nums">{children}</dd>
    </div>
  );
}

function TodoStep({
  item,
  steps,
  index,
  runStartedAtMs,
  paused,
  environmentId,
}: {
  readonly item: PlanStep;
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly index: number;
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const hasActiveTiming =
    item.stage === "Now" &&
    (item.durationAnchorAt !== null ||
      item.activeElapsedMs !== null ||
      item.estimatedDurationMs !== null);
  return (
    <li className="flex items-baseline gap-2.5 rounded-md py-1.5 text-xs">
      <span className="w-3 shrink-0 font-mono text-3xs text-muted-foreground">{index + 1}</span>
      <span className="min-w-0 flex-1 wrap-break-word">{item.label}</span>
      <span className="shrink-0 font-mono text-2xs text-muted-foreground">
        {item.stage === "Done" ? (
          item.durationMs !== null ? (
            <ClockLabel elapsedMs={item.durationMs} startedAtMs={null} />
          ) : (
            DASH
          )
        ) : hasActiveTiming ? (
          <ActiveStepDurationLabel
            step={item}
            steps={steps}
            runStartedAtMs={runStartedAtMs}
            paused={paused}
            environmentId={environmentId}
          />
        ) : item.stage === "Next" ? (
          <PendingStepEstimateLabel
            step={item}
            steps={steps}
            runStartedAtMs={runStartedAtMs}
            paused={paused}
            environmentId={environmentId}
            fallback={DASH}
          />
        ) : (
          DASH
        )}
      </span>
    </li>
  );
}

export function ComposerTaskPlan({
  snapshot,
  compact = false,
}: {
  readonly snapshot: DockSnapshot;
  readonly compact?: boolean;
}) {
  const copy = useDockCopy();
  const messages = useMessages();
  const { runStartedAtMs } = useDockRuntime();
  const { plans, activity, threadMeta, currentRun } = snapshot;
  const { steps } = plans;
  const paused = activity.phase === "needs_you";
  const complete = steps.length > 0 && steps.every((step) => step.stage === "Done");
  const liveLabel = formatLiveAction(activity.liveAction, copy);
  const title = paused
    ? copy.needs_you
    : complete
      ? copy.taskComplete
      : (liveLabel ?? copy[activity.phase]);
  const command =
    !paused && !complete && activity.liveAction?.kind === "command"
      ? activity.liveAction.detail
      : null;
  const [commandPrefix, commandSuffix] = copy.actionCommand.split("{detail}");
  const Status = paused ? Pause : complete ? Check : CircleDot;
  const statusTone = paused
    ? "border-warning-foreground/35 text-warning-foreground"
    : complete
      ? "border-success-foreground/35 text-success-foreground"
      : "border-border text-foreground";
  const activeDot = paused
    ? "bg-warning-foreground ring-warning-foreground/20"
    : "bg-info-foreground ring-info-foreground/20";
  const activeFill = paused ? "bg-warning-foreground" : "bg-info-foreground";
  const hasRunTime = runStartedAtMs !== null || currentRun !== null;
  return (
    <div className={compact ? "px-3 pt-1 pb-3" : "px-4 pt-1 pb-3.5"}>
      <div className={`flex items-center ${compact ? "gap-2.5" : "gap-3"}`}>
        <span
          aria-hidden="true"
          className={`grid shrink-0 place-items-center rounded-full border-2 ${compact ? "size-8" : "size-9"} ${statusTone}`}
        >
          {!complete && activity.phase === "working" ? (
            <Spinner size="lg" />
          ) : (
            <Status className="size-5" />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <h3 className="line-clamp-2 text-sm leading-snug font-semibold wrap-break-word">
            {command ? (
              <>
                {commandPrefix}
                <code className="font-mono">{command}</code>
                {commandSuffix}
              </>
            ) : (
              title
            )}
          </h3>
          <PlanProgressBar snapshot={snapshot} />
        </div>
      </div>
      {plans.todoStatus === "not_provided" ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {liveLabel !== null ? copy.todoWaiting : copy.todoNotProvided}
        </p>
      ) : (
        <ol className="mt-2.5">
          {steps.map((step) => {
            const active = step.stage === "Now";
            const done = step.stage === "Done";
            const status = active && paused ? copy.needs_you : copy[step.stage];
            const hasActiveTiming =
              step.durationAnchorAt !== null ||
              step.activeElapsedMs !== null ||
              step.estimatedDurationMs !== null;
            const dot = done
              ? "bg-success-foreground"
              : active
                ? `${activeDot} ring-4`
                : "border border-muted-foreground/60 bg-card";
            return (
              <li
                key={step.id}
                className={`relative flex items-start gap-2.5 before:absolute before:inset-y-0 before:left-2 before:w-px before:bg-border first:before:top-3.5 last:before:bottom-auto last:before:h-3.5 only:before:hidden ${compact ? "py-1" : "py-1.5"}`}
              >
                <span
                  aria-hidden="true"
                  className="relative grid size-4 shrink-0 place-items-center"
                >
                  <span className={`size-2 rounded-full ${dot}`} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2 text-xs leading-4">
                    <span
                      className={`min-w-0 wrap-break-word ${active ? "font-semibold" : done ? "text-foreground" : "text-muted-foreground"}`}
                    >
                      {!active && <span className="sr-only">{status}: </span>}
                      {step.label}
                    </span>
                    <span
                      className={`shrink-0 font-mono text-2xs tabular-nums ${active ? (paused ? "text-warning-foreground" : "text-info-foreground") : "text-muted-foreground"}`}
                    >
                      {active ? (
                        status
                      ) : done ? (
                        step.durationMs === null ? (
                          DASH
                        ) : (
                          measuredStepTime(step.durationMs, copy, messages)
                        )
                      ) : (
                        <PendingStepEstimateLabel
                          step={step}
                          steps={steps}
                          runStartedAtMs={runStartedAtMs}
                          paused={paused}
                          environmentId={threadMeta.environmentId}
                          fallback={DASH}
                        />
                      )}
                    </span>
                  </div>
                  {active && (
                    <div className="mt-1 flex items-center gap-2 text-2xs text-muted-foreground">
                      <div
                        role="progressbar"
                        aria-label={step.label}
                        aria-valuenow={stepProgressPercent(step)}
                        className="h-0.75 min-w-0 flex-1 overflow-hidden rounded-full bg-muted-foreground/20"
                      >
                        <div
                          className={`h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none ${activeFill}`}
                          style={{ width: `${stepProgressPercent(step)}%` }}
                        />
                      </div>
                      {hasActiveTiming && (
                        <span className="shrink-0 font-mono">
                          <ActiveStepDurationLabel
                            step={step}
                            steps={steps}
                            runStartedAtMs={runStartedAtMs}
                            paused={paused}
                            environmentId={threadMeta.environmentId}
                          />
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <footer className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-border/65 pt-2 text-2xs text-muted-foreground">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 tabular-nums">
          <FooterMetric>
            {copy.summaryTools.replace("{count}", number(activity.toolCount))}
          </FooterMetric>
          {!compact && activity.files.length > 0 && (
            <FooterMetric separated>
              {copy.summaryFiles.replace("{count}", number(activity.files.length))}
            </FooterMetric>
          )}
        </span>
        {hasRunTime && (
          <span className="ml-auto shrink-0">
            {copy.taskElapsed}{" "}
            <span className="font-mono">
              <ClockLabel
                elapsedMs={currentRun?.elapsedMs ?? 0}
                startedAtMs={runStartedAtMs}
                environmentId={threadMeta.environmentId}
                stopwatch
              />
            </span>
          </span>
        )}
      </footer>
    </div>
  );
}

function TodoPanel({
  snapshot,
  details,
}: {
  readonly snapshot: DockSnapshot;
  readonly details: boolean;
}) {
  const copy = useDockCopy();
  const { cwd, runStartedAtMs } = useDockRuntime();
  const { plans, activity, threadMeta } = snapshot;
  const paused = activity.phase === "needs_you";
  const done = plans.steps.filter((step) => step.stage === "Done").length;
  const proposed = plans.proposedPlan;
  const liveLabel = formatLiveAction(activity.liveAction, copy);
  return (
    <div className="space-y-2.5">
      <Card title={copy.plan}>
        <div className="flex items-center justify-between gap-2 text-xs">
          <Phase phase={activity.phase} />
          {plans.todoStatus === "provided" && (
            <span className="font-mono text-muted-foreground">
              {done}/{plans.steps.length}
            </span>
          )}
        </div>
        {liveLabel !== null && liveLabel !== copy[activity.phase] && (
          <p className="truncate text-xs text-muted-foreground">{liveLabel}</p>
        )}
        {plans.todoStatus === "provided" ? (
          <PlanProgressBar snapshot={snapshot} />
        ) : (
          <div className="space-y-1 text-xs text-muted-foreground">
            <p>{liveLabel !== null ? copy.todoWaiting : copy.todoNotProvided}</p>
          </div>
        )}
      </Card>
      {plans.todoStatus === "provided" && (
        <Card title={copy.plan}>
          {STAGES.map((stage) => {
            const steps = plans.steps.filter((step) => step.stage === stage);
            return (
              <div key={stage}>
                <h4 className="flex items-center gap-1.5 border-b border-border pb-1 text-xs font-semibold text-muted-foreground">
                  {copy[stage]} <span className="font-mono text-3xs">{steps.length}</span>
                </h4>
                {steps.length === 0 ? (
                  <span className="py-1 text-xs text-muted-foreground">{DASH}</span>
                ) : (
                  <ol>
                    {steps.map((item, index) => (
                      <TodoStep
                        key={item.id}
                        item={item}
                        steps={plans.steps}
                        index={index}
                        runStartedAtMs={runStartedAtMs}
                        paused={paused}
                        environmentId={threadMeta.environmentId}
                      />
                    ))}
                  </ol>
                )}
              </div>
            );
          })}
        </Card>
      )}
      {proposed && (
        <details className="rounded-xl border border-border px-3 py-2.5">
          <summary className="cursor-pointer text-xs font-semibold">{copy.proposedPlan}</summary>
          <div className="mt-3 text-xs">
            <Suspense fallback={null}>
              <Markdown
                text={proposed.markdown}
                cwd={cwd}
                parseRawHtml={false}
                renderInsights={false}
              />
            </Suspense>
          </div>
        </details>
      )}
      {(details || activity.files.length > 0) && (
        <Card title={copy.changes}>
          {activity.files.length === 0 ? (
            <p className="text-xs text-muted-foreground">{DASH}</p>
          ) : (
            <>
              <ul className="divide-y divide-border">
                {activity.files.map((file) => {
                  const relative = isAbsolutePath(file.path)
                    ? workspaceRelativeFilePath(file.path, cwd)
                    : file.path;
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        disabled={relative === null}
                        className="flex w-full items-center gap-1.5 rounded-md py-1.5 text-left text-xs outline-none enabled:hover:bg-muted focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-75"
                        onClick={() => {
                          if (relative === null) return;
                          dockPreferences.getState().setDrawerOpen(false);
                          useRightPanelStore.getState().openFile(threadMeta, relative);
                        }}
                        aria-label={relative ?? file.path}
                      >
                        <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate font-mono">
                          {relative ?? file.path}
                        </span>
                        {file.additions !== undefined && (
                          <span className="shrink-0 font-mono text-3xs text-success-foreground">
                            +{file.additions}
                          </span>
                        )}
                        {file.deletions !== undefined && (
                          <span className="shrink-0 font-mono text-3xs text-destructive-foreground">
                            −{file.deletions}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  dockPreferences.getState().setDrawerOpen(false);
                  useRightPanelStore.getState().open(threadMeta, "diff");
                }}
              >
                <GitCompare />
                {copy.openDiff}
              </Button>
            </>
          )}
        </Card>
      )}
      {(details || activity.subagents.length > 0) && (
        <Card title={copy.subagents}>
          {activity.subagents.length === 0 ? (
            <p className="text-xs text-muted-foreground">{DASH}</p>
          ) : (
            <ul className="space-y-1">
              {activity.subagents.map((agent) => (
                <li key={agent.id}>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={agent.childThreadId === null && agent.remoteChild === undefined}
                    onClick={() => {
                      dockPreferences.getState().setDrawerOpen(false);
                      if (agent.childThreadId)
                        useRightPanelStore.getState().openThread(threadMeta, agent.childThreadId);
                      else if (agent.remoteChild)
                        useRightPanelStore.getState().openLinkedThread(threadMeta, {
                          ...agent.remoteChild,
                          viaEnvironmentId: threadMeta.environmentId,
                          label: agent.remoteChild.label,
                          title: agent.remoteChild.title ?? agent.name,
                        });
                    }}
                  >
                    {agent.name ?? copy.subagent}
                    <ChevronRight />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
      <div className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-2xs text-muted-foreground">
        <span>{copy.verification}</span>
        <span
          className={
            activity.verification === "passed"
              ? "font-medium text-success-foreground"
              : activity.verification === "failed"
                ? "font-medium text-destructive-foreground"
                : "font-medium"
          }
        >
          {copy[activity.verification]}
        </span>
      </div>
    </div>
  );
}

function TokenBreakdown({
  counters,
  more,
}: {
  readonly counters: TokenCounters;
  readonly more: boolean;
}) {
  const copy = useDockCopy();
  const known = SEGMENTS.flatMap(([key, label, color]) =>
    counters[key] == null ? [] : [{ label, color, value: counters[key] }],
  );
  const total = known.reduce((sum, row) => sum + row.value, 0);
  return (
    <>
      {total > 0 && (
        <div className="flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          {known.map((row) => (
            <span
              key={row.label}
              style={{ backgroundColor: row.color, width: `${(row.value / total) * 100}%` }}
            />
          ))}
        </div>
      )}
      <dl className="space-y-1.5">
        <Measure name={copy.input}>{number(counters.inputTokens)}</Measure>
        {SEGMENTS.map(([key, label, color]) => (
          <Measure key={key} name={copy[label]}>
            <span
              className="inline-block size-1.5 rounded-full"
              style={{ backgroundColor: color }}
              aria-hidden="true"
            />{" "}
            {number(counters[key])}
          </Measure>
        ))}
        {(more || counters.reasoningOutputTokens !== null) && (
          <Measure name={copy.reasoning}>{number(counters.reasoningOutputTokens)}</Measure>
        )}
      </dl>
    </>
  );
}

function OtherUsage({ rows }: { readonly rows: RunTelemetry["otherUsage"] }) {
  const copy = useDockCopy();
  const usage = rows.reduce<{ input: number; output: number }>(
    (totals, row) => {
      if (
        typeof row !== "object" ||
        !row ||
        !("inputTokens" in row) ||
        !("outputTokens" in row) ||
        typeof row.inputTokens !== "number" ||
        typeof row.outputTokens !== "number"
      )
        return totals;
      return { input: totals.input + row.inputTokens, output: totals.output + row.outputTokens };
    },
    { input: 0, output: 0 },
  );
  if (rows.length === 0) return null;
  return (
    <section className="space-y-1.5 border-t border-border pt-2">
      <h4 className="text-2xs font-medium text-muted-foreground">{copy.otherUsage}</h4>
      <dl className="space-y-1">
        <Measure name={copy.input}>{number(usage.input)}</Measure>
        <Measure name={copy.output}>{number(usage.output)}</Measure>
      </dl>
    </section>
  );
}

function TelemetryPanel({
  snapshot,
  details,
}: {
  readonly snapshot: DockSnapshot;
  readonly details: boolean;
}) {
  const copy = useDockCopy();
  const { runStartedAtMs, readLiveTps } = useDockRuntime();
  const context = snapshot.contextWindow;
  const run = snapshot.currentRun;
  const local =
    run && (run.isLocalCommandOnly || ("localCommand" in run && run.localCommand === true));
  return (
    <div className="space-y-2.5">
      <Card title={copy.context}>
        {context ? (
          <>
            <p className="flex items-baseline justify-between gap-2 text-sm font-semibold tabular-nums">
              <span>
                {number(context.usedTokens)}
                {context.maxTokens !== null && (
                  <span className="text-xs font-normal text-muted-foreground">
                    {" "}
                    / {number(context.maxTokens)}
                  </span>
                )}
              </span>
              {context.usedPercentage !== null && (
                <span className="text-xs font-medium text-muted-foreground">
                  {percent(context.usedPercentage / 100)}
                </span>
              )}
            </p>
            {context.maxTokens !== null && context.usedPercentage !== null && (
              <div className="relative h-1.5 overflow-hidden rounded-full bg-muted">
                <span
                  className="absolute inset-y-0 left-0 rounded-full bg-primary"
                  style={{ width: `${context.usedPercentage}%` }}
                />
                {context.autoCompactThreshold !== null && (
                  <span
                    aria-label={copy.compactThreshold}
                    className="absolute inset-y-0 w-0.5 bg-warning-foreground"
                    style={{
                      left: `${Math.min(99, (context.autoCompactThreshold / context.maxTokens) * 100)}%`,
                    }}
                  />
                )}
              </div>
            )}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">{DASH}</p>
        )}
      </Card>
      <Card title={copy.elapsed}>
        <p className="flex items-baseline justify-between gap-2">
          <span className="text-sm font-semibold">
            {run ? (
              <ClockLabel
                elapsedMs={run.elapsedMs}
                startedAtMs={runStartedAtMs}
                environmentId={snapshot.threadMeta.environmentId}
              />
            ) : (
              DASH
            )}
          </span>
          <span className="text-2xs text-muted-foreground">{copy.wallTime}</span>
        </p>
        {run && (
          <dl className="space-y-1.5">
            {run.queueMs !== null && run.queueMs > 1000 && (
              <Measure name={copy.queue}>
                <ClockLabel elapsedMs={run.queueMs} startedAtMs={null} />
              </Measure>
            )}
            <Measure name={copy.userWait}>
              <ClockLabel elapsedMs={run.waitingUserMs} startedAtMs={null} />
            </Measure>
            <Measure name={copy.tools}>
              <ClockLabel elapsedMs={run.toolMs} startedAtMs={null} />
            </Measure>
          </dl>
        )}
      </Card>
      <Card title={copy.tokens}>
        <div className="flex items-baseline justify-between gap-2">
          <p className="text-xs text-muted-foreground">{run ? copy[run.status] : DASH}</p>
          <span
            aria-label={copy.cache}
            className="font-mono text-xs font-semibold text-success-foreground"
          >
            {percent(run?.cacheHitRate)}
          </span>
        </div>
        {local && <p className="text-xs text-muted-foreground">{copy.local}</p>}
        {run?.tokenUsage && <TokenBreakdown counters={run.tokenUsage} more={details} />}
        {run && <OtherUsage rows={run.otherUsage} />}
      </Card>
      <Card title={copy["output-rate"]}>
        <div className="grid grid-cols-2 gap-2" aria-description={copy.rateHelp}>
          <Rate
            name={copy.activeTps}
            scope={
              runStartedAtMs !== null &&
              (snapshot.liveOutputProgress !== null || readLiveTps !== undefined)
                ? copy.liveRateHelp
                : copy.activeTime
            }
            value={run?.activeOutputTps}
            live={
              runStartedAtMs !== null &&
              (snapshot.liveOutputProgress !== null || readLiveTps !== undefined) ? (
                <LiveRateLabel
                  progress={snapshot.liveOutputProgress}
                  readLiveTps={readLiveTps}
                  template="~{value}"
                  fallback={number(run?.activeOutputTps)}
                />
              ) : null
            }
          />
          <Rate name={copy.avgTps} scope={copy.wallTime} value={run?.turnAvgOutputTps} />
        </div>
      </Card>
      <SessionGlanceCharts runs={snapshot.recentRuns} />
    </div>
  );
}

function Rate({
  name,
  scope,
  value,
  live,
}: {
  readonly name: string;
  readonly scope: string;
  readonly value: number | null | undefined;
  readonly live?: ReactNode;
}) {
  return (
    <div className="space-y-0.5 rounded-md bg-muted px-2 py-1.5">
      <p className="text-2xs font-medium">{name}</p>
      <p className="font-mono text-sm font-semibold tabular-nums">{live ?? number(value)}</p>
      <p className="text-3xs leading-snug text-muted-foreground">{scope}</p>
    </div>
  );
}

function SessionGlancePanel() {
  const copy = useDockCopy();
  const { snapshot } = useDockRuntime();
  const [details, setDetails] = useState(false);
  if (!snapshot) return null;
  return (
    <section aria-label={copy.glance} className="p-3">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Activity className="size-3.5 text-primary" />
          {copy.glance}
        </h3>
        <Button
          size="xs"
          variant="ghost"
          aria-pressed={details}
          onClick={() => setDetails((value) => !value)}
        >
          {details ? copy.details : copy.compact}
        </Button>
      </div>
      <Tabs.Root defaultValue="plan">
        <DockTabList aria-label={copy.glance}>
          <DockTab value="plan">
            <ListTodo className="size-3.5" />
            {copy.plan}
          </DockTab>
          <DockTab value="telemetry">
            <Timer className="size-3.5" />
            {copy.telemetry}
          </DockTab>
        </DockTabList>
        <Tabs.Panel value="plan" className="mt-2.5 outline-none">
          <TodoPanel snapshot={snapshot} details={details} />
        </Tabs.Panel>
        <Tabs.Panel value="telemetry" className="mt-2.5 outline-none">
          <TelemetryPanel snapshot={snapshot} details={details} />
        </Tabs.Panel>
      </Tabs.Root>
    </section>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "session-glance",
  title: en.glance,
  icon: "activity",
  order: 10,
  renderPanel: () => <SessionGlancePanel />,
  renderComposerBar: () => <SessionGlanceBar />,
};
