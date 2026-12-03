import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import stylesheet from "~/index.css?inline";

import { act, fakeTimers, render } from "../../../test/render";
import * as plansCore from "../core/plans";
import { DockRuntime, type DockSnapshot } from "./panelContext";
import { ComposerTaskPlan, panelDefinition } from "../panels/session-glance";

vi.mock("../core/plans", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/plans")>();
  return { ...actual, estimatePlanTiming: vi.fn(actual.estimatePlanTiming) };
});

const snapshot: DockSnapshot = {
  threadMeta: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") },
  currentRun: {
    runId: RunId.make("current"),
    status: "complete",
    elapsedMs: 1000,
    queueMs: 0,
    waitingUserMs: 0,
    toolMs: 0,
    activeWorkMs: 1000,
    tokenUsage: {
      inputTokens: 811,
      cachedInputTokens: 738,
      cacheWriteInputTokens: 0,
      uncachedInputTokens: 73,
      outputTokens: 89,
      reasoningOutputTokens: null,
    },
    otherUsage: [],
    isLocalCommandOnly: false,
    cacheHitRate: 0.91,
    turnAvgOutputTps: 89,
    activeOutputTps: 89,
  },
  contextWindow: null,
  latestResponseTokens: null,
  liveOutputProgress: null,
  recentRuns: [],
  plans: {
    todoStatus: "provided",
    todoScope: "current",
    todoRunOrdinal: 17,
    overallPercent: 37,
    referenceEtaMs: null,
    proposedPlan: null,
    steps: [
      {
        id: "a",
        label: "Read source",
        stage: "Done",
        durationMs: null,
        durationAnchorAt: null,
        activeElapsedMs: null,
        progressPercent: 100,
        weight: 0.7,
        estimatedDurationMs: null,
      },
      {
        id: "b",
        label: "Run checks",
        stage: "Now",
        durationMs: null,
        durationAnchorAt: null,
        activeElapsedMs: null,
        progressPercent: 0,
        weight: 1.2,
        estimatedDurationMs: null,
      },
    ],
  },
  activity: {
    phase: "working",
    changedPaths: [],
    files: [],
    subagents: [],
    childLinks: [],
    verification: "unknown",
    activeTool: null,
    liveAction: null,
    toolCount: 0,
  },
};

function footer(
  data: DockSnapshot,
  runStartedAtMs: number | null = null,
  readLiveTps?: (nowMs: number) => number | null,
) {
  const value = {
    snapshot: data,
    runOrdinal: 17,
    runStartedAtMs,
    cwd: undefined,
    ...(readLiveTps === undefined ? {} : { readLiveTps }),
  };
  return (
    <DockRuntime value={value}>
      <div className="@container/dock-bar">{panelDefinition.renderComposerBar?.(data)}</div>
    </DockRuntime>
  );
}

it("keeps the run number, Todo and settled token metrics without repeating the output rate", async () => {
  await using screen = await render(footer(snapshot));
  await expect.element(screen.getByText("Run 17")).toBeVisible();
  await expect.element(screen.getByText("1/2 steps")).toBeVisible();
  await expect.element(screen.getByText("This run: 900 tokens")).toBeVisible();
  await expect.element(screen.getByText("Cache hit 91%")).toBeVisible();
  await expect.element(screen.getByText("89 tok/s")).not.toBeInTheDocument();
});

it("does not turn a pending run into zero usage or display a stale rate", async () => {
  const run = snapshot.currentRun!;
  await using screen = await render(
    footer({
      ...snapshot,
      currentRun: {
        ...run,
        status: "pending",
        tokenUsage: null,
        cacheHitRate: null,
        turnAvgOutputTps: null,
        activeOutputTps: null,
      },
    }),
  );
  await expect.element(screen.getByText("Pending settlement")).toBeVisible();
  await expect.element(screen.getByText(/tok\/s|This run:|Cache hit/)).not.toBeInTheDocument();
});

