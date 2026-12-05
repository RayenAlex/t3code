import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";

import * as responseRate from "../core/outputRate";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

// Counts reads of the live thread; the real function still runs.
vi.mock("../core/outputRate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/outputRate")>();
  return { ...actual, sampleResponseRate: vi.fn(actual.sampleResponseRate) };
});

function appStyles(): Disposable {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  return { [Symbol.dispose]: () => style.remove() };
}

/** The sample thread's run, still working on its first provider turn. */
function runningTurn(sample: ReturnType<typeof threadWithHistory>, name: string) {
  const run = sample.runs[0]!;
  const providerThreadId = ProviderThreadId.make(`${name}-provider`);
  const rootNodeId = NodeId.make(`${name}-root`);
  const attemptId = RunAttemptId.make(`${name}-attempt`);
  const providerTurnId = ProviderTurnId.make(`${name}-turn`);
  return {
    run: {
      ...run,
      status: "running" as const,
      completedAt: null,
      providerThreadId,
      rootNodeId,
      activeAttemptId: attemptId,
    },
    attempt: {
      id: attemptId,
      runId: run.id,
      rootNodeId,
      providerInstanceId: run.providerInstanceId,
      providerThreadId,
      providerTurnId,
      attemptOrdinal: 1,
      reason: "initial" as const,
      status: "running" as const,
      startedAt: run.startedAt,
      completedAt: null,
    },
    turn: {
      id: providerTurnId,
      nodeId: rootNodeId,
      providerThreadId,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: run.startedAt,
      completedAt: null,
    },
    providerThreadId,
    providerTurnId,
  };
}

