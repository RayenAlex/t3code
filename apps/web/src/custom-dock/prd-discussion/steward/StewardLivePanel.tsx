import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Activity, ArrowUpRight, CheckCircle2, Circle, Play } from "lucide-react";

import { Button } from "../../../components/ui/button";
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
              : step.status === "running"
                ? ("Now" as const)
                : ("Next" as const),
        }));

  return (
    <div
      data-steward-live-panel={threadId ?? "pending"}
      className="flex flex-col gap-2 border-t border-border bg-info/5 px-3 py-2.5 pl-11"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <Activity className="size-3.5 shrink-0 text-info-foreground" />
          <span className="shrink-0">{copy.stewardLiveNowPrefix}</span>
          <span className="min-w-0 truncate">{progress.currentActionText}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
          {startedAtMs > 0 && (
            <span className="tabular-nums">
              <ClockLabel
                elapsedMs={0}
                startedAtMs={startedAtMs}
                environmentId={environmentId}
                stopwatch
              />
            </span>
          )}
          <span>{copy.stewardLiveModelPrefix.replace("{model}", modelLabel)}</span>
          {progress.toolCount > 0 && (
            <span>{copy.stewardLiveToolCount.replace("{count}", String(progress.toolCount))}</span>
          )}
        </div>
      </div>

      {subSteps.length > 0 && (
        <div className="flex flex-col gap-1">
          {subSteps.map((step) => (
            <div
              key={step.id}
              className={
                step.stage === "Done"
                  ? "flex items-center gap-1.5 text-2xs text-success-foreground"
                  : step.stage === "Now"
                    ? "flex items-center gap-1.5 text-2xs font-medium text-foreground"
                    : "flex items-center gap-1.5 text-2xs text-muted-foreground"
              }
            >
              {step.stage === "Done" ? (
                <CheckCircle2 className="size-3 shrink-0" />
              ) : step.stage === "Now" ? (
                <Play className="size-3 shrink-0" />
              ) : (
                <Circle className="size-3 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">{step.label}</span>
            </div>
          ))}
        </div>
      )}

      {threadId !== null && onOpenThread !== undefined && (
        <div className="flex items-center justify-start pt-0.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-steward-open-live-thread={threadId}
            onClick={(event) => {
              event.stopPropagation();
              onOpenThread({ environmentId, threadId, ...(runId ? { runId } : {}) });
            }}
          >
            <ArrowUpRight className="size-3" />
            {copy.stewardLiveOpenThread}
          </Button>
        </div>
      )}
    </div>
  );
}
