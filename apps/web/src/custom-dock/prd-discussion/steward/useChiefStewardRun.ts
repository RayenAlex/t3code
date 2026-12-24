import { isStewardControlSupported } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  StewardStatus,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";

import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useDockCopy } from "../../host/panelContext";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import {
  decodeStewardAlignQuestionOption,
  decodeStewardAlignViewOption,
  decodeStewardBuildViewOption,
  decodeStewardDecisionQuestionOption,
  decodeStewardDesignViewOption,
  decodeStewardEscalationQuestionOption,
  decodeStewardPlanOption,
  decodeStewardPrototypeQuestionOption,
  decodeStewardPrototypeViewOption,
  decodeStewardRecoverQuestionOption,
  decodeStewardReportViewOption,
  decodeStewardRunResultOption,
  decodeStewardSignoffQuestionOption,
  decodeStewardView,
  type StewardAlignQuestionData,
  type StewardAlignViewPayload,
  type StewardBuildStepEntry,
  type StewardBuildViewPayload,
  type StewardDecisionQuestionData,
  type StewardDesignViewPayload,
  type StewardDynamicPlan,
  type StewardEscalationQuestionData,
  type StewardExecutionPlan,
  type StewardJourneyStage,
  type StewardPrototypeQuestionData,
  type StewardPrototypeViewPayload,
  type StewardRecoverQuestionData,
  type StewardReportViewPayload,
  type StewardReviewerSeat,
  type StewardRunPhase,
  type StewardRunResult,
  type StewardSignoffQuestionData,
  type StewardTeamConfig,
  type StewardTier,
} from "./stewardSchemas";
import {
  collectStartedStewardThreads,
  resolveLatestFailureDiagnostic,
  resolveSwitchedSeatModels,
  type StewardFailureDiagnostic,
  type StewardStartedThreadRef,
} from "./stewardDiagnostics";
import {
  formatModelShortLabel,
  getActiveReviewersForTier,
  parseStewardStepName,
  reassembleStewardViewStages,
} from "./stewardSteps";

export type StewardActiveGate =
  | {
      readonly kind: "align";
      readonly question: WorkflowQuestion;
      readonly data: StewardAlignQuestionData | null;
    }
  | {
      readonly kind: "prototype";
      readonly question: WorkflowQuestion;
      readonly data: StewardPrototypeQuestionData | null;
    }
  | {
      readonly kind: "decision";
      readonly question: WorkflowQuestion;
      readonly data: StewardDecisionQuestionData | null;
    }
  | {
      readonly kind: "escalation";
      readonly question: WorkflowQuestion;
      readonly data: StewardEscalationQuestionData | null;
    }
  | {
      readonly kind: "signoff";
      readonly question: WorkflowQuestion;
      readonly data: StewardSignoffQuestionData | null;
    }
  | {
      readonly kind: "recover";
      readonly question: WorkflowQuestion;
      readonly data: StewardRecoverQuestionData | null;
    };

export interface StewardRosterMemberState {
  readonly key: string;
  readonly badgeCode: string;
  readonly roleKind: "steward" | "reviewer" | "coder" | "auditor";
  readonly seatId: string;
  readonly modelLabel: string;
  readonly status: "idle" | "running" | "waiting_user" | "done" | "queued" | "failed";
  readonly doing: string;
  readonly threadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
  readonly startedAtMs: number;
  readonly endedAtMs?: number | null | undefined;
}

