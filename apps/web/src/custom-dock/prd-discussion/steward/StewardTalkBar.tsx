import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  buildStewardControlSignalInput,
  buildStewardTalkSignalInput,
  isStewardControlSupported,
  resolveStewardStatus,
  stewardAvailableActions,
  stewardStatusFingerprint,
  type StewardStatusOverride,
} from "@t3tools/client-runtime/workflows";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StewardControl, StewardStatus } from "@t3tools/contracts/workflow";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { randomUUID } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import {
  classifyStewardFailure,
  stewardFailureBadgeVariant,
  stewardFailureKindLabel,
} from "./stewardDiagnostics";
import { CHIEF_STEWARD_WORKFLOW_NAME } from "./stewardSchemas";

const TERMINAL_STATUSES = new Set(["completed", "cancelled", "stopped", "failed"]);

export interface StewardTalkBarProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly runWorkflow?: string | null | undefined;
  readonly runVersion?: number | null | undefined;
  readonly runStatus: string | null;
  readonly runEndedAt: string | null;
  readonly stewardStatus?: StewardStatus | null | undefined;
  readonly deliveryOutcome?: "verified" | "partial" | "blocked" | "delivered" | null | undefined;
  readonly hasSlices?: boolean | undefined;
  readonly onRefreshDetail?: (() => void) | undefined;
  readonly lockedForSignoff?: boolean | undefined;
}

type TalkFeedback =
  | { readonly kind: "delivered" }
  | { readonly kind: "buffered" }
  | { readonly kind: "already_delivered" }
  | { readonly kind: "error"; readonly detail: string };

type ControlFeedback =
  | { readonly kind: "delivered" }
  | { readonly kind: "buffered" }
  | { readonly kind: "already_delivered" }
  | { readonly kind: "error"; readonly detail: string };

interface PendingControlRequest {
  readonly action: StewardControl["action"];
  readonly epoch: number;
  readonly messageId: string;
}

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

function stewardPhaseBadgeInfo(
  phase: StewardStatus["phase"],
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "info" | "warning" | "success" | "secondary";
} {
  switch (phase) {
    case "running":
      return { label: copy.stewardControlPhaseRunning, variant: "info" };
    case "stopping":
      return { label: copy.stewardControlPhaseStopping, variant: "secondary" };
    case "paused":
      return { label: copy.stewardControlPhasePaused, variant: "warning" };
    case "takeover":
      return { label: copy.stewardControlPhaseTakeover, variant: "warning" };
    case "consent":
      return { label: copy.stewardControlPhaseConsent, variant: "warning" };
    case "awaiting_human":
      return { label: copy.stewardControlPhaseAwaitingHuman, variant: "warning" };
    case "signing":
      return { label: copy.stewardControlPhaseSigning, variant: "info" };
    case "delivered":
      return { label: copy.stewardControlPhaseDelivered, variant: "success" };
  }
}

function controlActionCopy(
  action: StewardControl["action"],
  copy: ReturnType<typeof useDockCopy>,
): { readonly label: string; readonly variant: "default" | "outline" } {
  switch (action) {
    case "pause":
      return { label: copy.stewardControlPauseBtn, variant: "outline" };
    case "takeover":
      return { label: copy.stewardControlTakeoverBtn, variant: "outline" };
    case "return_verify":
      return { label: copy.stewardControlReturnVerifyBtn, variant: "default" };
    case "return_continue":
      return { label: copy.stewardControlReturnContinueBtn, variant: "outline" };
    case "consent":
      return { label: copy.stewardControlConsentBtn, variant: "default" };
  }
}

function formatReceiptCopy(
  status: Pick<StewardStatus, "lastConsumedSeq" | "maxReceivedSeq">,
  copy: ReturnType<typeof useDockCopy>,
): string | null {
  if (status.maxReceivedSeq <= 0) return null;
  const pending = Math.max(0, status.maxReceivedSeq - status.lastConsumedSeq);
  if (pending === 0) {
    return copy.stewardControlReceiptDone
      .replace("{consumed}", String(status.lastConsumedSeq))
      .replace("{received}", String(status.maxReceivedSeq));
  }
  return copy.stewardControlReceiptPending
    .replace("{consumed}", String(status.lastConsumedSeq))
    .replace("{received}", String(status.maxReceivedSeq))
    .replace("{pending}", String(pending));
}

