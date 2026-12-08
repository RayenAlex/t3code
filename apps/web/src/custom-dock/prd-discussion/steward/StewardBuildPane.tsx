import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AlertTriangle, Check, Play } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import { StewardEscalationCard } from "./StewardEscalationCard";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type { StewardBuildStepEntry, StewardBuildViewPayload, StewardTier } from "./stewardSchemas";
import { formatModelDisplayName } from "./stewardSteps";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardBuildPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly buildView: StewardBuildViewPayload | null;
  readonly activeGate: StewardActiveGate | null;
  readonly activeThreadsByStep: ReadonlyMap<
    string,
    {
      readonly stepName: string;
      readonly threadId: ThreadId | null;
      readonly environmentId: EnvironmentId;
      readonly startedAtMs: number;
    }
  >;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

function tierShortLabel(tier: StewardTier, copy: ReturnType<typeof useDockCopy>): string {
  switch (tier) {
    case "small":
      return copy.stewardTierSmallShort;
    case "medium":
      return copy.stewardTierMediumShort;
    case "large":
      return copy.stewardTierLargeShort;
  }
}

function stepMetadata(
  key: StewardBuildStepEntry["key"],
  index: number,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly idxLabel: string;
  readonly title: string;
  readonly defaultDesc: string;
} {
  switch (key) {
    case "implement":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardBuildStepImplementTitle,
        defaultDesc: copy.stewardBuildStepImplementDesc,
      };
    case "ce_tests":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardBuildStepCeTitle,
        defaultDesc: copy.stewardBuildStepCeDesc,
      };
    case "runtime_verify":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardBuildStepVerifyTitle,
        defaultDesc: copy.stewardBuildStepVerifyDesc,
      };
    case "spec_audit":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardBuildStepAuditTitle,
        defaultDesc: copy.stewardBuildStepAuditDesc,
      };
  }
}