export interface ParsedChiefStewardRun {
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail | null;
  readonly stewardStatus: StewardStatus | null;
  readonly refreshDetail: () => void;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly phase: StewardRunPhase;
  readonly currentJourneyStage: StewardJourneyStage;
  readonly plan: StewardDynamicPlan | null;
  readonly align: StewardAlignViewPayload | null;
  readonly prototype: StewardPrototypeViewPayload | null;
  readonly design: StewardDesignViewPayload | null;
  readonly build: StewardBuildViewPayload | null;
  readonly report: StewardReportViewPayload | null;
  readonly result: StewardRunResult | null;
  readonly executionPlan: StewardExecutionPlan | null;
  readonly effectiveTier: StewardTier;
  readonly prototypeSkipped: boolean;
  readonly designSkipped: boolean;
  readonly baseRef: string | null;
  readonly baseCommitSha: string | null;
  readonly activeSeatCount: number;
  readonly activeGate: StewardActiveGate | null;
  readonly stopReason: string | null;
  readonly latestFailure: StewardFailureDiagnostic | null;
  readonly runPaused: boolean;
  readonly runEnded: boolean;
  readonly runEndedAtMs: number | null;
  readonly worktreePath: string | null;
  readonly commitSha: string | null;
  readonly lastThreadTarget: StewardThreadOpenTarget | null;
  readonly relatedThreads: ReadonlyArray<StewardStartedThreadRef>;
  readonly activeThreadsByStep: ReadonlyMap<
    string,
    {
      readonly stepName: string;
      readonly stepStatus: WorkflowStep["status"] | null;
      readonly threadId: ThreadId | null;
      readonly environmentId: EnvironmentId;
      readonly startedAtMs: number;
      readonly endedAtMs: number | null;
    }
  >;
  readonly roster: ReadonlyArray<StewardRosterMemberState>;
}

function classifyGateQuestion(question: WorkflowQuestion): StewardActiveGate {
  const kindRaw = typeof question.kind === "string" ? question.kind : "";
  const reqData =
    typeof question.request === "object" && question.request !== null
      ? (question.request as { readonly data?: unknown }).data
      : undefined;

  if (kindRaw === "align" || question.name.startsWith("align/confirm/")) {
    const decoded = decodeStewardAlignQuestionOption(reqData);
    return {
      kind: "align",
      question,
      data: Option.isSome(decoded) ? decoded.value : null,
    };
  }
  if (kindRaw === "prototype" || question.name.startsWith("prototype/confirm/")) {
    const decoded = decodeStewardPrototypeQuestionOption(reqData);
    return {
      kind: "prototype",
      question,
      data: Option.isSome(decoded) ? decoded.value : null,
    };
  }
  if (kindRaw === "decision" || question.name.startsWith("decision/")) {
    const decoded = decodeStewardDecisionQuestionOption(reqData);
    return {
      kind: "decision",
      question,
      data: Option.isSome(decoded) ? decoded.value : null,
    };
  }
  if (kindRaw === "escalation" || question.name.startsWith("escalation/")) {
    const decoded = decodeStewardEscalationQuestionOption(reqData);
    return {
      kind: "escalation",
      question,
      data: Option.isSome(decoded) ? decoded.value : null,
    };
  }
  if (kindRaw === "signoff" || question.name.startsWith("signoff/")) {
    const decoded = decodeStewardSignoffQuestionOption(reqData);
    return {
      kind: "signoff",
      question,
      data: Option.isSome(decoded) ? decoded.value : null,
    };
  }
  const decoded = decodeStewardRecoverQuestionOption(reqData);
  return {
    kind: "recover",
    question,
    data: Option.isSome(decoded) ? decoded.value : null,
  };
}

function parseOptionalThreadId(raw: string | null | undefined): ThreadId | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed !== "" ? ThreadId.make(trimmed) : null;
}

function parseStepStartMs(step: WorkflowStep | undefined, fallbackRunStartIso: string): number {
  const stepMs = step ? Date.parse(step.startedAt) : Number.NaN;
  if (Number.isFinite(stepMs)) return stepMs;
  const runMs = Date.parse(fallbackRunStartIso);
  return Number.isFinite(runMs) ? runMs : 0;
}

function parseStepEndMs(
  step: WorkflowStep | undefined,
  fallbackRunEndMs: number | null,
): number | null {
  const stepEndMs = step?.endedAt ? Date.parse(step.endedAt) : Number.NaN;
  if (Number.isFinite(stepEndMs)) return stepEndMs;
  return fallbackRunEndMs;
}

