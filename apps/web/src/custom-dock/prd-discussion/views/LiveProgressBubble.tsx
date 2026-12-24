import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { ArrowUpRight, Check, CircleDot, Wrench } from "lucide-react";

import { Badge } from "../../../components/ui/badge";
import { Spinner } from "../../../components/ui/spinner";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { useEnvironmentThread } from "../../../state/threads";
import { deriveActivitySnapshot } from "../../core/activity";
import { derivePlanSnapshot } from "../../core/plans";
import { useDockCopy } from "../../host/panelContext";
import { ClockLabel, formatLiveAction } from "../../panels/session-glance/planTimingLabels";
import { MascotAvatar } from "../avatars/MascotAvatar";
import type {
  ActiveDiscussionStep,
  DiscussionParticipant,
  DiscussionStepStage,
} from "../hooks/usePrdDiscussionRun";

export interface LiveProgressBubbleProps {
  readonly step: ActiveDiscussionStep;
  readonly participant: DiscussionParticipant | undefined;
  readonly modelLabel: string;
  readonly onOpenThread: (threadId: string | null, environmentId?: EnvironmentId | null) => void;
}

function stageBadgeLabel(
  stage: DiscussionStepStage,
  round: number | null,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (stage) {
    case "discovery":
      return copy.prdRoomLiveStageDiscovery;
    case "proposal":
      return copy.prdRoomLiveStageProposal;
    case "issues":
      return copy.prdRoomLiveStageIssues;
    case "debate":
      return copy.prdRoomLiveStageDebate.replace("{round}", String(round ?? 1));
    case "merge":
      return copy.prdRoomLiveStageMerge.replace("{round}", String(round ?? 1));
    case "other":
      return copy.prdRoomLiveStageAgent;
  }
}

function stageFallbackDescription(
  stage: DiscussionStepStage,
  round: number | null,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (stage) {
    case "discovery":
      return copy.prdRoomLiveDescDiscovery;
    case "proposal":
      return copy.prdRoomLiveDescProposal;
    case "issues":
      return copy.prdRoomLiveDescIssues;
    case "debate":
      return copy.prdRoomLiveDescDebate.replace("{round}", String(round ?? 1));
    case "merge":
      return copy.prdRoomLiveDescMerge.replace("{round}", String(round ?? 1));
    case "other":
      return copy.prdRoomLiveDescStarting;
  }
}

