import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  ThreadStructure,
  ThreadStructureTurnItem,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/shell";
import type { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { isJavaScriptReplTool } from "@t3tools/shared/toolActivity";

import { estimateTextTokens, timestampMs } from "../core/runStructure";
import { deriveContextWindowSnapshot } from "../core/telemetry";

export const CONTEXT_CATEGORIES = [
  "messages",
  "systemPrompt",
  "systemTools",
  "skills",
  "subagents",
  "plugins",
  "other",
  "mcpTools",
  "rules",
  "remaining",
] as const;

type ContextCategory = (typeof CONTEXT_CATEGORIES)[number];

export const deriveComposerContextWindow = deriveContextWindowSnapshot;

export function inputCacheBreakdown(
  usage: Pick<
    ContextWindowSnapshot,
    "inputTokens" | "cachedInputTokens" | "lastInputTokens" | "lastCachedInputTokens"
  >,
) {
  const hasLast = usage.lastInputTokens != null || usage.lastCachedInputTokens != null;
  const input = hasLast ? usage.lastInputTokens : usage.inputTokens;
  const cached = hasLast ? usage.lastCachedInputTokens : usage.cachedInputTokens;
  return input != null && input > 0 && cached != null && cached <= input
    ? { cached, uncached: input - cached }
    : null;
}

const WHOLE_TEXT_CHARS = 16_000;
const PROBE_CHARS = 2_000;
const PROBES = 8;
const VALUE_NODES = 4_000;
const VALUE_DEPTH = 6;
const TOOL_ENVELOPE_TOKENS = 16;
const BINARY_RUN = /(?:[A-Za-z0-9+/=_-]{256,})|(?:[A-Za-z0-9+/=]{64,}\s+){3,}[A-Za-z0-9+/=]{64,}/g;

function stripBinary(text: string): string {
  return text.replace(BINARY_RUN, (run) =>
    /\d/u.test(run) && /[a-z]/u.test(run) && /[A-Z]/u.test(run) ? "" : run,
  );
}

function estimateText(text: string): number {
  const length = text.length;
  if (length < 256) return estimateTextTokens(text);
  if (length <= WHOLE_TEXT_CHARS) return estimateTextTokens(stripBinary(text));
  let tokens = 0;
  for (let probe = 0; probe < PROBES; probe += 1) {
    const start = Math.floor((probe * (length - PROBE_CHARS)) / (PROBES - 1));
    tokens += estimateTextTokens(stripBinary(text.slice(start, start + PROBE_CHARS)));
  }
  return (tokens * length) / (PROBES * PROBE_CHARS);
}

function estimateValue(value: unknown): number {
  let nodes = 0;
  const walk = (current: unknown, depth: number): number => {
    if (nodes >= VALUE_NODES || depth > VALUE_DEPTH) return 0;
    nodes += 1;
    if (typeof current === "string") {
      return estimateText(current);
    }
    if (typeof current === "number" || typeof current === "boolean") return 1;
    if (current === null || typeof current !== "object") return 0;
    if (depth === VALUE_DEPTH) return 0;
    if (Array.isArray(current)) {
      let total = 0;
      for (const entry of current) {
        if (nodes >= VALUE_NODES) break;
        total += walk(entry, depth + 1) + 0.25;
      }
      return total;
    }
    let total = 0;
    for (const key in current) {
      if (nodes >= VALUE_NODES) break;
      if (!Object.hasOwn(current, key)) continue;
      total += estimateText(key) + 1 + walk((current as Record<string, unknown>)[key], depth + 1);
    }
    return total;
  };
  return walk(value, 0);
}

const MCP_NAME = /^mcp__/iu;
const MCP_TITLE_TOKEN = /(?:^|\s)mcp_[\w-]+_[\w-]+/iu;
const QUALIFIED_NAME = /^[\w-]+\.[\w-]+$/u;

type DynamicToolItem = Extract<ThreadStructureTurnItem, { type: "dynamic_tool" }>;

function dynamicToolCategory(item: DynamicToolItem): ContextCategory {
  const name = item.toolName ?? "";
  if (/^skill$/iu.test(name)) return "skills";
  const source = item.toolSource?.kind;
  if (source === "integration") return "mcpTools";
  if (source !== undefined) return "systemTools";
  if (
    MCP_NAME.test(name) ||
    MCP_TITLE_TOKEN.test(name) ||
    resolveT3McpToolId(name) !== null ||
    (QUALIFIED_NAME.test(name) && !isJavaScriptReplTool(name))
  ) {
    return "mcpTools";
  }
  return "systemTools";
}

const itemWeights = new WeakMap<object, number>();
const messageWeights = new WeakMap<object, number>();

function measuredOnce(cache: WeakMap<object, number>, key: object, measure: () => number): number {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const weight = measure();
  cache.set(key, weight);
  return weight;
}

function providerRows(
  projection: ThreadStructure,
  providerId: ProviderThreadId,
  rolledBack: ReadonlySet<ThreadStructure["runs"][number]["id"]>,
): ReadonlyArray<ThreadStructureVisibleTurnItem> {
  const runIds = new Set(
    projection.runs
      .filter((run) => run.providerThreadId === providerId && !rolledBack.has(run.id))
      .map((run) => run.id),
  );
  for (const attempt of projection.attempts) {
    if (attempt.providerThreadId === providerId && !rolledBack.has(attempt.runId)) {
      runIds.add(attempt.runId);
    }
  }
  const childNodes = new Set(projection.subagents.map((agent) => agent.id));
  return projection.visibleTurnItems.filter(
    ({ item, sourceThreadId, visibility }) =>
      sourceThreadId === projection.thread.id &&
      visibility === "local" &&
      (item.runId === null || !rolledBack.has(item.runId)) &&
      (item.providerThreadId === providerId ||
        (item.providerThreadId === null && item.runId !== null && runIds.has(item.runId))) &&
      (item.nodeId === null || !childNodes.has(item.nodeId) || item.type === "subagent"),
  );
}

function compactionBoundary(
  projection: ThreadStructure,
  providerId: ProviderThreadId,
  rolledBack: ReadonlySet<ThreadStructure["runs"][number]["id"]>,
) {
  let count = 0;
  let position = -1;
  for (const { item, sourceThreadId, visibility, position: at } of projection.visibleTurnItems) {
    if (
      item.type !== "compaction" ||
      item.status !== "completed" ||
      sourceThreadId !== projection.thread.id ||
      visibility !== "local" ||
      (item.providerThreadId !== null && item.providerThreadId !== providerId) ||
      (item.runId !== null && rolledBack.has(item.runId))
    ) {
      continue;
    }
    count += 1;
    position = at;
  }
  return { count, position };
}

function apportion(
  composition: Record<ContextCategory, number | null>,
  weights: ReadonlyMap<ContextCategory, number>,
  usedTokens: number,
) {
  const entries = [...weights].filter(([, weight]) => weight > 0);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  if (entries.length === 0 || usedTokens <= 0 || total <= 0) return false;
  const target = Math.min(usedTokens, Math.round(total));
  const shares = entries.map(([category, weight]) => {
    const scaled = (weight * target) / total;
    return { category, floor: Math.floor(scaled), fraction: scaled - Math.floor(scaled) };
  });
  let assigned = 0;
  for (const share of shares) assigned += share.floor;
  const extra = Math.min(shares.length, Math.max(0, target - assigned));
  for (const share of shares.toSorted((a, b) => b.fraction - a.fraction).slice(0, extra)) {
    share.floor += 1;
  }
  for (const share of shares) {
    if (share.floor > 0 || target < shares.length) continue;
    const donor = shares.reduce((largest, candidate) =>
      candidate.floor > largest.floor ? candidate : largest,
    );
    donor.floor -= 1;
    share.floor += 1;
  }
  for (const { category, floor } of shares) composition[category] = floor;
  composition.other = usedTokens - shares.reduce((sum, { floor }) => sum + floor, 0);
  return Math.round(total) > usedTokens;
}

export function deriveContextDetails(
  projection: ThreadStructure | null,
  usage: ContextWindowSnapshot,
) {
  const composition: Record<ContextCategory, number | null> = {
    messages: null,
    systemPrompt: null,
    systemTools: null,
    skills: null,
    subagents: null,
    plugins: null,
    other: usage.usedTokens,
    mcpTools: null,
    rules: null,
    remaining: usage.remainingTokens,
  };
  const providerId = projection?.thread.activeProviderThreadId ?? null;
  if (projection === null || providerId === null) {
    return { compactions: 0, composition, scaled: false, cache: inputCacheBreakdown(usage) };
  }
  const rolledBack = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const compactions = compactionBoundary(projection, providerId, rolledBack);
  const reportAt = timestampMs(usage.updatedAt);
  const messages = new Map(
    projection.messages
      .filter((message) => !message.streaming)
      .map((message) => [message.id, message] as const),
  );
  const agents = new Map(projection.subagents.map((agent) => [agent.id, agent] as const));
  const weights = new Map<ContextCategory, number>();
  const add = (category: ContextCategory, weight: number) => {
    if (weight > 0) weights.set(category, (weights.get(category) ?? 0) + weight);
  };
  for (const { item, position } of providerRows(projection, providerId, rolledBack)) {
    if (position <= compactions.position) continue;
    if (item.toolNonExecutionKind) continue;
    if (item.status !== "completed" && item.status !== "failed") continue;
    const at = timestampMs(item.completedAt ?? item.startedAt);
    if (reportAt !== null && at !== null && at > reportAt) continue;
    switch (item.type) {
      case "handoff": {
        const summary = item.summary;
        if (item.status === "completed" && item.toProviderThreadId === providerId && summary) {
          add(
            "messages",
            measuredOnce(itemWeights, item, () => estimateText(summary)),
          );
        }
        break;
      }
      case "user_message": {
        const recorded = item.textOmitted === true ? messages.get(item.messageId)?.text : undefined;
        const records = item.context?.records ?? [];
        const prompt = (text: string) =>
          records.length === 0
            ? estimateText(text)
            : estimateText(projectComposerContextForProvider({ text, records }));
        add(
          "messages",
          recorded === undefined
            ? measuredOnce(itemWeights, item, () => prompt(item.text))
            : prompt(recorded),
        );
        break;
      }
      case "assistant_message": {
        if (item.streaming || item.delivery === "async" || item.status !== "completed") break;
        const message = messages.get(item.messageId);
        if (message !== undefined) {
          add(
            "messages",
            measuredOnce(messageWeights, message, () => estimateText(message.text)),
          );
        } else if ("text" in item && typeof item.text === "string") {
          add(
            "messages",
            measuredOnce(itemWeights, item, () => estimateText((item as { text: string }).text)),
          );
        }
        break;
      }
      case "proposed_plan":
        if (!item.streaming && item.status === "completed") {
          add(
            "messages",
            measuredOnce(itemWeights, item, () => estimateText(item.markdown)),
          );
        }
        break;
      case "subagent": {
        const record = item.resultOmitted === true ? agents.get(item.subagentId) : undefined;
        const result = record?.result ?? item.result;
        if (result !== null) {
          const source = record ?? item;
          add(
            "subagents",
            measuredOnce(itemWeights, source, () => estimateText(result)),
          );
        }
        break;
      }
      case "dynamic_tool":
        add(
          dynamicToolCategory(item),
          measuredOnce(
            itemWeights,
            item,
            () =>
              TOOL_ENVELOPE_TOKENS +
              estimateText(item.toolName ?? "") +
              estimateValue(item.input) +
              estimateValue(item.output),
          ),
        );
        break;
      case "command_execution":
        add(
          "systemTools",
          measuredOnce(
            itemWeights,
            item,
            () => TOOL_ENVELOPE_TOKENS + estimateText(item.input) + estimateValue(item.output),
          ),
        );
        break;
      case "file_change":
        add(
          "systemTools",
          measuredOnce(itemWeights, item, () => {
            const diff =
              item.oldStr !== undefined || item.newStr !== undefined
                ? estimateText(item.oldStr ?? "") + estimateText(item.newStr ?? "")
                : estimateText(item.diffStr ?? "");
            return (
              TOOL_ENVELOPE_TOKENS +
              estimateText(item.fileName) +
              diff +
              estimateValue(item.changes)
            );
          }),
        );
        break;
      case "file_search":
        add(
          "systemTools",
          measuredOnce(
            itemWeights,
            item,
            () =>
              TOOL_ENVELOPE_TOKENS + estimateText(item.pattern ?? "") + estimateValue(item.results),
          ),
        );
        break;
      case "web_search":
        add(
          "systemTools",
          measuredOnce(
            itemWeights,
            item,
            () =>
              TOOL_ENVELOPE_TOKENS +
              (item.patterns ?? []).reduce((sum, pattern) => sum + estimateText(pattern), 0) +
              estimateValue(item.results),
          ),
        );
        break;
      case "todo_list":
        add(
          "systemTools",
          measuredOnce(
            itemWeights,
            item,
            () =>
              TOOL_ENVELOPE_TOKENS +
              estimateValue(item.steps) +
              estimateText(item.explanation ?? ""),
          ),
        );
        break;
      case "user_input_request":
        add(
          "systemTools",
          measuredOnce(
            itemWeights,
            item,
            () =>
              TOOL_ENVELOPE_TOKENS +
              estimateValue(item.questions) +
              estimateValue(item.questionAnswer),
          ),
        );
        break;
    }
  }
  const scaled = apportion(composition, weights, usage.usedTokens);
  return { compactions: compactions.count, composition, scaled, cache: inputCacheBreakdown(usage) };
}
