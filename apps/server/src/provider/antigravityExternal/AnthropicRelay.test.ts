import { expect, it } from "vite-plus/test";
import {
  anthropicMessagesUrl,
  anthropicRequest,
  translateAnthropicStream,
} from "./AnthropicRelay.ts";

function sse(events: ReadonlyArray<unknown>) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""))
    .body!;
}

it("normalizes Anthropic base URLs to /v1/messages without duplicating /v1", () => {
  expect(anthropicMessagesUrl("https://api.anthropic.com")).toBe(
    "https://api.anthropic.com/v1/messages",
  );
  expect(anthropicMessagesUrl("https://api.anthropic.com/v1/")).toBe(
    "https://api.anthropic.com/v1/messages",
  );
  expect(anthropicMessagesUrl("https://proxy.example/anthropic")).toBe(
    "https://proxy.example/anthropic/v1/messages",
  );
  expect(anthropicMessagesUrl("https://proxy.example/anthropic/v1/messages")).toBe(
    "https://proxy.example/anthropic/v1/messages",
  );
});

it("translates Gemini transcripts and tools to Anthropic Messages and merges consecutive same-role turns", () => {
  const translated = anthropicRequest(
    {
      baseUrl: "https://gateway.example",
      model: "claude-sonnet-4-6",
      authToken: "gateway-token",
      effort: "high",
    },
    {
      systemInstruction: { parts: [{ text: "System rules" }] },
      contents: [
        { role: "user", parts: [{ text: "Inspect repo" }] },
        {
          role: "model",
          parts: [
            { text: "Reading file" },
            { functionCall: { id: "toolu_1", name: "read_file", args: { path: "README.md" } } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "toolu_1",
                name: "read_file",
                response: { text: "hello" },
              },
            },
          ],
        },
        { role: "user", parts: [{ text: "Now summarize." }] },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: "read_file",
              description: "Read a file",
              parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
            },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 4096 },
    },
  );

  expect(translated.url).toBe("https://gateway.example/v1/messages");
  expect(translated.headers).toEqual({
    "anthropic-version": "2023-06-01",
    authorization: "Bearer gateway-token",
  });
  expect(translated.body).toEqual({
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    stream: true,
    system: "System rules",
    messages: [
      { role: "user", content: [{ type: "text", text: "Inspect repo" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading file" },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "README.md" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: '{"text":"hello"}' },
          { type: "text", text: "Now summarize." },
        ],
      },
    ],
    tools: [
      {
        name: "read_file",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
    tool_choice: { type: "auto", disable_parallel_tool_use: true },
    output_config: { effort: "high" },
  });
});

it("translates Anthropic SSE thinking, text, tool_use deltas, and usage into Gemini frames", async () => {
  const frames: unknown[] = [];
  for await (const frame of translateAnthropicStream(
    sse([
      {
        type: "message_start",
        message: { usage: { input_tokens: 100, cache_read_input_tokens: 20 } },
      },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Step 1" },
      },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "Hi " } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "there" } },
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "toolu_abc", name: "read_file", input: {} },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '"a.ts"}' },
      },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 45 },
      },
      { type: "message_stop" },
    ]),
    new Set(["read_file"]),
  )) {
    frames.push(frame);
  }

  expect(frames).toEqual([
    { candidates: [{ content: { role: "model", parts: [{ text: "Step 1", thought: true }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "Hi " }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "there" }] } }] },
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { functionCall: { id: "toolu_abc", name: "read_file", args: { path: "a.ts" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 120,
        candidatesTokenCount: 45,
        totalTokenCount: 165,
        cachedContentTokenCount: 20,
      },
    },
  ]);
});

it("rejects unoffered Anthropic tool calls", async () => {
  const iterate = async () => {
    for await (const frame of translateAnthropicStream(
      sse([
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_bad", name: "shell_exec", input: {} },
        },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 5 },
        },
      ]),
      new Set(["read_file"]),
    )) {
      void frame;
    }
  };
  await expect(iterate()).rejects.toThrow("unoffered");
});

it("falls back to initial tool_use input when no partial JSON deltas arrive and rejects duplicate IDs", async () => {
  const frames = await Array.fromAsync(
    translateAnthropicStream(
      sse([
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_init",
            name: "read_file",
            input: { path: "init.ts" },
          },
        },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 3 },
        },
      ]),
      new Set(["read_file"]),
    ),
  );
  expect(frames).toEqual([
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { functionCall: { id: "toolu_init", name: "read_file", args: { path: "init.ts" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { candidatesTokenCount: 3 },
    },
  ]);

  await expect(
    Array.fromAsync(
      translateAnthropicStream(
        sse([
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_dup", name: "read_file", input: {} },
          },
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_dup", name: "read_file", input: {} },
          },
          { type: "message_delta", delta: { stop_reason: "tool_use" } },
        ]),
        new Set(["read_file"]),
      ),
    ),
  ).rejects.toThrow("unoffered or ambiguous");
});