function derivePhase(params: {
  readonly run: WorkflowRun;
  readonly align: StewardAlignViewPayload | null;
  readonly prototype: StewardPrototypeViewPayload | null;
  readonly design: StewardDesignViewPayload | null;
  readonly build: StewardBuildViewPayload | null;
  readonly report: StewardReportViewPayload | null;
  readonly activeGate: StewardActiveGate | null;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly prototypeSkipped: boolean;
  readonly designSkipped: boolean;
}): StewardRunPhase {
  if (params.run.status === "completed") {
    if (
      params.report?.deliveryOutcome === "partial" ||
      params.report?.deliveryOutcome === "blocked"
    ) {
      return "report";
    }
    return "done";
  }
  if (params.run.status === "cancelled" || params.run.status === "stopped") {
    return "cancelled";
  }

  const recoverName = params.activeGate?.kind === "recover" ? params.activeGate.question.name : "";
  const isReportRecover =
    recoverName.startsWith("recover/report/") || recoverName.startsWith("recover/signoff/");
  const isBuildRecover =
    params.activeGate?.kind === "recover" &&
    (recoverName.startsWith("recover/build/") ||
      (params.activeGate.data !== null &&
        params.activeGate.data.failedStepPath.startsWith("build/")));
  const isNonReportRecover =
    params.activeGate?.kind === "recover" &&
    !isReportRecover &&
    !recoverName.startsWith("recover/preflight") &&
    !recoverName.startsWith("recover/align/") &&
    !recoverName.startsWith("recover/prototype/") &&
    !recoverName.startsWith("recover/design/");

  if (params.activeGate?.kind === "signoff" || isReportRecover) {
    return "report";
  }

  if (params.activeGate?.kind === "escalation" || isBuildRecover) {
    return "build";
  }

  let lastReportStepIdx = -1;
  let lastBuildStepIdx = -1;
  let hasRunningBuildStep = false;
  let lastSignoffRequestedRework = false;
  for (let i = 0; i < params.steps.length; i += 1) {
    const step = params.steps[i]!;
    if (
      step.name.startsWith("view/report/") ||
      step.name.startsWith("report/") ||
      step.name.startsWith("signoff/")
    ) {
      lastReportStepIdx = i;
      if (step.name.startsWith("signoff/") && !step.name.includes("/drain/")) {
        const answerChoice =
          step.status === "completed" && typeof step.result === "object" && step.result !== null
            ? (step.result as { readonly choice?: unknown }).choice
            : undefined;
        lastSignoffRequestedRework =
          answerChoice === "request_rework" ||
          answerChoice === "rework" ||
          answerChoice === "continue_autonomy";
      } else if (!step.name.includes("/drain/")) {
        lastSignoffRequestedRework = false;
      }
    }
    if (
      step.name.startsWith("build/") ||
      step.name.startsWith("view/build/") ||
      step.name.startsWith("escalation/") ||
      step.name.startsWith("recover/build/")
    ) {
      lastBuildStepIdx = i;
      if (
        step.status === "running" &&
        (step.name.startsWith("build/") || step.name.startsWith("escalation/"))
      ) {
        hasRunningBuildStep = true;
      }
    }
  }

  const hasBuildActivityAfterReport =
    hasRunningBuildStep ||
    isNonReportRecover ||
    lastSignoffRequestedRework ||
    (lastBuildStepIdx >= 0 && lastBuildStepIdx > lastReportStepIdx);

  if (params.report !== null && hasBuildActivityAfterReport) {
    return "build";
  }
  if (params.report !== null) {
    return "report";
  }
  if (
    params.build !== null ||
    params.steps.some(
      (step) => step.name.startsWith("build/") || step.name.startsWith("escalation/"),
    )
  ) {
    return "build";
  }
  if (
    params.activeGate?.kind === "decision" ||
    recoverName.startsWith("recover/design/") ||
    (params.design !== null && params.design.skipped !== true) ||
    params.steps.some((step) => step.name.startsWith("design/"))
  ) {
    return "design";
  }
  if (!params.prototypeSkipped) {
    if (
      params.activeGate?.kind === "prototype" ||
      recoverName.startsWith("recover/prototype/") ||
      (params.prototype !== null && params.prototype.approved !== true) ||
      params.steps.some((step) => step.name.startsWith("prototype/"))
    ) {
      if (params.prototype?.approved === true) {
        return params.designSkipped ? "build" : "design";
      }
      return "prototype";
    }
    if (params.align?.confirmed === true) {
      return "prototype";
    }
  }
  if (params.designSkipped) {
    return params.align?.confirmed === true || params.design?.skipped === true ? "build" : "align";
  }
  if (params.design !== null || params.align?.confirmed === true) {
    return "design";
  }
  return "align";
}

