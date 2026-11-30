import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure, ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import type { ProviderThreadId } from "@t3tools/contracts";

import {
  estimateTextTokens,
  estimateToolCallInputTokens,
  isToolItem,
  timestampMs,
} from "../core/runStructure";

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

export function deriveComposerContextWindow(
  projection: ThreadStructure | null,
  providerId = projection?.thread.activeProviderThreadId ?? null,
) {
  if (projection === null) return null;
  if (providerId === null) {
    return deriveLatestContextWindowSnapshot([], latestProviderTurnTokenUsage([], projection));
  }
  const provider = projection.providerThreads.find((candidate) => candidate.id === providerId);
  if (!provider) return null;
  const isMainProvider = providerId === projection.thread.activeProviderThreadId;
  const usage = latestProviderTurnTokenUsage(
    projection.providerTurns,
    isMainProvider ? projection : null,
    provider,
  );
  const entries = isMainProvider
    ? projection.visibleTurnItems
    : projection.turnItems
        .filter((item) => item.type === "compaction" && item.providerThreadId === providerId)
        .map((item) => ({ item }));
  return deriveLatestContextWindowSnapshot(entries, usage, provider);
}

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

function toolCategory(
  item: Extract<ThreadStructureTurnItem, { type: "dynamic_tool" }>,
): ContextCategory | null {
  const name = item.toolName ?? "";
  if (/^skill$/i.test(name)) return "skills";
  if (item.toolSource?.kind === "integration" || /^mcp(?:__|_|\.)/i.test(name)) return "mcpTools";
  return null;
}

function textWeight(value: unknown): number {
  // Large or withheld tool bodies are only evidence for the visible excerpt.
  return typeof value === "string" ? estimateTextTokens(value.slice(0, 12_000)) : 0;
}

function scopedItems(projection: ThreadStructure, providerId: ProviderThreadId) {
  const runIds = new Set(
    projection.runs.filter((run) => run.providerThreadId === providerId).map((run) => run.id),
  );
  for (const attempt of projection.attempts) {
    if (attempt.providerThreadId === providerId) runIds.add(attempt.runId);
  }
  const childNodes = new Set(projection.subagents.map((agent) => agent.id));
  return projection.visibleTurnItems.filter(
    ({ item, sourceThreadId, visibility }) =>
      sourceThreadId === projection.thread.id &&
      visibility === "local" &&
      (item.providerThreadId === providerId ||
        (item.providerThreadId === null && item.runId !== null && runIds.has(item.runId))) &&
      (item.nodeId === null || !childNodes.has(item.nodeId) || item.type === "subagent"),
  );
}

export function deriveContextDetails(
  projection: ThreadStructure | null,
  usage: ContextWindowSnapshot,
) {
  const providerId = projection?.thread.activeProviderThreadId;
  const rows = projection && providerId ? scopedItems(projection, providerId) : [];
  const compactions = rows.filter(
    ({ item }) => item.type === "compaction" && item.status === "completed",
  );
  const lastCompaction = compactions.at(-1)?.position ?? -1;
  const reportAt = timestampMs(usage.updatedAt);
  const recordedText = new Map(
    projection?.messages
      .filter((message) => !message.streaming)
      .map((message) => [message.id, message.text]),
  );
  const agents = new Map(projection?.subagents.map((agent) => [agent.id, agent]));
  const weights = new Map<ContextCategory, number>();
  const add = (category: ContextCategory, weight: number) => {
    if (weight > 0) weights.set(category, (weights.get(category) ?? 0) + weight);
  };
  for (const { item, position } of rows.slice(-200)) {
    if (position <= lastCompaction || item.status !== "completed") continue;
    const at = timestampMs(item.completedAt ?? item.startedAt);
    if (reportAt !== null && at !== null && at > reportAt) continue;
    switch (item.type) {
      case "user_message":
        add("messages", textWeight(item.text || recordedText.get(item.messageId)));
        break;
      case "assistant_message":
        if (!item.streaming && item.delivery !== "async") {
          add(
            "messages",
            textWeight(recordedText.get(item.messageId) ?? ("text" in item ? item.text : null)),
          );
        }
        break;
      case "proposed_plan":
        if (!item.streaming) add("messages", textWeight(item.markdown));
        break;
      case "subagent":
        add("subagents", textWeight(item.result ?? agents.get(item.subagentId)?.result));
        break;
      case "dynamic_tool": {
        const category = toolCategory(item);
        if (category !== null && !item.toolNonExecutionKind) {
          add(category, estimateToolCallInputTokens(item) + textWeight(item.output));
        }
        break;
      }
      default:
        if (isToolItem(item) && !item.toolNonExecutionKind) {
          add(
            "systemTools",
            estimateToolCallInputTokens(item) +
              (item.type === "command_execution" ? textWeight(item.output) : 0),
          );
        }
    }
  }

  // Cap the estimate at reported occupancy without making visible text account for unseen input.
  const total = [...weights.values()].reduce((sum, value) => sum + value, 0);
  const scale = total > usage.usedTokens ? usage.usedTokens / total : 1;
  let boundary = 0;
  let assigned = 0;
  const composition: Record<ContextCategory, number | null> = {
    messages: null,
    systemPrompt: null,
    systemTools: null,
    skills: null,
    subagents: null,
    plugins: null,
    other: null,
    mcpTools: null,
    rules: null,
    remaining: usage.remainingTokens,
  };
  for (const category of CONTEXT_CATEGORIES) {
    const weight = weights.get(category);
    if (weight === undefined) continue;
    boundary += weight * scale;
    const next = Math.min(usage.usedTokens, Math.round(boundary));
    composition[category] = next - assigned;
    assigned = next;
  }
  composition.other = usage.usedTokens - assigned;
  return { compactions: compactions.length, composition, cache: inputCacheBreakdown(usage) };
}
