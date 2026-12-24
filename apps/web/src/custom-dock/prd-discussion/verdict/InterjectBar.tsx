import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunStatus, WorkflowSignalDelivery } from "@t3tools/contracts/workflow";
import { T, Var, msg, useGT, useMessages, type Msg } from "gt-react";
import { Flame, Globe, MessageSquarePlus, RotateCcw, Target } from "lucide-react";
import { useRef, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../components/ui/tooltip";
import { randomUUID } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { InterjectionKind, InterjectionSignal } from "../schemas";

interface InterjectSeatOption {
  readonly seatId: string;
  readonly label: string;
  readonly isModerator?: boolean | undefined;
}

interface InterjectIssueOption {
  readonly id: string;
  readonly title: string;
}

export interface InterjectSignalInput {
  readonly runId: string;
  readonly messageId: string;
  readonly value: InterjectionSignal;
}

type InterjectSignalHandlerResult =
  | { readonly delivery: WorkflowSignalDelivery }
  | WorkflowSignalDelivery
  | void;

interface InterjectBarProps {
  readonly environmentId?: EnvironmentId | null;
  readonly runId: string;
  readonly runStatus?: WorkflowRunStatus | null;
  readonly runEndedAt?: string | null;
  readonly hasOpenGate?: boolean;
  readonly seats: ReadonlyArray<InterjectSeatOption>;
  readonly issues: ReadonlyArray<InterjectIssueOption>;
  readonly initialIssueId?: string | null;
  readonly canSignal?: boolean;
  readonly onSignal?: (
    input: InterjectSignalInput,
  ) => Promise<InterjectSignalHandlerResult> | InterjectSignalHandlerResult;
  readonly generateMessageId?: () => string;
}

interface QuickInterjectTemplate {
  readonly kind: Exclude<InterjectionKind, "free">;
  readonly label: string | Msg;
  readonly prompt: string;
}

export const QUICK_INTERJECT_PROMPTS: ReadonlyArray<QuickInterjectTemplate> = [
  {
    kind: "devil_advocate",
    label: msg("Devil's Advocate"),
    prompt:
      "先假设你当前认为最合理的方案是错误的。站在最强反对者的角度，寻找能够推翻它的证据、反例和边界情况。然后重新评估方案，看看有没有更好的解法。",
  },
  {
    kind: "cross_domain",
    label: msg("Cross-Domain"),
    prompt: "其他领域里有没有类似的方案，用跨领域的方式全面思考，找到最优解。",
  },
  {
    kind: "root_cause",
    label: msg("Root Cause"),
    prompt: "先分析我真正想解决的底层需求，判断我有没有把症状误认为原因。",
  },
];

type InterjectFeedback =
  | {
      readonly kind: "receipt";
      readonly delivery: WorkflowSignalDelivery;
      readonly messageId: string;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly messageId: string;
    };

const TERMINAL_RUN_STATUSES = new Set<WorkflowRunStatus>([
  "completed",
  "stopped",
  "skipped",
  "cancelled",
]);

function normalizeSignalDelivery(result: InterjectSignalHandlerResult): WorkflowSignalDelivery {
  if (result === "delivered" || result === "buffered" || result === "already_delivered") {
    return result;
  }
  if (
    typeof result === "object" &&
    result !== null &&
    "delivery" in result &&
    (result.delivery === "delivered" ||
      result.delivery === "buffered" ||
      result.delivery === "already_delivered")
  ) {
    return result.delivery;
  }
  return "buffered";
}

function extractMentionedSeat(
  text: string,
  seats: ReadonlyArray<InterjectSeatOption>,
): string | undefined {
  for (const seat of seats) {
    if (text.includes(`@${seat.seatId}`) || text.includes(`@${seat.label}`)) {
      return seat.seatId;
    }
  }
  return undefined;
}

function extractMentionedIssue(
  text: string,
  issues: ReadonlyArray<InterjectIssueOption>,
): string | undefined {
  for (const issue of issues) {
    if (text.includes(`#${issue.id}`)) {
      return issue.id;
    }
  }
  return undefined;
}

function extractErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim() !== "") {
    return cause.message;
  }
  if (typeof cause === "string" && cause.trim() !== "") {
    return cause;
  }
  return String(cause);
}

function quickIcon(kind: QuickInterjectTemplate["kind"]) {
  switch (kind) {
    case "devil_advocate":
      return <Flame className="size-3" />;
    case "cross_domain":
      return <Globe className="size-3" />;
    case "root_cause":
      return <Target className="size-3" />;
  }
}