function phaseToJourneyStage(phase: StewardRunPhase): StewardJourneyStage {
  if (phase === "done") return "report";
  if (phase === "cancelled") return "build";
  return phase;
}

type ActiveBuildScope =
  | { readonly kind: "slice"; readonly sliceId: string }
  | { readonly kind: "integration" }
  | null;

function resolveActiveBuildScope(build: StewardBuildViewPayload | null): ActiveBuildScope {
  const rawSliceId = typeof build?.activeSliceId === "string" ? build.activeSliceId.trim() : "";
  if (rawSliceId !== "") {
    return rawSliceId.toLowerCase() === "integration"
      ? { kind: "integration" }
      : { kind: "slice", sliceId: rawSliceId };
  }
  if (build?.auditPhase === "integration") {
    return { kind: "integration" };
  }
  return null;
}

function stepMatchesBuildScope(
  parsed: ReturnType<typeof parseStewardStepName>,
  scope: ActiveBuildScope,
): boolean {
  if (parsed === null || scope === null) return true;
  if (scope.kind === "integration") {
    return "integration" in parsed && parsed.integration === true;
  }
  return (
    "sliceId" in parsed &&
    typeof parsed.sliceId === "string" &&
    parsed.sliceId.toLowerCase() === scope.sliceId.toLowerCase()
  );
}

function findLatestStepForKinds(
  steps: ReadonlyArray<WorkflowStep>,
  predicate: (name: string) => boolean,
  preferRunning = false,
): WorkflowStep | null {
  let latestRunning: WorkflowStep | null = null;
  let latest: WorkflowStep | null = null;
  for (const step of steps) {
    if (!predicate(step.name)) continue;
    latest = step;
    if (step.status === "running") latestRunning = step;
  }
  return preferRunning && latestRunning !== null ? latestRunning : latest;
}

function resolveBuildStepMatch(
  stepKey: StewardBuildStepEntry["key"],
  stepName: string,
  scope: ActiveBuildScope,
): boolean {
  const parsed = parseStewardStepName(stepName);
  if (parsed === null) return false;
  if (!stepMatchesBuildScope(parsed, scope)) return false;
  switch (stepKey) {
    case "implement":
      return parsed.kind === "build_implement";
    case "ce_tests":
      return parsed.kind === "build_ce_tests";
    case "host_verify":
      return parsed.kind === "build_host_verify";
    case "runtime_verify":
      return parsed.kind === "build_runtime_verify";
    case "evidence_verify":
      return parsed.kind === "build_evidence_verify";
    case "spec_audit":
      return parsed.kind === "build_spec_audit";
  }
}

