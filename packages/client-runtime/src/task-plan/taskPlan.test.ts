import {
  MessageId,
  NodeId,
  PlanId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { m } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { derivePlanSnapshot } from "../state/models.ts";
import { v2Now, v2Projection } from "../state/orchestrationV2TestFixtures.ts";
import { deriveLiveOutputProgress } from "./outputProgress.ts";
import { buildOutputRateDetails } from "./outputRateView.ts";
import { deriveSessionTaskSnapshot } from "./sessionSnapshot.ts";
import { buildTaskPlanViewModel } from "./viewModel.ts";

const BASE_MS = DateTime.toEpochMillis(v2Now);
const at = (seconds: number) => DateTime.makeUnsafe(BASE_MS + seconds * 1000);
// 14:35 after the run's work started.
const NOW_SECONDS = 875;
const nowMs = (seconds = NOW_SECONDS) => BASE_MS + seconds * 1000;
const NODE = NodeId.make("root");
const THREAD = v2Projection.thread;

function makeRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  return {
    id: RunId.make("run-1"),
    threadId: THREAD.id,
    ordinal: 1,
    providerInstanceId: THREAD.providerInstanceId,
    modelSelection: THREAD.modelSelection,
    providerThreadId: ProviderThreadId.make("provider-thread"),
    rootNodeId: NODE,
    userMessageId: MessageId.make("message"),
    activeAttemptId: RunAttemptId.make("attempt"),
    status: "running",
    requestedAt: at(0),
    startedAt: at(0),
    workStartedAt: at(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function todoArtifact(
  run: OrchestrationV2Run,
  steps: ReadonlyArray<OrchestrationV2PlanStep>,
): OrchestrationV2PlanArtifact {
  return {
    id: PlanId.make("todo"),
    threadId: THREAD.id,
    runId: run.id,
    nodeId: NODE,
    status: "active",
    kind: "todo_list",
    steps: [...steps],
  };
}

type CommandItem = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

function command(
  run: OrchestrationV2Run,
  ordinal: number,
  status: "completed" | "running",
): CommandItem {
  const stamp = at(ordinal);
  return {
    id: TurnItemId.make(`command-${ordinal}`),
    threadId: THREAD.id,
    runId: run.id,
    nodeId: NODE,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: null,
    startedAt: stamp,
    completedAt: status === "completed" ? stamp : null,
    updatedAt: stamp,
    type: "command_execution",
    input: "vp test run",
    ...(status === "completed" ? { exitCode: 0 } : {}),
  };
}

/** 94 tool items: 93 finished early, then the one still running, which the live action names. */
function toolHistory(run: OrchestrationV2Run): ReadonlyArray<OrchestrationV2TurnItem> {
  return [
    ...Array.from({ length: 93 }, (_, index) => command(run, index + 1, "completed")),
    command(run, 870, "running"),
  ];
}

const done = (id: string, text: string, minutes: number): OrchestrationV2PlanStep => ({
  id,
  text,
  status: "completed",
  durationMs: minutes * 60_000,
});
const running = (id: string, text: string, anchorSeconds: number): OrchestrationV2PlanStep => ({
  id,
  text,
  status: "running",
  durationAnchorAt: DateTime.formatIso(at(anchorSeconds)),
});
const pending = (id: string, text: string): OrchestrationV2PlanStep => ({
  id,
  text,
  status: "pending",
});

function parallelNowProjection(): OrchestrationV2ThreadProjection {
  const run = makeRun();
  return {
    ...v2Projection,
    runs: [run],
    plans: [
      todoArtifact(run, [
        done("one", "Read the sources", 7),
        done("two", "Implement the rescale helper", 7),
        done("three", "Write the unit tests", 6),
        done("four", "Fold the other views", 7),
        running("five", "Run the browser suite", NOW_SECONDS - 32),
        running("six", "Review the annotate boundary", NOW_SECONDS - 30),
        pending("seven", "Verify formatting and types"),
        pending("eight", "Write the report"),
      ]),
    ],
    turnItems: toolHistory(run),
  };
}

function pendingApproval(
  run: OrchestrationV2Run,
  createdAtSeconds: number,
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make("approval"),
    nodeId: NODE,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "permission",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: at(createdAtSeconds),
    resolvedAt: null,
  };
}

const ENVIRONMENT = "env-test";

function snapshot(projection: OrchestrationV2ThreadProjection, seconds = NOW_SECONDS) {
  return deriveSessionTaskSnapshot(projection, nowMs(seconds), {
    retainCompletedPlan: true,
    environmentId: ENVIRONMENT,
  });
}

function view(projection: OrchestrationV2ThreadProjection, seconds = NOW_SECONDS) {
  return buildTaskPlanViewModel({
    snapshot: snapshot(projection, seconds),
    nowMs: nowMs(seconds),
    m,
  });
}

it("renders parallel Now steps with their own progress and weighted segments", () => {
  const model = view(parallelNowProjection());
  expect(model.steps).toHaveLength(8);
  const nowRows = model.steps.filter((step) => step.rowKind === "now");
  expect(nowRows).toHaveLength(2);
  expect(nowRows.map((row) => row.rightText)).toEqual(["Now", "Now"]);
  // Each parallel step keeps its own clock, anchored 32s and 30s ago.
  expect(nowRows.map((row) => row.durationText?.split(" / ")[0])).toEqual(["32s", "30s"]);
  for (const row of nowRows) {
    expect(row.durationText).toContain(" / ~");
    expect(row.progressPercent).not.toBeNull();
    expect(row.progressPercent).toBeGreaterThanOrEqual(0);
    expect(row.progressPercent).toBeLessThanOrEqual(99);
  }
  expect(model.steps[0]).toMatchObject({ rowKind: "done", rightText: "7m", durationText: null });
  expect(model.steps[0]!.progressPercent).toBeNull();
  expect(model.steps.at(-1)).toMatchObject({ rowKind: "next", durationText: null });
  expect(model.segments).toHaveLength(8);
  const nextSegments = model.segments.filter((segment) => segment.tone === "next");
  expect(nextSegments.map((segment) => segment.id)).toEqual(["seven", "eight"]);
  for (const segment of nextSegments) {
    expect(segment.fillPercent).toBe(0);
    expect(segment.flexGrow).toBeGreaterThan(0);
  }
  for (const segment of model.segments.filter((item) => item.tone === "done")) {
    expect(segment.fillPercent).toBe(100);
  }
  expect(model.elapsedClockText).toBe("14:35");
  expect(model.footerElapsedText).toBe("Elapsed 14:35");
  expect(model.footerToolsText).toBe("94 tool calls");
  expect(model.stripStepsText).toBe("4/8 steps");
  expect(model.stripStepsUnitText).toBe("steps");
  expect(model.countText).toBe("4/8");
  expect(model.countTone).toBe("info");
  expect(model.etaText).toMatch(/^Reference time remaining: ~/);
  expect(model.percentText).toMatch(/^\d+%$/);
  expect(model.commandTitle).toEqual({ prefix: "Running ", command: "vp test run", suffix: "" });
  expect(model.paused).toBe(false);
  expect(model.approvalActionText).toBeNull();
});

it("keeps a finished run's plan only when asked, and never as still running", () => {
  const run = makeRun({ status: "completed", completedAt: at(NOW_SECONDS - 5) });
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [run],
    plans: [
      todoArtifact(run, [
        done("one", "Read the sources", 7),
        done("two", "Implement the rescale helper", 9),
        running("three", "Run the browser suite", NOW_SECONDS - 60),
        pending("four", "Write the report"),
      ]),
    ],
  };
  const plain = derivePlanSnapshot(projection, nowMs());
  expect(plain.todoStatus).toBe("not_provided");
  expect(plain.retainedCompletedPlan).toBe(false);
  expect(plain.steps).toEqual([]);

  const retained = derivePlanSnapshot(projection, nowMs(), { retainCompletedPlan: true });
  expect(retained.retainedCompletedPlan).toBe(true);
  expect(retained.todoStatus).toBe("provided");
  expect(retained.steps).toHaveLength(4);
  expect(retained.steps.filter((step) => step.stage === "Done")).toHaveLength(2);
  expect(retained.steps.some((step) => step.stage === "Now")).toBe(false);
  expect(retained.steps.filter((step) => step.stage === "Next")).toHaveLength(2);
  expect(retained.referenceEtaMs).toBeNull();
  const frozen = retained.steps.filter((step) => step.stage === "Next");
  expect(frozen.map((step) => step.id)).toEqual(["three", "four"]);
  for (const step of frozen) {
    expect(step).toMatchObject({
      stage: "Next",
      durationMs: null,
      durationAnchorAt: null,
      activeElapsedMs: null,
      progressPercent: 0,
      estimatedDurationMs: null,
    });
  }

  const model = view(projection);
  expect(model.retained).toBe(true);
  expect(model.steps.map((step) => step.rowKind)).toEqual(["done", "done", "next", "next"]);
  expect(model.steps.some((step) => step.rowKind === "now" || step.rowKind === "now_paused")).toBe(
    false,
  );
  expect(model.steps[0]!.rightText).toBe("7m");
  expect(model.steps[2]!.rightText).toBe("–");
  expect(model.etaText).toBe("Previous turn plan");
  expect(model.percentValue).toBeGreaterThan(0);
  expect(model.percentValue).toBeLessThan(100);
  expect(model.complete).toBe(false);
  expect(model.footerElapsedText).toBe("Elapsed 14:30");
  expect(model.showElapsed).toBe(true);

  const allDone = todoArtifact(run, [
    done("one", "Read the sources", 7),
    done("two", "Write the report", 9),
  ]);
  const finishedModel = view({ ...projection, plans: [allDone] });
  expect(finishedModel.complete).toBe(true);
  expect(finishedModel.percentText).toBe("100%");
  expect(finishedModel.countTone).toBe("success");
  expect(finishedModel.titleText).toBe("All steps complete");
});

it("freezes a paused step's timer while a working one keeps counting", () => {
  const run = makeRun();
  const projection = (
    requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ): OrchestrationV2ThreadProjection => ({
    ...v2Projection,
    runs: [run],
    runtimeRequests: requests,
    plans: [
      todoArtifact(run, [
        done("one", "Read the sources", 7),
        done("two", "Implement the rescale helper", 7),
        running("three", "Run the browser suite", NOW_SECONDS - 32),
        pending("four", "Write the report"),
      ]),
    ],
    turnItems: toolHistory(run),
  });
  const pausedProjection = projection([pendingApproval(run, NOW_SECONDS - 17)]);
  const first = view(pausedProjection);
  expect(first.paused).toBe(true);
  expect(first.countTone).toBe("warning");
  expect(first.etaText).toBe("ETA paused");
  expect(first.titleText).toBe("Needs you");
  expect(first.approvalActionText).toBe("Handle approval");
  const pausedRow = first.steps[2]!;
  expect(pausedRow.rowKind).toBe("now_paused");
  expect(pausedRow.rightText).toBe("Needs you");
  const later = view(pausedProjection, NOW_SECONDS + 10).steps[2]!;
  expect(later.durationText).toBe(pausedRow.durationText);
  // The request arrived 17s before "now": the strip and footer hold there, not at the clock.
  expect(first.elapsedClockText).toBe("14:18");
  expect(first.footerElapsedText).toBe("Elapsed 14:18");
  expect(view(pausedProjection, NOW_SECONDS + 10).elapsedClockText).toBe("14:18");

  const resumed = projection([
    { ...pendingApproval(run, NOW_SECONDS - 17), status: "resolved", resolvedAt: at(NOW_SECONDS) },
  ]);
  expect(view(resumed, NOW_SECONDS + 10).elapsedClockText).toBe("14:45");

  const working = projection([]);
  const workingFirst = view(working).steps[2]!;
  const workingLater = view(working, NOW_SECONDS + 10).steps[2]!;
  expect(workingFirst.rowKind).toBe("now");
  expect(workingFirst.durationText).toMatch(/^32s \/ ~/);
  expect(workingLater.durationText).toMatch(/^42s \/ ~/);
  expect(workingLater.durationText).not.toBe(workingFirst.durationText);
});

it("explains a run without a plan, differently once nothing runs", () => {
  const run = makeRun();
  const active: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [run],
    turnItems: toolHistory(run),
  };
  const activeModel = view(active);
  expect(activeModel.todoProvided).toBe(false);
  expect(activeModel.emptyText).toBe("Waiting for this run's plan");
  expect(activeModel.steps).toEqual([]);
  expect(activeModel.segments).toEqual([]);
  expect(activeModel.countText).toBeNull();
  expect(activeModel.percentText).toBeNull();
  expect(activeModel.etaText).toBeNull();

  const idleModel = view({ ...v2Projection, runs: [], turnItems: [] });
  expect(idleModel.todoProvided).toBe(false);
  expect(idleModel.emptyText).toBe("Todo not provided");
  expect(idleModel.titleText).toBe("Idle");
  expect(idleModel.statusTone).toBe("neutral");
  expect(idleModel.spinning).toBe(false);
  expect(idleModel.footerElapsedText).toBeNull();
  expect(idleModel.elapsedClockText).toBeNull();
  expect(idleModel.showElapsed).toBe(false);
});

