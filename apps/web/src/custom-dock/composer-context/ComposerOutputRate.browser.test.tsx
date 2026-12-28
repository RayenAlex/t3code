import { createMemoryHistory } from "@tanstack/react-router";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { makeThreadProjectionFixture } from "~/test-fixtures";

import { STALLED_AFTER_MS } from "../core/activity";
import { ComposerOutputRate } from "./ComposerOutputRate";

import {
  ENVIRONMENT_ID,
  assistantItem,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";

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

function installStyles(): Disposable {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  return { [Symbol.dispose]: () => style.remove() };
}

it("does not re-render a settled reply rate when unrelated streaming chunks arrive", async () => {
  await page.viewport(1280, 800);
  using _style = installStyles();
  const sample = threadWithHistory("stable-output-rate", 1);
  const run = sample.runs[0]!;
  const providerThreadId = ProviderThreadId.make("stable-rate-provider");
  const rootNodeId = NodeId.make("stable-rate-root");
  const attemptId = RunAttemptId.make("stable-rate-attempt");
  const providerTurnId = ProviderTurnId.make("stable-rate-turn");
  const start = run.startedAt!;
  const end = DateTime.add(start, { seconds: 2 });
  const responseEnd = DateTime.add(start, { seconds: 3 });

  const activeRun = {
    ...run,
    status: "running" as const,
    completedAt: null,
    providerThreadId,
    rootNodeId,
    activeAttemptId: attemptId,
  };
  const reply = {
    ...assistantItem(sample.id, run.id, "settled-reply", 2, "a".repeat(120), false),
    status: "completed" as const,
    providerThreadId,
    providerTurnId,
    startedAt: start,
    completedAt: end,
    updatedAt: end,
    outputTiming: {
      firstDeltaAtMs: DateTime.toEpochMillis(DateTime.add(start, { seconds: 1 })),
      lastDeltaAtMs: DateTime.toEpochMillis(end),
    },
  };
  const turn = {
    id: providerTurnId,
    nodeId: rootNodeId,
    providerThreadId,
    runAttemptId: attemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running" as const,
    startedAt: start,
    completedAt: null,
    tokenUsage: {
      usedTokens: 200,
      maxTokens: 1000,
      updatedAt: DateTime.formatIso(responseEnd),
      responseCompletion: {
        itemId: reply.id,
        outputTokens: 100,
        completedAtMs: DateTime.toEpochMillis(responseEnd),
      },
    },
  };
  const attempt = {
    id: attemptId,
    runId: run.id,
    rootNodeId,
    providerInstanceId: run.providerInstanceId,
    providerThreadId,
    providerTurnId,
    attemptOrdinal: 1,
    reason: "initial" as const,
    status: "running" as const,
    startedAt: start,
    completedAt: null,
  };

  using _environment = installFakeEnvironment([
    { ...sample, runs: [activeRun], items: sample.items.slice(0, 1) },
  ]);

  const RealNumberFormat = Intl.NumberFormat;
  const formatSpy = vi.spyOn(Intl, "NumberFormat").mockImplementation(function (
    this: unknown,
    ...args: ConstructorParameters<typeof Intl.NumberFormat>
  ) {
    return new RealNumberFormat(...args);
  });
  using _restoreFormat = { [Symbol.dispose]: () => formatSpy.mockRestore() };

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(screen.getByRole("button", { name: "Context window: no usage reported" }))
    .toBeVisible();

  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: reply });
  });

  await expect
    .element(screen.getByRole("img", { name: "Response rate after first text: 50.0 tok/s" }))
    .toBeVisible();

  const backgroundReasoningId = TurnItemId.make("unrelated-stream");
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        id: backgroundReasoningId,
        threadId: sample.id,
        runId: run.id,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        title: null,
        status: "running" as const,
        type: "reasoning" as const,
        text: "thinking 0",
        streaming: true,
        startedAt: responseEnd,
        completedAt: null,
        updatedAt: responseEnd,
      },
    }),
  );

  formatSpy.mockClear();
  for (let chunk = 1; chunk <= 15; chunk++) {
    await act(() =>
      emitThreadEvent(sample.id, {
        type: "turn-item.updated",
        payload: {
          id: backgroundReasoningId,
          threadId: sample.id,
          runId: run.id,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          title: null,
          status: "running" as const,
          type: "reasoning" as const,
          text: `thinking ${"x".repeat(chunk * 20)}`,
          streaming: true,
          startedAt: responseEnd,
          completedAt: null,
          updatedAt: DateTime.add(responseEnd, { seconds: chunk }),
        },
      }),
    );
  }

  expect(formatSpy).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("img", { name: "Response rate after first text: 50.0 tok/s" }))
    .toBeVisible();
});

