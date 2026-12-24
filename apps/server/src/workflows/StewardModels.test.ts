import { assert, describe, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";

import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import { ANTIGRAVITY_RELAY_PLANNER_MODEL_ID } from "../provider/antigravityExternal/RelayCatalogue.ts";
import {
  classifyStewardProviderFailure,
  selectStewardModel,
  selectStewardRelay,
} from "./StewardModels.ts";
import type { AgentModel } from "./WorkflowAgents.ts";

const CHECKED_AT = "2026-12-12T00:00:00.000Z";

function makeModel(
  slug: string,
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel {
  return {
    slug,
    name: overrides.name ?? slug,
    isCustom: false,
    capabilities: null,
    ...overrides,
  };
}

function makeProvider(
  instanceId: string,
  driver: string,
  models: ReadonlyArray<ServerProviderModel>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [...models],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const BUNDLED_CLAUDE_MODELS = BUNDLED_CLAUDE_MODEL_CATALOG.models.map((entry) => entry.model);

function claudeProvider(
  instanceId = "claude-a",
  models: ReadonlyArray<ServerProviderModel> = BUNDLED_CLAUDE_MODELS,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return makeProvider(instanceId, "claudeAgent", models, overrides);
}

function codexProvider(
  instanceId = "codex-a",
  models: ReadonlyArray<ServerProviderModel> = [
    makeModel("gpt-6.3-astra", { isDefault: true }),
    makeModel("gpt-5.4"),
    makeModel("openai.gpt-6-astra"),
  ],
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return makeProvider(instanceId, "codex", models, overrides);
}

describe("selectStewardModel", () => {
  describe("real Claude resolver, aliases, and cross-instance/adapter identity", () => {
    it("resolves opus-5.5 and Claude decorations via the real Claude catalog resolver and blocks cross-instance escape", () => {
      const providers = [
        claudeProvider("claude-a"),
        claudeProvider("claude-b", [makeModel("claude-opus-5-5"), makeModel("claude-sonnet-5-5")]),
        makeProvider("opencode-a", "opencode", [
          makeModel("anthropic/claude-opus-5-5"),
          makeModel("openrouter/anthropic/claude-opus-5.5"),
        ]),
        makeProvider("kiro-a", "kiro", [
          makeModel("default", { aliases: ["claude-opus-5.5"], isDefault: true }),
        ]),
        makeProvider("cursor-a", "cursor", [
          makeModel("claude-opus-5.5"),
          makeModel("claude-opus-4-6"),
        ]),
        makeProvider("fx-a", "fx", [makeModel("anthropic:claude-opus-5-5")]),
        codexProvider("codex-a"),
      ];

      const writerPick = selectStewardModel({
        providers,
        requested: {
          instanceId: "claude-a",
          model: "opus-5.5",
          options: [{ id: "effort", value: "high" }],
        },
        fallback: undefined,
        candidates: [],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(writerPick, {
        kind: "selected",
        model: {
          instanceId: "claude-a",
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        },
        identity: "claude-opus-5-5",
        degraded: false,
      });

      const decoratedPick = selectStewardModel({
        providers,
        requested: { instanceId: "claude-b", model: "us.anthropic.claude-opus-5-5-v1:0" },
        fallback: undefined,
        candidates: [],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.strictEqual(decoratedPick.kind, "selected");
      if (decoratedPick.kind === "selected") {
        assert.strictEqual(decoratedPick.identity, "claude-opus-5-5");
        assert.strictEqual(decoratedPick.model.model, "claude-opus-5-5");
      }

      const escapeAudit = selectStewardModel({
        providers,
        requested: { instanceId: "claude-b", model: "opus-5.5" },
        fallback: undefined,
        candidates: [
          { instanceId: "claude-a", model: "claude-opus-5-5[1m]" },
          { instanceId: "opencode-a", model: "anthropic/claude-opus-5-5" },
          { instanceId: "opencode-a", model: "openrouter/anthropic/claude-opus-5.5" },
          { instanceId: "kiro-a", model: "default" },
          { instanceId: "cursor-a", model: "claude-opus-5.5" },
          { instanceId: "fx-a", model: "anthropic:claude-opus-5-5" },
        ],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.strictEqual(escapeAudit.kind, "consent");

      const cursorAliasAudit = selectStewardModel({
        providers,
        requested: { instanceId: "cursor-a", model: "opus-4.6-thinking" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-a", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-4-6-20251117"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(cursorAliasAudit, {
        kind: "selected",
        model: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        identity: "gpt-6.3-astra",
        degraded: false,
      });
    });

    it("prefers the provider's actual catalog aliases and rejects models absent from the active catalog", () => {
      const outdatedClaude = claudeProvider("claude-old", [makeModel("claude-sonnet-5-5")]);
      const newerClaude = claudeProvider("claude-next", [
        makeModel("claude-opus-6-0", { aliases: ["opus", "opus-6.0"] }),
        makeModel("claude-opus-5-5", { aliases: ["opus-5.5"] }),
      ]);

      const rejected = selectStewardModel({
        providers: [outdatedClaude],
        requested: { instanceId: "claude-old", model: "opus-5.5" },
        fallback: undefined,
        candidates: [],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.strictEqual(rejected.kind, "unavailable");

      const newerOpus = selectStewardModel({
        providers: [newerClaude],
        requested: { instanceId: "claude-next", model: "opus" },
        fallback: undefined,
        candidates: [],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(newerOpus, {
        kind: "selected",
        model: { instanceId: "claude-next", model: "claude-opus-6-0" },
        identity: "claude-opus-6-0",
        degraded: false,
      });
    });

    it("normalizes Codex, Antigravity, and colon-tagged local models across instances", () => {
      const providers = [
        codexProvider("codex-a", [makeModel("gpt-5.4"), makeModel("openai.gpt-6.3-astra")]),
        makeProvider("opencode-a", "opencode", [
          makeModel("openai/gpt-5.4"),
          makeModel("google/gemini-3.8-flash"),
          makeModel("ollama/qwen3:32b"),
          makeModel("ollama/qwen3:8b"),
        ]),
        makeProvider("agy-a", "antigravity", [
          makeModel("gemini-3.8-flash-high", {
            isDefault: true,
            aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          }),
          makeModel("gemini-3.8-flash-low"),
        ]),
      ];

      const codexEscape = selectStewardModel({
        providers,
        requested: { instanceId: "codex-a", model: "gpt-5-codex" },
        fallback: undefined,
        candidates: [{ instanceId: "opencode-a", model: "openai/gpt-5.4" }],
        writers: ["5.4"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.strictEqual(codexEscape.kind, "consent");

      const agyDefault = selectStewardModel({
        providers,
        requested: { instanceId: "agy-a", model: ANTIGRAVITY_DEFAULT_MODEL },
        fallback: undefined,
        candidates: [],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(agyDefault, {
        kind: "selected",
        model: { instanceId: "agy-a", model: "gemini-3.8-flash-high" },
        identity: "gemini-3.8-flash",
        degraded: false,
      });

      const agyEscape = selectStewardModel({
        providers,
        requested: { instanceId: "agy-a", model: "gemini-3.8-flash-low" },
        fallback: undefined,
        candidates: [{ instanceId: "opencode-a", model: "google/gemini-3.8-flash" }],
        writers: ["gemini-3.8-flash"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.strictEqual(agyEscape.kind, "consent");

      const distinctOllamaTags = selectStewardModel({
        providers,
        requested: { instanceId: "opencode-a", model: "ollama/qwen3:8b" },
        fallback: undefined,
        candidates: [],
        writers: ["qwen3:32b"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(distinctOllamaTags, {
        kind: "selected",
        model: { instanceId: "opencode-a", model: "ollama/qwen3:8b" },
        identity: "qwen3:8b",
        degraded: false,
      });
    });

    it("rejects unconfirmed sentinels, opaque relay models, custom family aliases, and unavailable sub-providers", () => {
      const providers = [
        claudeProvider("claude-custom", [makeModel("opus", { isCustom: true })]),
        makeProvider("cursor-a", "cursor", [makeModel("auto"), makeModel("default")]),
        makeProvider("pi-a", "pi", [makeModel("default", { isDefault: true })]),
        makeProvider("kiro-auto", "kiro", [
          makeModel("default", { aliases: ["auto"], isDefault: true }),
        ]),
        makeProvider("muse-a", "muse", [makeModel("default", { isDefault: true })]),
        makeProvider("zcode-a", "zcode", [makeModel("default", { isDefault: true })]),
        makeProvider("agy-relay", "antigravity", [
          makeModel(ANTIGRAVITY_RELAY_PLANNER_MODEL_ID, {
            isDefault: true,
            aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          }),
        ]),
        makeProvider(
          "fx-a",
          "fx",
          [
            makeModel("default", { isDefault: true }),
            makeModel("anthropic:claude-opus-5-5", { subProvider: "Anthropic" }),
          ],
          { subProviders: [{ name: "Anthropic", unavailableReason: "Sign in required" }] },
        ),
        codexProvider("codex-broken", undefined, {
          compatibilityAdvisory: {
            status: "broken",
            message: "Broken CLI",
            recommendedVersion: "2.0.0",
            recommendedRange: ">=2.0.0",
          },
        }),
      ];

      const unconfirmedCandidates: ReadonlyArray<AgentModel> = [
        { instanceId: "claude-custom", model: "opus" },
        { instanceId: "cursor-a", model: "auto" },
        { instanceId: "pi-a", model: "default" },
        { instanceId: "kiro-auto", model: "default" },
        { instanceId: "muse-a", model: "default" },
        { instanceId: "zcode-a", model: "default" },
        { instanceId: "agy-relay", model: ANTIGRAVITY_RELAY_PLANNER_MODEL_ID },
        { instanceId: "agy-relay", model: ANTIGRAVITY_DEFAULT_MODEL },
        { instanceId: "fx-a", model: "default" },
        { instanceId: "fx-a", model: "anthropic:claude-opus-5-5" },
        { instanceId: "codex-broken", model: "gpt-6.3-astra" },
      ];

      const result = selectStewardModel({
        providers,
        requested: undefined,
        fallback: undefined,
        candidates: unconfirmedCandidates,
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.strictEqual(result.kind, "unavailable");

      const unconfirmedWriter = selectStewardModel({
        providers: [codexProvider("codex-ok")],
        requested: { instanceId: "codex-ok", model: "gpt-6.3-astra" },
        fallback: undefined,
        candidates: [],
        writers: ["__default__"],
        failed: [],
        audit: true,
        fast: false,
        consent: true,
      });
      assert.strictEqual(unconfirmedWriter.kind, "unavailable");
    });
  });

  describe("authorized candidate pool and failure recovery", () => {
    it("never pulls unauthorized active models from providers and only uses fallback when requested is undefined", () => {
      const providers = [
        claudeProvider("claude-a"),
        codexProvider("codex-a"),
        makeProvider("agy-a", "antigravity", [makeModel("gemini-4-carbon")]),
      ];

      const respectsAuthorizedPool = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "claude-opus-5-5" },
        fallback: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        candidates: [],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.strictEqual(respectsAuthorizedPool.kind, "consent");

      const usesFallbackWhenRequestedUndefined = selectStewardModel({
        providers,
        requested: undefined,
        fallback: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        candidates: [{ instanceId: "claude-a", model: "claude-opus-5-5" }],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(usesFallbackWhenRequestedUndefined, {
        kind: "selected",
        model: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        identity: "gpt-6.3-astra",
        degraded: false,
      });

      const doesNotUseFallbackWhenRequestedExplicitlyUnavailable = selectStewardModel({
        providers: [
          claudeProvider("claude-off", BUNDLED_CLAUDE_MODELS, { enabled: false }),
          codexProvider("codex-a"),
        ],
        requested: { instanceId: "claude-off", model: "claude-opus-5-5" },
        fallback: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        candidates: [],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.strictEqual(doesNotUseFallbackWhenRequestedExplicitlyUnavailable.kind, "unavailable");
    });

    it("switches failed models to heterogeneous candidates first and stops when all authorized models failed", () => {
      const providers = [
        claudeProvider("claude-a"),
        claudeProvider("claude-b"),
        codexProvider("codex-a"),
      ];

      const preferCrossDriverOnFailure = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "opus-5.5" },
        fallback: undefined,
        candidates: [
          { instanceId: "claude-b", model: "claude-opus-5-5" },
          { instanceId: "claude-a", model: "claude-sonnet-5-5" },
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
        ],
        writers: [],
        failed: ["opus-5.5"],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(preferCrossDriverOnFailure, {
        kind: "selected",
        model: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        identity: "gpt-6.3-astra",
        degraded: false,
      });

      const allFailed = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "opus-5.5" },
        fallback: undefined,
        candidates: [{ instanceId: "claude-b", model: "claude-opus-5-5" }],
        writers: [],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.strictEqual(allFailed.kind, "unavailable");

      const instanceScopedFailurePrefersHeteroThenBackupInstance = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "claude-opus-5-5" },
        fallback: undefined,
        candidates: [{ instanceId: "claude-b", model: "claude-opus-5-5" }],
        writers: [],
        failed: ["claude-a:claude-opus-5-5"],
        audit: false,
        fast: false,
        consent: false,
      });
      assert.deepStrictEqual(instanceScopedFailurePrefersHeteroThenBackupInstance, {
        kind: "selected",
        model: { instanceId: "claude-b", model: "claude-opus-5-5" },
        identity: "claude-opus-5-5",
        degraded: false,
      });
    });
  });

  describe("normal-task default heterogeneity and degraded consent/fast rules", () => {
    it("enforces heterogeneous audit by default on normal tasks even when consent is true", () => {
      const providers = [claudeProvider("claude-a"), codexProvider("codex-a")];

      const normalAudit = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "opus-5.5" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-a", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: false,
        consent: true,
      });
      assert.deepStrictEqual(normalAudit, {
        kind: "selected",
        model: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        identity: "gpt-6.3-astra",
        degraded: false,
      });
    });

    it("requires explicit consent for same-source audit only when no heterogeneous candidate and exactly one real identity remains", () => {
      const providers = [
        claudeProvider("claude-a"),
        codexProvider("codex-off", undefined, { auth: { status: "unauthenticated" } }),
      ];

      const needsConsent = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "opus-5.5" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-off", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.strictEqual(needsConsent.kind, "consent");

      const consented = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "opus-5.5" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-off", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: false,
        consent: true,
      });
      assert.deepStrictEqual(consented, {
        kind: "selected",
        model: { instanceId: "claude-a", model: "claude-opus-5-5" },
        identity: "claude-opus-5-5",
        degraded: true,
      });
    });

    it("refuses same-source consent when multiple real identities remain active and all wrote code, unless fast is explicit", () => {
      const providers = [claudeProvider("claude-a"), codexProvider("codex-a")];

      const multiIdentityBlockedEvenWithConsent = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "claude-opus-5-5" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-a", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5", "gpt-6.3-astra"],
        failed: [],
        audit: true,
        fast: false,
        consent: true,
      });
      assert.strictEqual(multiIdentityBlockedEvenWithConsent.kind, "unavailable");

      const singleRemainingAfterOtherFailedNeedsConsent = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "claude-opus-5-5" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-a", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5", "gpt-6.3-astra"],
        failed: ["gpt-6.3-astra"],
        audit: true,
        fast: false,
        consent: false,
      });
      assert.strictEqual(singleRemainingAfterOtherFailedNeedsConsent.kind, "consent");

      const explicitFastDegrades = selectStewardModel({
        providers,
        requested: { instanceId: "claude-a", model: "opus-5.5" },
        fallback: undefined,
        candidates: [{ instanceId: "codex-a", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5", "gpt-6.3-astra"],
        failed: [],
        audit: true,
        fast: true,
        consent: false,
      });
      assert.deepStrictEqual(explicitFastDegrades, {
        kind: "selected",
        model: { instanceId: "claude-a", model: "claude-opus-5-5" },
        identity: "claude-opus-5-5",
        degraded: true,
      });

      const explicitFastHeterogeneousStaysUndegraded = selectStewardModel({
        providers,
        requested: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        fallback: undefined,
        candidates: [],
        writers: ["claude-opus-5-5"],
        failed: [],
        audit: true,
        fast: true,
        consent: false,
      });
      assert.deepStrictEqual(explicitFastHeterogeneousStaysUndegraded, {
        kind: "selected",
        model: { instanceId: "codex-a", model: "gpt-6.3-astra" },
        identity: "gpt-6.3-astra",
        degraded: false,
      });
    });
  });
});

describe("classifyStewardProviderFailure", () => {
  const classifyMessage = (message: string) =>
    classifyStewardProviderFailure({ class: "provider_error", code: null, message });

  it("uses structured limits and status codes and excludes permission and validation failures", () => {
    const failure = { class: "provider_error", code: "503", message: "Request rejected" } as const;
    assert.strictEqual(classifyStewardProviderFailure(failure), "unavailable");
    assert.strictEqual(classifyStewardProviderFailure({ ...failure, code: "429" }), "quota");
    assert.strictEqual(
      classifyStewardProviderFailure({ ...failure, class: "usage_limit", code: null }),
      "quota",
    );
    for (const category of ["permission_error", "validation_error"] as const) {
      assert.isUndefined(
        classifyStewardProviderFailure({
          ...failure,
          class: category,
          message: "Service unavailable",
        }),
      );
    }
    assert.isUndefined(
      classifyStewardProviderFailure({ ...failure, code: "403", message: "HTTP 503" }),
    );
  });

  it("classifies explicit quota, usage-limit, rate-limit, and credit exhaustion failures", () => {
    const quotaReasons = [
      "You've hit your usage limit. Try again Sep 14 at 7:20 PM.",
      "You’ve hit your usage limit. Try again at Nov 11th, 2033 3:37 PM.",
      "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
      "The provider rate-limited the request and the retry timed out.\nHTTP 429 Too Many Requests",
      "You have reached your Antigravity quota for this period.",
      "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED",
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
      "Claude usage limit reached. Send the message again once the limit resets.",
      "Claude API rate limit reached. Try again later.",
      "Claude API rate limit.",
      'API Error: 503 [gateway] [429]: {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}} (reset after 12m)',
      "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 5m)",
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
      "insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
      "Monthly spend limit exceeded",
      "Your organization has exceeded its monthly spending limit.",
      "Weekly limit reached",
      "HTTP status: 429",
      "HTTP 402 Payment Required",
      "usageLimitExceeded",
      "当前模型额度已耗尽，请稍后重试",
      "已达到使用限额",
      "超出配额限制",
      "请求触发限流",
    ];

    for (const reason of quotaReasons) {
      assert.strictEqual(classifyMessage(reason), "quota", reason);
    }
  });

  it("classifies explicit temporary unavailability, overload, capacity, and upstream server faults", () => {
    const unavailableReasons = [
      "Claude API is overloaded (529). Try again shortly.",
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      "Claude API server error.",
      'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
      "Selected model is at capacity. Please try a different model.",
      "The server had an error while processing your request.",
      "httpConnectionFailed: httpStatusCode: 503",
      "responseStreamDisconnected: httpStatusCode: 529",
      "Error 503, Message: The service is currently unavailable., Status: UNAVAILABLE",
      "Error 500, Message: Internal error encountered., Status: INTERNAL",
      "No capacity available for model gemini-4-neon",
      "model overloaded",
      "HTTP 502 Bad Gateway",
      "HTTP/1.1 503 Service Unavailable",
      "503 Service Temporarily Unavailable",
      "HTTP status=503",
      "This model is currently overloaded with other requests.",
      "Overloaded",
      "504 Gateway Timeout",
      "HTTP 500 Internal Server Error",
      "Upstream service is temporarily unavailable. Please retry later.",
      "Provider is down for maintenance.",
      "模型服务暂时不可用，请稍后重试",
      "上游服务过载",
      "服务端内部故障",
      "服务器容量不足",
    ];

    for (const reason of unavailableReasons) {
      assert.strictEqual(classifyMessage(reason), "unavailable", reason);
    }
  });

  it("stays conservative on receipts, workspace checks, user stops, auth, timeouts, tools, tests, network, and command numbers", () => {
    const nonRelayReasons = [
      "",
      "   ",
      "failed",
      "Provider turn failed.",
      "Antigravity stopped this turn because of an error.",
      "Run preparation failed.",
      "the agent did not return a result: its turn ended with none accepted",
      "the agent's result did not fit: Expected property 'quota' to be a number (got 503)",
      "未返回结果，缺回执",
      "Refusing an unverified workspace",
      "Termination unconfirmed. Workspace quarantined.",
      "Workspace already in use",
      "Launch outcome unknown: HTTP 503 Service Unavailable",
      "Steward control superseded turn",
      "工作区未核验",
      "stopped",
      "cancelled",
      "interrupted",
      "Its workflow run was cancelled",
      "the agent's turn was stopped: HTTP 429 Too Many Requests",
      "Request aborted by user",
      "用户主动停止",
      "it was not done after 15m",
      "Request timed out after 30s",
      "Turn timed out",
      "Antigravity timed out waiting for a response from the server. Retry this turn.",
      "ETIMEDOUT",
      "TimeoutException",
      "stream idle timeout",
      "HTTP 408 Request Timeout",
      "执行超时",
      "Gateway timeout while running local script",
      "There was a network issue connecting to Antigravity. Retry this turn.",
      "fetch failed: ECONNRESET",
      "connect ECONNREFUSED 127.0.0.1:503",
      "socket hang up",
      "DNS lookup failed (ENOTFOUND)",
      "stream disconnected before completion",
      "The provider event stream closed unexpectedly.",
      "HTTP 401 Unauthorized",
      "HTTP 403 Forbidden",
      'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      "403 Forbidden: service unavailable for your organization",
      "HTTP 401 Unauthorized: API key invalid, cannot check quota",
      "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
      "Verify your Google account, then retry this turn.",
      "PERMISSION_DENIED: model unavailable for your account",
      "Claude API authentication failed.",
      "鉴权失败，请重新登录",
      "Command exited with code 429",
      "Command exited with status 503",
      "Command `curl http://localhost:503/health` failed",
      "at runTurn (apps/server/src/workflows/workflowAgent.ts:529:14)",
      "PR #429 merge conflict",
      "503ms elapsed",
      "500 errors found by tsc",
      "PID 504 killed",
      "The provider process exited with code 1. Check the server logs for the provider's output, then retry the turn.",
      "Killed: out of memory.",
      "FAIL src/rateLimit.test.ts > returns HTTP 429 Too Many Requests",
      "AssertionError: expected status 503 Service Unavailable to equal 200",
      "vitest failed: 503 tests passed, 1 failed",
      "MCP server context7 returned HTTP 503 Service Unavailable",
      "Tool execution failed: HTTP 429 Too Many Requests from GitHub API",
      "EAGAIN: resource temporarily unavailable. Try again.",
      "Claude's auto mode is unavailable here",
      "Model 'claude-opus-5-5' on 'claude-a' is unavailable or has an unconfirmed identity.",
      "This thread's request is too large for the provider (HTTP 413)",
      "HTTP 404 Not Found: model does not exist",
      "HTTP 400 Bad Request: invalid_request_error",
      "The model reached its output limit.",
      "context_length_exceeded: maximum context length is 200000 tokens",
      "Failed to parse quota.json",
      "TypeError: Cannot read properties of undefined (reading 'quota')",
      "SyntaxError: Unexpected token at line 503",
    ];

    for (const reason of nonRelayReasons) {
      assert.strictEqual(classifyMessage(reason), undefined, reason);
    }
  });
});

describe("selectStewardRelay", () => {
  it("selects only from explicitly authorized active confirmed candidates and preserves options", () => {
    const providers = [
      claudeProvider("claude-a"),
      codexProvider("codex-a"),
      claudeProvider("claude-off", BUNDLED_CLAUDE_MODELS, { enabled: false }),
      makeProvider("cursor-a", "cursor", [makeModel("auto")]),
      makeProvider("agy-relay", "antigravity", [
        makeModel(ANTIGRAVITY_RELAY_PLANNER_MODEL_ID, {
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
        }),
      ]),
    ];

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [],
        writers: [],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      undefined,
    );

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-off", model: "claude-opus-5-5" },
          { instanceId: "cursor-a", model: "auto" },
          { instanceId: "agy-relay", model: ANTIGRAVITY_DEFAULT_MODEL },
        ],
        writers: [],
        failed: [],
        audit: false,
        fast: false,
      }),
      undefined,
    );

    const resolved = selectStewardRelay({
      providers,
      candidates: [
        { instanceId: "claude-off", model: "claude-opus-5-5" },
        {
          instanceId: "claude-a",
          model: "opus-5.5",
          options: [{ id: "effort", value: "xhigh" }],
        },
      ],
      writers: [],
      failed: [],
      audit: false,
      fast: false,
    });
    assert.deepStrictEqual(resolved, {
      instanceId: "claude-a",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "xhigh" }],
    });
  });

  it("excludes failed real identities and aliases across instances, adapters, and live provider aliases", () => {
    const providers = [
      claudeProvider("claude-a"),
      claudeProvider("claude-b", [makeModel("claude-opus-5-5"), makeModel("claude-sonnet-5-5")]),
      claudeProvider("claude-next", [
        makeModel("claude-opus-6-0", { aliases: ["opus", "opus-6.0"] }),
        makeModel("claude-sonnet-5-5"),
      ]),
      makeProvider("opencode-a", "opencode", [
        makeModel("anthropic/claude-opus-5-5"),
        makeModel("openrouter/anthropic/claude-opus-5.5"),
        makeModel("openai/gpt-5.4"),
      ]),
      makeProvider("kiro-a", "kiro", [
        makeModel("default", { aliases: ["claude-opus-5.5"], isDefault: true }),
      ]),
      makeProvider("cursor-a", "cursor", [
        makeModel("claude-opus-5.5"),
        makeModel("claude-opus-4-6"),
      ]),
      makeProvider("fx-a", "fx", [makeModel("anthropic:claude-opus-5-5")]),
      makeProvider("agy-a", "antigravity", [
        makeModel("gemini-3.8-flash-high", {
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
        }),
        makeModel("gemini-3.8-flash-low"),
      ]),
      codexProvider("codex-a"),
    ];

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: "opus-5.5" },
          { instanceId: "claude-b", model: "claude-opus-5-5[1m]" },
          { instanceId: "claude-b", model: "us.anthropic.claude-opus-5-5-v1:0" },
          { instanceId: "opencode-a", model: "anthropic/claude-opus-5-5" },
          { instanceId: "opencode-a", model: "openrouter/anthropic/claude-opus-5.5" },
          { instanceId: "kiro-a", model: "default" },
          { instanceId: "cursor-a", model: "claude-opus-5.5" },
          { instanceId: "fx-a", model: "anthropic:claude-opus-5-5" },
        ],
        writers: [],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      undefined,
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-next", model: "claude-opus-6-0" },
          { instanceId: "opencode-a", model: "openai/gpt-5.4" },
          { instanceId: "cursor-a", model: "claude-opus-4-6" },
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
        ],
        writers: [],
        failed: ["opus-6.0[1m]", "gpt-5-codex", "opus-4.6-thinking"],
        audit: false,
        fast: false,
      }),
      { instanceId: "codex-a", model: "gpt-6.3-astra" },
    );

    const bundledOpus = BUNDLED_CLAUDE_MODELS.find((model) => model.aliases?.includes("opus"));
    assert.isDefined(bundledOpus);
    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: bundledOpus.slug },
          { instanceId: "claude-next", model: "claude-opus-6-0" },
        ],
        writers: [],
        failed: ["opus"],
        audit: false,
        fast: false,
      }),
      undefined,
    );

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [{ instanceId: "agy-a", model: "gemini-3.8-flash-low" }],
        writers: [],
        failed: ["agy-a:gemini-3.8-flash-high"],
        audit: false,
        fast: false,
      }),
      undefined,
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: "claude-sonnet-5-5" },
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
        ],
        writers: [],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      { instanceId: "codex-a", model: "gpt-6.3-astra" },
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: "opus-5.5" },
          { instanceId: "claude-b", model: "claude-opus-5-5" },
        ],
        writers: [],
        failed: ["claude-a:opus-5.5"],
        audit: false,
        fast: false,
      }),
      { instanceId: "claude-b", model: "claude-opus-5-5" },
    );
  });

  it("enforces heterogeneous audit and never degrades to same-source audit even in fast mode", () => {
    const providers = [
      claudeProvider("claude-a"),
      claudeProvider("claude-b"),
      codexProvider("codex-a"),
      makeProvider("agy-a", "antigravity", [makeModel("gemini-4-neon")]),
    ];

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: "opus-5.5" },
          { instanceId: "claude-b", model: "claude-opus-5-5" },
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
        ],
        writers: ["claude-opus-5-5"],
        failed: ["gpt-6.3-astra"],
        audit: true,
        fast: false,
      }),
      undefined,
    );

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: "opus-5.5" },
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
        ],
        writers: ["claude-opus-5-5"],
        failed: ["gpt-6.3-astra"],
        audit: true,
        fast: true,
      }),
      undefined,
    );

    assert.strictEqual(
      selectStewardRelay({
        providers,
        candidates: [{ instanceId: "agy-a", model: "gemini-4-neon" }],
        writers: ["__default__"],
        failed: ["gpt-6.3-astra"],
        audit: true,
        fast: true,
      }),
      undefined,
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "claude-a", model: "opus-5.5" },
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
          { instanceId: "agy-a", model: "gemini-4-neon" },
        ],
        writers: ["claude-opus-5-5"],
        failed: ["gpt-6.3-astra"],
        audit: true,
        fast: true,
      }),
      { instanceId: "agy-a", model: "gemini-4-neon" },
    );

    const liveAliasProviders = [
      claudeProvider("claude-next", [makeModel("claude-opus-6-0", { aliases: ["opus-6.0"] })]),
    ];
    assert.strictEqual(
      selectStewardRelay({
        providers: liveAliasProviders,
        candidates: [{ instanceId: "claude-next", model: "claude-opus-6-0" }],
        writers: ["opus-6.0"],
        failed: ["gpt-6.3-astra"],
        audit: true,
        fast: false,
      }),
      undefined,
    );
  });

  it("reserves an independent audit candidate when possible on non-audit steps without blocking the last authorized relay", () => {
    const providers = [
      claudeProvider("claude-a"),
      claudeProvider("claude-b"),
      codexProvider("codex-a"),
      codexProvider("codex-b"),
      makeProvider("agy-a", "antigravity", [makeModel("gemini-4-neon")]),
    ];

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
          { instanceId: "claude-a", model: "claude-sonnet-5-5" },
        ],
        writers: ["claude-opus-5-5", "claude-sonnet-5-5"],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      { instanceId: "claude-a", model: "claude-sonnet-5-5" },
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
          { instanceId: "codex-b", model: "gpt-6.3-astra" },
          { instanceId: "claude-a", model: "claude-sonnet-5-5" },
        ],
        writers: ["claude-opus-5-5", "claude-sonnet-5-5"],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      { instanceId: "claude-a", model: "claude-sonnet-5-5" },
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
          { instanceId: "claude-a", model: "claude-sonnet-5-5" },
        ],
        writers: ["claude-opus-5-5", "claude-sonnet-5-5"],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: true,
      }),
      { instanceId: "codex-a", model: "gpt-6.3-astra" },
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [
          { instanceId: "codex-a", model: "gpt-6.3-astra" },
          { instanceId: "agy-a", model: "gemini-4-neon" },
          { instanceId: "claude-a", model: "claude-sonnet-5-5" },
        ],
        writers: ["claude-opus-5-5", "claude-sonnet-5-5"],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      { instanceId: "codex-a", model: "gpt-6.3-astra" },
    );

    assert.deepStrictEqual(
      selectStewardRelay({
        providers,
        candidates: [{ instanceId: "codex-a", model: "gpt-6.3-astra" }],
        writers: ["claude-opus-5-5"],
        failed: ["claude-opus-5-5"],
        audit: false,
        fast: false,
      }),
      { instanceId: "codex-a", model: "gpt-6.3-astra" },
    );
  });
});
