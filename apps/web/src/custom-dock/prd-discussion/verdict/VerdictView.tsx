import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import { T, Var, useGT } from "gt-react";
import { AlertTriangle, CheckCircle2, RotateCcw, Scale } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { cn } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { MascotAvatar, resolveMascotAvatarId, resolveMascotColor } from "../avatars/MascotAvatar";
import { getBuiltInRole } from "../roles/builtInRoles";
import {
  decodeDebateRoundView,
  decodeDiscoveryView,
  decodeGateQuestionData,
  decodeIssuesView,
  decodeProposalsView,
  decodeReassembledStage,
  decodeRunResult,
  reassembleViewStagesFromSteps,
  type DebateRoundViewPayload,
  type GateQuestionData,
  type VerifiedIssue,
  type WorkflowViewStepInput,
} from "../schemas";
import {
  decodeVerdictReason,
  draftsFromVerdict,
  parseGateQuestionContext,
  reassembleVerdictHistory,
  validateAndEncodeVerdictDrafts,
  type IssueVerdictDraft,
  type VerdictFieldError,
} from "./verdictCodec";

export interface VerdictParticipant {
  readonly seatId: string;
  readonly label: string;
  readonly avatarId: string;
  readonly color: string;
  readonly modelLabel?: string | undefined;
}

interface VerdictAnswerPayload {
  readonly choice: string;
  readonly reason?: string | undefined;
}

export interface VerdictViewProps {
  readonly environmentId?: EnvironmentId | null;
  readonly run?: WorkflowRun | null;
  readonly detail?: WorkflowRunDetail | null;
  readonly steps?: ReadonlyArray<WorkflowViewStepInput>;
  readonly issues?: ReadonlyArray<VerifiedIssue>;
  readonly participants?: ReadonlyArray<VerdictParticipant>;
  readonly gateQuestion?: WorkflowQuestion | null;
  readonly gateData?: GateQuestionData | null;
  readonly canAnswer?: boolean;
  readonly onAnswer?: (questionName: string, payload: VerdictAnswerPayload) => Promise<void> | void;
  readonly onBackToDebate?: () => void;
}

function readDataField(question: WorkflowQuestion | null): unknown {
  if (question === null || typeof question.request !== "object" || question.request === null) {
    return undefined;
  }
  return (question.request as { readonly data?: unknown }).data;
}

function formatResolutionLabel(
  draft: IssueVerdictDraft | undefined,
  seatLabelById: ReadonlyMap<string, string>,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (draft?.resolution === "adopt_seat") {
    const seatId = draft.adoptedSeat ?? "";
    const seatName = seatLabelById.get(seatId) ?? seatId;
    return gt`Adopt ${{ seatName }}`;
  }
  if (draft?.resolution === "merge") {
    return gt`Merge`;
  }
  if (draft?.resolution === "defer") {
    return gt`Defer`;
  }
  return null;
}

function extractFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim() !== "") {
    return cause.message;
  }
  if (typeof cause === "string" && cause.trim() !== "") {
    return cause;
  }
  return String(cause);
}

