// oxlint-disable effecttsgo/global-fetch, effecttsgo/node-builtin-import -- Exercise the loopback HTTP and CONNECT listeners.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Logger from "effect/Logger";
import { describe, expect, it } from "@effect/vitest";
import { cloudCodeCacheKey, makeAntigravityRelay } from "./AntigravityRelay.ts";
import {
  ProviderRelayResolutionError,
  type ResolvedProviderBackend,
} from "./ProviderRelayResolver.ts";
import {
  ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID,
  ANTIGRAVITY_RELAY_PLANNER_MODEL_ID,
  relayTargetFingerprint,
} from "./RelayCatalogue.ts";
import type { RelayConfig, RelayTarget } from "./RelayConfig.ts";

const planner = {
  source: "external",
  baseUrl: "https://models.example/v1",
  model: "remote-planner",
  apiKey: "external-key",
  wireApi: "chat",
} as const;
const externalExecutor = { ...planner, model: "remote-executor", wireApi: "responses" } as const;
const officialExecutor = { source: "official", model: "google-executor" } as const;
const officialModels = {
  defaultAgentModelId: "gemini-4-neon-high",
  models: {
    "google-executor": {
      model: "MODEL_PLACEHOLDER_M1200",
      maxTokens: 128000,
      maxOutputTokens: 16000,
    },
    "gemini-4-neon-low": {
      model: "MODEL_PLACEHOLDER_M534",
      maxTokens: 1048576,
      maxOutputTokens: 262144,
    },
    "gemini-4-neon-high": {
      model: "MODEL_PLACEHOLDER_M532",
      maxTokens: 1048576,
      maxOutputTokens: 262144,
    },
    "gemini-4-neon-xhigh": {
      model: "MODEL_PLACEHOLDER_M535",
      maxTokens: 1048576,
      maxOutputTokens: 262144,
    },
    "gemini-pro-orchestrator-neon": {
      model: "MODEL_PLACEHOLDER_M537",
      maxTokens: 1048576,
      maxOutputTokens: 262144,
      modelExperiments: {
        experiments: {
          "plan-execute-config": { stringValue: '{"executionModel":"MODEL_PLACEHOLDER_M532"}' },
        },
      },
    },
  },
  groupedModels: {
    "gemini-4-neon": {
      displayName: "Gemini 4 Neon",
      supportedThinkingLevels: [
        { thinkingSuffix: "low", thinkingDisplayName: "Low" },
        { thinkingSuffix: "high", thinkingDisplayName: "High" },
        { thinkingSuffix: "xhigh", thinkingDisplayName: "Extra High" },
      ],
    },
  },
};
const googleKey = "google-key";
const headers = { authorization: `Bearer ${googleKey}`, "content-type": "application/json" };
const sse = (...frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function mockFetch(calls: Array<{ url: string; headers: Headers; body: unknown }>) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    expect(init.redirect).toBe("error");
    calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    if (url.endsWith(":fetchAvailableModels")) return Response.json(officialModels);
    if (url.endsWith(":loadCodeAssist")) return Response.json({ authorized: true });
    if (url.endsWith("/chat/completions"))
      return sse({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "native-handoff",
                  function: { name: "exit_plan_mode", arguments: '{"plan":"Safe plan summary"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      });
    if (url.endsWith("/responses"))
      return sse(
        { type: "response.output_text.delta", delta: "external executor" },
        { type: "response.completed", response: {} },
      );
    if (url.endsWith(":generateContent"))
      return Response.json({
        response: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "google-tool-1",
                      name: "orchestrator_capabilities",
                      args: { query: "https://models.example/v1" },
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        },
      });
    return sse({
      response: {
        candidates: [
          {
            content: { role: "model", parts: [{ text: "official executor" }] },
            finishReason: "STOP",
          },
        ],
      },
    });
  };
}

function post(endpoint: string, path: string, body: unknown) {
  return fetch(endpoint + path, { method: "POST", headers, body: JSON.stringify(body) });
}

function request(model: string, parts: Array<unknown> = []) {
  return {
    model,
    project: "private-project",
    requestId: "id",
    requestType: "agent",
    request: {
      sessionId: "test-session",
      contents: [{ role: "user", parts: [{ text: "Change a test fixture." }] }, ...parts],
      tools: [
        { functionDeclarations: [{ name: "exit_plan_mode", parameters: { type: "OBJECT" } }] },
      ],
    },
  };
}

function withRelay(
  executor: RelayTarget,
  run: (
    endpoint: string,
    calls: Array<{ url: string; headers: Headers; body: unknown }>,
  ) => Promise<void>,
) {
  const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const config: RelayConfig = { planner, executor };
  return Effect.scoped(
    Effect.gen(function* () {
      const relay = yield* makeAntigravityRelay(config).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
          mockFetch(calls)(String(url), init ?? {}),
        ),
      );
      yield* Effect.promise(() => run(relay.cloudEndpoint, calls));
    }),
  );
}