it("smoothly glides from live reply estimate to settled turn rate without blinking across the completion gap", async () => {
  await page.viewport(1280, 800);
  using _style = installStyles();
  const sample = threadWithHistory("smooth-output-rate", 1);
  const run = sample.runs[0]!;
  const providerThreadId = ProviderThreadId.make("smooth-rate-provider");
  const rootNodeId = NodeId.make("smooth-rate-root");
  const attemptId = RunAttemptId.make("smooth-rate-attempt");
  const providerTurnId = ProviderTurnId.make("smooth-rate-turn");
  const start = run.startedAt!;
  const at = (seconds: number) => DateTime.add(start, { seconds });

  const activeRun = {
    ...run,
    status: "running" as const,
    completedAt: null,
    providerThreadId,
    rootNodeId,
    activeAttemptId: attemptId,
  };
  const attempt = {
    id: attemptId,
    runId: run.id,
    rootNodeId,
    providerInstanceId: run.providerInstanceId,
    providerThreadId,
    providerTurnId,
    attemptOrdinal: 1,
    reason: "initial" as const,
    status: "running" as const,
    startedAt: start,
    completedAt: null,
  };
  const turn = {
    id: providerTurnId,
    nodeId: rootNodeId,
    providerThreadId,
    runAttemptId: attemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running" as const,
    startedAt: start,
    completedAt: null,
  };

  using _environment = installFakeEnvironment([
    { ...sample, runs: [activeRun], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(at(9)));
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const thinking = {
    id: TurnItemId.make("smooth-thinking"),
    threadId: sample.id,
    runId: run.id,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    status: "running" as const,
    type: "reasoning" as const,
    text: "a".repeat(360),
    streaming: true,
    startedAt: at(1),
    completedAt: null,
    updatedAt: at(2),
  };
  const reply = {
    ...assistantItem(sample.id, run.id, "smooth-reply", 2, "a".repeat(1440), true),
    providerThreadId,
    providerTurnId,
    startedAt: at(2),
    updatedAt: at(6),
  };
  await act(async () => {
    await emitThreadEvent(sample.id, { type: "run-attempt.updated", payload: attempt });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: thinking });
  });
  const liveRate = screen.getByRole("img", { name: "Estimated output rate: 90.0 tok/s" });
  await expect.element(liveRate).toBeVisible();
  const chip = liveRate.element();

  const earlyDelta = DateTime.add(at(2), { milliseconds: 50 });
  const warmupDelta = DateTime.add(at(2), { milliseconds: 200 });
  const preFloorDelta = DateTime.add(at(2), { milliseconds: 700 });
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...thinking, status: "completed", streaming: false, completedAt: at(2) },
    });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...reply, text: "", updatedAt: at(2) },
    });
  });
  expect(liveRate.element()).toBe(chip);
  expect(chip.textContent).toBe("≈90.0 tok/s");
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...reply, updatedAt: earlyDelta, text: "aaaa" },
    }),
  );
  expect(liveRate.element()).toBe(chip);
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...reply, updatedAt: warmupDelta, text: "a".repeat(72) },
    }),
  );
  expect(liveRate.element()).toBe(chip);
  expect(chip.getAttribute("aria-label")).toBe("Estimated output rate: 90.0 tok/s");
  await act(() =>
    emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: { ...reply, updatedAt: preFloorDelta, text: "a".repeat(252) },
    }),
  );
  expect(liveRate.element()).toBe(chip);
  expect(chip.getAttribute("aria-label")).toBe("Estimated output rate: 90.0 tok/s");

  await act(async () => {
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: reply });
  });
  expect(liveRate.element()).toBe(chip);

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...reply,
        streaming: false,
        status: "completed" as const,
        text: "a".repeat(4000),
        completedAt: at(8),
        updatedAt: at(8),
      },
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 90.0 tok/s" }))
    .toBeVisible();

  const observed: number[] = [];
  const record = () => {
    const text = document.querySelector<HTMLElement>("[data-composer-output-rate]")?.textContent;
    const match = text?.match(/([\d.]+)/);
    if (match) observed.push(Number(match[1]));
  };
  const observer = new MutationObserver(record);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  try {
    await act(async () => {
      await emitThreadEvent(sample.id, {
        type: "provider-turn.updated",
        payload: {
          ...turn,
          status: "completed" as const,
          completedAt: at(6),
          turnTokenUsage: {
            usageScope: "main_agent" as const,
            usageStatus: "complete" as const,
            inputTokens: 1000,
            outputTokens: 770,
            hasSubagents: false,
          },
        },
      });
      await emitThreadEvent(sample.id, {
        type: "run.updated",
        payload: { ...activeRun, status: "completed" as const, completedAt: at(6) },
      });
    });

    expect(chip.getAttribute("aria-label")).toBe(
      "Turn output rate (tools, waits, and first-token wait excluded): 154.0 tok/s",
    );
    await expect.element(screen.getByText("≈154.0 tok/s", { exact: true })).toBeVisible();
  } finally {
    observer.disconnect();
  }

  const intermediate = new Set(observed.filter((value) => value > 92 && value < 152));
  expect(intermediate.size).toBeGreaterThanOrEqual(4);
  const settledRate = screen.getByRole("img", {
    name: "Turn output rate (tools, waits, and first-token wait excluded): 154.0 tok/s",
  });
  await expect.element(settledRate).toBeVisible();
  expect(settledRate.element()).toBe(chip);
});

it("keeps sub-tenth streaming jitter out of React while updating for a visible rate change", async () => {
  const fixture = makeThreadProjectionFixture();
  const sample = threadWithHistory("quantized-reply-rate", 1);
  const run = { ...sample.runs[0]!, status: "running" as const, completedAt: null };
  const at = DateTime.makeUnsafe;
  const firstDeltaAtMs = 10_000;
  const item = (tokens: number, lastDeltaAtMs: number) => ({
    ...assistantItem(sample.id, run.id, "quantized-reply", 1, "a".repeat(tokens * 4), true),
    startedAt: at(firstDeltaAtMs),
    updatedAt: at(lastDeltaAtMs),
    outputTiming: { firstDeltaAtMs, lastDeltaAtMs },
  });
  const projection = {
    ...fixture,
    thread: { ...fixture.thread, id: sample.id },
    runs: [run],
    turnItems: [item(300, 13_000)],
  };
  const scope = { environmentId: EnvironmentId.make("quantized-reply"), threadId: sample.id };
  const atom = Atom.make({ environmentId: scope.environmentId, projection });
  using _details = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(atom);
  const onRender = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Profiler id="composer-rate" onRender={onRender}>
        <ComposerOutputRate scope={scope} projection={projection} />
      </Profiler>
    </AppAtomRegistryProvider>,
    { router: false },
  );
  const chip = screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }).element();
  const update = (tokens: number, time: number) =>
    act(() =>
      appAtomRegistry.set(atom, {
        environmentId: scope.environmentId,
        projection: { ...projection, turnItems: [item(tokens, time)] },
      }),
    );

  onRender.mockClear();
  await update(301, 13_011);
  await update(302, 13_021);
  await update(303, 13_031);
  expect(onRender).not.toHaveBeenCalled();
  expect(chip.textContent).toBe("≈100.0 tok/s");

  await update(310, 13_041);
  expect(onRender).toHaveBeenCalledTimes(1);
  expect(chip.getAttribute("aria-label")).toBe("Estimated output rate: 101.9 tok/s");
});

