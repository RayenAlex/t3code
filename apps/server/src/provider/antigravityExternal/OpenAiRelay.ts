import { items, record } from "./RelayPolicy.ts";
import type { RelayTarget } from "./RelayConfig.ts";

const maxFrame = 4 * 1024 * 1024;
const maxToolCalls = 64;
const objectSchema = { type: "object", properties: {} };
const schemaArrays = new Set(["required", "enum", "anyOf", "allOf", "oneOf", "prefixItems"]);
const schemaNodes = new Set(["items", "additionalProperties", "not"]);
const schemaIntegerLimits = new Set([
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
]);
const schemaValues = new Set([
  "description",
  "title",
  "format",
  "default",
  "const",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
]);

function toolSchema(value: unknown, depth = 0): unknown {
  if (depth > 24) throw new Error("Tool schema nesting exceeds the relay limit.");
  const schema = record(value);
  if (!schema) return objectSchema;
  return Object.fromEntries(
    Object.entries(schema).flatMap(([key, entry]): Array<[string, unknown]> => {
      if (key === "type" && typeof entry === "string") return [[key, entry.toLowerCase()]];
      if (key === "properties")
        return [
          [
            key,
            Object.fromEntries(
              Object.entries(record(entry) ?? {}).map(([name, child]) => [
                name,
                toolSchema(child, depth + 1),
              ]),
            ),
          ],
        ];
      if (schemaNodes.has(key))
        return [[key, typeof entry === "boolean" ? entry : toolSchema(entry, depth + 1)]];
      if (schemaArrays.has(key) && Array.isArray(entry)) {
        return [
          [
            key,
            key === "required" || key === "enum"
              ? entry
              : entry.map((child: unknown) => toolSchema(child, depth + 1)),
          ],
        ];
      }
      if (schemaIntegerLimits.has(key)) {
        // Gemini's protobuf JSON serializes int64 limits as strings.
        const limit = typeof entry === "string" && /^\d+$/.test(entry) ? Number(entry) : entry;
        if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
          throw new Error("Invalid tool schema limit.");
        }
        return [[key, limit]];
      }
      if (schemaValues.has(key)) return [[key, entry]];
      return [];
    }),
  );
}

interface Call {
  id: string;
  name: string;
  arguments: string;
}