it("anchors to the attachment button, shows scoped provider usage, and compacts only on demand", async () => {
  await page.viewport(1280, 800);
  using _style = appStyles();
  const sample = threadWithHistory("context-meter-details", 1);
  const run = sample.runs[0]!;
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("context-meter-provider"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: run.providerInstanceId,
    providerSessionId: null,
    appThreadId: sample.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    nativeMetadata: null,
    goal: null,
    contextUsage: {
      usedTokens: 90_200,
      maxTokens: 100_000,
      inputTokens: 10_000,
      cachedInputTokens: 7_500,
      autoCompactThreshold: 85_000,
    },
    createdAt: run.requestedAt,
    updatedAt: run.requestedAt,
  };
  const { id } = sample;
  using _environment = installFakeEnvironment(
    [
      {
        ...sample,
        providerThreads: [providerThread],
        runs: [{ ...run, providerThreadId: providerThread.id }],
      },
    ],
    {
      acceptCommands: true,
      providers: [{ ...CODEX_PROVIDER, slashCommands: [{ name: "compact" }] }],
    },
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${id}`] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const trigger = screen.getByRole("button", { name: /Context window: 90.2% used/ });
  const dialog = page.getByRole("dialog", { name: "Context window" });
  await expect.element(trigger.getByText("90%", { exact: true })).toBeVisible();
  const attach = screen.getByRole("button", { name: "Attach files" });
  expect(attach.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    trigger.element().getBoundingClientRect().left,
  );
  await expect.element(dialog).not.toBeInTheDocument();
  await trigger.click();
  await expect.element(dialog.getByText("Classification estimate")).toBeVisible();
  await expect.element(dialog.getByText("90.2% used")).toBeVisible();
  await expect.element(dialog.getByText("System prompt", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Remaining space")).toBeVisible();
  await expect.element(dialog.getByText("75.0%")).toBeVisible();
  await expect.element(dialog.getByText(/Auto-compaction threshold/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toHaveLength(0);
  await trigger.click();
  const compact = dialog.getByRole("button", { name: "Compact context" });
  await expect.element(compact).toBeEnabled();
  await compact.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "/compact",
      }),
    ),
  );
  await expect.element(dialog).not.toBeInTheDocument();
});

it("shows an estimated live rate, then the matched response rate without substituting the turn average", async () => {
  await page.viewport(1280, 800);
  using _style = appStyles();
  const sample = threadWithHistory("context-meter-rate", 1);
  const live = runningTurn(sample, "context-meter-rate");
  const { run, attempt, turn } = live;
  const start = run.startedAt!;
  const end = DateTime.add(start, { seconds: 2 });
  const responseEnd = DateTime.add(start, { seconds: 3 });
  const runEnd = DateTime.add(start, { seconds: 4 });
  using _environment = installFakeEnvironment([
    { ...sample, runs: [run], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const trigger = screen.getByRole("button", { name: "Context window: no usage reported" });
  const rate = screen.getByRole("img", { name: /rate/i });
  await expect.element(trigger).toBeVisible();
  await expect.element(trigger.getByText("0%", { exact: true })).not.toBeInTheDocument();
  await expect.element(rate).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Waiting for response text", { exact: true }))
    .not.toBeInTheDocument();
  const item = {
    ...assistantItem(sample.id, run.id, "live-rate-text", 1, "a".repeat(96), true),
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    startedAt: start,
    updatedAt: end,
  };
  const outputTiming = {
    firstDeltaAtMs: DateTime.toEpochMillis(DateTime.add(start, { seconds: 1 })),
    lastDeltaAtMs: DateTime.toEpochMillis(end),
  };
  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...item, outputTiming },
    });
  });
  await expect.element(screen.getByText("≈24.0 tok/s", { exact: true })).toBeVisible();
  const streamed = { ...item, text: "a".repeat(144) };
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...streamed, outputTiming },
    }),
  );
  await expect.element(screen.getByText("≈36.0 tok/s", { exact: true })).toBeVisible();
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...streamed,
        streaming: false,
        status: "completed",
        completedAt: end,
        outputTiming: { ...outputTiming, contentTokens: 60 },
      },
    }),
  );
  await expect.element(screen.getByText("≈36.0 tok/s", { exact: true })).toBeVisible();
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        ...turn,
        status: "completed",
        completedAt: runEnd,
        tokenUsage: {
          usedTokens: 200,
          maxTokens: 1000,
          updatedAt: DateTime.formatIso(responseEnd),
          responseCompletion: {
            itemId: item.id,
            outputTokens: 100,
            completedAtMs: DateTime.toEpochMillis(responseEnd),
          },
        },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 100,
          outputTokens: 160,
          hasSubagents: false,
        },
      },
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Response rate after first text: 50.0 tok/s" }))
    .toBeVisible();
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "run.updated",
      payload: { ...run, status: "completed", completedAt: runEnd },
    }),
  );
  // Once settled, Composer aligns with Session Glance's post-TTFT whole-turn rate (160 tok / 3s = 53.3 tok/s).
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 53.3 tok/s",
      }),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: /Context window:/ }).click();
  const details = page.getByRole("dialog", { name: "Context window" });
  await expect.element(details.getByText("Turn average: 40 tok/s")).toBeVisible();
});

it("shows the reported turn rate in a neutral colour and leaves it hidden until tokens arrive", async () => {
  await page.viewport(1280, 800);
  using _style = appStyles();
  const sample = threadWithHistory("context-meter-turn-rate", 1);
  const live = runningTurn(sample, "context-meter-turn");
  const { run, attempt, turn } = live;
  const start = run.startedAt!;
  const at = (seconds: number) => DateTime.add(start, { seconds });
  const ms = (seconds: number) => DateTime.toEpochMillis(at(seconds));
  const thinking = (text: string) => ({
    id: TurnItemId.make("context-meter-turn-thinking"),
    threadId: sample.id,
    runId: run.id,
    nodeId: turn.nodeId,
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    title: null,
    status: "running" as const,
    type: "reasoning" as const,
    text,
    streaming: true,
    startedAt: start,
    completedAt: null,
    updatedAt: start,
  });
  using _environment = installFakeEnvironment([
    { ...sample, runs: [run], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const rate = () => screen.getByRole("img", { name: /rate/i });
  const tone = () => rate().element().className;
  // No rate also means no placeholder where the rate will appear.
  const hidden = async () => {
    await expect.element(rate()).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Waiting for response text", { exact: true }))
      .not.toBeInTheDocument();
  };
  const sampled = vi.mocked(responseRate.sampleResponseRate);
  sampled.mockClear();
  await expect.element(screen.getByRole("button", { name: /Context window:/ })).toBeVisible();
  await hidden();
  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    for (let delta = 1; delta <= 20; delta++) {
      await emitThreadEvent(sample.id, {
        type: "turn-item.updated",
        payload: thinking("t".repeat(delta * 40)),
      });
    }
  });
  await hidden();

  await act(() =>
    emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        ...turn,
        tokenUsage: {
          usedTokens: 500,
          maxTokens: 1000,
          updatedAt: DateTime.formatIso(at(4)),
          outputTokens: 400,
        },
      },
    }),
  );
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 100.0 tok/s",
      }),
    )
    .toBeVisible();
  expect(tone()).toContain("text-muted-foreground");
  expect(tone()).not.toMatch(/text-(warning|success)-foreground/);
  for (let delta = 21; delta <= 40; delta++) {
    await act(() =>
      emitThreadEvent(sample.id, {
        type: "turn-item.updated",
        payload: thinking("t".repeat(delta * 40)),
      }),
    );
  }
  await expect.element(screen.getByText("≈100.0 tok/s", { exact: true })).toBeVisible();
  expect(sampled).not.toHaveBeenCalled();

  const outputTiming = { firstDeltaAtMs: ms(5), lastDeltaAtMs: ms(5.25) };
  const item = {
    ...assistantItem(sample.id, run.id, "context-meter-turn-text", 3, "a".repeat(96), true),
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    startedAt: at(5),
    updatedAt: at(5.25),
    outputTiming,
  };
  await act(() => emitThreadEvent(sample.id, { type: "turn-item.updated", payload: item }));
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 100.0 tok/s",
      }),
    )
    .toBeVisible();
  expect(sampled).toHaveBeenCalled();
  expect(tone()).not.toMatch(/text-(warning|success)-foreground/);
  const longReply = {
    ...item,
    text: "a".repeat(480),
    updatedAt: at(6),
    outputTiming: { ...outputTiming, lastDeltaAtMs: ms(6) },
  };
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: longReply,
    }),
  );
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 120.0 tok/s" }))
    .toBeVisible();
  expect(tone()).not.toMatch(/text-(warning|success)-foreground/);
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...longReply,
        streaming: false,
        status: "completed",
        completedAt: at(6),
      },
    }),
  );
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 100.0 tok/s",
      }),
    )
    .toBeVisible();

  await act(() =>
    emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        ...turn,
        tokenUsage: {
          usedTokens: 500,
          maxTokens: 1000,
          updatedAt: DateTime.formatIso(at(6)),
          outputTokens: 400,
          responseCompletion: {
            itemId: item.id,
            outputTokens: 80,
            completedAtMs: ms(5.25) + 1000,
          },
        },
      },
    }),
  );
  await expect
    .element(screen.getByRole("img", { name: "Response rate after first text: 64.0 tok/s" }))
    .toBeVisible();
  expect(tone()).toContain("text-success-foreground");
});

it("keeps the settled turn output rate for providers without responseCompletion", async () => {
  await page.viewport(1280, 800);
  using _style = appStyles();
  const sample = threadWithHistory("context-meter-acp-rate", 1);
  const live = runningTurn(sample, "context-meter-acp");
  const { run, attempt, turn } = live;
  const start = run.startedAt!;
  const at = (seconds: number) => DateTime.add(start, { seconds });
  using _environment = installFakeEnvironment([
    { ...sample, runs: [run], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const rate = () => screen.getByRole("img", { name: /rate/i });

  const command = {
    id: TurnItemId.make("context-meter-acp-cmd"),
    threadId: sample.id,
    runId: run.id,
    nodeId: turn.nodeId,
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    title: null,
    status: "completed" as const,
    type: "command_execution" as const,
    input: "ls",
    exitCode: 0,
    startedAt: at(1),
    completedAt: at(3),
    updatedAt: at(3),
  };
  const reply = {
    ...assistantItem(sample.id, run.id, "context-meter-acp-reply", 3, "a".repeat(200), true),
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    startedAt: at(4),
    updatedAt: at(5),
  };
  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: command });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: reply });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 50.0 tok/s" }))
    .toBeVisible();

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...reply,
        streaming: false,
        status: "completed",
        completedAt: at(6),
        updatedAt: at(6),
      },
    });
    await emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        ...turn,
        status: "completed",
        completedAt: at(6),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 1000,
          cachedInputTokens: 800,
          cacheCreationTokens: 0,
          outputTokens: 320,
          reasoningTokens: 120,
          hasSubagents: false,
        },
      },
    });
    await emitThreadEvent(sample.id, {
      type: "run.updated",
      payload: { ...run, status: "completed", completedAt: at(6) },
    });
  });

  // 6s turn minus 2s tool, 1s post-tool TTFT, and 0.85s inferred TTFT on the silent pre-tool step
  // = 2.15s decode time -> 320 / 2.15s = 148.8 tok/s.
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 148.8 tok/s",
      }),
    )
    .toBeVisible();
  expect(rate().element().className).toContain("text-muted-foreground");
  expect(rate().element().className).not.toMatch(/text-(warning|success)-foreground/);
});

it("estimates live thinking rate for providers without mid-turn usage and holds it across tool calls", async () => {
  await page.viewport(1280, 800);
  using _style = appStyles();
  const sample = threadWithHistory("context-meter-agy-thinking", 1);
  const live = runningTurn(sample, "context-meter-agy-thinking");
  const { run, attempt, turn } = live;
  const start = run.startedAt!;
  const at = (seconds: number) => DateTime.add(start, { seconds });
  const reasoning = (
    id: string,
    ordinal: number,
    text: string,
    startedAt: DateTime.Utc,
    updatedAt: DateTime.Utc,
    completedAt: DateTime.Utc | null = null,
  ) => ({
    id: TurnItemId.make(id),
    threadId: sample.id,
    runId: run.id,
    nodeId: turn.nodeId,
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    status: completedAt === null ? ("running" as const) : ("completed" as const),
    type: "reasoning" as const,
    text,
    streaming: completedAt === null,
    startedAt,
    completedAt,
    updatedAt,
  });

  using _environment = installFakeEnvironment([
    { ...sample, runs: [run], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const rate = () => screen.getByRole("img", { name: /rate/i });

  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: reasoning("agy-think-1", 2, "a".repeat(200), at(1), at(2)),
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 50.0 tok/s" }))
    .toBeVisible();
  expect(rate().element().className).toContain("text-muted-foreground");

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: reasoning("agy-think-1", 2, "a".repeat(480), at(1), at(3), at(3)),
    });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make("agy-cmd"),
        threadId: sample.id,
        runId: run.id,
        nodeId: turn.nodeId,
        providerThreadId: live.providerThreadId,
        providerTurnId: live.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        title: null,
        status: "running" as const,
        type: "command_execution" as const,
        input: "rg foo",
        startedAt: at(3),
        completedAt: null,
        updatedAt: at(5),
      },
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 50.0 tok/s" }))
    .toBeVisible();

  // Opening a second thinking block below MIN_SPAN_MS keeps the previous thinking rate without blinking.
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make("agy-cmd"),
        threadId: sample.id,
        runId: run.id,
        nodeId: turn.nodeId,
        providerThreadId: live.providerThreadId,
        providerTurnId: live.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        title: null,
        status: "completed" as const,
        type: "command_execution" as const,
        input: "rg foo",
        exitCode: 0,
        startedAt: at(3),
        completedAt: at(5),
        updatedAt: at(5),
      },
    });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: reasoning("agy-think-2", 4, "a".repeat(16), at(6), at(6)),
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 50.0 tok/s" }))
    .toBeVisible();

  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: reasoning("agy-think-2", 4, "a".repeat(320), at(6), at(7)),
    }),
  );
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 80.0 tok/s" }))
    .toBeVisible();

  // Intermediate assistant message followed by another thinking block switches cleanly both ways.
  const interim = {
    ...assistantItem(sample.id, run.id, "agy-interim", 5, "a".repeat(400), true),
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    startedAt: at(7),
    updatedAt: at(8),
  };
  await act(() => emitThreadEvent(sample.id, { type: "turn-item.updated", payload: interim }));
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }))
    .toBeVisible();

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...interim,
        streaming: false,
        status: "completed",
        completedAt: at(8),
        updatedAt: at(8),
      },
    });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: reasoning("agy-think-3", 6, "a".repeat(280), at(8), at(9)),
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 70.0 tok/s" }))
    .toBeVisible();

  // Final reply takes over and settles to turn average once the run finishes.
  const finalReply = {
    ...assistantItem(sample.id, run.id, "agy-final", 7, "a".repeat(360), true),
    providerThreadId: live.providerThreadId,
    providerTurnId: live.providerTurnId,
    startedAt: at(9),
    updatedAt: at(10),
  };
  await act(() => emitThreadEvent(sample.id, { type: "turn-item.updated", payload: finalReply }));
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 90.0 tok/s" }))
    .toBeVisible();

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...finalReply,
        streaming: false,
        status: "completed",
        completedAt: at(10),
        updatedAt: at(10),
      },
    });
    await emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        ...turn,
        status: "completed",
        completedAt: at(10),
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 1000,
          outputTokens: 640,
          reasoningTokens: 400,
          hasSubagents: false,
        },
      },
    });
    await emitThreadEvent(sample.id, {
      type: "run.updated",
      payload: { ...run, status: "completed", completedAt: at(10) },
    });
  });
  // 10s turn minus 2s command and 2s TTFT (1s per model call) = 6s decode time -> 640 / 6s = 106.7 tok/s.
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 106.7 tok/s",
      }),
    )
    .toBeVisible();
});

it("keeps the same chip through thinking and holds the recent rate until the reply spans 800ms", async () => {
  await page.viewport(1280, 800);
  using _style = appStyles();
  const sample = threadWithHistory("context-meter-recent", 1);
  const originalRun = sample.runs[0]!;
  const prevRun = {
    ...originalRun,
    modelSelection: { ...originalRun.modelSelection, model: "recent-rate-fixture" },
  };
  const start = prevRun.startedAt!;
  const prevEnd = DateTime.add(start, { seconds: 5 });
  const nextStart = DateTime.add(prevEnd, { seconds: 10 });
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(nextStart));
  const prevProviderThreadId = ProviderThreadId.make("recent-prev-provider");
  const prevRootNodeId = NodeId.make("recent-prev-root");
  const prevAttemptId = RunAttemptId.make("recent-prev-attempt");
  const prevTurnId = ProviderTurnId.make("recent-prev-turn");
  const settledPrevRun = {
    ...prevRun,
    completedAt: prevEnd,
    providerThreadId: prevProviderThreadId,
    rootNodeId: prevRootNodeId,
    activeAttemptId: prevAttemptId,
  };
  const next = {
    ...prevRun,
    id: `${prevRun.id}-next` as typeof prevRun.id,
    ordinal: 2,
    requestedAt: nextStart,
    startedAt: nextStart,
    workStartedAt: nextStart,
  };
  const current = runningTurn({ ...sample, runs: [next] }, "recent-current");
  const nextRun = current.run;

  using _environment = installFakeEnvironment([
    {
      ...sample,
      runs: [settledPrevRun, nextRun],
    },
  ]);

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "run-attempt.updated",
      payload: {
        id: prevAttemptId,
        runId: settledPrevRun.id,
        rootNodeId: prevRootNodeId,
        providerInstanceId: settledPrevRun.providerInstanceId,
        providerThreadId: prevProviderThreadId,
        providerTurnId: prevTurnId,
        attemptOrdinal: 1,
        reason: "initial" as const,
        status: "completed" as const,
        startedAt: settledPrevRun.startedAt,
        completedAt: prevEnd,
      },
    });
    await emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        id: prevTurnId,
        nodeId: prevRootNodeId,
        providerThreadId: prevProviderThreadId,
        runAttemptId: prevAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed" as const,
        startedAt: settledPrevRun.startedAt,
        completedAt: prevEnd,
        turnTokenUsage: {
          usageScope: "main_agent" as const,
          usageStatus: "complete" as const,
          inputTokens: 100,
          outputTokens: 250,
          hasSubagents: false,
        },
      },
    });
  });

  const recent = screen.getByRole("img", { name: "Recent output rate (same model): 50.0 tok/s" });
  await expect.element(recent).toBeVisible();
  const chip = recent.element();
  expect(chip.className).toContain("text-muted-foreground/70");

  const reasoning = {
    id: TurnItemId.make("recent-live-thinking"),
    threadId: sample.id,
    runId: nextRun.id,
    nodeId: current.turn.nodeId,
    providerThreadId: current.providerThreadId,
    providerTurnId: current.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    status: "running" as const,
    type: "reasoning" as const,
    text: "a".repeat(200),
    streaming: true,
    startedAt: nextStart,
    completedAt: null,
    updatedAt: DateTime.add(nextStart, { seconds: 1 }),
  };
  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: current.attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: current.turn });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: reasoning });
  });
  const thinking = screen.getByRole("img", { name: "Estimated output rate: 50.0 tok/s" });
  expect(chip.getAttribute("aria-label")).toBe("Estimated output rate: 50.0 tok/s");
  await expect.element(thinking).toBeVisible();
  expect(thinking.element()).toBe(chip);

  const replyStart = reasoning.updatedAt;
  const reply = {
    ...assistantItem(sample.id, nextRun.id, "recent-live-reply", 2, "a".repeat(40), true),
    providerThreadId: current.providerThreadId,
    providerTurnId: current.providerTurnId,
    startedAt: replyStart,
    updatedAt: DateTime.add(replyStart, { milliseconds: 100 }),
  };
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...reasoning, status: "completed", streaming: false, completedAt: replyStart },
    });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: reply });
  });
  await expect.element(recent).toBeVisible();
  expect(recent.element()).toBe(chip);
  expect(chip.textContent).toBe("≈50.0 tok/s");

  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...reply,
        text: "a".repeat(256),
        updatedAt: DateTime.add(replyStart, { milliseconds: 800 }),
      },
    }),
  );
  const streamed = screen.getByRole("img", { name: "Estimated output rate: 80.0 tok/s" });
  await expect.element(streamed).toBeVisible();
  expect(streamed.element()).toBe(chip);

  const replyEnd = DateTime.add(replyStart, { seconds: 1 });
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...reply,
        status: "completed",
        streaming: false,
        text: "a".repeat(384),
        completedAt: replyEnd,
        updatedAt: replyEnd,
        outputTiming: {
          firstDeltaAtMs: DateTime.toEpochMillis(replyStart),
          lastDeltaAtMs: DateTime.toEpochMillis(replyEnd),
        },
      },
    });
    await emitThreadEvent(sample.id, {
      type: "run.updated",
      payload: { ...nextRun, status: "completed", completedAt: replyEnd },
    });
  });
  const settled = screen.getByRole("img", { name: "Estimated output rate: 96.0 tok/s" });
  await expect.element(settled).toBeVisible();
  expect(settled.element()).toBe(chip);
});
