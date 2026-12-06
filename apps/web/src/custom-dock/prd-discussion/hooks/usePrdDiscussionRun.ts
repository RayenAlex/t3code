import {
  EnvironmentId,
  ThreadId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowStep,
} from "@t3tools/contracts";
import * as Option from "effect/Option";

import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { getBuiltInRole } from "../roles/builtInRoles";
import {
  decodeBudgetCheck,
  decodeDebateRoundView,
  decodeDiscoveryView,
  decodeGateQuestionData,
  decodeIssuesView,
  decodeProposalsView,
  decodeReassembledStage,
  decodeRunResult,
  reassembleViewStagesFromSteps,
  summarizeUnverifiedVerbatims,
  type BudgetCheck,
  type DebateRoundViewPayload,
  type DiscoveryViewPayload,
  type GateQuestionData,
  type IssuesViewPayload,
  type ModelSpec,
  type NormalizedSeat,
  type ProposalsViewPayload,
  type RunResult,
  type VerifiedIndependentConvergence,
  type VerifiedIssue,
  type ViewStageReassemblyError,
} from "../schemas";
import type { RunThreadTarget } from "./useRunTokenSummary";

export type ParticipantActivityStatus = "waiting" | "running" | "spoken" | "failed";

export interface DiscussionParticipant {
  readonly seatId: string;
  readonly seatIndex: number;
  readonly role: string;
  readonly label: string;
  readonly duty: string;
  readonly readOnly: boolean;
  readonly avatarId: string;
  readonly color: string;
  readonly isModerator: boolean;
  readonly model?: ModelSpec | undefined;
  readonly latestThreadId: string | null;
  readonly modelSwitched: boolean;
  readonly status: ParticipantActivityStatus;
  readonly latestRound: number | null;
  readonly latestStance: string | null;
  readonly latestSummary: string | null;
}

export interface ParsedPrdDiscussionRun {
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail | null;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly startedAtMs: number;
  readonly discovery: DiscoveryViewPayload | null;
  readonly proposals: ProposalsViewPayload | null;
  readonly issuesView: IssuesViewPayload | null;
  readonly debateRounds: ReadonlyArray<DebateRoundViewPayload>;
  readonly budgets: ReadonlyArray<BudgetCheck>;
  readonly currentIssues: ReadonlyArray<VerifiedIssue>;
  readonly consensusIssues: ReadonlyArray<VerifiedIssue>;
  readonly stillOpenIssues: ReadonlyArray<VerifiedIssue>;
  readonly independentConvergence: ReadonlyArray<VerifiedIndependentConvergence>;
  readonly unverifiedVerbatims: ReadonlyArray<{
    readonly issueId: string;
    readonly seatId: string;
    readonly reason: string;
  }>;
  readonly stageErrors: ReadonlyArray<ViewStageReassemblyError>;
  readonly gateQuestion: WorkflowQuestion | null;
  readonly gateData: GateQuestionData | null;
  readonly runResult: RunResult | null;
  readonly currentRound: number;
  readonly participants: ReadonlyArray<DiscussionParticipant>;
  readonly threadTargets: ReadonlyArray<RunThreadTarget>;
}

const DEBATE_STAGE_RE = /^debate\/(\d+)$/;

