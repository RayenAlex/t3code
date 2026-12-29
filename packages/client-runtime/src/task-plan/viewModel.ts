import type { RunId } from "@t3tools/contracts/baseSchemas";
import { msg, type M } from "gt-i18n";

import { formatWorkingDurationLabel } from "../state/workingDuration.ts";

import { estimatePlanTiming } from "./plans.ts";
import { timestampMs } from "./runStructure.ts";
import type { SessionTaskSnapshot } from "./sessionSnapshot.ts";
import { outputRateText, outputRateTitle, sessionOutputRateText } from "./outputRateView.ts";
import {
  TASK_PLAN_DASH,
  formatLiveAction,
  measuredStepTime,
  nowStepLabel,
  phaseLabel,
  stepProgressPercent,
  type PlanTiming,
} from "./timing.ts";
import type { PlanStep } from "./types.ts";

export type TaskPlanCountTone = "info" | "warning" | "success";
export type TaskPlanSegmentTone = "done" | "now" | "waiting" | "next";
export type TaskPlanStepRowKind = "done" | "now" | "now_paused" | "next";
export type TaskPlanStatusTone = "warning" | "success" | "working" | "neutral";

export type TaskPlanSegment = {
  readonly id: string;
  readonly flexGrow: number;
  readonly fillPercent: number;
  readonly tone: TaskPlanSegmentTone;
};

export type TaskPlanStepRow = {
  readonly id: string;
  readonly label: string;
  readonly rowKind: TaskPlanStepRowKind;
  readonly rightText: string;
  readonly progressPercent: number | null;
  readonly durationText: string | null;
};

export type TaskPlanViewModel = {
  readonly cardTitle: string;
  readonly collapseLabel: string;
  readonly expandLabel: string;
  /** The card's status title. */
  readonly titleText: string;
  /** The strip's title: the same as the card's, or the plan's history when it shows an earlier run. */
  readonly stripTitleText: string;
  /** The plan belongs to an earlier run than the one the thread is on now. */
  readonly historicalPlan: boolean;
  readonly commandTitle: {
    readonly prefix: string;
    readonly command: string;
    readonly suffix: string;
  } | null;
  readonly statusTone: TaskPlanStatusTone;
  readonly spinning: boolean;
  readonly countText: string | null;
  readonly countTone: TaskPlanCountTone;
  readonly paused: boolean;
  readonly complete: boolean;
  readonly todoProvided: boolean;
  readonly retained: boolean;
  readonly emptyText: string | null;
  readonly etaText: string | null;
  readonly percentValue: number;
  readonly percentText: string | null;
  readonly segments: ReadonlyArray<TaskPlanSegment>;
  readonly steps: ReadonlyArray<TaskPlanStepRow>;
  readonly footerToolsText: string;
  /** The latest run's output rate for the strip, `~` when live or estimated; null until one exists. */
  readonly outputRateText: string | null;
  readonly outputRateValue: number | null;
  readonly outputRateEstimated: boolean;
  readonly outputRateStreaming: boolean;
  /** The latest run, whose output-rate details the strip's rate opens. */
  readonly outputRateRunId: RunId | null;
  /** The card run's output rate for the card, so an earlier plan never shows a newer turn's speed. */
  readonly cardOutputRateText: string | null;
  readonly cardOutputRateValue: number | null;
  readonly cardOutputRateStreaming: boolean;
  /** Whether the card's rate is live or estimated, so a reader can tell it from a settled measurement. */
  readonly cardOutputRateEstimated: boolean;
  /** The run the card describes, whose output-rate details its header action opens. */
  readonly cardOutputRateRunId: RunId | null;
  /** What the output-rate details are called, for the control that opens them. */
  readonly outputRateActionLabel: string;
  readonly showElapsed: boolean;
  readonly elapsedClockText: string | null;
  readonly footerElapsedText: string | null;
  readonly stripStepsText: string | null;
  readonly stripStepsUnitText: string | null;
  /** Shown while the run waits on the person; closing the card reveals the approval card. */
  readonly approvalActionText: string | null;
};

const COMMAND_SLOT = "\u0000";
const NO_TIMING: PlanTiming = {
  referenceEtaMs: null,
  stepEstimatedMs: new Map(),
  stepRemainingMs: new Map(),
};

type RowContext = {
  readonly paused: boolean;
  readonly runStartedAtMs: number | null;
  readonly nowMs: number;
  readonly timing: PlanTiming;
  readonly m: M;
};

export function taskPlanCardTitle(m: M): string {
  return m(msg`Task coordination`);
}