export function VerdictView({
  environmentId = null,
  run = null,
  detail = null,
  steps,
  issues,
  participants,
  gateQuestion,
  gateData,
  canAnswer,
  onAnswer,
  onBackToDebate,
}: VerdictViewProps) {
  const gt = useGT();
  const effectiveEnvId = onAnswer === undefined ? environmentId : null;
  const rpcCanAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(effectiveEnvId),
  );
  const answerCommand = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "prd-discussion verdict answer",
    reportFailure: false,
  });

  const allowedToAnswer = canAnswer ?? (onAnswer !== undefined ? true : rpcCanAnswer);

  const activeRun = detail?.run ?? run;
  const effectiveSteps = steps ?? detail?.steps ?? [];
  const reassembled = reassembleViewStagesFromSteps(effectiveSteps);
  const discovery = decodeReassembledStage(reassembled.stages.discovery, decodeDiscoveryView);
  const proposals = decodeReassembledStage(reassembled.stages.proposals, decodeProposalsView);
  const issuesView = decodeReassembledStage(reassembled.stages.issues, decodeIssuesView);

  const roundPayloads: Array<DebateRoundViewPayload> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    if (!/^debate\/\d+$/.test(stageName)) continue;
    const decodedRound = decodeReassembledStage(stageEntry, decodeDebateRoundView);
    if (decodedRound !== null) {
      roundPayloads.push(decodedRound);
    }
  }
  roundPayloads.sort((a, b) => a.round - b.round);
  const latestRound = roundPayloads.at(-1) ?? null;

  const derivedConsensus = latestRound?.merge.consensus ?? issuesView?.consensus ?? [];
  const derivedOpen = latestRound?.merge.stillOpen ?? issuesView?.stillOpen ?? [];
  const resolvedIssues =
    issues ??
    (latestRound !== null ? [...derivedOpen, ...derivedConsensus] : (issuesView?.issues ?? []));

  const openIssues = resolvedIssues.filter((issue) => issue.status !== "consensus");
  const consensusIssues = resolvedIssues.filter((issue) => issue.status === "consensus");

  const resolvedParticipants: ReadonlyArray<VerdictParticipant> = (() => {
    if (participants !== undefined) return participants;
    const bySeat = new Map<string, VerdictParticipant>();
    for (const seat of discovery?.seats ?? []) {
      const roleMeta = getBuiltInRole(seat.role);
      bySeat.set(seat.seatId, {
        seatId: seat.seatId,
        label: seat.label,
        avatarId: resolveMascotAvatarId(seat.avatarId || seat.role),
        color: resolveMascotColor(seat.avatarId || seat.role, roleMeta?.color),
        modelLabel: seat.model?.model,
      });
    }
    for (const entry of proposals?.proposals ?? []) {
      if (!bySeat.has(entry.seatId)) {
        const roleMeta = getBuiltInRole(entry.role);
        bySeat.set(entry.seatId, {
          seatId: entry.seatId,
          label: entry.label,
          avatarId: resolveMascotAvatarId(entry.role),
          color: resolveMascotColor(entry.role, roleMeta?.color),
        });
      }
    }
    for (const issue of resolvedIssues) {
      for (const pos of issue.positions) {
        if (!bySeat.has(pos.seatId)) {
          const roleMeta = getBuiltInRole(pos.seatId);
          bySeat.set(pos.seatId, {
            seatId: pos.seatId,
            label: pos.seatId,
            avatarId: resolveMascotAvatarId(pos.seatId),
            color: resolveMascotColor(pos.seatId, roleMeta?.color),
          });
        }
      }
    }
    return [...bySeat.values()];
  })();

  const seatLabelById = new Map(resolvedParticipants.map((p) => [p.seatId, p.label]));
  const participantBySeatId = new Map(resolvedParticipants.map((p) => [p.seatId, p]));
  const validSeatIds = resolvedParticipants.map((p) => p.seatId);
  const openIssueIds = openIssues.map((issue) => issue.id);

  const effectiveGateQuestion =
    gateQuestion !== undefined
      ? gateQuestion
      : (detail?.questions?.find((q) => q.name.startsWith("gate/")) ?? null);

  const effectiveGateData = (() => {
    if (gateData !== undefined) return gateData;
    const rawData = readDataField(effectiveGateQuestion);
    if (rawData === undefined) return null;
    const decoded = decodeGateQuestionData(rawData);
    return Option.isSome(decoded) ? decoded.value : null;
  })();

  const gateContext = parseGateQuestionContext(effectiveGateQuestion, {
    validSeatIds,
    requiredIssueIds: openIssueIds,
  });

  const verdictHistory = reassembleVerdictHistory(effectiveSteps);
  const runResultOption = decodeRunResult(activeRun?.result);
  const runResult = Option.isSome(runResultOption) ? runResultOption.value : null;
  const legacyReasonDecoded =
    verdictHistory.entries.length === 0 && runResult?.verdictReason
      ? decodeVerdictReason(runResult.verdictReason, {
          validSeatIds,
          requiredIssueIds: openIssueIds,
        })
      : null;

  const [drafts, setDrafts] = useState<Readonly<Record<string, IssueVerdictDraft>>>({});
  const [overallNote, setOverallNote] = useState("");
  const [fieldErrorsByIssue, setFieldErrorsByIssue] = useState<
    Readonly<Record<string, VerdictFieldError>>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedChoice, setSubmittedChoice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const updateIssueDraft = (issueId: string, nextDraft: IssueVerdictDraft) => {
    setDrafts((current) => ({
      ...current,
      [issueId]: nextDraft,
    }));
    if (fieldErrorsByIssue[issueId] !== undefined) {
      setFieldErrorsByIssue((current) => {
        const copy = { ...current };
        delete copy[issueId];
        return copy;
      });
    }
    setFormError(null);
    setSubmitError(null);
  };

  const decidedCount = openIssues.filter((issue) => {
    const draft = drafts[issue.id];
    if (draft?.resolution === "adopt_seat") {
      return (draft.adoptedSeat?.trim() ?? "") !== "";
    }
    if (draft?.resolution === "merge") {
      return (draft.mergedNote?.trim() ?? "") !== "";
    }
    return draft?.resolution === "defer";
  }).length;
  const remainingCount = Math.max(0, openIssues.length - decidedCount);

  const submitAnswer = async (choice: string) => {
    if (effectiveGateQuestion === null || !allowedToAnswer || submitting) {
      return;
    }

    let reasonToSend: string | undefined;
    if (choice === "approved") {
      const validation = validateAndEncodeVerdictDrafts({
        openIssueIds,
        validSeatIds,
        drafts,
        note: overallNote,
      });
      if (!validation.valid) {
        setFieldErrorsByIssue(validation.errorsByIssueId);
        setFormError(validation.summaryMessage);
        return;
      }
      reasonToSend = validation.encodedReason;
    } else {
      const trimmedNote = overallNote.trim();
      reasonToSend = trimmedNote === "" ? undefined : trimmedNote;
    }

    setFieldErrorsByIssue({});
    setFormError(null);
    setSubmitError(null);
    setSubmitting(true);

    const payload: VerdictAnswerPayload =
      reasonToSend === undefined ? { choice } : { choice, reason: reasonToSend };

    if (onAnswer !== undefined) {
      try {
        await onAnswer(effectiveGateQuestion.name, payload);
        setSubmittedChoice(choice);
      } catch (cause) {
        setSubmitError(extractFailureMessage(cause));
      }
      setSubmitting(false);
      return;
    }

    if (environmentId === null) {
      setSubmitError(gt`No active environment connection.`);
      setSubmitting(false);
      return;
    }

    const result = await answerCommand({
      environmentId,
      input: {
        runId: effectiveGateQuestion.runId,
        name: effectiveGateQuestion.name,
        choice: payload.choice,
        ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      },
    });
    if (result._tag === "Failure") {
      setSubmitError(extractFailureMessage(result.cause));
    } else {
      setSubmittedChoice(choice);
    }
    setSubmitting(false);
  };

  const gateEpochLabel = gateContext?.gateEpoch ?? 1;
  const choices = gateContext?.choices ?? ["approved", "debate_more", "rejected"];
  const canApprove = choices.includes("approved");
  const canDebateMore =
    choices.includes("debate_more") &&
    (effectiveGateData === null || effectiveGateData.remainingExtraRounds > 0);
  const canReject = choices.includes("rejected");

  const mergePlaceholder = gt`Describe the merged resolution (required)…`;
  const overallNotePlaceholder = gt`Add overall constraints for execution or the next debate round…`;

  return (
    <div
      data-prd-verdict-view=""
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-5 py-5">
        <div className="mx-auto flex max-w-5xl flex-col gap-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Scale className="size-4 text-primary" />
                <h2 className="text-base font-semibold text-foreground">
                  <T>
                    Gate <Var>{gateEpochLabel}</Var> · Disagreement Verdict
                  </T>
                </h2>
                {gateContext !== null && (
                  <Badge
                    size="sm"
                    variant={gateContext.isCorrectionGate ? "error" : "warning"}
                    data-prd-verdict-gate-name={gateContext.questionName}
                  >
                    {gateContext.questionName}
                  </Badge>
                )}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {gateContext?.title ?? (
                  <T>
                    Models hold no unilateral verdict power. Review consensus items and decide each
                    open disagreement.
                  </T>
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Badge size="sm" variant="success">
                <T>
                  Consensus <Var>{consensusIssues.length}</Var>
                </T>
              </Badge>
              <Badge size="sm" variant={remainingCount === 0 ? "success" : "warning"}>
                <T>
                  Pending <Var>{remainingCount}</Var>
                </T>
              </Badge>
              {effectiveGateData !== null && (
                <Badge size="sm" variant="outline">
                  <T>
                    Extra rounds left <Var>{effectiveGateData.remainingExtraRounds}</Var>
                  </T>
                </Badge>
              )}
              {onBackToDebate !== undefined && (
                <Button size="xs" variant="outline" onClick={onBackToDebate}>
                  <T>Back to debate</T>
                </Button>
              )}
            </div>
          </div>

          {gateContext !== null &&
            (gateContext.isCorrectionGate || gateContext.fixErrorMessage !== null) && (
              <Alert variant="error" data-prd-verdict-fix-banner="">
                <AlertTriangle />
                <AlertTitle>
                  <T>
                    Correction gate <Var>{gateContext.questionName}</Var> · Fix previous verdict
                  </T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-col gap-2">
                    <span>
                      {gateContext.fixErrorMessage ?? (
                        <T>
                          The previous verdict failed validation. Review and resubmit every open
                          issue.
                        </T>
                      )}
                    </span>
                    {gateContext.previousDraftVerdict !== null && (
                      <div>
                        <Button
                          size="xs"
                          variant="outline"
                          data-prd-verdict-prefill-fix=""
                          onClick={() => {
                            if (gateContext.previousDraftVerdict !== null) {
                              setDrafts(draftsFromVerdict(gateContext.previousDraftVerdict));
                              if (gateContext.previousDraftVerdict.note) {
                                setOverallNote(gateContext.previousDraftVerdict.note);
                              }
                              setFieldErrorsByIssue({});
                              setFormError(null);
                            }
                          }}
                        >
                          <RotateCcw className="size-3" />
                          <T>Load previous draft</T>
                        </Button>
                      </div>
                    )}
                    {gateContext.previousReason !== null && (
                      <pre className="max-h-24 overflow-auto rounded-md border border-border bg-card p-2 font-mono text-2xs text-foreground">
                        {gateContext.previousReason}
                      </pre>
                    )}
                  </div>
                </AlertDescription>
              </Alert>
            )}

          {effectiveGateQuestion === null && (
            <Alert variant="info" data-prd-verdict-no-gate="">
              <AlertTitle>
                <T>No active verdict gate</T>
              </AlertTitle>
              <AlertDescription>
                {activeRun?.endedAt != null ? (
                  <T>This discussion run has ended. Recorded verdicts appear below.</T>
                ) : (
                  <T>Models are still debating or preparing the next gate.</T>
                )}
              </AlertDescription>
            </Alert>
          )}

          {!allowedToAnswer && effectiveGateQuestion !== null && (
            <Alert variant="warning" data-prd-verdict-no-permission="">
              <AlertTitle>
                <T>Read-only permission</T>
              </AlertTitle>
              <AlertDescription>
                <T>Orchestration operate permission is required to submit gate answers.</T>
              </AlertDescription>
            </Alert>
          )}

          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <T>
                  Open Disagreements (<Var>{openIssues.length}</Var>)
                </T>
              </h3>
            </div>

            {openIssues.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-card p-4 text-xs text-muted-foreground">
                <T>All issues reached consensus. You can approve directly.</T>
              </div>
            ) : (
              openIssues.map((issue) => {
                const draft = drafts[issue.id];
                const resolutionLabel = formatResolutionLabel(draft, seatLabelById, gt);
                const fieldError = fieldErrorsByIssue[issue.id];
                const adoptCandidates = (() => {
                  const seen = new Set<string>();
                  const list: Array<{ readonly seatId: string; readonly label: string }> = [];
                  for (const pos of issue.positions) {
                    if (!seen.has(pos.seatId)) {
                      seen.add(pos.seatId);
                      list.push({
                        seatId: pos.seatId,
                        label: seatLabelById.get(pos.seatId) ?? pos.seatId,
                      });
                    }
                  }
                  for (const participant of resolvedParticipants) {
                    if (!seen.has(participant.seatId)) {
                      seen.add(participant.seatId);
                      list.push({ seatId: participant.seatId, label: participant.label });
                    }
                  }
                  return list;
                })();

                return (
                  <article
                    key={issue.id}
                    data-prd-verdict-issue={issue.id}
                    className={cn(
                      "overflow-hidden rounded-xl border bg-card shadow-xs",
                      fieldError !== undefined
                        ? "border-destructive/60"
                        : resolutionLabel !== null
                          ? "border-success/45"
                          : "border-border",
                    )}
                  >
                    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar px-4 py-2.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Badge size="sm" variant="default">
                          #{issue.id}
                        </Badge>
                        <h4 className="text-sm font-semibold text-foreground">{issue.title}</h4>
                        {issue.coupled && (
                          <Badge size="sm" variant="secondary">
                            <T>Coupled</T>
                          </Badge>
                        )}
                      </div>
                      <Badge
                        size="sm"
                        variant={resolutionLabel !== null ? "success" : "warning"}
                        data-prd-verdict-status={issue.id}
                      >
                        {resolutionLabel ?? <T>Needs decision</T>}
                      </Badge>
                    </header>

                    <div className="flex flex-col gap-3 px-4 py-3">
                      {issue.description && (
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {issue.description}
                        </p>
                      )}
                      {issue.coupled && issue.coupledReason && (
                        <p className="text-2xs text-warning-foreground">{issue.coupledReason}</p>
                      )}

                      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                        {issue.positions.map((pos) => {
                          const participant = participantBySeatId.get(pos.seatId);
                          const roleMeta = getBuiltInRole(pos.seatId);
                          const label = participant?.label ?? pos.seatId;
                          const avatarId =
                            participant?.avatarId ?? resolveMascotAvatarId(pos.seatId);
                          const color =
                            participant?.color ?? resolveMascotColor(pos.seatId, roleMeta?.color);
                          const isChosen =
                            draft?.resolution === "adopt_seat" && draft.adoptedSeat === pos.seatId;

                          return (
                            <div
                              key={pos.seatId}
                              data-prd-verdict-position={`${issue.id}:${pos.seatId}`}
                              data-chosen={isChosen ? "true" : "false"}
                              className={cn(
                                "flex flex-col gap-2 rounded-lg border p-3 text-xs",
                                isChosen
                                  ? "border-primary bg-primary/6"
                                  : "border-border bg-background",
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <MascotAvatar avatarId={avatarId} color={color} size={26} />
                                  <div className="min-w-0">
                                    <div className="font-semibold text-foreground">{label}</div>
                                    {participant?.modelLabel && (
                                      <div className="font-mono text-2xs text-muted-foreground">
                                        {participant.modelLabel}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                {!pos.verbatimVerified && (
                                  <Badge size="sm" variant="warning">
                                    <T>Unverified quote</T>
                                  </Badge>
                                )}
                              </div>
                              <div className="font-medium text-foreground">{pos.stance}</div>
                              <blockquote className="border-l-2 border-border pl-2 text-2xs leading-relaxed text-muted-foreground">
                                {pos.verbatim}
                              </blockquote>
                            </div>
                          );
                        })}
                      </div>

                      <div className="flex flex-col gap-2 border-t border-border pt-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {adoptCandidates.map((seat) => {
                            const active =
                              draft?.resolution === "adopt_seat" &&
                              draft.adoptedSeat === seat.seatId;
                            return (
                              <Button
                                key={seat.seatId}
                                size="xs"
                                variant={active ? "default" : "outline"}
                                disabled={
                                  effectiveGateQuestion === null || !allowedToAnswer || submitting
                                }
                                data-prd-verdict-adopt={`${issue.id}:${seat.seatId}`}
                                onClick={() =>
                                  updateIssueDraft(issue.id, {
                                    resolution: "adopt_seat",
                                    adoptedSeat: seat.seatId,
                                    mergedNote: draft?.mergedNote,
                                  })
                                }
                              >
                                <T>
                                  Adopt <Var>{seat.label}</Var>
                                </T>
                              </Button>
                            );
                          })}

                          <Button
                            size="xs"
                            variant={draft?.resolution === "merge" ? "default" : "outline"}
                            disabled={
                              effectiveGateQuestion === null || !allowedToAnswer || submitting
                            }
                            data-prd-verdict-blend={issue.id}
                            onClick={() =>
                              updateIssueDraft(issue.id, {
                                resolution: "merge",
                                mergedNote: draft?.mergedNote ?? "",
                              })
                            }
                          >
                            <T>Merge</T>
                          </Button>

                          <Button
                            size="xs"
                            variant={
                              draft?.resolution === "defer" ? "destructive-outline" : "ghost"
                            }
                            disabled={
                              effectiveGateQuestion === null || !allowedToAnswer || submitting
                            }
                            data-prd-verdict-defer={issue.id}
                            onClick={() =>
                              updateIssueDraft(issue.id, {
                                resolution: "defer",
                                mergedNote: draft?.mergedNote,
                              })
                            }
                          >
                            <T>Defer</T>
                          </Button>
                        </div>

                        {draft?.resolution === "merge" && (
                          <div className="flex flex-col gap-1">
                            <Textarea
                              size="sm"
                              rows={2}
                              aria-invalid={fieldError?.field === "mergedNote"}
                              disabled={
                                effectiveGateQuestion === null || !allowedToAnswer || submitting
                              }
                              data-prd-verdict-merge-input={issue.id}
                              value={draft.mergedNote ?? ""}
                              onChange={(event) =>
                                updateIssueDraft(issue.id, {
                                  resolution: "merge",
                                  mergedNote: event.target.value,
                                })
                              }
                              placeholder={mergePlaceholder}
                            />
                            <span className="text-2xs text-muted-foreground">
                              <T>
                                <Var>{(draft.mergedNote ?? "").length}</Var> chars (auto-chunked
                                above 8,000 chars)
                              </T>
                            </span>
                          </div>
                        )}

                        {fieldError !== undefined && (
                          <p
                            role="alert"
                            data-prd-verdict-issue-error={issue.id}
                            className="text-xs font-medium text-destructive"
                          >
                            {fieldError.message}
                          </p>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })
            )}
          </section>

          <section className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <CheckCircle2 className="size-3.5 text-success" />
                <span>
                  <T>
                    Consensus Reached (<Var>{consensusIssues.length}</Var> · Read-only)
                  </T>
                </span>
              </h3>
            </div>
            {consensusIssues.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No consensus items yet.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {consensusIssues.map((issue) => (
                  <div
                    key={issue.id}
                    data-prd-verdict-consensus-item={issue.id}
                    className="flex flex-col gap-1 rounded-lg border border-border bg-sidebar px-3 py-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant="success">
                        #{issue.id}
                      </Badge>
                      <span className="font-semibold text-foreground">{issue.title}</span>
                    </div>
                    {issue.description && (
                      <p className="text-muted-foreground">{issue.description}</p>
                    )}
                    {issue.positions.length > 0 && (
                      <div className="flex flex-wrap gap-2 pt-1 text-2xs text-muted-foreground">
                        {issue.positions.map((pos) => (
                          <span key={pos.seatId}>
                            <strong>{seatLabelById.get(pos.seatId) ?? pos.seatId}</strong>:{" "}
                            {pos.stance}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
            <label
              htmlFor="prd-verdict-overall-note"
              className="text-xs font-semibold text-foreground"
            >
              <T>Additional Verdict Note (Optional)</T>
            </label>
            <Textarea
              id="prd-verdict-overall-note"
              size="sm"
              rows={2}
              data-prd-verdict-overall-note=""
              disabled={effectiveGateQuestion === null || !allowedToAnswer || submitting}
              value={overallNote}
              onChange={(event) => {
                setOverallNote(event.target.value);
                setSubmitError(null);
              }}
              placeholder={overallNotePlaceholder}
            />
          </section>

          {(verdictHistory.entries.length > 0 ||
            verdictHistory.errors.length > 0 ||
            legacyReasonDecoded !== null) && (
            <section
              data-prd-verdict-history=""
              className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">
                  <T>Recorded Verdict History (Chunk-Reassembled)</T>
                </h3>
                <Badge size="sm" variant="outline">
                  {verdictHistory.entries.length > 0 ? (
                    `${verdictHistory.entries.length}`
                  ) : (
                    <T>compat</T>
                  )}
                </Badge>
              </div>

              {verdictHistory.errors.map((err) => (
                <Alert key={err.stage} variant="warning" data-prd-verdict-chunk-error={err.stage}>
                  <AlertTitle>
                    <T>
                      Verdict chunk error on <Var>{err.stage}</Var> (<Var>{err.reason}</Var>)
                    </T>
                  </AlertTitle>
                  <AlertDescription>{err.diagnostic}</AlertDescription>
                </Alert>
              ))}

              {verdictHistory.entries.map((record) => (
                <div
                  key={record.gateEpoch}
                  data-prd-verdict-history-epoch={record.gateEpoch}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-sidebar p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      <T>
                        Gate #<Var>{record.gateEpoch}</Var>
                      </T>
                    </span>
                    <div className="flex items-center gap-1.5">
                      {record.choice !== undefined && (
                        <Badge size="sm" variant="info">
                          {record.choice}
                        </Badge>
                      )}
                      <Badge size="sm" variant="secondary">
                        <T>
                          <Var>{record.totalChunks}</Var> chunk(s)
                        </T>
                      </Badge>
                    </div>
                  </div>

                  {record.kind === "structured" && (
                    <div className="flex flex-col gap-1.5">
                      {record.verdict.decisions.map((decision) => (
                        <div
                          key={decision.issueId}
                          data-prd-verdict-history-decision={decision.issueId}
                          className="rounded border border-border bg-card px-2.5 py-1.5"
                        >
                          <div className="font-medium text-foreground">
                            #{decision.issueId} ·{" "}
                            {decision.resolution === "adopt_seat" ? (
                              <T>
                                Adopt{" "}
                                <Var>
                                  {seatLabelById.get(decision.adoptedSeat ?? "") ??
                                    decision.adoptedSeat ??
                                    ""}
                                </Var>
                              </T>
                            ) : decision.resolution === "merge" ? (
                              <T>Merge</T>
                            ) : (
                              <T>Defer</T>
                            )}
                          </div>
                          {decision.mergedNote !== undefined && (
                            <p
                              data-prd-verdict-history-merged-note={decision.issueId}
                              className="mt-1 whitespace-pre-wrap break-words text-muted-foreground"
                            >
                              {decision.mergedNote}
                            </p>
                          )}
                        </div>
                      ))}
                      {record.verdict.note !== undefined && (
                        <p className="text-muted-foreground">
                          <T>
                            Note: <Var>{record.verdict.note}</Var>
                          </T>
                        </p>
                      )}
                    </div>
                  )}

                  {record.kind === "plain_text" && (
                    <div className="flex flex-col gap-1">
                      <Badge size="sm" variant="outline">
                        <T>Plain-text verdict</T>
                      </Badge>
                      <p className="whitespace-pre-wrap text-foreground">{record.text}</p>
                    </div>
                  )}

                  {record.kind === "invalid_structured" && (
                    <Alert variant="error">
                      <AlertDescription>{record.errorMessage}</AlertDescription>
                    </Alert>
                  )}
                </div>
              ))}

              {legacyReasonDecoded !== null && legacyReasonDecoded.kind === "plain_text" && (
                <div
                  data-prd-verdict-plain-echo=""
                  className="flex flex-col gap-1 rounded-lg border border-border bg-sidebar p-3 text-xs"
                >
                  <Badge size="sm" variant="outline">
                    <T>Plain-text verdict</T>
                  </Badge>
                  <p className="whitespace-pre-wrap text-foreground">{legacyReasonDecoded.text}</p>
                </div>
              )}

              {legacyReasonDecoded !== null && legacyReasonDecoded.kind === "structured" && (
                <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-sidebar p-3 text-xs">
                  {legacyReasonDecoded.verdict.decisions.map((decision) => (
                    <div key={decision.issueId} className="text-foreground">
                      #{decision.issueId} · {decision.resolution}
                      {decision.adoptedSeat ? ` (${decision.adoptedSeat})` : ""}
                      {decision.mergedNote ? `: ${decision.mergedNote}` : ""}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      <footer className="flex shrink-0 flex-col gap-2 border-t border-border bg-card px-5 py-3">
        {formError !== null && (
          <Alert variant="error" size="compact" data-prd-verdict-form-error="">
            <AlertTitle>{formError}</AlertTitle>
          </Alert>
        )}

        {submitError !== null && (
          <Alert variant="error" size="compact" data-prd-verdict-submit-error="">
            <AlertTitle>{submitError}</AlertTitle>
          </Alert>
        )}

        {submittedChoice !== null && (
          <Alert variant="success" size="compact" data-prd-verdict-submitted="">
            <AlertTitle>
              <T>
                Submitted: <Var>{submittedChoice}</Var>
              </T>
            </AlertTitle>
          </Alert>
        )}

        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-muted-foreground">
            {openIssues.length === 0 || remainingCount === 0 ? (
              <span className="font-medium text-success-foreground">
                <T>All open issues decided and ready to submit</T>
              </span>
            ) : (
              <span>
                <T>
                  <Var>{remainingCount}</Var> issue(s) still need a decision
                </T>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canReject && (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={effectiveGateQuestion === null || !allowedToAnswer || submitting}
                data-prd-verdict-submit="rejected"
                onClick={() => void submitAnswer("rejected")}
              >
                <T>Reject</T>
              </Button>
            )}

            {choices.includes("debate_more") && (
              <Button
                size="sm"
                variant="outline"
                disabled={
                  effectiveGateQuestion === null || !allowedToAnswer || !canDebateMore || submitting
                }
                data-prd-verdict-submit="debate_more"
                onClick={() => void submitAnswer("debate_more")}
              >
                <T>Debate another round</T>
              </Button>
            )}

            {canApprove && (
              <Button
                size="sm"
                variant="default"
                disabled={effectiveGateQuestion === null || !allowedToAnswer || submitting}
                data-prd-verdict-submit="approved"
                onClick={() => void submitAnswer("approved")}
              >
                <T>Approve verdict</T>
              </Button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
