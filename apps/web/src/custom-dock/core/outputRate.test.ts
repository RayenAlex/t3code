import { MessageId, ProviderTurnId, RunId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import {
  deriveResponseRate,
  latestRunReasoning,
  latestRunResponse,
  liveOutputTps,
  sampleReasoningRate,
  sampleResponseRate,
} from "./outputRate";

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

it("estimates a reply without timing from its text and stamps", () => {
  const working = { ...run, status: "running" as const, completedAt: null };
  const { outputTiming: _timing, ...unTimed } = reply;
  const active = {
    ...unTimed,
    streaming: true,
    status: "running" as const,
    completedAt: null,
    updatedAt: at(14_000),
  };
  expect(sampleResponseRate([active], active.id, working)).toEqual({
    kind: "estimate",
    tps: 24_000 / 13_000,
  });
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
  const sample = sampleResponseRate(
    [
      {
        ...reply,
        status: "running",
        streaming: true,
        outputTiming: { ...timing, lastDeltaAtMs },
      },
    ],
    reply.id,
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
  expect(sampleReasoningRate([completedFirst], run.id, completedFirst.id, working)).toBe(60);
  // While the next thinking block is below MIN_SPAN_MS, keep the previous completed thinking rate.
  expect(
    sampleReasoningRate([completedFirst, openingSecond], run.id, openingSecond.id, working),
  ).toBe(60);
  expect(
    sampleReasoningRate([completedFirst, activeSecond], run.id, activeSecond.id, working),
  ).toBe(80);
  expect(sampleReasoningRate([completedFirst], run.id, completedFirst.id, run)).toBeNull();
});

it("computes liveOutputTps only when active model time meets the noise floor", () => {
  expect(liveOutputTps(null)).toBeNull();
  expect(
    liveOutputTps({ outputTokens: 100, activeMs: 199, startedAtMs: 0, reportedAtMs: 199 }),
  ).toBeNull();
  expect(
    liveOutputTps({ outputTokens: 100, activeMs: 2_000, startedAtMs: 0, reportedAtMs: 2_000 }),
  ).toBe(50);
});
