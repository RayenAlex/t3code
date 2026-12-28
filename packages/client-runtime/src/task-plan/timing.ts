import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, type M } from "gt-i18n";

import { toServerClock } from "../clock.ts";
import { formatWorkingDurationLabel } from "../state/workingDuration.ts";

/** Stands in for a value a sample never reported; an en dash, which the copy lint allows. */
export const TASK_PLAN_DASH = "–";

import type { LiveActivityAction } from "./activity.ts";
import { estimatePlanTiming } from "./plans.ts";
import type { ActivitySnapshot, PlanStep } from "./types.ts";

export function stepProgressPercent(step: PlanStep): number {
  if (step.stage === "Done") return 100;
  return step.stage === "Now" ? Math.min(99, Math.max(0, step.progressPercent)) : 0;
}

export function measuredStepTime(elapsedMs: number, m: M): string {
  return elapsedMs > 0 && elapsedMs < 1000
    ? m(msg`${{ count: Math.round(elapsedMs / 100) / 10 }}s`)
    : formatWorkingDurationLabel(elapsedMs, m);
}

export function phaseLabel(phase: ActivitySnapshot["phase"], m: M): string {
  switch (phase) {
    case "needs_you":
      return m(msg({ context: "task plan" })`Needs you`);
    case "error":
      return m(msg({ context: "task plan" })`Error`);
    case "stuck":
      return m(msg({ context: "task plan" })`Stuck`);
    case "working":
      return m(msg({ context: "task plan" })`Working`);
    case "background":
      return m(msg({ context: "task plan" })`Background`);
    case "done":
      return m(msg({ context: "task plan" })`Done`);
    case "idle":
      return m(msg({ context: "task plan" })`Idle`);
  }
}

export function nowStepLabel(m: M): string {
  return m(msg({ context: "task plan" })`Now`);
}

export function formatLiveAction(action: LiveActivityAction | null, m: M): string | null {
  if (action === null) return null;
  switch (action.kind) {
    case "needs_you":
      return phaseLabel("needs_you", m);
    case "queued":
      return m(msg({ context: "task plan" })`Queued`);
    case "starting":
      return m(msg({ context: "task plan" })`Starting`);
    case "thinking":
      return m(msg({ context: "task plan" })`Thinking`);
    case "replying":
      return m(msg({ context: "task plan" })`Writing reply`);
    case "command":
      return action.detail
        ? m(msg({ context: "task plan" })`Running ${{ detail: action.detail }}`)
        : m(msg({ context: "task plan" })`Running command`);
    case "file_change":
      return action.detail
        ? m(msg({ context: "task plan" })`Editing ${{ detail: action.detail }}`)
        : m(msg({ context: "task plan" })`Editing file`);
    case "search":
      return action.detail
        ? m(msg({ context: "task plan" })`Searching ${{ detail: action.detail }}`)
        : m(msg({ context: "task plan" })`Searching`);
    case "tool":
      return action.detail
        ? m(msg({ context: "task plan" })`Using ${{ detail: action.detail }}`)
        : m(msg({ context: "task plan" })`Running tool`);
    case "subagent":
      return action.detail
        ? m(msg({ context: "task plan" })`Subagent: ${{ detail: action.detail }}`)
        : m(msg({ context: "task plan" })`Running subagent`);
  }
}

export type PlanTiming = ReturnType<typeof estimatePlanTiming>;
export type ReadPlanTiming = (nowMs: number) => {
  readonly serverNowMs: number;
  readonly timing: PlanTiming;
};

export function createPlanTimingReader(input: {
  readonly steps: readonly PlanStep[];
  readonly runStartedAtMs: number | null;
  readonly paused: boolean;
  readonly environmentId: EnvironmentId | undefined;
  /** An app passes its own re-export of the estimator, so a test that mocks that module still sees the calls. */
  readonly estimate?: typeof estimatePlanTiming;
}): ReadPlanTiming {
  const estimate = input.estimate ?? estimatePlanTiming;
  let cachedBucket = -1;
  let cachedResult: ReturnType<ReadPlanTiming> | null = null;
  return (nowMs: number) => {
    const bucket = Math.floor(nowMs / 1000);
    if (cachedResult !== null && cachedBucket === bucket) {
      return cachedResult;
    }
    const serverNowMs =
      input.environmentId === undefined ? nowMs : toServerClock(input.environmentId, nowMs);
    cachedBucket = bucket;
    cachedResult = {
      serverNowMs,
      timing: estimate({
        steps: input.steps,
        runStartedAtMs: input.runStartedAtMs,
        nowMs: serverNowMs,
        paused: input.paused,
      }),
    };
    return cachedResult;
  };
}
