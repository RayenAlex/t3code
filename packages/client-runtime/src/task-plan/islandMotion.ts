import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { msg, type M } from "gt-i18n";

import {
  isHumanRequest,
  isTerminalRun,
  latestDockRun,
  runRequestScope,
  timestampMs,
} from "./runStructure.ts";
import { formatWorkingDurationLabel } from "../state/workingDuration.ts";
import { derivePlanSnapshot } from "./plans.ts";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  formatOutputRatePercent,
  outputRateBlankText,
  type OutputRateDetails,
} from "./outputRateView.ts";
import { rateHeroBarPercent } from "./outputRateMotion.ts";
import { TASK_PLAN_DASH, measuredStepTime, phaseLabel } from "./timing.ts";
import {
  stopwatchLabel,
  type TaskPlanStatusTone,
  type TaskPlanStepRow,
  type TaskPlanViewModel,
} from "./viewModel.ts";

export type IslandRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const clampUnit = (value: number): number => {
  "worklet";
  return Math.min(1, Math.max(0, value));
};

const lerp = (from: number, to: number, progress: number): number => {
  "worklet";
  return from + (to - from) * progress;
};

export function interpolateIslandRect(
  from: IslandRect,
  to: IslandRect,
  progress: number,
): IslandRect {
  "worklet";
  const t = clampUnit(progress);
  return {
    x: lerp(from.x, to.x, t),
    y: lerp(from.y, to.y, t),
    width: lerp(from.width, to.width, t),
    height: lerp(from.height, to.height, t),
  };
}

export type PlanIslandSheetGeometry = {
  readonly targetRect: IslandRect;
  readonly rect: IslandRect;
  readonly topRadius: number;
  readonly bottomRadius: number;
  readonly islandOpacity: number;
  readonly contentOpacity: number;
  readonly backdropOpacity: number;
  readonly contentInteractive: boolean;
  readonly islandInteractive: boolean;
};

export function planIslandSheetGeometry(input: {
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly safeTop: number;
  readonly islandRect: IslandRect;
  readonly progress: number;
}): PlanIslandSheetGeometry {
  "worklet";
  const progress = clampUnit(input.progress);
  const sheetTop = Math.min(
    Math.max(Math.round(input.windowHeight * 0.085), input.safeTop + 4),
    Math.max(0, input.windowHeight * 0.4),
  );
  const targetRect: IslandRect = {
    x: 0,
    y: sheetTop,
    width: Math.max(0, input.windowWidth),
    height: Math.max(0, input.windowHeight - sheetTop),
  };
  return {
    targetRect,
    rect: interpolateIslandRect(input.islandRect, targetRect, progress),
    topRadius: lerp(28, 34, progress),
    bottomRadius: lerp(28, 0, progress),
    islandOpacity: progress <= 0.002 ? 1 : clampUnit(1 - progress * 3.6),
    contentOpacity: clampUnit((progress - 0.22) / 0.68),
    backdropOpacity: clampUnit(progress * 1.2),
    contentInteractive: progress > 0.7,
    islandInteractive: progress < 0.2,
  };
}

export type IslandSheetTransform = {
  readonly scale: number;
  readonly translateY: number;
  readonly topRadius: number;
  readonly bottomRadius: number;
  readonly islandOpacity: number;
  readonly contentOpacity: number;
  readonly backdropOpacity: number;
  readonly contentInteractive: boolean;
  readonly islandInteractive: boolean;
  readonly visible: boolean;
};

/**
 * Pure transform-based sheet morph (same math as island-c-motion.html):
 * scales and translates the resting sheet without re-laying out its children every frame.
 * `islandCenterOffsetY` is the island's center Y minus the resting sheet's center Y.
 */
export function planIslandSheetTransform(input: {
  readonly islandCenterOffsetY: number;
  readonly progress: number;
}): IslandSheetTransform {
  "worklet";
  const u = clampUnit(input.progress);
  const scale = lerp(0.66, 1, u);
  const translateY = lerp(input.islandCenterOffsetY, 0, u);
  return {
    scale,
    translateY,
    topRadius: lerp(28, 34, u),
    bottomRadius: lerp(28, 0, u),
    islandOpacity: u <= 0.002 ? 1 : clampUnit(1 - u * 3.6),
    contentOpacity: clampUnit((u - 0.22) / 0.68),
    backdropOpacity: clampUnit(u * 1.2) * (u > 0.002 ? 1 : 0),
    contentInteractive: u > 0.7,
    islandInteractive: u < 0.2,
    visible: u > 0.002,
  };
}

