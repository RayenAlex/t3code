import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLocale } from "gt-react";
import { CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { cn } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import type { StewardFailureDiagnostic } from "./stewardDiagnostics";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type {
  StewardContractCriticality,
  StewardContractVerifyMethod,
  StewardDesignViewPayload,
  StewardRunPhase,
} from "./stewardSchemas";
import type { StewardActiveGate, StewardRosterMemberState } from "./useChiefStewardRun";

export interface StewardDesignPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly designView: StewardDesignViewPayload | null;
  readonly runPhase?: StewardRunPhase | undefined;
  readonly runEndedAtMs?: number | null | undefined;
  readonly activeGate: StewardActiveGate | null;
  readonly latestFailure?: StewardFailureDiagnostic | null | undefined;
  readonly activeDesignMember: StewardRosterMemberState | null;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

const SKIPPED_DESIGN_DESC = {
  zh: "当前任务档位已跳过架构设计与方案拍板阶段，直接进入隔离分支编码与验证。",
  en: "Architecture design and decision gating were skipped for this tier; proceeding directly to isolated coding and verification.",
} as const;

function contractCriticalityLabel(
  criticality: StewardContractCriticality,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (criticality) {
    case "safety_data":
      return copy.stewardContractCriticalitySafety;
    case "core_behavior":
      return copy.stewardContractCriticalityCore;
    case "secondary":
      return copy.stewardContractCriticalitySecondary;
  }
}

function contractCriticalityVariant(
  criticality: StewardContractCriticality,
): "destructive" | "info" | "secondary" {
  switch (criticality) {
    case "safety_data":
      return "destructive";
    case "core_behavior":
      return "info";
    case "secondary":
      return "secondary";
  }
}

function contractVerifyMethodLabel(
  method: StewardContractVerifyMethod,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (method) {
    case "unit":
      return copy.stewardContractVerifyUnit;
    case "integration":
      return copy.stewardContractVerifyIntegration;
    case "ce_test":
      return copy.stewardContractVerifyCe;
    case "runtime_e2e":
      return copy.stewardContractVerifyRuntimeE2e;
    case "static_diff":
      return copy.stewardContractVerifyStaticDiff;
  }
}

function extractFailure(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem.trim() !== "") return problem;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return String(failure);
}