export function StewardTalkBar({
  environmentId,
  runId,
  runWorkflow,
  runVersion,
  runStatus,
  runEndedAt,
  stewardStatus = null,
  deliveryOutcome = null,
  hasSlices = false,
  onRefreshDetail,
  lockedForSignoff = false,
}: StewardTalkBarProps) {
  const copy = useDockCopy();
  const canSignal = useAtomValue(serverEnvironment.signalWorkflowRun.permissionAtom(environmentId));
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const signalCommand = useAtomCommand(serverEnvironment.signalWorkflowRun, {
    label: "chief-steward talkbar signal",
    reportFailure: false,
  });

  const [seenRunId, setSeenRunId] = useState(runId);
  const [text, setText] = useState("");
  const [pendingMessageId, setPendingMessageId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<TalkFeedback | null>(null);
  const [stewardOverride, setStewardOverride] = useState<StewardStatusOverride | null>(null);
  const [pendingControl, setPendingControl] = useState<PendingControlRequest | null>(null);
  const [controlSubmitting, setControlSubmitting] = useState<StewardControl["action"] | null>(null);
  const [controlFeedback, setControlFeedback] = useState<ControlFeedback | null>(null);

  if (seenRunId !== runId) {
    setSeenRunId(runId);
    setPendingMessageId(null);
    setSubmitting(false);
    setFeedback(null);
    setStewardOverride(null);
    setPendingControl(null);
    setControlSubmitting(null);
    setControlFeedback(null);
  }

  const controlsSupported =
    runId !== null &&
    typeof runVersion === "number" &&
    isStewardControlSupported({
      workflow: runWorkflow ?? CHIEF_STEWARD_WORKFLOW_NAME,
      version: runVersion,
    });
  const effectiveSteward = controlsSupported
    ? resolveStewardStatus(stewardStatus, stewardOverride)
    : null;

  const runEnded =
    runId === null ||
    runEndedAt != null ||
    (runStatus !== null && TERMINAL_STATUSES.has(runStatus)) ||
    effectiveSteward?.phase === "delivered";
  const signoffLocked = lockedForSignoff || effectiveSteward?.phase === "signing";
  const isDisabled = environmentId === null || !canSignal || runEnded || signoffLocked;
  const canControl = canSignal && canWriteSourceControl;
  const availableActions =
    controlsSupported && effectiveSteward !== null && !runEnded && !signoffLocked
      ? stewardAvailableActions(effectiveSteward)
      : [];

  const placeholder = !canSignal
    ? copy.stewardTalkNoPermPlaceholder
    : runEnded
      ? copy.stewardTalkEndedPlaceholder
      : signoffLocked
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
    const baseFingerprint = stewardStatusFingerprint(stewardStatus);
    setSubmitting(true);
    setFeedback(null);

    const result = await signalCommand({
      environmentId,
      input: buildStewardTalkSignalInput({
        runId,
        messageId,
        text: trimmed,
      }),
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
    if (controlsSupported && result.value.steward !== undefined) {
      setStewardOverride({ baseFingerprint, steward: result.value.steward });
      onRefreshDetail?.();
    }
    setFeedback({
      kind: result.value.delivery,
    });
  };

  const submitControl = async (action: StewardControl["action"]) => {
    if (
      !controlsSupported ||
      effectiveSteward === null ||
      !canControl ||
      runEnded ||
      signoffLocked ||
      controlSubmitting !== null ||
      environmentId === null ||
      runId === null ||
      typeof runVersion !== "number"
    ) {
      return;
    }

    const messageId =
      pendingControl !== null &&
      pendingControl.action === action &&
      pendingControl.epoch === effectiveSteward.epoch
        ? pendingControl.messageId
        : randomUUID();
    const payload = buildStewardControlSignalInput({
      run: {
        runId,
        workflow: runWorkflow ?? CHIEF_STEWARD_WORKFLOW_NAME,
        version: runVersion,
      },
      status: effectiveSteward,
      action,
      messageId,
    });
    if (payload === null) {
      return;
    }

    const baseFingerprint = stewardStatusFingerprint(stewardStatus);
    setPendingControl({ action, epoch: effectiveSteward.epoch, messageId });
    setControlSubmitting(action);
    setControlFeedback(null);

    const result = await signalCommand({
      environmentId,
      input: payload,
    });

    setControlSubmitting(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setControlFeedback({ kind: "error", detail: extractSignalFailure(result) });
      }
      return;
    }

    setPendingControl(null);
    if (result.value.steward !== undefined) {
      setStewardOverride({ baseFingerprint, steward: result.value.steward });
    }
    onRefreshDetail?.();
    setControlFeedback({ kind: result.value.delivery });
  };

  const endedNonDelivered = runEnded && effectiveSteward?.phase !== "delivered";
  const phaseInfo =
    effectiveSteward !== null
      ? endedNonDelivered
        ? deliveryOutcome === "blocked"
          ? { label: copy.stewardReportBlockedPill, variant: "secondary" as const }
          : deliveryOutcome === "partial"
            ? {
                label: hasSlices
                  ? copy.stewardReportPartialBadge
                  : copy.stewardReportCandidatePreservedBadge,
                variant: "warning" as const,
              }
            : {
                label:
                  runStatus === "completed" ? copy.stewardStatusDone : copy.stewardStatusCancelled,
                variant: (runStatus === "completed" ? "success" : "secondary") as
                  | "success"
                  | "secondary",
              }
        : stewardPhaseBadgeInfo(effectiveSteward.phase, copy)
      : null;
  const controlPhaseAttr =
    effectiveSteward === null
      ? undefined
      : endedNonDelivered
        ? (runStatus ?? "ended")
        : effectiveSteward.phase;
  const receiptText = effectiveSteward !== null ? formatReceiptCopy(effectiveSteward, copy) : null;
  const controlReason = effectiveSteward?.reason?.trim() ?? "";
  const controlFailureKind = controlReason !== "" ? classifyStewardFailure(controlReason) : "other";
  const controlWorktreePath =
    effectiveSteward !== null &&
    !runEnded &&
    (effectiveSteward.phase === "takeover" ||
      effectiveSteward.phase === "paused" ||
      effectiveSteward.phase === "awaiting_human")
      ? (effectiveSteward.worktreePath?.trim() ?? "")
      : "";

  return (
    <footer
      data-steward-talkbar=""
      data-locked-signoff={signoffLocked ? "true" : "false"}
      className="flex shrink-0 flex-col gap-2 border-t border-border bg-card px-5 py-3"
    >
      {controlsSupported && effectiveSteward !== null && phaseInfo !== null && (
        <div
          data-steward-control-bar=""
          data-steward-epoch={String(effectiveSteward.epoch)}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Badge
              size="sm"
              variant={phaseInfo.variant}
              data-steward-control-phase={controlPhaseAttr}
            >
              {phaseInfo.label}
            </Badge>

            {effectiveSteward.degraded && (
              <Badge size="sm" variant="warning" data-steward-degraded-badge="">
                {copy.stewardControlDegradedBadge}
              </Badge>
            )}

            {receiptText !== null && (
              <Badge size="sm" variant="outline" data-steward-receipt-status="">
                {receiptText}
              </Badge>
            )}

            {effectiveSteward.limit > 0 && (
              <Badge size="sm" variant="secondary" data-steward-budget="">
                {copy.stewardControlBudget
                  .replace("{spent}", String(effectiveSteward.spent))
                  .replace("{limit}", String(effectiveSteward.limit))}
              </Badge>
            )}

            {controlWorktreePath !== "" && (
              <span
                data-steward-control-worktree=""
                className="max-w-xs truncate font-mono text-xs text-muted-foreground"
              >
                {controlWorktreePath}
              </span>
            )}

            {controlFailureKind !== "other" && (
              <Badge
                size="sm"
                variant={stewardFailureBadgeVariant(controlFailureKind)}
                data-steward-control-failure-kind={controlFailureKind}
              >
                {stewardFailureKindLabel(controlFailureKind, copy)}
              </Badge>
            )}

            {controlReason !== "" && (
              <span data-steward-control-reason="" className="text-xs text-warning-foreground">
                {controlReason}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {controlFeedback !== null && (
              <span
                role={controlFeedback.kind === "error" ? "alert" : "status"}
                data-steward-control-feedback={controlFeedback.kind}
                className={
                  controlFeedback.kind === "error"
                    ? "text-xs text-destructive"
                    : "text-xs text-success-foreground"
                }
              >
                {controlFeedback.kind === "delivered"
                  ? copy.stewardControlToastDelivered
                  : controlFeedback.kind === "buffered"
                    ? copy.stewardControlToastBuffered
                    : controlFeedback.kind === "already_delivered"
                      ? copy.stewardControlToastAlreadyDelivered
                      : `${copy.stewardControlToastError}: ${controlFeedback.detail}`}
              </span>
            )}

            {availableActions.length > 0 && !canControl && (
              <span data-steward-control-no-perm="" className="text-xs text-muted-foreground">
                {copy.stewardControlNoPerm}
              </span>
            )}

            {availableActions.map((action) => {
              const actionUi = controlActionCopy(action, copy);
              return (
                <Button
                  key={action}
                  type="button"
                  size="xs"
                  variant={actionUi.variant}
                  data-steward-control-action={action}
                  disabled={!canControl || controlSubmitting !== null}
                  onClick={() => void submitControl(action)}
                >
                  {actionUi.label}
                </Button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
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
                : feedback.kind === "already_delivered"
                  ? copy.stewardTalkToastAlreadyDelivered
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
      </div>
    </footer>
  );
}
