import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Activity, ArrowUpRight, CheckCircle2, Circle, Play, Square } from "lucide-react";

import { Button } from "../../../components/ui/button";
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import { ClockLabel } from "../../panels/session-glance/planTimingLabels";
import type { StewardBuildSubStep } from "./stewardSchemas";
import { sanitizeSubStepLabel, useLiveThreadProgress } from "./useLiveThreadProgress";

export interface StewardThreadOpenTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId?: string;
}

export interface StewardLivePanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly runId?: string | undefined;
  readonly startedAtMs: number;
  readonly endedAtMs?: number | null | undefined;
  readonly isLive?: boolean | undefined;
  readonly modelLabel: string;
  readonly fallbackDescription: string;
  readonly fallbackSubSteps?: ReadonlyArray<StewardBuildSubStep> | undefined;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

export function StewardLivePanel({
  environmentId,
  threadId,
  runId,
  startedAtMs,
  endedAtMs,
  isLive = true,
  modelLabel,
  fallbackDescription,
  fallbackSubSteps,
  onOpenThread,
}: StewardLivePanelProps) {
  const copy = useDockCopy();
  const progress = useLiveThreadProgress({
    environmentId,
    threadId,
    enabled: true,
    fallbackDescription,
  });

  const subSteps =
    progress.subSteps.length > 0
      ? progress.subSteps
      : (fallbackSubSteps ?? []).map((step) => ({
          id: step.id,
          label: sanitizeSubStepLabel(step.label, copy),
          stage:
            step.status === "done"
              ? ("Done" as const)
              : step.status === "running" && isLive
                ? ("Now" as const)
                : ("Next" as const),
        }));

  const frozenElapsedMs =
    !isLive && startedAtMs > 0 && endedAtMs != null && endedAtMs >= startedAtMs
      ? endedAtMs - startedAtMs
      : null;

  return (
    <div
      data-steward-live-panel={threadId ?? "pending"}
      data-steward-live-active={isLive ? "true" : "false"}
      className={cn(
        "flex flex-col gap-3 border-t border-border px-4 py-3.5 pl-14",
        isLive ? "bg-info/5" : "bg-muted/25",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex min-w-0 items-center gap-2 font-semibold text-foreground">
          {isLive ? (
            <Activity className="size-4 shrink-0 text-info-foreground" />
          ) : (
            <Square className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="shrink-0">
            {isLive ? copy.stewardLiveNowPrefix : copy.stewardLiveEndedPrefix}
          </span>
          <span className="min-w-0 truncate">
            {isLive ? progress.currentActionText : fallbackDescription}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
          {isLive && startedAtMs > 0 ? (
            <span className="tabular-nums">
              <ClockLabel
                elapsedMs={0}
                startedAtMs={startedAtMs}
                environmentId={environmentId}
                stopwatch
              />
            </span>
          ) : frozenElapsedMs !== null ? (
            <span className="tabular-nums">
              <ClockLabel elapsedMs={frozenElapsedMs} startedAtMs={null} stopwatch />
            </span>
          ) : null}
          {progress.toolCount > 0 && (
            <span>{copy.stewardLiveToolCount.replace("{count}", String(progress.toolCount))}</span>
          )}
        </div>
      </div>

      {subSteps.length > 0 && (
        <div data-steward-live-substeps="" className="flex flex-col gap-1.5">
          {subSteps.map((step) => (
            <div
              key={step.id}
              className={
                step.stage === "Done"
                  ? "flex items-center gap-2 text-sm text-success-foreground"
                  : step.stage === "Now" && isLive
                    ? "flex items-center gap-2 text-sm font-medium text-foreground"
                    : "flex items-center gap-2 text-sm text-muted-foreground"
              }
            >
              {step.stage === "Done" ? (
                <CheckCircle2 className="size-3.5 shrink-0" />
              ) : step.stage === "Now" && isLive ? (
                <Play className="size-3.5 shrink-0" />
              ) : (
                <Circle className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">{step.label}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span
          className={cn(
            "rounded-md px-2.5 py-1 font-mono text-xs",
            isLive ? "bg-info/10 text-info-foreground" : "bg-muted text-muted-foreground",
          )}
        >
          {copy.stewardLiveModelPrefix.replace("{model}", modelLabel)}
        </span>

        {threadId !== null && onOpenThread !== undefined && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-steward-open-live-thread={threadId}
            onClick={(event) => {
              event.stopPropagation();
              onOpenThread({ environmentId, threadId, ...(runId ? { runId } : {}) });
            }}
          >
            <ArrowUpRight className="size-3.5" />
            {copy.stewardLiveOpenThread}
          </Button>
        )}
      </div>
    </div>
  );
}
