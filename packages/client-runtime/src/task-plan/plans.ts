import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ThreadStructure, ThreadStructureTurnItem } from "../state/models.ts";
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import type { PlanSnapshot, PlanStep } from "./types.ts";
import { classifyCommandRole, isCompletedVerifySuccess, isVerifyFailure } from "./activity.ts";
import {
  collectRunTimingIntervals,
  intervalUnionMs,
  isTerminalRun,
  latestDockRun,
  subtractIntervals,
  timestampMs,
  type TimeInterval,
} from "./runStructure.ts";

type PlanTodoScope = "current" | "retained" | "none";

type StepArchetype = "explore" | "implement" | "verify" | "general";

type RawTodoStep = {
  readonly id: string;
  readonly label: string;
  readonly stage: "Done" | "Now" | "Next";
  readonly durationMs: number | null;
  readonly durationAnchorAt: string | null;
  readonly explicitProgress: number | null;
};

type TimedStepRecord = {
  startedAtMs: number | null;
  startedAtOrdinal: number;
  completedAtOrdinal: number | null;
  durationMs: number | null;
  explicitProgress: number | null;
};

const UPDATE_STEPS_TOOL_NAMES = new Set(["update_steps", "run update_steps"]);

const LEADING_EXPLORE_STEP =
  /^(?:定位|查找|搜索|检索|读取|查看|浏览|清点|确认|检查状态|(?:locate|find|search|grep|read|inspect|scan|list|browse)\b)/iu;
const LIGHT_SYNC_STEP =
  /(?:文案|国际化|翻译|文档|注释|提交|推送|清理|\b(?:i18n|translations?|copy|docs|documentation|readme|changelog|commit|push|cleanup)\b)/iu;
const VERIFY_STEP =
  /(?:测试|验证|校验|联调|回归|编译|构建|验收|类型检查|\b(?:tests?|testing|checks?|checking|verify|verification|validate|validation|typecheck|lint|compile|build|prove|e2e)\b)/iu;
const IMPLEMENT_STEP =
  /(?:实现|开发|重构|编写|修改|改造|修复|集成|迁移|重写|新增|添加|补齐|优化|\b(?:implement|develop|refactor|rewrite|write|edit|modify|fix|patch|integrate|migrate|add|wire|optimize)\b)/iu;

const READ_ONLY_DYNAMIC_TOOL =
  /^(?:read|view|cat|grep|rg|glob|find|search|list|inspect|status|get_|list_|read_|t3_.*_(?:read|list|status|search)|preview_(?:status|snapshot))\b/iu;

const MIN_SINGLE_STEP_UNIT_MS = 5_000;
const MAX_SINGLE_STEP_UNIT_MS = 180_000;

const STEP_PROGRESS_TUNING = {
  subagent: {
    base: 10,
    span: 72,
    runningWeight: 0.22,
    postSynthesisBonus: 6,
    min: 12,
    max: 88,
  },
  implement: {
    runningWeight: 0.45,
    reasoningCap: 0.6,
    reasoningDoneWeight: 0.3,
    reasoningRunningWeight: 0.25,
    replyOnlyPercent: 8,
    readOnly: { ceiling: 32, halfSaturation: 1.6, min: 6, max: 32 },
    verifyFailed: { running: 68, editedAfterFail: 56, idle: 44 },
    verified: { single: 84, multi: 88 },
    verifyRunning: 76,
    prep: { ceiling: 24, halfSaturation: 1.5, floor: 20 },
    edit: { ceiling: 50, halfSaturation: 1.15, min: 36, max: 74 },
  },
  verify: {
    runningWeight: 0.45,
    reasoningCap: 0.5,
    reasoningDoneWeight: 0.25,
    reasoningRunningWeight: 0.2,
    verifyFailed: { running: 66, editedAfterFail: 52, idle: 35 },
    verifyPassed: { running: 80, single: 72, multi: 88 },
    verifyRunning: 36,
    prep: { ceiling: 24, halfSaturation: 1.4, min: 6, max: 24 },
  },
  default: {
    runningWeight: 0.45,
    editWeight: 1.5,
    verifyPassWeight: 1.6,
    reasoningCap: 0.7,
    reasoningDoneWeight: 0.35,
    reasoningRunningWeight: 0.25,
    replyWeight: 0.25,
    verifyFailed: { editedAfterFail: 54, idle: 42 },
    verified: 84,
    curve: { ceiling: 82, halfSaturation: 2, min: 8, max: 80 },
  },
} as const;