function textOf(parts: ReadonlyArray<unknown>) {
  return parts
    .map((p) => {
      const text = record(p)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("");
}

function chatMessages(request: Record<string, unknown>) {
  const messages: Array<
    | { role: "system" | "user" | "assistant"; content: string }
    | {
        role: "assistant";
        content: string | null;
        tool_calls: Array<{
          id: string;
          type: "function";
          function: { name: string; arguments: string };
        }>;
      }
    | { role: "tool"; tool_call_id: string; content: string }
  > = [];
  const system = textOf(items(record(request.systemInstruction)?.parts));
  if (system) messages.push({ role: "system", content: system });
  for (const raw of items(request.contents)) {
    const content = record(raw);
    const parts = items(content?.parts);
    const text = textOf(parts);
    const calls = parts.flatMap((value) => {
      const call = record(record(value)?.functionCall);
      if (typeof call?.id !== "string" || typeof call.name !== "string") return [];
      return [
        {
          id: call.id,
          type: "function" as const,
          function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
        },
      ];
    });
    if (calls.length)
      messages.push({ role: "assistant", content: text || null, tool_calls: calls });
    for (const value of parts) {
      const result = record(record(value)?.functionResponse);
      if (typeof result?.id !== "string") continue;
      messages.push({
        role: "tool",
        tool_call_id: result.id,
        content: JSON.stringify(result.response ?? {}),
      });
    }
    if (text && !calls.length)
      messages.push({ role: content?.role === "model" ? "assistant" : "user", content: text });
  }
  if (!messages.some((message) => message.role === "user")) {
    throw new Error("The relay request has no user text.");
  }
  return messages;
}

export interface RelayFunctionDeclaration {
  readonly name: string;
  readonly description?: string;
  readonly parameters: unknown;
}

export function parseRelayGenerationInputs(request: Record<string, unknown>) {
  const calling = record(record(request.toolConfig)?.functionCallingConfig);
  const permitted = new Set(items(calling?.allowedFunctionNames));
  const tools: Array<RelayFunctionDeclaration> = items(request.tools)
    .flatMap((entry) => items(record(entry)?.functionDeclarations))
    .flatMap((entry) => {
      const tool = record(entry);
      if (typeof tool?.name !== "string" || (permitted.size && !permitted.has(tool.name)))
        return [];
      return [
        {
          name: tool.name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          parameters: toolSchema(tool.parametersJsonSchema ?? tool.parameters),
        },
      ];
    });
  if (
    calling?.mode !== undefined &&
    !["AUTO", "ANY", "NONE", "VALIDATED"].includes(String(calling.mode))
  ) {
    throw new Error("Unsupported tool selection mode.");
  }
  if (calling?.mode === "ANY" && !tools.length)
    throw new Error("No allowed tools in relay request.");
  const callingMode = (calling?.mode ?? "AUTO") as "AUTO" | "ANY" | "NONE" | "VALIDATED";
  const offered = new Set(callingMode === "NONE" ? [] : tools.map((tool) => tool.name));
  const generation = record(request.generationConfig);
  const limit = generation?.maxOutputTokens;
  const maxTokens =
    typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
  if (generation?.responseMimeType !== undefined && generation.responseMimeType !== "text/plain") {
    throw new Error("This response format is not supported by the relay.");
  }
  return { tools, callingMode, offered, maxTokens };
}

function responsesInput(
  messages: ReturnType<typeof chatMessages>,
  options?: { readonly excludeSystem?: boolean },
) {
  return messages.flatMap((message): ReadonlyArray<Record<string, unknown>> => {
    if (options?.excludeSystem && message.role === "system") return [];
    if (message.role === "tool")
      return [
        { type: "function_call_output", call_id: message.tool_call_id, output: message.content },
      ];
    const content = message.content ? [{ role: message.role, content: message.content }] : [];
    if (!("tool_calls" in message)) return content;
    return [
      ...content,
      ...message.tool_calls.map((call) => ({
        type: "function_call",
        call_id: call.id,
        ...call.function,
      })),
    ];
  });
}

export function externalRequest(
  target: Pick<
    Extract<RelayTarget, { source: "external" }>,
    "model" | "baseUrl" | "wireApi" | "effort"
  >,
  request: Record<string, unknown>,
) {
  const messages = chatMessages(request);
  const { tools, callingMode, offered, maxTokens } = parseRelayGenerationInputs(request);
  const toolChoice = callingMode === "NONE" ? "none" : callingMode === "ANY" ? "required" : "auto";
  const header = {
    model: target.model,
    stream: true,
    ...(tools.length ? { tool_choice: toolChoice } : {}),
  };
  if (target.wireApi === "chat")
    return {
      url: `${target.baseUrl}/chat/completions`,
      offered,
      body: {
        ...header,
        messages,
        stream_options: { include_usage: true },
        ...(tools.length
          ? {
              tools: tools.map((fn) => ({ type: "function", function: fn })),
              parallel_tool_calls: false,
            }
          : {}),
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        ...(target.effort ? { reasoning_effort: target.effort } : {}),
      },
    };
  const input = responsesInput(messages);
  return {
    url: `${target.baseUrl}/responses`,
    offered,
    body: {
      ...header,
      input,
      store: false,
      ...(tools.length
        ? {
            tools: tools.map((fn) => ({ type: "function", strict: false, ...fn })),
            parallel_tool_calls: false,
          }
        : {}),
      ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
      ...(target.effort ? { reasoning: { effort: target.effort } } : {}),
    },
  };
}

export function codexChatGptRequest(
  target: { readonly baseUrl: string; readonly model: string; readonly effort?: string },
  request: Record<string, unknown>,
) {
  const messages = chatMessages(request);
  const { tools, callingMode, offered } = parseRelayGenerationInputs(request);
  const toolChoice = callingMode === "NONE" ? "none" : callingMode === "ANY" ? "required" : "auto";
  const instructions =
    messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n") || "You are a helpful coding assistant.";
  const input = responsesInput(messages, { excludeSystem: true });
  return {
    url: `${target.baseUrl}/responses`,
    offered,
    body: {
      model: target.model,
      instructions,
      input,
      stream: true,
      store: false,
      ...(tools.length
        ? {
            tools: tools.map((fn) => ({ type: "function", strict: false, ...fn })),
            tool_choice: toolChoice,
            parallel_tool_calls: false,
          }
        : {}),
      ...(target.effort ? { reasoning: { effort: target.effort } } : {}),
    },
  };
}

export async function* sseData(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let parts: string[] = [];
  let eventLength = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      if (done && pending !== "") pending += "\n\n";
      let start = 0;
      for (let index = pending.indexOf("\n"); index >= 0; index = pending.indexOf("\n", start)) {
        const line = pending.slice(start, index).replace(/\r$/, "");
        start = index + 1;
        if (line === "" && parts.length) {
          yield parts.join("\n");
          parts = [];
          eventLength = 0;
        } else if (line.startsWith("data:")) {
          eventLength += line.length;
          if (eventLength > maxFrame) throw new Error("Relay event exceeds the stream limit.");
          parts.push(line.slice(5).replace(/^ /, ""));
        }
      }
      pending = pending.slice(start);
      if (pending.length > maxFrame) throw new Error("Relay event exceeds the stream limit.");
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function content(parts: ReadonlyArray<unknown>, finishReason?: string) {
  return {
    candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
  };
}

function usageMetadata(value: unknown) {
  const usage = record(value);
  if (!usage) return;
  const prompt = usage.prompt_tokens ?? usage.input_tokens;
  const completion = usage.completion_tokens ?? usage.output_tokens;
  const cached =
    record(usage.prompt_tokens_details ?? usage.input_tokens_details)?.cached_tokens ??
    usage.prompt_cache_hit_tokens;
  const reasoning = record(
    usage.completion_tokens_details ?? usage.output_tokens_details,
  )?.reasoning_tokens;
  return Object.fromEntries(
    Object.entries({
      promptTokenCount: prompt,
      candidatesTokenCount:
        typeof completion === "number" && typeof reasoning === "number"
          ? Math.max(0, completion - reasoning)
          : completion,
      totalTokenCount: usage.total_tokens,
      cachedContentTokenCount: cached,
      thoughtsTokenCount: reasoning,
    }).filter(
      ([, value]) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    ),
  );
}

export async function* translateExternalStream(
  wire: "chat" | "responses",
  body: ReadableStream<Uint8Array>,
  offered: ReadonlySet<string>,
) {
  const calls = new Map<number, Call>();
  let finish: string | undefined;
  let usage: ReturnType<typeof usageMetadata>;
  const callAt = (index: unknown) => {
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= maxToolCalls
    ) {
      throw new Error("Invalid relay tool call index.");
    }
    const prior = calls.get(index) ?? { id: "", name: "", arguments: "" };
    calls.set(index, prior);
    return prior;
  };
  for await (const data of sseData(body)) {
    if (data === "[DONE]") break;
    const event = record(JSON.parse(data));
    if (!event || event.error) throw new Error("External API returned an invalid stream event.");
    if (wire === "chat") {
      const choice = record(items(event.choices)[0]);
      const delta = record(choice?.delta);
      const reasoning = delta?.reasoning_content ?? delta?.reasoning;
      if (typeof reasoning === "string" && reasoning)
        yield content([{ text: reasoning, thought: true }]);
      if (typeof delta?.content === "string" && delta.content)
        yield content([{ text: delta.content }]);
      for (const raw of items(delta?.tool_calls)) {
        const tool = record(raw);
        const call = callAt(tool?.index);
        const fn = record(tool?.function);
        if (typeof tool?.id === "string") call.id = tool.id;
        if (typeof fn?.name === "string") call.name += fn.name;
        if (typeof fn?.arguments === "string") call.arguments += fn.arguments;
        if (call.arguments.length > maxFrame)
          throw new Error("Relay tool arguments exceed the stream limit.");
      }
      const reason = choice?.finish_reason;
      if (reason === "stop" || reason === "tool_calls") finish = "STOP";
      else if (reason === "length") finish = "MAX_TOKENS";
      else if (reason === "content_filter") finish = "SAFETY";
      else if (reason !== undefined && reason !== null)
        throw new Error("Unsupported external finish reason.");
      usage = usageMetadata(event.usage) ?? usage;
      continue;
    }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string")
      yield content([{ text: event.delta }]);
    if (event.type === "response.reasoning_summary_text.delta" && typeof event.delta === "string")
      yield content([{ text: event.delta, thought: true }]);
    const response = record(event.response);
    function acceptItem(value: unknown, index: unknown) {
      const item = record(value);
      if (item?.type !== "function_call") return;
      const call = callAt(index);
      if (typeof item.call_id === "string") call.id = item.call_id;
      if (typeof item.name === "string") call.name = item.name;
      if (typeof item.arguments === "string") call.arguments = item.arguments;
    }
    if (event.type === "response.output_item.done") acceptItem(event.item, event.output_index);
    if (event.type === "response.failed" || event.type === "error")
      throw new Error("External Responses stream failed.");
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      finish = event.type === "response.completed" ? "STOP" : "MAX_TOKENS";
      items(response?.output).forEach(acceptItem);
      usage = usageMetadata(response?.usage);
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
            if (!offered.has(call.name) || !/^[\w-]{1,192}$/.test(call.id) || seen.has(call.id))
              throw new Error("External API returned an unoffered or ambiguous tool call.");
            seen.add(call.id);
            const args = record(JSON.parse(call.arguments || "{}"));
            if (!args) throw new Error("External API returned non-object tool arguments.");
            return { functionCall: { id: call.id, name: call.name, args } };
          });
  yield { ...content(tools, finish), ...(usage ? { usageMetadata: usage } : {}) };
}