export type RateMorphTransform = {
  readonly fromScaleX: number;
  readonly fromScaleY: number;
  readonly fromTranslateX: number;
  readonly fromTranslateY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly translateX: number;
  readonly translateY: number;
};

/**
 * Center-based GPU affine transform from `dstRect` (fixed resting layout) back to `srcRect`.
 * At progress 0 it maps dstRect onto srcRect; at progress 1 it is identity (translate 0, scale 1).
 */
export function planRateMorphTransform(input: {
  readonly srcRect: IslandRect;
  readonly dstRect: IslandRect;
  readonly progress: number;
}): RateMorphTransform {
  "worklet";
  const progress = clampUnit(input.progress);
  const srcX = Number.isFinite(input.srcRect.x) ? input.srcRect.x : 0;
  const srcY = Number.isFinite(input.srcRect.y) ? input.srcRect.y : 0;
  const srcW = Number.isFinite(input.srcRect.width) ? Math.max(0, input.srcRect.width) : 0;
  const srcH = Number.isFinite(input.srcRect.height) ? Math.max(0, input.srcRect.height) : 0;
  const dstX = Number.isFinite(input.dstRect.x) ? input.dstRect.x : 0;
  const dstY = Number.isFinite(input.dstRect.y) ? input.dstRect.y : 0;
  const dstW = Number.isFinite(input.dstRect.width) ? Math.max(0, input.dstRect.width) : 0;
  const dstH = Number.isFinite(input.dstRect.height) ? Math.max(0, input.dstRect.height) : 0;
  const fromScaleX = Math.max(0.05, srcW / Math.max(1, dstW));
  const fromScaleY = Math.max(0.05, srcH / Math.max(1, dstH));
  const fromTranslateX = srcX + srcW / 2 - (dstX + dstW / 2);
  const fromTranslateY = srcY + srcH / 2 - (dstY + dstH / 2);
  return {
    fromScaleX,
    fromScaleY,
    fromTranslateX,
    fromTranslateY,
    scaleX: lerp(fromScaleX, 1, progress),
    scaleY: lerp(fromScaleY, 1, progress),
    translateX: lerp(fromTranslateX, 0, progress),
    translateY: lerp(fromTranslateY, 0, progress),
  };
}

export type RateMorphGeometry = {
  readonly srcRect: IslandRect;
  readonly dstRect: IslandRect;
  readonly rect: IslandRect;
  readonly translateX: number;
  readonly translateY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly radius: number;
  readonly tintOpacity: number;
  readonly glassOpacity: number;
  readonly innerOpacity: number;
  readonly innerTranslateY: number;
  readonly planContentOpacity: number;
  readonly planContentScale: number;
  readonly dockOpacity: number;
  readonly dockTranslateY: number;
  readonly dockInteractive: boolean;
  readonly surfaceVisible: boolean;
  readonly surfaceInteractive: boolean;
};

export const RATE_DOCK_SIDE_MARGIN = 16;
/** Resting distance from the sheet bottom to both the dock and the expanded rate card's bottom edge. */
export const RATE_DOCK_BOTTOM_REST = 20;

/**
 * Rate-detail morph in the sheet's local coordinate space so both the source dock button and
 * the expanded card share exact left/right margins and the bottom safe-area resting line.
 */
