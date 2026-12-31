import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import {
  OrchestratorMcpPartnerTaskInput,
  OrchestratorMcpPartnerTaskResult,
} from "./orchestratorMcp.ts";
import {
  isKnownOrchestrationV2EventType,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
  OrchestrationV2SubagentJson,
} from "./orchestrationV2.ts";
import {
  DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY,
  DEFAULT_MODEL_PARTNER_PLANNER,
  isModelPartnerEligibleThread,
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerFindingId,
  ModelPartnerFindingItem,
  ModelPartnerFindingRelation,
  ModelPartnerImplementationPolicy,
  ModelPartnerPreset,
  RECOMMENDED_MODEL_PARTNER_POLICY,
  resolveModelPartnerImplementationPolicy,
  resolveModelPartnerPlanner,
  resolveModelPartnerPolicy,
  ThreadModelPartnerBinding,
  toThreadModelPartnerBinding,
} from "./modelPartner.ts";
// `settings` re-exports the preset schema; the test checks both paths are one schema.
import {
  ModelPartnerImplementationPolicy as ModelPartnerImplementationPolicyFromSettings,
  ModelPartnerPreset as ModelPartnerPresetFromSettings,
  resolveModelPartnerImplementationPolicy as resolvePolicyFromSettings,
  resolveModelPartnerPlanner as resolvePlannerFromSettings,
} from "./settings.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const decodePreset = Schema.decodeUnknownSync(ModelPartnerPreset);
const decodeBinding = Schema.decodeUnknownSync(ThreadModelPartnerBinding);
const decodeCommand = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2Command));
const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEvent);
const decodeEventJson = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson);
const decodePartnerTaskInput = Schema.decodeUnknownSync(OrchestratorMcpPartnerTaskInput);
const decodePartnerTaskResult = Schema.decodeUnknownSync(OrchestratorMcpPartnerTaskResult);

const codex = ProviderInstanceId.make("codex");
const selection = { instanceId: codex, model: "gpt-5.4" };
const lead = { kind: "lead" } as const;

const validPreset = {
  id: "night-shift",
  name: "Night shift",
  implementer: { kind: "model", selection },
  reviewer: null,
  reviewTrigger: "on-code-change",
  maxFixRounds: 0,
};

const snapshotOfValidPreset = {
  presetId: "night-shift",
  name: "Night shift",
  implementer: { kind: "model", selection },
  reviewer: null,
  reviewTrigger: "on-code-change",
  maxFixRounds: 0,
};

const binding = {
  presetId: "night-shift",
  name: "Night shift",
  implementer: { kind: "model", selection },
  reviewer: lead,
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};