it("uses native decode progress instead of holding a short tool preamble", async () => {
  await page.viewport(1280, 800);
  using _style = installStyles();
  const sample = threadWithHistory("step-output-rate", 1);
  const start = sample.runs[0]!.startedAt!;
  const at = (seconds: number) => DateTime.add(start, { seconds });
  const providerThreadId = ProviderThreadId.make("step-output-provider");
  const providerTurnId = ProviderTurnId.make("step-output-turn");
  const rootNodeId = NodeId.make("step-output-root");
  const attemptId = RunAttemptId.make("step-output-attempt");
  const run = {
    ...sample.runs[0]!,
    status: "running" as const,
    completedAt: null,
    providerThreadId,
    rootNodeId,
    activeAttemptId: attemptId,
  };
  const turn = {
    id: providerTurnId,
    providerThreadId,
    runAttemptId: attemptId,
    nodeId: rootNodeId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running" as const,
    startedAt: start,
    completedAt: null,
  };

  using _environment = installFakeEnvironment([
    { ...sample, runs: [run], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const reply = {
    ...assistantItem(sample.id, run.id, "tool-preamble", 2, "a".repeat(80), true),
    providerThreadId,
    providerTurnId,
    startedAt: at(2),
    updatedAt: DateTime.add(at(2), { milliseconds: 200 }),
  };
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "run-attempt.updated",
      payload: {
        id: attemptId,
        runId: run.id,
        rootNodeId,
        providerInstanceId: run.providerInstanceId,
        providerThreadId,
        providerTurnId,
        attemptOrdinal: 1,
        reason: "initial",
        status: "running",
        startedAt: start,
        completedAt: null,
      },
    });
    await emitThreadEvent(sample.id, { type: "provider-turn.updated", payload: turn });
    await emitThreadEvent(sample.id, { type: "turn-item.updated", payload: reply });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 25.0 tok/s" }))
    .toBeVisible();

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...reply,
        streaming: false,
        status: "completed",
        completedAt: at(5),
        updatedAt: at(5),
      },
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 25.0 tok/s" }))
    .toBeVisible();
  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make("tool-after-preamble"),
        threadId: sample.id,
        runId: run.id,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "running",
        title: "Read",
        startedAt: at(5),
        completedAt: null,
        updatedAt: at(5),
        type: "command_execution",
        input: "cat fixture",
      },
    });
  });
  await expect
    .element(screen.getByRole("img", { name: "Estimated output rate: 25.0 tok/s" }))
    .not.toBeInTheDocument();

  const report = (outputTokens: number, decodeMs: number, second: number) =>
    emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        ...turn,
        tokenUsage: {
          usedTokens: 2000,
          outputTokens,
          liveDecode: { outputTokens, decodeMs },
          updatedAt: DateTime.formatIso(at(second)),
        },
      },
    });
  await act(async () => {
    await report(524, 3057, 6);
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...assistantItem(sample.id, run.id, "next-tool-preamble", 4, "b".repeat(100), true),
        providerThreadId,
        providerTurnId,
        startedAt: at(7),
        updatedAt: at(8),
      },
    });
  });
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 171.4 tok/s",
      }),
    )
    .toBeVisible();
  await act(() => report(1237, 7100, 11));
  await expect
    .element(
      screen.getByRole("img", {
        name: "Turn output rate (tools, waits, and first-token wait excluded): 174.2 tok/s",
      }),
    )
    .toBeVisible();
});