export function planRateMorphGeometry(input: {
  readonly sheetWidth: number;
  readonly sheetHeight: number;
  /** Distance from the sheet's bottom edge to the dock button's bottom edge. */
  readonly dockBottomInset: number;
  /** Distance from the sheet's top edge to the navigation bar's bottom. */
  readonly navHeight: number;
  readonly dockButtonRect: IslandRect | null;
  /** Measured dial-card top in sheet-local coordinates. */
  readonly anchorTop?: number | null;
  readonly progress: number;
}): RateMorphGeometry {
  "worklet";
  const progress = clampUnit(input.progress);
  const fallbackHeight = 44;
  const width = Math.max(0, input.sheetWidth);
  const height = Math.max(0, input.sheetHeight);
  const srcRect: IslandRect =
    input.dockButtonRect !== null &&
    input.dockButtonRect.width > 0 &&
    input.dockButtonRect.height > 0
      ? input.dockButtonRect
      : {
          x: Math.max(RATE_DOCK_SIDE_MARGIN, width - RATE_DOCK_SIDE_MARGIN - 150),
          y: Math.max(0, height - input.dockBottomInset - fallbackHeight),
          width: 150,
          height: fallbackHeight,
        };
  const marginX = RATE_DOCK_SIDE_MARGIN;
  // Never let dstTop or the 120px minimum push the card past the visible sheet bottom / dock line.
  const bottomLimit = Math.min(height, Math.max(0, height - Math.max(0, input.dockBottomInset)));
  const preferredMinHeight = Math.min(120, bottomLimit);
  const minTop = Math.min(bottomLimit, Math.max(0, input.navHeight) + 8);
  const maxTop = Math.max(minTop, bottomLimit - preferredMinHeight);
  const wantedTop =
    input.anchorTop !== undefined && input.anchorTop !== null && input.anchorTop > 0
      ? Math.max(minTop, input.anchorTop)
      : minTop + 44;
  const dstTop = Math.min(maxTop, wantedTop);
  const dstHeight = Math.max(preferredMinHeight, bottomLimit - dstTop);
  const dstRect: IslandRect = {
    x: marginX,
    y: dstTop,
    width: Math.max(0, width - marginX * 2),
    height: Math.min(bottomLimit - dstTop, dstHeight),
  };
  const dockOpacity = clampUnit(1 - progress * 1.5);
  const transform = planRateMorphTransform({ srcRect, dstRect, progress });
  return {
    srcRect,
    dstRect,
    rect: interpolateIslandRect(srcRect, dstRect, progress),
    translateX: transform.translateX,
    translateY: transform.translateY,
    scaleX: transform.scaleX,
    scaleY: transform.scaleY,
    radius: lerp(22, 28, progress),
    tintOpacity: clampUnit(1 - progress * 2.2),
    glassOpacity: clampUnit(progress * 1.6),
    innerOpacity: clampUnit((progress - 0.45) / 0.55),
    innerTranslateY: (1 - progress) * 14,
    planContentOpacity: 1 - 0.88 * progress,
    planContentScale: 1 - 0.03 * progress,
    dockOpacity,
    dockTranslateY: (1 - dockOpacity) * 14,
    dockInteractive: progress < 0.2 && dockOpacity > 0.5,
    surfaceVisible: progress > 0.001,
    surfaceInteractive: progress > 0.85,
  };
}

export type ApprovalDropGeometry = {
  readonly dropPx: number;
  readonly maxDropPx: number;
  readonly pullHandleVisible: boolean;
  readonly backdropOpacity: number;
};

export const APPROVAL_PULL_HANDLE_HEIGHT = 48;

/**
 * Sheet drop for approval reveal. `sheetTop` and `revealBelowY` MUST share one coordinate space
 * (pass sheet-local coordinates in both callers); the returned `dropPx` is a pure translation.
 */
export function planApprovalDropGeometry(input: {
  /** Resting top of the sheet in the visible host's local coordinate space. */
  readonly sheetTop: number;
  /** Visible height of the host (excluding keyboard/safe bottom obstruction). */
  readonly windowHeight: number;
  readonly safeBottom: number;
  /** Approval card's bottom edge in the SAME host-local coordinate space as `sheetTop`. */
  readonly revealBelowY: number | null;
  readonly progress: number;
  readonly openProgress: number;
}): ApprovalDropGeometry {
  "worklet";
  const progress = clampUnit(input.progress);
  const floorBottom = Math.max(input.safeBottom, 8) + APPROVAL_PULL_HANDLE_HEIGHT + 8;
  const lowestSheetTop = Math.max(input.sheetTop, input.windowHeight - floorBottom);
  const maxDrop = Math.max(
    0,
    Math.min(
      lowestSheetTop - input.sheetTop,
      input.windowHeight - input.sheetTop - APPROVAL_PULL_HANDLE_HEIGHT,
    ),
  );
  const minDrop = Math.min(140, maxDrop);
  const preferredDrop =
    input.revealBelowY !== null && input.revealBelowY > input.sheetTop
      ? Math.max(minDrop, input.revealBelowY + 8 - input.sheetTop)
      : Math.min(maxDrop, Math.round(maxDrop * 0.78));
  const targetDrop = Math.min(maxDrop, preferredDrop);
  const dropPx = targetDrop * progress;
  return {
    dropPx,
    maxDropPx: targetDrop,
    pullHandleVisible: input.openProgress > 0.95 && progress > 0.5 && targetDrop > 100,
    backdropOpacity: clampUnit(input.openProgress) * (1 - clampUnit(progress)),
  };
}