function finishedRun(
  id: string,
  ordinal: number,
  startSeconds: number,
  endSeconds: number,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return makeRun({
    id: RunId.make(id),
    ordinal,
    userMessageId: MessageId.make(`${id}-message`),
    activeAttemptId: RunAttemptId.make(`${id}-attempt`),
    status: "completed",
    requestedAt: at(startSeconds),
    startedAt: at(startSeconds),
    workStartedAt: at(startSeconds),
    completedAt: at(endSeconds),
    ...overrides,
  });
}

// Rate history is keyed by run id, so each test's run gets its own to keep that state apart.
function liveRun(id: string): OrchestrationV2Run {
  return makeRun({
    id: RunId.make(id),
    userMessageId: MessageId.make(`${id}-message`),
    activeAttemptId: RunAttemptId.make(`${id}-attempt`),
  });
}

function toolsOf(run: OrchestrationV2Run, count: number): ReadonlyArray<CommandItem> {
  return Array.from({ length: count }, (_, index) => ({
    ...command(run, index + 1, "completed"),
    id: TurnItemId.make(`${run.id}-tool-${index}`),
  }));
}

it("reports a retained plan's footer from its own run, not the latest run or a rolled-back one", () => {
  const planned = finishedRun("run-planned", 1, 0, 60);
  const brief = finishedRun("run-brief", 2, 100, 105);
  const rolledBack = finishedRun("run-rolled-back", 3, 200, 210, { status: "rolled_back" });
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [planned, brief, rolledBack],
    plans: [
      todoArtifact(planned, [
        done("one", "Read the sources", 7),
        done("two", "Implement the helper", 9),
        done("three", "Write the report", 4),
      ]),
    ],
    turnItems: [...toolsOf(planned, 3), ...toolsOf(brief, 1), ...toolsOf(rolledBack, 5)],
  };
  const state = snapshot(projection, 300);
  expect(state.latestRun?.id).toBe(brief.id);
  expect(state.cardRun?.id).toBe(planned.id);
  expect(state.historicalPlan).toBe(true);
  expect(state.toolCount).toBe(3);
  expect(state.endedElapsedMs).toBe(60_000);
  const model = view(projection, 300);
  expect(model.steps.map((step) => step.rowKind)).toEqual(["done", "done", "done"]);
  expect(model.countText).toBe("3/3");
  expect(model.footerToolsText).toBe("3 tool calls");
  expect(model.footerElapsedText).toBe("Elapsed 1:00");
  expect(model.elapsedClockText).toBe("1:00");

  const latestOnly = view({ ...projection, plans: [] }, 300);
  expect(latestOnly.steps).toEqual([]);
  expect(latestOnly.footerToolsText).toBe("1 tool calls");
  expect(latestOnly.footerElapsedText).toBe("Elapsed 0:05");
});