export function StewardDesignPane({
  environmentId,
  runId,
  designView,
  runPhase,
  runEndedAtMs,
  activeGate,
  latestFailure,
  activeDesignMember,
  onOpenThread,
}: StewardDesignPaneProps) {
  const copy = useDockCopy();
  const isRunStopped = runPhase === "cancelled";
  const isRunEnded = isRunStopped || runPhase === "done";
  const locale = useLocale();
  const isZh = locale.split("-")[0] === "zh";
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward decision answer",
    reportFailure: false,
  });

  const decisionOptions =
    activeGate?.kind === "decision" && activeGate.data !== null
      ? activeGate.data.options
      : (designView?.decisionQuestion.options ?? []);

  const defaultSelected =
    designView?.selectedOptionId ??
    decisionOptions.find((opt) => opt.recommended)?.id ??
    decisionOptions[0]?.id ??
    "";

  const gateKey =
    activeGate?.kind === "decision"
      ? `${activeGate.question.runId}:${activeGate.question.name}`
      : "none";
  const [trackedGateKey, setTrackedGateKey] = useState(gateKey);
  const [selectedOptionId, setSelectedOptionId] = useState(defaultSelected);
  const [note, setNote] = useState("");
  const [reviseOpen, setReviseOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveExpanded, setLiveExpanded] = useState(true);
  const [v4PlanOpen, setV4PlanOpen] = useState(false);

  if (trackedGateKey !== gateKey) {
    setTrackedGateKey(gateKey);
    setSelectedOptionId(defaultSelected);
    setNote("");
    setReviseOpen(false);
    setBusy(false);
    setError(null);
    setV4PlanOpen(false);
  }

  const designSlices =
    designView?.slices ??
    (activeGate?.kind === "decision" ? activeGate.data?.slices : undefined) ??
    [];
  const designContracts =
    designView?.contracts ??
    (activeGate?.kind === "decision" ? activeGate.data?.contracts : undefined) ??
    [];
  const globalInvariants =
    designView?.globalInvariants ??
    (activeGate?.kind === "decision" ? activeGate.data?.globalInvariants : undefined) ??
    [];
  const hasV4PlanDetails =
    designSlices.length > 0 || designContracts.length > 0 || globalInvariants.length > 0;

  const handleDecision = async (choice: "approve" | "revise_design" | "cancel") => {
    if (busy || environmentId === null || activeGate?.kind !== "decision" || !canAnswer) return;
    if (choice === "revise_design" && note.trim() === "") {
      setError(copy.stewardDesignRevisePlaceholder);
      return;
    }

    setBusy(true);
    setError(null);
    const reasonPayload =
      choice === "approve"
        ? note.trim() !== ""
          ? `${selectedOptionId}: ${note.trim()}`
          : selectedOptionId
        : note.trim();

    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
        ...(reasonPayload !== "" ? { reason: reasonPayload } : {}),
      },
    });

    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractFailure(result));
    }
  };

  const canRevise =
    activeGate?.kind === "decision" &&
    activeGate.data !== null &&
    activeGate.data.revision < activeGate.data.maxRevisions;

  const isSkipped = designView?.skipped === true && activeGate?.kind !== "decision";

  return (
    <section data-steward-design-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          failedStep={latestFailure}
          onOpenThread={onOpenThread}
        />
      )}

      {isSkipped ? (
        <div
          data-steward-design-skipped=""
          className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-base font-semibold text-foreground">
              {copy.stewardJourneyDesignTitle}
            </span>
            <Badge variant="secondary">{copy.stewardBuildStateSkipped}</Badge>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {SKIPPED_DESIGN_DESC[isZh ? "zh" : "en"]}
          </p>
          {designView.headline.trim() !== "" && (
            <p className="text-xs text-muted-foreground">{designView.headline}</p>
          )}
        </div>
      ) : (
        <>
          {designView === null ? (
            <div
              className={cn(
                "overflow-hidden rounded-xl border bg-card",
                isRunStopped ? "border-destructive/35" : "border-info/45",
              )}
            >
              <button
                type="button"
                onClick={() => setLiveExpanded((prev) => !prev)}
                className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left hover:bg-muted/40"
              >
                <div>
                  <div className="text-base font-semibold text-foreground">
                    {isRunStopped
                      ? copy.stewardDesignStoppedKicker
                      : copy.stewardDesignInProgressKicker}
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {isRunStopped
                      ? copy.stewardStoppedBannerDefaultReason
                      : copy.stewardDesignInProgressDesc}
                  </p>
                </div>
                <Badge variant={isRunStopped ? "error" : "info"}>
                  {isRunStopped
                    ? copy.stewardBuildStateStopped
                    : liveExpanded
                      ? copy.stewardBuildStateRunningCollapse
                      : copy.stewardBuildStateRunningExpand}
                </Badge>
              </button>

              {liveExpanded && environmentId !== null && activeDesignMember !== null && (
                <StewardLivePanel
                  environmentId={environmentId}
                  threadId={activeDesignMember.threadId}
                  runId={runId ?? undefined}
                  startedAtMs={activeDesignMember.startedAtMs}
                  endedAtMs={activeDesignMember.endedAtMs ?? runEndedAtMs ?? null}
                  isLive={!isRunEnded}
                  modelLabel={activeDesignMember.modelLabel}
                  fallbackDescription={activeDesignMember.doing}
                  onOpenThread={onOpenThread}
                />
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-3.5 rounded-xl border border-border bg-card p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-base font-semibold text-foreground">
                  {copy.stewardDesignKicker}
                </span>
                <Badge variant="success">
                  {copy.stewardDesignInterceptedPill.replace(
                    "{count}",
                    String(designView.interceptedRisksCount),
                  )}
                </Badge>
              </div>

              <div className="flex flex-col gap-2">
                {designView.highlights.map((item) => (
                  <div
                    key={`${item.title}:${item.detail}`}
                    className="flex items-start gap-2.5 rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm"
                  >
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-foreground" />
                    <div className="flex flex-wrap gap-1.5 leading-relaxed">
                      <strong className="text-foreground">{item.title}</strong>
                      <span className="text-muted-foreground">{item.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(activeGate?.kind === "decision" || designView !== null) && (
            <div
              data-steward-decision-card=""
              className="flex flex-col gap-3.5 rounded-xl border border-warning/45 bg-warning/8 p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-base font-semibold text-foreground">
                  {(activeGate?.kind === "decision" ? activeGate.data?.prompt : undefined) ??
                    designView?.decisionQuestion.prompt ??
                    copy.stewardDesignDecisionHeading}
                </h3>
                {designView?.approved && (
                  <Badge variant="success">{copy.stewardDesignApprovedBadge}</Badge>
                )}
              </div>

              {(activeGate?.kind === "decision"
                ? activeGate.data?.rationale
                : designView?.decisionQuestion.rationale) && (
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {activeGate?.kind === "decision"
                    ? activeGate.data?.rationale
                    : designView?.decisionQuestion.rationale}
                </p>
              )}

              {decisionOptions.length > 0 && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {decisionOptions.map((option) => {
                    const isSelected =
                      (designView?.approved ? designView.selectedOptionId : selectedOptionId) ===
                      option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        data-steward-decision-option={option.id}
                        disabled={activeGate?.kind !== "decision" || busy}
                        onClick={() => setSelectedOptionId(option.id)}
                        className={cn(
                          "flex flex-col gap-1.5 rounded-xl border bg-card p-3.5 text-left transition-colors",
                          isSelected
                            ? "border-primary ring-1 ring-primary/30"
                            : "border-border hover:bg-muted/40",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-foreground">
                            {option.title}
                          </span>
                          {(option.badge || option.recommended) && (
                            <Badge variant={option.recommended ? "success" : "secondary"}>
                              {option.badge || copy.stewardDecisionRecommended}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {option.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              )}

              {hasV4PlanDetails && (
                <div
                  data-steward-design-v4-plan=""
                  className="overflow-hidden rounded-xl border border-border bg-card"
                >
                  <button
                    type="button"
                    aria-expanded={v4PlanOpen}
                    data-steward-design-plan-toggle=""
                    onClick={() => setV4PlanOpen((prev) => !prev)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs hover:bg-muted/40"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {v4PlanOpen ? (
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="font-semibold text-foreground">
                        {copy.stewardDesignV4PlanToggle}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {designSlices.length > 0 && (
                        <Badge size="sm" variant="info">
                          {copy.stewardDesignV4SliceCount.replace(
                            "{count}",
                            String(designSlices.length),
                          )}
                        </Badge>
                      )}
                      {designContracts.length > 0 && (
                        <Badge size="sm" variant="secondary">
                          {copy.stewardDesignV4ContractCount.replace(
                            "{count}",
                            String(designContracts.length),
                          )}
                        </Badge>
                      )}
                    </div>
                  </button>

                  {v4PlanOpen && (
                    <div className="flex flex-col gap-3.5 border-t border-border bg-background/60 p-3.5">
                      {designSlices.length > 0 && (
                        <div className="flex flex-col gap-2">
                          <span className="text-xs font-semibold text-muted-foreground">
                            {copy.stewardDesignV4SlicesHeading}
                          </span>
                          <div className="flex flex-col gap-2">
                            {designSlices.map((slice) => (
                              <div
                                key={slice.id}
                                data-steward-design-slice={slice.id}
                                className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3 text-xs"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge size="sm" variant="outline">
                                      <span className="font-mono">{slice.id}</span>
                                    </Badge>
                                    <span className="font-semibold text-foreground">
                                      {slice.title}
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1">
                                    {slice.requiresTlaCe === true && (
                                      <Badge size="sm" variant="warning">
                                        {copy.stewardDesignV4SliceTlaCe}
                                      </Badge>
                                    )}
                                    {slice.requiresHeteroAudit === true && (
                                      <Badge size="sm" variant="info">
                                        {copy.stewardDesignV4SliceHeteroAudit}
                                      </Badge>
                                    )}
                                  </div>
                                </div>
                                <p className="leading-relaxed text-muted-foreground">
                                  {slice.goal}
                                </p>
                                <div className="flex flex-wrap items-center gap-3 text-2xs text-muted-foreground">
                                  {slice.contractIds.length > 0 && (
                                    <span className="font-mono">
                                      {copy.stewardDesignV4SliceContracts.replace(
                                        "{ids}",
                                        slice.contractIds.join(", "),
                                      )}
                                    </span>
                                  )}
                                  {slice.dependsOn.length > 0 && (
                                    <span className="font-mono">
                                      {copy.stewardDesignV4SliceDependsOn.replace(
                                        "{ids}",
                                        slice.dependsOn.join(", "),
                                      )}
                                    </span>
                                  )}
                                </div>
                                {slice.exitCriteria && slice.exitCriteria.length > 0 && (
                                  <ul className="list-disc space-y-0.5 pl-4 text-2xs text-muted-foreground">
                                    {slice.exitCriteria.map((criterion) => (
                                      <li key={criterion}>{criterion}</li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {designContracts.length > 0 && (
                        <div className="flex flex-col gap-2">
                          <span className="text-xs font-semibold text-muted-foreground">
                            {copy.stewardDesignV4ContractsHeading}
                          </span>
                          <div className="flex flex-col gap-2">
                            {designContracts.map((contract) => (
                              <div
                                key={contract.id}
                                data-steward-design-contract={contract.id}
                                className={cn(
                                  "flex flex-col gap-1 rounded-lg border p-3 text-xs",
                                  contract.criticality === "safety_data"
                                    ? "border-destructive/40 bg-destructive/5"
                                    : "border-border bg-card",
                                )}
                              >
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge size="sm" variant="outline">
                                    <span className="font-mono">{contract.id}</span>
                                  </Badge>
                                  <Badge
                                    size="sm"
                                    variant={contractCriticalityVariant(contract.criticality)}
                                  >
                                    {contractCriticalityLabel(contract.criticality, copy)}
                                  </Badge>
                                  <Badge size="sm" variant="secondary">
                                    {contractVerifyMethodLabel(contract.verifyMethod, copy)}
                                  </Badge>
                                </div>
                                <p className="leading-relaxed text-foreground">
                                  {contract.behavior}
                                </p>
                                <p className="text-2xs leading-relaxed text-muted-foreground">
                                  {copy.stewardContractEvidenceLabel.replace(
                                    "{spec}",
                                    contract.evidenceSpec,
                                  )}
                                </p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {globalInvariants.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <span className="text-xs font-semibold text-muted-foreground">
                            {copy.stewardDesignV4InvariantsHeading}
                          </span>
                          <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-foreground">
                            {globalInvariants.map((inv) => (
                              <li key={inv}>{inv}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeGate?.kind === "decision" && (
                <div className="flex flex-col gap-2.5">
                  <Textarea
                    rows={2}
                    value={note}
                    disabled={busy}
                    placeholder={
                      reviseOpen
                        ? copy.stewardDesignRevisePlaceholder
                        : copy.stewardDesignNotePlaceholder
                    }
                    onChange={(event) => {
                      setNote(event.target.value);
                      setError(null);
                    }}
                  />

                  {!canAnswer && (
                    <div className="text-sm text-warning-foreground">
                      {copy.stewardPermissionDenied}
                    </div>
                  )}

                  {error !== null && <div className="text-sm text-destructive">{error}</div>}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      {copy.stewardDesignDecisionFallback}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!canAnswer || busy}
                        onClick={() => void handleDecision("cancel")}
                      >
                        {copy.stewardDesignCancelBtn}
                      </Button>
                      {canRevise && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={!canAnswer || busy}
                          onClick={() => {
                            if (!reviseOpen) setReviseOpen(true);
                            else void handleDecision("revise_design");
                          }}
                        >
                          {copy.stewardDesignReviseBtn}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="default"
                        variant="default"
                        data-steward-design-approve=""
                        disabled={!canAnswer || busy}
                        onClick={() => void handleDecision("approve")}
                      >
                        {busy ? copy.stewardSubmittingGate : copy.stewardDesignApproveBtn}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
