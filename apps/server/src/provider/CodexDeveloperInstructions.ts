import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { ProviderAdapterV2AppContextEntry } from "@t3tools/provider-core/server/ProviderAdapter";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

const CODEX_TASK_PROGRESS_INSTRUCTIONS = `## Task progress reporting

T3 Code's Task Coordination panel shows your live progress from \`update_plan\`. Whenever a request involves more than a trivial 1-2 step reply (including multi-file or multi-repo research, analysis, planning, or implementation with 3+ steps), call \`update_plan\` before your main work with 3-8 concise steps (first step \`in_progress\`), update step statuses as you advance, and mark all steps \`completed\` before your final reply. Skip only for simple 1-2 step questions or trivial single edits.`;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    t3_code_task_progress: {
      kind: "application",
      value: CODEX_TASK_PROGRESS_INSTRUCTIONS,
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}

const utf8TextEncoder = new TextEncoder();

export interface CodexUntrustedAppContextEntry {
  readonly key: string;
  readonly value: string;
}

export function replaceLoneSurrogates(text: string): string {
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += text.slice(index, index + 2);
        index += 1;
      } else {
        result += "\uFFFD";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      result += "\uFFFD";
      continue;
    }
    result += text[index]!;
  }
  return result;
}

export function escapeCodexUntrustedXml(text: string): string {
  return replaceLoneSurrogates(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function splitUtf8ByCodePoints(
  text: string,
  maxBytes = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
): ReadonlyArray<string> {
  if (!Number.isFinite(maxBytes) || maxBytes < 1) {
    throw new RangeError(`maxBytes must be a positive finite number, got ${maxBytes}`);
  }
  const normalized = replaceLoneSurrogates(text);
  if (normalized === "") {
    return [""];
  }
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  for (const codePoint of normalized) {
    const cpBytes = utf8TextEncoder.encode(codePoint).length;
    if (currentBytes + cpBytes > maxBytes && current !== "") {
      chunks.push(current);
      current = codePoint;
      currentBytes = cpBytes;
    } else {
      current += codePoint;
      currentBytes += cpBytes;
    }
  }
  if (current !== "") {
    chunks.push(current);
  }
  return chunks;
}

export function formatCodexUntrustedAppContextEntries(
  entries: ReadonlyArray<ProviderAdapterV2AppContextEntry>,
  maxBytes = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
): ReadonlyArray<CodexUntrustedAppContextEntry> {
  const formatted: Array<CodexUntrustedAppContextEntry> = [];
  for (const entry of entries) {
    const escaped = escapeCodexUntrustedXml(entry.text);
    const chunks = splitUtf8ByCodePoints(escaped, maxBytes);
    for (const [index, chunk] of chunks.entries()) {
      const key =
        chunks.length === 1 ? entry.key : `${entry.key}_${String(index + 1).padStart(2, "0")}`;
      formatted.push({
        key,
        value: chunk,
      });
    }
  }
  return formatted;
}
