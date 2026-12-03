import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  TurnItemId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";

import {
  ENVIRONMENT_ID,
  assistantItem,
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
