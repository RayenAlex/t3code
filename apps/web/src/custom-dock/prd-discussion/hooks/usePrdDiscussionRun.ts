import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { getBuiltInRole } from "../roles/builtInRoles";
import {
  Proposal,
  SeatTurn,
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
  type DebateTurnEntry,
  type DiscoveryViewPayload,
  type GateQuestionData,
  type IssuesViewPayload,
  type ModelSpec,
  type NormalizedSeat,
  type ProposalSeatEntry,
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
  readonly latestThreadEnvironmentId: EnvironmentId | null;
  readonly modelSwitched: boolean;
  readonly status: ParticipantActivityStatus;
  readonly latestRound: number | null;
  readonly latestStance: string | null;
  readonly latestSummary: string | null;
}

export type DiscussionStepStage =
  | "discovery"
  | "proposal"
  | "issues"
  | "debate"
  | "merge"
  | "other";

export interface ActiveDiscussionStep {
  readonly stepName: string;
  readonly stage: DiscussionStepStage;
  readonly round: number | null;
  readonly seatId: string;
  readonly seatIndex: number;
  readonly isModerator: boolean;
  readonly threadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
  readonly startedAtMs: number;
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
  readonly activeSteps: ReadonlyArray<ActiveDiscussionStep>;
  readonly threadTargets: ReadonlyArray<RunThreadTarget>;
}

const DEBATE_STAGE_RE = /^debate\/(\d+)$/;
const PROPOSAL_STEP_RE = /^proposal\/(\d+)(?:\/retry\/\d+)?$/;
const DEBATE_SEAT_STEP_RE = /^debate\/(\d+)\/seat\/(\d+)(?:\/retry\/\d+)?$/;
const DEBATE_MERGE_STEP_RE = /^debate\/(\d+)\/merge$/;

const decodeProposalOption = Schema.decodeUnknownOption(Proposal);
const decodeSeatTurnOption = Schema.decodeUnknownOption(SeatTurn);