function attemptOf(run: OrchestrationV2Run): OrchestrationV2RunAttempt {
  return {
    id: run.activeAttemptId!,
    runId: run.id,
    attemptOrdinal: 1,
    providerInstanceId: run.providerInstanceId,
    providerThreadId: run.providerThreadId!,
    providerTurnId: null,
    rootNodeId: NODE,
    reason: "initial",
    status: run.status === "running" ? "running" : "completed",
    startedAt: run.startedAt,
    completedAt: run.completedAt,
  };
}

function providerTurn(
  run: OrchestrationV2Run,
  overrides: Partial<OrchestrationV2ProviderTurn> = {},
): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(`turn-${run.id}`),
    providerThreadId: run.providerThreadId!,
    nodeId: NODE,
    runAttemptId: run.activeAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running",
    startedAt: at(10),
    completedAt: null,
    ...overrides,
  };
}

function reply(
  run: OrchestrationV2Run,
  firstDeltaSeconds: number,
  lastDeltaSeconds: number,
): Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> {
  return {
    id: TurnItemId.make(`reply-${run.id}`),
    threadId: THREAD.id,
    runId: run.id,
    nodeId: NODE,
    providerThreadId: run.providerThreadId,
    providerTurnId: ProviderTurnId.make(`turn-${run.id}`),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: at(firstDeltaSeconds),
    completedAt: at(lastDeltaSeconds),
    updatedAt: at(lastDeltaSeconds),
    type: "assistant_message",
    messageId: MessageId.make(`reply-${run.id}-message`),
    text: "Done.",
    streaming: false,
    outputTiming: {
      firstDeltaAtMs: nowMs(firstDeltaSeconds),
      lastDeltaAtMs: nowMs(lastDeltaSeconds),
    },
  };
}