export function LiveProgressBubble({
  step,
  participant,
  modelLabel,
  onOpenThread,
}: LiveProgressBubbleProps) {
  const copy = useDockCopy();
  const nowMinute = useNowMinute();
  const threadState = useEnvironmentThread(
    step.threadId !== null ? step.environmentId : null,
    step.threadId,
  );
  const projection = Option.getOrNull(threadState.data);
  const parsedMinuteMs = Date.parse(`${nowMinute}:00.000Z`);
  const nowMs = toServerClock(
    step.environmentId,
    Number.isFinite(parsedMinuteMs) ? parsedMinuteMs : step.startedAtMs,
  );
  const activity = projection !== null ? deriveActivitySnapshot(projection, nowMs) : null;
  const plans = projection !== null ? derivePlanSnapshot(projection, nowMs) : null;

  const liveLabel = activity !== null ? formatLiveAction(activity.liveAction, copy) : null;
  const stageLabel = stageBadgeLabel(step.stage, step.round, copy);
  const fallbackDesc = stageFallbackDescription(step.stage, step.round, copy);

  const displayLabel =
    participant !== undefined
      ? participant.isModerator && participant.label === "editor"
        ? copy.prdRoleDefaultModerator
        : participant.label
      : step.isModerator
        ? copy.prdRoleDefaultModerator
        : step.seatId;
  const avatarId = participant?.avatarId ?? (step.isModerator ? "glasses-purple" : "editor");
  const accentColor = participant?.color ?? (step.isModerator ? "#8b5cf6" : "#3b82f6");

  const planSteps = plans?.todoStatus === "provided" ? plans.steps : [];
  const donePlanCount = planSteps.filter((item) => item.stage === "Done").length;
  const totalPlanCount = planSteps.length;
  const planPercent = totalPlanCount > 0 ? Math.round((donePlanCount / totalPlanCount) * 100) : 0;

  const commandDetail =
    activity?.liveAction?.kind === "command" ? activity.liveAction.detail : null;
  const [commandPrefix, commandSuffix] = copy.actionCommand.split("{detail}");
  const toolCount = activity?.toolCount ?? 0;

  return (
    <article
      data-prd-live-progress-bubble={step.stepName}
      className="mx-auto flex w-full max-w-4xl items-start gap-2.5"
    >
      <div className="shrink-0 pt-0.5">
        <MascotAvatar avatarId={avatarId} color={accentColor} size={36} />
      </div>

      <div
        className="flex min-w-0 flex-1 flex-col gap-2 rounded-2xl rounded-tl-sm border border-border bg-card p-3 shadow-xs"
        style={{ borderLeftWidth: "3px", borderLeftColor: accentColor }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-foreground">{displayLabel}</span>
            {step.isModerator && (
              <Badge size="sm" variant="secondary">
                {copy.prdRoleModerator}
              </Badge>
            )}
            <span className="truncate font-mono text-2xs text-muted-foreground">{modelLabel}</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant="info">
              {stageLabel}
            </Badge>
            <span className="inline-flex items-center rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
              <ClockLabel
                elapsedMs={0}
                startedAtMs={step.startedAtMs}
                environmentId={step.environmentId}
              />
            </span>
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-lg border border-info/25 bg-info/6 px-2.5 py-2 text-xs">
          <span className="mt-0.5 shrink-0 text-info-foreground" aria-hidden="true">
            <Spinner size="sm" />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-medium break-words text-foreground">
              {commandDetail ? (
                <>
                  {commandPrefix}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-2xs">
                    {commandDetail}
                  </code>
                  {commandSuffix}
                </>
              ) : (
                (liveLabel ?? fallbackDesc)
              )}
            </div>
            {liveLabel !== null && <p className="text-2xs text-muted-foreground">{fallbackDesc}</p>}
          </div>
          {toolCount > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 font-mono text-2xs text-muted-foreground">
              <Wrench className="size-2.5" />
              {copy.prdRoomLiveToolCount.replace("{count}", String(toolCount))}
            </span>
          )}
        </div>

        {totalPlanCount > 0 && (
          <div
            data-prd-live-plan-steps=""
            className="flex flex-col gap-1.5 rounded-lg border border-border/80 bg-background/60 px-2.5 py-2"
          >
            <div className="flex items-center justify-between gap-2 text-2xs">
              <span className="font-medium text-muted-foreground">
                {copy.prdRoomLivePlanCount
                  .replace("{done}", String(donePlanCount))
                  .replace("{total}", String(totalPlanCount))}
              </span>
              <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-info-foreground transition-[width] duration-200"
                  style={{ width: `${planPercent}%` }}
                />
              </div>
            </div>
            <ol className="flex flex-col gap-1">
              {planSteps.map((planStep) => {
                const isDone = planStep.stage === "Done";
                const isNow = planStep.stage === "Now";
                return (
                  <li key={planStep.id} className="flex items-start gap-2 text-2xs leading-snug">
                    <span className="mt-0.5 shrink-0">
                      {isDone ? (
                        <Check className="size-3 text-success-foreground" />
                      ) : isNow ? (
                        <CircleDot className="size-3 text-info-foreground" />
                      ) : (
                        <span className="mt-0.5 block size-2.5 rounded-full border border-muted-foreground/50" />
                      )}
                    </span>
                    <span
                      className={
                        isNow
                          ? "font-medium text-foreground"
                          : isDone
                            ? "text-muted-foreground line-through"
                            : "text-muted-foreground"
                      }
                    >
                      {planStep.label}
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-2xs">
          <span className="font-mono text-muted-foreground">{step.stepName}</span>
          {step.threadId !== null && (
            <button
              type="button"
              onClick={() => onOpenThread(step.threadId, step.environmentId)}
              className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <span>{copy.prdRoomOpenThread}</span>
              <ArrowUpRight className="size-3" />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
