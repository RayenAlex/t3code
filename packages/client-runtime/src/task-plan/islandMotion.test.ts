import {
  MessageId,
  NodeId,
  PlanId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { m } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { v2Now, v2Projection } from "../state/orchestrationV2TestFixtures.ts";
import {
  ISLAND_OVERLAY_CLOSED,
  islandBarView,
  dockRateTarget,
  reconcileIslandOverlay,
  shouldAnimateStepCheck,
  nextTextRoll,
  nextCheckDrawProgress,
  islandProgressGlyph,
  buildIslandPlanViewModel,
  islandHeroPresentation,
  planIslandSheetTransform,
  islandRingColorHex,
  sheetHeaderSubtitle,
  islandStepPresentation,
  openIslandOverlay,
  planApprovalDropGeometry,
  planIslandSheetGeometry,
  planRateMorphGeometry,
  planRateMorphTransform,
  selectCurrentRunApproval,
  stepIslandOverlayBack,
  topIslandOverlayLayer,
  splitRateHeroText,
  cubicBezierEasing,
} from "./islandMotion.ts";
import { buildOutputRateDetails, outputRateBlankText } from "./outputRateView.ts";
import {
  deriveRunStreamingState,
  deriveSessionRunOutputRate,
  deriveSessionTaskSnapshot,
} from "./sessionSnapshot.ts";
import { buildTaskPlanViewModel } from "./viewModel.ts";
import type { TaskPlanStepRow } from "./viewModel.ts";
import { rateDetailContent } from "./islandMotion.ts";

const BASE_MS = DateTime.toEpochMillis(v2Now);
const at = (seconds: number) => DateTime.makeUnsafe(BASE_MS + seconds * 1000);
const NODE = NodeId.make("root");

function run(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  return {
    id: RunId.make("run-current"),
    threadId: v2Projection.thread.id,
    ordinal: 2,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: ProviderThreadId.make("pt-current"),
    rootNodeId: NODE,
    userMessageId: MessageId.make("msg-current"),
    activeAttemptId: RunAttemptId.make("attempt-current"),
    status: "running",
    requestedAt: at(100),
    startedAt: at(100),
    workStartedAt: at(100),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function request(
  id: string,
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NODE,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: at(120),
    resolvedAt: null,
    ...overrides,
  };
}

function projectionWith(
  runs: readonly OrchestrationV2Run[],
  requests: readonly OrchestrationV2RuntimeRequest[],
): OrchestrationV2ThreadProjection {
  return { ...v2Projection, runs: [...runs], runtimeRequests: [...requests] };
}

it("interpolates the island rect into a full-width sheet and reverses back cleanly", () => {
  const islandRect = { x: 14, y: 690, width: 365, height: 154 };
  const closed = planIslandSheetGeometry({
    windowWidth: 393,
    windowHeight: 852,
    safeTop: 59,
    islandRect,
    progress: 0,
  });
  expect(closed.rect).toEqual(islandRect);
  expect(closed.islandOpacity).toBe(1);
  expect(closed.contentOpacity).toBe(0);
  expect(closed.contentInteractive).toBe(false);
  expect(closed.islandInteractive).toBe(true);

  const open = planIslandSheetGeometry({
    windowWidth: 393,
    windowHeight: 852,
    safeTop: 59,
    islandRect,
    progress: 1,
  });
  expect(open.targetRect.x).toBe(0);
  expect(open.targetRect.width).toBe(393);
  expect(open.targetRect.y).toBeGreaterThanOrEqual(59);
  expect(open.rect).toEqual(open.targetRect);
  expect(open.bottomRadius).toBe(0);
  expect(open.contentInteractive).toBe(true);
});

it("keeps the rate surface symmetric side to side and aligned to the dock bottom line", () => {
  const geometry = planRateMorphGeometry({
    sheetWidth: 393,
    sheetHeight: 780,
    dockBottomInset: 40,
    navHeight: 54,
    dockButtonRect: { x: 228, y: 696, width: 142, height: 44 },
    anchorTop: 88,
    progress: 1,
  });
  expect(geometry.rect.x).toBe(16);
  expect(393 - (geometry.rect.x + geometry.rect.width)).toBe(16);
  expect(780 - (geometry.rect.y + geometry.rect.height)).toBe(40);
  expect(geometry.rect.y + geometry.rect.height).toBe(696 + 44);
  expect(geometry.surfaceVisible).toBe(true);
  expect(geometry.surfaceInteractive).toBe(true);
  expect(geometry.dockInteractive).toBe(false);

  const closed = planRateMorphGeometry({
    sheetWidth: 393,
    sheetHeight: 780,
    dockBottomInset: 40,
    navHeight: 54,
    dockButtonRect: { x: 228, y: 696, width: 142, height: 44 },
    anchorTop: 88,
    progress: 0,
  });
  expect(closed.surfaceVisible).toBe(false);
  expect(closed.dockInteractive).toBe(true);
});

it("computes center-based composite transforms from dstRect that map back onto srcRect at p=0", () => {
  const srcRect = { x: 210, y: 650, width: 144, height: 44 };
  const dstRect = { x: 16, y: 86, width: 361, height: 654 };
  const at0 = planRateMorphTransform({ srcRect, dstRect, progress: 0 });
  const at05 = planRateMorphTransform({ srcRect, dstRect, progress: 0.5 });
  const at1 = planRateMorphTransform({ srcRect, dstRect, progress: 1 });

  const mappedRect = (t: {
    translateX: number;
    translateY: number;
    scaleX: number;
    scaleY: number;
  }) => ({
    x: dstRect.x + t.translateX + (dstRect.width - dstRect.width * t.scaleX) / 2,
    y: dstRect.y + t.translateY + (dstRect.height - dstRect.height * t.scaleY) / 2,
    width: dstRect.width * t.scaleX,
    height: dstRect.height * t.scaleY,
  });

  const r0 = mappedRect(at0);
  expect(r0.x).toBeCloseTo(srcRect.x, 8);
  expect(r0.y).toBeCloseTo(srcRect.y, 8);
  expect(r0.width).toBeCloseTo(srcRect.width, 8);
  expect(r0.height).toBeCloseTo(srcRect.height, 8);

  expect(at05.translateX).toBeCloseTo(at0.translateX * 0.5, 8);
  expect(at05.translateY).toBeCloseTo(at0.translateY * 0.5, 8);
  expect(at05.scaleX).toBeCloseTo((at0.scaleX + 1) / 2, 8);
  expect(at05.scaleY).toBeCloseTo((at0.scaleY + 1) / 2, 8);
  expect(Math.abs(at0.translateX)).toBeGreaterThan(Math.abs(at05.translateX));
  expect(Math.abs(at05.translateX)).toBeGreaterThan(Math.abs(at1.translateX));
  expect(Math.abs(at0.scaleX - 1)).toBeGreaterThan(Math.abs(at05.scaleX - 1));
  expect(Math.abs(at05.scaleX - 1)).toBeGreaterThan(Math.abs(at1.scaleX - 1));

  expect(at1).toMatchObject({
    translateX: 0,
    translateY: 0,
    scaleX: 1,
    scaleY: 1,
  });
  expect(at1.fromScaleX).toBeCloseTo(at0.scaleX, 8);
  expect(at1.fromTranslateX).toBeCloseTo(at0.translateX, 8);

  for (const progress of [0, 0.5, 1]) {
    const geo = planRateMorphGeometry({
      sheetWidth: 393,
      sheetHeight: 780,
      dockBottomInset: 40,
      navHeight: 86,
      anchorTop: 86,
      dockButtonRect: srcRect,
      progress,
    });
    const tr = planRateMorphTransform({ srcRect: geo.srcRect, dstRect: geo.dstRect, progress });
    expect(geo.translateX).toBe(tr.translateX);
    expect(geo.translateY).toBe(tr.translateY);
    expect(geo.scaleX).toBe(tr.scaleX);
    expect(geo.scaleY).toBe(tr.scaleY);
  }

  for (const degenerate of [
    { srcRect: { x: 0, y: 0, width: 0, height: 0 }, dstRect: { x: 0, y: 0, width: 0, height: 0 } },
    {
      srcRect: { x: -10, y: -10, width: 0.4, height: 0.4 },
      dstRect: { x: 0, y: 0, width: 0.5, height: 0.5 },
    },
    {
      srcRect: { x: Number.NaN, y: 0, width: Number.POSITIVE_INFINITY, height: -20 },
      dstRect: { x: Number.NaN, y: Number.NaN, width: -5, height: -5 },
    },
  ]) {
    for (const progress of [-2, 0.3, 3]) {
      const t = planRateMorphTransform({ ...degenerate, progress });
      for (const v of Object.values(t)) {
        expect(Number.isFinite(v)).toBe(true);
      }
      expect(t.scaleX).toBeGreaterThanOrEqual(0.05);
      expect(t.scaleY).toBeGreaterThanOrEqual(0.05);
      expect(t.scaleX).toBeLessThanOrEqual(1);
      expect(t.scaleY).toBeLessThanOrEqual(1);
    }
  }
  expect(planRateMorphTransform({ srcRect, dstRect, progress: -1 }).scaleX).toBe(at0.scaleX);
  expect(planRateMorphTransform({ srcRect, dstRect, progress: 2 }).scaleX).toBe(1);
});

it("drops the sheet below the approval card and shows the pull handle only when dropped", () => {
  const reveal = planApprovalDropGeometry({
    sheetTop: 73,
    windowHeight: 852,
    safeBottom: 34,
    revealBelowY: 520,
    progress: 1,
    openProgress: 1,
  });
  expect(reveal.dropPx).toBe(520 + 8 - 73);
  expect(reveal.pullHandleVisible).toBe(true);
  expect(reveal.backdropOpacity).toBe(0);

  // An approval card very low on screen never pushes the sheet below its resting bottom pull bar.
  const lowCard = planApprovalDropGeometry({
    sheetTop: 73,
    windowHeight: 852,
    safeBottom: 34,
    revealBelowY: 840,
    progress: 1,
    openProgress: 1,
  });
  expect(73 + lowCard.dropPx).toBe(852 - (34 + 48 + 8));

  const restored = planApprovalDropGeometry({
    sheetTop: 73,
    windowHeight: 852,
    safeBottom: 34,
    revealBelowY: 520,
    progress: 0,
    openProgress: 1,
  });
  expect(restored.dropPx).toBe(0);
  expect(restored.pullHandleVisible).toBe(false);
  expect(restored.backdropOpacity).toBe(1);
});

it("selects only the current non-terminal run's own approval", () => {
  const current = run();
  const approval = { requestId: RuntimeRequestId.make("req-approval") };
  const stale = { requestId: RuntimeRequestId.make("req-stale") };
  const question = { requestId: RuntimeRequestId.make("req-question") };

  const matching = projectionWith(
    [run({ id: RunId.make("run-old"), ordinal: 1, status: "completed" }), current],
    [
      request("req-stale", { createdAt: at(20), nodeId: NodeId.make("old-node") }),
      request("req-approval"),
      request("req-question", { kind: "user_input" }),
    ],
  );
  expect(
    selectCurrentRunApproval({ projection: matching, approvals: [stale, approval, question] }),
  ).toBe(approval);

  const terminal = projectionWith([run({ status: "completed" })], [request("req-approval")]);
  expect(selectCurrentRunApproval({ projection: terminal, approvals: [approval] })).toBeNull();

  const onlyQuestion = projectionWith([current], [request("req-question", { kind: "user_input" })]);
  expect(selectCurrentRunApproval({ projection: onlyQuestion, approvals: [question] })).toBeNull();

  const dynamicTool = projectionWith(
    [current],
    [request("req-approval", { kind: "dynamic_tool_call" })],
  );
  expect(selectCurrentRunApproval({ projection: dynamicTool, approvals: [approval] })).toBeNull();
});

it("unwinds rate -> approval -> island on back, preserving live state while the island stays", () => {
  let state = openIslandOverlay("rate");
  expect(topIslandOverlayLayer(state)).toBe("rate");
  let step = stepIslandOverlayBack(state);
  expect(step.handled).toBe(true);
  expect(step.next.rateOpen).toBe(false);
  expect(step.next.sheetOpen).toBe(true);
  state = step.next;

  state = openIslandOverlay("approval");
  step = stepIslandOverlayBack(state);
  expect(step.next.approvalRevealOpen).toBe(false);
  expect(step.next.sheetOpen).toBe(true);

  state = openIslandOverlay("plan");
  step = stepIslandOverlayBack(state);
  expect(step.next).toEqual(ISLAND_OVERLAY_CLOSED);
  expect(topIslandOverlayLayer(step.next)).toBe("island");

  const finalStep = stepIslandOverlayBack(step.next);
  expect(finalStep.handled).toBe(false);
});

it("maps step rows to timeline visuals and keeps connector fill off the last step", () => {
  const done: TaskPlanStepRow = {
    id: "a",
    label: "Step A",
    rowKind: "done",
    rightText: "12m",
    progressPercent: null,
    durationText: null,
  };
  const active: TaskPlanStepRow = {
    id: "b",
    label: "Step B",
    rowKind: "now_paused",
    rightText: "Needs you",
    progressPercent: 40,
    durationText: "4m / ~20m",
  };
  expect(islandStepPresentation(done, { isLast: false })).toMatchObject({
    checkVisible: true,
    doneFill: true,
    connectorFilled: true,
    barVisible: false,
  });
  expect(islandStepPresentation(done, { isLast: true }).connectorFilled).toBe(false);
  expect(islandStepPresentation(active, { isLast: false })).toMatchObject({
    labelTone: "warning",
    barTone: "warning",
    barPercent: 40,
    durationText: "4m / ~20m",
  });
});

it("renders rate detail cards from real OutputRateDetails with blank states preserved", () => {
  const current = run();
  const details = buildOutputRateDetails({
    projection: projectionWith([current], []),
    runId: current.id,
    nowMs: BASE_MS + 200_000,
    m,
  });
  const islandModel = islandBarView({
    m,
    model: {
      titleText: "Working",
      stripTitleText: "Working",
      statusTone: "working",
      complete: false,
      historicalPlan: false,
      retained: false,
      todoProvided: true,
      paused: false,
      countText: "1/3",
      percentValue: 33,
      percentText: "33%",
      steps: [],
      segments: [],
      cardTitle: "Task coordination",
      collapseLabel: "Collapse",
      expandLabel: "Open",
      commandTitle: null,
      countTone: "info",
      spinning: true,
      emptyText: null,
      etaText: null,
      footerToolsText: "3 tool calls",
      outputRateText: null,
      outputRateValue: null,
      outputRateEstimated: false,
      outputRateStreaming: false,
      outputRateRunId: current.id,
      cardOutputRateText: null,
      cardOutputRateValue: null,
      cardOutputRateStreaming: false,
      cardOutputRateEstimated: false,
      cardOutputRateRunId: current.id,
      outputRateActionLabel: "Output rate",
      showElapsed: true,
      elapsedClockText: "1:40",
      footerElapsedText: "Elapsed 1:40",
      stripStepsText: "1/3 steps",
      stripStepsUnitText: "steps",
      approvalActionText: null,
    },
  });
  expect(islandModel.showRatePillOnIsland).toBe(true);
  expect(islandModel.ratePillText).toBe("–");
  expect(islandRingColorHex({ statusTone: "warning" } as never)).toBe("#f59e0b");

  const content = rateDetailContent({ details, m });
  expect(details.modelOutput).toBeNull();
  expect(details.missingText).toBe("Pending settlement");
  expect(content.heroValue).toBe("Pending settlement");
  expect(content.heroBarPercent).toBeNull();
  expect(content.turnAvgValue).toBe(details.missingText);
  expect(details.context).toBeNull();
  expect(content.contextTitle).toBeNull();
  expect(content.contextPercent).toBeNull();
  expect(content.contextPercentText).toBeNull();
  expect(content.usageRows).toHaveLength(2);

  const settledContextContent = rateDetailContent({
    details: {
      ...details,
      contextTitle: "Context window",
      context: { text: "164,208 / 272,000 · 60.4%", usedPercent: 60.37058823529412 },
    },
    m,
  });
  expect(settledContextContent.contextTitle).toBe("Context window");
  expect(settledContextContent.contextValue).toBe("164,208 / 272,000 · 60.4%");
  expect(settledContextContent.contextPercent).toBeCloseTo(60.37058823529412);
  expect(settledContextContent.contextPercentText).toBe("60.4%");
  expect(outputRateBlankText(null)).toBe("–");

  const noDataDetails = {
    ...details,
    missingText: null,
  };
  const blankContent = rateDetailContent({ details: noDataDetails, m });
  expect(blankContent.heroValue).toBe("–");
  expect(blankContent.latestValue).toBe("–");
});

it("computes transform-only sheet morph matching the prototype's scale and center translate", () => {
  const closed = planIslandSheetTransform({ islandCenterOffsetY: 260, progress: 0 });
  expect(closed.scale).toBeCloseTo(0.66);
  expect(closed.translateY).toBe(260);
  expect(closed.visible).toBe(false);
  expect(closed.islandOpacity).toBe(1);

  const open = planIslandSheetTransform({ islandCenterOffsetY: 260, progress: 1 });
  expect(open.scale).toBe(1);
  expect(open.translateY).toBe(0);
  expect(open.contentOpacity).toBe(1);
  expect(open.islandOpacity).toBe(0);
  expect(open.contentInteractive).toBe(true);
});

it("labels the hero badge by status phase rather than a running command title", () => {
  expect(
    islandHeroPresentation(
      {
        titleText: "Running ls",
        statusTone: "working",
        percentValue: 33,
        percentText: "33%",
      } as never,
      m,
    ).badgeLabel,
  ).toBe("Working");
  expect(
    islandHeroPresentation(
      { paused: true, titleText: "Needs you", statusTone: "warning" } as never,
      m,
    ).badgeLabel,
  ).toBe("Needs you");
});

it("splits the numeric rate and its tok/s suffix without inventing units on blanks", () => {
  expect(splitRateHeroText("~183.6 tok/s")).toEqual({ number: "~183.6", unit: "tok/s" });
  expect(splitRateHeroText("42 tok/s")).toEqual({ number: "42", unit: "tok/s" });
  expect(splitRateHeroText("–")).toEqual({ number: "–", unit: null });
  expect(splitRateHeroText("Partially settled")).toEqual({
    number: "Partially settled",
    unit: null,
  });
});

it("evaluates cubic-bezier curves monotonically between 0 and 1", () => {
  const ease = cubicBezierEasing(0.32, 0.72, 0, 1);
  expect(ease(0)).toBeCloseTo(0, 4);
  expect(ease(1)).toBeCloseTo(1, 4);
  expect(ease(0.25)).toBeGreaterThan(0.25);
  expect(ease(0.5)).toBeGreaterThan(ease(0.25));
  expect(ease(0.75)).toBeLessThan(1);
});

it("drives island and dock text from the real plan model without inventing rate or approval samples", () => {
  const working = {
    complete: false,
    historicalPlan: false,
    retained: false,
    todoProvided: true,
    paused: false,
    steps: [
      { rowKind: "now", label: "Build UI" },
      { rowKind: "next", label: "Verify" },
    ],
    stripTitleText: "2 of 2 done",
    titleText: "Working",
    countText: "1/2",
    countTone: "working",
    elapsedClockText: "01:05",
    footerToolsText: "Tools 3",
    outputRateText: null,
    cardOutputRateText: null,
    outputRateActionLabel: "Open output rate",
    approvalActionText: null,
    statusTone: "working",
  } as never;
  const workingBar = islandBarView({ model: working, m });
  expect(workingBar.title).toBe("Build UI");
  expect(workingBar.ratePillText).toBe("–");
  expect(workingBar.dockButtonAction).toBe("rate");

  // No-sample rate text must surface settlement status when provided, never a fabricated number.
  const rateContent = rateDetailContent({
    details: {
      modelOutput: null,
      modelOutputTitle: "Model Output TPS",
      modelOutputCaption: "Decode",
      turnAvg: null,
      turnAvgTitle: "Turn Avg",
      turnAvgCaption: "Excludes",
      latestResponseText: null,
      latestResponseTitle: "Latest response",
      tokensText: null,
      tokensTitle: "Tokens",
      cacheText: null,
      cacheTitle: "Cache",
      context: null,
      contextTitle: "Context",
      missingText: "Partially settled",
      explanation: "Explain",
    } as never,
    m,
  });
  expect(rateContent.heroValue).toBe("Partially settled");
  expect(rateContent.turnAvgValue).toBe("Partially settled");
  expect(rateContent.heroBarPercent).toBeNull();
  expect(rateContent.contextTitle).toBeNull();

  // Paused with approval action -> dock switches to approval reveal; once resolved it goes back to rate.
  const pausedModel = Object.assign({}, working, {
    paused: true,
    approvalActionText: "Handle approval",
    outputRateText: "42 tok/s",
  });
  const pausedBar = islandBarView({ model: pausedModel as never, m });
  expect(pausedBar.dockButtonAction).toBe("approval");
  expect(pausedBar.dockButtonText).toBe("Handle approval");

  expect(sheetHeaderSubtitle({ countText: "2/4", elapsedClockText: "00:42" } as never, m)).toBe(
    "2/4 · 00:42",
  );
  expect(sheetHeaderSubtitle({ countText: null, elapsedClockText: null } as never, m)).toBeNull();
});

it("binds rate details to the exact run tapped (100 on island vs 15 on dock) and never borrows another run's sample", () => {
  // Reproduce taskPlan.test.ts's 100/15 scenario: a historical plan's cardRun has 15 tok/s while the
  // latest run has 100 tok/s.
  const planned = run({
    id: RunId.make("run-planned"),
    ordinal: 1,
    requestedAt: at(0),
    startedAt: at(0),
    workStartedAt: at(0),
    completedAt: at(30),
    status: "completed",
  });
  const latest = run({
    id: RunId.make("run-latest"),
    ordinal: 2,
    status: "completed",
    requestedAt: at(100),
    startedAt: at(100),
    workStartedAt: at(100),
    completedAt: at(120),
  });
  const turnFor = (r: OrchestrationV2Run, _start: number, end: number) => ({
    id: `turn-${r.id}` as never,
    providerThreadId: r.providerThreadId!,
    nodeId: NODE,
    runAttemptId: r.activeAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: at(10),
    completedAt: at(end),
    turnTokenUsage: {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 1000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: r.id === latest.id ? 1000 : 300,
    },
  });
  const projection = {
    ...projectionWith([planned, latest], []),
    plans: [
      {
        id: "plan-planned" as never,
        threadId: planned.threadId,
        runId: planned.id,
        nodeId: NODE,
        status: "completed",
        kind: "todo_list",
        createdAt: at(5),
        updatedAt: at(25),
        steps: [
          { id: "s1", text: "Read sources", status: "completed", durationMs: 60000 },
          { id: "s2", text: "Write report", status: "completed", durationMs: 60000 },
        ],
      },
    ],
    attempts: [planned, latest].map((r) => ({
      id: r.activeAttemptId!,
      runId: r.id,
      attemptOrdinal: 1,
      providerInstanceId: r.providerInstanceId,
      providerThreadId: r.providerThreadId!,
      providerTurnId: null,
      rootNodeId: NODE,
      reason: "initial",
      status: "completed",
      startedAt: r.startedAt,
      completedAt: r.completedAt,
    })),
    providerTurns: [turnFor(planned, 10, 30), turnFor(latest, 100, 120)],
    turnItems: [
      [planned, 10, 20],
      [latest, 110, 120],
    ].map(([r0, d0, d1]) => {
      const r = r0 as OrchestrationV2Run;
      const s = d0 as number;
      const e = d1 as number;
      return {
        id: `msg-${r.id}` as never,
        threadId: r.threadId,
        runId: r.id,
        nodeId: NODE,
        providerThreadId: r.providerThreadId,
        providerTurnId: `turn-${r.id}` as never,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(s),
        completedAt: at(e),
        updatedAt: at(e),
        type: "assistant_message",
        messageId: `m-${r.id}` as never,
        text: "Reply",
        streaming: false,
        outputTiming: {
          firstDeltaAtMs: nowSeconds(s),
          lastDeltaAtMs: nowSeconds(e),
        },
      };
    }),
  } as unknown as OrchestrationV2ThreadProjection;

  const base = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(projection, nowSeconds(200), {
      retainCompletedPlan: true,
      environmentId: "env-1",
    }),
    nowMs: nowSeconds(200),
    m,
  });
  // Confirm the two runs genuinely resolve to two different non-empty rates (never empty-set pass).
  const latestDetailsText = buildOutputRateDetails({
    projection,
    runId: latest.id,
    nowMs: nowSeconds(200),
    environmentId: "env-1",
    m,
  }).modelOutput?.text;
  const plannedDetailsText = buildOutputRateDetails({
    projection,
    runId: planned.id,
    nowMs: nowSeconds(200),
    environmentId: "env-1",
    m,
  }).modelOutput?.text;
  expect(base.outputRateText).not.toBeNull();
  expect(base.cardOutputRateText).not.toBeNull();
  expect(latestDetailsText).not.toBeNull();
  expect(plannedDetailsText).not.toBeNull();
  expect(latestDetailsText).not.toBe(plannedDetailsText);
  expect(base.outputRateRunId).toBe(latest.id);
  expect(base.cardOutputRateRunId).toBe(planned.id);

  // 1) Tapping the island's rate pill opens outputRateRunId (latest), matching what the island shows.
  const islandOpened = openIslandOverlay("rate", { rateRunId: base.outputRateRunId });
  expect(islandRateTargetDetails(projection, islandOpened, nowSeconds(200))).toBe(
    latestDetailsText,
  );

  // 2) Tapping the Dock's rate button opens cardOutputRateRunId (planned), NEVER latest's run.
  const bar = islandBarView({ model: base, m });
  expect(bar.rateTargetRunId).toBe(planned.id);
  expect(bar.dockButtonText).toBe(base.cardOutputRateText);
  const dockOpened = openIslandOverlay("rate", { rateRunId: bar.rateTargetRunId });
  expect(islandRateTargetDetails(projection, dockOpened, nowSeconds(200))).toBe(plannedDetailsText);
  expect(islandRateTargetDetails(projection, dockOpened, nowSeconds(200))).not.toBe(
    latestDetailsText,
  );

  // 3) No mixing across runs: dockRateTarget never falls back to outputRateRunId (100) when card has none.
  const noCardSample = { ...base, cardOutputRateText: null, cardOutputRateRunId: planned.id };
  const dockTarget = dockRateTarget(noCardSample, m);
  expect(dockTarget.text).toBe("–");
  expect(dockTarget.runId).toBe(planned.id);
  expect(dockTarget.runId).not.toBe(latest.id);

  // 4) Dock with no runId at all never opens another run's rate via reconcile fallback.
  const unboundRate = reconcileIslandOverlay(openIslandOverlay("rate", { rateRunId: null }), {
    sheetAvailable: true,
    paused: false,
    approvalRequestId: null,
    rateRunId: null,
  });
  expect(unboundRate.rateRunId).toBeNull();
  // And a rate detail built for the unselected sentinel renders blank (never 100 or 15).
  const blankDetails = buildOutputRateDetails({
    projection,
    runId: RunId.make("__unselected__"),
    nowMs: nowSeconds(200),
    environmentId: "env-1",
    m,
  });
  expect(rateDetailContent({ details: blankDetails, m }).heroBarPercent).toBeNull();
  expect(rateDetailContent({ details: blankDetails, m }).heroValue).not.toBe(latestDetailsText);
  expect(rateDetailContent({ details: blankDetails, m }).heroValue).not.toBe(plannedDetailsText);

  // Negative control (counterproof): reproducing the OLD buggy mapping (dock opens outputRateRunId)
  // would open the WRONG run's rate and must violate our expected dock binding.
  const buggyDockTargetRunId = base.outputRateRunId;
  expect(buggyDockTargetRunId).not.toBe(bar.rateTargetRunId);
  expect(
    islandRateTargetDetails(
      projection,
      openIslandOverlay("rate", { rateRunId: buggyDockTargetRunId }),
      nowSeconds(200),
    ),
  ).not.toBe(islandRateTargetDetails(projection, dockOpened, nowSeconds(200)));
});

