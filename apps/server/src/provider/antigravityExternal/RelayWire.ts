import { items, record } from "./RelayPolicy.ts";

export const MAX_RELAY_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_RELAY_TOOL_CALLS = 64;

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

export interface RelayFunctionDeclaration {
  readonly name: string;
  readonly description?: string;
  readonly parameters: unknown;
}

export interface RelayFrame {
  readonly candidates: ReadonlyArray<{
    readonly content: { readonly role: string; readonly parts: ReadonlyArray<unknown> };
    readonly finishReason?: string;
  }>;
  readonly usageMetadata?: Record<string, unknown>;
}

export interface PendingRelayToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  readonly initialInput?: Record<string, unknown> | undefined;
}

export function extractTextParts(parts: ReadonlyArray<unknown>): string {
  return parts
    .map((part) => {
      const text = record(part)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("");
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
          if (eventLength > MAX_RELAY_FRAME_BYTES) {
            throw new Error("Relay event exceeds the stream limit.");
          }
          parts.push(line.slice(5).replace(/^ /, ""));
        }
      }
      pending = pending.slice(start);
      if (pending.length > MAX_RELAY_FRAME_BYTES) {
        throw new Error("Relay event exceeds the stream limit.");
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function geminiContentFrame(parts: ReadonlyArray<unknown>, finishReason?: string) {
  return {
    candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
  };
}

export function assertRelayToolCallIndex(index: unknown): number {
  if (
    typeof index !== "number" ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= MAX_RELAY_TOOL_CALLS
  ) {
    throw new Error("Invalid relay tool call index.");
  }
  return index;
}

export function finalizeToolCalls(
  calls: ReadonlyMap<number, PendingRelayToolCall>,
  offered: ReadonlySet<string>,
  finish: string,
) {
  if (finish !== "STOP") return [];
  const seen = new Set<string>();
  return [...calls]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => {
      if (!offered.has(call.name) || !/^[\w-]{1,192}$/.test(call.id) || seen.has(call.id)) {
        throw new Error("External API returned an unoffered or ambiguous tool call.");
      }
      seen.add(call.id);
      const args =
        call.arguments.trim().length > 0
          ? record(JSON.parse(call.arguments))
          : (call.initialInput ?? {});
      if (!args) throw new Error("External API returned non-object tool arguments.");
      return { functionCall: { id: call.id, name: call.name, args } };
    });
}
