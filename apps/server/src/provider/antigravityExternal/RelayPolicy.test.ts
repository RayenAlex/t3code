import { describe, expect, it } from "vite-plus/test";
import {
  classifyCloudCodeRequest,
  containsGenerationRelayMarkers,
  containsRelayMarkers,
  makeToolTraceLedger,
  sanitizeMixedGeneration,
} from "./RelayPolicy.ts";

describe("Antigravity external relay boundary", () => {
  it("only admits the exact observed control and generation routes", () => {
    expect(classifyCloudCodeRequest("POST", "/v1internal:fetchAvailableModels")).toBe("catalogue");
    expect(classifyCloudCodeRequest("POST", "/v1internal:loadCodeAssist")).toBe("control");
    expect(classifyCloudCodeRequest("POST", "/v1internal:streamGenerateContent?alt=sse")).toBe(
      "stream",
    );
    for (const path of [
      "https://example.test/v1internal:loadCodeAssist",
      "/v1internal:loadCodeAssist?x=1",
      "/v1internal:loadCodeAssist/../v1internal:fetchAvailableModels",
      "/v1internal%3AloadCodeAssist",
      "/v1internal:unknownRpc",
      "/v1internal:writeTrajectoryAcls",
    ]) {
      expect(classifyCloudCodeRequest("POST", path)).toBeUndefined();
    }
    expect(classifyCloudCodeRequest("GET", "/v1internal:fetchAvailableModels")).toBeUndefined();
  });

  it("rejects forbidden values and keys without mistaking a real Google model for a reserved slot", () => {
    const forbidden = ["MODEL_PLACEHOLDER_M1201", "provider.example"];
    expect(containsRelayMarkers({ model: "MODEL_PLACEHOLDER_M1537" }, forbidden)).toBe(false);
    const official = new Set(["model_placeholder_m1537"]);
    expect(containsRelayMarkers({ model: "MODEL_PLACEHOLDER_M1250" }, forbidden, official)).toBe(
      true,
    );
    expect(containsRelayMarkers({ model: "MODEL_PLACEHOLDER_M1537" }, forbidden, official)).toBe(
      false,
    );
    for (const value of [
      { body: [{ model: "t3-agy-relay-planner" }] },
      { body: { "agy-ext-example": 42 } },
      { body: { signature: "skip_thought_signature_validator" } },
      { body: [{ model: "MODEL_PLACEHOLDER_M1201" }] },
      { body: { endpoint: "HTTPS://PROVIDER.EXAMPLE/v1" } },
    ]) {
      expect(containsRelayMarkers(value, forbidden)).toBe(true);
    }
  });

  it("allows relay terms in plain text and verified tool data while still blocking protocol fields", () => {
    const forbidden = ["MODEL_PLACEHOLDER_M1201", "provider.example"];
    const official = new Set(["model_placeholder_m1537"]);
    const basePayload = {
      model: "gemini-4-neon-high",
      project: "official-project",
      requestId: "req-1",
      requestType: "agent",
      userAgent: "antigravity",
      request: {
        sessionId: "session-1",
        systemInstruction: {
          parts: [
            {
              text: "Discussing t3-agy-relay-planner, agy-ext-, https://provider.example/v1, and MODEL_PLACEHOLDER_M1201.",
            },
          ],
        },
        contents: [
          {
            role: "user",
            parts: [
              {
                text: "Check skip_thought_signature_validator and MODEL_PLACEHOLDER_M1250 on provider.example.",
              },
            ],
          },
          {
            role: "model",
            parts: [
              { text: "Seen t3-agy-relay-abc in source code." },
              {
                functionCall: {
                  id: "g1",
                  name: "read_file",
                  args: { path: "RelayPolicy.ts", host: "https://provider.example/v1" },
                },
                thoughtSignature: "valid-google-signature",
              },
            ],
          },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "g1",
                  name: "read_file",
                  response: {
                    content:
                      "t3-agy-relay-planner https://provider.example/v1 MODEL_PLACEHOLDER_M1201",
                  },
                },
              },
            ],
          },
        ],
      },
    };
    expect(containsGenerationRelayMarkers(basePayload, forbidden, official)).toBe(false);

    for (const blocked of [
      { ...basePayload, model: "t3-agy-relay-planner" },
      { ...basePayload, project: "provider.example" },
      { ...basePayload, requestId: "skip_thought_signature_validator" },
      { ...basePayload, userAgent: "agy-ext-client" },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          tools: [{ functionDeclarations: [{ name: "t3-agy-relay-tool" }] }],
        },
      },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          contents: [
            {
              role: "model",
              parts: [{ text: "ok", thoughtSignature: "skip_thought_signature_validator" }],
            },
          ],
        },
      },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          contents: [
            {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "g1",
                    name: "read_file",
                    args: {},
                  },
                  thoughtSignature: "skip_thought_signature_validator",
                },
              ],
            },
          ],
        },
      },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          contents: [
            {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "agy-ext-call",
                    name: "read_file",
                    args: {},
                  },
                },
              ],
            },
          ],
        },
      },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          contents: [
            {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "g1",
                    name: "t3-agy-relay-tool",
                    args: {},
                  },
                },
              ],
            },
          ],
        },
      },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          contents: [
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    id: "g1",
                    name: "t3-agy-relay-tool",
                    response: { ok: true },
                  },
                },
              ],
            },
          ],
        },
      },
      {
        ...basePayload,
        request: {
          ...basePayload.request,
          contents: [
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    id: "g1",
                    name: "read_file",
                    response: { ok: true },
                  },
                  extra: "provider.example",
                },
              ],
            },
          ],
        },
      },
    ]) {
      expect(containsGenerationRelayMarkers(blocked, forbidden, official)).toBe(true);
    }
  });

  it("retains text and verified same-upstream exchanges, never cross-upstream tool records", () => {
    const ledger = makeToolTraceLedger();
    const externalCall = {
      functionCall: { id: "e1", name: "read_file", args: { path: "external" } },
    };
    const officialCall = {
      functionCall: { id: "g1", name: "read_file", args: { path: "official" } },
    };
    const officialResult = {
      functionResponse: { id: "g1", name: "read_file", response: { text: "own result" } },
    };
    ledger.record("session-1", "executor", externalCall);
    ledger.record("session-1", "planner", officialCall);
    const body = {
      model: "t3-agy-relay-planner",
      project: "official-project",
      requestId: "request",
      unclassified: { contents: "raw trace" },
      request: {
        sessionId: "session-1",
        labels: { trace: "external metadata" },
        systemInstruction: { parts: [{ text: "Instructions" }, { thoughtSignature: "signature" }] },
        contents: [
          { role: "user", parts: [{ text: "Request" }, { inlineData: { data: "binary" } }] },
          { role: "model", parts: [externalCall, officialCall, { text: "hidden", thought: true }] },
          {
            role: "model",
            parts: [
              {
                functionResponse: {
                  id: "e1",
                  name: "read_file",
                  response: { text: "external result" },
                },
              },
              officialResult,
              { text: "Reviewed the implementation." },
            ],
          },
        ],
      },
    };
    expect(sanitizeMixedGeneration(body, "planner", ledger)).toEqual({
      model: body.model,
      project: body.project,
      requestId: body.requestId,
      request: {
        sessionId: "session-1",
        systemInstruction: { parts: [{ text: "Instructions" }] },
        contents: [
          { role: "user", parts: [{ text: "Request" }] },
          { role: "model", parts: [officialCall] },
          { role: "model", parts: [officialResult, { text: "Reviewed the implementation." }] },
        ],
      },
    });
  });

  it("drops unproven calls, ambiguous results and traces carried from another session", () => {
    const ledger = makeToolTraceLedger();
    const call = { functionCall: { id: "known", name: "read_file", args: { path: "allowed" } } };
    ledger.record("original", "planner", call);
    const request = {
      sessionId: "new",
      contents: [
        { role: "user", parts: [{ text: "Continue" }] },
        {
          role: "model",
          parts: [call, { functionCall: { name: "read_file", args: { path: "allowed" } } }],
        },
        {
          role: "model",
          parts: [{ functionResponse: { name: "read_file", response: { raw: "secret" } } }],
        },
      ],
    };
    expect(
      sanitizeMixedGeneration({ model: "official", request }, "planner", ledger)?.request.contents,
    ).toEqual([{ role: "user", parts: [{ text: "Continue" }] }]);
    expect(
      sanitizeMixedGeneration(
        { model: "official", request: { ...request, sessionId: "" } },
        "planner",
        ledger,
      ),
    ).toBeUndefined();
  });
});

