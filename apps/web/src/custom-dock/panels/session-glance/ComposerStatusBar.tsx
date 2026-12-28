import {
  CircleAlert,
  CircleCheck,
  CircleDot,
  Database,
  Layers,
  type LucideIcon,
} from "lucide-react";
import { useStore } from "zustand";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

import { dockPreferences, useDockCopy, useDockRuntime } from "../../host/panelContext";
import {
  COMPACT,
  ClockLabel,
  FooterMetric,
  formatLiveAction,
  number,
  percent,
} from "./planTimingLabels";

function useComposerStatusModel() {
  const copy = useDockCopy();
  const { snapshot, runOrdinal, runStartedAtMs } = useDockRuntime();
  const metrics = useStore(dockPreferences, (state) => state.visibleMetrics);
  return { copy, snapshot, runOrdinal, runStartedAtMs, metrics };
}

export function ComposerStatusProgress() {
  const { copy, snapshot, runOrdinal, runStartedAtMs } = useComposerStatusModel();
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
  const showClock = runStartedAtMs !== null;
  const showPrimaryLiveAction = steps.length === 0 && liveLabel !== null;
  const showSecondaryLiveAction = steps.length > 0 && liveLabel !== null;
  const hasProgress = runOrdinal !== null || steps.length > 0 || liveLabel !== null;
  return (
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
  );
}

function UsageMetric({
  icon: Icon,
  label,
  value,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly value: string;
}) {
  return (
    <SharedTooltipTrigger
      side="top"
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          tabIndex={0}
          className="inline-flex h-7 cursor-help items-center gap-1 rounded-md px-1 outline-none hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        />
      }
    >
      <Icon aria-hidden="true" className="size-3.5" />
      {value}
    </SharedTooltipTrigger>
  );
}

export function ComposerStatusMetrics({ className }: { readonly className?: string }) {
  const { copy, snapshot, metrics } = useComposerStatusModel();
  if (!snapshot) return null;
  const run = snapshot.currentRun;
  const counters = run?.tokenUsage;
  const totalTokens =
    counters?.inputTokens != null && counters.outputTokens != null
      ? counters.inputTokens + counters.outputTokens
      : null;
  const tokens =
    metrics.includes("tokens") && totalTokens !== null ? COMPACT.format(totalTokens) : null;
  const showTokens = tokens !== null;
  const cache =
    metrics.includes("cache") && run?.cacheHitRate != null ? percent(run.cacheHitRate) : null;
  const showCache = cache !== null;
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
  if (!(showTokens || showCache || showLatestResponse || (showUsageState && usageState))) {
    return null;
  }
  return (
    <span
      className={cn(
        "flex min-w-0 shrink-0 items-center justify-end gap-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground tabular-nums",
        className,
      )}
    >
      {showTokens &&
        (run?.status === "partial" ? (
          <FooterMetric>{copy.footerReportedTokens.replace("{value}", tokens)}</FooterMetric>
        ) : (
          <UsageMetric
            icon={Layers}
            label={copy.footerTokens.replace("{value}", tokens)}
            value={`${tokens} tok`}
          />
        ))}
      {showCache && (
        <span className={showTokens ? "hidden shrink-0 @xs/dock-bar:inline-flex" : "shrink-0"}>
          <UsageMetric
            icon={Database}
            label={copy.footerCache.replace("{value}", cache)}
            value={cache}
          />
        </span>
      )}
      {showLatestResponse && (
        <FooterMetric separated={showCache}>
          {copy.footerLatestResponse.replace("{value}", COMPACT.format(latestResponseTokens))}
        </FooterMetric>
      )}
      {showUsageState && usageState && <FooterMetric>{usageState}</FooterMetric>}
    </span>
  );
}

export function ComposerStatusBar({
  metricsClassName,
}: {
  readonly metricsClassName?: string | undefined;
}) {
  return (
    <>
      <ComposerStatusProgress />
      <ComposerStatusMetrics className={cn("max-w-3/5", metricsClassName)} />
    </>
  );
}