it("animates streamed thinking over measured decode and keeps the same chip when a tool starts", async () => {
  await page.viewport(1280, 800);
  using _style = installStyles();
  const sample = threadWithHistory("measured-thinking-rate", 1);
  const start = sample.runs[0]!.startedAt!;
  const at = (milliseconds: number) => DateTime.add(start, { milliseconds });
  const providerThreadId = ProviderThreadId.make("measured-thinking-provider");
  const providerTurnId = ProviderTurnId.make("measured-thinking-turn");
  const rootNodeId = NodeId.make("measured-thinking-root");
  const attemptId = RunAttemptId.make("measured-thinking-attempt");
  const run = {
    ...sample.runs[0]!,
    status: "running" as const,
    completedAt: null,
    providerThreadId,
    rootNodeId,
    activeAttemptId: attemptId,
  };
  using _environment = installFakeEnvironment([
    { ...sample, runs: [run], items: sample.items.slice(0, 1) },
  ]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(at(5_000)));
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const itemBase = {
    threadId: sample.id,
    runId: run.id,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    status: "running" as const,
    completedAt: null,
  };
  const updateThinking = (ms: number, tokens: number) => ({
    ...itemBase,
    id: TurnItemId.make("measured-thinking-delta"),
    ordinal: 2,
    type: "reasoning" as const,
    streaming: true,
    text: "a".repeat(tokens * 4),
    startedAt: at(3_000),
    updatedAt: at(3_000 + ms),
  });
  const delta = (ms: number, tokens: number) =>
    act(() =>
      emitThreadEvent(sample.id, {
        type: "turn-item.updated",
        payload: updateThinking(ms, tokens),
      }),
    );

  await act(async () => {
    await emitThreadEvent(sample.id, {
      type: "run-attempt.updated",
      payload: {
        id: attemptId,
        runId: run.id,
        rootNodeId,
        providerInstanceId: run.providerInstanceId,
        providerThreadId,
        providerTurnId,
        attemptOrdinal: 1,
        reason: "initial",
        status: "running",
        startedAt: start,
        completedAt: null,
      },
    });
    await emitThreadEvent(sample.id, {
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        runAttemptId: attemptId,
        nodeId: rootNodeId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: start,
        completedAt: null,
        tokenUsage: {
          usedTokens: 2000,
          outputTokens: 160,
          liveDecode: { outputTokens: 160, decodeMs: 1000 },
          updatedAt: DateTime.formatIso(at(2_000)),
        },
      },
    });
    await emitThreadEvent(sample.id, {
      type: "turn-item.updated",
      payload: {
        ...assistantItem(sample.id, run.id, "thinking-preamble", 1, "First step", false),
        providerThreadId,
        providerTurnId,
        startedAt: at(1_000),
        completedAt: at(2_000),
        updatedAt: at(2_000),
      },
    });
  });
  const measured = screen.getByRole("img", {
    name: "Turn output rate (tools, waits, and first-token wait excluded): 160.0 tok/s",
  });
  await expect.element(measured).toBeVisible();
  const chip = measured.element();
  await delta(400, 45);
  await delta(799, 78);
  expect(measured.element()).toBe(chip);
  expect(chip.textContent).toBe("≈160.0 tok/s");

  const intermediate = new Set<number>();
  let removed = false;
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.removedNodes) {
        if (node.contains(chip)) removed = true;
      }
    }
    const rate = Number(chip.textContent?.match(/[\d.]+/)?.[0]);
    if (rate > 102 && rate < 158) intermediate.add(rate);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  try {
    await delta(800, 80);
    const estimate = screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" });
    await expect.element(estimate).toBeVisible();
    expect(estimate.element()).toBe(chip);
    await expect.element(screen.getByText("≈100.0 tok/s", { exact: true })).toBeVisible();
    expect(intermediate.size).toBeGreaterThanOrEqual(4);

    await delta(1000, 130);
    await expect.element(screen.getByText("≈130.0 tok/s", { exact: true })).toBeVisible();
    await act(async () => {
      await emitThreadEvent(sample.id, {
        type: "turn-item.updated",
        payload: {
          ...updateThinking(1000, 130),
          status: "completed",
          streaming: false,
          completedAt: at(4_000),
        },
      });
      await emitThreadEvent(sample.id, {
        type: "turn-item.updated",
        payload: {
          ...itemBase,
          id: TurnItemId.make("tool-after-thinking"),
          ordinal: 3,
          type: "command_execution",
          input: "cat fixture",
          startedAt: at(4_000),
          updatedAt: at(4_000),
        },
      });
    });
    expect(measured.element()).toBe(chip);
    await expect.element(screen.getByText("≈160.0 tok/s", { exact: true })).toBeVisible();
    expect(removed).toBe(false);
  } finally {
    observer.disconnect();
  }
});

it.each(["codex", "codex-acp"])(
  "holds a mature %s reply rate across concurrent tools",
  async (provider) => {
    const fixture = makeThreadProjectionFixture();
    const instanceId = ProviderInstanceId.make(provider);
    const modelSelection = { instanceId, model: "gpt-5.4" };
    const sample = threadWithHistory(`hold-${provider}`, 1, modelSelection);
    const run = { ...sample.runs[0]!, status: "running" as const, completedAt: null };
    const at = DateTime.makeUnsafe;
    const reply = {
      ...assistantItem(sample.id, run.id, "hold-reply", 1, "a".repeat(400), true),
      startedAt: at(10_000),
      updatedAt: at(11_000),
    };
    const projection: OrchestrationV2ThreadProjection = {
      ...fixture,
      thread: { ...fixture.thread, id: sample.id, providerInstanceId: instanceId, modelSelection },
      runs: [run],
      turnItems: [reply],
    };
    const scope = { environmentId: EnvironmentId.make(`hold-${provider}`), threadId: sample.id };
    const atom = Atom.make({ environmentId: scope.environmentId, projection });
    using _details = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(atom);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ComposerOutputRate scope={scope} projection={projection} />
      </AppAtomRegistryProvider>,
      { router: false },
    );
    const chip = screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }).element();
    const tools = [2, 3].map((ordinal) => ({
      ...reply,
      id: TurnItemId.make(`parallel-${ordinal}`),
      ordinal,
      type: "command_execution" as const,
      startedAt: at(11_000 + ordinal),
      updatedAt: at(11_000 + ordinal),
      input: "cat fixture",
    }));
    await act(() =>
      appAtomRegistry.set(atom, {
        environmentId: scope.environmentId,
        projection: {
          ...projection,
          turnItems: [
            { ...reply, status: "completed", streaming: false, completedAt: at(11_000) },
            ...tools,
          ],
        },
      }),
    );
    expect(screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }).element()).toBe(
      chip,
    );
  },
);