export function selectCurrentRunApproval<T extends { readonly requestId: string }>(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly approvals: ReadonlyArray<T>;
}): T | null {
  const run = latestDockRun(input.projection);
  if (run === null || isTerminalRun(run) || input.approvals.length === 0) return null;
  // Mirrors deriveRunLiveliness' needs_you ownership so the plan's paused state and the revealed
  // approval card can never disagree (user_input and non-human requests stay on their own surfaces).
  const ownsRequest = runRequestScope({ projection: input.projection, run });
  const ownedIds = new Set<string>();
  for (const request of input.projection.runtimeRequests ?? []) {
    if (
      request.status === "pending" &&
      request.kind !== "user_input" &&
      isHumanRequest(request) &&
      ownsRequest(request)
    ) {
      ownedIds.add(request.id);
    }
  }
  if (ownedIds.size === 0) return null;
  for (const approval of input.approvals) {
    if (ownedIds.has(String(approval.requestId))) return approval;
  }
  return null;
}

/**
 * Merged intervals of the given run's own human waits that overlap [startMs, endMs]. Requests from
 * older runs, other nodes or provider turns are excluded via runRequestScope, so one run's stale
 * approval never deducts time from a newer run.
 */
function runHumanWaitIntervals(
  projection: OrchestrationV2ThreadProjection,
  run: Pick<
    OrchestrationV2Run,
    "id" | "rootNodeId" | "workStartedAt" | "startedAt" | "requestedAt"
  >,
  startMs: number,
  endMs: number,
): Array<readonly [number, number]> {
  if (endMs <= startMs) return [];
  const ownsRequest = runRequestScope({ projection, run, startedAtMs: startMs });
  const raw: Array<[number, number]> = [];
  for (const request of projection.runtimeRequests ?? []) {
    if (!isHumanRequest(request) || !ownsRequest(request)) continue;
    const from = timestampMs(request.createdAt);
    const to = timestampMs(request.resolvedAt) ?? (request.status === "pending" ? endMs : null);
    if (from === null || to === null || to <= from) continue;
    const a = Math.max(startMs, from);
    const b = Math.min(endMs, to);
    if (b > a) raw.push([a, b]);
  }
  raw.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const interval of raw) {
    const last = merged[merged.length - 1];
    if (last && interval[0] <= last[1]) {
      if (interval[1] > last[1]) merged[merged.length - 1] = [last[0], interval[1]];
    } else {
      merged.push([interval[0], interval[1]]);
    }
  }
  return merged;
}

function subtractWaits(
  wallMs: number,
  intervals: ReadonlyArray<readonly [number, number]>,
): number {
  let waited = 0;
  for (const [a, b] of intervals) waited += Math.max(0, b - a);
  return Math.max(0, wallMs - waited);
}

/**
 * Plan C's execution stopwatch: freezes at the pending human request and RESUMES from that frozen
 * second after approval instead of adding the human's wait onto wall time.
 */
export function islandRunActiveElapsedMs(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "rootNodeId" | "workStartedAt" | "startedAt" | "requestedAt" | "completedAt" | "status"
  > | null;
  readonly nowMs: number;
  readonly pausedAtMs: number | null;
}): number | null {
  if (input.run === null) return null;
  const startMs = timestampMs(input.run.workStartedAt ?? input.run.startedAt);
  if (startMs === null) return null;
  const run = input.run as OrchestrationV2Run;
  const endMs =
    input.pausedAtMs !== null
      ? input.pausedAtMs
      : isTerminalRun(run)
        ? (timestampMs(run.completedAt) ?? input.nowMs)
        : input.nowMs;
  const intervals = runHumanWaitIntervals(input.projection, run, startMs, endMs);
  return subtractWaits(Math.max(0, endMs - startMs), intervals);
}

function formatIslandStepDuration(text: string | null, activeMs: number, m: M): string {
  const formatted = formatWorkingDurationLabel(activeMs, m);
  if (text === null || text === TASK_PLAN_DASH) return formatted;
  const slash = text.indexOf(" / ~");
  return slash >= 0 ? `${formatted}${text.slice(slash)}` : formatted;
}

/**
 * Plan C's ViewModel: keeps every field of buildTaskPlanViewModel (retained/historical semantics,
 * step states, rates) and replaces elapsed + running step duration with approval-wait-free execution
 * time. Only affects Plan C's island & sheet; other surfaces keep their existing clock contract.
 */