function nowSeconds(seconds: number) {
  return BASE_MS + seconds * 1000;
}

function islandRateTargetDetails(
  projection: OrchestrationV2ThreadProjection,
  state: ReturnType<typeof openIslandOverlay>,
  nowMs: number,
) {
  const runId = state.rateOpen ? (state.rateRunId ?? null) : null;
  const details = buildOutputRateDetails({
    projection,
    runId: runId ?? RunId.make("__unselected__"),
    nowMs,
    environmentId: "env-1",
    m,
  });
  return details.modelOutput?.text ?? null;
}

it("really clears approvalRevealOpen on resolve, replace or resume so back never wastes a press and next approval never auto-opens", () => {
  const openReq = request("approval-1", { status: "pending", kind: "permission" });
  const projection = projectionWith([run()], [openReq]);
  let state = openIslandOverlay("approval", { approvalRequestId: "approval-1" });
  expect(state.approvalRevealOpen).toBe(true);

  // Mid-sheet arrival of a DIFFERENT approval request replaces the binding: state reconciles back to plan.
  const replaceFacts = {
    sheetAvailable: true,
    paused: true,
    approvalRequestId: "approval-2",
    rateRunId: null,
  };
  const replaced = reconcileIslandOverlay(
    { ...state, approvalRequestId: "approval-1" },
    replaceFacts,
  );
  expect(replaced.approvalRevealOpen).toBe(false);
  expect(replaced.approvalRequestId).toBeNull();
  expect(topIslandOverlayLayer(replaced)).toBe("plan");
  // First Back press after clearing collapses straight to the glass island (never wasted).
  expect(stepIslandOverlayBack(replaced).next).toEqual(ISLAND_OVERLAY_CLOSED);
  void projection;

  // User resolves approval 1 -> projection unpauses -> state REALLY clears (not merely hidden).
  const resolved = reconcileIslandOverlay(state, {
    sheetAvailable: true,
    paused: false,
    approvalRequestId: null,
    rateRunId: null,
  });
  expect(resolved).not.toBe(state);
  expect(resolved.approvalRevealOpen).toBe(false);
  expect(resolved.approvalRequestId).toBeNull();
  expect(resolved.sheetOpen).toBe(true); // stays on Plan C panel to watch resumed progress

  // A NEW approval arriving later must NOT auto-reveal without the user tapping Dock again.
  const laterApproval = reconcileIslandOverlay(resolved, {
    sheetAvailable: true,
    paused: true,
    approvalRequestId: "approval-3",
    rateRunId: null,
  });
  expect(laterApproval.approvalRevealOpen).toBe(false);

  // Request disappearing while sheet is paused on another card also clears.
  const vanished = reconcileIslandOverlay(state, {
    sheetAvailable: true,
    paused: true,
    approvalRequestId: null,
    rateRunId: null,
  });
  expect(vanished.approvalRevealOpen).toBe(false);

  // Negative control (counterproof): the OLD bug kept approvalRevealOpen=true (with unbound requestId)
  // and merely hid it in the component while `!model.paused`. Model that legacy logic directly:
  const legacyState = { ...state, approvalRevealOpen: true, approvalRequestId: null };
  const legacyVisibleWhileResuming = legacyState.approvalRevealOpen && false; // paused=false hides visually only
  const legacyVisibleOnNextApproval = legacyState.approvalRevealOpen && true; // next approval (paused=true) auto-opens!
  expect(legacyVisibleWhileResuming).toBe(false);
  expect(legacyVisibleOnNextApproval).toBe(true);
  expect(stepIslandOverlayBack(legacyState).handled).toBe(true); // Back is spent on an invisible layer
  // Our reconciled state never exhibits either defect:
  expect(resolved.approvalRevealOpen).toBe(false);
  expect(stepIslandOverlayBack(resolved).next.sheetOpen).toBe(false); // closes to island in ONE press
});