/** `m:ss`, counting minutes past the hour, like the web card's stopwatch. */
export function stopwatchLabel(elapsedMs: number): string {
  const seconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function activeDurationText(elapsedMs: number, estimatedMs: number | null, m: M): string {
  const elapsed = formatWorkingDurationLabel(elapsedMs, m);
  return estimatedMs !== null && estimatedMs > 0
    ? m(msg`${{ elapsed }} / ~${{ estimate: formatWorkingDurationLabel(estimatedMs, m) }}`)
    : elapsed;
}

function stepRow(step: PlanStep, context: RowContext): TaskPlanStepRow {
  const { paused, runStartedAtMs, nowMs, timing, m } = context;
  const estimatedMs = timing.stepEstimatedMs.get(step.id) ?? step.estimatedDurationMs;
  if (step.stage === "Done") {
    return {
      id: step.id,
      label: step.label,
      rowKind: "done",
      rightText: step.durationMs === null ? TASK_PLAN_DASH : measuredStepTime(step.durationMs, m),
      progressPercent: null,
      durationText: null,
    };
  }
  if (step.stage === "Next") {
    return {
      id: step.id,
      label: step.label,
      rowKind: "next",
      rightText:
        estimatedMs !== null && estimatedMs > 0
          ? m(msg`~${{ time: formatWorkingDurationLabel(estimatedMs, m) }}`)
          : TASK_PLAN_DASH,
      progressPercent: null,
      durationText: null,
    };
  }
  const progressPercent = stepProgressPercent(step);
  if (paused) {
    return {
      id: step.id,
      label: step.label,
      rowKind: "now_paused",
      rightText: phaseLabel("needs_you", m),
      progressPercent,
      durationText:
        step.activeElapsedMs === null && step.durationAnchorAt === null
          ? TASK_PLAN_DASH
          : activeDurationText(step.activeElapsedMs ?? 0, estimatedMs, m),
    };
  }
  const anchorMs = timestampMs(step.durationAnchorAt);
  const elapsedMs =
    runStartedAtMs !== null && anchorMs !== null
      ? Math.max(0, nowMs - anchorMs)
      : (step.activeElapsedMs ?? 0);
  return {
    id: step.id,
    label: step.label,
    rowKind: "now",
    rightText: nowStepLabel(m),
    progressPercent,
    durationText: activeDurationText(elapsedMs, estimatedMs, m),
  };
}

function stepSegment(paused: boolean) {
  return (step: PlanStep): TaskPlanSegment => ({
    id: step.id,
    flexGrow: step.weight > 0 ? step.weight : 1,
    fillPercent: stepProgressPercent(step),
    tone:
      step.stage === "Done" ? "done" : step.stage === "Now" ? (paused ? "waiting" : "now") : "next",
  });
}

function etaText(input: {
  readonly paused: boolean;
  readonly complete: boolean;
  readonly retained: boolean;
  readonly etaMs: number | null;
  readonly m: M;
}): string | null {
  const { m } = input;
  if (input.paused) return m(msg`ETA paused`);
  if (input.retained) return m(msg`Previous turn plan`);
  if (input.complete) return m(msg`No remaining steps`);
  return input.etaMs === null
    ? null
    : m(msg`Reference time remaining: ~${{ time: formatWorkingDurationLabel(input.etaMs, m) }}`);
}

// The localized sentence keeps its word order; only the command itself is set in monospace.
function commandTitle(detail: string, m: M): NonNullable<TaskPlanViewModel["commandTitle"]> {
  const text = formatLiveAction({ kind: "command", detail: COMMAND_SLOT }, m) ?? COMMAND_SLOT;
  const [prefix = "", suffix = ""] = text.split(COMMAND_SLOT);
  return { prefix, command: detail, suffix };
}

// Every catalog leads with the count; one that reorders it falls back to the whole string.
function stripStepsUnitText(stepsText: string | null, countText: string | null): string | null {
  if (stepsText === null || countText === null || !stepsText.startsWith(countText)) return null;
  const unit = stepsText.slice(countText.length).trim();
  return unit.length > 0 ? unit : null;
}

export function buildTaskPlanViewModel(input: {
  readonly snapshot: SessionTaskSnapshot;
  readonly nowMs: number;
  readonly m: M;
}): TaskPlanViewModel {
  const { snapshot, nowMs, m } = input;
  const { plans, activity } = snapshot;
  const { steps } = plans;
  const paused = activity.phase === "needs_you";
  const complete = steps.length > 0 && steps.every((step) => step.stage === "Done");
  const retained = plans.retainedCompletedPlan;
  // A plan an earlier run left behind describes that run alone: its title is how that run ended,
  // never the phase of the newer run the thread is on now.
  const historical = snapshot.historicalPlan;
  const cardRunStatus = snapshot.cardRun?.status ?? null;
  const cardEndedLabel =
    cardRunStatus === "failed"
      ? phaseLabel("error", m)
      : cardRunStatus === "completed"
        ? phaseLabel("done", m)
        : phaseLabel("idle", m);
  const liveLabel = formatLiveAction(activity.liveAction, m);
  const command =
    !historical && !paused && !complete && activity.liveAction?.kind === "command"
      ? activity.liveAction.detail
      : null;
  const titleText = historical
    ? complete
      ? m(msg`All steps complete`)
      : cardEndedLabel
    : paused
      ? phaseLabel("needs_you", m)
      : complete
        ? m(msg`All steps complete`)
        : (liveLabel ?? phaseLabel(activity.phase, m));
  const timing = retained
    ? NO_TIMING
    : estimatePlanTiming({
        steps,
        runStartedAtMs: snapshot.runStartedAtMs,
        nowMs,
        paused,
      });
  const done = steps.filter((step) => step.stage === "Done").length;
  const total = steps.length;
  const countText = total === 0 ? null : `${done}/${total}`;
  const percentValue = complete ? 100 : Math.min(99, Math.max(0, plans.overallPercent));
  // While the run waits on the person the clocks hold where the wait began, then resume on wall time.
  const elapsedMs =
    snapshot.runStartedAtMs === null
      ? snapshot.endedElapsedMs
      : paused && snapshot.pausedAtMs !== null
        ? Math.max(0, snapshot.pausedAtMs - snapshot.runStartedAtMs)
        : Math.max(0, nowMs - snapshot.runStartedAtMs);
  const elapsedClockText = elapsedMs === null ? null : stopwatchLabel(elapsedMs);
  const stripStepsText = countText === null ? null : m(msg`${{ done }}/${{ total }} steps`);
  return {
    cardTitle: taskPlanCardTitle(m),
    collapseLabel: m(msg`Collapse task coordination`),
    expandLabel: m(msg`Open task coordination`),
    titleText,
    stripTitleText: historical ? m(msg`Previous turn plan`) : titleText,
    historicalPlan: historical,
    commandTitle: command === null ? null : commandTitle(command, m),
    statusTone: historical
      ? complete
        ? "success"
        : "neutral"
      : paused
        ? "warning"
        : complete
          ? "success"
          : activity.phase === "working"
            ? "working"
            : "neutral",
    spinning: !historical && !paused && !complete && activity.phase === "working",
    countText,
    countTone: paused ? "warning" : complete ? "success" : "info",
    paused,
    complete,
    todoProvided: plans.todoStatus === "provided",
    retained,
    emptyText:
      plans.todoStatus === "not_provided"
        ? liveLabel !== null
          ? m(msg`Waiting for this run's plan`)
          : m(msg`Todo not provided`)
        : null,
    etaText: etaText({
      paused,
      complete,
      retained,
      etaMs: timing.referenceEtaMs ?? plans.referenceEtaMs,
      m,
    }),
    percentValue,
    percentText: total === 0 ? null : `${percentValue}%`,
    segments: steps.map(stepSegment(paused)),
    steps: steps.map((step) =>
      stepRow(step, { paused, runStartedAtMs: snapshot.runStartedAtMs, nowMs, timing, m }),
    ),
    footerToolsText: m(msg`${{ count: snapshot.toolCount }} tool calls`),
    outputRateText: outputRateText(snapshot, m),
    outputRateValue: snapshot.outputRate?.rate ?? null,
    outputRateEstimated: snapshot.outputRate?.estimated ?? false,
    outputRateStreaming: snapshot.outputRateStreaming ?? false,
    outputRateRunId: snapshot.latestRun?.id ?? null,
    cardOutputRateText: sessionOutputRateText(snapshot.cardOutputRate, m),
    cardOutputRateValue: snapshot.cardOutputRate?.rate ?? null,
    cardOutputRateStreaming: snapshot.cardOutputRateStreaming ?? false,
    cardOutputRateEstimated: snapshot.cardOutputRate?.estimated ?? false,
    cardOutputRateRunId: snapshot.cardRun?.id ?? null,
    outputRateActionLabel: outputRateTitle(m),
    showElapsed: snapshot.hasRunTime,
    elapsedClockText,
    footerElapsedText:
      elapsedClockText === null ? null : m(msg`Elapsed ${{ time: elapsedClockText }}`),
    stripStepsText,
    stripStepsUnitText: stripStepsUnitText(stripStepsText, countText),
    approvalActionText: paused ? m(msg`Handle approval`) : null,
  };
}

export { TASK_PLAN_DASH } from "./timing.ts";