export function buildIslandPlanViewModel(input: {
  readonly base: TaskPlanViewModel;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly nowMs: number;
  readonly pausedAtMs: number | null;
  readonly m: M;
}): TaskPlanViewModel {
  const { base, projection, nowMs, pausedAtMs, m } = input;
  const runId = base.cardOutputRateRunId ?? base.outputRateRunId;
  const cardRun =
    (runId !== null ? (projection.runs ?? []).find((candidate) => candidate.id === runId) : null) ??
    latestDockRun(projection);
  if (cardRun === null) return base;
  const pausedAt = base.paused && !isTerminalRun(cardRun) ? pausedAtMs : null;
  const activeElapsed = islandRunActiveElapsedMs({
    projection,
    run: cardRun,
    nowMs,
    pausedAtMs: pausedAt,
  });
  if (activeElapsed === null) return base;
  const elapsedClockText = stopwatchLabel(activeElapsed);
  const plan = derivePlanSnapshot(projection, pausedAt ?? nowMs, {
    retainCompletedPlan: true,
    excludeRecordedWaits: true,
  });
  const planById = new Map(
    plan.todoRunOrdinal === cardRun.ordinal ? plan.steps.map((step) => [step.id, step]) : [],
  );
  const steps = base.steps.map((row) => {
    const step = planById.get(row.id);
    if (step === undefined) return row;
    if (row.rowKind === "done" && step.durationMs !== null) {
      return { ...row, rightText: measuredStepTime(step.durationMs, m) };
    }
    if (step.activeElapsedMs === null || (row.rowKind !== "now" && row.rowKind !== "now_paused")) {
      return row;
    }
    return {
      ...row,
      durationText: formatIslandStepDuration(row.durationText, step.activeElapsedMs, m),
    };
  });

  return {
    ...base,
    elapsedClockText,
    footerElapsedText:
      base.footerElapsedText === null ? null : m(msg`Elapsed ${{ time: elapsedClockText }}`),
    steps,
  };
}

export function islandActiveStepLabel(model: TaskPlanViewModel): string {
  if (model.complete || model.historicalPlan || model.retained || !model.todoProvided) {
    return model.stripTitleText;
  }
  const active = model.steps.find(
    (step) => step.rowKind === "now" || step.rowKind === "now_paused",
  );
  return active?.label ?? model.stripTitleText;
}

export function islandRingColorHex(model: TaskPlanViewModel): string {
  switch (model.statusTone) {
    case "warning":
      return "#f59e0b";
    case "success":
      return "#22c55e";
    case "working":
      return "#2563eb";
    case "neutral":
      return "#8e8e93";
  }
}

export function nextCheckDrawProgress(previous: boolean, done: boolean): number {
  if (!done) return 0;
  return previous ? 1 : 0;
}

export type IslandOverlayLayer = "island" | "rate" | "plan" | "approval";

export type IslandOverlayState = {
  readonly sheetOpen: boolean;
  readonly rateOpen: boolean;
  readonly approvalRevealOpen: boolean;
  /** The exact run whose rate details are open (never implicitly another run's rate). */
  readonly rateRunId?: RunId | null;
  /** The exact approval request revealed by the sheet; back/resolve logic keys off this. */
  readonly approvalRequestId?: string | null;
};

export const ISLAND_OVERLAY_CLOSED: IslandOverlayState = {
  sheetOpen: false,
  rateOpen: false,
  approvalRevealOpen: false,
  rateRunId: null,
  approvalRequestId: null,
};

/** Opens the Plan C sheet from the island; `rateRunId` binds rate details to the tapped run. */
export function openIslandOverlay(
  target: "plan" | "rate" | "approval",
  options?: {
    readonly rateRunId?: RunId | null;
    readonly approvalRequestId?: string | null;
  },
): IslandOverlayState {
  return {
    sheetOpen: true,
    rateOpen: target === "rate",
    approvalRevealOpen: target === "approval",
    rateRunId: target === "rate" ? (options?.rateRunId ?? null) : null,
    approvalRequestId: target === "approval" ? (options?.approvalRequestId ?? null) : null,
  };
}

/**
 * One step of the back / close stack. Returns the next state and whether the gesture was consumed:
 * rate details -> plan, approval reveal -> plan, plan -> glass island (state kept), island -> pop.
 */