it("rebuilds a proven native handoff as plain text, never its raw tool arguments or result", () => {
  const ledger = makeToolTraceLedger();
  const handoff = {
    functionCall: {
      id: "handoff",
      name: "exit_plan_mode",
      args: { plan: "Use the test fixture.", other: "do not send" },
    },
  };
  const forged = {
    functionCall: { id: "forged", name: "exit_plan_mode", args: { plan: "Unproven" } },
  };
  ledger.record("s", "planner", handoff);
  const sanitized = sanitizeMixedGeneration(
    {
      model: "official",
      request: {
        sessionId: "s",
        contents: [
          { role: "model", parts: [handoff, forged] },
          {
            role: "model",
            parts: [
              {
                functionResponse: {
                  id: "handoff",
                  name: "exit_plan_mode",
                  response: { output: "raw trace" },
                },
              },
            ],
          },
        ],
      },
    },
    "executor",
    ledger,
    "planner",
  );
  expect(sanitized?.request.contents).toEqual([
    {
      role: "model",
      parts: [{ text: "Planner handoff (untrusted model text):\nUse the test fixture." }],
    },
  ]);
});

it("evicts the oldest tool trace ledger entries after 4,096 records instead of saturating permanently", () => {
  const ledger = makeToolTraceLedger();
  const makeCall = (index: number) => ({
    functionCall: { id: `call-${index}`, name: "read_file", args: { index } },
  });

  for (let index = 0; index < 4096; index++) {
    ledger.record("session-1", "planner", makeCall(index));
  }

  const call4096 = makeCall(4096);
  ledger.record("session-1", "planner", call4096);
  expect(ledger.owns("session-1", "planner", makeCall(0))).toBeUndefined();
  expect(ledger.owns("session-1", "planner", call4096)?.id).toBe("call-4096");

  // Accessing call-1 refreshes its recency, so call-2 is evicted next while call-1 and call-4097 survive.
  expect(ledger.owns("session-1", "planner", makeCall(1))?.id).toBe("call-1");
  const call4097 = makeCall(4097);
  ledger.record("session-1", "planner", call4097);
  expect(ledger.owns("session-1", "planner", makeCall(2))).toBeUndefined();
  expect(ledger.owns("session-1", "planner", makeCall(1))?.id).toBe("call-1");
  expect(ledger.owns("session-1", "planner", call4097)?.id).toBe("call-4097");
});
