import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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
import { formatRecoveryFailureReason } from "../execution/recoveryFormatting";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { ModelSpec } from "../schemas";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import type { StewardRecoverQuestionData } from "./stewardSchemas";
import { toModelKey } from "./stewardSteps";

export interface StewardRecoverCardProps {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly data: StewardRecoverQuestionData | null;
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

  const forbidSet = new Set(data?.forbidModelKeys ?? []);
  const currentModelCollides =
    data !== null && forbidSet.has(toModelKey(data.currentModel ?? undefined));
  const selectedCollision = selectedModel !== undefined && forbidSet.has(toModelKey(selectedModel));

  const submitChoice = async (
    choice: "retry_same" | "switch_model" | "human_takeover" | "abort",
  ) => {
    if (submittingRef.current || submitting || !canAnswer) return;
    if (choice === "switch_model") {
      if (selectedModel === undefined) return;
      if (forbidSet.has(toModelKey(selectedModel))) {
        setError(copy.stewardRecoverCollisionError);
        return;
      }
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    const result = await answerQuestion({
      environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(choice === "switch_model" && selectedModel !== undefined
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

  const formattedReason =
    data !== null && data.failureReason.trim() !== ""
      ? formatRecoveryFailureReason(data.failureReason, gt)
      : copy.stewardRecoverHeading.replace("{stage}", data?.stage ?? "");

  return (
    <section
      data-steward-recover-card={questionKey}
      className="flex flex-col gap-3 rounded-xl border border-warning/45 bg-warning/8 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
          <span>{copy.stewardRecoverHeading.replace("{stage}", data?.stage ?? "")}</span>
        </div>
        {data !== null && (
          <Badge size="sm" variant="warning">
            {copy.stewardRecoverAttemptBadge
              .replace("{attempt}", String(data.attemptCount))
              .replace("{max}", String(data.maxRecover))}
          </Badge>
        )}
      </div>

      <p className="text-xs leading-relaxed text-foreground">{formattedReason}</p>

      {data?.previousError && <p className="text-xs text-destructive">{data.previousError}</p>}

      {!canAnswer && (
        <div className="text-xs text-warning-foreground">{copy.stewardPermissionDenied}</div>
      )}

      {error !== null && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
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
          {selectedCollision && (
            <p className="text-2xs text-destructive">{copy.stewardRecoverCollisionError}</p>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canAnswer || submitting || selectedModel === undefined || selectedCollision}
            onClick={() => void submitChoice("switch_model")}
          >
            <RefreshCw className="size-3.5" />
            {copy.stewardRecoverSwitchBtn}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3">
          {!currentModelCollides && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!canAnswer || submitting}
              onClick={() => void submitChoice("retry_same")}
            >
              <RotateCcw className="size-3.5" />
              {copy.stewardRecoverRetryBtn}
            </Button>
          )}

          {data?.failedThreadId !== null &&
            data?.failedThreadId !== undefined &&
            onOpenThread !== undefined && (
              <Button
                type="button"
                size="xs"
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

          {!currentModelCollides && (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={!canAnswer || submitting}
              onClick={() => void submitChoice("human_takeover")}
            >
              <CheckCircle2 className="size-3.5" />
              {copy.stewardRecoverTakeoverBtn}
            </Button>
          )}

          <Button
            type="button"
            size="xs"
            variant="destructive-outline"
            disabled={!canAnswer || submitting}
            onClick={() => void submitChoice("abort")}
          >
            <XCircle className="size-3.5" />
            {copy.stewardRecoverAbortBtn}
          </Button>
        </div>
      </div>
    </section>
  );
}
