import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  MessageId,
  NodeId,
  PlanId,
  ProviderThreadId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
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
  const { composition, scaled } = deriveContextDetails(data, usage);
  expect(scaled).toBe(true);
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

function detailsFor(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  options: Partial<ThreadStructure> & {
    usedTokens?: number;
    reportedAt?: DateTime.Utc;
  } = {},
) {
  const {
    usedTokens = 200_000,
    reportedAt = DateTime.add(v2Now, { hours: 1 }),
    ...overrides
  } = options;
  const data = {
    ...projection,
    ...overrides,
    visibleTurnItems: items,
    providerThreads: [
      {
        ...projection.providerThreads[0]!,
        contextUsage: { usedTokens, maxTokens: 1_000_000, autoCompactThreshold: 900_000 },
        updatedAt: reportedAt,
      },
    ],
  };
  return deriveContextDetails(data, deriveComposerContextWindow(data)!);
}

type UserMessage = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type DynamicTool = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
type SubagentItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>;

function message(
  id: string,
  ordinal: number,
  text: string,
  extra: Partial<UserMessage> = {},
): OrchestrationV2ProjectedTurnItem {
  return row({
    ...itemBase(id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    ...extra,
  } as UserMessage);
}

function tool(
  id: string,
  ordinal: number,
  toolName: string,
  extra: Partial<DynamicTool> = {},
): OrchestrationV2ProjectedTurnItem {
  return row({
    ...itemBase(id, ordinal),
    type: "dynamic_tool",
    toolName,
    input: { q: "x".repeat(400) },
    output: "ok",
    ...extra,
  } as DynamicTool);
}

function used(composition: Record<string, number | null>) {
  return Object.entries(composition)
    .filter(([category]) => category !== "remaining")
    .reduce<number>((sum, [, value]) => sum + (value ?? 0), 0);
}

it("measures every retained row and whole texts, not the newest 200 rows and 12,000 characters", () => {
  const commands = Array.from({ length: 260 }, (_, index) =>
    row({
      ...itemBase(`command-${index}`, index + 2),
      type: "command_execution",
      input: "ls",
    }),
  );
  const handoff = row({
    ...itemBase("handoff", 0),
    type: "handoff",
    toProviderThreadId: providerId,
    strategy: "full_thread_summary",
    summary: "b".repeat(40_000),
  } as OrchestrationV2TurnItem);
  const { composition } = detailsFor([
    handoff,
    message("long", 1, "a".repeat(100_000)),
    ...commands,
  ]);
  expect(composition.messages).toBeCloseTo(35_000, 0);
  expect(composition.systemTools).toBeCloseTo(260 * 16.5, 0);
  expect(composition.other).toBeCloseTo(200_000 - 35_000 - 260 * 16.5, 0);
  expect(used(composition)).toBe(200_000);
});

it("prices inline base64 payloads as binary rather than text", () => {
  const blob = "QmFzZTY0xY9+/".repeat(25_000);
  const wrapped = Array.from({ length: 400 }, () => "QmFzZTY0xY9+/".repeat(8)).join("\n");
  const { composition } = detailsFor([
    tool("shot", 1, "Read", { output: `before ${blob} after` }),
    tool("pem", 2, "Read", { output: wrapped }),
    tool("inline", 3, "Read", { output: `data:image/png;base64,${"QmFzZTY0xY9+/".repeat(1_000)}` }),
  ]);
  expect(composition.systemTools).toBeGreaterThan(0);
  expect(composition.systemTools).toBeLessThan(1_500);
  expect(composition.other).toBeGreaterThan(198_000);
});

it("classifies dynamic tools by the names providers actually record", () => {
  const mcp = detailsFor([
    tool("a", 1, "t3-code.preview_snapshot"),
    tool("b", 2, "magpie-hub.web-reader__webReader"),
    tool("c", 3, "Run mcp_agy-fast_fast_batch_search"),
    tool("d", 4, "mcp__t3-code__preview_list"),
    tool("e", 5, "server tool", {
      toolSource: { key: "mcp:server", name: "Server", kind: "integration" },
    }),
  ]);
  expect(mcp.composition.mcpTools).toBeGreaterThan(5 * 16);
  expect(mcp.composition.systemTools).toBeNull();
  expect(mcp.composition.skills).toBeNull();

  const builtin = detailsFor([
    tool("a", 1, "Read"),
    tool("b", 2, "cua_repl.js"),
    tool("c", 3, "Searched for mcp_config.json"),
    tool("d", 4, "browser.tool", {
      toolSource: { key: "browser", name: "Browser", kind: "browser" },
    }),
  ]);
  expect(builtin.composition.systemTools).toBeGreaterThan(4 * 16);
  expect(builtin.composition.mcpTools).toBeNull();

  const skill = detailsFor([tool("a", 1, "Skill", { input: { skill: "deploy" } })]);
  expect(skill.composition.skills).toBeGreaterThan(16);
  expect(skill.composition.systemTools).toBeNull();
  expect(skill.composition.mcpTools).toBeNull();
});

it("measures structured tool outputs, search results, todo lists and attached message context", () => {
  const records = [
    {
      version: 1,
      kind: "terminal",
      contextId: "ctx_t",
      label: "Build",
      terminalId: "main",
      terminalLabel: "Main",
      lineStart: 1,
      lineEnd: 1,
      text: "y".repeat(400),
    },
  ] as unknown as OrchestrationMessageContext["records"];
  const { composition } = detailsFor([
    tool("read", 1, "Read", { output: [{ type: "text", text: "x".repeat(400) }] }),
    row({
      ...itemBase("search", 2),
      type: "file_search",
      pattern: "derive",
      results: [{ fileName: "a.ts", preview: "y".repeat(400) }],
    }),
    row({
      ...itemBase("todo", 3),
      type: "todo_list",
      planId: PlanId.make("plan"),
      steps: [{ id: "1", text: "z".repeat(400), status: "pending" }],
    }),
    message("attached", 4, "Look at [Main](t3-context://v1/terminal/ctx_t).", {
      context: { version: 1, records },
    }),
  ]);
  expect(composition.systemTools).toBeGreaterThan(3 * (16 + 100));
  expect(composition.messages).toBeGreaterThan(100);
});

it("drops rolled-back records and records that settled after the usage report", () => {
  const undone = RunId.make("rolled-back-run");
  const rolledBackRun = {
    id: undone,
    status: "rolled_back",
    providerThreadId: providerId,
  } as unknown as OrchestrationV2Run;
  const { composition, compactions } = detailsFor(
    [
      row({ ...itemBase("compact", 5), type: "compaction", driver }),
      row({ ...itemBase("compact-undone", 6), runId: undone, type: "compaction", driver }),
      message("undone", 7, "a".repeat(400), { runId: undone }),
      message("kept", 10, "a".repeat(400)),
      message("at-report", 30, "a".repeat(400)),
      message("late", 31, "a".repeat(400)),
      row({
        ...itemBase("discarded", 32),
        runId: undone,
        type: "compaction",
        driver,
        afterTokenCount: 10,
      }),
    ],
    { runs: [rolledBackRun], reportedAt },
  );
  expect(compactions).toBe(1);
  expect(composition.messages).toBe(200);
  expect(composition.other).toBeCloseTo(200_000 - 200, 0);
});

it("counts a subagent result once, from the item or from its record", () => {
  const subagentId = NodeId.make("agent-node");
  const agent = {
    id: subagentId,
    threadId: v2ThreadId,
    runId,
    parentNodeId: subagentId,
    status: "completed",
    prompt: "p".repeat(800),
    result: "r".repeat(400),
  } as unknown as OrchestrationV2Subagent;
  const launch = (extra: Partial<SubagentItem>) =>
    row({
      ...itemBase("agent", 1),
      type: "subagent",
      subagentId,
      origin: "provider_native",
      driver,
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "p".repeat(800),
      result: "r".repeat(400),
      ...extra,
    });
  expect(detailsFor([launch({})]).composition.subagents).toBe(100);
  expect(
    detailsFor([launch({ resultOmitted: true })], { subagents: [agent] }).composition,
  ).toMatchObject({
    subagents: 100,
    messages: null,
    systemTools: null,
  });
});

it("gives every evidenced category at least one token and leaves the rest unattributed", () => {
  const { composition } = detailsFor(
    [
      message("tiny", 1, "ok"),
      row({ ...itemBase("command", 2), type: "command_execution", input: "ls" }),
      tool("mcp", 3, "mcp__files__query", { input: {}, output: "ok" }),
    ],
    { usedTokens: 5 },
  );
  expect(composition.messages).toBe(1);
  expect(composition.systemTools).toBeGreaterThan(0);
  expect(composition.mcpTools).toBeGreaterThan(0);
  expect(composition.skills).toBeNull();
  expect(composition.systemPrompt).toBeNull();
  expect(composition.other).toBe(0);
  expect(used(composition)).toBe(5);
});