export function stepIslandOverlayBack(state: IslandOverlayState): {
  readonly next: IslandOverlayState;
  readonly handled: boolean;
} {
  if (state.rateOpen) {
    return { next: { ...state, rateOpen: false, rateRunId: null }, handled: true };
  }
  if (state.approvalRevealOpen) {
    return {
      next: { ...state, approvalRevealOpen: false, approvalRequestId: null },
      handled: true,
    };
  }
  if (state.sheetOpen) {
    return { next: ISLAND_OVERLAY_CLOSED, handled: true };
  }
  return { next: state, handled: false };
}

/**
 * Reconciles overlay state with live projection/approval facts. Callers must write `next` back into
 * their state whenever it differs so a resolved or replaced approval request actually clears
 * `approvalRevealOpen` (never just visually hiding it, which would eat a later Back press or auto-open
 * the next approval request).
 */
export function reconcileIslandOverlay(
  state: IslandOverlayState,
  facts: {
    readonly sheetAvailable: boolean;
    readonly paused: boolean;
    readonly approvalRequestId: string | null;
    readonly rateRunId: RunId | null;
  },
): IslandOverlayState {
  if (!facts.sheetAvailable) return ISLAND_OVERLAY_CLOSED;
  let next = state;
  if (
    next.approvalRevealOpen &&
    (!facts.paused ||
      facts.approvalRequestId === null ||
      next.approvalRequestId == null ||
      next.approvalRequestId !== facts.approvalRequestId)
  ) {
    next = { ...next, approvalRevealOpen: false, approvalRequestId: null };
  }
  if (next.rateOpen && next.rateRunId == null && facts.rateRunId !== null) {
    next = { ...next, rateRunId: facts.rateRunId };
  }
  return next;
}

export type DockRateTarget = {
  readonly text: string;
  readonly runId: RunId | null;
  readonly opensRate: boolean;
};

/**
 * Dock rate button contract: it belongs to the plan's card run (`cardOutputRateRunId`) and NEVER
 * borrows another run's `outputRateText` / `outputRateRunId` when this run has no rate sample yet.
 * The island's own rate pill is separate and passes `model.outputRateRunId` (the rate it shows).
 */
export function dockRateTarget(model: TaskPlanViewModel, _m?: M): DockRateTarget {
  const hasSample = model.cardOutputRateText !== null;
  const dash = TASK_PLAN_DASH;
  return {
    text: hasSample ? model.cardOutputRateText! : dash,
    runId: model.cardOutputRateRunId,
    opensRate: model.cardOutputRateRunId !== null,
  };
}

/** The run id a rate detail surface must render for the overlay state (never another run's rate). */
export function islandOverlayRateRunId(state: IslandOverlayState): RunId | null {
  return state.rateOpen ? (state.rateRunId ?? null) : null;
}

export function topIslandOverlayLayer(state: IslandOverlayState): IslandOverlayLayer {
  if (!state.sheetOpen) return "island";
  if (state.rateOpen) return "rate";
  if (state.approvalRevealOpen) return "approval";
  return "plan";
}

export type IslandStepPresentation = {
  readonly labelTone: "done" | "active" | "warning" | "next";
  readonly labelBold: boolean;
  readonly rightTone: "muted" | "active" | "warning";
  readonly barVisible: boolean;
  readonly barPercent: number;
  readonly barTone: "working" | "warning";
  readonly durationText: string | null;
  readonly doneFill: boolean;
  readonly checkVisible: boolean;
  readonly connectorFilled: boolean;
};

export function islandStepPresentation(
  row: TaskPlanStepRow,
  options: { readonly isLast: boolean },
): IslandStepPresentation {
  const done = row.rowKind === "done";
  const paused = row.rowKind === "now_paused";
  const active = row.rowKind === "now" || paused;
  return {
    labelTone: done ? "done" : paused ? "warning" : active ? "active" : "next",
    labelBold: active,
    rightTone: done || row.rowKind === "next" ? "muted" : paused ? "warning" : "active",
    barVisible: active && row.progressPercent !== null,
    barPercent: row.progressPercent === null ? 0 : Math.min(100, Math.max(0, row.progressPercent)),
    barTone: paused ? "warning" : "working",
    durationText: active ? row.durationText : null,
    doneFill: done,
    checkVisible: done,
    connectorFilled: done && !options.isLast,
  };
}