it("uses recent same-model output after a short reply enters a tool and holds it for that run", async () => {
  const fixture = makeThreadProjectionFixture();
  const sample = threadWithHistory("recent-rate-deadline", 1);
  const at = DateTime.makeUnsafe;
  const mountedAt = DateTime.toEpochMillis(fixture.updatedAt);
  const nextStart = mountedAt + 600_000;
  const prevEnd = nextStart - 10_000;
  const prevStart = prevEnd - 1_000;
  const prevRun = {
    ...sample.runs[0]!,
    startedAt: at(prevStart),
    completedAt: at(prevEnd),
  };
  const nextRun = {
    ...prevRun,
    id: `${prevRun.id}-next` as typeof prevRun.id,
    ordinal: 2,
    status: "running" as const,
    requestedAt: at(nextStart),
    startedAt: at(nextStart),
    completedAt: null,
  };
  const scope = {
    environmentId: EnvironmentId.make("recent-rate-deadline"),
    threadId: sample.id,
  };
  const empty = { ...fixture, thread: { ...fixture.thread, id: sample.id } };
  const active = {
    ...empty,
    runs: [prevRun, nextRun],
    turnItems: [
      {
        ...assistantItem(sample.id, prevRun.id, "recent-rate-reply", 1, "a".repeat(400), false),
        startedAt: at(prevStart),
        updatedAt: at(prevEnd),
        completedAt: at(prevEnd),
        outputTiming: { firstDeltaAtMs: prevStart, lastDeltaAtMs: prevEnd },
      },
      {
        ...assistantItem(sample.id, nextRun.id, "recent-rate-preamble", 2, "a".repeat(80)),
        startedAt: at(nextStart),
        updatedAt: at(nextStart + 200),
        completedAt: at(nextStart + 200),
      },
      {
        ...assistantItem(sample.id, nextRun.id, "recent-rate-tool", 3, ""),
        type: "command_execution" as const,
        input: "cat fixture",
        status: "running" as const,
        startedAt: at(nextStart + 200),
        updatedAt: at(nextStart + 200),
        completedAt: null,
      },
    ],
  };
  const atom = Atom.make({ environmentId: scope.environmentId, projection: active });
  using _details = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(atom);
  const view = (projection: ThreadStructure) => (
    <AppAtomRegistryProvider>
      <ComposerOutputRate scope={scope} projection={projection} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view(empty), { router: false });
  using _timers = fakeTimers({ now: mountedAt });
  await act(() => vi.advanceTimersByTime(600_000));
  await screen.rerender(view(active));

  const rate = () => screen.container.querySelector("[data-composer-output-rate]");
  expect(rate()?.getAttribute("aria-label")).toBe("Recent output rate (same model): 100.0 tok/s");
  await act(() => vi.advanceTimersByTime(109_999));
  expect(rate()).not.toBeNull();
  await act(() => vi.advanceTimersByTime(1));
  expect(rate()?.getAttribute("aria-label")).toBe("Recent output rate (same model): 100.0 tok/s");

  vi.setSystemTime(nextStart + 25 * 60 * 60_000);
  const laterRun = {
    ...nextRun,
    id: RunId.make("recent-rate-later-run"),
    requestedAt: at(nextStart + 25 * 60 * 60_000),
    startedAt: at(nextStart + 25 * 60 * 60_000),
  };
  const later = { ...active, runs: [prevRun, laterRun] };
  await act(() =>
    appAtomRegistry.set(atom, { environmentId: scope.environmentId, projection: later }),
  );
  await screen.rerender(view(later));
  expect(rate()).toBeNull();
});

function runningReplyFixture(name: string, tokens: number, lastDeltaAtMs: number) {
  const fixture = makeThreadProjectionFixture();
  const sample = threadWithHistory(name, 1);
  const at = DateTime.makeUnsafe;
  const run = {
    ...sample.runs[0]!,
    rootNodeId: NodeId.make(`${name}-root`),
    status: "running" as const,
    completedAt: null,
    requestedAt: at(9_000),
    startedAt: at(10_000),
    workStartedAt: at(10_000),
  };
  const firstDeltaAtMs = 10_000;
  return {
    scope: { environmentId: EnvironmentId.make(name), threadId: sample.id },
    projection: {
      ...fixture,
      thread: { ...fixture.thread, id: sample.id },
      runs: [run],
      turnItems: [
        {
          ...assistantItem(sample.id, run.id, `${name}-reply`, 1, "a".repeat(tokens * 4), true),
          nodeId: run.rootNodeId,
          startedAt: at(firstDeltaAtMs),
          updatedAt: at(lastDeltaAtMs),
          outputTiming: { firstDeltaAtMs, lastDeltaAtMs },
        },
      ],
    },
  };
}

const STREAMING_NOW = 13_500;

function pendingQuestion(nodeId: NodeId): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(`${nodeId}-question`),
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending",
    kind: "user_input",
    responseCapability: { type: "message" },
    createdAt: DateTime.makeUnsafe(13_000),
    resolvedAt: null,
  };
}

function rateHarness(name: string) {
  const live = runningReplyFixture(name, 300, 13_000);
  const atom = Atom.make<{ environmentId: typeof live.scope.environmentId; projection: unknown }>({
    environmentId: live.scope.environmentId,
    projection: live.projection,
  });
  const details = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(atom as never);
  const reply = live.projection.turnItems[0]!;
  function Probe({ projection }: { readonly projection: ThreadStructure }) {
    return (
      <AppAtomRegistryProvider>
        <ComposerOutputRate scope={live.scope} projection={projection} />
      </AppAtomRegistryProvider>
    );
  }
  const revision = (
    tokens: number,
    time: number,
    extra: {
      readonly runtimeRequests?: ThreadStructure["runtimeRequests"];
      readonly runs?: ThreadStructure["runs"];
      readonly turnItems?: ThreadStructure["turnItems"];
    } = {},
    updatedAtMs: number | null = null,
  ) => ({
    ...live.projection,
    ...extra,
    turnItems: [
      {
        ...reply,
        text: "a".repeat(tokens * 4),
        updatedAt: DateTime.makeUnsafe(updatedAtMs ?? time),
        outputTiming: { firstDeltaAtMs: 10_000, lastDeltaAtMs: time },
      },
    ],
  });
  return { live, atom, reply, Probe, revision, details };
}

function chipParts(chip: Element) {
  const host = chip.parentElement!;
  const visual = host.querySelector<HTMLElement>("[data-rate-visual]")!;
  const reels = () => Array.from(visual.querySelectorAll<HTMLElement>("[data-rate-column]"));
  const texts = () => Array.from(visual.querySelectorAll<HTMLElement>("[data-rate-text]"));
  const indexes = () => reels().map((reel) => reel.dataset.rateIndex);
  return { host, visual, reels, texts, indexes };
}