describe("ModelPartnerPreset", () => {
  it("trims its text and keeps an absent focus note and last use absent", () => {
    expect(decodePreset(validPreset)).toEqual(validPreset);
    expect(decodePreset({ ...validPreset, focusNote: "  " })).toEqual({
      ...validPreset,
      focusNote: "",
    });
    expect(
      decodePreset({
        ...validPreset,
        id: " night-shift ",
        name: "  Night shift  ",
        focusNote: "  Keep the API stable  ",
        lastUsedAt: "2026-12-01T00:00:00.000Z",
      }),
    ).toEqual({
      ...validPreset,
      name: "Night shift",
      focusNote: "Keep the API stable",
      lastUsedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("decodes v1 presets without planner or implementationPolicy and resolves v2 defaults", () => {
    const decoded = decodePreset(validPreset);
    expect(decoded).toEqual(validPreset);
    expect(decoded).not.toHaveProperty("planner");
    expect(decoded).not.toHaveProperty("implementationPolicy");
    expect(resolveModelPartnerPlanner(decoded)).toEqual(DEFAULT_MODEL_PARTNER_PLANNER);
    expect(resolveModelPartnerImplementationPolicy(decoded)).toBe(
      DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY,
    );

    const v2 = decodePreset({
      ...validPreset,
      planner: { kind: "model", selection },
      implementationPolicy: "always",
    });
    expect(v2.planner).toEqual({ kind: "model", selection });
    expect(v2.implementationPolicy).toBe("always");
    expect(resolveModelPartnerPlanner(v2)).toEqual({ kind: "model", selection });
    expect(resolveModelPartnerImplementationPolicy(v2)).toBe("always");

    const v2Snapshot = toThreadModelPartnerBinding(v2);
    expect(decodeBinding(v2Snapshot)).toEqual(v2Snapshot);
    expect(v2Snapshot.planner).toEqual({ kind: "model", selection });
    expect(v2Snapshot.implementationPolicy).toBe("always");
  });

  it("rejects blank or oversized text, out-of-range fix rounds, and unknown triggers, policies, or roles", () => {
    const unreadable = [
      { name: "   " },
      { name: "n".repeat(81) },
      { id: "i".repeat(129) },
      { focusNote: "f".repeat(241) },
      { maxFixRounds: 3 },
      { maxFixRounds: -1 },
      { maxFixRounds: 1.5 },
      { reviewTrigger: "sometimes" },
      { implementationPolicy: "auto" },
      { planner: { kind: "agent" } },
      { planner: { kind: "model" } },
      { implementer: { kind: "agent" } },
      { implementer: { kind: "model" } },
    ];
    for (const override of unreadable) {
      expect(() => decodePreset({ ...validPreset, ...override })).toThrow();
    }
    expect(decodePreset({ ...validPreset, maxFixRounds: 2, reviewer: { kind: "lead" } })).toEqual({
      ...validPreset,
      maxFixRounds: 2,
      reviewer: lead,
    });
  });
});

describe("isModelPartnerEligibleThread", () => {
  const root = ThreadId.make("thread-1");
  const own = { lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: root } };
  const elsewhere = { environmentId: EnvironmentId.make("env-1"), threadId: root, title: "Thread" };

  it("allows a person's own thread, null shell origins, and its forks", () => {
    expect(isModelPartnerEligibleThread(own)).toBe(true);
    expect(isModelPartnerEligibleThread({ ...own, delegatedFrom: null, workflowRun: null })).toBe(
      true,
    );
    expect(
      isModelPartnerEligibleThread({
        lineage: { ...own.lineage, relationshipToParent: "fork" },
      }),
    ).toBe(true);
  });

  it("refuses a delegated, launched or workflow thread, a subagent, and a side chat", () => {
    const ineligible = [
      { delegatedFrom: elsewhere },
      { launchedFrom: { threadId: root } },
      { workflowRun: { ...elsewhere, runId: "run-1", workflow: "release", step: "review" } },
      { lineage: { ...own.lineage, relationshipToParent: "subagent" as const } },
      { lineage: { ...own.lineage, sideChat: true } },
      { lineage: { ...own.lineage, workflowStep: true } },
    ];
    for (const override of ineligible) {
      expect(isModelPartnerEligibleThread({ ...own, ...override })).toBe(false);
    }
  });
});

describe("toThreadModelPartnerBinding", () => {
  it("snapshots a preset without its last use and stays a valid binding", () => {
    const preset = decodePreset({ ...validPreset, lastUsedAt: "2026-12-01T00:00:00.000Z" });
    const snapshot = toThreadModelPartnerBinding(preset);
    expect(snapshot).toEqual(snapshotOfValidPreset);
    expect(snapshot).not.toHaveProperty("id");
    expect(snapshot).not.toHaveProperty("lastUsedAt");
    expect(decodeBinding(snapshot)).toEqual(snapshot);
    expect(decodeBinding({ ...snapshot, presetId: null })).toEqual({ ...snapshot, presetId: null });
  });
});

describe("model partner on the orchestration wire", () => {
  it("reaches clients through the settings entry point as well as the modelPartner entry point", () => {
    expect(ModelPartnerPresetFromSettings).toBe(ModelPartnerPreset);
    expect(ModelPartnerImplementationPolicyFromSettings).toBe(ModelPartnerImplementationPolicy);
    expect(resolvePlannerFromSettings).toBe(resolveModelPartnerPlanner);
    expect(resolvePolicyFromSettings).toBe(resolveModelPartnerImplementationPolicy);
  });

  it("thread.partner.set carries a binding or null, with an optional creation time", () => {
    const command = {
      type: "thread.partner.set",
      commandId: "cmd-1",
      threadId: "thread-1",
      modelPartner: binding,
    };
    expect(decodeCommand(command)).toEqual(command);
    expect(decodeCommand({ ...command, modelPartner: null })).toEqual({
      ...command,
      modelPartner: null,
    });
    const createdAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
    expect(decodeCommand({ ...command, createdAt: "2026-12-01T00:00:00.000Z" })).toEqual({
      ...command,
      createdAt,
    });
  });

  it("thread.partner-updated is a known event that the live and JSON codecs both read", () => {
    const occurredAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
    const updatedAt = DateTime.makeUnsafe("2026-12-01T00:00:01.000Z");
    const event = {
      id: "event-1",
      threadId: "thread-1",
      occurredAt,
      type: "thread.partner-updated",
      payload: { threadId: "thread-1", modelPartner: binding, updatedAt },
    };
    expect(decodeEvent(event)).toEqual(event);
    expect(
      decodeEventJson({
        id: "event-1",
        threadId: "thread-1",
        occurredAt: "2026-12-01T00:00:00.000Z",
        type: "thread.partner-updated",
        payload: {
          threadId: "thread-1",
          modelPartner: null,
          updatedAt: "2026-12-01T00:00:01.000Z",
        },
      }),
    ).toEqual({ ...event, payload: { threadId: "thread-1", modelPartner: null, updatedAt } });
    expect(isKnownOrchestrationV2EventType("thread.partner-updated")).toBe(true);
  });

  it("a created or dispatched thread carries a partner when sent and decodes as before without one", () => {
    const create = {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: "cmd-1",
      threadId: "thread-1",
      projectId: "project-1",
      title: "Thread",
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    };
    expect(decodeCommand(create)).toEqual(create);
    expect(decodeCommand({ ...create, modelPartner: binding })).toEqual({
      ...create,
      modelPartner: binding,
    });
    const dispatch = {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: "cmd-2",
      threadId: "thread-1",
      messageId: "message-1",
      text: "hi",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    };
    expect(decodeCommand(dispatch)).toEqual(dispatch);
    expect(decodeCommand({ ...dispatch, modelPartner: null })).toEqual({
      ...dispatch,
      modelPartner: null,
    });
  });
});

describe("ModelPartnerPolicy", () => {
  it("keeps legacy bindings uncapped for reviews and lead fixes while resolving defaults", () => {
    const binding = decodeBinding({ ...validPreset, presetId: null });
    expect(resolveModelPartnerPolicy(binding)).toEqual({
      planningPolicy: "smart",
      executionPreference: "balanced",
      maxLeadFixRounds: null,
      maxReviewRounds: null,
      maxStalledRounds: null,
      reviewDimensions: ["code", "requirements"],
      unavailablePolicy: "pause",
      fallbackTarget: null,
    });
  });

  it("round-trips policy through preset to binding snapshot", () => {
    const preset = decodePreset({ ...validPreset, policy: RECOMMENDED_MODEL_PARTNER_POLICY });
    const binding = toThreadModelPartnerBinding(preset);
    expect(binding.policy).toEqual(RECOMMENDED_MODEL_PARTNER_POLICY);
    expect(resolveModelPartnerPolicy(binding)).toEqual({
      ...RECOMMENDED_MODEL_PARTNER_POLICY,
      reviewDimensions: ["code", "requirements"],
      unavailablePolicy: "pause",
      fallbackTarget: null,
    });
  });

  it("rejects out-of-range policy rounds", () => {
    expect(() => decodePreset({ ...validPreset, policy: { maxReviewRounds: 0 } })).toThrow();
    expect(() => decodePreset({ ...validPreset, policy: { maxReviewRounds: 7 } })).toThrow();
    expect(() => decodePreset({ ...validPreset, policy: { maxLeadFixRounds: 4 } })).toThrow();
    expect(() => decodePreset({ ...validPreset, maxFixRounds: 3 })).toThrow();
  });
});

describe("ModelPartnerDelegationPurpose wire fields", () => {
  it("decodes delegated_task.request with an optional partnerPurpose", () => {
    const command = {
      type: "delegated_task.request",
      commandId: "cmd-partner-1",
      createdBy: "agent",
      creationSource: "mcp",
      parentThreadId: "thread-1",
      parentRunId: "run-1",
      parentNodeId: "node-1",
      task: "implement scoped change",
      role: "implementation",
      partnerPurpose: "implement",
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
    };
    expect(decodeCommand(command)).toEqual(command);
  });
});

describe("ModelPartnerAcceptance wire and internal command boundary", () => {
  const snapshot = {
    items: [
      {
        id: "R1",
        text: "Edit button stays clickable with long preset names",
        origin: "user",
        requiredLevel: "L3",
        status: "unverified",
      },
    ],
    findings: [],
    independentReviewPassed: false,
    updatedAt: "2026-12-25T05:30:00.000Z",
  };

  it("round-trips acceptance snapshots through JSON subagent payloads", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(ModelPartnerAcceptanceSnapshot);
    expect(decodeSnapshot(snapshot)).toEqual(snapshot);

    // Same codec ProjectionStore uses for the subagents payload_json column.
    const payloadCodec = Schema.fromJsonString(OrchestrationV2SubagentJson);
    const decodeRow = Schema.decodeUnknownSync(payloadCodec);
    const encodeRow = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2SubagentJson));
    const subagentRow = {
      id: "node:review-1",
      threadId: "thread-parent",
      runId: "run-1",
      parentNodeId: "node-root",
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      nativeTaskRef: null,
      childThreadId: "thread-review-child",
      model: "review-model",
      modelSelection: { instanceId: "codex", model: "review-model" },
      prompt: "review",
      title: null,
      status: "completed",
      result: "done",
      startedAt: "2026-12-25T05:29:00.000Z",
      completedAt: "2026-12-25T05:30:00.000Z",
      updatedAt: "2026-12-25T05:30:00.000Z",
      partnerPurpose: "review",
      partnerAcceptance: snapshot,
    };
    const jsonText = JSON.stringify(subagentRow);
    const decoded = decodeRow(jsonText);
    expect(decoded.partnerAcceptance).toEqual(decodeSnapshot(snapshot));
    const reDecoded = decodeRow(encodeRow(decoded));
    expect(reDecoded.partnerAcceptance).toEqual(decodeSnapshot(snapshot));
  });

  it("resolves explicit reviewDimensions and compares them in bindings", () => {
    const binding = decodeBinding({
      ...validPreset,
      presetId: null,
      policy: { reviewDimensions: ["code", "visual", "interaction"] },
    });
    expect(resolveModelPartnerPolicy(binding).reviewDimensions).toEqual([
      "code",
      "visual",
      "interaction",
    ]);
  });

  it("keeps partner.acceptance.record out of the public command schema", () => {
    const internalCommand = {
      type: "partner.acceptance.record",
      commandId: "cmd-accept-1",
      threadId: "thread-parent",
      subagentId: "node:review-1",
      acceptance: snapshot,
    };
    expect(() => decodeCommand(internalCommand)).toThrow();
  });

  it("round-trips t3_partner_task input and result schemas", () => {
    const input = {
      action: "record_review",
      verdict: "changes_needed",
      reviewItems: [
        { id: "R1", status: "fail", evidenceLevel: "L3", source: "reviewer_self", note: "clipped" },
      ],
      findings: [
        {
          findingId: "ui-clip.1",
          summary: "Edit button clipped",
          severity: "blocking",
          dimension: "visual",
          relation: "new",
          reproduction: "Open preset editor at 390px width",
        },
      ],
    };
    expect(decodePartnerTaskInput(input)).toEqual(input);
    const result = { partnerTaskId: "pt-1", snapshot, notes: ["downgraded R1"] };
    expect(decodePartnerTaskResult(result)).toEqual(result);
  });

  it("validates structured finding fields, strips server-only stalledRounds on MCP input, and keeps legacy snapshots readable", () => {
    const decodeFindingId = Schema.decodeUnknownSync(ModelPartnerFindingId);
    const decodeRelation = Schema.decodeUnknownSync(ModelPartnerFindingRelation);
    const decodeFinding = Schema.decodeUnknownSync(ModelPartnerFindingItem);
    const decodeSnapshot = Schema.decodeUnknownSync(ModelPartnerAcceptanceSnapshot);

    expect(decodeFindingId("  F1_save.race-2  ")).toBe("F1_save.race-2");
    expect(decodeFindingId("a".repeat(48))).toBe("a".repeat(48));
    for (const bad of ["", "   ", "-bad", ".bad", "has space", "bad/id", "a".repeat(49)]) {
      expect(() => decodeFindingId(bad)).toThrow();
    }
    for (const rel of ["new", "persists", "regression", "resolved"]) {
      expect(decodeRelation(rel)).toBe(rel);
    }
    expect(() => decodeRelation("ignored")).toThrow();

    // Legacy finding and snapshot without Batch 1 fields decode unchanged.
    const legacyFinding = {
      summary: "Race on save",
      severity: "blocking",
      dimension: "code",
      status: "open",
    };
    expect(decodeFinding(legacyFinding)).toEqual(legacyFinding);
    expect(decodeSnapshot(snapshot)).toEqual(snapshot);

    // Enriched snapshot round-trips through OrchestrationV2SubagentJson.
    const enrichedSnapshot = {
      ...snapshot,
      reviewTaskId: "node:review-2",
      redesignRequired: true,
      findings: [
        {
          findingId: "F1",
          summary: "Race on save",
          severity: "blocking",
          dimension: "code",
          status: "open",
          relation: "persists",
          reproduction: "Run concurrent save test",
          stalledRounds: 2,
        },
      ],
    };
    expect(decodeSnapshot(enrichedSnapshot)).toEqual(enrichedSnapshot);
    const subagentCodec = Schema.fromJsonString(OrchestrationV2SubagentJson);
    const subagentRow = {
      id: "node:review-2",
      threadId: "thread-parent",
      runId: "run-1",
      parentNodeId: "node-root",
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      nativeTaskRef: null,
      childThreadId: "thread-review-child",
      model: "review-model",
      modelSelection: { instanceId: "codex", model: "review-model" },
      prompt: "review",
      title: null,
      status: "completed",
      result: "done",
      startedAt: "2026-12-25T05:29:00.000Z",
      completedAt: "2026-12-25T05:30:00.000Z",
      updatedAt: "2026-12-25T05:30:00.000Z",
      partnerPurpose: "review",
      partnerAcceptance: enrichedSnapshot,
    };
    const decodedRow = Schema.decodeSync(subagentCodec)(JSON.stringify(subagentRow));
    expect(decodedRow.partnerAcceptance).toEqual(decodeSnapshot(enrichedSnapshot));

    // MCP input rejects invalid findingId and does not surface stalledRounds.
    expect(() =>
      decodePartnerTaskInput({
        action: "record_review",
        verdict: "changes_needed",
        reviewItems: [],
        findings: [{ findingId: "bad id", summary: "x", severity: "blocking", dimension: "code" }],
      }),
    ).toThrow();
    const withServerOnlyField = decodePartnerTaskInput({
      action: "record_review",
      verdict: "changes_needed",
      reviewItems: [],
      findings: [
        {
          findingId: "F1",
          summary: "x",
          severity: "blocking",
          dimension: "code",
          stalledRounds: 99,
        },
      ],
    });
    expect(withServerOnlyField.findings?.[0]).not.toHaveProperty("stalledRounds");
  });

  it("decodes legacy snapshots without calibration fields and round-trips calibrated fields", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(ModelPartnerAcceptanceSnapshot);
    const legacy = decodeSnapshot(snapshot);
    expect(legacy).toEqual(snapshot);
    expect(legacy).not.toHaveProperty("calibratedReviewVerdict");
    expect(legacy.findings[0] ?? {}).not.toHaveProperty("riskTier");

    const calibrated = {
      ...snapshot,
      reviewVerdict: "changes_needed",
      calibratedReviewVerdict: "pass",
      findings: [
        {
          findingId: "CAL-1",
          summary: "Naming style drift",
          severity: "non_blocking",
          reportedSeverity: "blocking",
          calibrationReason: "low_cost_advisory",
          riskTier: "low_cost",
          dimension: "code",
          status: "open",
        },
        {
          findingId: "CAL-2",
          summary: "Pool exhaustion on burst",
          severity: "blocking",
          reportedSeverity: "non_blocking",
          calibrationReason: "high_cost_repro",
          riskTier: "high_cost",
          dimension: "code",
          status: "open",
          reproduction: "50 concurrent requests exhaust pool of 10",
        },
      ],
    };
    const decoded = decodeSnapshot(calibrated);
    expect(decoded).toEqual(calibrated);
    const jsonCodec = Schema.fromJsonString(ModelPartnerAcceptanceSnapshot);
    expect(Schema.decodeSync(jsonCodec)(Schema.encodeSync(jsonCodec)(decoded))).toEqual(calibrated);

    const parsedMcp = decodePartnerTaskInput({
      action: "record_review",
      verdict: "changes_needed",
      reviewItems: [],
      findings: [
        {
          summary: "Style nit",
          severity: "blocking",
          dimension: "code",
          riskTier: "low_cost",
          reportedSeverity: "non_blocking",
          calibrationReason: "prior_blocker",
          calibratedReviewVerdict: "pass",
        },
      ],
    });
    expect(parsedMcp.findings?.[0]).toEqual({
      summary: "Style nit",
      severity: "blocking",
      dimension: "code",
      riskTier: "low_cost",
    });
    expect(() =>
      decodePartnerTaskInput({
        action: "record_review",
        verdict: "pass",
        reviewItems: [],
        findings: [
          { summary: "x", severity: "blocking", dimension: "code", riskTier: "unknown_tier" },
        ],
      }),
    ).toThrow();
  });
});
