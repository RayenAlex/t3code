import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerPolicy,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { buildModelPartnerTurnContext } from "./modelPartnerPrompt.ts";
import {
  fallbackPromptTarget,
  fallbackPromptTargetJson,
  modelPartnerUnavailablePolicyNote,
} from "./modelPartnerUnavailablePolicyPrompt.ts";

const fallbackTarget = {
  kind: "model" as const,
  selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-coder-mini" },
};

const partnerWith = (policy?: ModelPartnerPolicy): ThreadModelPartnerBinding => ({
  presetId: ModelPartnerPresetId.make("preset-unavailable"),
  name: "Unavailable policy preset",
  implementer: {
    kind: "model",
    selection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-4-6" },
  },
  reviewer: fallbackTarget,
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
  ...(policy === undefined ? {} : { policy }),
});

describe("modelPartnerUnavailablePolicyNote", () => {
  it("returns empty for an unset policy or the default pause policy", () => {
    expect(modelPartnerUnavailablePolicyNote(partnerWith())).toBe("");
    expect(modelPartnerUnavailablePolicyNote(partnerWith({}))).toBe("");
    expect(modelPartnerUnavailablePolicyNote(partnerWith({ unavailablePolicy: "pause" }))).toBe("");
  });

  it("describes wait and lead policies in one bounded sentence", () => {
    const wait = modelPartnerUnavailablePolicyNote(partnerWith({ unavailablePolicy: "wait" }));
    expect(wait.length).toBeGreaterThan(0);
    expect(wait.length).toBeLessThanOrEqual(230);
    expect(wait.endsWith(".")).toBe(true);
    expect(wait).toContain("schedule_task");
    expect(wait).toContain("reset time");
    expect(wait).toContain("pause and report");

    const lead = modelPartnerUnavailablePolicyNote(partnerWith({ unavailablePolicy: "lead" }));
    expect(lead.length).toBeGreaterThan(0);
    expect(lead.length).toBeLessThanOrEqual(230);
    expect(lead.endsWith(".")).toBe(true);
    expect(lead).toContain("Lead takes over");
    expect(lead).toContain("tells the user");
  });

  it("note omits fallback so fallback target and authorization travel in one non-droppable core rule", () => {
    expect(
      modelPartnerUnavailablePolicyNote(
        partnerWith({ unavailablePolicy: "fallback", fallbackTarget }),
      ),
    ).toBe("");
    const context = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-fb-core"),
        },
        modelPartner: partnerWith({ unavailablePolicy: "fallback", fallbackTarget }),
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
    });
    expect(context.ok).toBe(true);
    if (!context.ok) throw new Error(context.message);
    const targetJson = fallbackPromptTargetJson(fallbackTarget);
    expect(context.text).toContain(`target=${targetJson}`);
    expect(context.text).toContain("implementer fallback per policy allowed");
    const parsed = JSON.parse(targetJson) as Record<string, unknown>;
    expect(parsed).toEqual({ providerInstanceId: "codex", model: "gpt-5.4-coder-mini" });
  });

  it("falls back uniformly to pause rules with no substitute instructions for missing, non-model or oversized targets", () => {
    const badTargets = [
      undefined,
      { kind: "lead" as const },
      {
        kind: "model" as const,
        selection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: `vendor/${"m".repeat(340)}`,
        },
      },
    ];
    for (const badTarget of badTargets) {
      const partner = partnerWith({
        unavailablePolicy: "fallback",
        ...(badTarget === undefined ? {} : { fallbackTarget: badTarget }),
      });
      expect(fallbackPromptTarget(partner)).toBeNull();
      expect(modelPartnerUnavailablePolicyNote(partner)).toBe("");
      const context = buildModelPartnerTurnContext({
        thread: {
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: ThreadId.make("thread-fb-bad"),
          },
          modelPartner: partner,
          interactionMode: "default",
        },
        hasT3Mcp: true,
        isGuestShared: false,
      });
      expect(context.ok).toBe(true);
      if (!context.ok) throw new Error(context.message);
      expect(context.text).not.toContain("On implementer limit/unavailable (fallback)");
      expect(context.text).not.toContain("implementer fallback per policy allowed");
      expect(context.text).toContain("never substitute an unavailable role");
    }
  });

  it("keeps both the complete fallback target and its Override permission under tight focus budget", () => {
    const longModelTarget = {
      kind: "model" as const,
      selection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: `vendor/${"m".repeat(200)}`,
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    };
    const targetJson = fallbackPromptTargetJson(longModelTarget);
    expect(targetJson.length).toBeLessThanOrEqual(300);
    const partner: ThreadModelPartnerBinding = {
      ...partnerWith({ unavailablePolicy: "fallback", fallbackTarget: longModelTarget }),
      focusNote: "专".repeat(240),
    };
    const context = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-fb-tight"),
        },
        modelPartner: partner,
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
    });
    expect(context.ok).toBe(true);
    if (!context.ok) throw new Error(context.message);
    expect(Buffer.byteLength(context.text, "utf8")).toBeLessThanOrEqual(1800);
    // The complete target and Override permission survive tight budgets together.
    expect(context.text).toContain(`target=${targetJson}`);
    expect(context.text).toContain("implementer fallback per policy allowed");
  });

  it("omits the no-substitute remote-unverified warning when a fallback rule is active", () => {
    const partner = partnerWith({ unavailablePolicy: "fallback", fallbackTarget });
    const context = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-fb-unver"),
        },
        modelPartner: partner,
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
      unverifiedRoles: [
        {
          role: "implementer",
          environmentId: EnvironmentId.make("env:remote"),
          selection: fallbackTarget.selection,
          reason: "remote-catalog-unverified",
        },
      ],
    });
    expect(context.ok).toBe(true);
    if (!context.ok) throw new Error(context.message);
    expect(context.text).not.toContain("do not substitute if unavailable");
    expect(context.text).toContain("On implementer limit/unavailable (fallback)");
  });

  it("unavailable implementer under fallback defers to the fallback rule without contradictory do-not-substitute", () => {
    const partner = partnerWith({ unavailablePolicy: "fallback", fallbackTarget });
    const context = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-missing-fb"),
        },
        modelPartner: partner,
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
      unavailableRoles: [
        {
          role: "implementer",
          selection:
            partner.implementer.kind === "model"
              ? partner.implementer.selection
              : fallbackTarget.selection,
          reason: "not-ready",
        },
      ],
    });
    expect(context.ok).toBe(true);
    if (!context.ok) throw new Error(context.message);
    expect(context.text).toContain("delegate to the fallback target in the rule below");
    expect(context.text).toContain("implementer fallback per policy allowed");
    expect(context.text).not.toContain("do not delegate or substitute");
  });

  it("places review notes on the Review rule and rate-limit policy on Override when fallback rule is present", () => {
    const partner = partnerWith({
      unavailablePolicy: "fallback",
      fallbackTarget,
      reviewDimensions: ["code", "visual"],
      maxReviewRounds: 2,
    });
    const context = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-fb-indices"),
        },
        modelPartner: partner,
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
    });
    expect(context.ok).toBe(true);
    if (!context.ok) throw new Error(context.message);
    const lines = context.text.split("\n");
    const fallbackLine = lines.find((line) =>
      line.includes("On implementer limit/unavailable (fallback):"),
    );
    const reviewLine = lines.find((line) => /^\d+\. Review: /.test(line));
    const overrideLine = lines.find((line) => /^\d+\. Override: /.test(line));
    expect(fallbackLine).toBeDefined();
    expect(reviewLine).toBeDefined();
    expect(overrideLine).toBeDefined();
    expect(fallbackLine).not.toContain("review dimensions:");
    expect(fallbackLine).not.toContain("the fix and review caps are server-enforced");
    expect(fallbackLine).not.toContain("Review merged diff;");
    expect(fallbackLine).not.toContain("prototypeReview");
    expect(reviewLine).toContain("review dimensions: code/visual");
    expect(reviewLine).toContain("the fix and review caps are server-enforced");
    expect(reviewLine).toContain("Review merged diff;");
    expect(reviewLine).toContain("prototypeReview");
    expect(reviewLine).not.toContain("After a role model hits a rate limit");
    expect(Buffer.byteLength(context.text, "utf8")).toBeLessThanOrEqual(1_800);

    // With always policy (no smart notes) and no visual prototype note, rateLimitPolicyNote fits and lands on Override.
    const withRateLimitNote = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-fb-rate-limit"),
        },
        modelPartner: {
          ...partnerWith({
            unavailablePolicy: "fallback",
            fallbackTarget,
            reviewDimensions: ["code"],
          }),
          implementationPolicy: "always",
        },
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
    });
    expect(withRateLimitNote.ok).toBe(true);
    if (!withRateLimitNote.ok) throw new Error(withRateLimitNote.message);
    const rateLines = withRateLimitNote.text.split("\n");
    const rateReviewLine = rateLines.find((line) => /^\d+\. Review: /.test(line));
    const rateOverrideLine = rateLines.find((line) => /^\d+\. Override: /.test(line));
    expect(rateReviewLine).not.toContain("After a role model hits a rate limit");
    expect(rateOverrideLine).toContain("After a role model hits a rate limit");
    expect(Buffer.byteLength(withRateLimitNote.text, "utf8")).toBeLessThanOrEqual(1_800);
  });

  it("is appended to the generated turn context within the 1,800-byte budget", () => {
    const partner = partnerWith({ unavailablePolicy: "fallback", fallbackTarget });
    const context = buildModelPartnerTurnContext({
      thread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread-unavailable"),
        },
        modelPartner: partner,
        interactionMode: "default",
      },
      hasT3Mcp: true,
      isGuestShared: false,
    });
    expect(context.ok).toBe(true);
    if (!context.ok) throw new Error(context.message);
    expect(context.text).toContain(modelPartnerUnavailablePolicyNote(partner));
    expect(Buffer.byteLength(context.text, "utf8")).toBeLessThanOrEqual(1800);
  });
});