export function StewardBuildPane({
  environmentId,
  runId,
  buildView,
  activeGate,
  activeThreadsByStep,
  onOpenThread,
}: StewardBuildPaneProps) {
  const copy = useDockCopy();

  const steps: ReadonlyArray<StewardBuildStepEntry> =
    buildView !== null && buildView.steps.length > 0 ? buildView.steps : [];

  const autoRunningStepKey = steps.find((s) => s.status === "running")?.key ?? null;
  const [expandedOverride, setExpandedOverride] = useState<{
    readonly autoKey: string | null;
    readonly key: string | null;
  }>({ autoKey: autoRunningStepKey, key: autoRunningStepKey });

  const expandedStepKey =
    expandedOverride.autoKey === autoRunningStepKey ? expandedOverride.key : autoRunningStepKey;

  const escalatedFromTier: StewardTier =
    activeGate?.kind === "escalation" && activeGate.data !== null
      ? activeGate.data.fromTier
      : buildView?.executionPlan?.floorTier &&
          buildView.executionPlan.floorTier !== buildView.executionPlan.effectiveTier
        ? buildView.executionPlan.floorTier
        : buildView?.executionPlan?.requestedTier &&
            buildView.executionPlan.requestedTier !== "auto" &&
            buildView.executionPlan.requestedTier !== buildView.executionPlan.effectiveTier
          ? buildView.executionPlan.requestedTier
          : buildView?.executionPlan?.effectiveTier === "large"
            ? "medium"
            : "small";

  const escalatedToTier: StewardTier =
    buildView?.executionPlan?.effectiveTier ??
    (activeGate?.kind === "escalation" && activeGate.data !== null
      ? activeGate.data.toTier
      : "medium");

  const escalatedReason =
    buildView?.escalationReason ??
    buildView?.executionPlan?.escalationReason ??
    (activeGate?.kind === "escalation" ? activeGate.data?.reason : undefined) ??
    "";

  const branchDisplay =
    buildView?.branch && buildView.baseRef
      ? copy.stewardBaseBranchLineage
          .replace("{base}", buildView.baseRef)
          .replace("{branch}", buildView.branch)
      : (buildView?.branch ?? "");

  return (
    <section data-steward-build-pane="" className="flex flex-col gap-4">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          onOpenThread={onOpenThread}
        />
      )}

      {environmentId !== null && activeGate?.kind === "escalation" && (
        <StewardEscalationCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
        />
      )}

      {buildView?.escalated === true && (
        <div
          role="status"
          data-steward-build-escalated=""
          className="flex items-start gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>
            {copy.stewardBuildEscalatedBanner
              .replace("{from}", tierShortLabel(escalatedFromTier, copy))
              .replace("{to}", tierShortLabel(escalatedToTier, copy))
              .replace("{reason}", escalatedReason)}
          </span>
        </div>
      )}

      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {copy.stewardJourneyBuildTitle}
          </h2>
          {branchDisplay !== "" && (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {branchDisplay}
            </span>
          )}
        </div>

        {steps.length === 0 ? (
          <div
            data-steward-build-waiting=""
            className="flex items-start gap-3.5 rounded-xl border border-info/45 bg-background px-4 py-3.5"
          >
            <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg border border-info/45 bg-info/12 text-xs font-bold text-info-foreground">
              <Play className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-foreground">
                {copy.stewardBuildStepImplementTitle}
              </div>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                {copy.stewardBuildWaitingSummary}
              </p>
            </div>
            <Badge variant="info">{copy.stewardBuildStatePending}</Badge>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {steps.map((step, idx) => {
              const meta = stepMetadata(step.key, idx, copy);
              const titleText =
                step.label && step.label.trim() !== "" ? step.label.trim() : meta.title;
              const liveTarget = activeThreadsByStep.get(step.key);
              const threadId =
                liveTarget?.threadId ?? (step.threadId ? (step.threadId as ThreadId) : null);
              const isRunning = step.status === "running" || step.status === "rework";
              const canExpand = isRunning || threadId !== null;
              const isExpanded = canExpand && expandedStepKey === step.key;

              const badgeLabel =
                step.status === "completed"
                  ? copy.stewardBuildStateDone
                  : step.status === "skipped"
                    ? copy.stewardBuildStateSkipped
                    : step.status === "failed"
                      ? copy.stewardBuildStateFailed
                      : step.status === "rework"
                        ? copy.stewardBuildStateRework
                        : isRunning
                          ? isExpanded
                            ? copy.stewardBuildStateRunningCollapse
                            : copy.stewardBuildStateRunningExpand
                          : copy.stewardBuildStatePending;

              const badgeVariant =
                step.status === "completed"
                  ? "success"
                  : step.status === "failed"
                    ? "error"
                    : step.status === "rework"
                      ? "warning"
                      : isRunning
                        ? "info"
                        : "secondary";

              const displayModelLabel = step.modelLabel
                ? formatModelDisplayName(step.modelLabel)
                : copy.stewardConfigModelPlaceholder;

              return (
                <div
                  key={step.key}
                  data-steward-build-card={step.key}
                  data-status={step.status}
                  className={cn(
                    "overflow-hidden rounded-xl border bg-background transition-colors",
                    isRunning ? "border-info/55" : "border-border",
                  )}
                >
                  <button
                    type="button"
                    disabled={!canExpand}
                    onClick={() => {
                      if (!canExpand) return;
                      setExpandedOverride({
                        autoKey: autoRunningStepKey,
                        key: isExpanded ? null : step.key,
                      });
                    }}
                    className={cn(
                      "grid w-full grid-cols-[28px_1fr_auto] items-start gap-3.5 px-4 py-3.5 text-left",
                      canExpand && "cursor-pointer hover:bg-muted/40",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-0.5 grid size-7 place-items-center rounded-lg border text-xs font-bold",
                        step.status === "completed"
                          ? "border-success/45 bg-success/12 text-success-foreground"
                          : isRunning
                            ? "border-info/45 bg-info/12 text-info-foreground"
                            : "border-border bg-card text-muted-foreground",
                      )}
                    >
                      {step.status === "completed" ? (
                        <Check className="size-4" />
                      ) : isRunning ? (
                        <Play className="size-3.5" />
                      ) : (
                        meta.idxLabel
                      )}
                    </span>

                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-foreground">
                        {titleText}
                      </div>
                      <p className="mt-1 line-clamp-2 text-sm leading-relaxed text-muted-foreground">
                        {step.summary || meta.defaultDesc}
                      </p>
                    </div>

                    <Badge variant={badgeVariant}>{badgeLabel}</Badge>
                  </button>

                  {isExpanded && environmentId !== null && (
                    <StewardLivePanel
                      environmentId={liveTarget?.environmentId ?? environmentId}
                      threadId={threadId}
                      runId={runId ?? undefined}
                      startedAtMs={liveTarget?.startedAtMs ?? 0}
                      modelLabel={displayModelLabel}
                      fallbackDescription={step.summary || meta.defaultDesc}
                      fallbackSubSteps={step.subSteps}
                      onOpenThread={onOpenThread}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
