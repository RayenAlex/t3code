import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { ChevronRight, FileCode2, GitCompare } from "lucide-react";
import { lazy, Suspense } from "react";

import { Button } from "../../../components/ui/button";
import { useRightPanelStore } from "../../../rightPanelStore";
import {
  dockPreferences,
  useDockCopy,
  useDockRuntime,
  type DockSnapshot,
} from "../../host/panelContext";
import type { PlanStep } from "../../host/types";
import {
  ActiveStepDurationLabel,
  Card,
  ClockLabel,
  DASH,
  PendingStepEstimateLabel,
  Phase,
  PlanProgressBar,
  createPlanTimingReader,
  formatLiveAction,
  type ReadPlanTiming,
} from "./planTimingLabels";

const Markdown = lazy(() => import("../../../components/ChatMarkdown"));
const STAGES = ["Done", "Now", "Next"] as const;

function TodoStep({
  item,
  steps,
  index,
  runStartedAtMs,
  paused,
  readPlanTiming,
}: {
  readonly item: PlanStep;
  readonly steps: DockSnapshot["plans"]["steps"];
  readonly index: number;
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly readPlanTiming: ReadPlanTiming;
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
            runStartedAtMs={runStartedAtMs}
            paused={paused}
            readPlanTiming={readPlanTiming}
          />
        ) : item.stage === "Next" ? (
          <PendingStepEstimateLabel
            step={item}
            steps={steps}
            runStartedAtMs={runStartedAtMs}
            paused={paused}
            readPlanTiming={readPlanTiming}
            fallback={DASH}
          />
        ) : (
          DASH
        )}
      </span>
    </li>
  );
}

export function SessionPlanTab({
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
  const readPlanTiming = createPlanTimingReader({
    steps: plans.steps,
    runStartedAtMs,
    paused,
    environmentId: threadMeta.environmentId,
  });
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
          <PlanProgressBar snapshot={snapshot} readPlanTiming={readPlanTiming} />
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
                        readPlanTiming={readPlanTiming}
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
