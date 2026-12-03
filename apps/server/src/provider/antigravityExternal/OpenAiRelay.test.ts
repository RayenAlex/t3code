import { expect, it } from "vite-plus/test";
import { codexChatGptRequest, externalRequest, translateExternalStream } from "./OpenAiRelay.ts";
import { MAX_RELAY_TOOL_CALLS } from "./RelayWire.ts";

const target = {
  source: "external",
  model: "remote",
  baseUrl: "https://provider.example/v1",
  apiKey: "test-key",
  wireApi: "chat",
} as const;
const request = {
  systemInstruction: { parts: [{ text: "System" }] },
  contents: [
    { role: "user", parts: [{ text: "Read the fixture" }] },
    {
      role: "model",
      parts: [
        { functionCall: { id: "call-example", name: "read_file", args: { path: "fixture" } } },
      ],
    },
    {
      role: "model",
      parts: [
        {
          functionResponse: {
            id: "call-example",
            name: "read_file",
            response: { text: "fixture text" },
          },
        },
      ],
    },
  ],
  tools: [
    {
      functionDeclarations: [
        {
          name: "read_file",
          parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
        },
      ],
    },
  ],
};

function stream(events: ReadonlyArray<unknown>) {
  return new Response(
    events
      .map((event) => `data: ${event === "[DONE]" ? event : JSON.stringify(event)}\r\n\r\n`)
      .join(""),
  ).body!;
}

it("translates only model-facing data to Chat Completions and Responses", () => {
  const chat = externalRequest(
    { ...target, effort: "high" },
    { ...request, sessionId: "private", labels: { google: true } },
  );
  expect(chat.body).toMatchObject({
    model: "remote",
    reasoning_effort: "high",
    stream: true,
    messages: [
      { role: "system", content: "System" },
      { role: "user", content: "Read the fixture" },
      {
        role: "assistant",
        tool_calls: [{ id: "call-example", function: { arguments: '{"path":"fixture"}' } }],
      },
      { role: "tool", tool_call_id: "call-example", content: '{"text":"fixture text"}' },
    ],
    tools: [
      { function: { parameters: { type: "object", properties: { path: { type: "string" } } } } },
    ],
  });
  expect(chat.body).not.toHaveProperty("sessionId");
  expect(chat.body).not.toHaveProperty("labels");
  const responses = externalRequest({ ...target, wireApi: "responses" }, request);
  expect(responses.body).toMatchObject({
    store: false,
    input: [
      { role: "system", content: "System" },
      { role: "user", content: "Read the fixture" },
      { type: "function_call", call_id: "call-example" },
      { type: "function_call_output", call_id: "call-example" },
    ],
  });
});

it("normalizes the agy update_steps integer limits for Responses tool schemas", () => {
  const { body } = externalRequest(
    { ...target, wireApi: "responses" },
    {
      contents: request.contents.slice(0, 1),
      tools: [
        {
          functionDeclarations: [
            {
              name: "update_steps",
              parameters: {
                type: "OBJECT",
                properties: {
                  steps: {
                    type: "ARRAY",
                    minItems: "1",
                    maxItems: "12",
                    items: {
                      type: "OBJECT",
                      maxProperties: "2",
                      properties: {
                        title: { type: "STRING", maxLength: "80" },
                        status: { type: "STRING", enum: ["pending", "in_progress", "completed"] },
                      },
                      required: ["title", "status"],
                    },
                  },
                },
                required: ["steps"],
              },
            },
          ],
        },
      ],
    },
  );
  expect(body).toMatchObject({
    tools: [
      {
        name: "update_steps",
        parameters: {
          type: "object",
          properties: {
            steps: {
              type: "array",
              minItems: 1,
              maxItems: 12,
              items: {
                type: "object",
                maxProperties: 2,
                properties: {
                  title: { type: "string", maxLength: 80 },
                  status: { type: "string", enum: ["pending", "in_progress", "completed"] },
                },
                required: ["title", "status"],
              },
            },
          },
          required: ["steps"],
        },
      },
    ],
  });
});

it("assembles Chat tool deltas, text, and usage without executing a tool", async () => {
  const data = stream([
    { choices: [{ delta: { content: "Hello " } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call-a", function: { name: "read_file", arguments: '{"pa' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] },
          finish_reason: "tool_calls",
        },
      ],
    },
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } },
    "[DONE]",
  ]);
  const frames = await Array.fromAsync(
    translateExternalStream("chat", data, new Set(["read_file"])),
  );
  expect(frames).toMatchObject([
    { candidates: [{ content: { parts: [{ text: "Hello " }] } }] },
    {
      candidates: [
        {
          content: { parts: [{ functionCall: { name: "read_file", args: { path: "a" } } }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 },
    },
  ]);
});

it("translates Responses text and completed function calls", async () => {
  const data = stream([
    { type: "response.output_text.delta", delta: "Hello" },
    {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        call_id: "call-b",
        name: "read_file",
        arguments: '{"path":"b"}',
      },
      output_index: 1,
    },
    { type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 4 } } },
  ]);
  const frames = await Array.fromAsync(
    translateExternalStream("responses", data, new Set(["read_file"])),
  );
  expect(frames.at(-1)).toMatchObject({
    candidates: [
      {
        finishReason: "STOP",
        content: { parts: [{ functionCall: { name: "read_file", args: { path: "b" } } }] },
      },
    ],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 },
  });
});

it("rejects unoffered tools, malformed arguments, and streams without a finish event", async () => {
  const event = (tool: string, args: string) => ({
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: "call-c", function: { name: tool, arguments: args } }],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
  for (const frames of [
    [event("write_file", "{}")],
    [event("read_file", "[]")],
    [
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: MAX_RELAY_TOOL_CALLS,
                  id: "call-oob",
                  function: { name: "read_file", arguments: "{}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ],
    [{ choices: [{ delta: { content: "unfinished" } }] }],
  ]) {
    await expect(
      Array.fromAsync(translateExternalStream("chat", stream(frames), new Set(["read_file"]))),
    ).rejects.toThrow();
  }
});

it("formats Codex ChatGPT responses requests with top-level instructions and no max_output_tokens", () => {
  const translated = codexChatGptRequest(
    { baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-5.4", effort: "high" },
    { ...request, generationConfig: { maxOutputTokens: 8192 } },
  );
  expect(translated.url).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(translated.body).toMatchObject({
    model: "gpt-5.4",
    instructions: "System",
    store: false,
    stream: true,
    reasoning: { effort: "high" },
    input: [
      { role: "user", content: "Read the fixture" },
      { type: "function_call", call_id: "call-example" },
      { type: "function_call_output", call_id: "call-example" },
    ],
  });
  expect(translated.body).not.toHaveProperty("max_output_tokens");
});