it("keeps approval drop inside visible height and preserves reveal target only when requestId matches", () => {
  // Small visible host (e.g. landscape/split with 520px sheet height): dstTop & pull handle stay inside.
  const geometry = planApprovalDropGeometry({
    sheetTop: 0,
    windowHeight: 520,
    safeBottom: 20,
    revealBelowY: 700, // approval bottom is BELOW the visible 520px sheet -> clamped
    progress: 1,
    openProgress: 1,
  });
  expect(geometry.dropPx).toBeGreaterThan(0);
  expect(geometry.dropPx + 48).toBeLessThanOrEqual(520 - 20);

  // Rate card dstTop/120 minimum never exceeds the visible bottom line.
  const rateGeo = planRateMorphGeometry({
    sheetWidth: 360,
    sheetHeight: 300,
    dockBottomInset: 24,
    navHeight: 90,
    dockButtonRect: null,
    progress: 1,
  });
  expect(rateGeo.dstRect.y + rateGeo.dstRect.height).toBeLessThanOrEqual(300 - 24 + 0.001);
  expect(rateGeo.dstRect.x).toBe(16);
  expect(rateGeo.dstRect.width).toBe(360 - 32);
});

it("freezes the island stopwatch during approval and resumes from the frozen second without counting human wait", () => {
  const r = run({ workStartedAt: at(0), startedAt: at(0) });
  const reqAtTwoSec = request("appr-wait", {
    kind: "permission",
    status: "pending",
    createdAt: at(2),
    resolvedAt: null,
  });
  const pausedProjection = projectionWith([r], [reqAtTwoSec]);
  const basePaused = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(pausedProjection, nowSeconds(395), {
      retainCompletedPlan: true,
      environmentId: "env-1",
    }),
    nowMs: nowSeconds(395),
    m,
  });
  // Frozen at 2s (base clock also reports ~0:02).
  expect(basePaused.paused).toBe(true);
  const islandPaused = buildIslandPlanViewModel({
    base: basePaused,
    projection: pausedProjection,
    nowMs: nowSeconds(395),
    pausedAtMs: nowSeconds(2),
    m,
  });
  const pausedText = islandPaused.elapsedClockText;
  expect(pausedText).not.toBe("6:35");

  // 6m33s later the human taps Allow: request resolves at second 395; resume at second 396 (+1s work).
  const resolvedReq = { ...reqAtTwoSec, status: "resolved" as const, resolvedAt: at(395) };
  const resumedProjection = projectionWith([r], [resolvedReq]);
  const resumedAt396 = buildIslandPlanViewModel({
    base: buildTaskPlanViewModel({
      snapshot: deriveSessionTaskSnapshot(resumedProjection, nowSeconds(396), {
        retainCompletedPlan: true,
        environmentId: "env-1",
      }),
      nowMs: nowSeconds(396),
      m,
    }),
    projection: resumedProjection,
    nowMs: nowSeconds(396),
    pausedAtMs: null,
    m,
  });
  expect(resumedAt396.paused).toBe(false);
  // 1s after resume -> must read 0:03 (paused frozen + 1s active work), NOT 6:36/6:37!
  expect(resumedAt396.elapsedClockText).toBe("0:03");
  expect(resumedAt396.elapsedClockText).not.toBe(pausedText); // progressed after resume

  // Stale request from an OLDER run (before this run started, other node) is NOT deducted.
  const oldRunReq = request("old-run-appr", {
    nodeId: NodeId.make("old-root-node"),
    kind: "permission",
    status: "resolved",
    createdAt: at(-100),
    resolvedAt: at(150),
  });
  const withOld = projectionWith([r], [oldRunReq, resolvedReq]);
  const cleanedOld = buildIslandPlanViewModel({
    base: buildTaskPlanViewModel({
      snapshot: deriveSessionTaskSnapshot(withOld, nowSeconds(396), {
        retainCompletedPlan: true,
        environmentId: "env-1",
      }),
      nowMs: nowSeconds(396),
      m,
    }),
    projection: withOld,
    nowMs: nowSeconds(396),
    pausedAtMs: null,
    m,
  });
  expect(cleanedOld.elapsedClockText).toBe("0:03");
});