function receiptMeta(
  delivery: WorkflowSignalDelivery,
  gt: ReturnType<typeof useGT>,
): {
  readonly variant: "success" | "info" | "warning";
  readonly title: string;
} {
  switch (delivery) {
    case "delivered":
      return {
        variant: "success",
        title: gt`Delivered immediately to active wait (delivered)`,
      };
    case "buffered":
      return {
        variant: "info",
        title: gt`Buffered in run mailbox for next drain (buffered)`,
      };
    case "already_delivered":
      return {
        variant: "warning",
        title: gt`Duplicate messageId already delivered (already_delivered)`,
      };
  }
}

export function InterjectBar({
  environmentId = null,
  runId,
  runStatus = null,
  runEndedAt = null,
  hasOpenGate = false,
  seats,
  issues,
  initialIssueId = null,
  canSignal,
  onSignal,
  generateMessageId,
}: InterjectBarProps) {
  const gt = useGT();
  const resolveMsg = useMessages();
  const effectiveEnvId = onSignal === undefined ? environmentId : null;
  const rpcCanSignal = useAtomValue(
    serverEnvironment.signalWorkflowRun.permissionAtom(effectiveEnvId),
  );
  const signalCommand = useAtomCommand(serverEnvironment.signalWorkflowRun, {
    label: "prd-discussion signal",
    reportFailure: false,
  });

  const allowedToSignal = canSignal ?? (onSignal !== undefined ? true : rpcCanSignal);
  const isRunEnded =
    runEndedAt != null || (runStatus !== null && TERMINAL_RUN_STATUSES.has(runStatus));
  const disabledReason = !allowedToSignal ? "no_permission" : isRunEnded ? "run_ended" : null;
  const isDisabled = disabledReason !== null;

  const selectableSeats = seats.filter((seat) => !seat.isModerator);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [seenRunId, setSeenRunId] = useState(runId);
  const [selectedSeatId, setSelectedSeatId] = useState("");
  const [selectedIssueId, setSelectedIssueId] = useState(initialIssueId ?? "");
  const [text, setText] = useState("");
  const [kind, setKind] = useState<InterjectionKind>("free");
  const [pendingMessageId, setPendingMessageId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<InterjectFeedback | null>(null);

  if (runId !== seenRunId) {
    setSeenRunId(runId);
    setPendingMessageId(null);
    setFeedback(null);
    setSubmitting(false);
  }

  const applyQuickTemplate = (template: QuickInterjectTemplate) => {
    if (isDisabled || submitting) return;
    setKind(template.kind);
    setText(template.prompt);
    setFeedback(null);
    textareaRef.current?.focus();
  };

  const submitInterjection = async () => {
    const trimmed = text.trim();
    if (isDisabled || submitting || trimmed === "") {
      return;
    }

    const messageId = pendingMessageId ?? (generateMessageId ? generateMessageId() : randomUUID());
    if (pendingMessageId === null) {
      setPendingMessageId(messageId);
    }

    const resolvedTargetSeat =
      selectedSeatId !== "" ? selectedSeatId : extractMentionedSeat(trimmed, selectableSeats);
    const resolvedIssueId =
      selectedIssueId !== "" ? selectedIssueId : extractMentionedIssue(trimmed, issues);

    const value: InterjectionSignal = {
      text: trimmed,
      kind,
      messageId,
      ...(resolvedTargetSeat !== undefined ? { targetSeat: resolvedTargetSeat } : {}),
      ...(resolvedIssueId !== undefined ? { issueId: resolvedIssueId } : {}),
    };

    const signalInput: InterjectSignalInput = {
      runId,
      messageId,
      value,
    };

    setSubmitting(true);

    if (onSignal !== undefined) {
      try {
        const result = await onSignal(signalInput);
        const delivery = normalizeSignalDelivery(result);
        setPendingMessageId(null);
        setText("");
        setKind("free");
        setFeedback({ kind: "receipt", delivery, messageId });
      } catch (cause) {
        setFeedback({
          kind: "error",
          message: extractErrorMessage(cause),
          messageId,
        });
      }
      setSubmitting(false);
      return;
    }

    if (environmentId === null) {
      setFeedback({
        kind: "error",
        message: gt`No active environment connection.`,
        messageId,
      });
      setSubmitting(false);
      return;
    }

    const result = await signalCommand({
      environmentId,
      input: signalInput,
    });
    if (result._tag === "Failure") {
      setFeedback({
        kind: "error",
        message: extractErrorMessage(result.cause),
        messageId,
      });
    } else {
      const delivery = normalizeSignalDelivery(result.value);
      setPendingMessageId(null);
      setText("");
      setKind("free");
      setFeedback({ kind: "receipt", delivery, messageId });
    }
    setSubmitting(false);
  };

  const seatAriaLabel = gt`Mention seat`;
  const issueAriaLabel = gt`Link issue`;
  const noPermissionPlaceholder = gt`Interjections disabled (missing permission)`;
  const runEndedPlaceholder = gt`Discussion run has ended`;
  const activePlaceholder = gt`Interject anytime: use @seat, #issue, or quick prompts (Enter to send)…`;
  const activeReceipt = feedback?.kind === "receipt" ? receiptMeta(feedback.delivery, gt) : null;

  return (
    <div
      data-prd-interject-bar=""
      className="shrink-0 border-t border-border bg-card/80 px-3.5 py-2.5"
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label={seatAriaLabel}
              data-prd-interject-seat=""
              disabled={isDisabled || submitting}
              value={selectedSeatId}
              onChange={(event) => setSelectedSeatId(event.target.value)}
              className="h-6 rounded border border-input bg-popover px-2 text-2xs text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              <option value="">
                <T>@ All seats</T>
              </option>
              {selectableSeats.map((seat) => (
                <option key={seat.seatId} value={seat.seatId}>
                  @ {seat.label}
                </option>
              ))}
            </select>

            <select
              aria-label={issueAriaLabel}
              data-prd-interject-issue=""
              disabled={isDisabled || submitting}
              value={selectedIssueId}
              onChange={(event) => setSelectedIssueId(event.target.value)}
              className="h-6 rounded border border-input bg-popover px-2 text-2xs text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              <option value="">
                <T># No specific issue</T>
              </option>
              {issues.map((issue) => (
                <option key={issue.id} value={issue.id}>
                  #{issue.id} {issue.title}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {QUICK_INTERJECT_PROMPTS.map((template) => (
              <Tooltip key={template.kind}>
                <TooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant={kind === template.kind ? "default" : "outline"}
                      disabled={isDisabled || submitting}
                      data-prd-interject-quick={template.kind}
                      onClick={() => applyQuickTemplate(template)}
                    >
                      {quickIcon(template.kind)}
                      <span>{resolveMsg(template.label)}</span>
                    </Button>
                  }
                />
                <TooltipPopup>{template.prompt}</TooltipPopup>
              </Tooltip>
            ))}
          </div>
        </div>

        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Textarea
              ref={textareaRef}
              size="sm"
              rows={1}
              data-prd-interject-input=""
              disabled={isDisabled || submitting}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                if (event.target.value.trim() === "") {
                  setKind("free");
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submitInterjection();
                }
              }}
              placeholder={
                disabledReason === "no_permission"
                  ? noPermissionPlaceholder
                  : disabledReason === "run_ended"
                    ? runEndedPlaceholder
                    : activePlaceholder
              }
            />
          </div>

          <Button
            size="xs"
            variant="default"
            disabled={isDisabled || submitting || text.trim() === ""}
            data-prd-interject-send=""
            onClick={() => void submitInterjection()}
          >
            <MessageSquarePlus className="size-3.5" />
            <span>
              <T>Send</T>
            </span>
          </Button>
        </div>

        {disabledReason !== null && (
          <div
            data-prd-interject-disabled-reason={disabledReason}
            className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground"
          >
            <Badge size="sm" variant="outline">
              {disabledReason === "no_permission" ? <T>No permission</T> : <T>Run ended</T>}
            </Badge>
            <span>
              {disabledReason === "no_permission" ? (
                <T>Orchestration operate permission is required to send interjections.</T>
              ) : (
                <T>This discussion run has reached a terminal state.</T>
              )}
            </span>
          </div>
        )}

        {disabledReason === null && hasOpenGate && (
          <div data-prd-interject-gate-hint="" className="text-2xs text-muted-foreground">
            <T>
              At verdict gate: new interjections will drain if another debate round is triggered.
            </T>
          </div>
        )}

        {feedback !== null && feedback.kind === "receipt" && activeReceipt !== null && (
          <Alert
            size="compact"
            variant={activeReceipt.variant}
            data-prd-interject-receipt={feedback.delivery}
            data-message-id={feedback.messageId}
          >
            <AlertTitle>{activeReceipt.title}</AlertTitle>
            <AlertDescription>
              <span className="font-mono text-2xs">
                <T>
                  messageId: <Var>{feedback.messageId}</Var>
                </T>
              </span>
            </AlertDescription>
          </Alert>
        )}

        {feedback !== null && feedback.kind === "error" && (
          <Alert
            size="compact"
            variant="error"
            data-prd-interject-error=""
            data-message-id={feedback.messageId}
          >
            <AlertTitle>
              <T>Delivery failed (retry keeps messageId)</T>
            </AlertTitle>
            <AlertDescription>
              <div className="flex flex-col gap-1">
                <span>{feedback.message}</span>
                <span className="font-mono text-2xs">
                  <T>
                    messageId: <Var>{feedback.messageId}</Var>
                  </T>
                </span>
              </div>
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                disabled={isDisabled || submitting}
                data-prd-interject-retry=""
                onClick={() => void submitInterjection()}
              >
                <RotateCcw className="size-3" />
                <span>
                  <T>Retry</T>
                </span>
              </Button>
            </AlertAction>
          </Alert>
        )}
      </div>
    </div>
  );
}
