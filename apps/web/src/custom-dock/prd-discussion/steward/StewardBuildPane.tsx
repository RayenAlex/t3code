import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { AlertTriangle, Check, Play, XCircle } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import {
  stewardFailureClassBadgeVariant,
  stewardFailureClassLabel,
  type StewardFailureDiagnostic,
} from "./stewardDiagnostics";
import { StewardEscalationCard } from "./StewardEscalationCard";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type {
  StewardAuditPhase,
  StewardBuildStepEntry,
  StewardBuildViewPayload,
  StewardFindingCategory,
  StewardFindingStatus,
  StewardFindingView,
  StewardObligationStatus,
  StewardRunPhase,
  StewardSliceStatus,
  StewardTier,
} from "./stewardSchemas";
import { formatModelDisplayName, parseStewardStepName } from "./stewardSteps";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardBuildPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly buildView: StewardBuildViewPayload | null;
  readonly runPhase?: StewardRunPhase | undefined;
  readonly runPaused?: boolean | undefined;
  readonly runEndedAtMs?: number | null | undefined;
  readonly activeGate: StewardActiveGate | null;
  readonly latestFailure?: StewardFailureDiagnostic | null | undefined;
  readonly activeThreadsByStep: ReadonlyMap<
    string,
    {
      readonly stepName: string;
      readonly stepStatus?: WorkflowStep["status"] | null | undefined;
      readonly threadId: ThreadId | null;
      readonly environmentId: EnvironmentId;
      readonly startedAtMs: number;
      readonly endedAtMs?: number | null | undefined;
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

function auditPhaseMeta(
  phase: StewardAuditPhase,
  copy: ReturnType<typeof useDockCopy>,
): { readonly label: string; readonly variant: "info" | "warning" | "secondary" } {
  switch (phase) {
    case "initial":
      return { label: copy.stewardBuildAuditPhaseInitial, variant: "info" };
    case "recheck":
      return { label: copy.stewardBuildAuditPhaseRecheck, variant: "warning" };
    case "integration":
      return { label: copy.stewardBuildAuditPhaseIntegration, variant: "secondary" };
  }
}

function sliceStatusMeta(
  status: StewardSliceStatus,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "success" | "info" | "secondary" | "error" | "warning";
} {
  switch (status) {
    case "completed":
      return { label: copy.stewardBuildSliceStatusCompleted, variant: "success" };
    case "waived":
      return { label: copy.stewardBuildSliceStatusWaived, variant: "warning" };
    case "running":
      return { label: copy.stewardBuildSliceStatusRunning, variant: "info" };
    case "pending":
      return { label: copy.stewardBuildSliceStatusPending, variant: "secondary" };
    case "failed":
      return { label: copy.stewardBuildSliceStatusFailed, variant: "error" };
    case "rolled_back":
      return { label: copy.stewardBuildSliceStatusRolledBack, variant: "warning" };
  }
}

function findingCategoryMeta(
  category: StewardFindingCategory,
  copy: ReturnType<typeof useDockCopy>,
): { readonly label: string; readonly variant: "destructive" | "error" | "warning" | "secondary" } {
  switch (category) {
    case "safety_data":
      return { label: copy.stewardFindingCategorySafetyData, variant: "destructive" };
    case "contract_violation":
      return { label: copy.stewardFindingCategoryContract, variant: "error" };
    case "regression":
      return { label: copy.stewardFindingCategoryRegression, variant: "error" };
    case "missing_evidence":
      return { label: copy.stewardFindingCategoryEvidence, variant: "warning" };
    case "advisory":
      return { label: copy.stewardFindingCategoryAdvisory, variant: "secondary" };
  }
}

function findingStatusMeta(
  status: StewardFindingStatus,
  severity: StewardFindingView["severity"],
  copy: ReturnType<typeof useDockCopy>,
): { readonly label: string; readonly variant: "error" | "warning" | "success" | "secondary" } {
  switch (status) {
    case "open":
      return {
        label: copy.stewardFindingStatusOpen,
        variant: severity === "blocker" ? "error" : "warning",
      };
    case "closed":
      return { label: copy.stewardFindingStatusClosed, variant: "success" };
    case "waived":
      return { label: copy.stewardFindingStatusWaived, variant: "warning" };
    case "deferred":
      return { label: copy.stewardFindingStatusDeferred, variant: "secondary" };
  }
}

function findingSortRank(finding: StewardFindingView): number {
  const statusRank =
    finding.status === "open"
      ? 0
      : finding.status === "deferred"
        ? 1
        : finding.status === "waived"
          ? 2
          : 3;
  const safetyBoost =
    finding.category === "safety_data" || finding.safetyProtected === true ? 0 : 1;
  const severityBoost = finding.severity === "blocker" ? 0 : 1;
  return statusRank * 10 + safetyBoost * 2 + severityBoost;
}

function doesStepNameMatchBuildScope(
  stepName: string,
  activeSliceId: string | null | undefined,
  auditPhase: StewardAuditPhase | null | undefined,
): boolean {
  const trimmedSliceId = typeof activeSliceId === "string" ? activeSliceId.trim() : "";
  const targetIntegration =
    trimmedSliceId.toLowerCase() === "integration" ||
    (trimmedSliceId === "" && auditPhase === "integration");
  const targetSliceId = !targetIntegration && trimmedSliceId !== "" ? trimmedSliceId : null;
  if (!targetIntegration && targetSliceId === null) return true;
  const parsed = parseStewardStepName(stepName);
  if (parsed === null) return true;
  if (targetIntegration) {
    return "integration" in parsed && parsed.integration === true;
  }
  return (
    "sliceId" in parsed &&
    typeof parsed.sliceId === "string" &&
    parsed.sliceId.toLowerCase() === targetSliceId!.toLowerCase()
  );
}

function obligationStatusMeta(
  status: StewardObligationStatus,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "success" | "info" | "secondary" | "error" | "warning" | "destructive";
} {
  switch (status) {
    case "passed":
      return { label: copy.stewardObligationStatusPassed, variant: "success" };
    case "pending":
      return { label: copy.stewardObligationStatusPending, variant: "info" };
    case "deferred":
      return { label: copy.stewardObligationStatusDeferred, variant: "secondary" };
    case "failed_product":
      return { label: copy.stewardObligationStatusFailedProduct, variant: "error" };
    case "missing_evidence":
      return { label: copy.stewardObligationStatusMissingEvidence, variant: "warning" };
    case "env_unavailable":
      return { label: copy.stewardObligationStatusEnvUnavailable, variant: "destructive" };
    case "stale":
      return { label: copy.stewardObligationStatusStale, variant: "warning" };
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
    case "host_verify":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardBuildStepHostVerifyTitle,
        defaultDesc: copy.stewardBuildStepHostVerifyDesc,
      };
    case "runtime_verify":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardBuildStepVerifyTitle,
        defaultDesc: copy.stewardBuildStepVerifyDesc,
      };
    case "evidence_verify":
      return {
        idxLabel: String(index + 1),
        title: copy.stewardStepEvidenceVerify,
        defaultDesc: copy.stewardBuildStepEvidenceVerifyDesc,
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
  runPhase,
  runPaused = false,
  runEndedAtMs,
  activeGate,
  latestFailure,
  activeThreadsByStep,
  onOpenThread,
}: StewardBuildPaneProps) {
  const copy = useDockCopy();
  const isRunStopped = runPhase === "cancelled";
  const isRunEnded = isRunStopped || runPhase === "done";
  const isRunPaused = runPaused && !isRunEnded;

  const baseSteps: ReadonlyArray<StewardBuildStepEntry> =
    buildView !== null && buildView.steps.length > 0 ? buildView.steps : [];
  const rawEvidenceLiveTarget = activeThreadsByStep.get("evidence_verify");
  const evidenceLiveTarget =
    rawEvidenceLiveTarget !== undefined &&
    doesStepNameMatchBuildScope(
      rawEvidenceLiveTarget.stepName,
      buildView?.activeSliceId,
      buildView?.auditPhase,
    )
      ? rawEvidenceLiveTarget
      : undefined;
  const shouldInjectEvidenceStep =
    baseSteps.length > 0 &&
    !baseSteps.some((s) => s.key === "evidence_verify") &&
    !isRunEnded &&
    !isRunPaused &&
    evidenceLiveTarget?.stepStatus === "running";
  const steps: ReadonlyArray<StewardBuildStepEntry> = shouldInjectEvidenceStep
    ? (() => {
        const auditIndex = baseSteps.findIndex((s) => s.key === "spec_audit");
        const entry: StewardBuildStepEntry = {
          key: "evidence_verify",
          status: "running",
          summary: copy.stewardBuildStepEvidenceVerifyDesc,
          threadId: evidenceLiveTarget.threadId,
        };
        if (auditIndex < 0) return [...baseSteps, entry];
        return [...baseSteps.slice(0, auditIndex), entry, ...baseSteps.slice(auditIndex)];
      })()
    : baseSteps;

  const resolvedSteps = steps.map((step) => {
    const rawLiveTarget = activeThreadsByStep.get(step.key);
    const liveTarget =
      rawLiveTarget !== undefined &&
      doesStepNameMatchBuildScope(
        rawLiveTarget.stepName,
        buildView?.activeSliceId,
        buildView?.auditPhase,
      )
        ? rawLiveTarget
        : undefined;
    const threadId =
      liveTarget !== undefined
        ? liveTarget.threadId
        : step.threadId
          ? (step.threadId as ThreadId)
          : null;
    const effectiveStatus =
      isRunStopped && (step.status === "running" || step.status === "rework")
        ? "stopped"
        : runPhase === "done" && (step.status === "running" || step.status === "rework")
          ? "completed"
          : isRunPaused && liveTarget?.stepStatus === "failed"
            ? "failed"
            : isRunPaused && (step.status === "running" || step.status === "rework")
              ? "paused"
              : !isRunEnded &&
                  !isRunPaused &&
                  step.status === "pending" &&
                  liveTarget?.stepStatus === "running"
                ? "running"
                : step.status;
    const isRunning =
      !isRunEnded &&
      !isRunPaused &&
      (effectiveStatus === "running" || effectiveStatus === "rework");
    return {
      step,
      liveTarget,
      threadId,
      effectiveStatus,
      isRunning,
    };
  });

  const autoRunningStepKey =
    isRunEnded || isRunPaused
      ? null
      : (resolvedSteps.find((item) => item.effectiveStatus === "running")?.step.key ?? null);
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

  const slices = buildView?.slices ?? [];
  const completedSliceCount = slices.filter(
    (slice) => slice.status === "completed" || slice.status === "waived",
  ).length;
  const auditPhase = buildView?.auditPhase ?? null;
  const auditBadge = auditPhase !== null ? auditPhaseMeta(auditPhase, copy) : null;
  const obligations = buildView?.obligations ?? [];
  const activeFailureCategory = buildView?.failureClass ?? null;
  const findings = buildView?.findings ?? [];
  const sortedFindings = [...findings].sort((a, b) => findingSortRank(a) - findingSortRank(b));
  const openFindingsCount = findings.filter((f) => f.status === "open").length;
  const closedFindingsCount = findings.filter((f) => f.status === "closed").length;
  const waivedFindingsCount = findings.filter((f) => f.status === "waived").length;
  const deferredFindingsCount = findings.filter((f) => f.status === "deferred").length;

  return (
    <section data-steward-build-pane="" className="flex flex-col gap-4">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          failedStep={latestFailure}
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

      {slices.length > 0 && (
        <div
          data-steward-slice-chain=""
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {copy.stewardBuildSliceChainTitle}
            </span>
            <Badge size="sm" variant={completedSliceCount === slices.length ? "success" : "info"}>
              {copy.stewardBuildSliceChainProgress
                .replace("{done}", String(completedSliceCount))
                .replace("{total}", String(slices.length))}
            </Badge>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {slices.map((slice) => {
              const statusInfo = sliceStatusMeta(slice.status, copy);
              const isActiveSlice =
                !isRunEnded &&
                (buildView?.activeSliceId === slice.id || slice.status === "running");
              const rawCheckpointSha =
                slice.checkpointSha ??
                (slice.status === "completed" || slice.status === "waived"
                  ? slice.commitSha
                  : null);
              const shortCheckpoint = rawCheckpointSha?.slice(0, 7) ?? null;
              const sliceOpenCount =
                slice.openFindingsCount ??
                findings.filter((f) => f.sliceId === slice.id && f.status === "open").length;
              const sliceAuditRounds = slice.auditRounds ?? slice.round ?? 0;
              return (
                <div
                  key={slice.id}
                  data-steward-slice-item={slice.id}
                  data-slice-status={slice.status}
                  data-slice-active={isActiveSlice ? "true" : undefined}
                  className={cn(
                    "flex flex-col gap-1.5 rounded-lg border p-3 text-xs",
                    isActiveSlice
                      ? "border-info/55 bg-info/6"
                      : slice.status === "completed"
                        ? "border-success/40 bg-success/5"
                        : slice.status === "waived"
                          ? "border-warning/45 bg-warning/6"
                          : slice.status === "failed" || slice.status === "rolled_back"
                            ? "border-destructive/35 bg-destructive/5"
                            : "border-border bg-background",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-foreground">{slice.id}</span>
                    <Badge size="sm" variant={statusInfo.variant}>
                      {statusInfo.label}
                    </Badge>
                  </div>
                  <div className="truncate font-medium text-foreground">{slice.title}</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {shortCheckpoint !== null && (
                      <Badge size="sm" variant="outline" data-steward-slice-checkpoint={slice.id}>
                        <span className="font-mono">
                          {copy.stewardBuildSliceCheckpoint.replace("{sha}", shortCheckpoint)}
                        </span>
                      </Badge>
                    )}
                    {sliceOpenCount > 0 && (
                      <Badge size="sm" variant="error" data-steward-slice-open-findings={slice.id}>
                        {copy.stewardBuildSliceOpenFindings.replace(
                          "{count}",
                          String(sliceOpenCount),
                        )}
                      </Badge>
                    )}
                    {sliceAuditRounds > 0 && (
                      <span className="text-2xs text-muted-foreground">
                        {copy.stewardBuildSliceAuditRounds.replace(
                          "{count}",
                          String(sliceAuditRounds),
                        )}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {copy.stewardJourneyBuildTitle}
            </h2>
            {auditBadge !== null && auditPhase !== null && (
              <Badge
                size="sm"
                variant={auditBadge.variant}
                data-steward-build-audit-phase={auditPhase}
              >
                {auditBadge.label}
              </Badge>
            )}
            {activeFailureCategory !== null && (
              <Badge
                size="sm"
                variant={stewardFailureClassBadgeVariant(activeFailureCategory)}
                data-steward-build-failure-code={activeFailureCategory}
              >
                {stewardFailureClassLabel(activeFailureCategory, copy)}
              </Badge>
            )}
          </div>
          {branchDisplay !== "" && (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {branchDisplay}
            </span>
          )}
        </div>

        {steps.length === 0 ? (
          <div
            data-steward-build-waiting=""
            className={cn(
              "flex items-start gap-3.5 rounded-xl border bg-background px-4 py-3.5",
              isRunStopped ? "border-border" : isRunPaused ? "border-warning/45" : "border-info/45",
            )}
          >
            <span
              className={cn(
                "mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg border text-xs font-bold",
                isRunStopped
                  ? "border-destructive/35 bg-destructive/10 text-destructive"
                  : isRunPaused
                    ? "border-warning/45 bg-warning/12 text-warning-foreground"
                    : "border-info/45 bg-info/12 text-info-foreground",
              )}
            >
              {isRunStopped ? (
                <XCircle className="size-4" />
              ) : isRunPaused ? (
                <AlertTriangle className="size-4" />
              ) : (
                <Play className="size-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-foreground">
                {copy.stewardBuildStepImplementTitle}
              </div>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                {isRunStopped
                  ? copy.stewardStoppedBannerDefaultReason
                  : isRunPaused
                    ? copy.stewardPausedBannerDefaultReason
                    : copy.stewardBuildWaitingSummary}
              </p>
            </div>
            <Badge variant={isRunStopped ? "error" : isRunPaused ? "warning" : "info"}>
              {isRunStopped
                ? copy.stewardBuildStateStopped
                : isRunPaused
                  ? copy.stewardBuildStatePaused
                  : copy.stewardBuildStatePending}
            </Badge>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {resolvedSteps.map(
              ({ step, liveTarget, threadId, effectiveStatus, isRunning }, idx) => {
                const meta = stepMetadata(step.key, idx, copy);
                const titleText =
                  step.label && step.label.trim() !== "" ? step.label.trim() : meta.title;
                const canExpand = isRunning || threadId !== null;
                const isExpanded = canExpand && expandedStepKey === step.key;

                const badgeLabel =
                  effectiveStatus === "completed"
                    ? copy.stewardBuildStateDone
                    : effectiveStatus === "skipped"
                      ? copy.stewardBuildStateSkipped
                      : effectiveStatus === "stopped"
                        ? copy.stewardBuildStateStopped
                        : effectiveStatus === "paused"
                          ? copy.stewardBuildStatePaused
                          : effectiveStatus === "failed"
                            ? copy.stewardBuildStateFailed
                            : effectiveStatus === "rework"
                              ? copy.stewardBuildStateRework
                              : isRunning
                                ? isExpanded
                                  ? copy.stewardBuildStateRunningCollapse
                                  : copy.stewardBuildStateRunningExpand
                                : copy.stewardBuildStatePending;

                const badgeVariant =
                  effectiveStatus === "completed"
                    ? "success"
                    : effectiveStatus === "stopped" || effectiveStatus === "failed"
                      ? "error"
                      : effectiveStatus === "paused" || effectiveStatus === "rework"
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
                    data-status={effectiveStatus}
                    className={cn(
                      "overflow-hidden rounded-xl border bg-background transition-colors",
                      isRunning
                        ? "border-info/55"
                        : effectiveStatus === "stopped"
                          ? "border-destructive/35"
                          : "border-border",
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
                          effectiveStatus === "completed"
                            ? "border-success/45 bg-success/12 text-success-foreground"
                            : effectiveStatus === "stopped"
                              ? "border-destructive/35 bg-destructive/10 text-destructive"
                              : isRunning
                                ? "border-info/45 bg-info/12 text-info-foreground"
                                : "border-border bg-card text-muted-foreground",
                        )}
                      >
                        {effectiveStatus === "completed" ? (
                          <Check className="size-4" />
                        ) : effectiveStatus === "stopped" ? (
                          <XCircle className="size-4" />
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
                        endedAtMs={liveTarget?.endedAtMs ?? runEndedAtMs ?? null}
                        isLive={isRunning}
                        modelLabel={displayModelLabel}
                        fallbackDescription={step.summary || meta.defaultDesc}
                        fallbackSubSteps={step.subSteps}
                        onOpenThread={onOpenThread}
                      />
                    )}
                  </div>
                );
              },
            )}
          </div>
        )}
      </div>

      {sortedFindings.length > 0 && (
        <div
          data-steward-build-findings=""
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {copy.stewardBuildFindingsTitle}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {openFindingsCount > 0 && (
                <Badge size="sm" variant="error">
                  {copy.stewardBuildFindingsOpenBadge.replace("{count}", String(openFindingsCount))}
                </Badge>
              )}
              {closedFindingsCount > 0 && (
                <Badge size="sm" variant="success">
                  {copy.stewardBuildFindingsClosedBadge.replace(
                    "{count}",
                    String(closedFindingsCount),
                  )}
                </Badge>
              )}
              {waivedFindingsCount > 0 && (
                <Badge size="sm" variant="warning">
                  {copy.stewardBuildFindingsWaivedBadge.replace(
                    "{count}",
                    String(waivedFindingsCount),
                  )}
                </Badge>
              )}
              {deferredFindingsCount > 0 && (
                <Badge size="sm" variant="secondary">
                  {copy.stewardBuildFindingsDeferredBadge.replace(
                    "{count}",
                    String(deferredFindingsCount),
                  )}
                </Badge>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {sortedFindings.map((finding) => {
              const catMeta = findingCategoryMeta(finding.category, copy);
              const statMeta = findingStatusMeta(finding.status, finding.severity, copy);
              const isSafety =
                finding.category === "safety_data" || finding.safetyProtected === true;
              return (
                <div
                  key={finding.id}
                  data-steward-finding-id={finding.id}
                  data-finding-status={finding.status}
                  data-finding-category={finding.category}
                  className={cn(
                    "flex flex-col gap-1.5 rounded-lg border p-3 text-xs",
                    isSafety && finding.status === "open"
                      ? "border-destructive/50 bg-destructive/6"
                      : finding.status === "open"
                        ? "border-warning/40 bg-warning/6"
                        : "border-border bg-background",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant="outline">
                        <span className="font-mono">{finding.id}</span>
                      </Badge>
                      <Badge size="sm" variant="secondary">
                        <span className="font-mono">{finding.sliceId}</span>
                      </Badge>
                      {finding.contractId !== null && finding.contractId.trim() !== "" && (
                        <Badge size="sm" variant="outline">
                          <span className="font-mono">{finding.contractId}</span>
                        </Badge>
                      )}
                      <Badge size="sm" variant={catMeta.variant}>
                        {catMeta.label}
                      </Badge>
                      {finding.safetyProtected === true && finding.category !== "safety_data" && (
                        <Badge size="sm" variant="destructive">
                          {copy.stewardFindingCategorySafetyData}
                        </Badge>
                      )}
                      <Badge size="sm" variant={statMeta.variant}>
                        {statMeta.label}
                      </Badge>
                    </div>
                    <span className="text-2xs text-muted-foreground">
                      {finding.closedInRound != null
                        ? `${copy.stewardFindingRoundLabel.replace("{round}", String(finding.openedInRound))} · ${copy.stewardFindingClosedRoundLabel.replace("{round}", String(finding.closedInRound))}`
                        : copy.stewardFindingRoundLabel.replace(
                            "{round}",
                            String(finding.openedInRound),
                          )}
                    </span>
                  </div>

                  <p className="font-medium leading-relaxed text-foreground">{finding.summary}</p>

                  {finding.evidence.trim() !== "" && (
                    <p className="leading-relaxed text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {copy.stewardFindingEvidenceLabel}{" "}
                      </span>
                      {finding.evidence}
                    </p>
                  )}

                  {finding.closeCondition.trim() !== "" && (
                    <p
                      data-steward-finding-close-condition={finding.id}
                      className="leading-relaxed text-muted-foreground"
                    >
                      <span className="font-medium text-foreground">
                        {copy.stewardFindingCloseConditionLabel}{" "}
                      </span>
                      {finding.closeCondition}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {obligations.length > 0 && (
        <div
          data-steward-build-obligations=""
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {copy.stewardBuildObligationsTitle}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  "passed",
                  "pending",
                  "deferred",
                  "failed_product",
                  "missing_evidence",
                  "env_unavailable",
                  "stale",
                ] as const
              ).map((statusKey) => {
                const count = obligations.filter((o) => o.status === statusKey).length;
                if (count === 0) return null;
                const meta = obligationStatusMeta(statusKey, copy);
                return (
                  <Badge
                    key={statusKey}
                    size="sm"
                    variant={meta.variant}
                    data-steward-obligation-count={statusKey}
                  >
                    {meta.label} · {count}
                  </Badge>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {obligations.map((obl) => {
              const statusMeta = obligationStatusMeta(obl.status, copy);
              const shortSha = obl.latestCommitSha ? obl.latestCommitSha.slice(0, 8) : null;
              return (
                <div
                  key={obl.obligationId}
                  data-steward-obligation-id={obl.obligationId}
                  data-obligation-status={obl.status}
                  className={cn(
                    "flex flex-col gap-1.5 rounded-lg border p-3 text-xs",
                    obl.status === "failed_product" || obl.status === "env_unavailable"
                      ? "border-destructive/45 bg-destructive/6"
                      : obl.status === "passed"
                        ? "border-success/35 bg-success/5"
                        : obl.status === "missing_evidence" || obl.status === "stale"
                          ? "border-warning/40 bg-warning/6"
                          : "border-border bg-background",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant="outline">
                        <span className="font-mono">{obl.obligationId}</span>
                      </Badge>
                      <Badge size="sm" variant="secondary">
                        <span className="font-mono">{obl.ownerSliceId}</span>
                      </Badge>
                      {obl.safetyProtected && (
                        <Badge size="sm" variant="destructive">
                          {copy.stewardObligationSafetyBadge}
                        </Badge>
                      )}
                      <Badge size="sm" variant={statusMeta.variant}>
                        {statusMeta.label}
                      </Badge>
                      {shortSha !== null && (
                        <Badge
                          size="sm"
                          variant={obl.latestWorktreeClean === false ? "warning" : "outline"}
                          data-obligation-sha={obl.latestCommitSha}
                        >
                          <span className="font-mono">
                            {(obl.latestWorktreeClean === false
                              ? copy.stewardObligationShaDirty
                              : copy.stewardObligationShaBound
                            ).replace("{sha}", shortSha)}
                          </span>
                        </Badge>
                      )}
                    </div>
                  </div>
                  <p className="font-medium leading-relaxed text-foreground">{obl.description}</p>
                  {obl.latestSummary && obl.latestSummary.trim() !== "" && (
                    <p className="leading-relaxed text-muted-foreground">{obl.latestSummary}</p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