it("excludes overlapping approval waits once in both running and completed steps and retained plans", () => {
  const activeRun = run({ workStartedAt: at(0), startedAt: at(0) });
  const waits = [
    request("first", { status: "resolved", createdAt: at(10), resolvedAt: at(12) }),
    request("second", { status: "resolved", createdAt: at(11), resolvedAt: at(13) }),
    request("stale", { status: "resolved", createdAt: at(-1), resolvedAt: at(14) }),
  ];
  const plan: OrchestrationV2ThreadProjection["plans"][number] = {
    id: PlanId.make("timed-todo"),
    threadId: activeRun.threadId,
    runId: activeRun.id,
    nodeId: NODE,
    status: "active",
    kind: "todo_list",
    steps: [
      {
        id: "first",
        text: "Complete the form",
        status: "running",
        durationAnchorAt: DateTime.formatIso(at(0)),
      },
    ],
  };

  const build = (projection: OrchestrationV2ThreadProjection, time: number) => {
    const nowMs = nowSeconds(time);
    const snapshot = deriveSessionTaskSnapshot(projection, nowMs, { retainCompletedPlan: true });
    return buildIslandPlanViewModel({
      base: buildTaskPlanViewModel({ snapshot, nowMs, m }),
      projection,
      nowMs,
      pausedAtMs: snapshot.pausedAtMs,
      m,
    });
  };

  const activeProjection = { ...projectionWith([activeRun], waits), plans: [plan] };
  const active = build(activeProjection, 15);
  expect(active.elapsedClockText).toBe("0:12");
  expect(active.steps[0]?.durationText).toMatch(/^12s/);

  const doneSteps = [
    {
      id: "first",
      text: "Complete the form",
      status: "completed" as const,
      durationMs: 16000,
      durationAnchorAt: DateTime.formatIso(at(0)),
    },
    {
      id: "prior",
      text: "Read the instructions",
      status: "completed" as const,
      durationMs: 6000,
      durationAnchorAt: DateTime.formatIso(at(0)),
    },
    { id: "legacy", text: "Read legacy data", status: "completed" as const, durationMs: 6000 },
  ];
  const completed: OrchestrationV2ThreadProjection = {
    ...activeProjection,
    runs: [{ ...activeRun, status: "completed", completedAt: at(16) }],
    plans: [{ ...plan, steps: doneSteps }],
    turnItems: [
      {
        type: "todo_list",
        id: TurnItemId.make("started-todo"),
        threadId: activeRun.threadId,
        runId: activeRun.id,
        nodeId: NODE,
        providerThreadId: activeRun.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: at(10),
        completedAt: null,
        updatedAt: at(10),
        planId: plan.id,
        steps: [{ id: "legacy", text: "Read legacy data", status: "running" }],
      },
      {
        type: "todo_list",
        id: TurnItemId.make("finished-todo"),
        threadId: activeRun.threadId,
        runId: activeRun.id,
        nodeId: NODE,
        providerThreadId: activeRun.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: at(0),
        completedAt: at(16),
        updatedAt: at(16),
        planId: plan.id,
        steps: doneSteps,
      },
    ],
  };
  const done = build(completed, 40);
  expect(done.complete).toBe(true);
  expect(done.elapsedClockText).toBe("0:13");
  expect(done.steps.map((step) => step.rightText)).toEqual(["13s", "6s", "6s"]);

  const laterRun = run({
    id: RunId.make("new-run"),
    rootNodeId: NodeId.make("new-root"),
    ordinal: 3,
    status: "completed",
    workStartedAt: at(20),
    startedAt: at(20),
    completedAt: at(25),
  });
  const retained = build({ ...completed, runs: [...completed.runs, laterRun] }, 40);
  expect(retained.historicalPlan).toBe(true);
  expect(retained.elapsedClockText).toBe("0:13");
  expect(retained.steps[0]?.rightText).toBe("13s");
});