it("marks a live output rate as an estimate and a settled measured one as measured", () => {
  const run = liveRun("run-live");
  const live: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [run],
    attempts: [attemptOf(run)],
    providerTurns: [
      providerTurn(run, {
        tokenUsage: {
          usedTokens: 1000,
          outputTokens: 120,
          updatedAt: DateTime.formatIso(at(12)),
          liveDecode: { outputTokens: 120, decodeMs: 2000 },
        },
      }),
    ],
  };
  const liveModel = view(live, 20);
  expect(liveModel.outputRateText).toBe("~60 tok/s");
  expect(liveModel.outputRateActionLabel).toBe("Output rate");

  const settledRun = finishedRun("run-settled", 1, 0, 30);
  const settled: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [settledRun],
    attempts: [attemptOf(settledRun)],
    providerTurns: [
      providerTurn(settledRun, {
        status: "completed",
        completedAt: at(30),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 1000,
          cachedInputTokens: 380,
          cacheCreationTokens: 0,
          outputTokens: 300,
        },
      }),
    ],
    turnItems: [reply(settledRun, 10, 20)],
  };
  const settledModel = view(settled, 60);
  expect(settledModel.outputRateText).toBe("15 tok/s");
  const details = buildOutputRateDetails({
    projection: settled,
    runId: settledRun.id,
    nowMs: nowMs(60),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(details.modelOutput).toEqual({ text: "15 tok/s", estimated: false, value: 15 });
  expect(details.modelOutputCaption).toBe("Decode time (excludes tools, waits & TTFT)");
  expect(details.turnAvg).toEqual({ text: "10 tok/s", estimated: false, value: 10 });
  expect(details.tokensText).toBe("1,300 tokens");
  expect(details.cacheText).toBe("38%");
  expect(details.missingText).toBeNull();
  expect(details.latestResponseText).toBeNull();
});

