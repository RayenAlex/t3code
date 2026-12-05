import {
  MessageId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import {
  deriveLiveStreamTps,
  deriveRecentSameModelRate,
  deriveResponseRate,
  deriveSettledEstimatedResponseRate,
  latestRunReasoning,
  latestRunResponse,
  liveOutputTps,
  liveTurnOutputTps,
  recentSameModelRate,
  sampleReasoningRate,
  sampleResponseRate,
  usesCompressedReasoningSummary,
} from "./outputRate";
import { getObservedStreamSpan } from "./runStructure";
import { deriveRunTelemetry } from "./telemetry";

const { thread } = makeThreadProjectionFixture();
const at = DateTime.makeUnsafe;
const run = {
  id: RunId.make("run"),
  threadId: thread.id,
  ordinal: 1,
  providerInstanceId: thread.providerInstanceId,
  modelSelection: thread.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("request"),
  rootNodeId: null,
  activeAttemptId: null,
  checkpointId: null,
  contextHandoffId: null,
  status: "completed" as const,
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: at(20_000),
};
const timing = { firstDeltaAtMs: 12_000, lastDeltaAtMs: 16_000, contentTokens: 238 };
const reply = {
  id: TurnItemId.make("reply"),
  threadId: thread.id,
  runId: run.id,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: ProviderTurnId.make("provider-turn"),
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 3,
  title: null,
  status: "completed" as const,
  type: "assistant_message" as const,
  messageId: MessageId.make("reply"),
  streaming: false,
  text: "a".repeat(96),
  startedAt: at(1_000),
  completedAt: at(20_000),
  updatedAt: at(20_000),
  outputTiming: timing,
};

const responseCompletion = { itemId: reply.id, completedAtMs: 18_519, outputTokens: 325 };
const settled = { kind: "timing", firstDeltaAtMs: 12_000, lastDeltaAtMs: 16_000 } as const;

it("picks the run's latest reply by ordinal and skips background notes", () => {
  const items = [
    { ...reply, id: TurnItemId.make("older"), ordinal: 1 },
    { ...reply, id: TurnItemId.make("note"), ordinal: 4, delivery: "async" as const },
    { ...reply, id: TurnItemId.make("latest"), ordinal: 3 },
  ];
  expect(latestRunResponse(items, run.id)?.id).toBe(TurnItemId.make("latest"));
  expect(latestRunResponse(items, RunId.make("another-run"))).toBeUndefined();
});

it("includes the tail after the last delta and uses only the matched request's usage", () => {
  const english = {
    ...reply,
    outputTiming: { firstDeltaAtMs: 12_000, lastDeltaAtMs: 15_367, contentTokens: 322 },
  };
  const items = [
    english,
    { ...reply, id: TurnItemId.make("older"), ordinal: 1 },
    { ...reply, id: TurnItemId.make("note"), ordinal: 4, delivery: "async" as const },
  ];
  const response = latestRunResponse(items, run.id)!;
  const sample = sampleResponseRate(items, response.id, run);
  expect(sample).toEqual({ kind: "timing", firstDeltaAtMs: 12_000, lastDeltaAtMs: 15_367 });
  expect(deriveResponseRate(response, sample, responseCompletion)).toBe(325_000 / 6519);
});

it("estimates only while the reply streams, then rates the settled reply from its own request", () => {
  const working = { ...run, status: "running" as const, completedAt: null };
  const active = { ...reply, streaming: true, status: "running" as const, completedAt: null };
  const estimate = sampleResponseRate([active], active.id, working);
  expect(estimate).toEqual({ kind: "estimate", tps: 6 });
  expect(deriveResponseRate(active, estimate, responseCompletion)).toBeNull();
  for (const state of [working, run]) {
    const sample = sampleResponseRate([reply], reply.id, state);
    expect(sample).toEqual(settled);
    expect(deriveResponseRate(reply, sample, undefined)).toBeNull();
    expect(deriveResponseRate(reply, sample, responseCompletion)).toBe(325_000 / 6519);
  }
  expect(sampleResponseRate([], reply.id, working)).toBeNull();
});

it("estimates a reply without timing when first observed within its live window", () => {
  const working = { ...run, status: "running" as const, completedAt: null };
  const { outputTiming: _timing, ...unTimed } = reply;
  const active = {
    ...unTimed,
    id: TurnItemId.make("untimed-early-reply"),
    streaming: true,
    status: "running" as const,
    completedAt: null,
    updatedAt: at(3_000),
  };
  expect(sampleResponseRate([active], active.id, working)).toEqual({
    kind: "estimate",
    tps: 12,
  });
  const late = {
    ...active,
    id: TurnItemId.make("untimed-late-reply"),
    updatedAt: at(14_000),
  };
  expect(sampleResponseRate([late], late.id, working)).toBeNull();
});

it("rejects missing, mismatched or out-of-order response timing rather than using the turn end", () => {
  const working = { ...run, status: "running" as const, completedAt: null };
  const { outputTiming: _timing, ...buffered } = reply;
  const bufferedSample = sampleResponseRate([buffered], buffered.id, working);
  expect(bufferedSample).toBeNull();
  expect(deriveResponseRate(buffered, bufferedSample, responseCompletion)).toBeNull();
  for (const completion of [
    { ...responseCompletion, itemId: TurnItemId.make("previous-response") },
    { ...responseCompletion, completedAtMs: 15_000 },
  ]) {
    expect(deriveResponseRate(reply, settled, completion)).toBeNull();
  }
});

it.each([12_000, 12_099, 12_250])("drops a short or held burst ending at %s", (lastDeltaAtMs) => {
  const id = TurnItemId.make(`held-burst-${lastDeltaAtMs}`);
  const sample = sampleResponseRate(
    [
      {
        ...reply,
        id,
        status: "running",
        streaming: true,
        outputTiming: { ...timing, lastDeltaAtMs },
      },
    ],
    id,
    { ...run, status: "running", completedAt: null },
  );
  expect(sample?.kind).not.toBe("estimate");
});

it("estimates active thinking, holds completed thinking during an active run, and stops when settled", () => {
  const working = { ...run, status: "running" as const, completedAt: null };
  const firstThinking = {
    id: TurnItemId.make("thinking-1"),
    threadId: thread.id,
    runId: run.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("provider-turn"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    title: null,
    status: "running" as const,
    type: "reasoning" as const,
    streaming: true,
    text: "a".repeat(200),
    startedAt: at(1_000),
    completedAt: null,
    updatedAt: at(2_000),
  };
  const completedFirst = {
    ...firstThinking,
    status: "completed" as const,
    streaming: false,
    text: "a".repeat(480),
    completedAt: at(3_000),
    updatedAt: at(3_000),
  };
  const openingSecond = {
    ...firstThinking,
    id: TurnItemId.make("thinking-2"),
    ordinal: 4,
    text: "a".repeat(16),
    startedAt: at(6_000),
    updatedAt: at(6_050),
  };
  const activeSecond = {
    ...openingSecond,
    text: "a".repeat(320),
    updatedAt: at(7_000),
  };

  expect(latestRunReasoning([firstThinking, openingSecond], run.id)?.id).toBe(openingSecond.id);
  expect(latestRunReasoning([firstThinking], RunId.make("another-run"))).toBeUndefined();
  expect(sampleReasoningRate([firstThinking], run.id, firstThinking.id, working)).toBe(50);
  expect(sampleReasoningRate([completedFirst], run.id, completedFirst.id, working)).toBe(50);
  // While the next thinking block is below MIN_SPAN_MS, keep the previous completed thinking rate.
  expect(
    sampleReasoningRate([completedFirst, openingSecond], run.id, openingSecond.id, working),
  ).toBe(50);
  expect(
    sampleReasoningRate([completedFirst, activeSecond], run.id, activeSecond.id, working),
  ).toBe(80);
  // A single-burst reasoning summary closed seconds later by a tool call keeps the prior rate
  // instead of dividing its short summary text by the tool-call generation delay.
  const singleBurst = {
    ...firstThinking,
    id: TurnItemId.make("thinking-burst"),
    ordinal: 6,
    text: "a".repeat(240),
    startedAt: at(10_000),
    updatedAt: at(10_000),
  };
  const delayedClose = {
    ...singleBurst,
    status: "completed" as const,
    streaming: false,
    completedAt: at(15_200),
    updatedAt: at(15_200),
  };
  expect(sampleReasoningRate([completedFirst, singleBurst], run.id, singleBurst.id, working)).toBe(
    50,
  );
  expect(
    sampleReasoningRate([completedFirst, delayedClose], run.id, delayedClose.id, working),
  ).toBe(50);
  // Cold-reading an already-completed reasoning block never observed live returns null.
  const coldCompleted = {
    ...delayedClose,
    id: TurnItemId.make("thinking-cold"),
    ordinal: 7,
  };
  expect(sampleReasoningRate([coldCompleted], run.id, coldCompleted.id, working)).toBeNull();
  expect(sampleReasoningRate([completedFirst], run.id, completedFirst.id, run)).toBeNull();
});

it("computes liveOutputTps only when active model time meets the 1000ms noise floor", () => {
  expect(liveOutputTps(null)).toBeNull();
  expect(
    liveOutputTps({ outputTokens: 100, activeMs: 999, startedAtMs: 0, reportedAtMs: 999 }),
  ).toBeNull();
  expect(
    liveOutputTps({ outputTokens: 100, activeMs: 2_000, startedAtMs: 0, reportedAtMs: 2_000 }),
  ).toBe(50);
});

it("applies the 800ms ramp floor, tracks a 4s sliding window, holds on silence, and rebases after >4s pauses", () => {
  const working = { ...run, status: "running" as const, completedAt: null };
  const id = TurnItemId.make("sliding-reply");
  const chunk = (lastDeltaAtMs: number, chars: number) => ({
    ...reply,
    id,
    streaming: true,
    status: "running" as const,
    completedAt: null,
    startedAt: at(10_000),
    updatedAt: at(lastDeltaAtMs),
    text: "a".repeat(chars),
    outputTiming: { firstDeltaAtMs: 10_000, lastDeltaAtMs },
  });

  // 250ms burst of 24 tokens ramps against the 800ms floor -> 30 tok/s (not 96 tok/s).
  expect(sampleResponseRate([chunk(10_250, 96)], id, working)).toEqual({
    kind: "estimate",
    tps: 30,
  });

  // At 1s elapsed, total 50 tokens -> 50 tok/s.
  expect(sampleResponseRate([chunk(11_000, 200)], id, working)).toEqual({
    kind: "estimate",
    tps: 50,
  });

  // Stream steadily at 100 tok/s up to 5s; once the initial 10s-11s chunk expires from the 4s window,
  // the sliding window reports 100 tok/s (400 tokens in [11s, 15s]).
  for (let t = 12_000; t <= 15_000; t += 1_000) {
    const chars = 200 + ((t - 11_000) / 1000) * 400;
    const sample = sampleResponseRate([chunk(t, chars)], id, working);
    if (t === 15_000) expect(sample).toEqual({ kind: "estimate", tps: 100 });
  }

  // Silence / timestamp tick without new text holds 100 tok/s instead of decaying.
  expect(sampleResponseRate([chunk(18_000, 1800)], id, working)).toEqual({
    kind: "estimate",
    tps: 100,
  });

  // The first snapshot after a pause cannot establish the timing of its new tokens.
  expect(sampleResponseRate([chunk(20_000, 1880)], id, working)).toEqual({
    kind: "estimate",
    tps: 100,
  });
  expect(sampleResponseRate([chunk(21_000, 2280)], id, working)).toEqual({
    kind: "estimate",
    tps: 100,
  });
});

it.each([
  { name: "returning to a ZCode session", gapMs: 30_000, skippedTokens: 2000 },
  { name: "receiving a large ZCode chunk after thinking", gapMs: 10_000, skippedTokens: 800 },
])("keeps the last measured rate when $name", ({ gapMs, skippedTokens }) => {
  const id = TurnItemId.make(`zcode-gap-${gapMs}`);
  const active = { ...run, status: "running" as const, completedAt: null };
  const chunk = (nowMs: number, tokens: number) =>
    sampleResponseRate(
      [
        {
          ...reply,
          id,
          text: "a".repeat(tokens * 4),
          streaming: true,
          status: "running",
          startedAt: at(10_000),
          updatedAt: at(nowMs),
          completedAt: null,
          outputTiming: { firstDeltaAtMs: 10_000, lastDeltaAtMs: nowMs },
        },
      ],
      id,
      active,
    );
  const resumedAt = 11_000 + gapMs;
  expect(chunk(11_000, 100)).toEqual({ kind: "estimate", tps: 100 });
  expect(chunk(resumedAt, 100 + skippedTokens)).toEqual({ kind: "estimate", tps: 100 });
  expect(chunk(resumedAt + 1000, 160 + skippedTokens)).toEqual({ kind: "estimate", tps: 60 });
  expect(getObservedStreamSpan(`response::${reply.threadId}:${id}`)).toEqual({
    start: 11_000,
    end: resumedAt + 1000,
    tokens: skippedTokens + 60,
  });
});

it("rebases another long gap even if the sliding window has no samples yet", () => {
  const id = TurnItemId.make("repeated-zcode-gap");
  const active = { ...run, status: "running" as const, completedAt: null };
  const chunk = (nowMs: number, tokens: number) =>
    sampleResponseRate(
      [
        {
          ...reply,
          id,
          text: "a".repeat(tokens * 4),
          streaming: true,
          startedAt: at(10_000),
          updatedAt: at(nowMs),
          outputTiming: { firstDeltaAtMs: 10_000, lastDeltaAtMs: nowMs },
        },
      ],
      id,
      active,
    );
  expect(chunk(20_000, 2000)).toBeNull();
  expect(chunk(30_000, 4000)).toBeNull();
  expect(chunk(31_000, 4060)).toEqual({ kind: "estimate", tps: 60 });
});

it.each(["turn", "recent"] as const)(
  "feeds the reply window before it takes over the %s rate at 800ms",
  (baseline) => {
    const working = { ...run, status: "running" as const, completedAt: null };
    const id = TurnItemId.make(`steady-reply-with-${baseline}`);
    const firstDeltaAtMs = 10_000;
    for (let elapsed = 0; elapsed <= 6_000; elapsed += 100) {
      const lastDeltaAtMs = firstDeltaAtMs + elapsed;
      const item = {
        ...reply,
        id,
        streaming: true,
        status: "running" as const,
        completedAt: null,
        startedAt: at(firstDeltaAtMs),
        updatedAt: at(lastDeltaAtMs),
        text: "a".repeat((elapsed / 100) * 40),
        outputTiming: { firstDeltaAtMs, lastDeltaAtMs },
      };
      const sample = sampleResponseRate(
        [item],
        id,
        working,
        "",
        baseline === "turn",
        baseline === "recent",
      );
      if (elapsed < 800) {
        expect(sample).toBeNull();
      } else {
        expect(sample, `at ${elapsed}ms`).toEqual({ kind: "estimate", tps: 100 });
      }
      if (elapsed === 700) {
        expect(getObservedStreamSpan(`response::${thread.id}:${id}`)).toEqual({
          start: firstDeltaAtMs + 100,
          end: lastDeltaAtMs,
          tokens: 60,
        });
      }
    }
  },
);

it("drops sub-500ms or held-burst responseCompletions and reuses same-model rates within 120s", () => {
  expect(
    deriveResponseRate(
      reply,
      { kind: "timing", firstDeltaAtMs: 12_000, lastDeltaAtMs: 12_400 },
      { itemId: reply.id, completedAtMs: 12_450, outputTokens: 100 },
    ),
  ).toBeNull();
  expect(
    deriveResponseRate(
      reply,
      { kind: "timing", firstDeltaAtMs: 12_000, lastDeltaAtMs: 12_600 },
      { itemId: reply.id, completedAtMs: 12_700, outputTokens: 100 },
    ),
  ).toBeNull();

  const base = makeThreadProjectionFixture();
  const prevRun = {
    ...run,
    id: RunId.make("prev-run"),
    ordinal: 1,
    startedAt: at(80_000),
    completedAt: at(100_000),
  };
  const attemptId = RunAttemptId.make("prev-attempt");
  const prevTurnId = ProviderTurnId.make("prev-turn");
  const activeRun = {
    ...run,
    id: RunId.make("active-run"),
    ordinal: 2,
    status: "running" as const,
    requestedAt: at(150_000),
    startedAt: at(150_000),
    workStartedAt: at(150_000),
    completedAt: null,
  };
  const projection = {
    ...base,
    runs: [prevRun, activeRun],
    attempts: [
      {
        id: attemptId,
        runId: prevRun.id,
        rootNodeId: base.thread.id as never,
        providerInstanceId: prevRun.providerInstanceId,
        providerThreadId: base.thread.activeProviderThreadId!,
        providerTurnId: prevTurnId,
        attemptOrdinal: 1,
        reason: "initial" as const,
        status: "completed" as const,
        startedAt: prevRun.startedAt,
        completedAt: prevRun.completedAt,
      },
    ],
    providerTurns: [
      {
        id: prevTurnId,
        providerThreadId: base.thread.activeProviderThreadId!,
        nodeId: base.thread.id as never,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed" as const,
        startedAt: prevRun.startedAt,
        completedAt: prevRun.completedAt,
        turnTokenUsage: {
          usageScope: "main_agent" as const,
          usageStatus: "complete" as const,
          inputTokens: 100,
          outputTokens: 400,
          hasSubagents: false,
        },
      },
    ],
  };

  expect(deriveRecentSameModelRate(projection, activeRun)).toBe(20);
  expect(
    deriveRecentSameModelRate(projection, {
      ...activeRun,
      workStartedAt: at(221_000),
    }),
  ).toBeNull();
  expect(
    deriveRecentSameModelRate(projection, {
      ...activeRun,
      modelSelection: { ...activeRun.modelSelection, model: "other-model" },
    }),
  ).toBeNull();
});

it("estimates a settled reply rate only from verified timing or observed streaming, never delayed close", () => {
  const { outputTiming: _timing, ...unTimed } = reply;
  const active = { ...run, status: "running" as const, completedAt: null };
  // Streamed reply observed over 10s..14s (4s, 200 tokens -> 50 tok/s) keeps its real delta span
  // even if completedAt is stamped much later at 30s.
  const streamedId = TurnItemId.make("zcode-streamed-reply");
  const zcodeStreaming = {
    ...unTimed,
    id: streamedId,
    status: "running" as const,
    streaming: true,
    text: "a".repeat(400),
    startedAt: at(10_000),
    completedAt: null,
    updatedAt: at(12_000),
  };
  sampleResponseRate([zcodeStreaming], streamedId, active, "env-zcode");
  sampleResponseRate(
    [{ ...zcodeStreaming, text: "a".repeat(800), updatedAt: at(14_000) }],
    streamedId,
    active,
    "env-zcode",
  );
  const zcodeCompleted = {
    ...unTimed,
    id: streamedId,
    text: "a".repeat(800),
    startedAt: at(10_000),
    completedAt: at(30_000),
    updatedAt: at(30_000),
  };
  expect(deriveSettledEstimatedResponseRate([zcodeCompleted], streamedId, run, "env-zcode")).toBe(
    50,
  );

  // Unverified single-burst reply closed 20s later without outputTiming or live deltas returns null.
  const delayedBurst = {
    ...unTimed,
    id: TurnItemId.make("acp-delayed-burst"),
    text: "a".repeat(400),
    startedAt: at(10_000),
    completedAt: at(30_000),
    updatedAt: at(30_000),
  };
  expect(
    deriveSettledEstimatedResponseRate([delayedBurst], delayedBurst.id, run, "env-zcode"),
  ).toBeNull();

  // Single snapshot without multiple observed deltas (startedAt=10s, updatedAt=20s) returns null.
  const singleSnapId = TurnItemId.make("single-snap-reply");
  const singleSnap = {
    ...unTimed,
    id: singleSnapId,
    status: "running" as const,
    streaming: true,
    text: "a".repeat(400),
    startedAt: at(10_000),
    completedAt: null,
    updatedAt: at(20_000),
  };
  sampleResponseRate([singleSnap], singleSnapId, active, "env-zcode");
  expect(
    deriveSettledEstimatedResponseRate(
      [{ ...singleSnap, status: "completed" as const, streaming: false, completedAt: at(20_000) }],
      singleSnapId,
      run,
      "env-zcode",
    ),
  ).toBeNull();

  // Multi-delta stream with a >4s pause uses observed delta tokens (300 - 100 = 200) over
  // the full first-to-last observed span (7.2s), never dividing full text by the 1.2s tail.
  const pausedId = TurnItemId.make("paused-stream-reply");
  const pausedBase = {
    ...unTimed,
    id: pausedId,
    status: "running" as const,
    streaming: true,
    startedAt: at(10_000),
    completedAt: null,
  };
  sampleResponseRate(
    [{ ...pausedBase, text: "a".repeat(400), updatedAt: at(10_000) }],
    pausedId,
    active,
    "env-zcode",
  );
  sampleResponseRate(
    [{ ...pausedBase, text: "a".repeat(600), updatedAt: at(11_000) }],
    pausedId,
    active,
    "env-zcode",
  );
  sampleResponseRate(
    [{ ...pausedBase, text: "a".repeat(1200), updatedAt: at(17_200) }],
    pausedId,
    active,
    "env-zcode",
  );
  expect(
    deriveSettledEstimatedResponseRate(
      [
        {
          ...pausedBase,
          status: "completed" as const,
          streaming: false,
          // Even if completion snapshot adds extra unobserved text, only observed delta tokens count.
          text: "a".repeat(4000),
          completedAt: at(17_200),
          updatedAt: at(17_200),
        },
      ],
      pausedId,
      run,
      "env-zcode",
    ),
  ).toBeCloseTo(200 / 7.2, 2);

  // Mid-stream join (startedAt=0s, first observed at 20s=100 tok, second at 21s=110 tok):
  // live rate is null on the anchor snapshot, then 10 tok/s on the next delta (never 5 or 27.5).
  const midJoinId = TurnItemId.make("mid-join-reply");
  const midJoinBase = {
    ...unTimed,
    id: midJoinId,
    status: "running" as const,
    streaming: true,
    startedAt: at(0),
    completedAt: null,
  };
  expect(
    sampleResponseRate(
      [{ ...midJoinBase, text: "a".repeat(400), updatedAt: at(20_000) }],
      midJoinId,
      active,
      "env-zcode",
    ),
  ).toBeNull();
  expect(
    sampleResponseRate(
      [{ ...midJoinBase, text: "a".repeat(440), updatedAt: at(21_000) }],
      midJoinId,
      active,
      "env-zcode",
    ),
  ).toEqual({ kind: "estimate", tps: 10 });
  expect(
    deriveSettledEstimatedResponseRate(
      [
        {
          ...midJoinBase,
          status: "completed" as const,
          streaming: false,
          text: "a".repeat(440),
          completedAt: at(21_000),
          updatedAt: at(21_000),
        },
      ],
      midJoinId,
      run,
      "env-zcode",
    ),
  ).toBeCloseTo(10, 2);

  // A completion within the same window can still carry text that never streamed.
  const delayedReasonId = TurnItemId.make("delayed-reason-snap");
  const reasonLive = {
    id: delayedReasonId,
    threadId: thread.id,
    runId: active.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("turn"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running" as const,
    title: null,
    startedAt: at(10_000),
    completedAt: null,
    updatedAt: at(11_000),
    type: "reasoning" as const,
    text: "a".repeat(40),
    streaming: true,
  };
  const readThinking = (item: Extract<OrchestrationV2TurnItem, { type: "reasoning" }>) =>
    sampleReasoningRate([item], active.id, item.id, active, "env-zcode");
  const midJoinThinking = {
    ...reasonLive,
    startedAt: at(0),
    updatedAt: at(20_000),
    text: "a".repeat(400),
  };
  expect(readThinking(midJoinThinking)).toBeNull();
  expect(readThinking({ ...midJoinThinking, updatedAt: at(21_000), text: "a".repeat(440) })).toBe(
    10,
  );
  for (const closedAt of [23_000, 30_000]) {
    expect(
      readThinking({
        ...midJoinThinking,
        status: "completed",
        streaming: false,
        text: "a".repeat(800),
        completedAt: at(closedAt),
        updatedAt: at(closedAt),
      }),
    ).toBe(10);
  }
  expect(getObservedStreamSpan(`reasoning:env-zcode:${thread.id}:${delayedReasonId}`)).toEqual({
    start: 20_000,
    end: 21_000,
    tokens: 10,
  });

  // Verified outputTiming shorter than 500ms is still dropped.
  const shortBurst = {
    ...reply,
    id: TurnItemId.make("zcode-short"),
    outputTiming: { firstDeltaAtMs: 10_000, lastDeltaAtMs: 10_300 },
  };
  expect(
    deriveSettledEstimatedResponseRate([shortBurst], shortBurst.id, run, "env-zcode"),
  ).toBeNull();
});

it("falls back to recent same-model rate for compressed thought summaries while measuring uncompressed CoT live", () => {
  const base = makeThreadProjectionFixture();
  const makeProjection = (model: string, realReasoningTokens: number, chars: number) => {
    const prevRun = {
      ...run,
      id: RunId.make(`cal-prev-${model}`),
      ordinal: 1,
      modelSelection: { ...run.modelSelection, model },
      startedAt: at(10_000),
      completedAt: at(20_000),
    };
    const activeRun = {
      ...run,
      id: RunId.make(`cal-active-${model}`),
      ordinal: 2,
      modelSelection: { ...run.modelSelection, model },
      status: "running" as const,
      startedAt: at(30_000),
      completedAt: null,
    };
    const attemptId = RunAttemptId.make(`cal-attempt-${model}`);
    const turnId = ProviderTurnId.make(`cal-turn-${model}`);
    const prevReason = {
      id: TurnItemId.make(`cal-reason-prev-${model}`),
      threadId: thread.id,
      runId: prevRun.id,
      nodeId: base.thread.id as never,
      providerThreadId: base.thread.activeProviderThreadId!,
      providerTurnId: turnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: at(15_000),
      completedAt: at(20_000),
      updatedAt: at(20_000),
      type: "reasoning" as const,
      text: "a".repeat(chars),
      streaming: false,
    };
    const liveReason = {
      ...prevReason,
      id: TurnItemId.make(`cal-reason-live-${model}`),
      runId: activeRun.id,
      ordinal: 2,
      status: "running" as const,
      startedAt: at(35_000),
      completedAt: null,
      updatedAt: at(37_000),
      // 280 chars = 70 estimated tokens over 2s -> 35 tok/s raw summary rate.
      text: "a".repeat(280),
      streaming: true,
    };
    const projection = {
      ...base,
      runs: [prevRun, activeRun],
      attempts: [
        {
          id: attemptId,
          runId: prevRun.id,
          rootNodeId: base.thread.id as never,
          providerInstanceId: prevRun.providerInstanceId,
          providerThreadId: base.thread.activeProviderThreadId!,
          providerTurnId: turnId,
          attemptOrdinal: 1,
          reason: "initial" as const,
          status: "completed" as const,
          startedAt: prevRun.startedAt,
          completedAt: prevRun.completedAt,
        },
      ],
      providerTurns: [
        {
          id: turnId,
          providerThreadId: base.thread.activeProviderThreadId!,
          nodeId: base.thread.id as never,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed" as const,
          startedAt: prevRun.startedAt,
          completedAt: prevRun.completedAt,
          turnTokenUsage: {
            usageScope: "main_agent" as const,
            usageStatus: "complete" as const,
            inputTokens: 1000,
            // 700 outputTokens over 5s post-TTFT decode -> 140 tok/s settled rate.
            outputTokens: 700,
            reasoningTokens: realReasoningTokens,
            hasSubagents: false,
          },
        },
      ],
      turnItems: [prevReason, liveReason],
    };
    return { projection, activeRun, liveReason };
  };

  // Summary-only model (360 real vs 60 visible = 6x): never amplifies bursty summary chunks;
  // falls back cleanly to the model's settled 140 tok/s rate during thinking.
  const summaryCase = makeProjection("gemini-summary-test", 360, 240);
  expect(usesCompressedReasoningSummary(summaryCase.projection, summaryCase.activeRun)).toBe(true);
  expect(
    deriveLiveStreamTps({
      projection: summaryCase.projection,
      runId: summaryCase.activeRun.id,
      runStartedAtMs: 30_000,
      providerProgress: null,
      serverNowMs: 37_000,
    }),
  ).toBeCloseTo(140, 2);

  // A fast summary burst still cannot override measured decode once calibrated.
  expect(
    deriveLiveStreamTps({
      projection: {
        ...summaryCase.projection,
        turnItems: [
          summaryCase.projection.turnItems[0]!,
          { ...summaryCase.liveReason, text: "a".repeat(1200) },
        ],
      },
      runId: summaryCase.activeRun.id,
      runStartedAtMs: 30_000,
      providerProgress: {
        outputTokens: 160,
        activeMs: 1000,
        startedAtMs: 30_000,
        reportedAtMs: 34_000,
        measuredDecode: true,
      },
      serverNowMs: 37_000,
    }),
  ).toBe(160);

  // Fresh thread with the same model remembers compressed-summary classification.
  expect(
    usesCompressedReasoningSummary(
      { ...summaryCase.projection, runs: [summaryCase.activeRun], turnItems: [] },
      summaryCase.activeRun,
    ),
  ).toBe(true);

  // Full uncompressed CoT model (ratio ~1x) still measures live thinking text directly.
  const fullCot = makeProjection("full-cot-test", 220, 800);
  expect(usesCompressedReasoningSummary(fullCot.projection, fullCot.activeRun)).toBe(false);
  expect(
    deriveLiveStreamTps({
      projection: fullCot.projection,
      runId: fullCot.activeRun.id,
      runStartedAtMs: 30_000,
      providerProgress: null,
      serverNowMs: 37_000,
    }),
  ).toBeCloseTo(35, 2);

  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => stored.set(key, value)),
  };
  vi.stubGlobal("localStorage", storage);
  try {
    const settled = makeProjection("gemini-settlement-cache", 360, 240);
    const completedRun = settled.projection.runs[0]!;
    const newThreadId = ThreadId.make("fresh-thread-same-model");
    const firstRun = { ...settled.activeRun, threadId: newThreadId };
    const newThread = {
      ...base,
      thread: { ...base.thread, id: newThreadId },
      runs: [firstRun],
      turnItems: [{ ...settled.liveReason, threadId: newThreadId }],
    };
    const modelKey = `env-settlement:${firstRun.providerInstanceId}:${firstRun.modelSelection.model}`;
    expect(usesCompressedReasoningSummary(newThread, firstRun, "env-settlement")).toBe(false);
    expect(
      deriveRunTelemetry(settled.projection, completedRun, 0, "env-settlement").activeOutputTps,
    ).toBe(140);
    expect(JSON.parse(storage.setItem.mock.lastCall![1])).toHaveProperty([modelKey], true);
    expect(usesCompressedReasoningSummary(newThread, firstRun, "env-settlement")).toBe(true);
    expect(usesCompressedReasoningSummary(newThread, firstRun, "env-other")).toBe(false);
    expect(recentSameModelRate(newThread, firstRun, "env-settlement", 139_999)).toEqual({
      tps: 140,
      expiresAtMs: 140_000,
    });
    expect(recentSameModelRate(newThread, firstRun, "env-settlement", 140_000)).toBeNull();
    expect(recentSameModelRate(newThread, firstRun, "env-other", 30_000)).toBeNull();
    expect(
      deriveLiveStreamTps({
        projection: newThread,
        runId: firstRun.id,
        runStartedAtMs: 30_000,
        providerProgress: null,
        serverNowMs: 37_000,
        environmentId: "env-settlement",
      }),
    ).toBe(140);
    storage.setItem.mockClear();

    const compressed = makeProjection("full-cot-test", 440, 800);
    expect(
      usesCompressedReasoningSummary(compressed.projection, compressed.activeRun, "env-cross-tab"),
    ).toBe(true);
    const [storageKey, confirmed] = storage.setItem.mock.calls[0]!;
    const crossTabKey = `env-cross-tab:${fullCot.activeRun.providerInstanceId}:${fullCot.activeRun.modelSelection.model}`;
    const flags = JSON.parse(confirmed) as Record<string, boolean>;
    stored.set(storageKey, JSON.stringify({ ...flags, [crossTabKey]: false }));
    const classify = () =>
      usesCompressedReasoningSummary(fullCot.projection, fullCot.activeRun, "env-cross-tab");
    expect(classify()).toBe(false);
    stored.set(storageKey, confirmed);
    storage.setItem.mockClear();
    // Two reads with the same stale projection must both respect the new persisted flag.
    expect(classify()).toBe(true);
    expect(classify()).toBe(true);
    expect(storage.setItem).not.toHaveBeenCalled();

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
    expect(classify()).toBe(true);
    expect(
      usesCompressedReasoningSummary(summaryCase.projection, summaryCase.activeRun, "env-blocked"),
    ).toBe(true);
    expect(usesCompressedReasoningSummary(null, summaryCase.activeRun, "env-blocked")).toBe(true);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
    expect(usesCompressedReasoningSummary(null, summaryCase.activeRun, "env-blocked")).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }

  // Unready completed run without usage yet must not poison the compressed-summary cache.
  const delayedUsage = makeProjection("delayed-usage-model", 360, 240);
  const withoutUsage = {
    ...delayedUsage.projection,
    providerTurns: delayedUsage.projection.providerTurns.map((t) => ({
      ...t,
      turnTokenUsage: undefined,
    })),
  };
  expect(usesCompressedReasoningSummary(withoutUsage, delayedUsage.activeRun, "env-a")).toBe(false);
  expect(
    usesCompressedReasoningSummary(delayedUsage.projection, delayedUsage.activeRun, "env-a"),
  ).toBe(true);

  // Different providerInstanceId with the same model name must not share classification or recent rate.
  const otherProviderRun = {
    ...summaryCase.activeRun,
    providerInstanceId: "other-provider" as never,
  };
  expect(usesCompressedReasoningSummary(summaryCase.projection, otherProviderRun)).toBe(false);
  expect(deriveRecentSameModelRate(summaryCase.projection, otherProviderRun)).toBeNull();

  // The deadline comes from completion and applies on both the live and recent-rate paths.
  expect(deriveRecentSameModelRate(summaryCase.projection, summaryCase.activeRun, 40_000)).toBe(
    140,
  );
  expect(recentSameModelRate(summaryCase.projection, summaryCase.activeRun, "", 40_000)).toEqual({
    tps: 140,
    expiresAtMs: 140_000,
  });
  expect(
    recentSameModelRate(summaryCase.projection, summaryCase.activeRun, "", 140_000),
  ).toBeNull();
  expect(
    deriveRecentSameModelRate(summaryCase.projection, summaryCase.activeRun, 200_000),
  ).toBeNull();

  // Identical thread/item IDs across two environments have isolated stream windows.
  const sharedId = TurnItemId.make("shared-env-reply");
  const working = { ...run, status: "running" as const, completedAt: null };
  const { outputTiming: _sharedTiming, ...sharedBase } = reply;
  const makeShared = (chars: number, updatedMs: number) => ({
    ...sharedBase,
    id: sharedId,
    status: "running" as const,
    streaming: true,
    text: "a".repeat(chars),
    startedAt: at(10_000),
    completedAt: null,
    updatedAt: at(updatedMs),
  });
  expect(sampleResponseRate([makeShared(400, 11_000)], sharedId, working, "env-1")).toEqual({
    kind: "estimate",
    tps: 100,
  });
  expect(sampleResponseRate([makeShared(80, 11_000)], sharedId, working, "env-2")).toEqual({
    kind: "estimate",
    tps: 20,
  });
});

it("holds prior uncompressed thinking rate across the 800ms reply warmup in deriveLiveStreamTps", () => {
  const base = makeThreadProjectionFixture();
  const coldRun = {
    ...run,
    id: RunId.make("cold-thinking-handoff-run"),
    status: "running" as const,
    startedAt: at(10_000),
    workStartedAt: at(10_000),
    completedAt: null,
  };
  const thinking: Extract<OrchestrationV2TurnItem, { type: "reasoning" }> = {
    id: TurnItemId.make("cold-thinking-handoff-reason"),
    threadId: coldRun.threadId,
    runId: coldRun.id,
    nodeId: coldRun.rootNodeId!,
    providerThreadId: coldRun.providerThreadId!,
    providerTurnId: ProviderTurnId.make("cold-thinking-handoff-turn"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    status: "running",
    type: "reasoning",
    text: "a".repeat(400),
    streaming: true,
    startedAt: at(10_000),
    completedAt: null,
    updatedAt: at(11_000),
  };
  const { outputTiming: _timing, ...replyBase } = reply;
  const makeReply = (offsetMs: number, tokens: number) => ({
    ...replyBase,
    id: TurnItemId.make("cold-thinking-handoff-reply"),
    runId: coldRun.id,
    ordinal: 2,
    status: "running" as const,
    streaming: true,
    text: "a".repeat(tokens * 4),
    startedAt: at(11_000),
    completedAt: null,
    updatedAt: at(11_000 + offsetMs),
  });
  const liveTps = (items: OrchestrationV2TurnItem[], nowMs: number) =>
    deriveLiveStreamTps({
      projection: { ...base, runs: [coldRun], turnItems: items },
      runId: coldRun.id,
      runStartedAtMs: 10_000,
      providerProgress: null,
      serverNowMs: nowMs,
      environmentId: "env-cold-handoff",
    });

  // Thinking runs at 100 tok/s, then completes as the reply starts streaming at 100 tok/s.
  expect(liveTps([thinking], 11_000)).toBe(100);
  const doneThinking = {
    ...thinking,
    status: "completed" as const,
    streaming: false,
    completedAt: at(11_000),
  };
  for (let ms = 100; ms < 800; ms += 100) {
    expect(liveTps([doneThinking, makeReply(ms, ms / 10)], 11_000 + ms)).toBe(100);
  }
  // At 800ms the reply takes over cleanly at 100 tok/s and holds steady through the 4.8s-5.2s rollover.
  for (let ms = 800; ms <= 5_200; ms += 100) {
    expect(liveTps([doneThinking, makeReply(ms, ms / 10)], 11_000 + ms)).toBeCloseTo(100, 6);
  }
});

it("lets sustained thinking take over measured decode after a completed reply and restores it at tool start", () => {
  const base = makeThreadProjectionFixture();
  const activeRun = {
    ...run,
    id: RunId.make("measured-thinking-run"),
    status: "running" as const,
    completedAt: null,
  };
  const previousReply = { ...reply, runId: activeRun.id };
  const thinking = {
    id: TurnItemId.make("measured-thinking"),
    threadId: activeRun.threadId,
    runId: activeRun.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: previousReply.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: previousReply.ordinal + 1,
    title: null,
    status: "running" as const,
    type: "reasoning" as const,
    streaming: true,
    startedAt: at(21_000),
    completedAt: null,
  };
  const tool = {
    ...thinking,
    id: TurnItemId.make("tool-after-measured-thinking"),
    ordinal: thinking.ordinal + 1,
    type: "command_execution" as const,
    input: "read fixture",
    startedAt: at(26_300),
    updatedAt: at(26_300),
  };
  const providerTurns = [
    {
      id: previousReply.providerTurnId!,
      nodeId: base.thread.id as never,
      providerThreadId: base.thread.activeProviderThreadId!,
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: at(0),
      completedAt: null,
      tokenUsage: { usedTokens: 1800, updatedAt: "1970-01-01T00:00:20Z", responseCompletion },
    },
  ];
  const liveTps = (turnItems: OrchestrationV2TurnItem[], nowMs: number, outputTokens = 1673) =>
    deriveLiveStreamTps({
      projection: { ...base, runs: [activeRun], providerTurns, turnItems },
      runId: activeRun.id,
      runStartedAtMs: 0,
      providerProgress: {
        outputTokens,
        activeMs: 10_000,
        startedAtMs: 0,
        reportedAtMs: 20_000,
        measuredDecode: true,
      },
      serverNowMs: nowMs,
      environmentId: "env-measured-thinking",
    });
  const delta = (offsetMs: number, tokens: number) => ({
    ...thinking,
    text: "a".repeat(tokens * 4),
    updatedAt: at(21_000 + offsetMs),
  });

  for (let ms = 100; ms <= 5_200; ms += 100) {
    expect(liveTps([previousReply, delta(ms, ms / 10)], 21_000 + ms)).toBe(ms < 800 ? 167.3 : 100);
  }
  const finalDelta = delta(5_300, 560);
  expect(liveTps([previousReply, finalDelta], 26_300)).toBe(107.5);
  expect(
    liveTps(
      [
        previousReply,
        { ...finalDelta, status: "completed", streaming: false, completedAt: at(26_300) },
        tool,
      ],
      26_300,
    ),
  ).toBe(167.3);

  // A fast sample needs 48 tokens, and exactly half the measured decode rate is eligible.
  const shortThinkingId = TurnItemId.make("short-thinking");
  expect(liveTps([{ ...delta(800, 47), id: shortThinkingId }], 21_800, 800)).toBe(80);
  expect(liveTps([{ ...delta(800, 48), id: shortThinkingId }], 21_800, 1200)).toBe(60);
  for (const ms of [400, 800, 2000, 4000, 6000]) {
    const summary = { ...delta(ms, ms / 40), id: TurnItemId.make("uncalibrated-summary") };
    expect(liveTps([summary], 21_000 + ms, 1600)).toBe(160);
  }
});

it("smooths live measuredDecode over the latest 3 steps without altering cumulative settlement", () => {
  const activeRun = {
    ...run,
    id: RunId.make("live-decode-window-run"),
    status: "running" as const,
    completedAt: null,
  };
  const progress = (outputTokens: number, activeMs: number, reportedAtMs: number) => ({
    outputTokens,
    activeMs,
    startedAtMs: 0,
    reportedAtMs,
    measuredDecode: true as const,
  });

  // Steps 1-3 match exact cumulative speed and stay idempotent across repeated reads.
  expect(liveTurnOutputTps(activeRun, progress(1700, 10_000, 10_000), "env-decode")).toBe(170);
  expect(liveTurnOutputTps(activeRun, progress(1700, 10_000, 10_000), "env-decode")).toBe(170);
  expect(liveTurnOutputTps(activeRun, progress(3400, 20_000, 25_000), "env-decode")).toBe(170);
  expect(liveTurnOutputTps(activeRun, progress(5100, 30_000, 40_000), "env-decode")).toBe(170);

  // Subsequent slower steps (110 tok/s each) slide older steps out after 3 steps instead of stalling.
  expect(liveTurnOutputTps(activeRun, progress(6200, 40_000, 55_000), "env-decode")).toBe(150);
  expect(liveTurnOutputTps(activeRun, progress(7300, 50_000, 70_000), "env-decode")).toBe(130);
  expect(liveTurnOutputTps(activeRun, progress(8400, 60_000, 85_000), "env-decode")).toBe(110);
  expect(liveTurnOutputTps(activeRun, progress(8400, 60_000, 85_000), "env-decode")).toBe(110);

  // Non-monotonic reset rebases cleanly, and terminal runs always return the exact cumulative rate.
  expect(liveTurnOutputTps(activeRun, progress(900, 6_000, 90_000), "env-decode")).toBe(150);
  const completedRun = { ...activeRun, status: "completed" as const, completedAt: at(85_000) };
  expect(liveTurnOutputTps(completedRun, progress(8400, 60_000, 85_000), "env-decode")).toBe(140);
});