function parseChiefStewardRunDetail(input: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail | null;
  readonly refreshDetail: () => void;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly teamConfig: StewardTeamConfig;
  readonly copy: ReturnType<typeof useDockCopy>;
  readonly isPending: boolean;
  readonly error: string | null;
}): ParsedChiefStewardRun {
  const { copy } = input;
  const steps = input.detail?.steps ?? [];
  const reassembled = reassembleStewardViewStages(steps);

  const plan = decodeStewardView(reassembled.stages.plan?.data, decodeStewardPlanOption);
  const align = decodeStewardView(reassembled.stages.align?.data, decodeStewardAlignViewOption);
  const prototype = decodeStewardView(
    reassembled.stages.prototype?.data,
    decodeStewardPrototypeViewOption,
  );
  const design = decodeStewardView(reassembled.stages.design?.data, decodeStewardDesignViewOption);
  const build = decodeStewardView(reassembled.stages.build?.data, decodeStewardBuildViewOption);
  const report = decodeStewardView(reassembled.stages.report?.data, decodeStewardReportViewOption);

  const decodedResult =
    input.run.result !== null
      ? decodeStewardRunResultOption(input.run.result)
      : Option.none<StewardRunResult>();
  const result = Option.isSome(decodedResult) ? decodedResult.value : null;

  const executionPlan =
    report?.executionPlan ??
    build?.executionPlan ??
    align?.executionPlan ??
    plan?.executionPlan ??
    align?.plan.executionPlan ??
    null;
  const effectiveTier: StewardTier =
    executionPlan?.effectiveTier ?? result?.effectiveTier ?? "large";
  const designSkipped = executionPlan?.designSkipped === true || design?.skipped === true;

  const detailQuestions = input.detail?.questions;
  const questions = (
    detailQuestions && detailQuestions.length > 0 ? detailQuestions : (input.openQuestions ?? [])
  ).filter((q) => q.runId === input.run.runId);
  const activeQuestion = questions[0] ?? null;
  const activeGate = activeQuestion !== null ? classifyGateQuestion(activeQuestion) : null;

  const hasPrototypeSteps = steps.some((step) => step.name.startsWith("prototype/"));
  const prototypeSkipped =
    prototype?.skipped === true ||
    (executionPlan?.prototypeSkipped === true &&
      activeGate?.kind !== "prototype" &&
      !hasPrototypeSteps) ||
    (prototype === null &&
      executionPlan?.prototypeRequired !== true &&
      activeGate?.kind !== "prototype" &&
      !hasPrototypeSteps);

  const baseRef =
    report?.baseRef ??
    build?.baseRef ??
    align?.baseRef ??
    executionPlan?.baseRef ??
    result?.baseRef ??
    (activeGate?.kind === "align" || activeGate?.kind === "signoff"
      ? activeGate.data?.baseRef
      : undefined) ??
    null;
  const baseCommitSha =
    report?.baseCommitSha ??
    build?.baseCommitSha ??
    executionPlan?.baseCommitSha ??
    result?.baseCommitSha ??
    (activeGate?.kind === "signoff" || activeGate?.kind === "escalation"
      ? activeGate.data?.baseCommitSha
      : undefined) ??
    null;

  const phase = derivePhase({
    run: input.run,
    align,
    prototype,
    design,
    build,
    report,
    activeGate,
    steps,
    prototypeSkipped,
    designSkipped,
  });

  const runPaused = input.run.status === "paused";
  const runEnded =
    input.run.endedAt !== null ||
    input.run.status === "completed" ||
    input.run.status === "cancelled" ||
    input.run.status === "stopped";
  const parsedRunEndMs = input.run.endedAt
    ? Date.parse(input.run.endedAt)
    : runEnded
      ? Date.parse(input.run.updatedAt)
      : Number.NaN;
  const runEndedAtMs = Number.isFinite(parsedRunEndMs) ? parsedRunEndMs : null;

  const activeThreadsByStep = new Map<
    string,
    {
      readonly stepName: string;
      readonly stepStatus: WorkflowStep["status"] | null;
      readonly threadId: ThreadId | null;
      readonly environmentId: EnvironmentId;
      readonly startedAtMs: number;
      readonly endedAtMs: number | null;
    }
  >();

  const preferRunningStep = !runEnded && !runPaused;
  const activeBuildScope = resolveActiveBuildScope(build);

  for (const key of [
    "implement",
    "ce_tests",
    "host_verify",
    "runtime_verify",
    "evidence_verify",
    "spec_audit",
  ] as const) {
    const matched = findLatestStepForKinds(
      steps,
      (name) => resolveBuildStepMatch(key, name, activeBuildScope),
      preferRunningStep,
    );
    const viewEntry = build?.steps.find((s) => s.key === key);
    const rawThreadId = matched !== null ? matched.threadId : (viewEntry?.threadId ?? null);
    const envId = matched?.environmentId
      ? EnvironmentId.make(matched.environmentId)
      : input.environmentId;
    activeThreadsByStep.set(key, {
      stepName: matched?.name ?? key,
      stepStatus: matched?.status ?? null,
      threadId: parseOptionalThreadId(rawThreadId),
      environmentId: envId,
      startedAtMs: parseStepStartMs(matched ?? undefined, input.run.startedAt),
      endedAtMs: parseStepEndMs(matched ?? undefined, runEnded ? runEndedAtMs : null),
    });
  }

  const effectiveTeam = input.teamConfig;
  const switchedSeatModels = resolveSwitchedSeatModels(steps);
  const effectiveCoderModel = switchedSeatModels.coder ?? effectiveTeam.coder;
  const effectiveAuditorModel = switchedSeatModels.auditor ?? effectiveTeam.auditor;
  const reviewers: ReadonlyArray<StewardReviewerSeat> =
    executionPlan !== null
      ? executionPlan.activeReviewerIds.map(
          (id) => effectiveTeam.reviewers.find((seat) => seat.id === id) ?? { id },
        )
      : getActiveReviewersForTier(effectiveTeam.reviewers, effectiveTier);

  const stewardStep = findLatestStepForKinds(
    steps,
    (name) =>
      name.startsWith("preflight/") ||
      name.startsWith("align/brief/") ||
      name.startsWith("prototype/draft/") ||
      name.startsWith("development-review/") ||
      name.startsWith("design/tla/") ||
      name.startsWith("design/synthesis/"),
  );
  const stewardRunning = stewardStep?.status === "running" && !runEnded && !runPaused;

  const isCoderStepName = (name: string): boolean => {
    const parsedStep = parseStewardStepName(name);
    return (
      parsedStep?.kind === "build_implement" ||
      parsedStep?.kind === "build_ce_tests" ||
      parsedStep?.kind === "build_runtime_verify" ||
      parsedStep?.kind === "build_evidence_verify"
    );
  };
  const runningCoderStep = preferRunningStep
    ? findLatestStepForKinds(steps, isCoderStepName, true)
    : null;
  const coderStep =
    runningCoderStep?.status === "running"
      ? runningCoderStep
      : phase === "build" && activeBuildScope !== null
        ? findLatestStepForKinds(
            steps,
            (name) =>
              isCoderStepName(name) &&
              stepMatchesBuildScope(parseStewardStepName(name), activeBuildScope),
          )
        : findLatestStepForKinds(steps, isCoderStepName);
  const coderRunning = coderStep?.status === "running" && !runEnded && !runPaused;

  const isAuditorStepName = (name: string): boolean =>
    parseStewardStepName(name)?.kind === "build_spec_audit";
  const runningAuditorStep = preferRunningStep
    ? findLatestStepForKinds(steps, isAuditorStepName, true)
    : null;
  const auditorStep =
    runningAuditorStep?.status === "running"
      ? runningAuditorStep
      : phase === "build" && activeBuildScope !== null
        ? findLatestStepForKinds(
            steps,
            (name) =>
              isAuditorStepName(name) &&
              stepMatchesBuildScope(parseStewardStepName(name), activeBuildScope),
          )
        : findLatestStepForKinds(steps, isAuditorStepName);
  const auditorRunning = auditorStep?.status === "running" && !runEnded && !runPaused;

  const roster: Array<StewardRosterMemberState> = [
    {
      key: "steward",
      badgeCode: copy.stewardAvatarChar,
      roleKind: "steward",
      seatId: "steward",
      modelLabel: formatModelShortLabel(effectiveTeam.steward, copy.stewardConfigModelPlaceholder),
      status:
        phase === "done" || (runEnded && phase === "report")
          ? report?.deliveryOutcome === "blocked"
            ? "failed"
            : "done"
          : activeGate !== null
            ? "waiting_user"
            : stewardRunning
              ? "running"
              : phase === "cancelled"
                ? "failed"
                : "running",
      doing:
        phase === "done" || (runEnded && phase === "report")
          ? copy.stewardRosterDoingStewardDone
          : activeGate !== null
            ? copy.stewardRosterDoingStewardWaiting
            : phase === "build"
              ? copy.stewardRosterDoingStewardBuild
              : copy.stewardRosterDoingStewardDefault,
      threadId: parseOptionalThreadId(stewardStep?.threadId),
      environmentId: stewardStep?.environmentId
        ? EnvironmentId.make(stewardStep.environmentId)
        : input.environmentId,
      startedAtMs: parseStepStartMs(stewardStep ?? undefined, input.run.startedAt),
      endedAtMs: parseStepEndMs(stewardStep ?? undefined, runEnded ? runEndedAtMs : null),
    },
    ...reviewers.map((seat, idx): StewardRosterMemberState => {
      const letter = String.fromCharCode(65 + idx);
      const revStep = findLatestStepForKinds(
        steps,
        (name) =>
          (name.startsWith(`design/proposal/`) && name.includes(`/${seat.id}`)) ||
          (name.startsWith(`design/cross-review/`) && name.includes(`/${seat.id}`)),
      );
      const revRunning = revStep?.status === "running" && !runEnded && !runPaused;
      const revDone =
        revStep?.status === "completed" ||
        (!designSkipped &&
          (phase === "build" || phase === "report" || phase === "done" || design !== null));
      return {
        key: `reviewer:${seat.id}`,
        badgeCode: letter,
        roleKind: "reviewer",
        seatId: seat.id,
        modelLabel: formatModelShortLabel(seat.model, copy.stewardConfigModelPlaceholder),
        status: revRunning ? "running" : revDone ? "done" : "queued",
        doing: revRunning
          ? copy.stewardRosterDoingReviewerRunning
          : revDone
            ? copy.stewardRosterDoingReviewerDone
            : copy.stewardRosterDoingReviewerQueued,
        threadId: parseOptionalThreadId(revStep?.threadId),
        environmentId: revStep?.environmentId
          ? EnvironmentId.make(revStep.threadId ? revStep.environmentId : input.environmentId)
          : input.environmentId,
        startedAtMs: parseStepStartMs(revStep ?? undefined, input.run.startedAt),
        endedAtMs: parseStepEndMs(revStep ?? undefined, runEnded ? runEndedAtMs : null),
      };
    }),
    {
      key: "coder",
      badgeCode: copy.stewardRosterBadgeCoder,
      roleKind: "coder",
      seatId: "coder",
      modelLabel: formatModelShortLabel(effectiveCoderModel, copy.stewardConfigModelPlaceholder),
      status:
        phase === "report" || phase === "done"
          ? "done"
          : coderRunning
            ? "running"
            : coderStep?.status === "failed"
              ? "failed"
              : "queued",
      doing:
        phase === "report" || phase === "done"
          ? copy.stewardRosterDoingCoderDone
          : coderRunning
            ? copy.stewardRosterDoingCoderRunning
            : phase === "build"
              ? copy.stewardRosterDoingCoderBuild
              : copy.stewardRosterDoingCoderQueued,
      threadId: parseOptionalThreadId(coderStep?.threadId),
      environmentId: coderStep?.environmentId
        ? EnvironmentId.make(coderStep.environmentId)
        : input.environmentId,
      startedAtMs: parseStepStartMs(coderStep ?? undefined, input.run.startedAt),
      endedAtMs: parseStepEndMs(coderStep ?? undefined, runEnded ? runEndedAtMs : null),
    },
    {
      key: "auditor",
      badgeCode: copy.stewardRosterBadgeAuditor,
      roleKind: "auditor",
      seatId: "auditor",
      modelLabel: formatModelShortLabel(effectiveAuditorModel, copy.stewardConfigModelPlaceholder),
      status:
        phase === "report" || phase === "done"
          ? "done"
          : auditorRunning
            ? "running"
            : build?.auditPassedSha
              ? "done"
              : auditorStep?.status === "failed"
                ? "failed"
                : "queued",
      doing:
        phase === "report" || phase === "done"
          ? copy.stewardRosterDoingAuditorDone
          : auditorRunning
            ? copy.stewardRosterDoingAuditorRunning
            : build?.auditPassedSha
              ? copy.stewardRosterDoingAuditorDone
              : copy.stewardRosterDoingAuditorQueued,
      threadId: parseOptionalThreadId(auditorStep?.threadId),
      environmentId: auditorStep?.environmentId
        ? EnvironmentId.make(auditorStep.environmentId)
        : input.environmentId,
      startedAtMs: parseStepStartMs(auditorStep ?? undefined, input.run.startedAt),
      endedAtMs: parseStepEndMs(auditorStep ?? undefined, runEnded ? runEndedAtMs : null),
    },
  ];

  const stopReason =
    typeof input.run.detail === "string" && input.run.detail.trim() !== ""
      ? input.run.detail.trim()
      : null;
  const latestFailure = resolveLatestFailureDiagnostic({
    run: input.run,
    steps,
    stewardStatus: input.detail?.steward ?? null,
  });
  const worktreePath =
    isStewardControlSupported(input.run) || input.detail?.steward
      ? (input.detail?.steward?.worktreePath ?? null)
      : (report?.worktreePath ?? build?.worktreePath ?? null);
  const commitSha = report?.commitSha ?? build?.commitSha ?? null;

  const relatedThreads = collectStartedStewardThreads({
    steps,
    defaultEnvironmentId: input.environmentId,
    fallbackThreadIds: [
      ...Object.values(reassembled.stages).flatMap((stage) => stage?.sourceThreadIds ?? []),
      align?.threadId,
      prototype?.threadId,
      ...(design?.threadIds ?? []),
      ...(build?.steps.map((entry) => entry.threadId) ?? []),
      report?.coderThreadId,
      report?.auditorThreadId,
    ],
  });

  let lastThreadTarget: StewardThreadOpenTarget | null = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    const trimmedThreadId = typeof step?.threadId === "string" ? step.threadId.trim() : "";
    if (trimmedThreadId !== "") {
      lastThreadTarget = {
        environmentId: step?.environmentId
          ? EnvironmentId.make(step.environmentId)
          : input.environmentId,
        threadId: ThreadId.make(trimmedThreadId),
        runId: input.run.runId,
      };
      break;
    }
  }
  if (lastThreadTarget === null) {
    const fallbackMember =
      roster.find((m) => m.roleKind === "auditor" && m.threadId !== null) ??
      roster.find((m) => m.roleKind === "coder" && m.threadId !== null) ??
      roster.find((m) => m.threadId !== null) ??
      null;
    if (fallbackMember?.threadId) {
      lastThreadTarget = {
        environmentId: fallbackMember.environmentId,
        threadId: fallbackMember.threadId,
        runId: input.run.runId,
      };
    } else {
      const lastRelated = relatedThreads.at(-1) ?? null;
      if (lastRelated !== null) {
        lastThreadTarget = {
          environmentId: lastRelated.environmentId,
          threadId: lastRelated.threadId,
          runId: input.run.runId,
        };
      }
    }
  }

  return {
    run: input.run,
    detail: input.detail,
    stewardStatus: input.detail?.steward ?? null,
    refreshDetail: input.refreshDetail,
    isPending: input.isPending,
    error: input.error,
    phase,
    currentJourneyStage: phaseToJourneyStage(phase),
    plan,
    align,
    prototype,
    design,
    build,
    report,
    result,
    executionPlan,
    effectiveTier,
    prototypeSkipped,
    designSkipped,
    baseRef,
    baseCommitSha,
    activeSeatCount: roster.length,
    activeGate,
    stopReason,
    latestFailure,
    runPaused,
    runEnded,
    runEndedAtMs,
    worktreePath,
    commitSha,
    lastThreadTarget,
    relatedThreads,
    activeThreadsByStep,
    roster,
  };
}

export function useChiefStewardRun(options: {
  readonly environmentId: EnvironmentId | null;
  readonly run: WorkflowRun | null;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly teamConfig: StewardTeamConfig;
  readonly active: boolean;
}): ParsedChiefStewardRun | null {
  const copy = useDockCopy();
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

  return parseChiefStewardRunDetail({
    environmentId: options.environmentId,
    run: options.run,
    detail: detailQuery.data,
    refreshDetail: detailQuery.refresh,
    ...(options.openQuestions === undefined ? {} : { openQuestions: options.openQuestions }),
    teamConfig: options.teamConfig,
    copy,
    isPending: detailQuery.isPending,
    error: detailQuery.error,
  });
}
