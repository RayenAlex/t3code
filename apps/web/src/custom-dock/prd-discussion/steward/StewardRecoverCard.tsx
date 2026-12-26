import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { useGT } from "gt-react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  GitBranch,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useRef, useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { cn } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import { formatRecoveryFailureReason } from "../execution/recoveryFormatting";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { ModelSpec } from "../schemas";
import {
  classifyStewardFailure,
  detectStewardFailureClass,
  formatStewardFailureDetail,
  stewardFailureBadgeVariant,
  stewardFailureClassBadgeVariant,
  stewardFailureClassLabel,
  stewardFailureKindLabel,
  stripStewardRetrySuffix,
  type StewardFailureDiagnostic,
  type StewardFailureKind,
} from "./stewardDiagnostics";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import type { StewardFindingCategory, StewardRecoverQuestionData } from "./stewardSchemas";
import { isPreflightStepPath, toModelKey } from "./stewardSteps";
import { allowedRecoveryChoicesForFailureClass } from "../workflow/v6/kernel";

export interface StewardRecoverCardProps {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly data: StewardRecoverQuestionData | null;
  readonly failedStep?: StewardFailureDiagnostic | null | undefined;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

function recoverFindingCategoryMeta(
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

function extractCommandFailure(result: {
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

const RECOVER_AUTO_CONTINUED_PREFIX = "自动续做一次后仍未通过。";

function formatRecoverFailureDetail(
  kind: StewardFailureKind,
  detail: string,
  copy: ReturnType<typeof useDockCopy>,
  gt: ReturnType<typeof useGT>,
): string {
  if (kind !== "timeout" && kind !== "other") {
    return formatStewardFailureDetail({ kind, detail, copy });
  }
  const raw = detail.trim();
  const autoContinued = raw.startsWith(RECOVER_AUTO_CONTINUED_PREFIX);
  const inner = autoContinued ? raw.slice(RECOVER_AUTO_CONTINUED_PREFIX.length).trim() : raw;
  const localized = formatRecoveryFailureReason(inner, gt);
  const formatted = formatStewardFailureDetail({ kind, detail: localized, copy });
  return autoContinued
    ? copy.stewardFailureAutoContinuedPrefix.replace("{detail}", formatted)
    : formatted;
}

export function StewardRecoverCard({
  environmentId,
  question,
  data,
  failedStep,
  onOpenThread,
}: StewardRecoverCardProps) {
  const copy = useDockCopy();
  const gt = useGT();
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward recover answer",
    reportFailure: false,
  });

  const questionKey = `${question.runId}:${question.name}`;
  const [trackedKey, setTrackedKey] = useState(questionKey);
  const [selectedModel, setSelectedModel] = useState<ModelSpec | undefined>(
    data?.currentModel ?? data?.auditorModel ?? undefined,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiveComposerOpen, setWaiveComposerOpen] = useState(false);
  const [waiveReason, setWaiveReason] = useState("");
  const submittingRef = useRef(false);

  if (trackedKey !== questionKey) {
    setTrackedKey(questionKey);
    setSelectedModel(data?.currentModel ?? data?.auditorModel ?? undefined);
    setSubmitting(false);
    setError(null);
    setWaiveComposerOpen(false);
    setWaiveReason("");
  }

  const rawChoices = readWorkflowQuestion(question).choices.map((choice) => choice.value);
  const failureClass = detectStewardFailureClass(data?.failureReason, data?.failureClass);
  const failureClassAllowed =
    failureClass !== null ? new Set(allowedRecoveryChoicesForFailureClass(failureClass)) : null;
  const serverAllowed =
    data?.allowedActions !== undefined && data.allowedActions.length > 0
      ? new Set(data.allowedActions)
      : null;
  const choices = new Set(
    rawChoices.filter(
      (choice) =>
        (failureClassAllowed === null || failureClassAllowed.has(choice)) &&
        (serverAllowed === null || serverAllowed.has(choice)),
    ),
  );
  const isPreflightRecover =
    failureClass === "ENVIRONMENT_FAILURE" ||
    choices.has("retry_preflight") ||
    question.name.startsWith("recover/preflight") ||
    (data !== null && isPreflightStepPath(data.failedStepPath)) ||
    data?.recoverMode === "preflight" ||
    data?.recoverMode === "preflight_failed";
  const isResetBlocked =
    !isPreflightRecover &&
    (choices.has("retry_reset") ||
      choices.has("continue_without_reset") ||
      data?.recoverMode === "reset_blocked" ||
      (data !== null && data.failedStepPath.includes("/reset-blocked/")));
  const isEvidenceExhausted =
    !isPreflightRecover &&
    !isResetBlocked &&
    (choices.has("retry_evidence_verify") ||
      data?.recoverMode === "evidence_exhausted" ||
      data?.recoverMode === "evidence_verify_exhausted");
  const isReworkExhausted =
    !isPreflightRecover &&
    !isResetBlocked &&
    (data?.recoverMode === "rework_exhausted" || data?.recoverMode === "slice_exhausted");
  const forbidSet = new Set(data?.forbidModelKeys ?? []);
  const forbidAuditorSet = new Set(data?.forbidAuditorModelKeys ?? []);
  const currentModelCollides =
    data !== null && forbidSet.has(toModelKey(data.currentModel ?? undefined));
  const selectedCollision = selectedModel !== undefined && forbidSet.has(toModelKey(selectedModel));
  const selectedAuditorCollision =
    selectedModel !== undefined && forbidAuditorSet.has(toModelKey(selectedModel));

  const targetSha = data?.targetSha?.trim() ?? "";
  const canRetryReset = !isPreflightRecover && choices.has("retry_reset");
  const canContinueWithoutReset = !isPreflightRecover && choices.has("continue_without_reset");
  const canRetryEvidenceVerify = !isPreflightRecover && choices.has("retry_evidence_verify");
  const canAddCycle = !isPreflightRecover && (!isReworkExhausted || data?.canAddCycle !== false);
  const canSwitchModel = !isPreflightRecover && canAddCycle && choices.has("switch_model");
  const canSwitchAuditor =
    !isPreflightRecover && choices.has("switch_auditor") && data?.canSwitchAuditor !== false;
  const canTakeOver =
    !isPreflightRecover &&
    choices.has("human_takeover") &&
    (!isReworkExhausted || data?.canApproveWithRisks === true);

  const completedSlices = data?.completedSlices ?? [];
  const openFindings = data?.openFindings ?? [];
  const hasSafetyOpenFinding = openFindings.some(
    (finding) => finding.category === "safety_data" || finding.safetyProtected === true,
  );
  const canDeliverCompletedSlices =
    !isPreflightRecover &&
    choices.has("deliver_completed_slices") &&
    data?.canDeliverCompletedSlices !== false;
  const waiveAllowedByGate =
    !isPreflightRecover && choices.has("waive_non_safety") && data?.canWaiveNonSafety !== false;
  const canWaiveNonSafety = waiveAllowedByGate && !hasSafetyOpenFinding;
  const waiveBlockedBySafety = waiveAllowedByGate && hasSafetyOpenFinding;

  const blockingFindings = Array.from(new Set(data?.blockingFindings ?? []));
  const visibleFindings = blockingFindings.slice(0, 5);
  const hiddenFindingsCount = Math.max(0, blockingFindings.length - visibleFindings.length);

  const submitChoice = async (
    choice:
      | "retry_same"
      | "retry_preflight"
      | "retry_evidence_verify"
      | "retry_reset"
      | "continue_without_reset"
      | "retry_check"
      | "reimplement"
      | "switch_model"
      | "switch_auditor"
      | "human_takeover"
      | "deliver_completed_slices"
      | "waive_non_safety"
      | "abort",
  ) => {
    if (submittingRef.current || submitting || !canAnswer || !choices.has(choice)) return;
    if (choice === "switch_model") {
      if (selectedModel === undefined) return;
      if (forbidSet.has(toModelKey(selectedModel))) {
        setError(copy.stewardRecoverCollisionError);
        return;
      }
    }
    if (choice === "switch_auditor") {
      if (selectedModel === undefined) return;
      if (forbidAuditorSet.has(toModelKey(selectedModel))) {
        setError(copy.stewardRecoverCollisionError);
        return;
      }
    }
    if (choice === "waive_non_safety") {
      if (!canWaiveNonSafety || hasSafetyOpenFinding) {
        setError(copy.stewardRecoverWaiveSafetyBlockedNotice);
        return;
      }
      if (waiveReason.trim() === "") {
        setError(copy.stewardRecoverWaiveReasonRequired);
        return;
      }
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    const needsModelReason = choice === "switch_model" || choice === "switch_auditor";
    const reasonPayload =
      needsModelReason && selectedModel !== undefined
        ? JSON.stringify(selectedModel)
        : choice === "waive_non_safety"
          ? waiveReason.trim()
          : undefined;
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(reasonPayload !== undefined && reasonPayload !== "" ? { reason: reasonPayload } : {}),
      },
    });

    submittingRef.current = false;
    setSubmitting(false);

    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractCommandFailure(result));
    } else if (choice === "waive_non_safety") {
      setWaiveComposerOpen(false);
      setWaiveReason("");
    }
  };

  const matchingStep =
    failedStep != null &&
    data !== null &&
    failedStep.logicalStep !== null &&
    failedStep.logicalStep === stripStewardRetrySuffix(data.failedStepPath)
      ? failedStep
      : null;

  const failureKind =
    data !== null
      ? classifyStewardFailure(data.failureReason, {
          isReworkExhausted: isReworkExhausted || isEvidenceExhausted,
          stepKind: matchingStep !== null ? "agent" : null,
          threadStarted:
            matchingStep?.threadStarted ?? (data.failedThreadId !== null ? true : null),
        })
      : "other";

  const stageLabel =
    isPreflightRecover && (!data?.stage || data.stage === "preflight")
      ? copy.stewardStepPreflightWorkspace
      : (data?.stage ?? "");

  const formattedReason =
    data !== null && data.failureReason.trim() !== ""
      ? formatRecoverFailureDetail(failureKind, data.failureReason, copy, gt)
      : copy.stewardRecoverHeading.replace("{stage}", stageLabel);

  return (
    <section
      data-steward-recover-card={questionKey}
      data-steward-recover-mode={
        isPreflightRecover
          ? "preflight"
          : isResetBlocked
            ? "reset_blocked"
            : isEvidenceExhausted
              ? "evidence_exhausted"
              : isReworkExhausted
                ? "rework_exhausted"
                : "step_failure"
      }
      data-steward-recover-failure-kind={failureKind !== "other" ? failureKind : undefined}
      data-steward-recover-failure-class={failureClass ?? undefined}
      className="flex flex-col gap-3.5 rounded-xl border border-warning/45 bg-warning/8 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
          <span>{copy.stewardRecoverHeading.replace("{stage}", stageLabel)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {failureClass !== null && (
            <Badge
              variant={stewardFailureClassBadgeVariant(failureClass)}
              data-steward-failure-class-badge={failureClass}
            >
              {stewardFailureClassLabel(failureClass, copy)}
            </Badge>
          )}
          {failureKind !== "other" && (
            <Badge
              variant={stewardFailureBadgeVariant(failureKind)}
              data-steward-failure-kind-badge={failureKind}
            >
              {stewardFailureKindLabel(failureKind, copy)}
            </Badge>
          )}
          {matchingStep?.attempts != null && matchingStep.attempts > 1 && (
            <Badge variant="outline" data-steward-recover-step-attempts="">
              {copy.stewardFailureAttemptsBadge.replace("{count}", String(matchingStep.attempts))}
            </Badge>
          )}
          {data !== null &&
            data.failedThreadId === null &&
            (failureKind === "dispatch_not_started" || failureKind === "unverified_workspace") && (
              <Badge variant="secondary" data-steward-recover-unstarted="">
                {copy.stewardFailureNoThreadStarted}
              </Badge>
            )}
          {data !== null && (
            <Badge variant="warning">
              {copy.stewardRecoverAttemptBadge
                .replace("{attempt}", String(data.attemptCount))
                .replace("{max}", String(data.maxRecover))}
            </Badge>
          )}
        </div>
      </div>

      <p className="text-sm leading-relaxed text-foreground">{formattedReason}</p>

      {isPreflightRecover && (
        <p
          data-steward-recover-preflight-hint=""
          className="rounded-lg border border-border bg-card/80 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
        >
          {copy.stewardRecoverPreflightHint}
        </p>
      )}

      {(((isReworkExhausted || isEvidenceExhausted || isResetBlocked) && data?.branch) ||
        targetSha !== "") && (
        <div
          data-steward-recover-git-meta=""
          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
        >
          {(isReworkExhausted || isEvidenceExhausted || isResetBlocked) && data?.branch && (
            <Badge variant="outline">
              {copy.stewardRecoverReworkBranchMeta.replace("{branch}", data.branch)}
            </Badge>
          )}
          {(isReworkExhausted || isEvidenceExhausted || isResetBlocked) && data?.commitSha && (
            <Badge variant="secondary">
              <span className="font-mono">{data.commitSha.slice(0, 8)}</span>
            </Badge>
          )}
          {targetSha !== "" && (
            <Badge variant="warning" data-steward-recover-target-sha={targetSha}>
              <span className="font-mono">
                {copy.stewardRecoverTargetShaBadge.replace("{sha}", targetSha.slice(0, 8))}
              </span>
            </Badge>
          )}
        </div>
      )}

      {completedSlices.length > 0 && (
        <div
          data-steward-recover-completed-slices=""
          className="flex flex-col gap-2 rounded-lg border border-success/40 bg-success/8 px-3.5 py-2.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-success-foreground">
            <ShieldCheck className="size-3.5 shrink-0" />
            <span>
              {copy.stewardRecoverCompletedSlicesTitle.replace(
                "{count}",
                String(completedSlices.length),
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {completedSlices.map((slice) => {
              const sliceId = "id" in slice ? slice.id : slice.sliceId;
              const sliceTitle = slice.title ?? "";
              const checkpointSha =
                "checkpointSha" in slice ? slice.checkpointSha : slice.commitSha;
              return (
                <Badge key={sliceId} size="sm" variant="outline">
                  <span className="font-mono">{sliceId}</span>
                  {sliceTitle !== "" && <span>{sliceTitle}</span>}
                  {checkpointSha && (
                    <span className="font-mono text-muted-foreground">
                      {checkpointSha.slice(0, 7)}
                    </span>
                  )}
                </Badge>
              );
            })}
          </div>
        </div>
      )}

      {openFindings.length > 0 ? (
        <div
          data-steward-recover-findings=""
          className="flex flex-col gap-2 rounded-lg border border-border bg-card/80 px-3.5 py-2.5"
        >
          <span className="text-xs font-semibold text-muted-foreground">
            {copy.stewardRecoverReworkFindingsLabel.replace("{count}", String(openFindings.length))}
          </span>
          <div className="flex flex-col gap-1.5">
            {openFindings.slice(0, 6).map((finding) => {
              const catMeta = recoverFindingCategoryMeta(finding.category, copy);
              const isSafetyFinding =
                finding.category === "safety_data" || finding.safetyProtected === true;
              return (
                <div
                  key={finding.id}
                  data-steward-recover-finding={finding.id}
                  className={cn(
                    "flex flex-col gap-1 rounded-md border p-2.5 text-xs",
                    isSafetyFinding
                      ? "border-destructive/45 bg-destructive/6"
                      : "border-border bg-background",
                  )}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge size="sm" variant="outline">
                      <span className="font-mono">{finding.id}</span>
                    </Badge>
                    <Badge size="sm" variant="secondary">
                      <span className="font-mono">{finding.sliceId}</span>
                    </Badge>
                    <Badge size="sm" variant={catMeta.variant}>
                      {catMeta.label}
                    </Badge>
                    {finding.safetyProtected === true && finding.category !== "safety_data" && (
                      <Badge size="sm" variant="destructive">
                        {copy.stewardFindingCategorySafetyData}
                      </Badge>
                    )}
                  </div>
                  <p className="font-medium leading-relaxed text-foreground">{finding.summary}</p>
                  {finding.closeCondition.trim() !== "" && (
                    <p className="text-2xs leading-relaxed text-muted-foreground">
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
          {openFindings.length > 6 && (
            <p className="text-xs text-muted-foreground">
              {copy.stewardRecoverReworkMoreFindings.replace(
                "{count}",
                String(openFindings.length - 6),
              )}
            </p>
          )}
        </div>
      ) : (
        visibleFindings.length > 0 && (
          <div
            data-steward-recover-findings=""
            className="flex flex-col gap-1.5 rounded-lg border border-border bg-card/80 px-3.5 py-2.5"
          >
            <span className="text-xs font-semibold text-muted-foreground">
              {copy.stewardRecoverReworkFindingsLabel.replace(
                "{count}",
                String(blockingFindings.length),
              )}
            </span>
            <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-foreground">
              {visibleFindings.map((finding) => (
                <li key={finding}>{finding}</li>
              ))}
            </ul>
            {hiddenFindingsCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {copy.stewardRecoverReworkMoreFindings.replace(
                  "{count}",
                  String(hiddenFindingsCount),
                )}
              </p>
            )}
          </div>
        )
      )}

      {waiveBlockedBySafety && (
        <p
          data-steward-recover-waive-safety-blocked=""
          className="text-xs font-medium text-destructive"
        >
          {copy.stewardRecoverWaiveSafetyBlockedNotice}
        </p>
      )}

      {data?.previousError && <p className="text-sm text-destructive">{data.previousError}</p>}

      {!canAnswer && (
        <div className="text-sm text-warning-foreground">{copy.stewardPermissionDenied}</div>
      )}

      {error !== null && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/8 px-3.5 py-2.5 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      {waiveComposerOpen && canWaiveNonSafety && (
        <div
          data-steward-recover-waive-composer=""
          className="flex flex-col gap-2.5 rounded-lg border border-warning/45 bg-card p-3.5"
        >
          <p className="text-xs leading-relaxed text-warning-foreground">
            {copy.stewardRecoverWaiveNotice}
          </p>
          <Textarea
            rows={2}
            value={waiveReason}
            disabled={!canAnswer || submitting}
            placeholder={copy.stewardRecoverWaivePlaceholder}
            data-steward-recover-waive-input=""
            onChange={(event) => {
              setWaiveReason(event.target.value);
              setError(null);
            }}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={submitting}
              onClick={() => {
                setWaiveComposerOpen(false);
                setError(null);
              }}
            >
              {copy.cancel}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="warning-outline"
              data-steward-recover-waive-submit=""
              disabled={!canAnswer || submitting}
              onClick={() => void submitChoice("waive_non_safety")}
            >
              <CheckCircle2 className="size-3.5" />
              {copy.stewardRecoverWaiveSubmitBtn}
            </Button>
          </div>
        </div>
      )}

      {isPreflightRecover ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3.5">
          {choices.has("retry_preflight") && (
            <Button
              type="button"
              size="sm"
              variant="default"
              data-steward-recover-choice="retry_preflight"
              disabled={!canAnswer || submitting}
              onClick={() => void submitChoice("retry_preflight")}
            >
              <RotateCcw className="size-3.5" />
              {copy.stewardRecoverRetryPreflightBtn}
            </Button>
          )}
          {choices.has("abort") && (
            <Button
              type="button"
              size="sm"
              variant="destructive-outline"
              data-steward-recover-choice="abort"
              disabled={!canAnswer || submitting}
              onClick={() => void submitChoice("abort")}
            >
              <XCircle className="size-3.5" />
              {copy.stewardRecoverAbortBtn}
            </Button>
          )}
        </div>
      ) : (
        <div
          className={cn(
            "grid grid-cols-1 gap-3",
            (canSwitchModel || canSwitchAuditor) && "md:grid-cols-2",
          )}
        >
          {(canSwitchModel || canSwitchAuditor) && (
            <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
              <SeatModelPicker
                environmentId={environmentId}
                value={selectedModel}
                onChange={(next) => {
                  setSelectedModel(next);
                  setError(null);
                }}
                disabled={!canAnswer || submitting}
                size="sm"
                placeholder={copy.stewardRecoverPickerLabel}
                ariaLabel={copy.stewardRecoverPickerLabel}
              />
              {((canSwitchModel && selectedCollision) ||
                (canSwitchAuditor && selectedAuditorCollision)) && (
                <p className="text-xs text-destructive">{copy.stewardRecoverCollisionError}</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {canSwitchModel && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-steward-recover-choice="switch_model"
                    disabled={
                      !canAnswer || submitting || selectedModel === undefined || selectedCollision
                    }
                    onClick={() => void submitChoice("switch_model")}
                  >
                    <RefreshCw className="size-3.5" />
                    {isReworkExhausted || isEvidenceExhausted
                      ? copy.stewardRecoverReworkSwitchCoderBtn
                      : copy.stewardRecoverSwitchBtn}
                  </Button>
                )}
                {canSwitchAuditor && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-steward-recover-choice="switch_auditor"
                    disabled={
                      !canAnswer ||
                      submitting ||
                      selectedModel === undefined ||
                      selectedAuditorCollision
                    }
                    onClick={() => void submitChoice("switch_auditor")}
                  >
                    <RefreshCw className="size-3.5" />
                    {copy.stewardRecoverReworkSwitchAuditorBtn}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3.5">
            {canRetryReset && (
              <Button
                type="button"
                size="sm"
                variant="default"
                data-steward-recover-choice="retry_reset"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("retry_reset")}
              >
                <RotateCcw className="size-3.5" />
                {copy.stewardRecoverRetryResetBtn}
              </Button>
            )}

            {canContinueWithoutReset && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-recover-choice="continue_without_reset"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("continue_without_reset")}
              >
                <CheckCircle2 className="size-3.5" />
                {copy.stewardRecoverContinueWithoutResetBtn}
              </Button>
            )}

            {canRetryEvidenceVerify && (
              <Button
                type="button"
                size="sm"
                variant="default"
                data-steward-recover-choice="retry_evidence_verify"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("retry_evidence_verify")}
              >
                <RotateCcw className="size-3.5" />
                {copy.stewardRecoverRetryEvidenceBtn}
              </Button>
            )}

            {choices.has("retry_check") && (
              <Button
                type="button"
                size="sm"
                variant="default"
                data-steward-recover-choice="retry_check"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("retry_check")}
              >
                <RotateCcw className="size-3.5" />
                {copy.stewardRecoverRetryCheckBtn}
              </Button>
            )}

            {choices.has("reimplement") && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-recover-choice="reimplement"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("reimplement")}
              >
                <RefreshCw className="size-3.5" />
                {copy.stewardRecoverReimplementBtn}
              </Button>
            )}

            {!currentModelCollides && canAddCycle && choices.has("retry_same") && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-recover-choice="retry_same"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("retry_same")}
              >
                <RotateCcw className="size-3.5" />
                {isReworkExhausted
                  ? copy.stewardRecoverReworkAddCycleBtn
                  : copy.stewardRecoverRetryBtn}
              </Button>
            )}

            {canDeliverCompletedSlices && (
              <Button
                type="button"
                size="sm"
                variant="default"
                data-steward-recover-choice="deliver_completed_slices"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("deliver_completed_slices")}
              >
                <GitBranch className="size-3.5" />
                {copy.stewardRecoverDeliverSlicesBtn}
              </Button>
            )}

            {canWaiveNonSafety && (
              <Button
                type="button"
                size="sm"
                variant="warning-outline"
                data-steward-recover-choice="waive_non_safety"
                disabled={!canAnswer || submitting}
                onClick={() => {
                  setWaiveComposerOpen((prev) => !prev);
                  setError(null);
                }}
              >
                <CheckCircle2 className="size-3.5" />
                {copy.stewardRecoverWaiveNonSafetyBtn}
              </Button>
            )}

            {data?.failedThreadId !== null &&
              data?.failedThreadId !== undefined &&
              onOpenThread !== undefined && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    onOpenThread({
                      environmentId: data.failedEnvironment
                        ? EnvironmentId.make(data.failedEnvironment)
                        : environmentId,
                      threadId: ThreadId.make(data.failedThreadId!),
                      runId: question.runId,
                    })
                  }
                >
                  <ArrowUpRight className="size-3.5" />
                  {copy.stewardLiveOpenThread}
                </Button>
              )}

            {!currentModelCollides && canTakeOver && (
              <Button
                type="button"
                size="sm"
                variant="default"
                data-steward-recover-choice="human_takeover"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("human_takeover")}
              >
                <CheckCircle2 className="size-3.5" />
                {isReworkExhausted
                  ? copy.stewardRecoverReworkApproveWithRisksBtn
                  : copy.stewardRecoverTakeoverBtn}
              </Button>
            )}

            {choices.has("abort") && (
              <Button
                type="button"
                size="sm"
                variant="destructive-outline"
                data-steward-recover-choice="abort"
                disabled={!canAnswer || submitting}
                onClick={() => void submitChoice("abort")}
              >
                <XCircle className="size-3.5" />
                {isReworkExhausted || isEvidenceExhausted || isResetBlocked
                  ? copy.stewardRecoverReworkAbortBtn
                  : copy.stewardRecoverAbortBtn}
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