it("gates self-drawing checks to newly completed steps with motion allowed and rolls text pairs on change", () => {
  expect(shouldAnimateStepCheck({ wasDone: true, done: true, reduceMotion: false })).toBe(false);
  expect(shouldAnimateStepCheck({ wasDone: false, done: true, reduceMotion: false })).toBe(true);
  expect(shouldAnimateStepCheck({ wasDone: false, done: true, reduceMotion: true })).toBe(false);
  expect(shouldAnimateStepCheck({ wasDone: false, done: false, reduceMotion: false })).toBe(false);
  expect(nextCheckDrawProgress(false, true)).toBe(0); // initial draw starts at 0, never pre-filled 1

  const unchanged = nextTextRoll("2/4", "2/4");
  expect(unchanged).toEqual({ fromText: "2/4", toText: "2/4", changed: false });
  const changed = nextTextRoll("1/4", "2/4");
  expect(changed).toEqual({ fromText: "1/4", toText: "2/4", changed: true });

  // Unified progress glyph links the island ring and the panel ring.
  const runningModel = {
    percentValue: 42,
    paused: false,
    complete: false,
    statusTone: "working",
    historicalPlan: false,
  } as unknown as Parameters<typeof islandProgressGlyph>[0];
  expect(islandProgressGlyph(runningModel)).toBe("42");
  expect(islandProgressGlyph({ ...runningModel, paused: true })).toBe("Ⅱ");
});

