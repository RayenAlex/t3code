// @effect-diagnostics globalFetch:off nodeBuiltinImport:off -- Exercise the loopback HTTP and CONNECT listeners.
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, it } from "@effect/vitest";
import { makeAntigravityRelay } from "./AntigravityRelay.ts";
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
  models: {
    "google-executor": {
      model: "MODEL_PLACEHOLDER_M1200",
      maxTokens: 128000,
      maxOutputTokens: 16000,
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
  it.live("denies direct Cloud Code and telemetry tunnels", () =>
    withRelay(externalExecutor, async (endpoint, calls) => {
      for (const path of [
        "daily-cloudcode-pa.googleapis.com:443",
        "telemetry.example.invalid:443",
      ]) {
        const code = await new Promise<number | undefined>((resolve, reject) => {
          const request = NodeHttp.request(new URL(endpoint).origin, { method: "CONNECT", path });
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
              modelExperiments: { experiments: Record<string, { stringValue: string }> };
            }
          >;
        };
        const [plannerId, executorId] = Object.keys(catalogue.models);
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
        expect(await count.json()).toMatchObject({ totalTokens: expect.any(Number) });
        expect(calls).toHaveLength(1);
        const generated = await post(endpoint, "/v1internal:generateContent", request(executorId));
        expect(generated.status).toBe(200);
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
        const blocked = await post(
          endpoint,
          "/v1internal:streamGenerateContent?alt=sse",
          request(executorId!, [
            { role: "model", parts: [{ text: "skip_thought_signature_validator" }] },
          ]),
        );
        expect(blocked.status).toBe(400);
        expect(calls).toHaveLength(3);
      }),
  );
});
