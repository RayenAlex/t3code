import { createMemoryHistory } from "@tanstack/react-router";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { makeThreadProjectionFixture } from "~/test-fixtures";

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

  // Subsequent streaming chunks on an unrelated reasoning block must not re-render RateChip.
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
  // Stream 360 tokens over 4s (startedAt=2s, updatedAt=6s) -> 90.0 tok/s estimate.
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
  // Hold the prior thinking rate across the full 800ms floor so reply warmup never dips to ~22 tok/s.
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

  // The close can include text that never arrived in live deltas.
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

  // Settlement arrives at 154.0 tok/s (770 tokens over 5s after thinking begins at 1s).
  // Observe live textContent mutations while waiting for settle to prove smooth interpolation.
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
  // AppRoot provides the router for the complete composer event flow.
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
