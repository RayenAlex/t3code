import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { randomUUID } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";

const TERMINAL_STATUSES = new Set(["completed", "cancelled", "stopped", "failed"]);

export interface StewardTalkBarProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly runStatus: string | null;
  readonly runEndedAt: string | null;
  readonly lockedForSignoff?: boolean | undefined;
}

type TalkFeedback =
  | { readonly kind: "delivered" }
  | { readonly kind: "buffered" }
  | { readonly kind: "error"; readonly detail: string };

function extractSignalFailure(result: {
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

export function StewardTalkBar({
  environmentId,
  runId,
  runStatus,
  runEndedAt,
  lockedForSignoff = false,
}: StewardTalkBarProps) {
  const copy = useDockCopy();
  const canSignal = useAtomValue(serverEnvironment.signalWorkflowRun.permissionAtom(environmentId));
  const signalCommand = useAtomCommand(serverEnvironment.signalWorkflowRun, {
    label: "chief-steward talkbar signal",
    reportFailure: false,
  });

  const [seenRunId, setSeenRunId] = useState(runId);
  const [text, setText] = useState("");
  const [pendingMessageId, setPendingMessageId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<TalkFeedback | null>(null);

  if (seenRunId !== runId) {
    setSeenRunId(runId);
    setPendingMessageId(null);
    setSubmitting(false);
    setFeedback(null);
  }

  const runEnded =
    runId === null ||
    runEndedAt != null ||
    (runStatus !== null && TERMINAL_STATUSES.has(runStatus));
  const isDisabled = environmentId === null || !canSignal || runEnded || lockedForSignoff;

  const placeholder = !canSignal
    ? copy.stewardTalkNoPermPlaceholder
    : runEnded
      ? copy.stewardTalkEndedPlaceholder
      : lockedForSignoff
        ? copy.stewardTalkLockedSubmitting
        : copy.stewardTalkPlaceholder;

  const submitTalk = async () => {
    const trimmed = text.trim();
    if (isDisabled || submitting || environmentId === null || runId === null || trimmed === "") {
      return;
    }

    const messageId = pendingMessageId ?? randomUUID();
    if (pendingMessageId === null) {
      setPendingMessageId(messageId);
    }
    setSubmitting(true);
    setFeedback(null);

    const result = await signalCommand({
      environmentId,
      input: {
        runId,
        messageId,
        value: {
          text: trimmed,
          messageId,
        },
      },
    });

    setSubmitting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setFeedback({ kind: "error", detail: extractSignalFailure(result) });
      }
      return;
    }

    setPendingMessageId(null);
    setText("");
    setFeedback({
      kind: result.value.delivery === "buffered" ? "buffered" : "delivered",
    });
  };

  return (
    <footer
      data-steward-talkbar=""
      data-locked-signoff={lockedForSignoff ? "true" : "false"}
      className="flex shrink-0 flex-wrap items-center gap-3 border-t border-border bg-card px-5 py-3"
    >
      <div className="min-w-0 flex-1">
        <Input
          data-steward-talk-input=""
          value={text}
          disabled={isDisabled || submitting}
          placeholder={placeholder}
          onChange={(event) => {
            setText(event.target.value);
            if (feedback !== null) setFeedback(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submitTalk();
            }
          }}
        />
      </div>

      {feedback !== null && (
        <span
          role={feedback.kind === "error" ? "alert" : "status"}
          data-steward-talk-feedback={feedback.kind}
          className={
            feedback.kind === "error"
              ? "text-sm text-destructive"
              : "text-sm text-success-foreground"
          }
        >
          {feedback.kind === "delivered"
            ? copy.stewardTalkToastDelivered
            : feedback.kind === "buffered"
              ? copy.stewardTalkToastBuffered
              : `${copy.stewardTalkToastError}: ${feedback.detail}`}
        </span>
      )}

      <Button
        type="button"
        size="default"
        variant="default"
        data-steward-talk-send=""
        disabled={isDisabled || submitting || text.trim() === ""}
        onClick={() => void submitTalk()}
      >
        {copy.stewardTalkSendBtn}
      </Button>
    </footer>
  );
}
