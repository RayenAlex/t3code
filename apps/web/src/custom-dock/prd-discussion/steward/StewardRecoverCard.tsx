import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ThreadId, type WorkflowQuestion } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { useRef, useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { ModelSpec } from "../schemas";
import {
  classifyStewardFailure,
  formatStewardFailureDetail,
  stewardFailureBadgeVariant,
  stewardFailureKindLabel,
  stripStewardRetrySuffix,
  type StewardFailureDiagnostic,
} from "./stewardDiagnostics";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import type { StewardRecoverQuestionData } from "./stewardSchemas";
import { toModelKey } from "./stewardSteps";

export interface StewardRecoverCardProps {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly data: StewardRecoverQuestionData | null;
  readonly failedStep?: StewardFailureDiagnostic | null | undefined;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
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
    data?.currentModel ?? undefined,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  if (trackedKey !== questionKey) {
    setTrackedKey(questionKey);
    setSelectedModel(data?.currentModel ?? undefined);
    setSubmitting(false);
    setError(null);
  }

  const isReworkExhausted = data?.recoverMode === "rework_exhausted";
  const forbidSet = new Set(data?.forbidModelKeys ?? []);
  const forbidAuditorSet = new Set(data?.forbidAuditorModelKeys ?? []);
  const currentModelCollides =
    data !== null && forbidSet.has(toModelKey(data.currentModel ?? undefined));
  const selectedCollision = selectedModel !== undefined && forbidSet.has(toModelKey(selectedModel));
  const selectedAuditorCollision =
    selectedModel !== undefined && forbidAuditorSet.has(toModelKey(selectedModel));

  const choices = new Set(readWorkflowQuestion(question).choices.map((choice) => choice.value));
  const canAddCycle = !isReworkExhausted || data?.canAddCycle !== false;
  const canSwitchModel = canAddCycle && choices.has("switch_model");
  const canSwitchAuditor =
    isReworkExhausted && data?.canSwitchAuditor === true && choices.has("switch_auditor");
  const canTakeOver =
    choices.has("human_takeover") && (!isReworkExhausted || data?.canApproveWithRisks === true);
  const blockingFindings = Array.from(new Set(data?.blockingFindings ?? []));
  const visibleFindings = blockingFindings.slice(0, 5);
  const hiddenFindingsCount = Math.max(0, blockingFindings.length - visibleFindings.length);

  const submitChoice = async (
    choice: "retry_same" | "switch_model" | "switch_auditor" | "human_takeover" | "abort",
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

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    const needsModelReason = choice === "switch_model" || choice === "switch_auditor";
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(needsModelReason && selectedModel !== undefined
          ? { reason: JSON.stringify(selectedModel) }
          : {}),
      },
    });

    submittingRef.current = false;
    setSubmitting(false);

    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractCommandFailure(result));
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
          isReworkExhausted,
          stepKind: matchingStep !== null ? "agent" : null,
          threadStarted:
            matchingStep?.threadStarted ?? (data.failedThreadId !== null ? true : null),
        })
      : "other";

  const formattedReason =
    data !== null && data.failureReason.trim() !== ""
      ? formatStewardFailureDetail({
          kind: failureKind,
          detail: data.failureReason,
          copy,
          gt,
        })
      : copy.stewardRecoverHeading.replace("{stage}", data?.stage ?? "");

  return (
    <section
      data-steward-recover-card={questionKey}
      data-steward-recover-mode={isReworkExhausted ? "rework_exhausted" : "step_failure"}
      data-steward-recover-failure-kind={failureKind !== "other" ? failureKind : undefined}
      className="flex flex-col gap-3.5 rounded-xl border border-warning/45 bg-warning/8 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
          <span>{copy.stewardRecoverHeading.replace("{stage}", data?.stage ?? "")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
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

      {isReworkExhausted && data?.branch && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline">
            {copy.stewardRecoverReworkBranchMeta.replace("{branch}", data.branch)}
          </Badge>
          {data.commitSha && <Badge variant="secondary">{data.commitSha.slice(0, 8)}</Badge>}
        </div>
      )}

      {visibleFindings.length > 0 && (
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

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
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
            {(selectedCollision || (canSwitchAuditor && selectedAuditorCollision)) && (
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
                  {isReworkExhausted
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
              {isReworkExhausted ? copy.stewardRecoverReworkAbortBtn : copy.stewardRecoverAbortBtn}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