function streamingFixture(input?: {
  readonly outputTokens?: number;
  readonly decodeMs?: number;
  readonly lastUpdateSeconds?: number;
}) {
  const settled = run({
    id: RunId.make("run-settled"),
    ordinal: 2,
    activeAttemptId: RunAttemptId.make("attempt-settled-motion"),
    providerThreadId: ProviderThreadId.make("pt-settled-motion"),
    rootNodeId: NodeId.make("node-settled-motion"),
    status: "completed",
    startedAt: at(20),
    workStartedAt: at(20),
    requestedAt: at(20),
    completedAt: at(30),
  });
  const current = run({
    id: RunId.make("run-latest-stream"),
    ordinal: 3,
    activeAttemptId: RunAttemptId.make("attempt-latest-motion"),
    providerThreadId: ProviderThreadId.make("pt-latest-motion"),
    rootNodeId: NodeId.make("node-latest-motion"),
    startedAt: at(40),
    workStartedAt: at(40),
    requestedAt: at(40),
  });
  const runs = [settled, current];
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs,
    runtimeRequests: [],
    attempts: [
      {
        id: settled.activeAttemptId!,
        runId: settled.id,
        attemptOrdinal: 1,
        providerInstanceId: settled.providerInstanceId,
        providerThreadId: settled.providerThreadId!,
        providerTurnId: null,
        rootNodeId: NODE,
        reason: "initial",
        status: "completed",
        startedAt: settled.startedAt,
        completedAt: settled.completedAt,
      },
      {
        id: current.activeAttemptId!,
        runId: current.id,
        attemptOrdinal: 1,
        providerInstanceId: current.providerInstanceId,
        providerThreadId: current.providerThreadId!,
        providerTurnId: null,
        rootNodeId: NODE,
        reason: "initial",
        status: "running",
        startedAt: current.startedAt,
        completedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("command-latest"),
        threadId: v2Projection.thread.id,
        runId: current.id,
        nodeId: current.rootNodeId!,
        providerThreadId: current.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: at(40),
        completedAt: null,
        updatedAt: at(input?.lastUpdateSeconds ?? 45),
        type: "command_execution",
        input: "sleep 10",
      },
    ],
    providerTurns: [
      {
        id: "pturn-settled" as never,
        providerThreadId: settled.providerThreadId!,
        nodeId: settled.rootNodeId!,
        runAttemptId: settled.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(20),
        completedAt: at(30),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 500,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 150,
        },
        tokenUsage: {
          usedTokens: 650,
          outputTokens: 150,
          updatedAt: DateTime.formatIso(at(30)),
        },
      },
      {
        id: "pturn-stream" as never,
        providerThreadId: current.providerThreadId!,
        nodeId: current.rootNodeId!,
        runAttemptId: current.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: at(40),
        completedAt: null,
        tokenUsage: {
          usedTokens: 2000,
          outputTokens: input?.outputTokens ?? 120,
          updatedAt: DateTime.formatIso(at(input?.lastUpdateSeconds ?? 45)),
          liveDecode: {
            outputTokens: input?.outputTokens ?? 120,
            decodeMs: input?.decodeMs ?? 2000,
          },
        },
      },
    ],
  };
  return { projection, settled, current };
}

it("binds isLive, isStreaming and numeric modelOutput to the selected run, never thread-wide live", () => {
  const { projection, settled, current } = streamingFixture();

  const liveDetails = buildOutputRateDetails({
    projection,
    runId: current.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-rate-motion",
    m,
  });
  expect(liveDetails.isLive).toBe(true);
  expect(liveDetails.isStreaming).toBe(true);
  expect(liveDetails.modelOutput).not.toBeNull();
  expect(liveDetails.modelOutput?.value).toBeCloseTo(60, 5);
  expect(liveDetails.modelOutput?.text).toBe("~60 tok/s");

  const liveContent = rateDetailContent({ details: liveDetails, m });
  expect(liveContent.heroNumericRate).toBeCloseTo(60, 5);
  expect(liveContent.heroEstimated).toBe(true);
  expect(liveContent.heroUnit).toBe("tok/s");
  expect(liveContent.heroLive).toBe(true);
  expect(liveContent.heroStreaming).toBe(true);
  expect(liveContent.heroBarPercent).toBeCloseTo(20, 5);

  const settledDetails = buildOutputRateDetails({
    projection,
    runId: settled.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-rate-motion",
    m,
  });
  expect(settledDetails.isLive).toBe(false);
  expect(settledDetails.isStreaming).toBe(false);
  const settledContent = rateDetailContent({ details: settledDetails, m });
  expect(settledContent.heroLive).toBe(false);
  expect(settledContent.heroStreaming).toBe(false);
});

