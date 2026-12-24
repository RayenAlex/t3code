import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadProjectionFixture } from "~/test-fixtures";

import { assistantItem, threadWithHistory } from "../../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../../test/render";
import { deriveLiveStreamTps } from "../../core/outputRate";
import { LiveRateLabel } from "./SessionTelemetryTab";

it("animates second-tick rates on the DOM, settles, and cancels when the rate becomes unavailable", async () => {
  let rate: number | null = null;
  const readLiveTps = () => rate;
  const onRender = vi.fn();
  const label = (read?: typeof readLiveTps) => (
    <Profiler id="session-rate" onRender={onRender}>
      <LiveRateLabel progress={null} readLiveTps={read} template="~{value}" fallback="waiting" />
    </Profiler>
  );
  await using screen = await render(label(), { router: false });
  using _timers = fakeTimers({ now: 10_000 });
  using request = vi.spyOn(globalThis, "requestAnimationFrame");
  using cancel = vi.spyOn(globalThis, "cancelAnimationFrame");

  await screen.rerender(label(readLiveTps));
  const node = screen.getByText("waiting", { exact: true }).element();
  onRender.mockClear();
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  rate = 100;
  await advance(1000);
  expect(node.textContent).toBe("~100");
  expect(request).not.toHaveBeenCalled();

  rate = 200;
  await advance(1000);
  expect(node.textContent).toBe("~100");
  expect(request).toHaveBeenCalledTimes(1);
  await advance(96);
  expect(node.textContent).toMatch(/^~1[0-9]{2}/);
  expect(node.textContent).not.toBe("~100");
  await advance(904);
  expect(node.textContent).toBe("~200");
  const settledFrames = request.mock.calls.length;
  await advance(1000);
  expect(request).toHaveBeenCalledTimes(settledFrames);

  rate = 300;
  await advance(1000);
  expect(request).toHaveBeenCalledTimes(settledFrames + 1);
  await screen.rerender(label(() => null));
  expect(node.textContent).toBe("waiting");
  expect(cancel).toHaveBeenCalledTimes(1);
  await advance(1000);
  expect(request).toHaveBeenCalledTimes(settledFrames + 1);
  expect(onRender).toHaveBeenCalledTimes(1);
});

it("snaps to new live targets with reduced motion", async () => {
  const reduced = matchMedia("all");
  using _media = vi.spyOn(globalThis, "matchMedia").mockReturnValue(reduced);
  await using screen = await render(
    <LiveRateLabel progress={null} readLiveTps={() => 50} template="~{value}" fallback="waiting" />,
    { router: false },
  );
  using request = vi.spyOn(globalThis, "requestAnimationFrame");
  const node = screen.getByText("~50", { exact: true }).element();

  await screen.rerender(
    <LiveRateLabel
      progress={null}
      readLiveTps={() => 150}
      template="~{value}"
      fallback="waiting"
    />,
  );
  expect(node.textContent).toBe("~150");
  expect(request).not.toHaveBeenCalled();
});

it("keeps the same live rate in Session Glance while tool steps report no decode rate", async () => {
  const fixture = makeThreadProjectionFixture();
  const sample = threadWithHistory("session-glance-tool-gap", 1, {
    instanceId: ProviderInstanceId.make("codex-acp"),
    model: "gpt-5.4",
  });
  const at = DateTime.makeUnsafe;
  const run = {
    ...sample.runs[0]!,
    status: "running" as const,
    startedAt: at(10_000),
    completedAt: null,
  };
  const reply = {
    ...assistantItem(sample.id, run.id, "glance-reply", 1, "a".repeat(80)),
    startedAt: at(11_000),
    updatedAt: at(11_200),
    completedAt: at(11_200),
  };
  let projection: OrchestrationV2ThreadProjection = {
    ...fixture,
    thread: { ...fixture.thread, id: sample.id },
    runs: [run],
    turnItems: [reply],
  };
  let progress = { outputTokens: 600, activeMs: 3000, startedAtMs: 10_000, reportedAtMs: 13_000 };
  const readLiveTps = (serverNowMs: number) =>
    deriveLiveStreamTps({
      projection,
      runId: run.id,
      runStartedAtMs: 10_000,
      providerProgress: progress,
      serverNowMs,
      environmentId: "session-glance-tool-gap",
    });
  await using screen = await render(
    <LiveRateLabel progress={null} template="~{value}" fallback="—" />,
    { router: false },
  );
  using _timers = fakeTimers({ now: 13_000 });
  await screen.rerender(
    <LiveRateLabel progress={null} readLiveTps={readLiveTps} template="~{value}" fallback="—" />,
  );
  const label = screen.getByText("~200", { exact: true }).element();
  progress = { ...progress, activeMs: 50, outputTokens: 8 };
  projection = {
    ...projection,
    turnItems: [
      reply,
      {
        ...reply,
        id: TurnItemId.make("glance-command"),
        ordinal: 2,
        type: "command_execution",
        status: "running",
        input: "cat fixture",
        startedAt: at(13_000),
        updatedAt: at(13_000),
        completedAt: null,
      },
    ],
  };
  await act(() => vi.advanceTimersByTime(3000));
  expect(label.textContent).toBe("~200");
  projection = {
    ...projection,
    runs: [{ ...run, status: "completed", completedAt: at(16_000) }],
  };
  await act(() => vi.advanceTimersByTime(1000));
  expect(label.textContent).toBe("—");
});
