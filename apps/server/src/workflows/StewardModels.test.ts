import { assert, describe, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";

import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import { ANTIGRAVITY_RELAY_PLANNER_MODEL_ID } from "../provider/antigravityExternal/RelayCatalogue.ts";
import { selectStewardModel } from "./StewardModels.ts";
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
