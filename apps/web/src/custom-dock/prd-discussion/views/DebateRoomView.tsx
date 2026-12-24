import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Flame,
  Lightbulb,
  Play,
  Scale,
  Square,
  Target,
  Users,
} from "lucide-react";
import { useRef, useState, type CSSProperties } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../components/ui/tooltip";
import { requestConfirmDialog } from "../../../confirmDialog";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { cn } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import { MascotAvatar } from "../avatars/MascotAvatar";
import {
  usePrdDiscussionRun,
  type ActiveDiscussionStep,
  type DiscussionParticipant,
  type ParticipantActivityStatus,
} from "../hooks/usePrdDiscussionRun";
import {
  formatTokenCount,
  useRunTokenSummary,
  type RunTokenSummary,
} from "../hooks/useRunTokenSummary";
import { InterjectBar } from "../verdict/InterjectBar";
import { getBuiltInRole } from "../roles/builtInRoles";
import { LiveProgressBubble } from "./LiveProgressBubble";
import type {
  ModelSpec,
  ProposalSeatEntry,
  RemarkAction,
  VerifiedIssue,
  VerifiedSeatPosition,
} from "../schemas";
import "./debate-room.css";

export type IssueFilterMode = "all" | "disputed" | "consensus" | "pending";
export type StreamGroupByMode = "round" | "issue" | "role";

export interface ThreadOpenTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface DebateRoomViewProps {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly runs?: ReadonlyArray<WorkflowRun>;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly active?: boolean;
  readonly focusMessageDomId?: string | null;
  readonly onFocusMessageConsumed?: () => void;
  readonly onSelectRun?: (runId: string) => void;
  readonly onGoToVerdict?: () => void;
  readonly onOpenThread?: (target: ThreadOpenTarget) => void;
}

interface StreamMessage {
  readonly domId: string;
  readonly round: number;
  readonly seatId: string;
  readonly role: string;
  readonly label: string;
  readonly modelLabel: string;
  readonly avatarId: string;
  readonly color: string;
  readonly isModerator: boolean;
  readonly modelSwitched: boolean;
  readonly threadId: string | null;
  readonly action: "proposal" | RemarkAction;
  readonly stance: string;
  readonly issueId: string | null;
  readonly changedMind: boolean;
  readonly previousStance?: string | undefined;
  readonly devilAdvocate: boolean;
  readonly targetSeatId?: string | undefined;
  readonly targetQuote?: string | undefined;
  readonly body: string;
  readonly extraSections?: ReadonlyArray<{ readonly title: string; readonly text: string }>;
  readonly evidence: ReadonlyArray<string>;
  readonly verbatimUnverified: boolean;
  readonly verbatimFailureReason?: string | undefined;
}

function formatModelLabel(model: ModelSpec | undefined, fallback: string): string {
  if (model === undefined) return fallback;
  const activeFlags = (model.options ?? [])
    .filter(
      (entry) => entry.value === true || (typeof entry.value === "string" && entry.value !== ""),
    )
    .map((entry) => (typeof entry.value === "boolean" ? entry.id : `${entry.id}:${entry.value}`));
  return activeFlags.length > 0 ? `${model.model} (${activeFlags.join(", ")})` : model.model;
}

function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function classifyPositionPolarity(stance: string): "support" | "oppose" | "neutral" {
  const normalized = stance.toLowerCase();
  if (
    normalized.includes("反对") ||
    normalized.includes("质疑") ||
    normalized.includes("反驳") ||
    normalized.includes("否决") ||
    normalized.includes("oppose") ||
    normalized.includes("reject") ||
    normalized.includes("rebut")
  ) {
    return "oppose";
  }
  if (
    normalized.includes("支持") ||
    normalized.includes("同意") ||
    normalized.includes("赞成") ||
    normalized.includes("建议") ||
    normalized.includes("采纳") ||
    normalized.includes("support") ||
    normalized.includes("agree") ||
    normalized.includes("concede")
  ) {
    return "support";
  }
  return "neutral";
}

function actionBadgeMeta(
  action: "proposal" | RemarkAction,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "default" | "info" | "success" | "warning" | "error" | "secondary";
} {
  switch (action) {
    case "proposal":
      return { label: copy.prdRoomActionProposal, variant: "info" };
    case "rebut":
      return { label: copy.prdRoomActionRebut, variant: "error" };
    case "concede":
      return { label: copy.prdRoomActionConcede, variant: "success" };
    case "question":
      return { label: copy.prdRoomActionQuestion, variant: "warning" };
    case "evidence":
      return { label: copy.prdRoomActionEvidence, variant: "secondary" };
    case "new_issue":
      return { label: copy.prdRoomActionNewIssue, variant: "default" };
  }
}

function participantStatusMeta(
  status: ParticipantActivityStatus,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "outline" | "info" | "success" | "error";
} {
  switch (status) {
    case "waiting":
      return { label: copy.prdRoomStatusWaiting, variant: "outline" };
    case "running":
      return { label: copy.prdRoomStatusRunning, variant: "info" };
    case "spoken":
      return { label: copy.prdRoomStatusSpoken, variant: "success" };
    case "failed":
      return { label: copy.prdRoomStatusFailed, variant: "error" };
  }
}

function formatTokenBadgeText(
  summary: RunTokenSummary,
  copy: ReturnType<typeof useDockCopy>,
): string {
  if (summary.status === "unavailable" || summary.totalTokens === null) {
    return copy.prdRoomTokenUnavailable;
  }
  const formatted = formatTokenCount(summary.totalTokens);
  if (summary.status === "partial") {
    return copy.prdRoomTokenPartial.replace("{total}", formatted);
  }
  return copy.prdRoomTokenComplete.replace("{total}", formatted);
}

function formatTokenTooltip(
  summary: RunTokenSummary,
  copy: ReturnType<typeof useDockCopy>,
): string {
  const inputLabel =
    summary.inputTokens === null ? copy.missingMetric : formatTokenCount(summary.inputTokens);
  const outputLabel =
    summary.outputTokens === null ? copy.missingMetric : formatTokenCount(summary.outputTokens);
  return copy.prdRoomTokenTooltip
    .replace("{input}", inputLabel)
    .replace("{output}", outputLabel)
    .replace("{missing}", String(summary.missingThreadCount))
    .replace("{truncated}", String(summary.truncatedThreadCount));
}