it("rolls only the digits that changed, and only while the run streams", async () => {
  using _clock = vi.spyOn(Date, "now").mockReturnValue(STREAMING_NOW);
  const { live, atom, Probe, revision, details } = rateHarness("roll-output-rate");
  using _details = details;
  await using screen = await render(<Probe projection={live.projection as ThreadStructure} />, {
    router: false,
  });
  const update = async (
    tokens: number,
    time: number,
    extra: { readonly runtimeRequests?: ThreadStructure["runtimeRequests"] } = {},
  ) => {
    const projection = revision(tokens, time, extra);
    await act(() =>
      appAtomRegistry.set(atom, { environmentId: live.scope.environmentId, projection }),
    );
    await screen.rerender(<Probe projection={projection as ThreadStructure} />);
  };
  const chip = screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }).element();
  const parts = chipParts(chip);
  await vi.waitFor(() => expect(parts.indexes()).toEqual(["2", "1", "1", "1"]));
  expect(parts.texts().map((node) => node.textContent)).toEqual(["≈", ".", " tok/s"]);
  expect(chip.contains(parts.visual)).toBe(false);
  expect(parts.reels().every((reel) => reel.style.transition === "none")).toBe(true);
  const firstReels = parts.reels();
  const firstTexts = parts.texts();

  await update(310, 13_041);
  await vi.waitFor(() => expect(chip.textContent).toBe("≈101.9 tok/s"));
  expect(parts.indexes()).toEqual(["2", "1", "2", "10"]);
  expect(parts.reels().slice(0, 2)).toEqual(firstReels.slice(0, 2));
  expect(parts.texts()).toEqual(firstTexts);
  expect(firstReels[0]!.style.transition).toBe("none");
  expect(parts.reels()[2]!.style.transition).toMatch(/^transform 320ms/u);
  expect(chip.textContent).toMatch(/^≈\d+\.\d tok\/s$/u);

  await update(306, 13_000);
  await vi.waitFor(() => expect(chip.textContent).toBe("≈102.0 tok/s"));
  await vi.waitFor(() => expect(parts.indexes()).toEqual(["2", "1", "3", "1"]));

  await update(312, 13_000, {
    runtimeRequests: [pendingQuestion(live.projection.runs[0]!.rootNodeId)],
  });
  await vi.waitFor(() => expect(chip.textContent).toBe("≈104.0 tok/s"));
  await vi.waitFor(() => expect(parts.indexes()).toEqual(["2", "1", "5", "1"]));
  expect(parts.reels().every((reel) => reel.style.transition === "none")).toBe(true);
  expect(chip.dataset.rateLive).toBeUndefined();
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
});

it("shows no live state while the run waits on a person or has stalled, and returns once it moves again", async () => {
  using _timers = fakeTimers({ now: STREAMING_NOW });
  const { live, atom, Probe, revision, details } = rateHarness("waiting-output-rate");
  using _details = details;
  await using screen = await render(<Probe projection={live.projection} />, { router: false });
  const update = async (...args: Parameters<typeof revision>) => {
    const projection = revision(...args);
    await act(() =>
      appAtomRegistry.set(atom, {
        environmentId: live.scope.environmentId,
        projection,
      }),
    );
    await screen.rerender(<Probe projection={projection as ThreadStructure} />);
  };
  const chip = () => screen.getByRole("img", { name: /rate/i }).element();
  const badge = () => document.querySelector("[data-rate-live-badge]");
  expect(chip().dataset.rateLive).toBe("true");
  expect(badge()).not.toBeNull();

  await update(300, 13_000, {
    runtimeRequests: [pendingQuestion(live.projection.runs[0]!.rootNodeId)],
  });
  expect(chip().dataset.rateLive).toBeUndefined();
  expect(badge()).toBeNull();
  expect(chip().parentElement!.querySelector("[data-rate-sheen]")).toBeNull();

  await update(300, 13_000);
  expect(chip().dataset.rateLive).toBe("true");
  await act(() => vi.advanceTimersByTime(STALLED_AFTER_MS + 1));
  expect(chip().dataset.rateLive).toBeUndefined();
  expect(badge()).toBeNull();

  await update(300, 13_000, {}, STREAMING_NOW + STALLED_AFTER_MS + 1);
  expect(chip().dataset.rateLive).toBe("true");
  expect(badge()).not.toBeNull();
});

it("keeps every digit still under reduced motion, and shows no live state once a run settles", async () => {
  using _style = installStyles();
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _motion = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  using _clock = vi.spyOn(Date, "now").mockReturnValue(STREAMING_NOW);
  const { live, atom, reply, Probe, revision, details } = rateHarness("reduced-output-rate");
  using _details = details;
  await using screen = await render(
    <div className="@container/context-footer" style={{ width: 600 }}>
      <Probe projection={live.projection as ThreadStructure} />
    </div>,
    { router: false },
  );
  const chip = screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }).element();
  const parts = chipParts(chip);
  const sheen = parts.host.querySelector<HTMLElement>("[data-rate-sheen]")!;
  expect(sheen).not.toBeNull();
  expect(getComputedStyle(sheen).display).toBe("none");

  await act(() =>
    appAtomRegistry.set(atom, {
      environmentId: live.scope.environmentId,
      projection: revision(310, 13_041),
    }),
  );
  await vi.waitFor(() => expect(chip.textContent).toBe("≈101.9 tok/s"));
  await vi.waitFor(() => expect(parts.indexes()).toEqual(["2", "1", "2", "10"]));
  expect(parts.reels().every((reel) => reel.style.transition === "none")).toBe(true);

  const run = live.projection.runs[0]!;
  await screen.rerender(
    <Probe
      projection={{
        ...live.projection,
        runs: [{ ...run, status: "completed", completedAt: DateTime.makeUnsafe(14_000) }],
        turnItems: [
          {
            ...reply,
            streaming: false,
            status: "completed",
            completedAt: DateTime.makeUnsafe(14_000),
          },
        ],
      }}
    />,
  );
  const settledChip = document.querySelector<HTMLElement>("[data-composer-output-rate]");
  if (settledChip !== null) expect(settledChip.dataset.rateLive).toBeUndefined();
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
  expect(document.querySelector("[data-rate-sheen]")).toBeNull();
});

