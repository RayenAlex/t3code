import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { AlertTriangle, Package, ShieldAlert, XCircle } from "lucide-react";
import { useRef, useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import type { StewardEscalationQuestionData, StewardTier } from "./stewardSchemas";

export interface StewardEscalationCardProps {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly data: StewardEscalationQuestionData | null;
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

export function StewardEscalationCard({
  environmentId,
  question,
  data,
}: StewardEscalationCardProps) {
  const copy = useDockCopy();
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward escalation answer",
    reportFailure: false,
  });

  const questionKey = `${question.runId}:${question.name}`;
  const [trackedKey, setTrackedKey] = useState(questionKey);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  if (trackedKey !== questionKey) {
    setTrackedKey(questionKey);
    setSubmitting(false);
    setError(null);
  }

  const choices = new Set(readWorkflowQuestion(question).choices.map((choice) => choice.value));
  const canProceed = choices.has("proceed");
  const canShrink = choices.has("shrink") && data?.canShrink !== false;
  const canAbort = choices.has("abort");

  const fromLabel = tierShortLabel(data?.fromTier ?? "small", copy);
  const toLabel = tierShortLabel(data?.toTier ?? "medium", copy);

  const submitChoice = async (choice: "proceed" | "shrink" | "abort") => {
    if (submittingRef.current || submitting || !canAnswer) return;
    if (choice === "proceed" && !canProceed) return;
    if (choice === "shrink" && !canShrink) return;
    if (choice === "abort" && !canAbort) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    const result = await answerQuestion({
      environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
      },
    });

    submittingRef.current = false;
    setSubmitting(false);

    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractCommandFailure(result));
    }
  };

  return (
    <section
      data-steward-escalation-card={questionKey}
      className="flex flex-col gap-3.5 rounded-xl border border-warning/45 bg-warning/8 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
          <span>
            {copy.stewardEscalationHeading.replace("{from}", fromLabel).replace("{to}", toLabel)}
          </span>
        </div>
        <Badge variant="warning">
          {fromLabel} → {toLabel}
        </Badge>
      </div>

      {data !== null && (
        <>
          {data.reason.trim() !== "" && (
            <p className="text-sm leading-relaxed text-foreground">{data.reason}</p>
          )}

          <p className="text-sm leading-relaxed text-muted-foreground">
            {copy.stewardEscalationSummary
              .replace("{files}", String(data.filesChangedCount))
              .replace("{lines}", String(data.prodLinesChanged))}
          </p>

          {data.sensitivePaths.length > 0 && (
            <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <ShieldAlert className="size-3.5 text-warning-foreground" />
                <span>{copy.stewardEscalationSensitiveLabel}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {data.sensitivePaths.map((path) => (
                  <Badge key={path} size="sm" variant="outline">
                    <span className="font-mono">{path}</span>
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {data.hasDependencyChange && (
            <div className="flex items-center gap-2 rounded-lg border border-warning/35 bg-card px-3 py-2 text-xs text-warning-foreground">
              <Package className="size-3.5 shrink-0" />
              <span>{copy.stewardEscalationDependencyNotice}</span>
            </div>
          )}
        </>
      )}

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

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        {canAbort && (
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            data-steward-escalation-abort=""
            disabled={!canAnswer || submitting}
            onClick={() => void submitChoice("abort")}
          >
            <XCircle className="size-3.5" />
            {copy.stewardEscalationAbortBtn}
          </Button>
        )}

        {canShrink && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-steward-escalation-shrink=""
            disabled={!canAnswer || submitting}
            onClick={() => void submitChoice("shrink")}
          >
            {copy.stewardEscalationShrinkBtn}
          </Button>
        )}

        {canProceed && (
          <Button
            type="button"
            size="default"
            variant="default"
            data-steward-escalation-proceed=""
            disabled={!canAnswer || submitting}
            onClick={() => void submitChoice("proceed")}
          >
            {submitting
              ? copy.stewardSubmittingGate
              : copy.stewardEscalationProceedBtn.replace("{to}", toLabel)}
          </Button>
        )}
      </div>
    </section>
  );
}