it("shows elapsed time, an updated Todo and the latest response while the run is still pending", async () => {
  const run = snapshot.currentRun!;
  const pending = {
    ...snapshot,
    latestResponseTokens: 120,
    currentRun: {
      ...run,
      status: "pending" as const,
      tokenUsage: null,
      cacheHitRate: null,
      turnAvgOutputTps: null,
      activeOutputTps: null,
    },
  };
  await using screen = await render(footer(snapshot));
  using _timers = fakeTimers({ now: 6000 });
  await screen.rerender(footer(pending, 3000));
  await expect.element(screen.getByText("3s", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Latest response: 120 tokens")).toBeVisible();

  await act(() => vi.advanceTimersByTime(1000));
  await expect.element(screen.getByText("4s", { exact: true })).toBeVisible();
  await screen.rerender(
    footer(
      {
        ...pending,
        latestResponseTokens: 145,
        plans: {
          ...pending.plans,
          steps: pending.plans.steps.map((step) => ({ ...step, stage: "Done" as const })),
        },
      },
      3000,
    ),
  );
  await expect.element(screen.getByText("2/2 steps")).toBeVisible();
  await expect.element(screen.getByText("Latest response: 145 tokens")).toBeVisible();
  await expect.element(screen.getByText(/tok\/s|This run:|Cache hit/)).not.toBeInTheDocument();

  await screen.rerender(footer(snapshot));
  await expect.element(screen.getByText("This run: 900 tokens")).toBeVisible();
  await expect.element(screen.getByText(/Latest response:|^4s$/)).not.toBeInTheDocument();
});

it("shows live objective action in the footer and waiting state in task coordination when no Todo exists for the new run", async () => {
  const active: DockSnapshot = {
    ...snapshot,
    plans: {
      todoStatus: "not_provided",
      todoScope: "none",
      todoRunOrdinal: null,
      overallPercent: 0,
      referenceEtaMs: null,
      proposedPlan: null,
      steps: [],
    },
    activity: {
      ...snapshot.activity,
      phase: "working",
      files: [{ path: "apps/web/src/custom-dock/core/plans.ts", additions: 12, deletions: 2 }],
      changedPaths: ["apps/web/src/custom-dock/core/plans.ts"],
      liveAction: { kind: "file_change", detail: "plans.ts" },
      toolCount: 2,
    },
  };
  await using screen = await render(
    <DockRuntime
      value={{
        snapshot: active,
        runOrdinal: 18,
        runStartedAtMs: null,
        cwd: undefined,
      }}
    >
      <div className="@container/dock-bar">{panelDefinition.renderComposerBar?.(active)}</div>
      <ComposerTaskPlan snapshot={active} />
    </DockRuntime>,
  );
  await expect.element(screen.getByText("Run 18")).toBeVisible();
  await expect.element(screen.getByText("Editing plans.ts").first()).toBeVisible();
  await expect.element(screen.getByText("Waiting for this run's plan")).toBeVisible();
  await expect.element(screen.getByText("2 tool calls")).toBeVisible();
  await expect.element(screen.getByText("1 files changed")).toBeVisible();
  await expect.element(screen.getByText(/steps/)).not.toBeInTheDocument();
});

it("does not repeat live output rate or context usage in the footer", async () => {
  const live: DockSnapshot = {
    ...snapshot,
    contextWindow: {
      usedTokens: 124_000,
      maxTokens: 200_000,
      usedPercentage: 62,
      remainingTokens: 76_000,
      autoCompactThreshold: 180_000,
    },
    latestResponseTokens: 120,
    liveOutputProgress: {
      outputTokens: 120,
      activeMs: 3000,
      startedAtMs: 3000,
      reportedAtMs: 6000,
    },
    currentRun: {
      ...snapshot.currentRun!,
      status: "pending",
      tokenUsage: null,
      cacheHitRate: null,
      turnAvgOutputTps: null,
      activeOutputTps: null,
    },
  };
  using _timers = fakeTimers({ now: 6000 });
  const readLiveTps = vi.fn(() => 85);
  await using screen = await render(footer(live, 3000, readLiveTps));
  await expect.element(screen.getByText("Run 17")).toBeVisible();
  await expect.element(screen.getByText(/tok\/s|62%|124K\/200K/)).not.toBeInTheDocument();
  expect(readLiveTps).not.toHaveBeenCalled();
});

it("renders weighted plan segments and keeps them event-driven while step timers pause on user wait", async () => {
  const styles = document.createElement("style");
  styles.textContent = stylesheet;
  document.head.append(styles);
  using _styles = { [Symbol.dispose]: () => styles.remove() };
  const planSnapshot: DockSnapshot = {
    ...snapshot,
    activity: {
      ...snapshot.activity,
      liveAction: { kind: "command", detail: "npm test" },
      toolCount: 9,
      files: [{ path: "launcher.ts" }],
    },
    plans: {
      todoStatus: "provided",
      todoScope: "current",
      todoRunOrdinal: 17,
      overallPercent: 20,
      referenceEtaMs: 28_000,
      proposedPlan: null,
      steps: [
        {
          id: "step-1",
          label: "定位任务统筹代码",
          stage: "Done",
          durationMs: 7000,
          durationAnchorAt: null,
          activeElapsedMs: null,
          progressPercent: 100,
          weight: 0.7,
          estimatedDurationMs: 7000,
        },
        {
          id: "step-2",
          label: "实现精准进度计算",
          stage: "Now",
          durationMs: null,
          durationAnchorAt: new Date(8000).toISOString(),
          activeElapsedMs: 2000,
          progressPercent: 0,
          weight: 1.65,
          estimatedDurationMs: 16_500,
        },
        {
          id: "step-3",
          label: "运行单测与类型验证",
          stage: "Next",
          durationMs: null,
          durationAnchorAt: null,
          activeElapsedMs: null,
          progressPercent: 0,
          weight: 1.2,
          estimatedDurationMs: 12_000,
        },
      ],
    },
  };

  using _timers = fakeTimers({ now: 10_000 });
  await using screen = await render(
    <DockRuntime
      value={{
        snapshot: planSnapshot,
        runOrdinal: 17,
        runStartedAtMs: 1000,
        cwd: undefined,
      }}
    >
      <ComposerTaskPlan snapshot={planSnapshot} />
    </DockRuntime>,
  );

  const overall = screen.getByRole("progressbar", { name: "1/3" });
  const activeStep = screen.getByRole("progressbar", { name: "实现精准进度计算" });
  const segments = () =>
    Array.from(overall.element().querySelectorAll<HTMLElement>("[data-plan-segment]"));
  const fills = () => segments().map((segment) => segment.querySelector<HTMLElement>("div"));
  await expect.element(overall).toHaveAttribute("aria-valuenow", "20");
  expect(segments().map((segment) => segment.dataset.planSegment)).toEqual([
    "step-1",
    "step-2",
    "step-3",
  ]);
  const widths = segments().map((segment) => segment.getBoundingClientRect().width);
  expect(widths[1]! / widths[0]!).toBeCloseTo(1.65 / 0.7, 1);
  expect(widths[2]! / widths[0]!).toBeCloseTo(1.2 / 0.7, 1);
  expect(fills().map((fill) => fill?.style.width ?? "0%")).toEqual(["100%", "0%", "0%"]);
  await expect.element(activeStep).toHaveAttribute("aria-valuenow", "0");
  await expect.element(screen.getByRole("heading", { name: "Running npm test" })).toBeVisible();
  await expect.element(screen.getByText("9 tool calls")).toBeVisible();
  await expect.element(screen.getByText("1 files changed")).toBeVisible();
  await expect.element(screen.getByText(/^Elapsed/)).toBeVisible();
  await expect.element(screen.getByText("0:09", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("2s / ~16s")).toBeVisible();
  await expect.element(screen.getByText("~12s")).toBeVisible();

  // Wall-clock ticks advance elapsed time and self-calibrate overrun estimates,
  // but never creep overall or step progress bars toward 95%.
  await act(() => vi.advanceTimersByTime(25_000));
  await expect.element(overall).toHaveAttribute("aria-valuenow", "20");
  await expect.element(activeStep).toHaveAttribute("aria-valuenow", "0");
  expect(fills()[1]?.style.width).toBe("0%");
  await expect.element(screen.getByText(/27s \/ ~\d+s/)).toBeVisible();
  await expect.element(screen.getByText("0:34", { exact: true })).toBeVisible();

  // Real execution events advance step and overall progress immediately.
  const progressed: DockSnapshot = {
    ...planSnapshot,
    plans: {
      ...planSnapshot.plans,
      overallPercent: 48,
      steps: planSnapshot.plans.steps.map((step) =>
        step.id === "step-2" ? { ...step, activeElapsedMs: 27_000, progressPercent: 60 } : step,
      ),
    },
  };
  await screen.rerender(
    <DockRuntime
      value={{
        snapshot: progressed,
        runOrdinal: 17,
        runStartedAtMs: 1000,
        cwd: undefined,
      }}
    >
      <ComposerTaskPlan snapshot={progressed} />
    </DockRuntime>,
  );
  await expect.element(overall).toHaveAttribute("aria-valuenow", "48");
  await expect.element(activeStep).toHaveAttribute("aria-valuenow", "60");
  expect(fills()[1]?.style.width).toBe("60%");
  const runningColor = getComputedStyle(fills()[1]!).backgroundColor;
  expect(runningColor).not.toBe(getComputedStyle(fills()[0]!).backgroundColor);

  // Waiting on user input pauses active step elapsed ticking.
  const pausedSnapshot: DockSnapshot = {
    ...progressed,
    activity: {
      ...progressed.activity,
      phase: "needs_you",
    },
  };
  await screen.rerender(
    <DockRuntime
      value={{
        snapshot: pausedSnapshot,
        runOrdinal: 17,
        runStartedAtMs: 1000,
        cwd: undefined,
      }}
    >
      <ComposerTaskPlan snapshot={pausedSnapshot} />
    </DockRuntime>,
  );
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(screen.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await expect.element(screen.getByText("ETA paused")).toBeVisible();
  await expect.element(overall).toHaveAttribute("aria-valuenow", "48");
  expect(fills()[1]?.style.width).toBe("60%");
  expect(getComputedStyle(fills()[1]!).backgroundColor).not.toBe(runningColor);
  await expect.element(screen.getByText(/27s \//)).toBeVisible();
  await screen.rerender(
    <DockRuntime
      value={{
        snapshot: pausedSnapshot,
        runOrdinal: 17,
        runStartedAtMs: 1000,
        cwd: undefined,
      }}
    >
      <ComposerTaskPlan
        snapshot={{
          ...pausedSnapshot,
          activity: { ...pausedSnapshot.activity, toolCount: 10 },
        }}
      />
    </DockRuntime>,
  );
  await expect.element(screen.getByText(/27s \//)).toBeVisible();

  const complete: DockSnapshot = {
    ...progressed,
    plans: {
      ...progressed.plans,
      todoStatus: "provided",
      todoScope: "current",
      todoRunOrdinal: 17,
      overallPercent: 100,
      referenceEtaMs: 0,
      steps: progressed.plans.steps.map((step, index) => ({
        ...step,
        stage: "Done" as const,
        durationMs: index === 0 ? 420 : step.durationMs,
      })),
    },
  };
  await screen.rerender(<ComposerTaskPlan snapshot={complete} />);
  const finished = screen.getByRole("progressbar", { name: "3/3" });
  await expect.element(finished).toHaveAttribute("aria-valuenow", "100");
  expect(
    Array.from(
      finished.element().querySelectorAll<HTMLElement>("[data-plan-segment] > div"),
      (fill) => fill.style.width,
    ),
  ).toEqual(["100%", "100%", "100%"]);
  await expect.element(screen.getByText("0.4s", { exact: true })).toBeVisible();
  await expect.element(activeStep).not.toBeInTheDocument();
  await expect.element(screen.getByRole("heading", { name: "All steps complete" })).toBeVisible();
});

it("hoists estimatePlanTiming to a single computation per second tick across many steps", async () => {
  const estimateSpy = vi.mocked(plansCore.estimatePlanTiming);
  const manySteps = [
    {
      id: "step-done",
      label: "Done step",
      stage: "Done" as const,
      durationMs: 10_000,
      durationAnchorAt: null,
      activeElapsedMs: null,
      progressPercent: 100,
      weight: 1,
      estimatedDurationMs: 10_000,
    },
    {
      id: "step-now",
      label: "Active step",
      stage: "Now" as const,
      durationMs: null,
      durationAnchorAt: new Date(10_000).toISOString(),
      activeElapsedMs: 2_000,
      progressPercent: 20,
      weight: 1,
      estimatedDurationMs: 10_000,
    },
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `step-next-${index}`,
      label: `Pending step ${index + 1}`,
      stage: "Next" as const,
      durationMs: null,
      durationAnchorAt: null,
      activeElapsedMs: null,
      progressPercent: 0,
      weight: 1,
      estimatedDurationMs: 10_000,
    })),
  ];
  const multiStepSnapshot: DockSnapshot = {
    ...snapshot,
    plans: {
      todoStatus: "provided",
      todoScope: "current",
      todoRunOrdinal: 17,
      overallPercent: 12,
      referenceEtaMs: 88_000,
      proposedPlan: null,
      steps: manySteps,
    },
  };

  using _timers = fakeTimers({ now: 12_000 });
  await using screen = await render(
    <DockRuntime
      value={{
        snapshot: multiStepSnapshot,
        runOrdinal: 17,
        runStartedAtMs: 0,
        cwd: undefined,
      }}
    >
      <ComposerTaskPlan snapshot={multiStepSnapshot} />
    </DockRuntime>,
  );

  await expect.element(screen.getByText(/Pending step 8/)).toBeVisible();
  estimateSpy.mockClear();

  await act(() => vi.advanceTimersByTime(3_000));
  expect(estimateSpy).toHaveBeenCalledTimes(3);

  await screen.rerender(
    <DockRuntime
      value={{
        snapshot: multiStepSnapshot,
        runOrdinal: 17,
        runStartedAtMs: 0,
        cwd: undefined,
      }}
    >
      {panelDefinition.renderPanel(multiStepSnapshot)}
    </DockRuntime>,
  );
  await expect.element(screen.getByText(/Pending step 8/)).toBeVisible();
  estimateSpy.mockClear();

  await act(() => vi.advanceTimersByTime(3_000));
  expect(estimateSpy).toHaveBeenCalledTimes(3);
});
