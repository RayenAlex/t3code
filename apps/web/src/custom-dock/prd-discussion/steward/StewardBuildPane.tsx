import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Check, Play } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type { StewardBuildStepEntry, StewardBuildViewPayload } from "./stewardSchemas";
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

const DEFAULT_STEPS_ORDER: ReadonlyArray<StewardBuildStepEntry["key"]> = [
  "implement",
  "ce_tests",
  "runtime_verify",
  "spec_audit",
];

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
  const [expandedStepKey, setExpandedStepKey] = useState<string | null>(null);

  const steps: ReadonlyArray<StewardBuildStepEntry> = DEFAULT_STEPS_ORDER.map((key, idx) => {
    const found = buildView?.steps.find((s) => s.key === key);
    if (found) return found;
    return {
      key,
      status: idx === 0 ? "running" : "pending",
      summary:
        idx === 0 ? copy.stewardBuildWaitingSummary : stepMetadata(key, idx, copy).defaultDesc,
      threadId: activeThreadsByStep.get(key)?.threadId ?? null,
      modelLabel: null,
    };
  });

  return (
    <section data-steward-build-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          onOpenThread={onOpenThread}
        />
      )}

      <div className="flex flex-col gap-2">
        {steps.map((step, idx) => {
          const meta = stepMetadata(step.key, idx, copy);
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
                  setExpandedStepKey(isExpanded ? null : step.key);
                }}
                className={cn(
                  "grid w-full grid-cols-[24px_1fr_auto] items-center gap-3 px-3.5 py-2.5 text-left",
                  canExpand && "cursor-pointer hover:bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "grid size-6 place-items-center rounded-md border text-xs font-bold",
                    step.status === "completed"
                      ? "border-success/45 bg-success/12 text-success-foreground"
                      : isRunning
                        ? "border-info/45 bg-info/12 text-info-foreground"
                        : "border-border bg-card text-muted-foreground",
                  )}
                >
                  {step.status === "completed" ? (
                    <Check className="size-3.5" />
                  ) : isRunning ? (
                    <Play className="size-3" />
                  ) : (
                    meta.idxLabel
                  )}
                </span>

                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-foreground">{meta.title}</div>
                  <p className="mt-0.5 line-clamp-2 text-2xs text-muted-foreground">
                    {step.summary || meta.defaultDesc}
                  </p>
                </div>

                <Badge size="sm" variant={badgeVariant}>
                  {badgeLabel}
                </Badge>
              </button>

              {isExpanded && environmentId !== null && (
                <StewardLivePanel
                  environmentId={liveTarget?.environmentId ?? environmentId}
                  threadId={threadId}
                  runId={runId ?? undefined}
                  startedAtMs={liveTarget?.startedAtMs ?? 0}
                  modelLabel={step.modelLabel ?? copy.stewardConfigModelPlaceholder}
                  fallbackDescription={step.summary || meta.defaultDesc}
                  fallbackSubSteps={step.subSteps}
                  onOpenThread={onOpenThread}
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