export type IslandHeroPresentation = {
  readonly ringColorHex: string;
  readonly ringInnerText: string;
  readonly badgeLabel: string;
  readonly badgeTone: TaskPlanStatusTone;
  readonly etaText: string | null;
  readonly subtitleText: string | null;
  readonly showRateAction: boolean;
};

export function islandProgressGlyph(model: TaskPlanViewModel): string {
  if (model.paused || model.statusTone === "warning") return "Ⅱ";
  if (model.complete && !model.historicalPlan) return "✓";
  return `${Math.round(model.percentValue)}`;
}

function islandInnerGlyph(_tone: TaskPlanStatusTone, model: TaskPlanViewModel): string {
  return islandProgressGlyph(model);
}

export function islandHeroPresentation(model: TaskPlanViewModel, m: M): IslandHeroPresentation {
  const badgeLabel = model.historicalPlan
    ? model.stripTitleText
    : model.paused
      ? phaseLabel("needs_you", m)
      : model.complete
        ? phaseLabel("done", m)
        : model.statusTone === "working"
          ? phaseLabel("working", m)
          : model.titleText;
  return {
    ringColorHex: islandRingColorHex(model),
    ringInnerText: islandInnerGlyph(model.statusTone, model),
    badgeLabel,
    badgeTone: model.statusTone,
    etaText: model.etaText,
    subtitleText: model.countText,
    showRateAction:
      model.statusTone !== "warning" &&
      !model.historicalPlan &&
      !model.complete &&
      model.outputRateText !== null,
  };
}

export type IslandBarView = {
  readonly title: string;
  readonly rateTargetRunId: RunId | null;
  readonly metaText: string;
  readonly metaTone: "muted" | "warning" | "success";
  readonly ratePillText: string | null;
  readonly dockButtonText: string;
  readonly dockButtonAction: "rate" | "approval";
  readonly dockButtonTone: "working" | "warning";
  readonly toolsAndClockText: string;
  readonly showRatePillOnIsland: boolean;
};

export function islandBarView(input: {
  readonly model: TaskPlanViewModel;
  readonly m: M;
}): IslandBarView {
  const { model, m } = input;
  const title = islandActiveStepLabel(model);
  const clock = model.elapsedClockText;
  const count = model.countText;
  const metaParts = [
    ...(count !== null ? [count] : []),
    model.titleText,
    ...(clock !== null ? [clock] : []),
  ];
  const metaTone = model.paused
    ? "warning"
    : model.complete && !model.historicalPlan
      ? "success"
      : "muted";
  const dockApproval = model.paused && model.approvalActionText !== null;
  const dockRate = dockRateTarget(model, m);
  const toolsAndClockText =
    clock === null ? model.footerToolsText : `${model.footerToolsText} · ${clock}`;
  return {
    title,
    rateTargetRunId: dockRate.runId,
    metaText: metaParts.join(" · "),
    metaTone,
    ratePillText: model.outputRateText ?? TASK_PLAN_DASH,
    dockButtonText: dockApproval ? model.approvalActionText! : dockRate.text,
    dockButtonAction: dockApproval ? "approval" : "rate",
    dockButtonTone: dockApproval ? "warning" : "working",
    toolsAndClockText,
    showRatePillOnIsland: model.statusTone === "working",
  };
}

export type RateDetailMetricRow = { readonly label: string; readonly value: string };

export type RateDetailContent = {
  readonly heroTitle: string;
  readonly heroValue: string;
  readonly heroNumericRate: number | null;
  readonly heroEstimated: boolean;
  readonly heroUnit: string | null;
  readonly heroLive: boolean;
  readonly heroStreaming: boolean;
  readonly heroCaption: string;
  readonly heroBarPercent: number | null;
  readonly turnAvgTitle: string;
  readonly turnAvgValue: string;
  readonly turnAvgCaption: string;
  readonly latestTitle: string;
  readonly latestValue: string;
  readonly latestCaption: string;
  readonly usageRows: ReadonlyArray<RateDetailMetricRow>;
  readonly contextTitle: string | null;
  readonly contextValue: string | null;
  readonly contextPercent: number | null;
  readonly contextPercentText: string | null;
  readonly explanation: string;
};