function buildProposalMessages(
  proposals: ReadonlyArray<ProposalSeatEntry>,
  participantBySeatId: ReadonlyMap<string, DiscussionParticipant>,
  copy: ReturnType<typeof useDockCopy>,
): ReadonlyArray<StreamMessage> {
  return proposals.map((entry) => {
    const participant = participantBySeatId.get(entry.seatId);
    const roleMeta = getBuiltInRole(entry.role);
    const extraSections: Array<{ readonly title: string; readonly text: string }> = [];
    if (
      entry.proposal.fullText.trim() !== "" &&
      entry.proposal.fullText.trim() !== entry.proposal.architecture.trim()
    ) {
      extraSections.push({
        title: copy.prdRoomProposalFullText,
        text: entry.proposal.fullText,
      });
    }
    if (entry.proposal.crossDomainAnalogy) {
      extraSections.push({
        title: copy.prdRoomProposalCrossDomain,
        text: entry.proposal.crossDomainAnalogy,
      });
    }
    return {
      domId: `prd-msg-proposal-${entry.seatId}`,
      round: 0,
      seatId: entry.seatId,
      role: entry.role,
      label: participant?.label ?? entry.label,
      modelLabel: formatModelLabel(participant?.model, copy.prdRoomDefaultModel),
      avatarId: participant?.avatarId ?? roleMeta?.avatarId ?? entry.role,
      color: participant?.color ?? roleMeta?.color ?? "#64748b",
      isModerator: false,
      modelSwitched: false,
      threadId: entry.threadId,
      action: "proposal",
      stance: entry.proposal.stanceSummary || entry.proposal.title,
      issueId: null,
      changedMind: false,
      devilAdvocate: false,
      body: entry.proposal.architecture || entry.proposal.fullText || entry.proposal.stanceSummary,
      extraSections,
      evidence: [],
      verbatimUnverified: false,
    };
  });
}

function indexVerbatimStatus(
  issues: ReadonlyArray<VerifiedIssue>,
): ReadonlyMap<string, VerifiedSeatPosition> {
  const map = new Map<string, VerifiedSeatPosition>();
  for (const issue of issues) {
    for (const pos of issue.positions) {
      map.set(`${issue.id}\0${pos.seatId}`, pos);
    }
  }
  return map;
}

function findQuoteTargetMessage(
  allMessages: ReadonlyArray<StreamMessage>,
  currentIndex: number,
  targetSeatId: string | undefined,
  issueId: string | null,
): StreamMessage | null {
  if (!targetSeatId) return null;
  if (issueId !== null) {
    for (let i = currentIndex - 1; i >= 0; i--) {
      const candidate = allMessages[i]!;
      if (candidate.seatId === targetSeatId && candidate.issueId === issueId) {
        return candidate;
      }
    }
  }
  for (let i = currentIndex - 1; i >= 0; i--) {
    const candidate = allMessages[i]!;
    if (candidate.seatId === targetSeatId) {
      return candidate;
    }
  }
  return null;
}