const liveState = async () => {
  const chip = page.getByRole("img", { name: /rate/i });
  await expect.element(chip).toBeInTheDocument();
  return chip.element().dataset.rateLive === "true";
};

it("stays live while a reply keeps streaming past three minutes, on the timestamps the page projection drops", async () => {
  using _clock = vi.spyOn(Date, "now").mockReturnValue(191_000);
  const { live, atom, Probe, revision, details } = rateHarness("long-stream-output-rate");
  using _details = details;
  const streaming = revision(3000, 190_999, {}, 190_999);
  const {
    text: _text,
    updatedAt: _updatedAt,
    outputTiming: _timing,
    ...pageReply
  } = streaming.turnItems[0]!;
  const page = { ...streaming, turnItems: [pageReply] } as unknown as ThreadStructure;
  await act(() =>
    appAtomRegistry.set(atom, {
      environmentId: live.scope.environmentId,
      projection: streaming,
    }),
  );
  await using screen = await render(<Probe projection={page} />, { router: false });
  expect(await liveState()).toBe(true);
  expect(document.querySelector("[data-rate-live-badge]")).not.toBeNull();

  const stalled = revision(3000, 10_000, {}, 10_000);
  const {
    text: _sText,
    updatedAt: _sUpdatedAt,
    outputTiming: _sTiming,
    ...stalledReply
  } = stalled.turnItems[0]!;
  await act(() =>
    appAtomRegistry.set(atom, {
      environmentId: live.scope.environmentId,
      projection: stalled,
    }),
  );
  await screen.rerender(
    <Probe projection={{ ...stalled, turnItems: [stalledReply] } as unknown as ThreadStructure} />,
  );
  expect(await liveState()).toBe(false);
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
});

it("shows no live state while the run or one of its tools waits, even without a request pending", async () => {
  using _clock = vi.spyOn(Date, "now").mockReturnValue(STREAMING_NOW);
  const { live, atom, Probe, revision, details } = rateHarness("tool-wait-output-rate");
  using _details = details;
  await using screen = await render(<Probe projection={live.projection as ThreadStructure} />, {
    router: false,
  });
  expect(await liveState()).toBe(true);
  const base = revision(300, 13_000);
  const run = base.runs[0]!;
  const at = DateTime.makeUnsafe;
  const waitingCommand = {
    id: TurnItemId.make("tool-wait-command"),
    threadId: live.scope.threadId,
    runId: run.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    title: null,
    status: "waiting" as const,
    type: "command_execution" as const,
    input: "npm test",
    startedAt: at(13_100),
    completedAt: null,
    updatedAt: at(13_100),
  };
  const show = async (projection: Record<string, unknown>) => {
    await act(() =>
      appAtomRegistry.set(atom, {
        environmentId: live.scope.environmentId,
        projection: { ...base, ...projection },
      }),
    );
    await screen.rerender(
      <Probe projection={{ ...base, ...projection } as unknown as ThreadStructure} />,
    );
  };

  await show({ turnItems: [...base.turnItems, waitingCommand] });
  expect(await liveState()).toBe(false);
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
  expect(document.querySelector("[data-rate-sheen]")).toBeNull();

  await show({ turnItems: [...base.turnItems, { ...waitingCommand, status: "running" }] });
  expect(await liveState()).toBe(true);

  await show({ turnItems: base.turnItems, runs: [{ ...run, status: "waiting" as const }] });
  expect(await liveState()).toBe(false);

  await show({ turnItems: base.turnItems, runs: [run] });
  expect(await liveState()).toBe(true);
});

it("holds the reading still from the first frame once the run waits, with no intermediate values", async () => {
  using _timers = fakeTimers({ now: STREAMING_NOW });
  const { live, atom, Probe, revision, details } = rateHarness("still-output-rate");
  using _details = details;
  await using screen = await render(<Probe projection={live.projection as ThreadStructure} />, {
    router: false,
  });
  const update = async (...args: Parameters<typeof revision>) => {
    const projection = revision(...args);
    await act(() =>
      appAtomRegistry.set(atom, { environmentId: live.scope.environmentId, projection }),
    );
    await screen.rerender(<Probe projection={projection as ThreadStructure} />);
  };
  const chip = screen.getByRole("img", { name: "Estimated output rate: 100.0 tok/s" }).element();
  const parts = chipParts(chip);
  const visibleText = () =>
    Array.from(parts.visual.children, (node) => {
      const column = node.querySelector<HTMLElement>("[data-rate-column]");
      if (column === null) return node.textContent ?? "";
      return column.children[Number(column.dataset.rateIndex)]?.textContent ?? "";
    }).join("");
  const shown = () => `${visibleText()}|${chip.textContent}`;

  await update(306, 13_000);
  await vi.waitFor(() => expect(chip.textContent).toBe("≈102.0 tok/s"));

  const writes = new Set<string>();
  const observer = new MutationObserver(() => {
    writes.add(shown());
  });
  observer.observe(parts.host, { childList: true, subtree: true, characterData: true });
  try {
    await update(312, 13_000, {
      runtimeRequests: [pendingQuestion(live.projection.runs[0]!.rootNodeId)],
    });
    const frames: string[] = [];
    for (let frame = 0; frame < 30; frame++) {
      await act(async () => {
        vi.advanceTimersByTime(16);
      });
      frames.push(shown());
    }
    expect(new Set(frames)).toEqual(new Set(["≈104.0 tok/s|≈104.0 tok/s"]));
    expect(writes).toEqual(new Set(["≈104.0 tok/s|≈104.0 tok/s"]));
  } finally {
    observer.disconnect();
  }
});