function clampPercent(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function saturatingCurve(units: number, ceiling: number, halfSaturation: number): number {
  return (ceiling * units) / (units + halfSaturation);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function classifyTodoStep(label: string): {
  readonly archetype: StepArchetype;
  readonly weight: number;
} {
  const text = label.trim();
  if (LEADING_EXPLORE_STEP.test(text)) {
    return { archetype: "explore", weight: 0.7 };
  }
  const hasImplement = IMPLEMENT_STEP.test(text);
  const hasVerify = VERIFY_STEP.test(text);
  if (!hasImplement && !hasVerify && LIGHT_SYNC_STEP.test(text)) {
    return { archetype: "explore", weight: 0.75 };
  }
  if (hasImplement && hasVerify) {
    return { archetype: "implement", weight: 1.65 };
  }
  if (hasVerify) {
    return { archetype: "verify", weight: 1.2 };
  }
  if (hasImplement) {
    return { archetype: "implement", weight: 1.55 };
  }
  return { archetype: "general", weight: 1 };
}

function isUpdateStepsItem(item: ThreadStructureTurnItem): boolean {
  if (item.type !== "dynamic_tool" || item.toolNonExecutionKind) return false;
  const toolName = item.toolName?.trim().toLowerCase();
  const title = item.title?.trim().toLowerCase();
  return (
    (toolName !== undefined && UPDATE_STEPS_TOOL_NAMES.has(toolName)) ||
    (title !== undefined && UPDATE_STEPS_TOOL_NAMES.has(title))
  );
}

function parseExplicitProgress(raw: Record<string, unknown>): number | null {
  const candidate = raw.progress ?? raw.percent ?? raw.progressPercent;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) return null;
  return Math.min(100, Math.max(0, candidate));
}

function parseUpdateSteps(item: ThreadStructureTurnItem): readonly RawTodoStep[] | null {
  if (
    item.type !== "dynamic_tool" ||
    !isUpdateStepsItem(item) ||
    !isRecord(item.input) ||
    !Array.isArray(item.input.steps)
  ) {
    return null;
  }
  const steps: RawTodoStep[] = [];
  for (const [index, raw] of item.input.steps.entries()) {
    if (!isRecord(raw)) continue;
    const rawTitle =
      typeof raw.title === "string"
        ? raw.title.trim()
        : typeof raw.text === "string"
          ? raw.text.trim()
          : "";
    if (rawTitle.length === 0) continue;
    const rawStatus = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "pending";
    const stage =
      rawStatus === "done" || rawStatus === "completed" || rawStatus === "skipped"
        ? ("Done" as const)
        : rawStatus === "in_progress" || rawStatus === "running"
          ? ("Now" as const)
          : ("Next" as const);
    steps.push({
      id: `${item.id}#${index}`,
      label: rawTitle,
      stage,
      durationMs: null,
      durationAnchorAt: null,
      explicitProgress: parseExplicitProgress(raw),
    });
  }
  return steps.length > 0 ? steps : null;
}

function mapArtifactSteps(
  steps: Extract<OrchestrationV2PlanArtifact, { kind: "todo_list" }>["steps"],
): readonly RawTodoStep[] {
  return steps.map((step) => ({
    id: step.id,
    label: step.text,
    stage:
      step.status === "completed"
        ? ("Done" as const)
        : step.status === "running"
          ? ("Now" as const)
          : ("Next" as const),
    durationMs: step.durationMs ?? null,
    durationAnchorAt: step.durationAnchorAt ?? null,
    explicitProgress: null,
  }));
}

function deriveActiveStepProgress(input: {
  readonly archetype: StepArchetype;
  readonly items: readonly ThreadStructureTurnItem[];
  readonly explicitProgress?: number | null;
}): number {
  const { archetype, items, explicitProgress = null } = input;
  if (explicitProgress !== null) {
    return clampPercent(explicitProgress, 0, 99);
  }

  let subagentsTotal = 0;
  let subagentsDone = 0;
  let subagentsRunning = 0;
  let reasoningRunning = false;
  let reasoningDone = 0;
  let readsRunning = 0;
  let readsDone = 0;
  let editsRunning = 0;
  let editsDone = 0;
  let lastEditOrdinal = -Infinity;
  let verifyRunning = 0;
  let verifyPassedCount = 0;
  let lastVerifyOrdinal = -Infinity;
  let lastVerifyPassed = false;
  let lastVerifyFailed = false;
  let replyActive = false;
  let replyDone = false;

  for (const item of items) {
    if (
      item.type === "todo_list" ||
      item.type === "user_message" ||
      item.toolNonExecutionKind ||
      isUpdateStepsItem(item) ||
      (item.type === "command_execution" && item.monitor === true)
    ) {
      continue;
    }
    const isRunning =
      item.status === "pending" || item.status === "running" || item.status === "waiting";
    const isDone = item.status === "completed";

    switch (item.type) {
      case "subagent": {
        subagentsTotal += 1;
        if (isDone) subagentsDone += 1;
        else if (isRunning) subagentsRunning += 1;
        break;
      }
      case "reasoning": {
        if (item.streaming || item.status === "running") reasoningRunning = true;
        else if (isDone) reasoningDone += 1;
        break;
      }
      case "assistant_message": {
        if (item.streaming || item.status === "running") replyActive = true;
        else if (isDone) replyDone = true;
        break;
      }
      case "file_search":
      case "web_search": {
        if (isDone) readsDone += 1;
        else if (isRunning) readsRunning += 1;
        break;
      }
      case "file_change": {
        if (isDone) {
          editsDone += 1;
          lastEditOrdinal = Math.max(lastEditOrdinal, item.ordinal);
        } else if (isRunning) {
          editsRunning += 1;
          lastEditOrdinal = Math.max(lastEditOrdinal, item.ordinal);
        }
        break;
      }
      case "dynamic_tool": {
        const name = (item.toolName ?? item.title ?? "").trim();
        const isRead = READ_ONLY_DYNAMIC_TOOL.test(name);
        if (isRead) {
          if (isDone) readsDone += 1;
          else if (isRunning) readsRunning += 1;
        } else {
          if (isDone) {
            editsDone += 1;
            lastEditOrdinal = Math.max(lastEditOrdinal, item.ordinal);
          } else if (isRunning) {
            editsRunning += 1;
          }
        }
        break;
      }
      case "command_execution": {
        const role = classifyCommandRole(item.input);
        if (role === "verify") {
          if (isRunning) {
            verifyRunning += 1;
          } else if (isCompletedVerifySuccess(item)) {
            verifyPassedCount += 1;
            if (item.ordinal >= lastVerifyOrdinal) {
              lastVerifyOrdinal = item.ordinal;
              lastVerifyPassed = true;
              lastVerifyFailed = false;
            }
          } else if (isVerifyFailure(item) && item.ordinal >= lastVerifyOrdinal) {
            lastVerifyOrdinal = item.ordinal;
            lastVerifyPassed = false;
            lastVerifyFailed = true;
          }
        } else if (role === "read") {
          if (isDone) readsDone += 1;
          else if (isRunning) readsRunning += 1;
        } else {
          if (isDone) {
            editsDone += 1;
            lastEditOrdinal = Math.max(lastEditOrdinal, item.ordinal);
          } else if (isRunning) {
            editsRunning += 1;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const verifiedCurrentEdits = lastVerifyPassed && lastVerifyOrdinal > lastEditOrdinal;

  if (subagentsTotal > 0) {
    const cfg = STEP_PROGRESS_TUNING.subagent;
    const completedShare = subagentsDone / subagentsTotal;
    const runningShare = (subagentsRunning / subagentsTotal) * cfg.runningWeight;
    const postSynthesis =
      subagentsDone === subagentsTotal && (editsDone > 0 || verifiedCurrentEdits)
        ? cfg.postSynthesisBonus
        : 0;
    return clampPercent(
      cfg.base + (completedShare + runningShare) * cfg.span + postSynthesis,
      cfg.min,
      cfg.max,
    );
  }

  if (archetype === "implement") {
    const cfg = STEP_PROGRESS_TUNING.implement;
    const readUnits =
      readsDone +
      readsRunning * cfg.runningWeight +
      Math.min(
        cfg.reasoningCap,
        reasoningDone * cfg.reasoningDoneWeight +
          (reasoningRunning ? cfg.reasoningRunningWeight : 0),
      );
    if (editsDone === 0 && editsRunning === 0 && verifyPassedCount === 0 && verifyRunning === 0) {
      if (readUnits <= 0) return replyActive || replyDone ? cfg.replyOnlyPercent : 0;
      return clampPercent(
        saturatingCurve(readUnits, cfg.readOnly.ceiling, cfg.readOnly.halfSaturation),
        cfg.readOnly.min,
        cfg.readOnly.max,
      );
    }
    if (lastVerifyFailed) {
      if (verifyRunning > 0) return cfg.verifyFailed.running;
      return lastEditOrdinal > lastVerifyOrdinal
        ? cfg.verifyFailed.editedAfterFail
        : cfg.verifyFailed.idle;
    }
    if (verifiedCurrentEdits) {
      return verifyPassedCount >= 2 ? cfg.verified.multi : cfg.verified.single;
    }
    if (verifyRunning > 0) {
      return cfg.verifyRunning;
    }
    const prepCredit = Math.min(
      cfg.prep.ceiling,
      saturatingCurve(readUnits, cfg.prep.ceiling, cfg.prep.halfSaturation),
    );
    const editUnits = editsDone + editsRunning * cfg.runningWeight;
    const editCredit = saturatingCurve(editUnits, cfg.edit.ceiling, cfg.edit.halfSaturation);
    return clampPercent(
      Math.max(cfg.prep.floor, prepCredit) + editCredit,
      cfg.edit.min,
      cfg.edit.max,
    );
  }

  if (archetype === "verify") {
    const cfg = STEP_PROGRESS_TUNING.verify;
    if (lastVerifyFailed) {
      if (verifyRunning > 0) return cfg.verifyFailed.running;
      return lastEditOrdinal > lastVerifyOrdinal
        ? cfg.verifyFailed.editedAfterFail
        : cfg.verifyFailed.idle;
    }
    if (verifyPassedCount > 0) {
      if (verifyRunning > 0) return cfg.verifyPassed.running;
      return verifyPassedCount >= 2 ? cfg.verifyPassed.multi : cfg.verifyPassed.single;
    }
    if (verifyRunning > 0) {
      return cfg.verifyRunning;
    }
    const prepUnits =
      readsDone +
      editsDone +
      (readsRunning + editsRunning) * cfg.runningWeight +
      Math.min(
        cfg.reasoningCap,
        reasoningDone * cfg.reasoningDoneWeight +
          (reasoningRunning ? cfg.reasoningRunningWeight : 0),
      );
    if (prepUnits <= 0) return 0;
    return clampPercent(
      saturatingCurve(prepUnits, cfg.prep.ceiling, cfg.prep.halfSaturation),
      cfg.prep.min,
      cfg.prep.max,
    );
  }

  const cfg = STEP_PROGRESS_TUNING.default;
  if (lastVerifyFailed && verifyRunning === 0) {
    return lastEditOrdinal > lastVerifyOrdinal
      ? cfg.verifyFailed.editedAfterFail
      : cfg.verifyFailed.idle;
  }
  if (verifiedCurrentEdits) {
    return cfg.verified;
  }
  const units =
    readsDone +
    editsDone * cfg.editWeight +
    verifyPassedCount * cfg.verifyPassWeight +
    (readsRunning + editsRunning + verifyRunning) * cfg.runningWeight +
    Math.min(
      cfg.reasoningCap,
      reasoningDone * cfg.reasoningDoneWeight + (reasoningRunning ? cfg.reasoningRunningWeight : 0),
    ) +
    (replyActive || replyDone ? cfg.replyWeight : 0);
  if (units <= 0) return 0;
  return clampPercent(
    saturatingCurve(units, cfg.curve.ceiling, cfg.curve.halfSaturation),
    cfg.curve.min,
    cfg.curve.max,
  );
}

function computePlanProgress(input: {
  readonly steps: readonly {
    readonly id: string;
    readonly stage: "Done" | "Now" | "Next";
    readonly progressPercent?: number;
    readonly weight?: number;
  }[];
}): {
  readonly overallPercent: number;
  readonly stepPercents: ReadonlyMap<string, number>;
} {
  const { steps } = input;
  const stepPercents = new Map<string, number>();
  if (steps.length === 0) return { overallPercent: 0, stepPercents };

  let totalWeight = 0;
  let completedWeight = 0;
  let doneCount = 0;

  for (const step of steps) {
    const weight = step.weight !== undefined && step.weight > 0 ? step.weight : 1;
    totalWeight += weight;
    if (step.stage === "Done") {
      doneCount += 1;
      stepPercents.set(step.id, 100);
      completedWeight += weight;
    } else if (step.stage === "Now") {
      const pct = clampPercent(step.progressPercent ?? 0, 0, 99);
      stepPercents.set(step.id, pct);
      completedWeight += weight * (pct / 100);
    } else {
      stepPercents.set(step.id, 0);
    }
  }

  const overallPercent =
    doneCount === steps.length
      ? 100
      : totalWeight <= 0
        ? 0
        : Math.min(99, Math.round((100 * completedWeight) / totalWeight));
  return { overallPercent, stepPercents };
}

export function estimatePlanTiming(input: {
  readonly steps: readonly {
    readonly id: string;
    readonly stage: "Done" | "Now" | "Next";
    readonly weight?: number;
    readonly progressPercent?: number;
    readonly durationMs: number | null;
    readonly durationAnchorAt: string | null;
    readonly activeElapsedMs?: number | null;
  }[];
  readonly runStartedAtMs: number | null;
  readonly nowMs: number | null;
  readonly paused?: boolean;
}): {
  readonly referenceEtaMs: number | null;
  readonly stepEstimatedMs: ReadonlyMap<string, number>;
  readonly stepRemainingMs: ReadonlyMap<string, number>;
} {
  const { steps, runStartedAtMs, nowMs, paused = false } = input;
  const stepEstimatedMs = new Map<string, number>();
  const stepRemainingMs = new Map<string, number>();
  if (steps.length === 0) {
    return { referenceEtaMs: null, stepEstimatedMs, stepRemainingMs };
  }
  if (steps.every((step) => step.stage === "Done")) {
    return { referenceEtaMs: 0, stepEstimatedMs, stepRemainingMs };
  }

  const doneUnits: number[] = [];
  let doneDurationSum = 0;
  let doneWeightSum = 0;
  for (const step of steps) {
    if (step.stage !== "Done" || step.durationMs == null || step.durationMs <= 0) continue;
    const weight = step.weight !== undefined && step.weight > 0 ? step.weight : 1;
    doneDurationSum += step.durationMs;
    doneWeightSum += weight;
    doneUnits.push(step.durationMs / weight);
  }

  let doneUnitMs: number | null = null;
  if (doneUnits.length >= 3 && doneWeightSum > 0) {
    const sorted = [...doneUnits].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    doneUnitMs = 0.6 * (doneDurationSum / doneWeightSum) + 0.4 * median;
  } else if (doneUnits.length > 0 && doneWeightSum > 0) {
    doneUnitMs = doneDurationSum / doneWeightSum;
  }

  const activeDetails: Array<{
    readonly id: string;
    readonly weight: number;
    readonly elapsedMs: number;
    readonly progress: number;
  }> = [];
  let liveDurationSum = 0;
  let liveWeightSum = 0;

  for (const step of steps) {
    if (step.stage !== "Now") continue;
    const weight = step.weight !== undefined && step.weight > 0 ? step.weight : 1;
    const anchorMs = timestampMs(step.durationAnchorAt) ?? runStartedAtMs;
    const elapsedMs = paused
      ? Math.max(0, step.activeElapsedMs ?? 0)
      : nowMs !== null && anchorMs !== null
        ? Math.max(0, nowMs - anchorMs)
        : Math.max(0, step.activeElapsedMs ?? 0);
    const progress = Math.min(0.92, Math.max(0, (step.progressPercent ?? 0) / 100));
    activeDetails.push({ id: step.id, weight, elapsedMs, progress });

    const minLiveElapsedMs = doneUnitMs === null ? 4_000 : 3_000;
    if (progress >= 0.25 && elapsedMs >= minLiveElapsedMs) {
      liveDurationSum += elapsedMs;
      liveWeightSum += weight * progress;
    } else if (doneUnitMs !== null && elapsedMs > doneUnitMs * weight) {
      liveDurationSum += elapsedMs;
      liveWeightSum += weight * Math.max(progress, 0.6);
    }
  }

  const totalCalibratedWeight = doneWeightSum + liveWeightSum;
  if (doneUnitMs === null && liveWeightSum <= 0) {
    return { referenceEtaMs: null, stepEstimatedMs, stepRemainingMs };
  }

  const rawUnitPaceMs =
    ((doneUnitMs !== null ? doneUnitMs * doneWeightSum : 0) + liveDurationSum) /
    totalCalibratedWeight;
  const unitPaceMs =
    doneUnitMs === null
      ? Math.min(MAX_SINGLE_STEP_UNIT_MS, Math.max(MIN_SINGLE_STEP_UNIT_MS, rawUnitPaceMs))
      : rawUnitPaceMs;

  let maxActiveRemaining = 0;
  for (const active of activeDetails) {
    const baselineTotal = unitPaceMs * active.weight;
    let remaining: number;
    if (active.elapsedMs <= 0 && active.progress <= 0) {
      remaining = baselineTotal;
    } else if (active.progress <= 0) {
      remaining = Math.max(
        baselineTotal - active.elapsedMs,
        baselineTotal * 0.25,
        active.elapsedMs * 0.35,
      );
    } else {
      const byProgress = baselineTotal * (1 - active.progress);
      const byBudget = Math.max(0, baselineTotal - active.elapsedMs);
      const blended =
        byProgress < byBudget
          ? 0.7 * byProgress + 0.3 * byBudget
          : 0.45 * byProgress + 0.55 * byBudget;
      const tailFloor = Math.max(
        baselineTotal * (1 - active.progress) * 0.35,
        active.elapsedMs > baselineTotal ? active.elapsedMs * 0.25 : 0,
      );
      remaining = Math.max(blended, tailFloor);
    }
    const roundedRemaining =
      active.elapsedMs <= 0 && active.progress <= 0
        ? Math.round(remaining)
        : Math.max(1_000, Math.round(remaining));
    stepRemainingMs.set(active.id, roundedRemaining);
    stepEstimatedMs.set(active.id, Math.round(active.elapsedMs + roundedRemaining));
    maxActiveRemaining = Math.max(maxActiveRemaining, roundedRemaining);
  }

  let pendingRemaining = 0;
  for (const step of steps) {
    if (step.stage !== "Next") continue;
    const weight = step.weight !== undefined && step.weight > 0 ? step.weight : 1;
    const estimated = Math.max(1_000, Math.round(unitPaceMs * weight));
    stepEstimatedMs.set(step.id, estimated);
    stepRemainingMs.set(step.id, estimated);
    pendingRemaining += estimated;
  }

  return {
    referenceEtaMs: Math.round(maxActiveRemaining + pendingRemaining),
    stepEstimatedMs,
    stepRemainingMs,
  };
}

function activeDurationExcludingWaits(
  startMs: number,
  endMs: number,
  waits: readonly TimeInterval[],
): number {
  if (endMs <= startMs) return 0;
  return intervalUnionMs(subtractIntervals([[startMs, endMs]], waits));
}

function stepKeysForList(steps: readonly RawTodoStep[]): readonly string[] {
  const seen = new Map<string, number>();
  return steps.map((step) => {
    const base = step.label.trim().toLowerCase();
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return `${base}#${count}`;
  });
}

type PlanRun = OrchestrationV2Run;
type ArtifactTodo = {
  readonly ordinal: number;
  readonly steps: readonly RawTodoStep[];
};

type PlanUpdateEvent = {
  readonly ordinal: number;
  readonly atMs: number | null;
  readonly sourceRank: 0 | 1;
  readonly steps: readonly RawTodoStep[];
};

/**
 * `todoRunId: undefined` tracks no Todo artifact, `null` tracks every run's, and an id tracks
 * that run's alone, so the default path never maps the steps of finished runs.
 */
function readPlans(
  projection: ThreadStructure,
  runs: ReadonlyMap<RunId, PlanRun>,
  todoRunId: RunId | null | undefined,
) {
  const artifactTodos = new Map<RunId, ArtifactTodo>();
  let proposed: Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }> | undefined;
  const rank = (plan: OrchestrationV2PlanArtifact | undefined) =>
    plan?.runId == null ? -1 : (runs.get(plan.runId)?.ordinal ?? -1);
  let planSequence = 0;
  for (const plan of projection.plans ?? []) {
    if (
      plan.status === "superseded" ||
      (plan.runId != null && runs.get(plan.runId)?.status === "rolled_back")
    )
      continue;
    if (
      plan.kind === "todo_list" &&
      plan.runId != null &&
      (todoRunId === null || plan.runId === todoRunId)
    ) {
      const sequence = planSequence++;
      const existing = artifactTodos.get(plan.runId);
      if (existing === undefined || sequence >= existing.ordinal) {
        artifactTodos.set(plan.runId, { ordinal: sequence, steps: mapArtifactSteps(plan.steps) });
      }
    }
    if (plan.kind === "proposed_plan" && rank(plan) >= rank(proposed)) proposed = plan;
  }
  return { artifactTodos, proposed };
}

/**
 * Replays one run's Todo events into its steps. `null` when the run carries no plan.
 */
function replayRunPlan(
  projection: ThreadStructure,
  run: PlanRun,
  latestArtifactTodo: ArtifactTodo | undefined,
  nowMs: number | null,
  excludeRecordedWaits: boolean,
): {
  readonly steps: PlanStep[];
  readonly overallPercent: number;
  readonly referenceEtaMs: number | null;
} | null {
  const runStartMs = timestampMs(run.workStartedAt ?? run.startedAt);
  const runItems = (projection.turnItems ?? [])
    .filter((item) => item.runId === run.id)
    .sort((a, b) => a.ordinal - b.ordinal);
  const { waits: humanWaits, hasPendingWait } = collectRunTimingIntervals({
    projection,
    runId: run.id,
    rootNodeId: run.rootNodeId,
    windowStart: null,
    windowEnd: nowMs,
    runStartedAtMs: runStartMs,
  });

  const todoTurnEvents: PlanUpdateEvent[] = [];
  const updateStepEvents: PlanUpdateEvent[] = [];
  for (const item of runItems) {
    if (item.type === "todo_list") {
      todoTurnEvents.push({
        ordinal: item.ordinal,
        atMs: timestampMs(
          item.completedAt ?? ("updatedAt" in item ? item.updatedAt : null) ?? item.startedAt,
        ),
        sourceRank: 1,
        steps: mapArtifactSteps(item.steps),
      });
      continue;
    }
    const parsed = parseUpdateSteps(item);
    if (parsed !== null) {
      updateStepEvents.push({
        ordinal: item.ordinal,
        atMs: timestampMs(
          item.completedAt ?? ("updatedAt" in item ? item.updatedAt : null) ?? item.startedAt,
        ),
        sourceRank: 0,
        steps: parsed,
      });
    }
  }

  const useNativeTodo = latestArtifactTodo !== undefined || todoTurnEvents.length > 0;
  const replayEvents: PlanUpdateEvent[] = useNativeTodo
    ? todoTurnEvents.length === 1 && latestArtifactTodo !== undefined
      ? [
          {
            ordinal: -Infinity,
            atMs: todoTurnEvents[0]!.atMs,
            sourceRank: 1,
            steps: latestArtifactTodo.steps,
          },
        ]
      : todoTurnEvents.length > 0
        ? todoTurnEvents
        : latestArtifactTodo
          ? [{ ordinal: -Infinity, atMs: null, sourceRank: 1, steps: latestArtifactTodo.steps }]
          : []
    : updateStepEvents;

  const timingByKey = new Map<string, TimedStepRecord>();
  let previousUpdateAtMs = runStartMs;
  let firstPlanOrdinal: number | null = null;

  for (const event of replayEvents) {
    if (firstPlanOrdinal === null && Number.isFinite(event.ordinal)) {
      firstPlanOrdinal = event.ordinal;
    }
    const keys = stepKeysForList(event.steps);
    let unanchoredNewlyDone = 0;
    for (const [index, step] of event.steps.entries()) {
      if (step.stage !== "Done") continue;
      const existing = timingByKey.get(keys[index]!);
      if (
        existing?.durationMs == null &&
        step.durationMs == null &&
        existing?.startedAtMs == null
      ) {
        unanchoredNewlyDone += 1;
      }
    }

    for (const [index, step] of event.steps.entries()) {
      const key = keys[index]!;
      let record = timingByKey.get(key);
      if (!record) {
        record = {
          startedAtMs: null,
          startedAtOrdinal: event.ordinal,
          completedAtOrdinal: null,
          durationMs: null,
          explicitProgress: null,
        };
        timingByKey.set(key, record);
      }
      if (step.explicitProgress !== null) {
        record.explicitProgress = step.explicitProgress;
      }
      if (step.stage === "Now") {
        const artifactAnchorMs = timestampMs(step.durationAnchorAt);
        if (record.startedAtMs === null) {
          record.startedAtMs = artifactAnchorMs ?? event.atMs;
          record.startedAtOrdinal =
            firstPlanOrdinal === event.ordinal && !event.steps.some((s) => s.stage === "Done")
              ? -Infinity
              : event.ordinal;
        } else if (artifactAnchorMs !== null && artifactAnchorMs < record.startedAtMs) {
          record.startedAtMs = artifactAnchorMs;
        }
      } else if (step.stage === "Done") {
        if (record.completedAtOrdinal === null && Number.isFinite(event.ordinal)) {
          record.completedAtOrdinal = event.ordinal;
        }
        if (record.durationMs === null) {
          if (step.durationMs != null && step.durationMs > 0) {
            const startMs = timestampMs(step.durationAnchorAt);
            record.durationMs =
              excludeRecordedWaits && startMs !== null
                ? activeDurationExcludingWaits(startMs, startMs + step.durationMs, humanWaits)
                : step.durationMs;
          } else if (
            record.startedAtMs !== null &&
            event.atMs !== null &&
            event.atMs >= record.startedAtMs
          ) {
            record.durationMs = activeDurationExcludingWaits(
              record.startedAtMs,
              event.atMs,
              humanWaits,
            );
          } else if (
            previousUpdateAtMs !== null &&
            event.atMs !== null &&
            event.atMs > previousUpdateAtMs
          ) {
            const spanMs = activeDurationExcludingWaits(previousUpdateAtMs, event.atMs, humanWaits);
            if (spanMs > 0) {
              record.durationMs = Math.round(spanMs / Math.max(1, unanchoredNewlyDone));
            }
          }
        }
      }
    }

    if (event.atMs !== null) {
      previousUpdateAtMs = event.atMs;
    }
  }

  const finalRawSteps = useNativeTodo
    ? (latestArtifactTodo?.steps ?? todoTurnEvents.at(-1)?.steps ?? [])
    : (updateStepEvents.at(-1)?.steps ?? []);

  if (finalRawSteps.length === 0) {
    return null;
  }

  const finalKeys = stepKeysForList(finalRawSteps);
  const nowStepIndices = finalRawSteps.flatMap((step, index) =>
    step.stage === "Now" ? [index] : [],
  );

  const interimSteps = finalRawSteps.map((step, index) => {
    const key = finalKeys[index]!;
    const record = timingByKey.get(key);
    const { archetype, weight } = classifyTodoStep(step.label);

    if (step.stage === "Done") {
      const durationMs = record?.durationMs ?? step.durationMs ?? null;
      return {
        id: step.id,
        label: step.label,
        stage: "Done" as const,
        durationMs,
        durationAnchorAt: null,
        activeElapsedMs: null,
        progressPercent: 100,
        weight,
      };
    }

    if (step.stage === "Now") {
      const rawAnchorMs = record?.startedAtMs ?? timestampMs(step.durationAnchorAt);
      const startedAtOrdinal = record?.startedAtOrdinal ?? -Infinity;
      const hasCompletedPriorStep = finalRawSteps.some((candidate) => candidate.stage === "Done");
      const singleTodoFloorOrdinal =
        hasCompletedPriorStep && todoTurnEvents.length === 1
          ? todoTurnEvents[0]!.ordinal
          : -Infinity;
      const stepItems = runItems.filter((item) => {
        if (Number.isFinite(startedAtOrdinal)) {
          return item.ordinal > startedAtOrdinal;
        }
        if (Number.isFinite(singleTodoFloorOrdinal) && item.ordinal <= singleTodoFloorOrdinal) {
          return false;
        }
        if (rawAnchorMs !== null && hasCompletedPriorStep && replayEvents.length <= 1) {
          const isFinished = item.status === "completed" || item.status === "failed";
          const itemAnchorMs = isFinished
            ? timestampMs(
                ("completedAt" in item ? item.completedAt : null) ??
                  ("updatedAt" in item ? item.updatedAt : null) ??
                  ("startedAt" in item ? item.startedAt : null),
              )
            : timestampMs("startedAt" in item ? item.startedAt : null);
          if (itemAnchorMs !== null && itemAnchorMs < rawAnchorMs) return false;
        }
        return true;
      });

      const scopedItems =
        nowStepIndices.length > 1
          ? (() => {
              const subagents = stepItems.filter((item) => item.type === "subagent");
              const slot = nowStepIndices.indexOf(index);
              const assigned = subagents[slot];
              return subagents.length >= nowStepIndices.length && assigned !== undefined
                ? [assigned]
                : stepItems;
            })()
          : stepItems;

      const progressPercent = deriveActiveStepProgress({
        archetype,
        items: scopedItems,
        explicitProgress: record?.explicitProgress ?? step.explicitProgress,
      });

      let activeElapsedMs: number | null = null;
      let durationAnchorAt =
        step.durationAnchorAt ??
        (rawAnchorMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(rawAnchorMs)));

      if (rawAnchorMs !== null && nowMs !== null && nowMs >= rawAnchorMs) {
        activeElapsedMs = activeDurationExcludingWaits(rawAnchorMs, nowMs, humanWaits);
        const resolvedWaitMs = Math.max(0, nowMs - rawAnchorMs - activeElapsedMs);
        if (resolvedWaitMs > 0 && !hasPendingWait) {
          durationAnchorAt = DateTime.formatIso(DateTime.makeUnsafe(rawAnchorMs + resolvedWaitMs));
        }
      }

      return {
        id: step.id,
        label: step.label,
        stage: "Now" as const,
        durationMs: null,
        durationAnchorAt,
        activeElapsedMs,
        progressPercent,
        weight,
      };
    }

    return {
      id: step.id,
      label: step.label,
      stage: "Next" as const,
      durationMs: null,
      durationAnchorAt: null,
      activeElapsedMs: null,
      progressPercent: 0,
      weight,
    };
  });

  const { overallPercent } = computePlanProgress({ steps: interimSteps });
  const { referenceEtaMs, stepEstimatedMs } = estimatePlanTiming({
    steps: interimSteps,
    runStartedAtMs: runStartMs,
    nowMs,
    paused: hasPendingWait,
  });

  const steps: PlanStep[] = interimSteps.map((step) => ({
    ...step,
    estimatedDurationMs: stepEstimatedMs.get(step.id) ?? null,
  }));

  return { steps, overallPercent, referenceEtaMs };
}

// A retained plan is a record of a finished run: nothing in it is still running.
function freezeRetainedStep(step: PlanStep): PlanStep {
  if (step.stage === "Done") return step;
  return {
    id: step.id,
    label: step.label,
    stage: "Next",
    durationMs: null,
    durationAnchorAt: null,
    activeElapsedMs: null,
    progressPercent: 0,
    weight: step.weight,
    estimatedDurationMs: null,
  };
}

function retainFinishedPlan(
  projection: ThreadStructure,
  artifactTodos: ReadonlyMap<RunId, ArtifactTodo>,
  nowMs: number | null,
  excludeRecordedWaits: boolean,
): { readonly runOrdinal: number; readonly steps: PlanStep[] } | null {
  const finished = (projection.runs ?? [])
    .filter((run) => run.status !== "rolled_back")
    .sort((a, b) => b.ordinal - a.ordinal);
  for (const run of finished) {
    const plan = replayRunPlan(
      projection,
      run,
      artifactTodos.get(run.id),
      nowMs,
      excludeRecordedWaits,
    );
    if (plan === null) continue;
    return { runOrdinal: run.ordinal, steps: plan.steps.map(freezeRetainedStep) };
  }
  return null;
}

export function derivePlanSnapshot(
  projection: ThreadStructure,
  nowMs: number | null = null,
  options: { readonly retainCompletedPlan?: boolean; readonly excludeRecordedWaits?: boolean } = {},
): PlanSnapshot & {
  readonly todoScope: PlanTodoScope;
  readonly todoRunOrdinal: number | null;
  readonly retainedCompletedPlan: boolean;
} {
  const runs = new Map((projection.runs ?? []).map((run) => [run.id, run]));
  const currentRun = latestDockRun(projection);
  const liveRun = currentRun && !isTerminalRun(currentRun) ? currentRun : null;
  const retain = options.retainCompletedPlan === true;
  const excludeRecordedWaits = options.excludeRecordedWaits === true;
  const { artifactTodos, proposed } = readPlans(
    projection,
    runs,
    retain ? null : (liveRun?.id ?? undefined),
  );
  const proposedPlan = proposed
    ? { id: proposed.id, status: proposed.status, markdown: proposed.markdown }
    : null;

  if (liveRun === null) {
    if (retain) {
      const retained = retainFinishedPlan(projection, artifactTodos, nowMs, excludeRecordedWaits);
      if (retained !== null) {
        const { overallPercent } = computePlanProgress({ steps: retained.steps });
        return {
          todoStatus: "provided",
          todoScope: "retained",
          todoRunOrdinal: retained.runOrdinal,
          steps: retained.steps,
          overallPercent,
          referenceEtaMs: null,
          proposedPlan,
          retainedCompletedPlan: true,
        };
      }
    }
    return {
      todoStatus: "not_provided",
      todoScope: "none",
      todoRunOrdinal: null,
      steps: [] as PlanStep[],
      overallPercent: 0,
      referenceEtaMs: null,
      proposedPlan,
      retainedCompletedPlan: false,
    };
  }

  const plan = replayRunPlan(
    projection,
    liveRun,
    artifactTodos.get(liveRun.id),
    nowMs,
    excludeRecordedWaits,
  );
  if (plan === null) {
    return {
      todoStatus: "not_provided",
      todoScope: "none",
      todoRunOrdinal: null,
      steps: [] as PlanStep[],
      overallPercent: 0,
      referenceEtaMs: null,
      proposedPlan,
      retainedCompletedPlan: false,
    };
  }

  return {
    todoStatus: "provided",
    todoScope: "current",
    todoRunOrdinal: liveRun.ordinal,
    steps: plan.steps,
    overallPercent: plan.overallPercent,
    referenceEtaMs: plan.referenceEtaMs,
    proposedPlan,
    retainedCompletedPlan: false,
  };
}
