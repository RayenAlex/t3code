import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { AlertTriangle, CheckCircle2, RotateCcw, XCircle } from "lucide-react";
import { useRef, useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import type { GateQuestionData } from "../schemas";

export type GateVerdictChoice = "approved" | "debate_more" | "rejected";

export interface GateBarProps {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly gateData: GateQuestionData | null;
  readonly onAnswered?: (choice: GateVerdictChoice) => void;
}

interface ParsedRequestChoice {
  readonly value: string;
  readonly description?: string | undefined;
  readonly requireReason: boolean;
}

function parseRequestChoices(request: unknown): ReadonlyArray<ParsedRequestChoice> {
  if (typeof request !== "object" || request === null) return [];
  const rawChoices = (request as { readonly choices?: unknown }).choices;
  if (!Array.isArray(rawChoices)) return [];
  const result: Array<ParsedRequestChoice> = [];
  for (const entry of rawChoices) {
    if (typeof entry === "string") {
      result.push({ value: entry, requireReason: false });
    } else if (typeof entry === "object" && entry !== null) {
      const obj = entry as {
        readonly value?: unknown;
        readonly description?: unknown;
        readonly requireReason?: unknown;
      };
      if (typeof obj.value === "string") {
        result.push({
          value: obj.value,
          description: typeof obj.description === "string" ? obj.description : undefined,
          requireReason: obj.requireReason === true,
        });
      }
    }
  }
  return result;
}

function extractRequestTitle(request: unknown, fallback: string): string {
  if (typeof request !== "object" || request === null) return fallback;
  const title = (request as { readonly title?: unknown }).title;
  return typeof title === "string" && title.trim() !== "" ? title : fallback;
}

function extractAnswerFailure(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem !== "") return problem;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(failure);
}

export function GateBar({ environmentId, question, gateData, onAnswered }: GateBarProps) {
  const copy = useDockCopy();
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "prd-discussion gate answer",
    reportFailure: false,
  });

  const questionKey = `${question.runId}:${question.name}`;
  const [trackedKey, setTrackedKey] = useState(questionKey);
  const [reason, setReason] = useState("");
  const [submittingChoice, setSubmittingChoice] = useState<GateVerdictChoice | null>(null);
  const [submittedChoice, setSubmittedChoice] = useState<GateVerdictChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  if (trackedKey !== questionKey) {
    setTrackedKey(questionKey);
    setReason("");
    setSubmittingChoice(null);
    setSubmittedChoice(null);
    setError(null);
  }

  const parsedChoices = parseRequestChoices(question.request);
  const choiceMetaByValue = new Map(parsedChoices.map((item) => [item.value, item]));
  const hasDebateMoreOption =
    parsedChoices.length === 0 ? true : choiceMetaByValue.has("debate_more");
  const remainingExtraRounds =
    gateData !== null ? Math.max(0, gateData.remainingExtraRounds) : hasDebateMoreOption ? 1 : 0;
  const canDebateMore = remainingExtraRounds > 0 && hasDebateMoreOption;

  const isBusy = submittingChoice !== null;
  const isLocked = isBusy || submittedChoice !== null || !canAnswer;
  const title = extractRequestTitle(question.request, copy.prdGateSectionTitle);

  const handleSubmit = async (choice: GateVerdictChoice) => {
    if (submittingRef.current || isLocked) return;
    if (choice === "debate_more" && !canDebateMore) return;

    const trimmedReason = reason.trim();
    const meta = choiceMetaByValue.get(choice);
    if (meta?.requireReason && trimmedReason === "") {
      setError(copy.prdGateReasonLabel);
      return;
    }

    submittingRef.current = true;
    setSubmittingChoice(choice);
    setError(null);

    const result = await answerQuestion({
      environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(trimmedReason === "" ? {} : { reason: trimmedReason }),
      },
    });

    submittingRef.current = false;
    setSubmittingChoice(null);

    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setError(extractAnswerFailure(result));
      }
      return;
    }

    setReason("");
    setSubmittedChoice(choice);
    onAnswered?.(choice);
  };

  return (
    <section
      data-prd-gate-bar={questionKey}
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant="outline">
              <span className="font-mono">{question.name}</span>
            </Badge>
            {gateData !== null && (
              <>
                <Badge size="sm" variant="info">
                  {copy.prdGateEpochBadge
                    .replace("{epoch}", String(gateData.gateEpoch))
                    .replace("{rounds}", String(gateData.roundsRun))}
                </Badge>
                <Badge size="sm" variant={canDebateMore ? "secondary" : "warning"}>
                  {canDebateMore
                    ? copy.prdGateRemainingExtra.replace("{count}", String(remainingExtraRounds))
                    : copy.prdGateNoExtraRounds}
                </Badge>
                <Badge size="sm" variant="outline">
                  {gateData.stopReason}
                </Badge>
              </>
            )}
          </div>
          <h3 className="mt-2 text-sm font-semibold text-foreground">{title}</h3>
        </div>
      </div>

      {!canAnswer && (
        <div
          role="alert"
          data-prd-gate-permission-error=""
          className="flex items-center gap-2 rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{copy.prdGateNoPermission}</span>
        </div>
      )}

      {error !== null && (
        <div
          role="alert"
          data-prd-gate-error=""
          className="flex items-start gap-2 rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {submittedChoice !== null && (
        <div
          role="status"
          data-prd-gate-submitted={submittedChoice}
          className="flex items-center gap-2 rounded-lg border border-success/35 bg-success/8 px-3 py-2 text-xs text-success-foreground"
        >
          <CheckCircle2 className="size-3.5 shrink-0" />
          <span>{copy.prdGateSubmitted}</span>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`prd-gate-reason-${questionKey}`} className="text-xs font-medium">
          {copy.prdGateReasonLabel}
        </label>
        <Textarea
          id={`prd-gate-reason-${questionKey}`}
          data-prd-gate-reason=""
          rows={3}
          disabled={isLocked}
          value={reason}
          placeholder={copy.prdGateReasonPlaceholder}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          data-prd-gate-choice="rejected"
          disabled={isLocked}
          onClick={() => void handleSubmit("rejected")}
        >
          <XCircle className="size-3.5" />
          {submittingChoice === "rejected" ? copy.prdGateSubmitting : copy.prdGateReject}
        </Button>

        <Button
          size="sm"
          variant="outline"
          data-prd-gate-choice="debate_more"
          disabled={isLocked || !canDebateMore}
          onClick={() => void handleSubmit("debate_more")}
        >
          <RotateCcw className="size-3.5" />
          {submittingChoice === "debate_more"
            ? copy.prdGateSubmitting
            : canDebateMore
              ? copy.prdGateDebateMore.replace("{remaining}", String(remainingExtraRounds))
              : copy.prdGateDebateMoreExhausted}
        </Button>

        <Button
          size="sm"
          variant="default"
          data-prd-gate-choice="approved"
          disabled={isLocked}
          onClick={() => void handleSubmit("approved")}
        >
          <CheckCircle2 className="size-3.5" />
          {submittingChoice === "approved" ? copy.prdGateSubmitting : copy.prdGateApprove}
        </Button>
      </div>
    </section>
  );
}