it("never fills an output-rate sample that does not exist", () => {
  const quiet = liveRun("run-quiet");
  const pending: OrchestrationV2ThreadProjection = { ...v2Projection, runs: [quiet] };
  expect(snapshot(pending, 20).outputRate).toBeNull();
  expect(view(pending, 20).outputRateText).toBeNull();
  const waiting = buildOutputRateDetails({
    projection: pending,
    runId: quiet.id,
    nowMs: nowMs(20),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(waiting.modelOutput).toBeNull();
  expect(waiting.turnAvg).toBeNull();
  expect(waiting.tokensText).toBeNull();
  expect(waiting.cacheText).toBeNull();
  expect(waiting.context).toBeNull();
  expect(waiting.missingText).toBe("Pending settlement");

  const finished = finishedRun("run-finished", 1, 0, 30);
  const unavailable = buildOutputRateDetails({
    projection: { ...v2Projection, runs: [finished] },
    runId: finished.id,
    nowMs: nowMs(60),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(unavailable.modelOutput).toBeNull();
  expect(unavailable.turnAvg).toBeNull();
  expect(unavailable.tokensText).toBeNull();
  expect(unavailable.cacheText).toBeNull();
  expect(unavailable.missingText).toBe("Usage unavailable");
});

it("reads the context window from the active provider thread's latest usage", () => {
  const run = finishedRun("run-context", 1, 0, 30);
  const providerThread: OrchestrationV2ProviderThread = {
    id: run.providerThreadId!,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: run.providerInstanceId,
    providerSessionId: null,
    appThreadId: THREAD.id,
    ownerNodeId: NODE,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(30),
  };
  const details = buildOutputRateDetails({
    runId: run.id,
    projection: {
      ...v2Projection,
      thread: { ...THREAD, activeProviderThreadId: providerThread.id },
      runs: [run],
      attempts: [attemptOf(run)],
      providerThreads: [providerThread],
      providerTurns: [
        providerTurn(run, {
          status: "completed",
          completedAt: at(30),
          tokenUsage: {
            usedTokens: 83_200,
            maxTokens: 200_000,
            updatedAt: DateTime.formatIso(at(30)),
          },
        }),
      ],
    },
    nowMs: nowMs(60),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(details.context).toEqual({ text: "83,200 / 200,000 · 41.6%", usedPercent: 41.6 });
  expect(details.tokensText).toBeNull();
});

function liveRunFrom(id: string, startSeconds: number): OrchestrationV2Run {
  return makeRun({
    id: RunId.make(id),
    ordinal: 2,
    userMessageId: MessageId.make(`${id}-message`),
    activeAttemptId: RunAttemptId.make(`${id}-attempt`),
    requestedAt: at(startSeconds),
    startedAt: at(startSeconds),
    workStartedAt: at(startSeconds),
  });
}

function openRequest(
  id: string,
  createdAtSeconds: number,
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest {
  return {
    ...pendingApproval(makeRun(), createdAtSeconds),
    id: RuntimeRequestId.make(id),
    ...overrides,
  };
}

function subtaskNode(run: OrchestrationV2Run): OrchestrationV2ExecutionNode {
  return {
    id: NodeId.make(`node-${run.id}`),
    threadId: THREAD.id,
    runId: run.id,
    parentNodeId: NODE,
    rootNodeId: NODE,
    kind: "subagent",
    status: "waiting",
    countsForRun: true,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: RuntimeRequestId.make(`node-request-${run.id}`),
    checkpointScopeId: null,
    startedAt: at(100),
    completedAt: null,
  };
}

function twoTurnProjection(
  requests: readonly OrchestrationV2RuntimeRequest[],
): OrchestrationV2ThreadProjection {
  return {
    ...v2Projection,
    runs: [finishedRun("run-earlier", 1, 0, 60), liveRunFrom("run-current", 100)],
    runtimeRequests: requests,
  };
}

it("lets an earlier run's open request neither pause the current run nor zero its clock", () => {
  const projection = twoTurnProjection([openRequest("stale", 10)]);
  const state = snapshot(projection, 110);
  expect(state.activity.phase).toBe("working");
  expect(state.pausedAtMs).toBeNull();
  const model = view(projection, 110);
  expect(model.elapsedClockText).toBe("0:10");
  expect(model.titleText).toBe("Thinking");
});

it("counts live output through a stale approval but excludes a wait belonging to this run", () => {
  const run = liveRunFrom("run-current", 100);
  const projection: OrchestrationV2ThreadProjection = {
    ...twoTurnProjection([openRequest("previous-approval", 10)]),
    attempts: [attemptOf(run)],
    providerTurns: [
      providerTurn(run, {
        startedAt: at(100),
        tokenUsage: {
          usedTokens: 1000,
          outputTokens: 300,
          updatedAt: DateTime.formatIso(at(120)),
        },
      }),
    ],
  };
  expect(view(projection, 120).outputRateText).toBe("~15 tok/s");
  const waiting = { ...projection, runtimeRequests: [openRequest("current-approval", 100)] };
  expect(snapshot(waiting, 120).activity.phase).toBe("needs_you");
  expect(deriveLiveOutputProgress(waiting, run)?.activeMs).toBe(0);
});

it("shows no rate for a short settled response without an eligible live sample", () => {
  const run = liveRunFrom("short-provider", 100);
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [run],
    attempts: [attemptOf(run)],
    providerTurns: [
      providerTurn(run, {
        startedAt: at(100),
        status: "completed",
        completedAt: at(100.8),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 1200,
          outputTokens: 150,
          cachedInputTokens: 120,
        },
      }),
    ],
  };
  const environmentId = "env-short-provider";
  for (const seconds of [102, 103]) {
    const currentTime = nowMs(seconds);
    const model = buildTaskPlanViewModel({
      snapshot: deriveSessionTaskSnapshot(projection, currentTime, { environmentId }),
      nowMs: currentTime,
      m,
    });
    const details = buildOutputRateDetails({
      projection,
      runId: run.id,
      nowMs: currentTime,
      environmentId,
      m,
    });
    expect(model.outputRateText).toBeNull();
    expect(model.cardOutputRateText).toBeNull();
    expect(details.modelOutput).toBeNull();
    expect(details.turnAvg).toBeNull();
  }
});

it("holds the current run's clock at its own request when an earlier one is open too", () => {
  const projection = twoTurnProjection([openRequest("stale", 10), openRequest("fresh", 105)]);
  const state = snapshot(projection, 110);
  expect(state.activity.phase).toBe("needs_you");
  expect(state.pausedAtMs).toBe(nowMs(105));
  expect(view(projection, 110).elapsedClockText).toBe("0:05");
  expect(view(projection, 120).elapsedClockText).toBe("0:05");
});

it("still holds at a subtask's request raised inside the current run", () => {
  const current = liveRunFrom("run-current", 100);
  const node = subtaskNode(current);
  const projection: OrchestrationV2ThreadProjection = {
    ...twoTurnProjection([openRequest("subtask", 106, { nodeId: node.id })]),
    nodes: [node],
  };
  const state = snapshot(projection, 110);
  expect(state.activity.phase).toBe("needs_you");
  expect(state.pausedAtMs).toBe(nowMs(106));
  expect(view(projection, 110).elapsedClockText).toBe("0:06");
  expect(view(projection, 130).elapsedClockText).toBe("0:06");
});

it("ignores a request raised on another run's provider turn, even at the current run's node", () => {
  const earlier = finishedRun("run-earlier", 1, 0, 60);
  const current = liveRunFrom("run-current", 100);
  const foreignTurn = providerTurn(earlier, { status: "completed", completedAt: at(60) });
  const projection: OrchestrationV2ThreadProjection = {
    ...twoTurnProjection([openRequest("foreign", 107, { providerTurnId: foreignTurn.id })]),
    attempts: [attemptOf(earlier), attemptOf(current)],
    providerTurns: [foreignTurn],
  };
  const state = snapshot(projection, 110);
  expect(state.activity.phase).toBe("working");
  expect(state.pausedAtMs).toBeNull();
  expect(view(projection, 110).elapsedClockText).toBe("0:10");
  expect(view(projection, 118).elapsedClockText).toBe("0:18");
});

it("keeps an earlier plan's rate and details on its own run while the strip shows the latest", () => {
  const planned = finishedRun("run-planned", 1, 0, 30);
  const latest = finishedRun("run-latest", 2, 100, 120);
  const settledUsage = (outputTokens: number) => ({
    usageScope: "main_agent" as const,
    usageStatus: "complete" as const,
    hasSubagents: false,
    inputTokens: 1000,
    cachedInputTokens: 380,
    cacheCreationTokens: 0,
    outputTokens,
  });
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [planned, latest],
    plans: [
      todoArtifact(planned, [
        done("one", "Read the sources", 7),
        done("two", "Write the report", 9),
      ]),
    ],
    attempts: [attemptOf(planned), attemptOf(latest)],
    providerTurns: [
      providerTurn(planned, {
        status: "completed",
        completedAt: at(30),
        turnTokenUsage: settledUsage(300),
      }),
      providerTurn(latest, {
        status: "completed",
        completedAt: at(120),
        turnTokenUsage: settledUsage(1000),
      }),
    ],
    turnItems: [reply(planned, 10, 20), reply(latest, 110, 120)],
  };
  const state = snapshot(projection, 200);
  expect(state.historicalPlan).toBe(true);
  expect(state.outputRate?.rate).toBe(100);
  expect(state.cardOutputRate?.rate).toBe(15);
  const model = view(projection, 200);
  expect(model.stripTitleText).toBe("Previous turn plan");
  expect(model.outputRateText).toBe("100 tok/s");
  expect(model.outputRateRunId).toBe(latest.id);
  expect(model.cardOutputRateText).toBe("15 tok/s");
  expect(model.cardOutputRateRunId).toBe(planned.id);
  expect(model.footerToolsText).toBe("0 tool calls");
  const plannedDetails = buildOutputRateDetails({
    projection,
    runId: planned.id,
    nowMs: nowMs(200),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(plannedDetails.modelOutput).toEqual({ text: "15 tok/s", estimated: false, value: 15 });
  const latestDetails = buildOutputRateDetails({
    projection,
    runId: latest.id,
    nowMs: nowMs(200),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(latestDetails.modelOutput).toEqual({ text: "100 tok/s", estimated: false, value: 100 });
});

it("labels partly settled usage instead of passing its sum off as the whole run", () => {
  const run = liveRunFrom("run-partial", 0);
  const settledTurn = providerTurn(run, {
    id: ProviderTurnId.make("turn-partial-1"),
    status: "completed",
    completedAt: at(30),
    turnTokenUsage: {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 1000,
      cachedInputTokens: 380,
      cacheCreationTokens: 0,
      outputTokens: 300,
    },
  });
  const streamingTurn = providerTurn(run, {
    id: ProviderTurnId.make("turn-partial-2"),
    ordinal: 2,
    startedAt: at(31),
    tokenUsage: {
      usedTokens: 1500,
      inputTokens: 1200,
      outputTokens: 300,
      updatedAt: DateTime.formatIso(at(40)),
    },
  });
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [run],
    attempts: [attemptOf(run)],
    providerTurns: [settledTurn, streamingTurn],
  };
  const details = buildOutputRateDetails({
    projection,
    runId: run.id,
    nowMs: nowMs(45),
    environmentId: ENVIRONMENT,
    m,
  });
  expect(details.missingText).toBe("Partially settled");
  expect(details.tokensText).toBeNull();
  expect(details.cacheText).toBeNull();
  expect(details.latestResponseTitle).toBe("Latest response");
  expect(details.latestResponseText).toBe("1,500 tokens");
});