it("keeps isLive false for a settled historical run while a newer run streams, and isStreaming false for waits, stalls and recent fallback", () => {
  const { projection, settled, current } = streamingFixture();
  const settledWhileActive = buildOutputRateDetails({
    projection,
    runId: settled.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-rate-settled-hist",
    m,
  });
  const activeAtSameMoment = buildOutputRateDetails({
    projection,
    runId: current.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-rate-settled-hist",
    m,
  });
  expect(activeAtSameMoment.isLive).toBe(true);
  expect(settledWhileActive.isLive).toBe(false);
  expect(settledWhileActive.isStreaming).toBe(false);
  expect(settledWhileActive.modelOutput?.value).toBe(15);

  const { projection: freshProjection, current: freshCurrent } = streamingFixture();
  const approvalReq = request("approval-stream-wait", { status: "pending", kind: "permission" });
  const approvalProjection = { ...freshProjection, runtimeRequests: [approvalReq] };
  const waitingDetails = buildOutputRateDetails({
    projection: approvalProjection,
    runId: freshCurrent.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-rate-wait",
    m,
  });
  expect(waitingDetails.isLive).toBe(false);
  expect(waitingDetails.isStreaming).toBe(false);
  expect(waitingDetails.modelOutputCaption).toBe("Decode time (excludes tools, waits & TTFT)");

  const stalledDetails = buildOutputRateDetails({
    projection: streamingFixture({ lastUpdateSeconds: 45 }).projection,
    runId: freshCurrent.id,
    nowMs: BASE_MS + 50_000 + 180_001,
    environmentId: "env-rate-stall",
    m,
  });
  expect(stalledDetails.isLive).toBe(false);
  expect(stalledDetails.isStreaming).toBe(false);
  expect(stalledDetails.modelOutputCaption).toBe("Decode time (excludes tools, waits & TTFT)");

  const recentOnlyRun = run({
    id: RunId.make("run-recent-only"),
    ordinal: 5,
    activeAttemptId: RunAttemptId.make("attempt-recent-only"),
    rootNodeId: NodeId.make("node-recent-only"),
    providerThreadId: ProviderThreadId.make("pt-recent-only"),
    modelSelection: {
      ...v2Projection.thread.modelSelection,
      model: "recent-model-rate-test",
    },
    startedAt: at(150),
    workStartedAt: at(150),
    requestedAt: at(150),
  });
  const sourceRun = run({
    id: RunId.make("run-recent-source"),
    ordinal: 4,
    activeAttemptId: RunAttemptId.make("attempt-recent-source"),
    rootNodeId: NodeId.make("node-recent-source"),
    providerThreadId: ProviderThreadId.make("pt-recent-source"),
    status: "completed",
    startedAt: at(100),
    workStartedAt: at(100),
    requestedAt: at(100),
    completedAt: at(120),
    modelSelection: { ...recentOnlyRun.modelSelection, model: "recent-model-rate-test" },
  });
  const recentProjection: OrchestrationV2ThreadProjection = {
    ...freshProjection,
    runs: [sourceRun, recentOnlyRun],
    attempts: [
      {
        id: sourceRun.activeAttemptId!,
        runId: sourceRun.id,
        attemptOrdinal: 1,
        providerInstanceId: sourceRun.providerInstanceId,
        providerThreadId: sourceRun.providerThreadId!,
        providerTurnId: null,
        rootNodeId: sourceRun.rootNodeId!,
        reason: "initial",
        status: "completed",
        startedAt: sourceRun.startedAt,
        completedAt: sourceRun.completedAt,
      },
    ],
    providerTurns: [
      {
        id: "pturn-recent" as never,
        providerThreadId: sourceRun.providerThreadId!,
        nodeId: NODE,
        runAttemptId: sourceRun.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(100),
        completedAt: at(120),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 2000,
        },
        tokenUsage: {
          usedTokens: 2100,
          outputTokens: 2000,
          updatedAt: DateTime.formatIso(at(120)),
        },
      },
    ],
  };
  const recentDetails = buildOutputRateDetails({
    projection: recentProjection,
    runId: recentOnlyRun.id,
    nowMs: BASE_MS + 155_000,
    environmentId: "env-recent-source",
    m,
  });
  expect(recentDetails.modelOutput).not.toBeNull();
  expect(recentDetails.isLive).toBe(false);
  expect(recentDetails.isStreaming).toBe(false);
  expect(recentDetails.modelOutputCaption).toBe("Decode time (excludes tools, waits & TTFT)");
});

it("computes heroBarPercent from modelOutput.value for >=1000 rates and never truncates at the comma", () => {
  const { projection, current } = streamingFixture({ outputTokens: 2469, decodeMs: 2000 });
  const details = buildOutputRateDetails({
    projection,
    runId: current.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-large-rate",
    m,
  });
  expect(details.modelOutput?.value).toBeCloseTo(1234.5, 5);
  expect(details.modelOutput?.text).toContain("234");
  const content = rateDetailContent({ details, m });
  expect(content.heroNumericRate).toBeCloseTo(1234.5, 5);
  expect(content.heroBarPercent).toBe(96);
});

it("keeps live hero fields and caption clean for running vs waiting, stalled and recent-only runs", () => {
  const { projection, current } = streamingFixture();
  const liveDetails = buildOutputRateDetails({
    projection,
    runId: current.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-caption-live",
    m,
  });
  expect(liveDetails.isLive).toBe(true);
  expect(liveDetails.isStreaming).toBe(true);
  expect(liveDetails.modelOutputCaption).toBe("Live model output speed (excludes tools & waits)");

  const stalledProjection = streamingFixture({ lastUpdateSeconds: 45 }).projection;
  const modelLive = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(projection, BASE_MS + 50_000, {
      retainCompletedPlan: true,
      environmentId: "env-vm-live",
    }),
    nowMs: BASE_MS + 50_000,
    m,
  });
  expect(modelLive.outputRateValue).not.toBeNull();
  expect(modelLive.outputRateStreaming).toBe(true);
  expect(modelLive.cardOutputRateStreaming).toBe(true);

  const modelStalled = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(stalledProjection, BASE_MS + 230_001, {
      retainCompletedPlan: true,
      environmentId: "env-vm-stalled",
    }),
    nowMs: BASE_MS + 230_001,
    m,
  });
  expect(modelStalled.outputRateStreaming).toBe(false);
  expect(modelStalled.cardOutputRateStreaming).toBe(false);

  const pausedProj = {
    ...projection,
    runtimeRequests: [request("approval-vm-pause", { status: "pending", kind: "permission" })],
  };
  const modelPaused = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(pausedProj, BASE_MS + 50_000, {
      retainCompletedPlan: true,
      environmentId: "env-vm-paused",
    }),
    nowMs: BASE_MS + 50_000,
    m,
  });
  expect(modelPaused.outputRateStreaming).toBe(false);
  expect(modelPaused.cardOutputRateStreaming).toBe(false);

  const histProjection = streamingFixture();
  const modelCardHist = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(histProjection.projection, BASE_MS + 50_000, {
      retainCompletedPlan: true,
      environmentId: "env-vm-hist",
    }),
    nowMs: BASE_MS + 50_000,
    m,
  });
  expect(modelCardHist.cardOutputRateRunId).toBe(histProjection.current.id);

  const settledHistRun = run({
    id: RunId.make("run-vm-hist-settled"),
    ordinal: 6,
    activeAttemptId: RunAttemptId.make("attempt-vm-hist"),
    rootNodeId: NodeId.make("node-vm-hist"),
    providerThreadId: ProviderThreadId.make("pt-vm-hist"),
    status: "completed",
    startedAt: at(20),
    workStartedAt: at(20),
    completedAt: at(30),
  });
  const histOnlyProj: OrchestrationV2ThreadProjection = {
    ...histProjection.projection,
    runs: [settledHistRun, histProjection.current],
    attempts: [
      ...histProjection.projection.attempts,
      {
        id: settledHistRun.activeAttemptId!,
        runId: settledHistRun.id,
        attemptOrdinal: 1,
        providerInstanceId: settledHistRun.providerInstanceId,
        providerThreadId: settledHistRun.providerThreadId!,
        providerTurnId: null,
        rootNodeId: settledHistRun.rootNodeId!,
        reason: "initial",
        status: "completed",
        startedAt: settledHistRun.startedAt,
        completedAt: settledHistRun.completedAt,
      },
    ],
  };
  const modelHistoricalOnly = buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(histOnlyProj, BASE_MS + 50_000, {
      retainCompletedPlan: true,
      environmentId: "env-vm-hist-only",
    }),
    nowMs: BASE_MS + 50_000,
    m,
  });
  expect(modelHistoricalOnly.outputRateStreaming).toBe(true);
  expect(modelHistoricalOnly.cardOutputRateStreaming).toBe(true);
});

