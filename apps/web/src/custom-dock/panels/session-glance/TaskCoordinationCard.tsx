import { useMessages } from "gt-react";
import { Check, CircleDot, Pause } from "lucide-react";

import { Spinner } from "../../../components/ui/spinner";
import { useDockCopy, useDockRuntime, type DockSnapshot } from "../../host/panelContext";
import {
  ActiveStepDurationLabel,
  ClockLabel,
  DASH,
  FooterMetric,
  PendingStepEstimateLabel,
  PlanProgressBar,
  createPlanTimingReader,
  formatLiveAction,
  measuredStepTime,
  number,
  stepProgressPercent,
} from "./planTimingLabels";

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
  const readPlanTiming = createPlanTimingReader({
    steps,
    runStartedAtMs,
    paused,
    environmentId: threadMeta.environmentId,
  });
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
          <PlanProgressBar snapshot={snapshot} readPlanTiming={readPlanTiming} />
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
                          readPlanTiming={readPlanTiming}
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
                            runStartedAtMs={runStartedAtMs}
                            paused={paused}
                            readPlanTiming={readPlanTiming}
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