function extractThreadIdFromReference(reference: {
  readonly kind: string;
  readonly address: unknown;
}): string | null {
  if (reference.kind !== "thread") return null;
  if (typeof reference.address !== "object" || reference.address === null) return null;
  const candidate = (reference.address as { readonly threadId?: unknown }).threadId;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

function collectStartedAtMs(
  discovery: DiscoveryViewPayload | null,
  steps: ReadonlyArray<WorkflowStep>,
  run: WorkflowRun,
): number {
  if (discovery !== null) return discovery.startedAtMs;
  const startStep = steps.find((step) => step.name === "run/started-at");
  if (
    startStep !== undefined &&
    typeof startStep.result === "object" &&
    startStep.result !== null &&
    typeof (startStep.result as { readonly startedAtMs?: unknown }).startedAtMs === "number"
  ) {
    return (startStep.result as { readonly startedAtMs: number }).startedAtMs;
  }
  const parsed = Date.parse(run.startedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveSeatStepStatus(
  steps: ReadonlyArray<WorkflowStep>,
  seatIndex: number,
  isModerator: boolean,
  hasSpoken: boolean,
): ParticipantActivityStatus {
  const matching = steps.filter((step) => {
    if (isModerator) {
      return (
        step.name === "discovery" ||
        step.name === "issues" ||
        /^debate\/\d+\/merge$/.test(step.name)
      );
    }
    return (
      step.name === `proposal/${seatIndex}` ||
      new RegExp(`^debate/\\d+/seat/${seatIndex}$`).test(step.name)
    );
  });
  const latest = matching.at(-1);
  if (latest?.status === "running") return "running";
  if (latest?.status === "failed") return "failed";
  if (hasSpoken || latest?.status === "completed") return "spoken";
  return "waiting";
}

function resolveParticipantThreadFromSteps(
  steps: ReadonlyArray<WorkflowStep>,
  seatIndex: number,
  isModerator: boolean,
): string | null {
  const matching = steps.filter((step) => {
    if (step.threadId === null) return false;
    if (isModerator) {
      return (
        step.name === "discovery" ||
        step.name === "issues" ||
        /^debate\/\d+\/merge$/.test(step.name)
      );
    }
    return (
      step.name === `proposal/${seatIndex}` ||
      new RegExp(`^debate/\\d+/seat/${seatIndex}$`).test(step.name)
    );
  });
  return matching.at(-1)?.threadId ?? null;
}

function buildFallbackSeats(
  proposals: ProposalsViewPayload | null,
  debateRounds: ReadonlyArray<DebateRoundViewPayload>,
): ReadonlyArray<NormalizedSeat> {
  const bySeatId = new Map<string, NormalizedSeat>();
  for (const entry of proposals?.proposals ?? []) {
    if (!bySeatId.has(entry.seatId)) {
      const builtIn = getBuiltInRole(entry.role);
      bySeatId.set(entry.seatId, {
        seatIndex: entry.seatIndex,
        seatId: entry.seatId,
        role: entry.role,
        label: entry.label,
        duty: "",
        readOnly: builtIn?.readOnly ?? true,
        avatarId: builtIn?.avatarId ?? entry.role,
      });
    }
  }
  for (const round of debateRounds) {
    for (const turn of round.turns) {
      if (!bySeatId.has(turn.seatId)) {
        const builtIn = getBuiltInRole(turn.role);
        bySeatId.set(turn.seatId, {
          seatIndex: turn.seatIndex,
          seatId: turn.seatId,
          role: turn.role,
          label: turn.label,
          duty: "",
          readOnly: builtIn?.readOnly ?? true,
          avatarId: builtIn?.avatarId ?? turn.role,
        });
      }
    }
  }
  return [...bySeatId.values()].sort((a, b) => a.seatIndex - b.seatIndex);
}

function parsePrdDiscussionRunDetail(input: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail | null;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly isPending: boolean;
  readonly error: string | null;
}): ParsedPrdDiscussionRun {
  const activeRun = input.detail?.run ?? input.run;
  const steps = input.detail?.steps ?? [];
  const reassembled = reassembleViewStagesFromSteps(steps);

  const discovery = decodeReassembledStage(reassembled.stages.discovery, decodeDiscoveryView);
  const proposals = decodeReassembledStage(reassembled.stages.proposals, decodeProposalsView);
  const issuesView = decodeReassembledStage(reassembled.stages.issues, decodeIssuesView);

  const debateRoundEntries: Array<{
    readonly round: number;
    readonly payload: DebateRoundViewPayload;
  }> = [];
  for (const [stageName, stageEntry] of Object.entries(reassembled.stages)) {
    const match = DEBATE_STAGE_RE.exec(stageName);
    if (match === null) continue;
    const decoded = decodeReassembledStage(stageEntry, decodeDebateRoundView);
    if (decoded !== null) {
      debateRoundEntries.push({ round: decoded.round, payload: decoded });
    }
  }
  debateRoundEntries.sort((a, b) => a.round - b.round);
  const debateRounds = debateRoundEntries.map((entry) => entry.payload);

  const budgets: Array<BudgetCheck> = [];
  for (const step of steps) {
    if (!/^debate\/\d+\/budget$/.test(step.name) || step.status !== "completed") continue;
    const decoded = decodeBudgetCheck(step.result);
    if (Option.isSome(decoded)) {
      budgets.push(decoded.value);
    }
  }
  budgets.sort((a, b) => a.round - b.round);

  const latestRound = debateRounds.at(-1) ?? null;
  const consensusIssues = latestRound?.merge.consensus ?? issuesView?.consensus ?? [];
  const stillOpenIssues = latestRound?.merge.stillOpen ?? issuesView?.stillOpen ?? [];
  const currentIssues =
    latestRound !== null ? [...stillOpenIssues, ...consensusIssues] : (issuesView?.issues ?? []);
  const independentConvergence =
    latestRound?.merge.independentConvergence ?? issuesView?.independentConvergence ?? [];
  const unverifiedVerbatims = summarizeUnverifiedVerbatims(currentIssues);

  const allQuestions = [...(input.openQuestions ?? []), ...(input.detail?.questions ?? [])];
  const gateQuestion =
    allQuestions.find(
      (question) => question.runId === activeRun.runId && question.name.startsWith("gate/"),
    ) ??
    allQuestions.find((question) => question.runId === activeRun.runId) ??
    null;

  const gateData = (() => {
    if (
      gateQuestion === null ||
      typeof gateQuestion.request !== "object" ||
      gateQuestion.request === null
    ) {
      return null;
    }
    const dataField = (gateQuestion.request as { readonly data?: unknown }).data;
    const decoded = decodeGateQuestionData(dataField);
    return Option.isSome(decoded) ? decoded.value : null;
  })();

  const runResultOption = decodeRunResult(activeRun.result);
  const runResult = Option.isSome(runResultOption) ? runResultOption.value : null;

  const threadTargetMap = new Map<string, RunThreadTarget>();
  const addThreadTarget = (threadId: string | null | undefined, envIdRaw?: string | null) => {
    if (!threadId || threadId.trim() === "") return;
    const envId = envIdRaw ? EnvironmentId.make(envIdRaw) : input.environmentId;
    const key = `${envId}\0${threadId}`;
    if (!threadTargetMap.has(key)) {
      threadTargetMap.set(key, {
        environmentId: envId,
        threadId: ThreadId.make(threadId),
      });
    }
  };

  for (const reference of input.detail?.references ?? []) {
    addThreadTarget(extractThreadIdFromReference(reference));
  }
  for (const step of steps) {
    addThreadTarget(step.threadId, step.environmentId);
  }
  addThreadTarget(discovery?.threadId);
  for (const item of proposals?.proposals ?? []) {
    addThreadTarget(item.threadId);
  }
  addThreadTarget(issuesView?.threadId);
  for (const round of debateRounds) {
    for (const turn of round.turns) {
      addThreadTarget(turn.threadId);
    }
    addThreadTarget(round.merge.threadId);
  }
  for (const stage of Object.values(reassembled.stages)) {
    for (const threadId of stage.sourceThreadIds) {
      addThreadTarget(threadId);
    }
  }
  if (runResult !== null) {
    addThreadTarget(runResult.moderatorThreadId);
    for (const seatThread of runResult.seatThreads) {
      addThreadTarget(seatThread.threadId);
    }
  }

  const seats = discovery?.seats ?? buildFallbackSeats(proposals, debateRounds);
  const participants: Array<DiscussionParticipant> = [];

  const modSeat: NormalizedSeat = discovery?.moderator ?? {
    seatIndex: -1,
    seatId: "moderator",
    role: "editor",
    label: getBuiltInRole("editor")?.id ?? "editor",
    duty: "",
    readOnly: true,
    avatarId: "glasses-purple",
  };
  const modRoleMeta = getBuiltInRole(modSeat.role);
  const modLatestThreadId =
    latestRound?.merge.threadId ??
    issuesView?.threadId ??
    discovery?.threadId ??
    runResult?.moderatorThreadId ??
    resolveParticipantThreadFromSteps(steps, -1, true);
  const modSpoken = latestRound !== null || issuesView !== null || discovery !== null;
  participants.push({
    seatId: modSeat.seatId,
    seatIndex: modSeat.seatIndex,
    role: modSeat.role,
    label: modSeat.label,
    duty: modSeat.duty,
    readOnly: modSeat.readOnly,
    avatarId: modSeat.avatarId || modRoleMeta?.avatarId || "glasses-purple",
    color: modRoleMeta?.color ?? "#8b5cf6",
    isModerator: true,
    model: modSeat.model,
    latestThreadId: modLatestThreadId,
    modelSwitched: false,
    status: resolveSeatStepStatus(steps, modSeat.seatIndex, true, modSpoken),
    latestRound: latestRound?.round ?? (issuesView !== null ? 0 : null),
    latestStance: latestRound !== null ? "归并" : issuesView !== null ? "议题抽取" : null,
    latestSummary:
      latestRound?.merge.roundSummary ??
      issuesView?.moderatorNote ??
      discovery?.discovery.summary ??
      null,
  });

  for (const seat of seats) {
    const roleMeta = getBuiltInRole(seat.role);
    const seatTurns = debateRounds.flatMap((round) =>
      round.turns.filter((turn) => turn.seatId === seat.seatId),
    );
    const latestTurn = seatTurns.at(-1) ?? null;
    const seatProposal = proposals?.proposals.find((p) => p.seatId === seat.seatId) ?? null;
    const resultThread =
      runResult?.seatThreads.find((t) => t.seatId === seat.seatId)?.threadId ?? null;
    const latestThreadId =
      latestTurn?.threadId ??
      seatProposal?.threadId ??
      resultThread ??
      resolveParticipantThreadFromSteps(steps, seat.seatIndex, false);
    const hasSpoken = latestTurn !== null || seatProposal !== null;

    participants.push({
      seatId: seat.seatId,
      seatIndex: seat.seatIndex,
      role: seat.role,
      label: seat.label,
      duty: seat.duty,
      readOnly: seat.readOnly,
      avatarId: seat.avatarId || roleMeta?.avatarId || seat.role,
      color: roleMeta?.color ?? "#64748b",
      isModerator: false,
      model: seat.model,
      latestThreadId,
      modelSwitched: latestTurn?.modelSwitched ?? false,
      status: resolveSeatStepStatus(steps, seat.seatIndex, false, hasSpoken),
      latestRound: latestTurn?.turn.round ?? (seatProposal !== null ? 0 : null),
      latestStance:
        latestTurn?.turn.remarks.at(-1)?.action ?? (seatProposal !== null ? "proposal" : null),
      latestSummary: latestTurn?.turn.stanceSummary ?? seatProposal?.proposal.stanceSummary ?? null,
    });
  }

  return {
    run: activeRun,
    detail: input.detail,
    isPending: input.isPending,
    error: input.error,
    startedAtMs: collectStartedAtMs(discovery, steps, activeRun),
    discovery,
    proposals,
    issuesView,
    debateRounds,
    budgets,
    currentIssues,
    consensusIssues,
    stillOpenIssues,
    independentConvergence,
    unverifiedVerbatims,
    stageErrors: Object.values(reassembled.errors),
    gateQuestion,
    gateData,
    runResult,
    currentRound: latestRound?.round ?? (proposals !== null ? 0 : 0),
    participants,
    threadTargets: [...threadTargetMap.values()],
  };
}

export function usePrdDiscussionRun(options: {
  readonly environmentId: EnvironmentId | null;
  readonly run: WorkflowRun | null;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly active: boolean;
}): ParsedPrdDiscussionRun | null {
  const detailQuery = useEnvironmentQuery(
    options.active && options.environmentId !== null && options.run !== null
      ? serverEnvironment.workflowRun({
          environmentId: options.environmentId,
          input: { runId: options.run.runId },
        })
      : null,
  );

  if (options.environmentId === null || options.run === null) {
    return null;
  }

  return parsePrdDiscussionRunDetail({
    environmentId: options.environmentId,
    run: options.run,
    detail: detailQuery.data,
    ...(options.openQuestions === undefined ? {} : { openQuestions: options.openQuestions }),
    isPending: detailQuery.isPending,
    error: detailQuery.error,
  });
}