it("reports cardOutputRateStreaming false when card run is an older settled run while latest streams", () => {
  const { projection, current, settled } = streamingFixture();
  const latestSnapshot = deriveSessionTaskSnapshot(projection, BASE_MS + 50_000, {
    retainCompletedPlan: true,
    environmentId: "env-card-binding",
  });
  expect(latestSnapshot.cardRun?.id).toBe(current.id);
  expect(latestSnapshot.outputRateStreaming).toBe(true);
  expect(latestSnapshot.cardOutputRateStreaming).toBe(true);

  const planSnapshot = {
    ...latestSnapshot,
    cardRun: { id: settled.id, status: settled.status },
    cardOutputRate: null,
    cardOutputRateStreaming: deriveRunStreamingState({
      projection,
      run: settled,
      nowMs: BASE_MS + 50_000,
      outputRate: latestSnapshot.outputRate,
    }),
  };
  expect(planSnapshot.cardRun?.id).not.toBe(current.id);
  expect(planSnapshot.outputRateStreaming).toBe(true);
  expect(planSnapshot.cardOutputRateStreaming).toBe(false);

  const model = buildTaskPlanViewModel({ snapshot: planSnapshot, nowMs: BASE_MS + 50_000, m });
  expect(model.outputRateStreaming).toBe(true);
  expect(model.cardOutputRateStreaming).toBe(false);
});

it("never leaks Environment A's live estimate rate into Environment B's recent-only run", () => {
  const sharedRunId = RunId.make("run-cross-env-shared");
  const modelSelection = {
    ...v2Projection.thread.modelSelection,
    model: "cross-env-model-isolation",
  };
  const activeRun = run({
    id: sharedRunId,
    ordinal: 7,
    activeAttemptId: RunAttemptId.make("attempt-cross-env-shared"),
    rootNodeId: NodeId.make("node-cross-env-shared"),
    providerThreadId: ProviderThreadId.make("pt-cross-env-shared"),
    modelSelection,
    startedAt: at(200),
    workStartedAt: at(200),
    requestedAt: at(200),
  });

  const envAProviderTurn = {
    id: "pturn-env-a-stream" as never,
    providerThreadId: activeRun.providerThreadId!,
    nodeId: activeRun.rootNodeId!,
    runAttemptId: activeRun.activeAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running" as const,
    startedAt: at(200),
    completedAt: null,
    tokenUsage: {
      usedTokens: 2000,
      outputTokens: 120,
      updatedAt: DateTime.formatIso(at(205)),
      liveDecode: { outputTokens: 120, decodeMs: 2000 },
    },
  };
  const envAProjection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [activeRun],
    runtimeRequests: [],
    attempts: [
      {
        id: activeRun.activeAttemptId!,
        runId: activeRun.id,
        attemptOrdinal: 1,
        providerInstanceId: activeRun.providerInstanceId,
        providerThreadId: activeRun.providerThreadId!,
        providerTurnId: null,
        rootNodeId: activeRun.rootNodeId!,
        reason: "initial",
        status: "running",
        startedAt: activeRun.startedAt,
        completedAt: null,
      },
    ],
    turnItems: [],
    providerTurns: [envAProviderTurn],
  };

  const envARateDefaultScope = deriveSessionRunOutputRate(
    envAProjection,
    activeRun,
    BASE_MS + 205_000,
    undefined,
  );
  expect(envARateDefaultScope).not.toBeNull();
  expect(envARateDefaultScope?.rate).toBeCloseTo(60, 5);
  expect(envARateDefaultScope?.source).not.toBe("recent");
  const envAExplicit = deriveSessionRunOutputRate(
    envAProjection,
    activeRun,
    BASE_MS + 205_000,
    "env-cross-A",
  );
  expect(envAExplicit?.source).not.toBe("recent");

  const prevCompleted = run({
    id: RunId.make("run-env-b-prev-completed"),
    ordinal: 6,
    activeAttemptId: RunAttemptId.make("attempt-env-b-prev"),
    rootNodeId: NodeId.make("node-env-b-prev"),
    providerThreadId: ProviderThreadId.make("pt-env-b-prev"),
    modelSelection,
    status: "completed",
    startedAt: at(140),
    workStartedAt: at(140),
    requestedAt: at(140),
    completedAt: at(160),
  });
  const envBActiveRun: OrchestrationV2Run = {
    ...activeRun,
    providerThreadId: ProviderThreadId.make("pt-env-b-active"),
    activeAttemptId: RunAttemptId.make("attempt-env-b-active"),
  };
  const envBProjection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [prevCompleted, { ...envBActiveRun, id: sharedRunId }],
    runtimeRequests: [],
    attempts: [
      {
        id: prevCompleted.activeAttemptId!,
        runId: prevCompleted.id,
        attemptOrdinal: 1,
        providerInstanceId: prevCompleted.providerInstanceId,
        providerThreadId: prevCompleted.providerThreadId!,
        providerTurnId: null,
        rootNodeId: prevCompleted.rootNodeId!,
        reason: "initial",
        status: "completed",
        startedAt: prevCompleted.startedAt,
        completedAt: prevCompleted.completedAt,
      },
      {
        id: envBActiveRun.activeAttemptId!,
        runId: envBActiveRun.id,
        attemptOrdinal: 1,
        providerInstanceId: envBActiveRun.providerInstanceId,
        providerThreadId: envBActiveRun.providerThreadId!,
        providerTurnId: null,
        rootNodeId: envBActiveRun.rootNodeId!,
        reason: "initial",
        status: "running",
        startedAt: envBActiveRun.startedAt,
        completedAt: null,
      },
    ],
    turnItems: [],
    providerTurns: [
      {
        id: "pturn-env-b-prev" as never,
        providerThreadId: prevCompleted.providerThreadId!,
        nodeId: prevCompleted.rootNodeId!,
        runAttemptId: prevCompleted.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(140),
        completedAt: at(160),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 200,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 300,
        },
        tokenUsage: {
          usedTokens: 500,
          outputTokens: 300,
          updatedAt: DateTime.formatIso(at(160)),
        },
      },
    ],
  };

  const targetRun = envBProjection.runs[1]!;
  const nowMs = BASE_MS + 205_000;
  const envBOutputRate = deriveSessionRunOutputRate(
    envBProjection,
    targetRun,
    nowMs,
    "env-cross-B",
  );
  expect(envBOutputRate).not.toBeNull();
  expect(envBOutputRate?.source).toBe("recent");
  expect(envBOutputRate?.rate).toBeCloseTo(15, 5);

  const envBDetails = buildOutputRateDetails({
    projection: envBProjection,
    runId: targetRun.id,
    nowMs,
    environmentId: "env-cross-B",
    m,
  });
  expect(envBDetails.modelOutput?.value).toBeCloseTo(15, 5);
  expect(envBDetails.isStreaming).toBe(false);
  expect(envBDetails.isLive).toBe(false);
  expect(envBDetails.isSettled).toBe(false);

  const envBSnapshot = deriveSessionTaskSnapshot(envBProjection, nowMs, {
    retainCompletedPlan: true,
    environmentId: "env-cross-B",
  });
  expect(envBSnapshot.outputRate?.source).toBe("recent");
  expect(envBSnapshot.outputRateStreaming).toBe(false);
  expect(envBSnapshot.cardOutputRateStreaming).toBe(false);
});

it("exposes isSettled true only for terminal runs and false for active waiting runs", () => {
  const { projection, current, settled } = streamingFixture();
  const live = buildOutputRateDetails({
    projection,
    runId: current.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-settled-check",
    m,
  });
  expect(live.isStreaming).toBe(true);
  expect(live.isSettled).toBe(false);

  const done = buildOutputRateDetails({
    projection,
    runId: settled.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-settled-check",
    m,
  });
  expect(done.isSettled).toBe(true);
  expect(done.isStreaming).toBe(false);

  const paused = buildOutputRateDetails({
    projection: {
      ...projection,
      runtimeRequests: [request("approval-badge-wait", { status: "pending", kind: "permission" })],
    },
    runId: current.id,
    nowMs: BASE_MS + 50_000,
    environmentId: "env-settled-check",
    m,
  });
  expect(paused.isStreaming).toBe(false);
  expect(paused.isSettled).toBe(false);
  expect(paused.isLive).toBe(false);
});
