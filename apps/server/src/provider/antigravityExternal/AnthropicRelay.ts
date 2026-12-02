import { parseRelayGenerationInputs, sseData } from "./OpenAiRelay.ts";
import { items, record } from "./RelayPolicy.ts";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 16_384;
const maxFrame = 4 * 1024 * 1024;
const maxToolCalls = 64;
const ANTHROPIC_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

type AnthropicContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly type: "tool_result";
      readonly tool_use_id: string;
      readonly content: string;
    };

interface AnthropicMessage {
  readonly role: "user" | "assistant";
  readonly content: Array<AnthropicContentBlock>;
}

interface PendingToolUse {
  id: string;
  name: string;
  arguments: string;
  initialInput?: Record<string, unknown> | undefined;
}

function textOf(parts: ReadonlyArray<unknown>) {
  return parts
    .map((part) => {
      const text = record(part)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("");
}

function pushMessage(
  messages: Array<AnthropicMessage>,
  role: "user" | "assistant",
  blocks: ReadonlyArray<AnthropicContentBlock>,
) {
  if (blocks.length === 0) return;
  const previous = messages.at(-1);
  if (previous?.role === role) {
    previous.content.push(...blocks);
    return;
  }
  messages.push({ role, content: [...blocks] });
}

function anthropicMessages(request: Record<string, unknown>) {
  const system = textOf(items(record(request.systemInstruction)?.parts));
  const messages: Array<AnthropicMessage> = [];
  for (const raw of items(request.contents)) {
    const content = record(raw);
    const parts = items(content?.parts);
    const text = textOf(parts);
    const calls = parts.flatMap((value): ReadonlyArray<AnthropicContentBlock> => {
      const call = record(record(value)?.functionCall);
      if (typeof call?.id !== "string" || typeof call.name !== "string") return [];
      return [
        {
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: record(call.args) ?? {},
        },
      ];
    });
    if (calls.length > 0) {
      pushMessage(messages, "assistant", [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...calls,
      ]);
    }
    const results = parts.flatMap((value): ReadonlyArray<AnthropicContentBlock> => {
      const result = record(record(value)?.functionResponse);
      if (typeof result?.id !== "string") return [];
      return [
        {
          type: "tool_result",
          tool_use_id: result.id,
          content: JSON.stringify(result.response ?? {}),
        },
      ];
    });
    if (results.length > 0) {
      pushMessage(messages, "user", results);
    }
    if (text && calls.length === 0) {
      pushMessage(messages, content?.role === "model" ? "assistant" : "user", [
        { type: "text", text },
      ]);
    }
  }
  if (!messages.some((message) => message.role === "user")) {
    throw new Error("The relay request has no user text.");
  }
  return { system, messages };
}

function normalizeInputSchema(parameters: unknown): Record<string, unknown> {
  const schema = record(parameters);
  if (!schema) return { type: "object", properties: {} };
  return {
    properties: {},
    ...schema,
    type: "object",
  };
}

export function anthropicMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1/messages")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

export interface AnthropicRelayTarget {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string | undefined;
  readonly authToken?: string | undefined;
  readonly effort?: string | undefined;
}

export function anthropicRequest(target: AnthropicRelayTarget, request: Record<string, unknown>) {
  const { system, messages } = anthropicMessages(request);
  const { tools, callingMode, offered, maxTokens } = parseRelayGenerationInputs(request);
  const toolChoice =
    callingMode === "NONE"
      ? { type: "none" as const }
      : callingMode === "ANY"
        ? { type: "any" as const, disable_parallel_tool_use: true }
        : { type: "auto" as const, disable_parallel_tool_use: true };
  const effort = target.effort && ANTHROPIC_EFFORTS.has(target.effort) ? target.effort : undefined;
  const headers: Record<string, string> = {
    "anthropic-version": ANTHROPIC_VERSION,
    ...(target.apiKey ? { "x-api-key": target.apiKey } : {}),
    ...(target.authToken ? { authorization: `Bearer ${target.authToken}` } : {}),
  };
  return {
    url: anthropicMessagesUrl(target.baseUrl),
    headers,
    offered,
    body: {
      model: target.model,
      max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
      stream: true,
      ...(system ? { system } : {}),
      messages,
      ...(tools.length > 0
        ? {
            tools: tools.map((fn) => ({
              name: fn.name,
              ...(fn.description ? { description: fn.description } : {}),
              input_schema: normalizeInputSchema(fn.parameters),
            })),
            tool_choice: toolChoice,
          }
        : {}),
      ...(effort ? { output_config: { effort } } : {}),
    },
  };
}

function content(parts: ReadonlyArray<unknown>, finishReason?: string) {
  return {
    candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
  };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export async function* translateAnthropicStream(
  body: ReadableStream<Uint8Array>,
  offered: ReadonlySet<string>,
) {
  const calls = new Map<number, PendingToolUse>();
  let finish: string | undefined;
  let promptTokens: number | undefined;
  let cachedTokens: number | undefined;
  let outputTokens: number | undefined;

  const setCall = (index: unknown, next: PendingToolUse) => {
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= maxToolCalls
    ) {
      throw new Error("Invalid relay tool call index.");
    }
    calls.set(index, next);
  };

  for await (const data of sseData(body)) {
    if (data === "[DONE]") break;
    const event = record(JSON.parse(data));
    if (!event || event.type === "error" || event.error) {
      throw new Error("Anthropic API returned an invalid stream event.");
    }
    if (event.type === "message_start") {
      const usage = record(record(event.message)?.usage);
      const baseInput = nonNegativeInt(usage?.input_tokens);
      const cacheRead = nonNegativeInt(usage?.cache_read_input_tokens) ?? 0;
      const cacheCreation = nonNegativeInt(usage?.cache_creation_input_tokens) ?? 0;
      if (baseInput !== undefined) {
        promptTokens = baseInput + cacheRead + cacheCreation;
      }
      if (cacheRead > 0) cachedTokens = cacheRead;
      continue;
    }
    if (event.type === "content_block_start") {
      const block = record(event.content_block);
      if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        yield content([{ text: block.thinking, thought: true }]);
      } else if (block?.type === "text" && typeof block.text === "string" && block.text) {
        yield content([{ text: block.text }]);
      } else if (block?.type === "tool_use") {
        setCall(event.index, {
          id: typeof block.id === "string" ? block.id : "",
          name: typeof block.name === "string" ? block.name : "",
          arguments: "",
          initialInput: record(block.input),
        });
      }
      continue;
    }
    if (event.type === "content_block_delta") {
      const delta = record(event.delta);
      if (
        delta?.type === "thinking_delta" &&
        typeof delta.thinking === "string" &&
        delta.thinking
      ) {
        yield content([{ text: delta.thinking, thought: true }]);
      } else if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        yield content([{ text: delta.text }]);
      } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const index = event.index;
        if (typeof index !== "number" || !calls.has(index)) {
          throw new Error("Invalid relay tool call index.");
        }
        const call = calls.get(index)!;
        call.arguments += delta.partial_json;
        if (call.arguments.length > maxFrame) {
          throw new Error("Relay tool arguments exceed the stream limit.");
        }
      }
      continue;
    }
    if (event.type === "message_delta") {
      const delta = record(event.delta);
      const reason = delta?.stop_reason;
      if (
        reason === "end_turn" ||
        reason === "tool_use" ||
        reason === "stop_sequence" ||
        reason === "pause_turn"
      ) {
        finish = "STOP";
      } else if (reason === "max_tokens") {
        finish = "MAX_TOKENS";
      } else if (reason === "refusal") {
        finish = "SAFETY";
      } else if (reason !== undefined && reason !== null) {
        throw new Error("Unsupported external finish reason.");
      }
      const usage = record(event.usage);
      outputTokens = nonNegativeInt(usage?.output_tokens) ?? outputTokens;
      continue;
    }
    if (event.type === "message_stop") {
      break;
    }
  }

  if (!finish) throw new Error("External stream ended without a completion event.");
  const seen = new Set<string>();
  const tools =
    finish !== "STOP"
      ? []
      : [...calls]
          .sort(([a], [b]) => a - b)
          .map(([, call]) => {
            if (!offered.has(call.name) || !/^[\w-]{1,192}$/.test(call.id) || seen.has(call.id)) {
              throw new Error("External API returned an unoffered or ambiguous tool call.");
            }
            seen.add(call.id);
            const parsed =
              call.arguments.trim().length > 0
                ? record(JSON.parse(call.arguments))
                : (call.initialInput ?? {});
            if (!parsed) throw new Error("External API returned non-object tool arguments.");
            return { functionCall: { id: call.id, name: call.name, args: parsed } };
          });
  const totalTokens =
    promptTokens !== undefined && outputTokens !== undefined
      ? promptTokens + outputTokens
      : undefined;
  const usageMetadata = Object.fromEntries(
    Object.entries({
      promptTokenCount: promptTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: totalTokens,
      cachedContentTokenCount: cachedTokens,
    }).filter(([, value]) => value !== undefined),
  );
  yield {
    ...content(tools, finish),
    ...(Object.keys(usageMetadata).length > 0 ? { usageMetadata } : {}),
  };
}