function extractJsonStringFieldPreview(rawJson: string, fieldName: string): string | null {
  const pattern = new RegExp(`"${fieldName}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const match = pattern.exec(rawJson);
  if (match === null) return null;
  try {
    const parsed = JSON.parse(`"${match[1]!}"`);
    return typeof parsed === "string" && parsed.trim() !== "" ? parsed.trim() : null;
  } catch {
    return null;
  }
}

function decodeStepProposalFallback(step: WorkflowStep): Proposal | null {
  if (step.result !== null) {
    const decoded = decodeProposalOption(step.result);
    if (Option.isSome(decoded)) return decoded.value;
    if (typeof step.result === "string" && step.result.trim() !== "") {
      const title = extractJsonStringFieldPreview(step.result, "title");
      const stanceSummary = extractJsonStringFieldPreview(step.result, "stanceSummary");
      const architecture = extractJsonStringFieldPreview(step.result, "architecture");
      const saidText = step.said?.trim() ?? "";
      const body = architecture ?? (saidText !== "" ? saidText : stanceSummary);
      if (body !== null && body !== "") {
        return {
          title: title ?? stanceSummary ?? "",
          stanceSummary: stanceSummary ?? title ?? body.slice(0, 140),
          architecture: body,
          keyDecisions: [],
          risksAndMitigations: [],
          openQuestions: [],
          fullText: saidText !== "" && saidText !== body ? saidText : body,
        };
      }
    }
  }
  const said = step.said?.trim() ?? "";
  if (said !== "") {
    return {
      title: "",
      stanceSummary: said.split("\n")[0]?.slice(0, 140) ?? said.slice(0, 140),
      architecture: said,
      keyDecisions: [],
      risksAndMitigations: [],
      openQuestions: [],
      fullText: said,
    };
  }
  return null;
}

function decodeStepSeatTurnFallback(step: WorkflowStep, round: number): SeatTurn | null {
  if (step.result !== null) {
    const decoded = decodeSeatTurnOption(step.result);
    if (Option.isSome(decoded)) return decoded.value;
    if (typeof step.result === "string" && step.result.trim() !== "") {
      const stanceSummary = extractJsonStringFieldPreview(step.result, "stanceSummary");
      const saidText = step.said?.trim() ?? "";
      const summary = stanceSummary ?? saidText;
      if (summary !== "") {
        return {
          round,
          stanceSummary: summary,
          changedMind: false,
          remarks: [],
        };
      }
    }
  }
  const said = step.said?.trim() ?? "";
  if (said !== "") {
    return {
      round,
      stanceSummary: said,
      changedMind: false,
      remarks: [],
    };
  }
  return null;
}

function synthesizeInFlightProposals(
  steps: ReadonlyArray<WorkflowStep>,
  seats: ReadonlyArray<NormalizedSeat>,
): ProposalsViewPayload | null {
  const seatByIndex = new Map(seats.map((seat) => [seat.seatIndex, seat]));
  const latestBySeatIndex = new Map<number, ProposalSeatEntry>();

  for (const step of steps) {
    if (step.status !== "completed") continue;
    const match = PROPOSAL_STEP_RE.exec(step.name);
    if (match === null) continue;
    const seatIndex = Number.parseInt(match[1]!, 10);
    const proposal = decodeStepProposalFallback(step);
    if (proposal === null) continue;
    const seat = seatByIndex.get(seatIndex);
    latestBySeatIndex.set(seatIndex, {
      seatIndex,
      seatId: seat?.seatId ?? `seat-${seatIndex}`,
      role: seat?.role ?? `seat-${seatIndex}`,
      label: seat?.label ?? `seat-${seatIndex}`,
      threadId: step.threadId ?? "",
      proposal,
    });
  }

  if (latestBySeatIndex.size === 0) return null;
  return {
    proposals: [...latestBySeatIndex.values()].sort((a, b) => a.seatIndex - b.seatIndex),
  };
}

function synthesizeInFlightDebateRounds(
  steps: ReadonlyArray<WorkflowStep>,
  seats: ReadonlyArray<NormalizedSeat>,
  existingRounds: ReadonlySet<number>,
): ReadonlyArray<DebateRoundViewPayload> {
  const seatByIndex = new Map(seats.map((seat) => [seat.seatIndex, seat]));
  const byRound = new Map<number, Map<number, DebateTurnEntry>>();

  for (const step of steps) {
    if (step.status !== "completed") continue;
    const match = DEBATE_SEAT_STEP_RE.exec(step.name);
    if (match === null) continue;
    const round = Number.parseInt(match[1]!, 10);
    if (existingRounds.has(round)) continue;
    const seatIndex = Number.parseInt(match[2]!, 10);
    const turn = decodeStepSeatTurnFallback(step, round);
    if (turn === null) continue;
    const seat = seatByIndex.get(seatIndex);
    let roundMap = byRound.get(round);
    if (roundMap === undefined) {
      roundMap = new Map();
      byRound.set(round, roundMap);
    }
    roundMap.set(seatIndex, {
      seatIndex,
      seatId: seat?.seatId ?? `seat-${seatIndex}`,
      role: seat?.role ?? `seat-${seatIndex}`,
      label: seat?.label ?? `seat-${seatIndex}`,
      threadId: step.threadId ?? "",
      modelSwitched: false,
      turn,
    });
  }

  return [...byRound.entries()]
    .sort(([a], [b]) => a - b)
    .map(([round, turnMap]) => ({
      round,
      devilAdvocate: null,
      appliedInterjections: [],
      turns: [...turnMap.values()].sort((a, b) => a.seatIndex - b.seatIndex),
      merge: {
        round,
        roundSummary: "",
        anyStanceChanged: [...turnMap.values()].some((entry) => entry.turn.changedMind),
        consensus: [],
        stillOpen: [],
        independentConvergence: [],
        moderatorNote: null,
        threadId: "",
      },
    }));
}

function parseActiveDiscussionSteps(
  steps: ReadonlyArray<WorkflowStep>,
  activeRun: WorkflowRun,
  seats: ReadonlyArray<NormalizedSeat>,
  fallbackEnvironmentId: EnvironmentId,
): ReadonlyArray<ActiveDiscussionStep> {
  if (activeRun.endedAt !== null) return [];
  const seatByIndex = new Map(seats.map((seat) => [seat.seatIndex, seat]));
  const result: Array<ActiveDiscussionStep> = [];

  for (const step of steps) {
    if (step.status !== "running") continue;
    const envId = step.environmentId
      ? EnvironmentId.make(step.environmentId)
      : fallbackEnvironmentId;
    const threadId = step.threadId ? ThreadId.make(step.threadId) : null;
    const parsedStart = Date.parse(step.startedAt);
    const runStart = Date.parse(activeRun.startedAt);
    const startedAtMs = Number.isFinite(parsedStart)
      ? parsedStart
      : Number.isFinite(runStart)
        ? runStart
        : 0;

    if (step.name === "discovery") {
      result.push({
        stepName: step.name,
        stage: "discovery",
        round: 0,
        seatId: "moderator",
        seatIndex: -1,
        isModerator: true,
        threadId,
        environmentId: envId,
        startedAtMs,
      });
      continue;
    }

    if (step.name === "issues") {
      result.push({
        stepName: step.name,
        stage: "issues",
        round: 0,
        seatId: "moderator",
        seatIndex: -1,
        isModerator: true,
        threadId,
        environmentId: envId,
        startedAtMs,
      });
      continue;
    }

    const proposalMatch = PROPOSAL_STEP_RE.exec(step.name);
    if (proposalMatch !== null) {
      const seatIndex = Number.parseInt(proposalMatch[1]!, 10);
      const seat = seatByIndex.get(seatIndex);
      result.push({
        stepName: step.name,
        stage: "proposal",
        round: 0,
        seatId: seat?.seatId ?? `seat-${seatIndex}`,
        seatIndex,
        isModerator: false,
        threadId,
        environmentId: envId,
        startedAtMs,
      });
      continue;
    }

    const debateSeatMatch = DEBATE_SEAT_STEP_RE.exec(step.name);
    if (debateSeatMatch !== null) {
      const round = Number.parseInt(debateSeatMatch[1]!, 10);
      const seatIndex = Number.parseInt(debateSeatMatch[2]!, 10);
      const seat = seatByIndex.get(seatIndex);
      result.push({
        stepName: step.name,
        stage: "debate",
        round,
        seatId: seat?.seatId ?? `seat-${seatIndex}`,
        seatIndex,
        isModerator: false,
        threadId,
        environmentId: envId,
        startedAtMs,
      });
      continue;
    }

    const debateMergeMatch = DEBATE_MERGE_STEP_RE.exec(step.name);
    if (debateMergeMatch !== null) {
      const round = Number.parseInt(debateMergeMatch[1]!, 10);
      result.push({
        stepName: step.name,
        stage: "merge",
        round,
        seatId: "moderator",
        seatIndex: -1,
        isModerator: true,
        threadId,
        environmentId: envId,
        startedAtMs,
      });
      continue;
    }

    if (step.kind === "agent") {
      result.push({
        stepName: step.name,
        stage: "other",
        round: null,
        seatId: "moderator",
        seatIndex: -1,
        isModerator: true,
        threadId,
        environmentId: envId,
        startedAtMs,
      });
    }
  }

  return result;
}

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
): { readonly threadId: string; readonly environmentId: EnvironmentId | null } | null {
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
  const latest = matching.at(-1);
  if (!latest || latest.threadId === null) return null;
  return {
    threadId: latest.threadId,
    environmentId: latest.environmentId ? EnvironmentId.make(latest.environmentId) : null,
  };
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
  const canonicalProposals = decodeReassembledStage(
    reassembled.stages.proposals,
    decodeProposalsView,
  );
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
  const canonicalDebateRounds = debateRoundEntries.map((entry) => entry.payload);
  const baseSeats =
    discovery?.seats ?? buildFallbackSeats(canonicalProposals, canonicalDebateRounds);
  const proposals = canonicalProposals ?? synthesizeInFlightProposals(steps, baseSeats);
  const inFlightDebateRounds = synthesizeInFlightDebateRounds(
    steps,
    baseSeats,
    new Set(canonicalDebateRounds.map((entry) => entry.round)),
  );
  const debateRounds = [...canonicalDebateRounds, ...inFlightDebateRounds].sort(
    (a, b) => a.round - b.round,
  );

  const budgets: Array<BudgetCheck> = [];
  for (const step of steps) {
    if (!/^debate\/\d+\/budget$/.test(step.name) || step.status !== "completed") continue;
    const decoded = decodeBudgetCheck(step.result);
    if (Option.isSome(decoded)) {
      budgets.push(decoded.value);
    }
  }
  budgets.sort((a, b) => a.round - b.round);

  const latestCanonicalRound = canonicalDebateRounds.at(-1) ?? null;
  const consensusIssues = latestCanonicalRound?.merge.consensus ?? issuesView?.consensus ?? [];
  const stillOpenIssues = latestCanonicalRound?.merge.stillOpen ?? issuesView?.stillOpen ?? [];
  const currentIssues =
    latestCanonicalRound !== null
      ? [...stillOpenIssues, ...consensusIssues]
      : (issuesView?.issues ?? []);
  const independentConvergence =
    latestCanonicalRound?.merge.independentConvergence ?? issuesView?.independentConvergence ?? [];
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
  const modStepThread = resolveParticipantThreadFromSteps(steps, -1, true);
  const modLatestThreadId =
    latestCanonicalRound?.merge.threadId ??
    issuesView?.threadId ??
    discovery?.threadId ??
    runResult?.moderatorThreadId ??
    modStepThread?.threadId ??
    null;
  const modSpoken = latestCanonicalRound !== null || issuesView !== null || discovery !== null;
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
    latestThreadEnvironmentId: modStepThread?.environmentId ?? null,
    modelSwitched: false,
    status: resolveSeatStepStatus(steps, modSeat.seatIndex, true, modSpoken),
    latestRound: latestCanonicalRound?.round ?? (issuesView !== null ? 0 : null),
    latestStance: latestCanonicalRound !== null ? "归并" : issuesView !== null ? "议题抽取" : null,
    latestSummary:
      latestCanonicalRound?.merge.roundSummary ??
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
    const seatStepThread = resolveParticipantThreadFromSteps(steps, seat.seatIndex, false);
    const latestThreadId =
      latestTurn?.threadId ??
      seatProposal?.threadId ??
      resultThread ??
      seatStepThread?.threadId ??
      null;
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
      latestThreadEnvironmentId: seatStepThread?.environmentId ?? null,
      modelSwitched: latestTurn?.modelSwitched ?? false,
      status: resolveSeatStepStatus(steps, seat.seatIndex, false, hasSpoken),
      latestRound: latestTurn?.turn.round ?? (seatProposal !== null ? 0 : null),
      latestStance:
        latestTurn?.turn.remarks.at(-1)?.action ?? (seatProposal !== null ? "proposal" : null),
      latestSummary: latestTurn?.turn.stanceSummary ?? seatProposal?.proposal.stanceSummary ?? null,
    });
  }

  const activeSteps = parseActiveDiscussionSteps(steps, activeRun, seats, input.environmentId);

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
    currentRound: debateRounds.at(-1)?.round ?? (proposals !== null ? 0 : 0),
    participants,
    activeSteps,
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