export function DebateRoomView({
  environmentId,
  run,
  runs,
  openQuestions,
  active = true,
  focusMessageDomId = null,
  onFocusMessageConsumed,
  onSelectRun,
  onGoToVerdict,
  onOpenThread,
}: DebateRoomViewProps) {
  const copy = useDockCopy();
  const nowMinute = useNowMinute();

  const [issueFilter, setIssueFilter] = useState<IssueFilterMode>("all");
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [streamGroupBy, setStreamGroupBy] = useState<StreamGroupByMode>("round");
  const [onlyChangedMind, setOnlyChangedMind] = useState(false);
  const [rootCauseExpanded, setRootCauseExpanded] = useState(false);
  const [highlightedDomId, setHighlightedDomId] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<"stream" | "issues" | "participants">("stream");
  const highlightTimerRef = useRef<number | null>(null);
  const autoScrolledKeyRef = useRef<string | null>(null);

  const canResume = useAtomValue(serverEnvironment.resumeWorkflowRun.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const resumeRunCommand = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "prd-discussion resume",
  });
  const cancelRunCommand = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "prd-discussion cancel",
  });
  const [actionBusy, setActionBusy] = useState(false);

  const parsed = usePrdDiscussionRun({
    environmentId,
    run,
    ...(openQuestions === undefined ? {} : { openQuestions }),
    active,
  });

  const tokenSummary = useRunTokenSummary(parsed?.threadTargets ?? [], active);
  const hasStreamItems =
    parsed !== null &&
    ((parsed.proposals?.proposals.length ?? 0) > 0 ||
      parsed.debateRounds.some((round) => round.turns.length > 0) ||
      parsed.activeSteps.length > 0 ||
      parsed.discovery !== null);
  const scrollTargetRunId = parsed?.run.runId ?? run.runId;

  const attachStreamScroll = (node: HTMLDivElement | null) => {
    if (!active) {
      autoScrolledKeyRef.current = null;
      return;
    }
    if (node === null || !hasStreamItems) return;
    const scrollKey =
      focusMessageDomId !== null ? `${scrollTargetRunId}:${focusMessageDomId}` : scrollTargetRunId;
    if (autoScrolledKeyRef.current === scrollKey) return;
    autoScrolledKeyRef.current = scrollTargetRunId;

    const frameId = window.requestAnimationFrame(() => {
      if (focusMessageDomId !== null) {
        const target = document.getElementById(focusMessageDomId);
        if (target !== null) {
          target.scrollIntoView({ behavior: "auto", block: "center" });
          onFocusMessageConsumed?.();
          return;
        }
      }
      node.scrollTop = node.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frameId);
  };

  if (parsed === null) {
    return null;
  }

  const activeRun = parsed.run;
  const participantBySeatId = new Map(parsed.participants.map((p) => [p.seatId, p]));
  const issueById = new Map(parsed.currentIssues.map((issue) => [issue.id, issue]));
  const verbatimStatusByKey = indexVerbatimStatus(parsed.currentIssues);

  const nowMs =
    activeRun.endedAt !== null ? Date.parse(activeRun.endedAt) : Date.parse(`${nowMinute}:00.000Z`);
  const latestBudgetElapsedMs = parsed.budgets.at(-1)?.elapsedMs ?? 0;
  const clockElapsedMs =
    Number.isFinite(nowMs) && parsed.startedAtMs > 0 && nowMs > parsed.startedAtMs
      ? nowMs - parsed.startedAtMs
      : 0;
  const elapsedMs =
    latestBudgetElapsedMs >= clockElapsedMs ? latestBudgetElapsedMs : clockElapsedMs;

  const handleOpenThread = (
    threadId: string | null,
    targetEnvironmentId?: EnvironmentId | null,
  ) => {
    if (!threadId) return;
    onOpenThread?.({
      environmentId: targetEnvironmentId ?? environmentId,
      threadId: ThreadId.make(threadId),
    });
  };

  const handleResumeRun = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    await resumeRunCommand({ environmentId, input: { runId: activeRun.runId } });
    setActionBusy(false);
  };

  const handleCancelRun = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    const confirmed = await (requestConfirmDialog(copy.prdRoomCancelConfirm, {
      variant: "destructive",
    }) ?? Promise.resolve(false));
    if (confirmed) {
      await cancelRunCommand({ environmentId, input: { runId: activeRun.runId } });
    }
    setActionBusy(false);
  };

  const proposalMessages = buildProposalMessages(
    parsed.proposals?.proposals ?? [],
    participantBySeatId,
    copy,
  );

  const debateMessages: Array<StreamMessage> = [];
  for (const roundPayload of parsed.debateRounds) {
    for (const turnEntry of roundPayload.turns) {
      const participant = participantBySeatId.get(turnEntry.seatId);
      const roleMeta = getBuiltInRole(turnEntry.role);
      const modelLabel = formatModelLabel(participant?.model, copy.prdRoomDefaultModel);
      const avatarId = participant?.avatarId ?? roleMeta?.avatarId ?? turnEntry.role;
      const color = participant?.color ?? roleMeta?.color ?? "#64748b";
      const remarks = turnEntry.turn.remarks;

      if (remarks.length === 0) {
        debateMessages.push({
          domId: `prd-msg-r${roundPayload.round}-${turnEntry.seatId}-summary`,
          round: roundPayload.round,
          seatId: turnEntry.seatId,
          role: turnEntry.role,
          label: participant?.label ?? turnEntry.label,
          modelLabel,
          avatarId,
          color,
          isModerator: false,
          modelSwitched: turnEntry.modelSwitched,
          threadId: turnEntry.threadId,
          action: "evidence",
          stance: turnEntry.turn.stanceSummary,
          issueId: null,
          changedMind: turnEntry.turn.changedMind,
          devilAdvocate:
            Boolean(turnEntry.turn.devilAdvocateMode) ||
            roundPayload.devilAdvocate?.seatId === turnEntry.seatId,
          body: turnEntry.turn.stanceSummary,
          evidence: [],
          verbatimUnverified: false,
        });
        continue;
      }

      remarks.forEach((remark, remarkIndex) => {
        const verbatimInfo = verbatimStatusByKey.get(`${remark.issueId}\0${turnEntry.seatId}`);
        const isDevilForRemark =
          Boolean(turnEntry.turn.devilAdvocateMode) ||
          (roundPayload.devilAdvocate?.seatId === turnEntry.seatId &&
            (roundPayload.devilAdvocate.issueIds.length === 0 ||
              roundPayload.devilAdvocate.issueIds.includes(remark.issueId)));
        debateMessages.push({
          domId: `prd-msg-r${roundPayload.round}-${turnEntry.seatId}-${remarkIndex}`,
          round: roundPayload.round,
          seatId: turnEntry.seatId,
          role: turnEntry.role,
          label: participant?.label ?? turnEntry.label,
          modelLabel,
          avatarId,
          color,
          isModerator: false,
          modelSwitched: turnEntry.modelSwitched && remarkIndex === 0,
          threadId: turnEntry.threadId,
          action: remark.action,
          stance: remark.stance,
          issueId: remark.issueId,
          changedMind: remark.changedMind,
          previousStance: remark.previousStance,
          devilAdvocate: isDevilForRemark,
          targetSeatId: remark.targetSeatId,
          targetQuote: remark.targetQuote,
          body: remark.argument,
          evidence: remark.evidence ?? [],
          verbatimUnverified: verbatimInfo !== undefined && !verbatimInfo.verbatimVerified,
          verbatimFailureReason: verbatimInfo?.verbatimFailureReason,
        });
      });
    }
  }

  const allMessages: ReadonlyArray<StreamMessage> = [...proposalMessages, ...debateMessages];
  const changedMindCount = allMessages.filter((msg) => msg.changedMind).length;

  const filteredMessages = allMessages.filter((msg) => {
    if (selectedIssueId !== null && msg.issueId !== selectedIssueId) return false;
    if (onlyChangedMind && !msg.changedMind) return false;
    return true;
  });

  const allIssues = parsed.currentIssues;
  const isAtGate = parsed.gateQuestion !== null;
  const issueCounts = {
    all: allIssues.length,
    disputed: allIssues.filter((issue) => issue.status === "open").length,
    consensus: allIssues.filter((issue) => issue.status === "consensus").length,
    pending: isAtGate ? allIssues.filter((issue) => issue.status === "open").length : 0,
  };
  const filteredIssues = allIssues.filter((issue) => {
    if (issueFilter === "disputed") return issue.status === "open";
    if (issueFilter === "consensus") return issue.status === "consensus";
    if (issueFilter === "pending") return isAtGate && issue.status === "open";
    return true;
  });

  const selectedIssue = selectedIssueId === null ? null : (issueById.get(selectedIssueId) ?? null);

  const jumpToMessage = (targetDomId: string) => {
    const isCurrentlyVisible = filteredMessages.some((msg) => msg.domId === targetDomId);
    if (!isCurrentlyVisible) {
      setSelectedIssueId(null);
      setOnlyChangedMind(false);
    }
    setHighlightedDomId(targetDomId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedDomId((current) => (current === targetDomId ? null : current));
    }, 1800);

    const scrollTarget = () => {
      document.getElementById(targetDomId)?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    };
    if (isCurrentlyVisible) {
      scrollTarget();
    } else {
      window.requestAnimationFrame(scrollTarget);
    }
  };

  const renderMessageBubble = (msg: StreamMessage, indexInAll: number) => {
    const actionMeta = actionBadgeMeta(msg.action, copy);
    const issue = msg.issueId !== null ? (issueById.get(msg.issueId) ?? null) : null;
    const quoteTarget = findQuoteTargetMessage(
      allMessages,
      indexInAll,
      msg.targetSeatId,
      msg.issueId,
    );
    const targetParticipant = msg.targetSeatId
      ? participantBySeatId.get(msg.targetSeatId)
      : undefined;
    const isHighlighted = highlightedDomId === msg.domId;

    return (
      <article
        key={msg.domId}
        id={msg.domId}
        data-prd-message-id={msg.domId}
        data-devil-advocate={msg.devilAdvocate ? "true" : "false"}
        data-changed-mind={msg.changedMind ? "true" : "false"}
        data-jump-highlighted={isHighlighted ? "true" : "false"}
        className="mx-auto flex w-full max-w-4xl items-start gap-2.5"
      >
        <div className="flex shrink-0 flex-col items-center pt-0.5">
          <div
            className="inline-flex items-center justify-center overflow-hidden rounded-xl border"
            style={{
              borderColor: `color-mix(in srgb, ${msg.color} 42%, transparent)`,
              background: `color-mix(in srgb, ${msg.color} 11%, var(--card))`,
            }}
          >
            <MascotAvatar avatarId={msg.avatarId} color={msg.color} size={36} />
          </div>
        </div>

        <div
          data-prd-bubble=""
          data-bubble-devil={msg.devilAdvocate ? "true" : "false"}
          data-bubble-changed={msg.changedMind ? "true" : "false"}
          className={cn(
            "flex min-w-0 flex-1 flex-col gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-xs transition-colors",
            isHighlighted && "ring-2 ring-primary",
          )}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5" data-prd-nameplate="">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-semibold" style={{ color: msg.color }}>
                  {msg.label}
                </span>
                {msg.isModerator && (
                  <Badge size="sm" variant="secondary">
                    {copy.prdRoleModerator}
                  </Badge>
                )}
                {msg.modelSwitched && (
                  <Badge size="sm" variant="warning">
                    {copy.prdRoomModelSwitchedBadge}
                  </Badge>
                )}
              </div>
              <span className="truncate font-mono text-2xs text-muted-foreground">
                {msg.modelLabel}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Badge size="sm" variant={actionMeta.variant}>
                {actionMeta.label}
              </Badge>
              {msg.devilAdvocate && (
                <Badge size="sm" variant="error">
                  <Flame className="size-3" />
                  {copy.prdRoomDevilAdvocateBadge}
                </Badge>
              )}
              {msg.verbatimUnverified && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge size="sm" variant="warning" data-prd-verbatim-unverified="true">
                        <AlertTriangle className="size-3" />
                        {copy.prdRoomVerbatimWarning}
                      </Badge>
                    }
                  />
                  <TooltipPopup>
                    {msg.verbatimFailureReason ?? copy.prdRoomVerbatimWarning}
                  </TooltipPopup>
                </Tooltip>
              )}
            </div>
          </div>

          {(quoteTarget !== null || (msg.targetQuote !== undefined && msg.targetQuote !== "")) && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-prd-quote-jump={quoteTarget?.domId ?? ""}
                    disabled={quoteTarget === null}
                    onClick={() => {
                      if (quoteTarget !== null) {
                        jumpToMessage(quoteTarget.domId);
                      }
                    }}
                    className="flex w-fit max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-1 text-left text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-75"
                  >
                    <span className="shrink-0 font-medium">
                      {copy.prdRoomReplyQuote.replace(
                        "{target}",
                        targetParticipant?.label ?? msg.targetSeatId ?? "",
                      )}
                    </span>
                    <span className="truncate">
                      {msg.targetQuote ?? quoteTarget?.body.slice(0, 64) ?? ""}
                    </span>
                  </button>
                }
              />
              <TooltipPopup>{copy.prdRoomJumpQuoteTitle}</TooltipPopup>
            </Tooltip>
          )}

          {msg.changedMind && (
            <div
              data-prd-changed-mind-callout=""
              className="flex items-center gap-1.5 rounded-md border border-success/30 bg-success/8 px-2.5 py-1.5 text-2xs font-medium text-success-foreground"
            >
              <Lightbulb className="size-3.5 shrink-0" />
              <span>
                <strong>{copy.prdRoomChangedMindTitle}</strong> ·{" "}
                {msg.previousStance
                  ? copy.prdRoomChangedMindTransition
                      .replace("{prev}", msg.previousStance)
                      .replace("{next}", msg.stance)
                  : copy.prdRoomChangedMindDefault
                      .replace("{role}", msg.label)
                      .replace("{round}", String(msg.round))}
              </span>
            </div>
          )}

          <div
            data-prd-message-body=""
            className="text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground"
          >
            {msg.body}
          </div>

          {msg.extraSections?.map((section) => (
            <div
              key={section.title}
              className="rounded-lg border border-border bg-background/60 p-2.5 text-xs"
            >
              <div className="mb-1 font-medium text-muted-foreground">{section.title}</div>
              <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                {section.text}
              </div>
            </div>
          ))}

          {msg.evidence.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {msg.evidence.map((ev) => (
                <span
                  key={ev}
                  className="inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                >
                  {ev}
                </span>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-2xs">
            {issue !== null ? (
              <button
                type="button"
                onClick={() =>
                  setSelectedIssueId((current) => (current === issue.id ? null : issue.id))
                }
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span className="font-mono">#{issue.id}</span>
                <span>{issue.title}</span>
              </button>
            ) : (
              <span className="font-mono text-muted-foreground">
                {msg.round === 0 ? "R0" : `R${msg.round}`}
              </span>
            )}

            {msg.threadId !== null && (
              <button
                type="button"
                onClick={() => handleOpenThread(msg.threadId)}
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span>{copy.prdRoomThreadLink}</span>
                <ArrowUpRight className="size-3" />
              </button>
            )}
          </div>
        </div>
      </article>
    );
  };

  const allMessageIndexByDomId = new Map(allMessages.map((msg, idx) => [msg.domId, idx]));

  const liveProgressSteps: ReadonlyArray<ActiveDiscussionStep> = (() => {
    if (selectedIssueId !== null || onlyChangedMind) return [];
    if (parsed.activeSteps.length > 0) return parsed.activeSteps;
    if (
      activeRun.endedAt === null &&
      activeRun.status === "running" &&
      allMessages.length === 0 &&
      parsed.discovery === null
    ) {
      return [
        {
          stepName: "discovery",
          stage: "other",
          round: 0,
          seatId: "moderator",
          seatIndex: -1,
          isModerator: true,
          threadId: null,
          environmentId,
          startedAtMs: parsed.startedAtMs,
        },
      ];
    }
    return [];
  })();

  const renderLiveProgressBubbles = () => {
    if (liveProgressSteps.length === 0) return null;
    return (
      <div className="flex flex-col gap-3" data-prd-live-progress-group="">
        {filteredMessages.length > 0 && (
          <div data-prd-round-divider="live">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-info/30 bg-card px-3 py-1 text-2xs font-medium text-info-foreground shadow-xs">
              <span>{copy.prdRoomLiveHeading}</span>
            </span>
          </div>
        )}
        {liveProgressSteps.map((step) => {
          const participant = participantBySeatId.get(step.seatId);
          const modelLabel = formatModelLabel(participant?.model, copy.prdRoomDefaultModel);
          return (
            <LiveProgressBubble
              key={step.stepName}
              step={step}
              participant={participant}
              modelLabel={modelLabel}
              onOpenThread={handleOpenThread}
            />
          );
        })}
      </div>
    );
  };

  const renderGroupedStream = () => {
    if (parsed.isPending && parsed.detail === null) {
      return (
        <div className="m-auto p-8 text-center text-xs text-muted-foreground">
          {copy.prdRoomLoadingDetail}
        </div>
      );
    }

    if (filteredMessages.length === 0) {
      if (liveProgressSteps.length > 0) {
        return renderLiveProgressBubbles();
      }
      return (
        <div className="m-auto flex flex-col items-center gap-3 p-8 text-center">
          <p className="text-sm font-medium text-foreground">{copy.prdRoomEmptyFiltered}</p>
          {(selectedIssueId !== null || onlyChangedMind) && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setSelectedIssueId(null);
                setOnlyChangedMind(false);
              }}
            >
              {copy.prdRoomClearFilters}
            </Button>
          )}
        </div>
      );
    }

    if (streamGroupBy === "issue") {
      const grouped: Array<{
        readonly key: string;
        readonly label: string;
        readonly issue: VerifiedIssue | null;
        readonly messages: ReadonlyArray<StreamMessage>;
      }> = [];
      for (const issue of allIssues) {
        const msgs = filteredMessages.filter((m) => m.issueId === issue.id);
        if (msgs.length > 0) {
          grouped.push({
            key: issue.id,
            label: `#${issue.id} ${issue.title}`,
            issue,
            messages: msgs,
          });
        }
      }
      const unlinked = filteredMessages.filter(
        (m) => m.issueId === null || !issueById.has(m.issueId),
      );
      if (unlinked.length > 0) {
        grouped.push({
          key: "__proposals__",
          label: copy.prdRoomProposalsDivider,
          issue: null,
          messages: unlinked,
        });
      }
      return grouped.map((section) => (
        <div key={section.key} className="flex flex-col gap-3">
          <div data-prd-round-divider="">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-2xs font-medium text-foreground shadow-xs">
              <span>{section.label}</span>
              {section.issue !== null && (
                <Badge
                  size="sm"
                  variant={section.issue.status === "consensus" ? "success" : "warning"}
                >
                  {section.issue.status === "consensus"
                    ? copy.prdRoomStatusConsensus
                    : isAtGate
                      ? copy.prdRoomStatusPending
                      : copy.prdRoomStatusDisputed}
                </Badge>
              )}
            </span>
          </div>
          {section.messages.map((msg) =>
            renderMessageBubble(msg, allMessageIndexByDomId.get(msg.domId) ?? 0),
          )}
        </div>
      ));
    }

    if (streamGroupBy === "role") {
      const seatOrder = [...new Set(filteredMessages.map((m) => m.seatId))];
      return seatOrder.map((seatId) => {
        const seatMsgs = filteredMessages.filter((m) => m.seatId === seatId);
        const participant = participantBySeatId.get(seatId);
        return (
          <div key={seatId} className="flex flex-col gap-3">
            <div data-prd-round-divider="">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-2xs font-medium text-foreground shadow-xs">
                <span>{participant?.label ?? seatId}</span>
                <span className="text-muted-foreground">({seatMsgs.length})</span>
              </span>
            </div>
            {seatMsgs.map((msg) =>
              renderMessageBubble(msg, allMessageIndexByDomId.get(msg.domId) ?? 0),
            )}
          </div>
        );
      });
    }

    const rounds = [...new Set(filteredMessages.map((m) => m.round))].sort((a, b) => a - b);
    return rounds.map((roundNum) => {
      const rMsgs = filteredMessages.filter((m) => m.round === roundNum);
      const roundPayload =
        roundNum > 0
          ? (parsed.debateRounds.find((entry) => entry.round === roundNum) ?? null)
          : null;
      const changedInRound = rMsgs.filter((m) => m.changedMind).length;
      const dividerTitle =
        roundNum === 0
          ? copy.prdRoomProposalsDivider
          : copy.prdRoomRoundDivider
              .replace("{round}", String(roundNum))
              .replace("{summary}", roundPayload?.merge.roundSummary || "");

      return (
        <div key={roundNum} className="flex flex-col gap-3">
          <div data-prd-round-divider={roundNum}>
            <span className="inline-flex flex-wrap items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-2xs text-muted-foreground shadow-xs">
              <strong className="font-semibold text-foreground">{dividerTitle}</strong>
              {roundPayload !== null && (
                <span>
                  ·{" "}
                  {copy.prdRoomRoundStats
                    .replace("{open}", String(roundPayload.merge.stillOpen.length))
                    .replace("{changed}", String(changedInRound))}
                </span>
              )}
            </span>
          </div>

          {roundPayload !== null && roundPayload.appliedInterjections.length > 0 && (
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-1 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs">
              <div className="font-medium text-primary">
                {copy.prdRoomInterjectionsApplied.replace(
                  "{count}",
                  String(roundPayload.appliedInterjections.length),
                )}
              </div>
              {roundPayload.appliedInterjections.map((item) => (
                <div
                  key={
                    item.messageId ??
                    `${item.targetSeat ?? "all"}:${item.issueId ?? ""}:${item.text}`
                  }
                  className="text-muted-foreground"
                >
                  {item.targetSeat ? `@${item.targetSeat} ` : ""}
                  {item.issueId ? `#${item.issueId} ` : ""}
                  {item.text}
                </div>
              ))}
            </div>
          )}

          {rMsgs.map((msg) => renderMessageBubble(msg, allMessageIndexByDomId.get(msg.domId) ?? 0))}

          {roundPayload !== null && roundPayload.merge.moderatorNote && (
            <div className="mx-auto flex w-full max-w-4xl items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
              <div className="min-w-0">
                <span className="font-medium text-foreground">
                  {copy.prdRoomModeratorMergeTitle.replace("{round}", String(roundNum))}:{" "}
                </span>
                <span>{roundPayload.merge.moderatorNote}</span>
              </div>
              <button
                type="button"
                onClick={() => handleOpenThread(roundPayload.merge.threadId)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <span>{copy.prdRoomThreadLink}</span>
                <ArrowUpRight className="size-3" />
              </button>
            </div>
          )}
        </div>
      );
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-prd-debate-room="">
      <div
        data-prd-session-bar=""
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {runs !== undefined && runs.length > 1 && onSelectRun && (
            <select
              aria-label={copy.prdRunsHeading}
              value={activeRun.runId}
              onChange={(event) => onSelectRun(event.target.value)}
              className="h-7 max-w-56 rounded-md border border-input bg-background px-2 text-xs font-medium text-foreground"
            >
              {runs.map((item) => (
                <option key={item.runId} value={item.runId}>
                  {item.title || item.runId}
                </option>
              ))}
            </select>
          )}

          <span className="max-w-xs truncate text-xs font-semibold text-foreground">
            {parsed.discovery?.requirement ?? (activeRun.title || activeRun.runId)}
          </span>

          <Badge size="sm" variant="info">
            {parsed.currentRound > 0
              ? copy.prdRoomRoundBadge.replace("{round}", String(parsed.currentRound))
              : copy.prdRoomPreparingBadge}
          </Badge>

          <Badge size="sm" variant="outline">
            {copy.prdRoomElapsed.replace("{duration}", formatElapsedDuration(elapsedMs))}
          </Badge>

          <Tooltip>
            <TooltipTrigger
              render={
                <Badge
                  size="sm"
                  variant={
                    tokenSummary.status === "complete"
                      ? "secondary"
                      : tokenSummary.status === "partial"
                        ? "warning"
                        : "outline"
                  }
                  data-prd-token-summary={tokenSummary.status}
                >
                  {formatTokenBadgeText(tokenSummary, copy)}
                </Badge>
              }
            />
            <TooltipPopup>{formatTokenTooltip(tokenSummary, copy)}</TooltipPopup>
          </Tooltip>

          <Badge size="sm" variant={parsed.stillOpenIssues.length > 0 ? "warning" : "success"}>
            {copy.prdRoomOpenIssues.replace("{count}", String(parsed.stillOpenIssues.length))}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onGoToVerdict && (
            <Button
              size="xs"
              variant={isAtGate ? "default" : "outline"}
              data-prd-go-to-verdict=""
              onClick={onGoToVerdict}
            >
              <Scale className="size-3.5" />
              {copy.prdRoomGoToVerdict}
            </Button>
          )}
          {(activeRun.status === "paused" || activeRun.status === "stopped") && (
            <Button
              size="xs"
              variant="outline"
              disabled={!canResume || actionBusy}
              onClick={() => void handleResumeRun()}
            >
              <Play className="size-3" />
              {copy.prdRoomResume}
            </Button>
          )}
          {activeRun.endedAt === null && (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canCancel || actionBusy}
              onClick={() => void handleCancelRun()}
            >
              <Square className="size-3" />
              {copy.prdRoomCancel}
            </Button>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1.5 md:hidden">
        <Button
          size="xs"
          variant={mobilePane === "issues" ? "secondary" : "ghost"}
          onClick={() => setMobilePane((current) => (current === "issues" ? "stream" : "issues"))}
        >
          {copy.prdRoomIssuesHeading} ({allIssues.length})
        </Button>
        <Button
          size="xs"
          variant={mobilePane === "stream" ? "secondary" : "ghost"}
          onClick={() => setMobilePane("stream")}
        >
          {copy.prdTabDebate}
        </Button>
        <Button
          size="xs"
          variant={mobilePane === "participants" ? "secondary" : "ghost"}
          onClick={() =>
            setMobilePane((current) => (current === "participants" ? "stream" : "participants"))
          }
        >
          <Users className="size-3" />
          {copy.prdRoomParticipantsHeading} ({parsed.participants.length})
        </Button>
      </div>

      <div data-prd-room-layout="">
        <aside
          data-prd-issues-pane=""
          className={cn(
            "flex min-h-0 flex-col overflow-hidden border-r border-border bg-sidebar",
            mobilePane === "issues" ? "flex" : "hidden md:flex",
          )}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span>{copy.prdRoomIssuesHeading}</span>
              <Badge size="sm" variant="secondary">
                {issueCounts.all}
              </Badge>
            </div>
            {selectedIssueId !== null && (
              <Button size="xs" variant="ghost" onClick={() => setSelectedIssueId(null)}>
                {copy.prdRoomShowAllIssues}
              </Button>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap gap-1 border-b border-border px-2.5 py-2">
            {(
              [
                ["all", copy.prdRoomFilterAll, issueCounts.all],
                ["disputed", copy.prdRoomFilterDisputed, issueCounts.disputed],
                ["consensus", copy.prdRoomFilterConsensus, issueCounts.consensus],
                ["pending", copy.prdRoomFilterPending, issueCounts.pending],
              ] as const
            ).map(([mode, label, count]) => {
              const isSelected = issueFilter === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  data-prd-issue-filter={mode}
                  onClick={() => setIssueFilter(mode)}
                  className={cn(
                    "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2 text-2xs font-medium transition-colors",
                    isSelected
                      ? "border-foreground bg-foreground text-background"
                      : "border-border bg-card text-muted-foreground hover:border-input hover:text-foreground",
                  )}
                >
                  <span>{label}</span>
                  <span className="font-mono">{count}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-1 flex-col gap-1.5 overflow-y-auto p-2">
            {filteredIssues.map((issue) => {
              const activeIssue = selectedIssueId === issue.id;
              const statusLabel =
                issue.status === "consensus"
                  ? copy.prdRoomStatusConsensus
                  : isAtGate
                    ? copy.prdRoomStatusPending
                    : copy.prdRoomStatusDisputed;
              const statusVariant =
                issue.status === "consensus" ? "success" : isAtGate ? "warning" : "error";

              return (
                <button
                  key={issue.id}
                  type="button"
                  data-prd-issue-item={issue.id}
                  aria-pressed={activeIssue}
                  onClick={() =>
                    setSelectedIssueId((current) => (current === issue.id ? null : issue.id))
                  }
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border p-2.5 text-left transition-colors",
                    activeIssue
                      ? "border-primary bg-primary/5 ring-1 ring-primary/30"
                      : "border-border bg-card hover:border-input",
                  )}
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <div className="min-w-0 text-xs font-semibold leading-snug text-foreground">
                      <span className="mr-1 font-mono text-2xs text-muted-foreground">
                        #{issue.id}
                      </span>
                      <span>{issue.title}</span>
                    </div>
                    {issue.coupled && (
                      <Badge size="sm" variant="info">
                        {copy.prdRoomCoupledBadge}
                      </Badge>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <Badge size="sm" variant={statusVariant}>
                      {statusLabel}
                    </Badge>
                    <div className="flex items-center gap-1" data-prd-stance-dots="">
                      {issue.positions.map((pos) => {
                        const seat = participantBySeatId.get(pos.seatId);
                        const dotColor = seat?.color ?? "#64748b";
                        const polarity = classifyPositionPolarity(pos.stance);
                        const tooltipText = `${seat?.label ?? pos.seatId}: ${pos.stance}${
                          pos.verbatimVerified ? "" : ` (${copy.prdRoomVerbatimWarning})`
                        }`;
                        return (
                          <Tooltip key={pos.seatId}>
                            <TooltipTrigger
                              render={
                                <span
                                  data-prd-stance-dot={polarity}
                                  style={{ "--dot-color": dotColor } as CSSProperties}
                                  aria-label={tooltipText}
                                />
                              }
                            />
                            <TooltipPopup>{tooltipText}</TooltipPopup>
                          </Tooltip>
                        );
                      })}
                    </div>
                  </div>
                </button>
              );
            })}

            {parsed.independentConvergence.length > 0 && (
              <div className="mt-2 rounded-lg border border-border bg-card p-2.5 text-2xs">
                <div className="mb-1.5 font-semibold text-foreground">
                  {copy.prdRoomConvergenceHeading}
                </div>
                <div className="flex flex-col gap-1.5">
                  {parsed.independentConvergence.map((conv) => (
                    <div
                      key={`${conv.topic}:${conv.seatIds.join(",")}`}
                      className="flex flex-col gap-1 rounded border border-border/70 bg-background p-1.5"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-medium text-foreground">{conv.topic}</span>
                        <Badge size="sm" variant={conv.verified ? "success" : "warning"}>
                          {conv.verified
                            ? copy.prdRoomConvergenceVerified
                            : copy.prdRoomConvergenceUnverified}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground">{conv.summary}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-card px-2.5 py-2 text-2xs text-muted-foreground">
            <div className="flex items-center justify-between gap-2">
              <span>{copy.prdRoomDotLegendTitle}</span>
              <span>{copy.prdRoomDotLegendItems}</span>
            </div>
            {parsed.unverifiedVerbatims.length > 0 && (
              <div className="flex items-center gap-1 text-warning-foreground">
                <AlertTriangle className="size-3 shrink-0" />
                <span>
                  {copy.prdRoomVerbatimWarningsCount.replace(
                    "{count}",
                    String(parsed.unverifiedVerbatims.length),
                  )}
                </span>
              </div>
            )}
          </div>
        </aside>

        <section
          data-prd-stream-col=""
          className={cn(
            "flex min-h-0 min-w-0 flex-col bg-background",
            mobilePane === "stream" ? "flex" : "hidden md:flex",
          )}
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3.5 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted p-0.5">
                {(
                  [
                    ["round", copy.prdRoomViewByRound],
                    ["issue", copy.prdRoomViewByIssue],
                    ["role", copy.prdRoomViewByRole],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    data-prd-group-by={mode}
                    onClick={() => setStreamGroupBy(mode)}
                    className={cn(
                      "h-6 cursor-pointer rounded px-2 text-xs font-medium transition-colors",
                      streamGroupBy === mode
                        ? "bg-card text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                data-prd-filter-changed-mind=""
                aria-pressed={onlyChangedMind}
                onClick={() => setOnlyChangedMind((current) => !current)}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-colors",
                  onlyChangedMind
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-card text-muted-foreground hover:border-input hover:text-foreground",
                )}
              >
                <Lightbulb className="size-3" />
                <span>
                  {copy.prdRoomOnlyChangedMind.replace("{count}", String(changedMindCount))}
                </span>
              </button>
            </div>

            <span className="text-2xs text-muted-foreground">{copy.prdRoomBlindHint}</span>
          </div>

          {selectedIssue !== null && (
            <div
              data-prd-active-issue-banner=""
              className="flex shrink-0 items-center justify-between gap-2 border-b border-primary/25 bg-primary/8 px-3.5 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Badge size="sm" variant="default">
                  {copy.prdRoomActiveIssueBanner.replace("{id}", selectedIssue.id)}
                </Badge>
                <strong className="truncate text-foreground">{selectedIssue.title}</strong>
              </div>
              <Button size="xs" variant="outline" onClick={() => setSelectedIssueId(null)}>
                {copy.prdRoomShowAllIssues}
              </Button>
            </div>
          )}

          {(parsed.error !== null || parsed.stageErrors.length > 0) && (
            <div className="flex shrink-0 flex-col gap-1 border-b border-destructive/30 bg-destructive/8 px-3.5 py-2 text-xs text-destructive">
              {parsed.error !== null && (
                <div>{copy.prdRoomDetailError.replace("{error}", parsed.error)}</div>
              )}
              {parsed.stageErrors.map((err) => (
                <div key={err.stage}>
                  {copy.prdRoomChunkError
                    .replace("{stage}", err.stage)
                    .replace("{reason}", err.reason)}
                </div>
              ))}
            </div>
          )}

          <div
            ref={attachStreamScroll}
            data-prd-stream-scroll=""
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto scrollbar-gutter-both px-4 py-3.5"
          >
            {parsed.discovery?.discovery.rootCauseAnalysis && (
              <div className="mx-auto w-full max-w-4xl rounded-xl border border-border bg-sidebar px-3 py-2 text-xs">
                <button
                  type="button"
                  onClick={() => setRootCauseExpanded((current) => !current)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
                >
                  <div className="flex items-center gap-2">
                    <Badge size="sm" variant="secondary">
                      <Target className="size-3" />
                      {copy.prdRoomRootCauseTitle}
                    </Badge>
                    <span className="truncate font-medium text-foreground">
                      {parsed.discovery.discovery.rootCauseAnalysis.slice(0, 96)}
                    </span>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                    {rootCauseExpanded ? (
                      <>
                        {copy.prdRoomRootCauseCollapse}
                        <ChevronUp className="size-3" />
                      </>
                    ) : (
                      <>
                        {copy.prdRoomRootCauseExpand}
                        <ChevronDown className="size-3" />
                      </>
                    )}
                  </span>
                </button>
                {rootCauseExpanded && (
                  <p className="mt-2 border-t border-dashed border-border pt-2 leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {parsed.discovery.discovery.rootCauseAnalysis}
                  </p>
                )}
              </div>
            )}

            {parsed.discovery !== null && selectedIssueId === null && !onlyChangedMind && (
              <div className="mx-auto w-full max-w-4xl rounded-xl border border-border bg-card p-3 text-xs shadow-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">
                    {copy.prdRoomDiscoveryTitle}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleOpenThread(parsed.discovery?.threadId ?? null)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <span>{copy.prdRoomThreadLink}</span>
                    <ArrowUpRight className="size-3" />
                  </button>
                </div>
                <p className="mt-1.5 leading-relaxed whitespace-pre-wrap text-muted-foreground">
                  {parsed.discovery.discovery.summary}
                </p>
                {parsed.discovery.discovery.codeAnchors.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {parsed.discovery.discovery.codeAnchors.map((anchor) => (
                      <Tooltip key={`${anchor.path}:${anchor.lines ?? ""}`}>
                        <TooltipTrigger
                          render={
                            <span className="inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                              {anchor.path}
                              {anchor.lines ? `:${anchor.lines}` : ""}
                            </span>
                          }
                        />
                        <TooltipPopup>{anchor.summary}</TooltipPopup>
                      </Tooltip>
                    ))}
                  </div>
                )}
              </div>
            )}

            {renderGroupedStream()}
            {filteredMessages.length > 0 && renderLiveProgressBubbles()}
          </div>

          <InterjectBar
            environmentId={environmentId}
            runId={activeRun.runId}
            runStatus={activeRun.status}
            runEndedAt={activeRun.endedAt}
            hasOpenGate={parsed.gateQuestion !== null}
            seats={parsed.participants.map((participant) => ({
              seatId: participant.seatId,
              label: participant.label,
              isModerator: participant.isModerator,
            }))}
            issues={parsed.currentIssues.map((issue) => ({
              id: issue.id,
              title: issue.title,
            }))}
            initialIssueId={selectedIssueId}
          />
        </section>

        <aside
          data-prd-participants-pane=""
          className={cn(
            "flex min-h-0 flex-col overflow-hidden border-l border-border bg-sidebar",
            mobilePane === "participants" ? "flex" : "hidden md:flex",
          )}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span>{copy.prdRoomParticipantsHeading}</span>
              <Badge size="sm" variant="secondary">
                {parsed.participants.length}
              </Badge>
            </div>
          </div>

          <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5">
            {parsed.participants.map((participant) => {
              const statusMeta = participantStatusMeta(participant.status, copy);
              const modelLabel = formatModelLabel(participant.model, copy.prdRoomDefaultModel);

              return (
                <article
                  key={participant.seatId}
                  data-prd-participant={participant.seatId}
                  className="overflow-hidden rounded-xl border border-border bg-card shadow-xs"
                >
                  <div className="h-1.5 w-full" style={{ backgroundColor: participant.color }} />
                  <div className="flex flex-col gap-2 p-2.5">
                    <div className="flex items-start gap-2.5">
                      <MascotAvatar
                        avatarId={participant.avatarId}
                        color={participant.color}
                        size={36}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {participant.isModerator && participant.label === "editor"
                              ? copy.prdRoleDefaultModerator
                              : participant.label}
                          </span>
                          {participant.isModerator && (
                            <Badge size="sm" variant="secondary">
                              {copy.prdRoleModerator}
                            </Badge>
                          )}
                          <Badge size="sm" variant={participant.readOnly ? "outline" : "info"}>
                            {participant.readOnly ? copy.prdRoleReadOnly : copy.prdRoleWritable}
                          </Badge>
                        </div>

                        <div className="mt-1 truncate font-mono text-2xs text-muted-foreground">
                          {modelLabel}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          <Badge size="sm" variant={statusMeta.variant}>
                            {statusMeta.label}
                          </Badge>
                          {participant.modelSwitched && (
                            <Badge size="sm" variant="warning">
                              {copy.prdRoomModelSwitchedBadge}
                            </Badge>
                          )}
                        </div>
                      </div>
                    </div>

                    <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                      {participant.latestSummary ?? copy.prdRoomNoStanceYet}
                    </p>

                    <div className="flex items-center justify-between border-t border-border/60 pt-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        data-prd-open-thread={participant.seatId}
                        disabled={participant.latestThreadId === null}
                        onClick={() =>
                          handleOpenThread(
                            participant.latestThreadId,
                            participant.latestThreadEnvironmentId,
                          )
                        }
                      >
                        <span>{copy.prdRoomOpenThread}</span>
                        <ArrowUpRight className="size-3" />
                      </Button>
                      {participant.latestRound !== null && (
                        <span className="font-mono text-2xs text-muted-foreground">
                          R{participant.latestRound}
                        </span>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </aside>
      </div>
    </div>
  );
}