export function rateDetailContent(input: {
  readonly details: OutputRateDetails;
  readonly m: M;
}): RateDetailContent {
  const { details } = input;
  const blank = (value: string | null): string => outputRateBlankText(value ?? details.missingText);
  const modelOutput = details.modelOutput;
  const heroValue = modelOutput?.text ?? blank(null);
  const numericRate = modelOutput?.value ?? null;
  const usedPercent = details.context?.usedPercent;
  const contextPercent = usedPercent == null ? null : Math.min(100, Math.max(0, usedPercent));
  return {
    heroTitle: details.modelOutputTitle,
    heroValue,
    heroNumericRate: numericRate !== null && Number.isFinite(numericRate) ? numericRate : null,
    heroEstimated: modelOutput?.estimated ?? false,
    heroUnit: modelOutput === null ? null : (splitRateHeroText(heroValue).unit ?? "tok/s"),
    heroLive: details.isLive === true,
    heroStreaming: details.isStreaming === true,
    heroCaption: details.modelOutputCaption,
    heroBarPercent: rateHeroBarPercent(numericRate),
    turnAvgTitle: details.turnAvgTitle,
    turnAvgValue: details.turnAvg?.text ?? blank(null),
    turnAvgCaption: details.turnAvgCaption,
    latestTitle: details.latestResponseTitle,
    latestValue: details.latestResponseText ?? blank(null),
    latestCaption: details.missingText ?? "",
    usageRows: [
      { label: details.tokensTitle, value: blank(details.tokensText) },
      { label: details.cacheTitle, value: blank(details.cacheText) },
    ],
    contextTitle: details.context === null ? null : details.contextTitle,
    contextValue: details.context?.text ?? null,
    contextPercent,
    contextPercentText:
      contextPercent === null ? null : formatOutputRatePercent(contextPercent / 100),
    explanation: details.explanation,
  };
}

export function sheetHeaderSubtitle(model: TaskPlanViewModel, _m: M): string | null {
  const parts = [
    ...(model.countText !== null ? [model.countText] : []),
    ...(model.elapsedClockText !== null ? [model.elapsedClockText] : []),
  ];
  return parts.length === 0 ? null : parts.join(" · ");
}

/** Time in ms after a rate change finishes before re-tapping the rate pill or dock button. */
export const APPROVAL_CARD_RESOLVE_MS = 560;

/** Whether a self-drawing check animation may start (only newly completed while motion is allowed). */
export function shouldAnimateStepCheck(input: {
  readonly wasDone: boolean;
  readonly done: boolean;
  readonly reduceMotion: boolean;
}): boolean {
  return input.done && !input.wasDone && !input.reduceMotion;
}

/** Cubic bezier evaluation matching Apple's `easeOut`-style timing in the prototype. */
export function cubicBezierEasing(x1: number, y1: number, x2: number, y2: number) {
  "worklet";
  return (t: number): number => {
    "worklet";
    const x = Math.min(1, Math.max(0, t));
    let lo = 0;
    let hi = 1;
    let guess = x;
    for (let i = 0; i < 18; i++) {
      const cx =
        3 * x1 * (1 - guess) * (1 - guess) * guess +
        3 * x2 * (1 - guess) * guess * guess +
        guess * guess * guess;
      if (Math.abs(cx - x) < 1e-4) break;
      if (cx < x) lo = guess;
      else hi = guess;
      guess = (lo + hi) / 2;
    }
    return (
      3 * y1 * (1 - guess) * (1 - guess) * guess +
      3 * y2 * (1 - guess) * guess * guess +
      guess * guess * guess
    );
  };
}

/** Splits `~183.6 tok/s` into its numeric hero text and unit suffix for the large rate readout. */
export function splitRateHeroText(text: string): {
  readonly number: string;
  readonly unit: string | null;
} {
  const idx = text.indexOf(" tok/s");
  if (idx < 0) return { number: text, unit: null };
  return { number: text.slice(0, idx), unit: text.slice(idx + 1) };
}

export type TextRollPair = {
  readonly fromText: string;
  readonly toText: string;
  readonly changed: boolean;
};

/**
 * Local text roll pair (like the prototype's setRoll): when text changes, the outgoing text rolls up
 * and the incoming text rolls in from below; while unchanged it renders a single static line.
 */
export function nextTextRoll(previous: string | null, next: string): TextRollPair {
  return {
    fromText: previous !== null && previous !== next ? previous : next,
    toText: next,
    changed: previous !== null && previous !== next,
  };
}

/** Per-step right-label roll pair when a step's status label changes (e.g. 进行中 -> 需要你). */
export function islandStepRightRoll(
  previousRightText: string | null,
  row: TaskPlanStepRow,
): TextRollPair {
  return nextTextRoll(previousRightText, row.rightText);
}