it("wakes from stalled on the first live projection update without a parent rerender, even at the same rate", async () => {
  using _timers = fakeTimers({ now: 193_001 });
  const { live, atom, Probe, revision, details } = rateHarness("wake-without-rerender");
  using _details = details;
  const page = live.projection as ThreadStructure;
  await using screen = await render(<Probe projection={page} />, { router: false });
  const chip = () => screen.getByRole("img", { name: /rate/i }).element();
  expect(chip().dataset.rateLive).toBeUndefined();
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();

  await act(() =>
    appAtomRegistry.set(atom, {
      environmentId: live.scope.environmentId,
      projection: revision(300, 13_000, {}, 193_002),
    }),
  );
  await vi.waitFor(() => expect(chip().dataset.rateLive).toBe("true"));
  expect(document.querySelector("[data-rate-live-badge]")).not.toBeNull();
});

it("clears live state after a renewed deadline expires without a parent rerender, and wakes again on the next chunk", async () => {
  using _timers = fakeTimers({ now: 14_000 });
  const { live, atom, Probe, revision, details } = rateHarness("renewed-deadline-output-rate");
  using _details = details;
  const page = live.projection as ThreadStructure;
  await using screen = await render(<Probe projection={page} />, { router: false });
  const chip = () => screen.getByRole("img", { name: /rate/i }).element();
  expect(chip().dataset.rateLive).toBe("true");
  expect(document.querySelector("[data-rate-live-badge]")).not.toBeNull();

  await act(() => vi.advanceTimersByTime(1_000));
  await act(() =>
    appAtomRegistry.set(atom, {
      environmentId: live.scope.environmentId,
      projection: revision(300, 13_000, {}, 15_000),
    }),
  );

  await act(() => vi.advanceTimersByTime(178_000));
  expect(chip().dataset.rateLive).toBe("true");
  expect(document.querySelector("[data-rate-live-badge]")).not.toBeNull();

  await act(() => vi.advanceTimersByTime(2_000));
  expect(chip().dataset.rateLive).toBeUndefined();
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
  expect(document.querySelector("[data-rate-sheen]")).toBeNull();

  await act(() => vi.advanceTimersByTime(1_000));
  await act(() =>
    appAtomRegistry.set(atom, {
      environmentId: live.scope.environmentId,
      projection: revision(300, 13_000, {}, 196_000),
    }),
  );
  await vi.waitFor(() => expect(chip().dataset.rateLive).toBe("true"));
  expect(document.querySelector("[data-rate-live-badge]")).not.toBeNull();

  await act(() => vi.advanceTimersByTime(STALLED_AFTER_MS));
  expect(chip().dataset.rateLive).toBeUndefined();
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
  expect(document.querySelector("[data-rate-sheen]")).toBeNull();
});

it("re-arms earlier and clears live state when the server clock offset jumps ahead", async () => {
  using _timers = fakeTimers({ now: 14_000 });
  const { live, Probe, details } = rateHarness("clock-offset-output-rate");
  using _details = details;
  try {
    await using screen = await render(<Probe projection={live.projection as ThreadStructure} />, {
      router: false,
    });
    const chip = () => screen.getByRole("img", { name: /rate/i }).element();
    expect(chip().dataset.rateLive).toBe("true");

    await act(() => {
      recordServerClock(live.scope.environmentId, {
        serverTimeMs: 134_000,
        requestedAtMs: 14_000,
        receivedAtMs: 14_000,
      });
    });
    expect(chip().dataset.rateLive).toBe("true");

    await act(() => vi.advanceTimersByTime(59_000));
    expect(chip().dataset.rateLive).toBeUndefined();
    expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
    expect(document.querySelector("[data-rate-sheen]")).toBeNull();
  } finally {
    recordServerClock(live.scope.environmentId, {
      serverTimeMs: undefined,
      requestedAtMs: 0,
      receivedAtMs: 0,
    });
  }
});

it("never stays stuck live when the clock crosses the deadline while arming", async () => {
  let now = 192_999;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
    const current = now;
    now = 193_000;
    return current;
  });
  using _restore = {
    [Symbol.dispose]: () => {
      nowSpy.mockRestore();
    },
  };
  const { live, Probe, details } = rateHarness("boundary-arm-output-rate");
  using _details = details;
  await using screen = await render(<Probe projection={live.projection as ThreadStructure} />, {
    router: false,
  });
  const chip = screen.getByRole("img", { name: /rate/i }).element();
  expect(chip.dataset.rateLive).toBeUndefined();
  expect(document.querySelector("[data-rate-live-badge]")).toBeNull();
  expect(document.querySelector("[data-rate-sheen]")).toBeNull();
});

it("hides the inline running badge alongside the inline rate chip below 24rem", async () => {
  using _style = installStyles();
  using _clock = vi.spyOn(Date, "now").mockReturnValue(STREAMING_NOW);
  const { live, Probe, details } = rateHarness("inline-badge-narrow");
  using _details = details;
  await using _screen = await render(
    <div className="@container/context-footer" style={{ width: 200 }}>
      <Probe projection={live.projection as ThreadStructure} />
    </div>,
    { router: false },
  );
  const badge = document.querySelector<HTMLElement>("[data-rate-live-badge]")!;
  expect(badge).not.toBeNull();
  expect(getComputedStyle(badge).display).toBe("none");
});
