import {
  MessageId,
  PlanId,
  ProviderThreadId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import {
  deriveComposerContextWindow,
  deriveContextDetails,
  inputCacheBreakdown,
} from "./contextDetails";

const v2Projection = makeThreadProjectionFixture();
const v2ThreadId = v2Projection.thread.id;
const v2Now = v2Projection.thread.createdAt;
const driver = ProviderDriverKind.make("codex");
const providerId = ProviderThreadId.make("current-provider-context");
const retiredId = ProviderThreadId.make("retired-provider-context");
const runId = RunId.make("context-run");
const reportedAt = DateTime.add(v2Now, { seconds: 30 });
const projection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, activeProviderThreadId: providerId },
  providerThreads: [
    {
      id: providerId,
      contextUsage: { usedTokens: 200, maxTokens: 400, autoCompactThreshold: 340 },
      updatedAt: reportedAt,
    } as OrchestrationV2ProviderThread,
    {
      id: retiredId,
      contextUsage: { usedTokens: 3000, maxTokens: 4000 },
      updatedAt: DateTime.add(reportedAt, { seconds: 1 }),
    } as OrchestrationV2ProviderThread,
  ],
};

function itemBase(id: string, ordinal: number, providerThreadId = providerId) {
  const at = DateTime.add(v2Now, { seconds: ordinal });
  return {
    id: TurnItemId.make(id),
    ordinal,
    threadId: v2ThreadId,
    providerThreadId,
    runId,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    status: "completed" as const,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
}

function row(item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return {
    position: item.ordinal,
    sourceItemId: item.id,
    sourceThreadId: v2ThreadId,
    visibility: "local",
    item,
  };
}

it("keeps the measured window and attributes only visible evidence retained after compaction", () => {
  const rows = [
    row({
      ...itemBase("old", 0),
      type: "proposed_plan",
      planId: PlanId.make("old-plan"),
      markdown: "a".repeat(4000),
      streaming: false,
    }),
    row({ ...itemBase("compact", 1), type: "compaction", driver, afterTokenCount: 70 }),
    row({
      ...itemBase("retired", 2, retiredId),
      type: "compaction",
      driver,
      afterTokenCount: 1999,
    }),
    row({ ...itemBase("failed", 3), type: "compaction", status: "failed", driver }),
    row({
      ...itemBase("message", 4),
      type: "assistant_message",
      messageId: MessageId.make("text"),
      text: "a".repeat(200),
      streaming: false,
    }),
    row({
      ...itemBase("mcp", 5),
      type: "dynamic_tool",
      toolName: "mcp__files__query",
      input: {},
      output: "find the file",
    }),
  ];
  const data = { ...projection, visibleTurnItems: rows };
  const usage = deriveComposerContextWindow(data)!;
  const details = deriveContextDetails(data, usage);
  expect(usage).toMatchObject({
    usedTokens: 200,
    maxTokens: 400,
    remainingTokens: 200,
    usedPercentage: 50,
  });
  expect(details.compactions).toBe(1);
  expect(details.composition.messages).toBe(50);
  expect(details.composition.mcpTools).toBeGreaterThan(0);
  expect(details.composition.systemPrompt).toBeNull();
  expect(details.composition.rules).toBeNull();
  expect(details.composition.remaining).toBe(200);
  expect(
    Object.values(details.composition).reduce<number>((sum, value) => sum + (value ?? 0), 0),
  ).toBe(400);
});

it("does not invent a window size or let estimated categories exceed the reported occupancy", () => {
  const data = {
    ...projection,
    providerThreads: [
      {
        ...projection.providerThreads[0]!,
        contextUsage: { usedTokens: 3 },
      },
    ],
    visibleTurnItems: [
      row({
        ...itemBase("message", 1),
        type: "assistant_message",
        messageId: MessageId.make("message"),
        text: "a".repeat(500),
        streaming: false,
      }),
      row({
        ...itemBase("command", 2),
        type: "command_execution",
        input: "ls",
        output: "b".repeat(500),
      }),
    ],
  };
  const usage = deriveComposerContextWindow(data)!;
  expect(usage).toMatchObject({ usedTokens: 3, maxTokens: null, usedPercentage: null });
  const { composition } = deriveContextDetails(data, usage);
  expect(composition.remaining).toBeNull();
  expect(Object.values(composition).reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(3);
  expect(
    deriveComposerContextWindow({
      ...data,
      thread: { ...data.thread, activeProviderThreadId: null },
    }),
  ).toBeNull();
});

it("uses matching input/cache counters, with a denominator independent of window occupancy", () => {
  expect(
    inputCacheBreakdown({
      inputTokens: 400,
      cachedInputTokens: 300,
      lastInputTokens: 100,
      lastCachedInputTokens: 75,
    }),
  ).toEqual({ cached: 75, uncached: 25 });
  expect(
    inputCacheBreakdown({
      inputTokens: 400,
      cachedInputTokens: 300,
      lastInputTokens: 100,
      lastCachedInputTokens: null,
    }),
  ).toBeNull();
  expect(
    inputCacheBreakdown({
      inputTokens: 100,
      cachedInputTokens: 101,
      lastInputTokens: null,
      lastCachedInputTokens: null,
    }),
  ).toBeNull();
});