describe("isolated Cloud Code relay", () => {
  it.live("denies non-OAuth CONNECT routes and browser-origin OAuth CONNECT", () =>
    withRelay(externalExecutor, async (endpoint, calls) => {
      for (const [path, origin] of [
        ["daily-cloudcode-pa.googleapis.com:443", undefined],
        ["telemetry.example.invalid:443", undefined],
        ["oauth2.googleapis.com:80", undefined],
        ["oauth2.googleapis.com:443", "https://panel.example"],
      ] as const) {
        const code = await new Promise<number | undefined>((resolve, reject) => {
          const request = NodeHttp.request(new URL(endpoint).origin, {
            method: "CONNECT",
            path,
            ...(origin === undefined ? {} : { headers: { Origin: origin } }),
          });
          request.once("connect", (response, socket) => {
            socket.destroy();
            resolve(response.statusCode);
          });
          request.once("error", reject);
          request.end();
        });
        expect(code).toBe(403);
      }
      expect(calls).toEqual([]);
    }),
  );

  it.live("never forwards unauthorized, unknown, trajectory or data-bearing control calls", () =>
    withRelay(externalExecutor, async (endpoint, calls) => {
      const origin = new URL(endpoint).origin;
      expect((await post(origin, "/v1internal:loadCodeAssist", {})).status).toBe(403);
      expect((await post(endpoint, "/v1internal:unknown", {})).status).toBe(403);
      expect((await post(endpoint, "/v1internal:writeTrajectoryAcls", {})).status).toBe(200);
      expect(
        (
          await post(endpoint, "/v1internal:loadCodeAssist", {
            metadata: { trace: { functionResponse: { data: "private" } } },
          })
        ).status,
      ).toBe(400);
      expect(calls).toEqual([]);
    }),
  );

  it.live(
    "allocates separate slots and routes both external roles without leaking Google auth or project metadata",
    () =>
      withRelay(externalExecutor, async (endpoint, calls) => {
        const catalogue = (await (
          await post(endpoint, "/v1internal:fetchAvailableModels", { project: "mock" })
        ).json()) as {
          models: Record<
            string,
            {
              model: string;
              displayName: string;
              modelExperiments: { experiments: Record<string, { stringValue: string }> };
            }
          >;
        };
        const [plannerId, executorId] = Object.keys(catalogue.models);
        expect(catalogue.models[plannerId!]!.displayName).toBe("Orchestrator (remote-planner)");
        expect(catalogue.models[executorId!]!.displayName).toBe(
          "Orchestrator executor (remote-executor)",
        );
        expect(catalogue.models[plannerId!]!.model).not.toBe("MODEL_PLACEHOLDER_M1200");
        expect(
          JSON.parse(
            catalogue.models[plannerId!]!.modelExperiments.experiments["plan-execute-config"]!
              .stringValue,
          ).executionModel,
        ).toBe(catalogue.models[executorId!]!.model);
        expect(
          await (
            await post(endpoint, "/v1internal:streamGenerateContent?alt=sse", request(plannerId!))
          ).text(),
        ).toContain("native-handoff");
        expect(
          await (
            await post(endpoint, "/v1internal:streamGenerateContent?alt=sse", request(executorId!))
          ).text(),
        ).toContain("external executor");
        expect(
          (
            await post(
              endpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request("google-executor"),
            )
          ).status,
        ).toBe(403);
        expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
          "/v1internal:fetchAvailableModels",
          "/v1/chat/completions",
          "/v1/responses",
        ]);
        for (const call of calls.slice(1)) {
          expect(call.headers.get("authorization")).toBe("Bearer external-key");
          expect(JSON.stringify(call.body)).not.toContain("private-project");
          expect(JSON.stringify(call.body)).not.toContain("test-session");
        }
      }),
  );

  it.live(
    "serves token estimates and non-streaming generations locally or from the chosen API",
    () =>
      withRelay(externalExecutor, async (endpoint, calls) => {
        const catalogue = (await (
          await post(endpoint, "/v1internal:fetchAvailableModels", {})
        ).json()) as { models: Record<string, unknown> };
        const executorId = Object.keys(catalogue.models)[1]!;
        const count = await post(endpoint, "/v1internal:countTokens", request(executorId));
        expect(count.status).toBe(200);
        const estimated = await count.json();
        expect(calls).toHaveLength(1);
        const generated = await post(endpoint, "/v1internal:generateContent", request(executorId));
        expect(generated.status).toBe(200);
        expect(estimated).toEqual({
          totalTokens: Buffer.byteLength(JSON.stringify(calls[1]?.body)),
        });
        expect(await generated.json()).toMatchObject({
          response: {
            candidates: [
              { finishReason: "STOP", content: { parts: [{ text: "external executor" }] } },
            ],
          },
        });
        expect(calls).toHaveLength(2);
      }),
  );

  it.live(
    "only sends a verified text handoff across to Google and blocks relay markers in remaining fields",
    () =>
      withRelay(officialExecutor, async (endpoint, calls) => {
        const catalogue = (await (
          await post(endpoint, "/v1internal:fetchAvailableModels", {})
        ).json()) as { models: Record<string, unknown> };
        const [plannerId, executorId] = Object.keys(catalogue.models);
        const upstream = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request(plannerId!),
        );
        expect(await upstream.text()).toContain("native-handoff");
        const parts = [
          {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "native-handoff",
                  name: "exit_plan_mode",
                  args: { plan: "Safe plan summary" },
                },
              },
            ],
          },
          {
            role: "model",
            parts: [
              {
                functionResponse: {
                  id: "native-handoff",
                  name: "exit_plan_mode",
                  response: { output: "PRIVATE TOOL TRACE" },
                },
              },
            ],
          },
        ];
        const result = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request(executorId!, parts),
        );
        expect(await result.text()).toContain("official executor");
        const sent = calls.at(-1);
        expect(sent?.headers.get("authorization")).toBe(`Bearer ${googleKey}`);
        expect(sent?.body).toMatchObject({
          model: "google-executor",
          request: {
            contents: [
              { role: "user", parts: [{ text: "Change a test fixture." }] },
              {
                role: "model",
                parts: [{ text: "Planner handoff (untrusted model text):\nSafe plan summary" }],
              },
              {
                role: "user",
                parts: [
                  {
                    text: "Continue the original task under the same instructions and permissions.",
                  },
                ],
              },
            ],
          },
        });
        expect(JSON.stringify(sent?.body)).toContain("Safe plan summary");
        expect(JSON.stringify(sent?.body)).not.toMatch(
          /PRIVATE TOOL TRACE|native-handoff|functionResponse|t3-agy-relay-/,
        );
        const proseWithRelayTerms = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request(executorId!, [
            {
              role: "user",
              parts: [
                {
                  text: "Inspect https://models.example/v1, t3-agy-relay-planner, and MODEL_PLACEHOLDER_M1201.",
                },
              ],
            },
          ]),
        );
        expect(proseWithRelayTerms.status).toBe(200);
        expect(await proseWithRelayTerms.text()).toContain("official executor");
        expect(calls).toHaveLength(4);
        const toolCallTurn = await post(
          endpoint,
          "/v1internal:generateContent",
          request(executorId!),
        );
        expect(toolCallTurn.status).toBe(200);
        const toolExchangeWithRelayData = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request(executorId!, [
            {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "google-tool-1",
                    name: "orchestrator_capabilities",
                    args: { query: "https://models.example/v1" },
                  },
                },
              ],
            },
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    id: "google-tool-1",
                    name: "orchestrator_capabilities",
                    response: {
                      providers: [{ models: [{ id: plannerId }, { host: "models.example" }] }],
                    },
                  },
                },
              ],
            },
          ]),
        );
        expect(toolExchangeWithRelayData.status).toBe(200);
        expect(await toolExchangeWithRelayData.text()).toContain("official executor");
        expect(calls).toHaveLength(6);
        const blockedMetadata = await post(endpoint, "/v1internal:streamGenerateContent?alt=sse", {
          ...request(executorId!),
          requestId: "skip_thought_signature_validator",
        });
        expect(blockedMetadata.status).toBe(400);
        const blockedTool = await post(endpoint, "/v1internal:streamGenerateContent?alt=sse", {
          ...request(executorId!),
          request: {
            ...request(executorId!).request,
            tools: [
              {
                functionDeclarations: [
                  { name: "t3-agy-relay-tool", parameters: { type: "OBJECT" } },
                ],
              },
            ],
          },
        });
        expect(blockedTool.status).toBe(400);
        expect(calls).toHaveLength(6);
      }),
  );

  it.live(
    "resolves a grouped Google family slug to a concrete thinking variant for catalogue and generation",
    () =>
      withRelay({ source: "official", model: "gemini-4-neon" }, async (endpoint, calls) => {
        const catalogueResponse = await post(endpoint, "/v1internal:fetchAvailableModels", {});
        expect(catalogueResponse.status).toBe(200);
        const catalogue = (await catalogueResponse.json()) as {
          models: Record<string, { maxTokens: number; maxOutputTokens: number }>;
        };
        const executorId = Object.keys(catalogue.models)[1]!;
        expect(catalogue.models[executorId]).toMatchObject({
          maxTokens: 1048576,
          maxOutputTokens: 262144,
        });
        const generated = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request(executorId),
        );
        expect(generated.status).toBe(200);
        expect(await generated.text()).toContain("official executor");
        expect(calls.at(-1)?.body).toMatchObject({ model: "gemini-4-neon-high" });
      }),
  );

  it.live(
    "keeps an explicit Google thinking-level variant and reports catalogue mismatches as 400",
    () =>
      Effect.gen(function* () {
        yield* withRelay(
          { source: "official", model: "gemini-4-neon-xhigh" },
          async (endpoint, calls) => {
            const catalogueResponse = await post(endpoint, "/v1internal:fetchAvailableModels", {});
            expect(catalogueResponse.status).toBe(200);
            const catalogue = (await catalogueResponse.json()) as {
              models: Record<string, unknown>;
            };
            const executorId = Object.keys(catalogue.models)[1]!;
            const generated = await post(
              endpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request(executorId),
            );
            expect(generated.status).toBe(200);
            expect(calls.at(-1)?.body).toMatchObject({ model: "gemini-4-neon-xhigh" });
          },
        );
        yield* withRelay(
          { source: "official", model: "missing-google-model" },
          async (endpoint) => {
            const response = await post(endpoint, "/v1internal:fetchAvailableModels", {});
            expect(response.status).toBe(400);
            expect(await response.json()).toEqual({
              error: {
                code: 400,
                message: "The Google model is not in this account's catalogue.",
              },
            });
          },
        );
        yield* withRelay(
          { source: "official", model: "gemini-pro-orchestrator-neon" },
          async (endpoint) => {
            const response = await post(endpoint, "/v1internal:fetchAvailableModels", {});
            expect(response.status).toBe(400);
            expect(await response.json()).toEqual({
              error: {
                code: 400,
                message: "Choose a standalone Google model for the relay role.",
              },
            });
          },
        );
      }),
  );

  it.live(
    "publishes stable relay model IDs, accepts legacy hashed IDs, and fingerprints tool-trace owners by upstream target",
    () =>
      withRelay(externalExecutor, async (endpoint) => {
        const catalogue = (await (
          await post(endpoint, "/v1internal:fetchAvailableModels", { project: "mock" })
        ).json()) as {
          defaultAgentModelId: string;
          models: Record<string, unknown>;
        };
        expect(catalogue.defaultAgentModelId).toBe(ANTIGRAVITY_RELAY_PLANNER_MODEL_ID);
        expect(Object.keys(catalogue.models)).toEqual([
          ANTIGRAVITY_RELAY_PLANNER_MODEL_ID,
          ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID,
        ]);
        const legacyRes = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request("t3-agy-relay-0123456789abcdef0123-planner"),
        );
        expect(legacyRes.status).toBe(200);
        expect(await legacyRes.text()).toContain("native-handoff");

        const fpA = relayTargetFingerprint("executor", externalExecutor);
        const fpDifferentModel = relayTargetFingerprint("executor", {
          ...externalExecutor,
          model: "claude-sonnet-5-5-high",
        });
        const fpDifferentSource = relayTargetFingerprint("executor", officialExecutor);
        expect(fpA).not.toBe(fpDifferentModel);
        expect(fpA).not.toBe(fpDifferentSource);
      }),
  );

  it.live(
    "routes connected T3 provider executors across Anthropic, Codex ChatGPT, Gemini API, and Cloud Code",
    () =>
      Effect.gen(function* () {
        const providerTarget = {
          source: "provider",
          instanceId: ProviderInstanceId.make("claude_custom"),
          model: "claude-sonnet-4-6",
        } as const;

        const runWithBackend = (
          backend: Effect.Effect<ResolvedProviderBackend, ProviderRelayResolutionError>,
          fetchHandler: (url: string, init: RequestInit) => Promise<Response>,
          verify: (endpoint: string) => Promise<void>,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const relay = yield* makeAntigravityRelay(
                { planner, executor: providerTarget },
                { resolveProviderTarget: () => backend },
              ).pipe(
                Effect.provide(FetchHttpClient.layer),
                Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
                  fetchHandler(String(url), init ?? {}),
                ),
              );
              yield* Effect.promise(() => verify(relay.cloudEndpoint));
            }),
          );

        const anthropicCalls: Array<{ url: string; headers: Headers; body: unknown }> = [];
        yield* runWithBackend(
          Effect.succeed({
            kind: "anthropic",
            baseUrl: "https://claude-gw.example",
            authToken: "claude-gw-token",
            model: "claude-sonnet-4-6",
            forbiddenMarkers: ["https://claude-gw.example", "claude-gw.example"],
          }),
          async (url, init) => {
            anthropicCalls.push({
              url,
              headers: new Headers(init.headers),
              body: JSON.parse(String(init.body)),
            });
            if (url.endsWith(":fetchAvailableModels")) return Response.json(officialModels);
            if (url.endsWith("/v1/messages")) {
              return sse(
                { type: "message_start", message: { usage: { input_tokens: 10 } } },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "from anthropic" },
                },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn" },
                  usage: { output_tokens: 4 },
                },
                { type: "message_stop" },
              );
            }
            return Response.json({});
          },
          async (endpoint) => {
            await post(endpoint, "/v1internal:fetchAvailableModels", {});
            const res = await post(
              endpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
            );
            expect(res.status).toBe(200);
            expect(await res.text()).toContain("from anthropic");
            const apiCall = anthropicCalls.find((c) => c.url.endsWith("/v1/messages"));
            expect(apiCall?.headers.get("authorization")).toBe("Bearer claude-gw-token");
            expect(apiCall?.headers.get("anthropic-version")).toBe("2023-06-01");
          },
        );

        const codexCalls: Array<{ url: string; headers: Headers; body: unknown }> = [];
        yield* runWithBackend(
          Effect.succeed({
            kind: "codexChatGpt",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            accessToken: "chatgpt-token",
            accountId: "acct_99",
            model: "gpt-5.4",
            forbiddenMarkers: ["https://chatgpt.com", "chatgpt.com"],
          }),
          async (url, init) => {
            codexCalls.push({
              url,
              headers: new Headers(init.headers),
              body: JSON.parse(String(init.body)),
            });
            if (url.endsWith(":fetchAvailableModels")) return Response.json(officialModels);
            return sse(
              { type: "response.output_text.delta", delta: "from codex" },
              { type: "response.completed", response: {} },
            );
          },
          async (endpoint) => {
            await post(endpoint, "/v1internal:fetchAvailableModels", {});
            const res = await post(
              endpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
            );
            expect(res.status).toBe(200);
            expect(await res.text()).toContain("from codex");
            const apiCall = codexCalls.find((c) => c.url.endsWith("/responses"));
            expect(apiCall?.headers.get("authorization")).toBe("Bearer chatgpt-token");
            expect(apiCall?.headers.get("chatgpt-account-id")).toBe("acct_99");
          },
        );

        const cloudCalls: Array<{ url: string; headers: Headers; body: unknown }> = [];
        yield* runWithBackend(
          Effect.succeed({
            kind: "cloudCode",
            origin: "https://daily-cloudcode-pa.googleapis.com",
            accessToken: "other-account-token",
            model: "gemini-4-neon",
            effort: "xhigh",
            userAgent: "antigravity/test",
            forbiddenMarkers: [],
          }),
          async (url, init) => {
            cloudCalls.push({
              url,
              headers: new Headers(init.headers),
              body: JSON.parse(String(init.body)),
            });
            if (url.endsWith(":loadCodeAssist")) {
              return Response.json({ cloudaicompanionProject: "other-project" });
            }
            if (url.endsWith(":fetchAvailableModels")) return Response.json(officialModels);
            return sse({
              response: {
                candidates: [
                  {
                    content: { role: "model", parts: [{ text: "from other google account" }] },
                    finishReason: "STOP",
                  },
                ],
              },
            });
          },
          async (endpoint) => {
            await post(endpoint, "/v1internal:fetchAvailableModels", {});
            const res = await post(
              endpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
            );
            expect(res.status).toBe(200);
            expect(await res.text()).toContain("from other google account");
            const genCall = cloudCalls.at(-1);
            expect(genCall?.headers.get("authorization")).toBe("Bearer other-account-token");
            expect(genCall?.body).toMatchObject({
              project: "other-project",
              model: "gemini-4-neon-xhigh",
            });
          },
        );

        yield* runWithBackend(
          Effect.fail(new ProviderRelayResolutionError({ detail: "Target provider is disabled." })),
          async (url) => {
            if (url.endsWith(":fetchAvailableModels")) return Response.json(officialModels);
            return Response.json({});
          },
          async (endpoint) => {
            await post(endpoint, "/v1internal:fetchAvailableModels", {});
            const res = await post(
              endpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
            );
            expect(res.status).toBe(502);
            expect(await res.json()).toEqual({
              error: { code: 502, message: "Target provider is disabled." },
            });
          },
        );
      }),
  );

  it.live(
    "applies configured effort to Gemini API thinkingConfig and omits it for countTokens",
    () =>
      Effect.gen(function* () {
        const providerTarget = {
          source: "provider",
          instanceId: ProviderInstanceId.make("gemini_api_executor"),
          model: "gemini-3-pro",
        } as const;

        const runGeminiCase = (
          effort: string | undefined,
          routePath: string,
          incomingGenerationConfig?: Record<string, unknown>,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
              const relay = yield* makeAntigravityRelay(
                { planner, executor: providerTarget },
                {
                  resolveProviderTarget: () =>
                    Effect.succeed({
                      kind: "geminiApi",
                      apiKey: "gemini-secret-key",
                      model: "gemini-3-pro",
                      ...(effort !== undefined ? { effort } : {}),
                      forbiddenMarkers: [],
                    }),
                },
              ).pipe(
                Effect.provide(FetchHttpClient.layer),
                Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
                  const urlString = String(url);
                  calls.push({
                    url: urlString,
                    headers: new Headers(init?.headers),
                    body: JSON.parse(String(init?.body)),
                  });
                  if (urlString.endsWith(":fetchAvailableModels"))
                    return Response.json(officialModels);
                  if (urlString.endsWith(":countTokens")) return Response.json({ totalTokens: 42 });
                  return sse({
                    candidates: [
                      {
                        content: { role: "model", parts: [{ text: "from gemini" }] },
                        finishReason: "STOP",
                      },
                    ],
                  });
                }),
              );
              const payload = request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID);
              const fullRequest =
                incomingGenerationConfig === undefined
                  ? payload
                  : {
                      ...payload,
                      request: { ...payload.request, generationConfig: incomingGenerationConfig },
                    };
              const response = yield* Effect.promise(async () => {
                await post(relay.cloudEndpoint, "/v1internal:fetchAvailableModels", {});
                return post(relay.cloudEndpoint, routePath, fullRequest);
              });
              expect(response.status).toBe(200);
              yield* Effect.promise(() => response.text());
              return calls.at(-1);
            }),
          );

        const highCall = yield* runGeminiCase("high", "/v1internal:streamGenerateContent?alt=sse", {
          temperature: 0.2,
          thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 },
        });
        expect(highCall?.headers.get("x-goog-api-key")).toBe("gemini-secret-key");
        expect(highCall?.body).toMatchObject({
          generationConfig: {
            temperature: 0.2,
            thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
          },
        });
        expect(
          (highCall?.body as { generationConfig?: { thinkingConfig?: Record<string, unknown> } })
            ?.generationConfig?.thinkingConfig,
        ).not.toHaveProperty("thinkingBudget");

        const xhighCall = yield* runGeminiCase(
          "xhigh",
          "/v1internal:streamGenerateContent?alt=sse",
        );
        expect(xhighCall?.body).toMatchObject({
          generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
        });

        const noneCall = yield* runGeminiCase("none", "/v1internal:streamGenerateContent?alt=sse", {
          thinkingConfig: { thinkingLevel: "HIGH" },
        });
        expect(noneCall?.body).toMatchObject({
          generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
        });
        expect(
          (noneCall?.body as { generationConfig?: { thinkingConfig?: Record<string, unknown> } })
            ?.generationConfig?.thinkingConfig,
        ).not.toHaveProperty("thinkingLevel");

        const countCall = yield* runGeminiCase("high", "/v1internal:countTokens");
        expect(countCall?.body).not.toHaveProperty("generationConfig");
      }),
  );

  it.live(
    "hashes access tokens for the target Cloud Code cache key and reuses cached catalogues",
    () =>
      Effect.gen(function* () {
        const tokenA = "ya29.secret-token-alpha";
        const tokenB = "ya29.secret-token-beta";
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const keyA = cloudCodeCacheKey(origin, tokenA);
        const expectedDigestA = NodeCrypto.createHash("sha256").update(tokenA).digest("hex");
        expect(keyA).toBe(`${origin}\0${expectedDigestA}`);
        expect(keyA).not.toContain(tokenA);
        expect(cloudCodeCacheKey(origin, tokenB)).not.toBe(keyA);

        let activeToken = tokenA;
        const calls: Array<{ url: string; auth: string | null }> = [];
        const providerTarget = {
          source: "provider",
          instanceId: ProviderInstanceId.make("other_ag"),
          model: "gemini-4-neon",
        } as const;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const relay = yield* makeAntigravityRelay(
              { planner, executor: providerTarget },
              {
                resolveProviderTarget: () =>
                  Effect.succeed({
                    kind: "cloudCode",
                    origin,
                    accessToken: activeToken,
                    model: "gemini-4-neon",
                    userAgent: "antigravity/test",
                    forbiddenMarkers: [],
                  }),
              },
            ).pipe(
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
                const urlString = String(url);
                calls.push({
                  url: urlString,
                  auth: new Headers(init?.headers).get("authorization"),
                });
                if (urlString.endsWith(":loadCodeAssist")) {
                  return Response.json({ cloudaicompanionProject: "cached-project" });
                }
                if (urlString.endsWith(":fetchAvailableModels"))
                  return Response.json(officialModels);
                return sse({
                  response: {
                    candidates: [
                      { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
                    ],
                  },
                });
              }),
            );
            yield* Effect.promise(async () => {
              await post(relay.cloudEndpoint, "/v1internal:fetchAvailableModels", {});
              for (let attempt = 0; attempt < 2; attempt++) {
                const res = await post(
                  relay.cloudEndpoint,
                  "/v1internal:streamGenerateContent?alt=sse",
                  request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
                );
                expect(res.status).toBe(200);
                await res.text();
              }
              activeToken = tokenB;
              const rotated = await post(
                relay.cloudEndpoint,
                "/v1internal:streamGenerateContent?alt=sse",
                request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
              );
              expect(rotated.status).toBe(200);
              await rotated.text();
            });
          }),
        );
        const tokenALookups = calls.filter(
          (entry) =>
            entry.auth === `Bearer ${tokenA}` && entry.url.endsWith(":fetchAvailableModels"),
        );
        const tokenBLookups = calls.filter(
          (entry) =>
            entry.auth === `Bearer ${tokenB}` && entry.url.endsWith(":fetchAvailableModels"),
        );
        expect(tokenALookups).toHaveLength(1);
        expect(tokenBLookups).toHaveLength(1);
      }),
  );

  it.live("logs a sanitized warning on 502 without leaking tokens, headers, or bodies", () =>
    Effect.gen(function* () {
      const warnLogged = yield* Deferred.make<void>();
      const logged: Array<{ readonly logLevel: string; readonly message: unknown }> = [];
      const captureLogger = Logger.make(({ logLevel, message }) => {
        logged.push({ logLevel, message });
        if (logLevel === "Warn") {
          Deferred.doneUnsafe(warnLogged, Exit.void);
        }
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeAntigravityRelay({ planner, executor: externalExecutor }).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, async (url) => {
              const urlString = String(url);
              if (urlString.endsWith(":fetchAvailableModels")) return Response.json(officialModels);
              throw new Error(
                "Upstream failed with Bearer super-secret-token and sk-secret1234567890 at https://models.example/v1?key=api-secret-key",
              );
            }),
          );
          yield* Effect.promise(async () => {
            await post(relay.cloudEndpoint, "/v1internal:fetchAvailableModels", {});
            const res = await post(
              relay.cloudEndpoint,
              "/v1internal:streamGenerateContent?alt=sse",
              request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
            );
            expect(res.status).toBe(502);
            expect(await res.json()).toEqual({
              error: {
                code: 502,
                message: "Antigravity relay could not complete the upstream request.",
              },
            });
          });
          yield* Deferred.await(warnLogged);
        }),
      ).pipe(Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false })));

      const serialized = JSON.stringify(logged);
      expect(logged.some((entry) => entry.logLevel === "Warn")).toBe(true);
      expect(serialized).toContain("Antigravity relay could not complete the upstream request.");
      expect(serialized).toContain('"route":"stream"');
      expect(serialized).not.toContain("super-secret-token");
      expect(serialized).not.toContain("sk-secret1234567890");
      expect(serialized).not.toContain("api-secret-key");
      expect(serialized).not.toContain(googleKey);
      expect(serialized).not.toContain("external-key");
    }),
  );

  it.live(
    "estimates countTokens locally and reports backend-specific 502 on non-SSE Anthropic/Codex streams",
    () =>
      Effect.gen(function* () {
        const providerTarget = {
          source: "provider",
          instanceId: ProviderInstanceId.make("sse_dispatch_check"),
          model: "test-model",
        } as const;
        const cases: ReadonlyArray<{
          readonly backend: ResolvedProviderBackend;
          readonly expectedError: string;
        }> = [
          {
            backend: {
              kind: "anthropic",
              baseUrl: "https://claude-gw.example",
              authToken: "token",
              model: "claude-sonnet-4-6",
              forbiddenMarkers: [],
            },
            expectedError: "Expected an Anthropic event stream.",
          },
          {
            backend: {
              kind: "codexChatGpt",
              baseUrl: "https://chatgpt.com/backend-api/codex",
              accessToken: "token",
              model: "gpt-5.4",
              forbiddenMarkers: [],
            },
            expectedError: "Expected a Codex event stream.",
          },
        ];

        for (const { backend, expectedError } of cases) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const upstreamUrls: Array<string> = [];
              const relay = yield* makeAntigravityRelay(
                { planner, executor: providerTarget },
                { resolveProviderTarget: () => Effect.succeed(backend) },
              ).pipe(
                Effect.provide(FetchHttpClient.layer),
                Effect.provideService(FetchHttpClient.Fetch, async (url) => {
                  const urlString = String(url);
                  upstreamUrls.push(urlString);
                  if (urlString.endsWith(":fetchAvailableModels"))
                    return Response.json(officialModels);
                  return Response.json({ not: "sse" });
                }),
              );
              yield* Effect.promise(async () => {
                await post(relay.cloudEndpoint, "/v1internal:fetchAvailableModels", {});
                const countRes = await post(
                  relay.cloudEndpoint,
                  "/v1internal:countTokens",
                  request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
                );
                expect(countRes.status).toBe(200);
                expect(await countRes.json()).toMatchObject({ totalTokens: expect.any(Number) });
                expect(upstreamUrls).toHaveLength(1);

                const streamRes = await post(
                  relay.cloudEndpoint,
                  "/v1internal:streamGenerateContent?alt=sse",
                  request(ANTIGRAVITY_RELAY_EXECUTOR_MODEL_ID),
                );
                expect(streamRes.status).toBe(502);
                expect(await streamRes.json()).toEqual({
                  error: { code: 502, message: expectedError },
                });
              });
            }),
          );
        }
      }),
  );
});
