import * as NodeBuffer from "node:buffer";
import * as NodeModule from "node:module";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import enCopy from "../../copy/en.json";
import { createLocalFallbackWorkflowStoreClient } from "../roles/roleLibraryStore";
import { STEWARD_PROMPT_PACKS } from "../steward/promptProfiles";
import {
  CHIEF_STEWARD_TEAM_CONFIG_KEY,
  decodeStewardBuildViewOption,
  decodeStewardDesignViewOption,
  decodeStewardRecoverQuestionOption,
  decodeStewardReportViewOption,
} from "../steward/stewardSchemas";
import {
  STEWARD_INIT_STEP,
  assertUniqueStepSequence,
  findDuplicateStepNames,
  formatAlignBriefStep,
  formatAlignConfirmStep,
  formatBuildCeTestsStep,
  formatBuildImplementStep,
  formatBuildRuntimeVerifyStep,
  formatBuildSpecAuditStep,
  formatDecisionStep,
  formatDesignCrossReviewStep,
  formatDesignProposalStep,
  formatDesignSynthesisStep,
  formatDesignTlaStep,
  formatDrainStep,
  formatModelDisplayName,
  formatModelShortLabel,
  formatPrototypeConfirmStep,
  formatPrototypeDraftStep,
  formatRecoverStep,
  formatReportAssembleStep,
  formatReportDeliverStep,
  formatSignoffStep,
  formatViewChunkStep,
  isAuditorIndependent,
  parseStewardStepName,
  reassembleStewardViewStages,
  toModelKey,
} from "../steward/stewardSteps";
import {
  createDefaultStewardTeamConfig,
  parseTeamConfigWithFallback,
  saveStewardTeamConfigWithCas,
  validateTeamConfig,
} from "../steward/teamConfigStore";
import {
  sanitizeCommandDetailToHuman,
  sanitizeSubStepLabel,
} from "../steward/useLiveThreadProgress";
import {
  CHIEF_STEWARD_BUNDLE,
  CHIEF_STEWARD_WORKFLOW_SOURCE,
  PRD_DISCUSSION_BUNDLE,
  inspectWorkflowInstallTarget,
  verifyInstalledReadback,
  workflowTemplateRevision,
} from "../workflow/bundledWorkflow";

describe("chief-steward steps, view reassembly, audit independence, and team config", () => {
  it("formats, parses, and enforces globally unique step names across bounded loops", () => {
    const sequence = [
      STEWARD_INIT_STEP,
      formatAlignBriefStep(1),
      formatAlignConfirmStep(1),
      formatDrainStep("align/confirm/1", 1),
      formatAlignBriefStep(2),
      formatAlignConfirmStep(2),
      formatPrototypeDraftStep(1),
      formatPrototypeConfirmStep(1),
      formatPrototypeDraftStep(2, 1),
      formatPrototypeConfirmStep(2),
      formatViewChunkStep("prototype", 2, 0),
      formatDesignProposalStep(1, "arch-a"),
      formatDesignProposalStep(1, "arch-b"),
      formatDesignCrossReviewStep(1, "arch-a"),
      formatDesignTlaStep(1, 1),
      formatDesignTlaStep(1, 2),
      formatDesignSynthesisStep(1),
      formatDecisionStep(1),
      formatViewChunkStep("design", 1, 0),
      formatBuildImplementStep(1),
      formatRecoverStep("build/implement/1", 1),
      formatBuildImplementStep(1, 1),
      formatBuildCeTestsStep(1),
      formatBuildRuntimeVerifyStep(1, 0),
      formatBuildRuntimeVerifyStep(1, 1),
      formatBuildSpecAuditStep(1),
      formatBuildImplementStep(2),
      formatBuildRuntimeVerifyStep(2, 0),
      formatBuildSpecAuditStep(2),
      formatReportAssembleStep(2),
      formatSignoffStep(2),
      formatDrainStep("signoff/2/final", 1),
      formatReportDeliverStep(2),
      formatViewChunkStep("report", 1, 0),
      formatViewChunkStep("report", 2, 0),
    ];

    expect(() => assertUniqueStepSequence(sequence)).not.toThrow();
    expect(findDuplicateStepNames([...sequence, formatBuildImplementStep(1)])).toEqual([
      "build/implement/1",
    ]);

    expect(parseStewardStepName("view/build/r3/chunk/1")).toEqual({
      kind: "view_chunk",
      stage: "build",
      rev: 3,
      chunkIndex: 1,
    });
    expect(parseStewardStepName("view/prototype/r2/chunk/0")).toEqual({
      kind: "view_chunk",
      stage: "prototype",
      rev: 2,
      chunkIndex: 0,
    });
    expect(parseStewardStepName("prototype/draft/2/retry/1")).toEqual({
      kind: "prototype_draft",
      rev: 2,
      retryAttempt: 1,
    });
    expect(parseStewardStepName("prototype/confirm/2")).toEqual({
      kind: "prototype_confirm",
      rev: 2,
    });
    expect(parseStewardStepName("recover/build/runtime-verify/1/2/4")).toEqual({
      kind: "recover",
      failedStepPath: "build/runtime-verify/1/2",
      k: 4,
    });
    expect(parseStewardStepName("build/runtime-verify/2/3/retry/1")).toEqual({
      kind: "build_runtime_verify",
      cycle: 2,
      fixRound: 3,
      retryAttempt: 1,
    });
    expect(parseStewardStepName("signoff/1/late-check/2")).toEqual({ kind: "signoff", cycle: 1 });
    expect(parseStewardStepName("signoff/1/final/drain/2")).toEqual({
      kind: "drain",
      checkpointId: "signoff/1/final",
      k: 2,
    });
    expect(parseStewardStepName("align/brief/1/superseded/1")).toEqual({
      kind: "align_brief",
      round: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("build/implement/1/superseded/1")).toEqual({
      kind: "build_implement",
      cycle: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("build/implement/1/retry/2/superseded/1")).toEqual({
      kind: "build_implement",
      cycle: 1,
      retryAttempt: 2,
    });
    expect(parseStewardStepName("build/host-verify/1/superseded/1")).toEqual({
      kind: "build_host_verify",
      cycle: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("build/evidence-verify/1/superseded/1")).toEqual({
      kind: "build_evidence_verify",
      cycle: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("build/spec-audit/1/superseded/1")).toEqual({
      kind: "build_spec_audit",
      cycle: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("build/integration/spec-audit/1/superseded/1")).toEqual({
      kind: "build_spec_audit",
      integration: true,
      cycle: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("build/slice/S1/spec-audit/1/superseded/1")).toEqual({
      kind: "build_spec_audit",
      sliceId: "S1",
      cycle: 1,
      retryAttempt: 0,
    });
    expect(parseStewardStepName("recover/build/implement/1/superseded/1/1")).toEqual({
      kind: "recover",
      failedStepPath: "build/implement/1/superseded/1",
      k: 1,
    });

    expect(() => formatRecoverStep("", 1)).toThrow();
    expect(() => formatRecoverStep("build/implement/1", 0)).toThrow();
    expect(() => formatRecoverStep("build/implement/1", 7)).toThrow();
  });

  it("picks the highest complete revision when reassembling multi-revision view chunks", () => {
    const r1Full = JSON.stringify({ cycle: 1, status: "implementing" });
    const r2Full = JSON.stringify({ cycle: 1, status: "verified" });
    const r3Partial = JSON.stringify({ cycle: 2, status: "corrupt" });

    const r1Mid = Math.ceil(r1Full.length / 2);
    const r2Mid = Math.ceil(r2Full.length / 2);

    const makeChunkResult = (
      stage: string,
      rev: number,
      idx: number,
      total: number,
      slice: string,
    ) => ({
      stage,
      rev,
      chunkIndex: idx,
      totalChunks: total,
      encoding: "json-slice",
      slice,
      sourceThreadIds: ["th-1"],
    });

    const reassembled = reassembleStewardViewStages([
      {
        name: "view/build/r1/chunk/0",
        status: "completed",
        result: makeChunkResult("build", 1, 0, 2, r1Full.slice(0, r1Mid)),
      },
      {
        name: "view/build/r1/chunk/1",
        status: "completed",
        result: makeChunkResult("build", 1, 1, 2, r1Full.slice(r1Mid)),
      },
      {
        name: "view/build/r2/chunk/0",
        status: "completed",
        result: makeChunkResult("build", 2, 0, 2, r2Full.slice(0, r2Mid)),
      },
      {
        name: "view/build/r2/chunk/1",
        status: "completed",
        result: makeChunkResult("build", 2, 1, 2, r2Full.slice(r2Mid)),
      },
      {
        name: "view/build/r3/chunk/0",
        status: "completed",
        result: makeChunkResult("build", 3, 0, 2, r3Partial.slice(0, 10)),
      },
      {
        name: "view/build/r3/chunk/1",
        status: "running",
        result: null,
      },
    ]);

    expect(reassembled.stages.build?.rev).toBe(2);
    expect(reassembled.stages.build?.data).toEqual({ cycle: 1, status: "verified" });
    expect(reassembled.diagnostics).toHaveLength(1);
    expect(reassembled.diagnostics[0]?.rev).toBe(3);

    const fallbackReassembled = reassembleStewardViewStages([
      {
        name: "view/design/r1/chunk/0",
        status: "completed",
        result: makeChunkResult("design", 1, 0, 1, '{"revision":1,"approved":false}'),
      },
      {
        name: "view/design/r2/chunk/0",
        status: "completed",
        result: makeChunkResult("design", 2, 0, 1, '{"revision":2,broken'),
      },
    ]);

    expect(fallbackReassembled.stages.design?.rev).toBe(1);
    expect(fallbackReassembled.stages.design?.data).toEqual({ revision: 1, approved: false });
    expect(fallbackReassembled.diagnostics[0]?.reason).toBe("parse_error");
  });

  it("enforces heterogeneous actualWriters check for final spec-audit", () => {
    const coderInitial = { instanceId: "inst-gemini", model: "gemini-4-neon" };
    const coderRecovered = { instanceId: "inst-claude", model: "claude-opus-5-5" };
    const independentAuditor = { instanceId: "inst-codex", model: "gpt-6.2-sol" };

    const actualWriters = [toModelKey(coderInitial), toModelKey(coderRecovered)];

    expect(isAuditorIndependent(coderInitial, actualWriters)).toEqual({
      independent: false,
      auditorKey: "inst-gemini\0gemini-4-neon",
    });
    expect(isAuditorIndependent(coderRecovered, actualWriters)).toEqual({
      independent: false,
      auditorKey: "inst-claude\0claude-opus-5-5",
    });
    expect(isAuditorIndependent(independentAuditor, actualWriters)).toEqual({
      independent: true,
      auditorKey: "inst-codex\0gpt-6.2-sol",
    });
    expect(isAuditorIndependent(undefined, ["__default__"]).independent).toBe(false);
  });

  it("validates team config bounds (2..4 reviewers), fallback, and CAS persistence", async () => {
    const fallback = createDefaultStewardTeamConfig();
    expect(fallback.reviewers).toHaveLength(2);
    const fallbackValidation = validateTeamConfig(fallback);
    expect(fallbackValidation.ok).toBe(true);
    expect(fallbackValidation.warnings).toEqual(["auditor_and_coder_both_default"]);

    const auditorOnlyValidation = validateTeamConfig({
      ...fallback,
      auditor: { instanceId: "inst-b", model: "model-y" },
    });
    expect(auditorOnlyValidation.ok).toBe(true);
    expect(auditorOnlyValidation.warnings).toEqual([]);

    expect(parseTeamConfigWithFallback(null).usedFallback).toBe(true);
    expect(
      parseTeamConfigWithFallback({ version: 1, reviewers: [{ id: "only-1" }] }).usedFallback,
    ).toBe(true);
    expect(
      parseTeamConfigWithFallback({
        version: 1,
        reviewers: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }],
      }).usedFallback,
    ).toBe(true);

    const fourSeats = {
      version: 1,
      coder: { instanceId: "inst-a", model: "model-x" },
      auditor: { instanceId: "inst-a", model: "model-x" },
      reviewers: [{ id: "arch-a" }, { id: "arch-b" }, { id: "arch-c" }, { id: "arch-d" }],
    };
    const validation = validateTeamConfig(fourSeats);
    expect(validation.ok).toBe(true);
    expect(validation.warnings).toEqual(["auditor_matches_coder"]);

    const invalidDup = validateTeamConfig({
      version: 1,
      reviewers: [{ id: "arch-a" }, { id: "arch-a" }],
    });
    expect(invalidDup.ok).toBe(false);
    expect(invalidDup.errors).toContain("duplicate_reviewer_id");

    const client = createLocalFallbackWorkflowStoreClient();
    const save1 = await saveStewardTeamConfigWithCas(client, fourSeats, null);
    expect(save1.ok).toBe(true);
    if (!save1.ok) return;
    expect(save1.result.key).toBe(CHIEF_STEWARD_TEAM_CONFIG_KEY);

    const staleConflict = await saveStewardTeamConfigWithCas(client, fallback, null);
    expect(staleConflict.ok).toBe(false);
    if (!staleConflict.ok && staleConflict.kind === "conflict") {
      expect(staleConflict.currentEtag).toBe(save1.result.etag);
    }
  });

  it("keeps bundled chief-steward template self-contained and sanitizes raw shell commands", async () => {
    expect(CHIEF_STEWARD_BUNDLE.targetVersions).toEqual([
      "chief-steward@1",
      "chief-steward@2",
      "chief-steward@3",
      "chief-steward@4",
      "chief-steward@5",
      "chief-steward@6",
      "chief-steward@7",
    ]);
    expect(workflowTemplateRevision(CHIEF_STEWARD_WORKFLOW_SOURCE)).toBe(7);
    expect(PRD_DISCUSSION_BUNDLE.targetVersions).toEqual(["prd-discussion@1", "prd-discussion@2"]);
    const installed = {
      directory: "/workflows",
      single: false,
      revision: 1,
      problems: [],
      problem: null,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          workflows: CHIEF_STEWARD_BUNDLE.targetVersions,
          source: "previous v3 template",
          problems: [],
        },
      ],
    };
    expect(inspectWorkflowInstallTarget(installed, CHIEF_STEWARD_BUNDLE).kind).toBe(
      "needs_diff_confirm",
    );
    expect(verifyInstalledReadback(installed, CHIEF_STEWARD_BUNDLE).ok).toBe(false);
    expect(
      inspectWorkflowInstallTarget(installed, {
        ...CHIEF_STEWARD_BUNDLE,
        targetVersions: ["chief-steward@1", "chief-steward@2"],
      }).kind,
    ).toBe("newer_version");
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).toContain("chief-steward");
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).toContain("resumeAfter: []");
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).not.toMatch(/(?:^|\n)\s*import\s+[^;]*from\s+["']\./);
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).not.toContain("__CHIEF_STEWARD_PROMPT_PACK_");
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).not.toContain("T3.store");

    for (const pack of Object.values(STEWARD_PROMPT_PACKS)) {
      for (const line of pack.content.split("\n")) {
        expect(CHIEF_STEWARD_WORKFLOW_SOURCE).toContain(JSON.stringify(line));
      }
    }
    const promptArraySection = CHIEF_STEWARD_WORKFLOW_SOURCE.slice(
      CHIEF_STEWARD_WORKFLOW_SOURCE.indexOf("const PROMPT_PACK_FRONTIER"),
      CHIEF_STEWARD_WORKFLOW_SOURCE.indexOf("const MAX_ALIGN"),
    );
    for (const sourceLine of promptArraySection.split("\n")) {
      expect(sourceLine.length).toBeLessThan(1_000);
    }

    const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
      mode: "strip",
    });
    const g = globalThis as Record<string, unknown>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
    };
    const registeredWorkflows: Array<{ readonly name: string; readonly version: number }> = [];
    g.Effect = Effect;
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => {
        const def = { name, ...options, body };
        registeredWorkflows.push({ name, version: Number(options.version) });
        return def;
      },
      step: Object.assign(() => Effect.void, { try: () => Effect.void }),
      agent: Object.assign(() => Effect.void, { try: () => Effect.void }),
      ask: () => Effect.void,
      wait: () => Effect.void,
      steward: () => Effect.succeed({ messages: [], mode: "continue", degraded: false }),
      stop: (reason: string) => Effect.fail(reason),
      title: () => Effect.void,
      tags: () => Effect.void,
    };

    try {
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly default: ReadonlyArray<{ readonly name: string; readonly version: number }>;
        readonly __chiefStewardInternal: Record<string, any>;
        readonly __chiefStewardV5Internal: Record<string, any>;
        readonly __chiefStewardV6Internal: Record<string, any>;
      };

      expect(registeredWorkflows).toEqual([
        { name: "chief-steward", version: 1 },
        { name: "chief-steward", version: 2 },
        { name: "chief-steward", version: 3 },
        { name: "chief-steward", version: 4 },
        { name: "chief-steward", version: 5 },
        { name: "chief-steward", version: 6 },
        { name: "chief-steward", version: 7 },
      ]);
      expect(evaluated.default.map((d) => `${d.name}@${d.version}`)).toEqual([
        "chief-steward@1",
        "chief-steward@2",
        "chief-steward@3",
        "chief-steward@4",
        "chief-steward@5",
        "chief-steward@6",
        "chief-steward@7",
      ]);

      const internal = evaluated.__chiefStewardInternal;
      expect(internal.PROMPT_PACK_FRONTIER).toBe(STEWARD_PROMPT_PACKS.frontier.content);
      expect(internal.PROMPT_PACK_DOMESTIC_EXPLORATORY).toBe(
        STEWARD_PROMPT_PACKS["domestic-exploratory"].content,
      );
      expect(internal.PROMPT_PACK_DOMESTIC_CHECKLIST).toBe(
        STEWARD_PROMPT_PACKS["domestic-checklist"].content,
      );

      for (const schema of Object.values(internal.schemas)) {
        expect(() => Schema.toJsonSchemaDocument(schema as Schema.Top)).not.toThrow();
      }
      for (const schema of Object.values(evaluated.__chiefStewardV5Internal.schemas)) {
        expect(() => Schema.toJsonSchemaDocument(schema as Schema.Top)).not.toThrow();
      }
      for (const schema of Object.values(evaluated.__chiefStewardV6Internal.schemas)) {
        expect(() => Schema.toJsonSchemaDocument(schema as Schema.Top)).not.toThrow();
      }
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
    }

    expect(sanitizeCommandDetailToHuman("vp test run foo.test.ts", enCopy)).toBe(
      enCopy.stewardLiveCmdTests,
    );
    expect(sanitizeCommandDetailToHuman("curl -s https://secret.example/token=123", enCopy)).toBe(
      enCopy.stewardLiveCmdGeneric,
    );

    const humanLabel = "通读定稿方案与隔离分支现状";
    expect(sanitizeSubStepLabel(humanLabel, enCopy)).toBe(humanLabel);
    expect(sanitizeSubStepLabel("✓ 标签筛选场景", enCopy)).toBe("✓ 标签筛选场景");
    expect(
      sanitizeSubStepLabel(
        "curl -sS --data @/tmp/payload.json https://internal.example/hook",
        enCopy,
      ),
    ).toBe(enCopy.stewardLiveCmdGeneric);
    expect(sanitizeSubStepLabel("bash scripts/release.sh", enCopy)).toBe(
      enCopy.stewardLiveCmdGeneric,
    );
    expect(sanitizeSubStepLabel("vp test run foo.test.ts", enCopy)).toBe(
      enCopy.stewardLiveCmdTests,
    );
    expect(sanitizeSubStepLabel('健康检查返回 {"status":"ok"}', enCopy)).toBe(
      enCopy.stewardLiveCmdGeneric,
    );
    expect(sanitizeSubStepLabel("build/runtime-verify/1/0", enCopy)).toBe(
      enCopy.stewardLiveActionWorking,
    );
    expect(sanitizeSubStepLabel("   ", enCopy)).toBe(enCopy.stewardLiveActionWorking);

    expect(formatModelDisplayName("account:bigmodel-individual-coding-plan\\GLM-5.4")).toBe(
      "GLM-5.4",
    );
    expect(formatModelDisplayName("remote-magpie/codex/gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(
      formatModelShortLabel(
        {
          instanceId: "inst-1",
          model: "account:bigmodel-individual-coding-plan\\GLM-5.4",
          options: [{ id: "effort", value: "high" }],
        },
        "Default",
      ),
    ).toBe("GLM-5.4 · high");
  });

  it("enforces v2 tier floor, downgrade confirmation, prompt matrix, escalation, and three-state audit rules", async () => {
    const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
      mode: "strip",
    });
    const g = globalThis as Record<string, unknown>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
    };
    g.Effect = Effect;
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
        name,
        ...options,
        body,
      }),
      step: Object.assign(() => Effect.void, { try: () => Effect.void }),
      agent: Object.assign(() => Effect.void, { try: () => Effect.void }),
      ask: () => Effect.void,
      wait: () => Effect.void,
      stop: (reason: string) => Effect.fail(reason),
      title: () => Effect.void,
      tags: () => Effect.void,
    };

    let internal: Record<string, any>;
    try {
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: Record<string, any>;
      };
      internal = evaluated.__chiefStewardInternal;
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
    }

    expect(
      internal.computeFloorTier({
        estimatedFiles: 5,
        crossModule: false,
        touchesAuthOrSecurity: false,
        touchesConcurrencyOrStateMachine: false,
        touchesBillingOrMigration: false,
        touchesPublicContract: false,
      }),
    ).toBe("small");
    expect(
      internal.computeFloorTier({
        estimatedFiles: 6,
        crossModule: false,
        touchesAuthOrSecurity: false,
        touchesConcurrencyOrStateMachine: false,
        touchesBillingOrMigration: false,
        touchesPublicContract: false,
      }),
    ).toBe("medium");
    expect(
      internal.computeFloorTier({
        estimatedFiles: 2,
        crossModule: true,
        touchesAuthOrSecurity: false,
        touchesConcurrencyOrStateMachine: false,
        touchesBillingOrMigration: false,
        touchesPublicContract: false,
      }),
    ).toBe("medium");
    expect(
      internal.computeFloorTier({
        estimatedFiles: 1,
        crossModule: false,
        touchesAuthOrSecurity: true,
        touchesConcurrencyOrStateMachine: false,
        touchesBillingOrMigration: false,
        touchesPublicContract: false,
      }),
    ).toBe("medium");
    expect(
      internal.computeFloorTier({
        estimatedFiles: 16,
        crossModule: false,
        touchesAuthOrSecurity: false,
        touchesConcurrencyOrStateMachine: false,
        touchesBillingOrMigration: false,
        touchesPublicContract: false,
      }),
    ).toBe("large");
    expect(
      internal.computeFloorTier({
        estimatedFiles: 1,
        crossModule: false,
        touchesAuthOrSecurity: false,
        touchesConcurrencyOrStateMachine: false,
        touchesBillingOrMigration: false,
        touchesPublicContract: true,
      }),
    ).toBe("large");

    expect(internal.resolveInitialRecommendedTier("small", "large")).toBe("large");
    expect(internal.resolveInitialRecommendedTier("large", "small")).toBe("large");
    expect(internal.resolveInitialRecommendedTier("auto", "medium")).toBe("medium");

    const unconfirmedDowngrade = internal.parseAlignConfirmAnswer({
      choice: "confirm",
      reason: JSON.stringify({ overrideTier: "small", confirmDowngrade: false }),
    });
    expect(internal.resolveConfirmedTier("medium", "medium", unconfirmedDowngrade)).toEqual({
      effectiveTier: "medium",
      userDowngraded: false,
    });

    const aboveFloorAdjustment = internal.parseAlignConfirmAnswer({
      choice: "confirm",
      reason: JSON.stringify({ overrideTier: "medium" }),
    });
    expect(internal.resolveConfirmedTier("large", "small", aboveFloorAdjustment)).toEqual({
      effectiveTier: "medium",
      userDowngraded: true,
    });

    const confirmedDowngrade = internal.parseAlignConfirmAnswer({
      choice: "confirm",
      reason: JSON.stringify({
        overrideTier: "small",
        confirmDowngrade: true,
        note: "just fix copy",
      }),
    });
    expect(confirmedDowngrade.userText).toBe("just fix copy");
    expect(internal.resolveConfirmedTier("medium", "medium", confirmedDowngrade)).toEqual({
      effectiveTier: "small",
      userDowngraded: true,
    });

    const reviewers = [{ id: "arch-a" }, { id: "arch-b" }, { id: "arch-c" }];
    const smallPlan = internal.buildExecutionPlan({
      requestedTier: "auto",
      effectiveTier: "small",
      floorTier: "small",
      userDowngraded: false,
      skipAlignConfirm: true,
      formalVerifySignal: false,
      reviewers,
      baseRef: "main",
      baseCommitSha: null,
      startFromOrigin: false,
    });
    expect(smallPlan).toMatchObject({
      designSkipped: true,
      decisionGateRequired: false,
      activeReviewerIds: [],
      crossReview: false,
      formalVerify: false,
      maxAuditCycles: 2,
    });
    expect(
      internal.isPhase2Satisfied(smallPlan, {
        alignConfirmed: true,
        decisionApproved: false,
        designCompletedWithoutGate: false,
      }),
    ).toBe(true);

    const mediumPlan = internal.buildExecutionPlan({
      requestedTier: "auto",
      effectiveTier: "medium",
      floorTier: "medium",
      userDowngraded: false,
      skipAlignConfirm: false,
      formalVerifySignal: false,
      reviewers,
      baseRef: "main",
      baseCommitSha: null,
      startFromOrigin: false,
    });
    expect(mediumPlan).toMatchObject({
      designSkipped: false,
      decisionGateRequired: false,
      activeReviewerIds: ["arch-a"],
      crossReview: false,
      formalVerify: false,
      maxAuditCycles: 2,
    });
    expect(
      internal.isPhase2Satisfied(mediumPlan, {
        alignConfirmed: true,
        decisionApproved: false,
        designCompletedWithoutGate: true,
      }),
    ).toBe(true);

    const largePlan = internal.buildExecutionPlan({
      requestedTier: "large",
      effectiveTier: "large",
      floorTier: "large",
      userDowngraded: false,
      skipAlignConfirm: false,
      formalVerifySignal: true,
      reviewers,
      baseRef: "main",
      baseCommitSha: null,
      startFromOrigin: false,
    });
    expect(largePlan).toMatchObject({
      designSkipped: false,
      decisionGateRequired: true,
      activeReviewerIds: ["arch-a", "arch-b", "arch-c"],
      crossReview: true,
      formalVerify: true,
      maxAuditCycles: 3,
    });

    expect(
      internal.buildRoleDisciplinePromptBlock({
        tier: "large",
        phase: "align",
        roleKind: "steward",
        seatId: "steward",
        model: { instanceId: "i1", model: "GLM-5.4" },
        seatPromptProfiles: {},
        promptInjectScope: "all",
      }),
    ).toBe("");

    const smallCoderPrompt = internal.buildRoleDisciplinePromptBlock({
      tier: "small",
      phase: "build",
      roleKind: "coder",
      seatId: "coder",
      model: { instanceId: "i1", model: "GLM-5.4" },
      seatPromptProfiles: {},
      promptInjectScope: "build_audit",
    });
    expect(smallCoderPrompt).toContain("精准单测");
    expect(smallCoderPrompt).not.toContain(STEWARD_PROMPT_PACKS["domestic-exploratory"].content);

    const mediumGlmCoderPrompt = internal.buildRoleDisciplinePromptBlock({
      tier: "medium",
      phase: "build",
      roleKind: "coder",
      seatId: "coder",
      model: { instanceId: "i1", model: "account:bigmodel\\GLM-5.4[high]" },
      seatPromptProfiles: {},
      promptInjectScope: "build_audit",
    });
    expect(mediumGlmCoderPrompt).toContain(STEWARD_PROMPT_PACKS["domestic-exploratory"].content);
    expect(mediumGlmCoderPrompt).toContain("编码执行官角色补充约束");

    const largeDeepseekAuditorPrompt = internal.buildRoleDisciplinePromptBlock({
      tier: "large",
      phase: "build",
      roleKind: "auditor",
      seatId: "auditor",
      model: { instanceId: "i2", model: "deepseek/DeepSeek-V4.1" },
      seatPromptProfiles: {},
      promptInjectScope: "build_audit",
    });
    expect(largeDeepseekAuditorPrompt).toContain(
      STEWARD_PROMPT_PACKS["domestic-checklist"].content,
    );
    expect(largeDeepseekAuditorPrompt).toContain("insufficient_evidence");
    expect(largeDeepseekAuditorPrompt).toContain("严禁新建、编辑或删除");

    const offProfilePrompt = internal.buildRoleDisciplinePromptBlock({
      tier: "medium",
      phase: "build",
      roleKind: "auditor",
      seatId: "auditor",
      model: { instanceId: "i3", model: "claude-opus-5" },
      seatPromptProfiles: { auditor: "off" },
      promptInjectScope: "build_audit",
    });
    expect(offProfilePrompt).not.toContain(STEWARD_PROMPT_PACKS.frontier.content);
    expect(offProfilePrompt).toContain("严格只读");

    expect(
      internal.buildRoleDisciplinePromptBlock({
        tier: "medium",
        phase: "design",
        roleKind: "reviewer",
        seatId: "arch-a",
        model: { instanceId: "i1", model: "claude-opus-5" },
        seatPromptProfiles: {},
        promptInjectScope: "all",
      }),
    ).toBe("");
    expect(
      internal.buildRoleDisciplinePromptBlock({
        tier: "large",
        phase: "design",
        roleKind: "reviewer",
        seatId: "arch-a",
        model: { instanceId: "i1", model: "claude-opus-5" },
        seatPromptProfiles: {},
        promptInjectScope: "all",
      }),
    ).toContain(STEWARD_PROMPT_PACKS.frontier.content);

    expect(
      internal.isAuditorHeterogeneous(
        { instanceId: "inst-b", model: "remote-magpie/zhipu/glm-5.4" },
        ["inst-a\0account:bigmodel\\GLM-5.4[high]"],
        [internal.normalizeStewardModelTail("account:bigmodel\\GLM-5.4[high]")],
      ).heterogeneous,
    ).toBe(false);
    expect(
      internal.isAuditorHeterogeneous(
        { instanceId: "inst-b", model: "remote-magpie/codex/gpt-6.2-sol" },
        ["inst-a\0account:bigmodel\\GLM-5.4[high]"],
        [internal.normalizeStewardModelTail("account:bigmodel\\GLM-5.4[high]")],
      ).heterogeneous,
    ).toBe(true);
    expect(
      internal.isAuditorHeterogeneous(
        { instanceId: "inst-b", model: "remote-magpie/codex/gpt-6.2-sol" },
        ["__default__"],
        [],
      ),
    ).toMatchObject({ heterogeneous: false, reason: "unresolved_default_model" });
    expect(
      internal.isAuditorHeterogeneous(
        undefined,
        ["inst-a\0remote-magpie/codex/gpt-6.2-sol"],
        ["gpt-6.2-sol"],
      ),
    ).toMatchObject({ heterogeneous: false, reason: "unresolved_default_model" });

    const rawNumstatZ = [
      ":100644 100644 aaaa bbbb M",
      "pnpm-lock.yaml",
      ":100644 100644 cccc dddd M",
      "apps/web/src/__tests__/foo.test.ts",
      ":100644 100644 eeee ffff R090",
      "apps/web/src/oldName.ts",
      "apps/web/src/newName.ts",
      "2500\t1200\tpnpm-lock.yaml",
      "30\t5\tapps/web/src/__tests__/foo.test.ts",
      "20\t10\t",
      "apps/web/src/oldName.ts",
      "apps/web/src/newName.ts",
      "",
    ].join("\0");
    const parsedFiles = internal.parseGitRawNumstatZ(rawNumstatZ);
    expect(parsedFiles).toEqual([
      {
        path: "pnpm-lock.yaml",
        status: "M",
        additions: 2500,
        deletions: 1200,
        category: "config",
      },
      {
        path: "apps/web/src/__tests__/foo.test.ts",
        status: "M",
        additions: 30,
        deletions: 5,
        category: "test",
      },
      {
        path: "apps/web/src/newName.ts",
        previousPath: "apps/web/src/oldName.ts",
        status: "R",
        additions: 20,
        deletions: 10,
        category: "production",
      },
    ]);

    const lockfileOnlyEsc = internal.analyzeMidFlightEscalation({
      files: parsedFiles,
      skipAlignConfirm: false,
    });
    expect(lockfileOnlyEsc.shouldEscalate).toBe(true);
    expect(lockfileOnlyEsc.pauseForConfirm).toBe(false);
    expect(lockfileOnlyEsc.hasDependencyChange).toBe(true);
    expect(lockfileOnlyEsc.filesChangedCount).toBe(2);
    expect(lockfileOnlyEsc.prodLinesChanged).toBe(65);

    const renameOutSensitive = internal.analyzeMidFlightEscalation({
      files: [
        {
          path: "src/helpers/token.ts",
          previousPath: "src/auth/token.ts",
          status: "R",
          additions: 0,
          deletions: 0,
          category: "production",
        },
      ],
      skipAlignConfirm: false,
    });
    expect(renameOutSensitive).toMatchObject({
      shouldEscalate: true,
      pauseForConfirm: true,
      triggerKind: "sensitive_path",
    });

    const rawPathZ = [":100644 100644 1111 2222 A", " bin\\data ", "1\t0\t bin\\data ", ""].join(
      "\0",
    );
    expect(internal.parseGitRawNumstatZ(rawPathZ)[0]?.path).toBe(" bin\\data ");

    const sensitiveEsc = internal.analyzeMidFlightEscalation({
      files: [
        {
          path: "packages/contracts/src/workflow.ts",
          status: "M",
          additions: 5,
          deletions: 1,
          category: "production",
        },
      ],
      skipAlignConfirm: false,
    });
    expect(sensitiveEsc).toMatchObject({
      shouldEscalate: true,
      pauseForConfirm: true,
      triggerKind: "sensitive_path",
    });

    const pureSizeEsc = internal.analyzeMidFlightEscalation({
      files: [
        {
          path: "apps/web/src/feature.ts",
          status: "M",
          additions: 450,
          deletions: 10,
          category: "production",
        },
      ],
      skipAlignConfirm: false,
    });
    expect(pureSizeEsc).toMatchObject({
      shouldEscalate: true,
      pauseForConfirm: false,
      triggerKind: "size",
    });

    const skipAlignEsc = internal.analyzeMidFlightEscalation({
      files: [
        {
          path: "apps/web/src/feature.ts",
          status: "M",
          additions: 450,
          deletions: 10,
          category: "production",
        },
      ],
      skipAlignConfirm: true,
    });
    expect(skipAlignEsc).toMatchObject({
      shouldEscalate: true,
      pauseForConfirm: true,
      triggerKind: "skip_align_exceeded",
    });

    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "medium",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: ["Consider renaming helper"],
        summary: "Looks good",
        goalPoints: ["Goal A"],
        diffNameOnlyFiles: null,
      }),
    ).toMatchObject({
      action: "approve",
      effectiveVerdict: "approved",
      advisoryNotes: ["Consider renaming helper"],
    });

    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "medium",
        verdict: "approved",
        blockingFindings: ["Broken edge case"],
        advisoryNotes: [],
        summary: "Missed edge case",
        goalPoints: ["Goal A"],
        diffNameOnlyFiles: null,
      }),
    ).toMatchObject({
      action: "rework",
      effectiveVerdict: "blocked",
      reworkFindings: ["Broken edge case"],
    });

    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "medium",
        verdict: "insufficient_evidence",
        blockingFindings: [],
        advisoryNotes: [],
        summary: "Missing test verification",
        goalPoints: ["Goal A"],
        diffNameOnlyFiles: null,
      }),
    ).toMatchObject({
      action: "recover_insufficient_evidence",
      effectiveVerdict: "insufficient_evidence",
    });

    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "large",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: [],
        summary: "All checked",
        goalPoints: ["Goal 0", "Goal 1"],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/a.ts"], note: "ok" },
          { goalIndex: 1, status: "verified", evidenceFiles: ["src/hallucinated.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: ["src/a.ts", "src/b.ts"],
      }),
    ).toMatchObject({
      action: "recover_insufficient_evidence",
      effectiveVerdict: "insufficient_evidence",
      crossCheckFailed: true,
    });

    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "large",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: [],
        summary: "All checked",
        goalPoints: ["Goal 0"],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/a.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: null,
      }),
    ).toMatchObject({
      action: "recover_insufficient_evidence",
      crossCheckFailed: true,
    });
    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "large",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: [],
        summary: "All checked",
        goalPoints: ["Goal 0"],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/a.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: [],
      }),
    ).toMatchObject({
      action: "recover_insufficient_evidence",
      crossCheckFailed: true,
    });
    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "large",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: [],
        summary: "All checked",
        goalPoints: ["Goal 0"],
        requirementCoverage: [
          {
            goalIndex: 0,
            status: "verified",
            evidenceFiles: ["src/a.ts", "src/not-in-diff.ts"],
            note: "ok",
          },
        ],
        diffNameOnlyFiles: ["src/a.ts"],
      }),
    ).toMatchObject({
      action: "recover_insufficient_evidence",
      crossCheckFailed: true,
    });
    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "large",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: [],
        summary: "All checked",
        goalPoints: [],
        requirementCoverage: [],
        diffNameOnlyFiles: ["src/a.ts"],
      }),
    ).toMatchObject({
      action: "recover_insufficient_evidence",
      crossCheckFailed: true,
    });

    expect(
      internal.evaluateAuditVerdictDecision({
        tier: "large",
        verdict: "approved",
        blockingFindings: [],
        advisoryNotes: ["Optional refactor"],
        summary: "All verified",
        goalPoints: ["Goal 0", "Goal 1"],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/a.ts"], note: "ok" },
          { goalIndex: 1, status: "verified", evidenceFiles: ["src/b.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: ["src/a.ts", "src/b.ts"],
      }),
    ).toMatchObject({
      action: "approve",
      effectiveVerdict: "approved",
      advisoryNotes: ["Optional refactor"],
    });
  });

  it("executes chief-steward@2 small fast-path, escalation, plan-mode audit, and preserves chief-steward@1", async () => {
    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    const runSim = (eff: SimEffect): any => {
      switch (eff._tag) {
        case "sync":
          return eff.fn();
        case "succeed":
          return eff.val;
        case "fail":
          throw eff.err instanceof Error ? eff.err : new Error(String(eff.err));
        case "noop":
          return undefined;
        case "stop":
          throw new Error(`WORKFLOW_STOP:${eff.reason}`);
        case "all":
          return eff.items.map((item) => runSim(item));
        case "step":
          return runSim(eff.eff);
        case "gen": {
          const iter = eff.body();
          let step = iter.next();
          while (!step.done) {
            const val = runSim(step.value as SimEffect);
            step = iter.next(val);
          }
          return step.value;
        }
        case "agent":
          return currentAgentHandler(eff.name, eff.opts);
        case "ask":
          return Option.some(currentAskHandler(eff.name, eff.opts));
        case "wait":
          return Option.none();
      }
    };

    let currentAgentHandler: (name: string, opts: Record<string, any>) => any = () => ({});
    let currentAskHandler: (name: string, opts: Record<string, any>) => any = () => ({});

    const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
      mode: "strip",
    });
    const g = globalThis as Record<string, unknown>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    g.Effect = {
      gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
      all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
      sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
      succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
      fail: (err: unknown) => makeSim({ _tag: "fail", err }),
    };
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
        name,
        ...options,
        body,
      }),
      step: Object.assign(
        (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
        {
          try: (name: string, _opts: unknown, eff: SimEffect) =>
            makeSim({ _tag: "step", name, eff }),
        },
      ),
      agent: Object.assign(
        (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
        {
          try: (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
        },
      ),
      ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
      wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
      stop: (reason: string) => makeSim({ _tag: "stop", reason }),
      title: () => makeSim({ _tag: "noop" }),
      tags: () => makeSim({ _tag: "noop" }),
    };

    const BASE_SHA = "1111111111111111111111111111111111111111";
    const HEAD_SHA = "2222222222222222222222222222222222222222";
    g.__chiefStewardGitInspector = () => ({
      ok: true,
      headSha: HEAD_SHA,
      clean: true,
      error: null,
    });

    try {
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: {
          readonly definitionV1: {
            readonly body: (p: any, r: { readonly id: string }) => SimEffect;
          };
          readonly definitionV2: {
            readonly body: (p: any, r: { readonly id: string }) => SimEffect;
          };
        };
      };
      const v1 = evaluated.__chiefStewardInternal.definitionV1;
      const v2 = evaluated.__chiefStewardInternal.definitionV2;

      let mockDiffFiles: Array<Record<string, unknown>> = [
        {
          path: "apps/web/src/copyFix.ts",
          status: "M",
          additions: 4,
          deletions: 2,
          category: "production",
        },
      ];
      g.__chiefStewardV2GitMock = {
        resolveBaseRef: () => ({ baseRef: "feat/demo", initialBaseCommitSha: BASE_SHA }),
        captureBaseCommit: () => BASE_SHA,
        inspectDiff: () => ({ ok: true, files: mockDiffFiles }),
      };

      const seenAgentsA: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
      const seenAsksA: Array<string> = [];
      currentAgentHandler = (name, opts) => {
        seenAgentsA.push({ name, opts });
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-steward" },
            value: {
              summary: "Fix typo in helper",
              goalPoints: ["Fix typo"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["vp test run"],
              planRationale: "Small copy fix",
              scopeSignals: {
                estimatedFiles: 1,
                crossModule: false,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name === "build/implement-verify/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder" },
            value: {
              worktreePath: "/wt/run-a",
              branch: "chief-steward/runa",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              passed: true,
              summary: "Fixed typo and verified",
              filesChanged: ["apps/web/src/staleSelfReport.ts"],
              subStepsSummary: ["Fixed typo"],
              scenarioChecks: [{ label: "Unit test", passed: true }],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-auditor" },
            value: {
              verdict: "approved",
              reviewedCommitSha: HEAD_SHA,
              summary: "Quick diff looks clean",
              blockingFindings: [],
              advisoryNotes: ["Nice minimal fix"],
              auditHighlights: ["Diff verified"],
            },
          };
        }
        throw new Error(`Unexpected agent step in Scenario A: ${name}`);
      };
      currentAskHandler = (name, opts) => {
        seenAsksA.push(name);
        if (name === "signoff/1") {
          expect(opts.data.auditMode).toBe("self_degraded");
          expect(opts.data.baseCommitSha).toBe(BASE_SHA);
          expect(opts.data.filesChangedCount).toBe(1);
          expect(opts.data.advisoryNotes).toEqual(["Nice minimal fix"]);
          return { choice: "accept_local" };
        }
        throw new Error(`Unexpected ask in Scenario A: ${name}`);
      };

      const resA = runSim(
        v2.body(
          {
            requirement: "Fix typo",
            project: "/repo",
            requestedTier: "auto",
            skipAlignConfirm: true,
          },
          { id: "run-a" },
        ),
      );
      expect(seenAsksA).toEqual(["signoff/1"]);
      expect(seenAgentsA.map((a) => a.name)).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "build/spec-audit/1",
      ]);
      expect(seenAgentsA[2]?.opts.interactionMode).toBe("plan");
      expect(seenAgentsA[1]?.opts.brief).not.toContain(STEWARD_PROMPT_PACKS.frontier.content);
      expect(resA).toMatchObject({
        version: 2,
        deliveredSha: HEAD_SHA,
        baseRef: "feat/demo",
        baseCommitSha: BASE_SHA,
        effectiveTier: "small",
        auditMode: "self_degraded",
      });

      mockDiffFiles = [
        {
          path: "packages/contracts/src/workflow.ts",
          status: "M",
          additions: 12,
          deletions: 2,
          category: "production",
        },
      ];
      const seenAgentsB: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
      const seenAsksB: Array<{ readonly name: string; readonly data: any }> = [];
      currentAgentHandler = (name, opts) => {
        seenAgentsB.push({ name, opts });
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-steward-b" },
            value: {
              summary: "Adjust small handler",
              goalPoints: ["Adjust handler"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["vp test run"],
              planRationale: "Cross-module check",
              scopeSignals: {
                estimatedFiles: 2,
                crossModule: true,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name === "build/implement-verify/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-b" },
            value: {
              worktreePath: "/wt/run-b",
              branch: "chief-steward/runb",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              passed: true,
              summary: "Adjusted handler and contracts",
              filesChanged: ["packages/contracts/src/workflow.ts"],
              subStepsSummary: ["Updated handler"],
              scenarioChecks: [{ label: "Unit test", passed: true }],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-b" },
            value: {
              passed: true,
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "Focused verify passed",
              scenarioChecks: [{ label: "Contract test", passed: true }],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-auditor-b" },
            value: {
              verdict: "approved",
              reviewedCommitSha: HEAD_SHA,
              summary: "Verified with heterogeneous model",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: ["Contracts match"],
            },
          };
        }
        throw new Error(`Unexpected agent step in Scenario B: ${name}`);
      };
      currentAskHandler = (name, opts) => {
        seenAsksB.push({ name, data: opts.data });
        if (name === "align/confirm/1") {
          expect(opts.data.skipAlignOverridden).toBe(true);
          expect(opts.data.recommendedTier).toBe("medium");
          return {
            choice: "confirm",
            reason: JSON.stringify({ overrideTier: "small", confirmDowngrade: true }),
          };
        }
        if (name === "escalation/confirm/c1") {
          expect(opts.kind).toBe("escalation");
          expect(opts.data.triggerKind).toBe("sensitive_path");
          expect(opts.data.sensitivePaths).toEqual(["packages/contracts/src/workflow.ts"]);
          return { choice: "proceed" };
        }
        if (name === "recover/build/spec-audit/1/1") {
          return {
            choice: "switch_model",
            reason: JSON.stringify({ instanceId: "inst-codex", model: "gpt-6.2-sol" }),
          };
        }
        if (name === "signoff/1") {
          expect(opts.data.auditMode).toBe("heterogeneous");
          return { choice: "accept_pr" };
        }
        throw new Error(`Unexpected ask in Scenario B: ${name}`);
      };

      const resB = runSim(
        v2.body(
          {
            requirement: "Adjust handler",
            project: "/repo",
            requestedTier: "auto",
            skipAlignConfirm: true,
            team: {
              coder: { instanceId: "inst-1", model: "account:bigmodel\\GLM-5.4[high]" },
              auditor: { instanceId: "inst-2", model: "remote-magpie/zhipu/glm-5.4" },
              reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
            },
          },
          { id: "run-b" },
        ),
      );
      expect(seenAsksB.map((a) => a.name)).toEqual([
        "align/confirm/1",
        "escalation/confirm/c1",
        "recover/build/spec-audit/1/1",
        "signoff/1",
      ]);
      expect(seenAgentsB.map((a) => a.name)).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "build/runtime-verify/1/0",
        "build/spec-audit/1",
      ]);
      expect(seenAgentsB[3]?.opts.interactionMode).toBe("plan");
      expect(resB).toMatchObject({
        version: 2,
        deliveredSha: HEAD_SHA,
        effectiveTier: "medium",
        auditMode: "heterogeneous",
      });

      currentAgentHandler = (name) => {
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-v1-s" },
            value: {
              summary: "v1 summary",
              goalPoints: ["v1 goal"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["vp test run"],
              planRationale: "v1 rationale",
            },
          };
        }
        if (name.startsWith("design/proposal/1/")) {
          return {
            outcome: "done",
            thread: { threadId: `th-${name}` },
            value: {
              summary: "prop",
              architectureHighlights: [],
              risksFound: [],
              recommendations: [],
            },
          };
        }
        if (name === "design/synthesis/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-v1-s" },
            value: {
              headline: "v1 design",
              crossReviewBullet: "checked",
              interceptedRisksCount: 0,
              highlights: [],
              decisionPrompt: "approve?",
              decisionRationale: "ok",
              decisionOptions: [
                { id: "opt1", title: "Opt 1", recommended: true, description: "d" },
              ],
              implementationBrief: "do v1",
            },
          };
        }
        if (name === "build/implement/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-v1-c" },
            value: {
              worktreePath: "/wt/v1",
              branch: "chief-steward/v1",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              summary: "v1 done",
              filesChanged: ["a.ts"],
              subStepsSummary: [],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          return {
            outcome: "done",
            thread: { threadId: "th-v1-c" },
            value: {
              passed: true,
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "ok",
              scenarioChecks: [],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-v1-a" },
            value: {
              approved: true,
              reviewedCommitSha: HEAD_SHA,
              summary: "ok",
              findings: [],
              auditHighlights: [],
            },
          };
        }
        throw new Error(`Unexpected v1 agent step: ${name}`);
      };
      currentAskHandler = (name) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "decision/1") return { choice: "approve", reason: "opt1" };
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected v1 ask: ${name}`);
      };

      const resV1 = runSim(
        v1.body(
          {
            requirement: "v1 task",
            project: "/repo",
            team: {
              coder: { instanceId: "inst-a", model: "glm-5.4" },
              auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
            },
          },
          { id: "run-v1" },
        ),
      );
      expect(resV1).toMatchObject({
        version: 1,
        deliveredSha: HEAD_SHA,
        signoffChoice: "accept_local",
      });

      const internal = evaluated.__chiefStewardInternal as unknown as {
        readonly resolveV2AgentTimeout: (
          config: { readonly agentTimeout: string; readonly hasExplicitAgentTimeout?: boolean },
          tier: "small" | "medium" | "large",
          phase: "align" | "design" | "build" | "audit",
        ) => string;
        readonly parseGitWorktreePorcelain: (raw: string) => ReadonlyArray<{
          readonly worktreePath: string;
          readonly branch: string | null;
          readonly prunable: boolean;
        }>;
      };
      expect(
        internal.resolveV2AgentTimeout(
          { agentTimeout: "30 minutes", hasExplicitAgentTimeout: false },
          "small",
          "build",
        ),
      ).toBe("30 minutes");
      expect(
        internal.resolveV2AgentTimeout(
          { agentTimeout: "30 minutes", hasExplicitAgentTimeout: false },
          "medium",
          "build",
        ),
      ).toBe("45 minutes");
      expect(
        internal.resolveV2AgentTimeout(
          { agentTimeout: "30 minutes", hasExplicitAgentTimeout: false },
          "large",
          "build",
        ),
      ).toBe("60 minutes");
      expect(
        internal.resolveV2AgentTimeout(
          { agentTimeout: "30 minutes", hasExplicitAgentTimeout: false },
          "large",
          "design",
        ),
      ).toBe("40 minutes");
      expect(
        internal.resolveV2AgentTimeout(
          { agentTimeout: "90 minutes", hasExplicitAgentTimeout: true },
          "large",
          "build",
        ),
      ).toBe("90 minutes");

      expect(
        internal.parseGitWorktreePorcelain(
          [
            "worktree /repo",
            "HEAD 1111111111111111111111111111111111111111",
            "branch refs/heads/main",
            "",
            "worktree /wt-dead",
            "HEAD 1111111111111111111111111111111111111111",
            "branch refs/heads/chief-steward/old",
            "prunable gitdir file points to non-existent location",
            "",
            "worktree /wt-live",
            "HEAD 2222222222222222222222222222222222222222",
            "branch refs/heads/chief-steward/live",
          ].join("\n"),
        ),
      ).toEqual([
        { worktreePath: "/repo", branch: "main", prunable: false },
        { worktreePath: "/wt-dead", branch: "chief-steward/old", prunable: true },
        { worktreePath: "/wt-live", branch: "chief-steward/live", prunable: false },
      ]);

      const capturedImplOpts: Array<{
        readonly step: string;
        readonly timeout: string | undefined;
        readonly workspace: Record<string, unknown> | undefined;
        readonly brief: string | undefined;
      }> = [];
      g.__chiefStewardV2GitMock = {
        ...(g.__chiefStewardV2GitMock as Record<string, unknown>),
        findWorktreeForBranch: (_cwd: string, candidates: ReadonlyArray<string>) =>
          candidates[0] ? { worktreePath: "/wt-preserved", branch: candidates[0] } : null,
      };
      currentAgentHandler = (name, opts) => {
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-al" },
            value: {
              summary: "medium recover reuse test",
              goalPoints: ["goal 1"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              tlaScope: "",
              verifyPlan: ["unit tests"],
              planRationale: "medium",
              scopeSignals: {
                estimatedFiles: 4,
                crossModule: false,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
                summary: "medium",
              },
            },
          };
        }
        if (name === "design/proposal/1/arch-a") {
          return {
            outcome: "done",
            thread: { threadId: "th-des" },
            value: {
              summary: "design ok",
              implementationBrief: "implement cleanly",
              risksFound: [],
              needsBusinessDecision: false,
            },
          };
        }
        if (name === "build/implement/1") {
          capturedImplOpts.push({
            step: name,
            timeout: opts.timeout as string | undefined,
            workspace: opts.workspace as Record<string, unknown> | undefined,
            brief: opts.brief as string | undefined,
          });
          return {
            outcome: "failed",
            reason: "timed out after 45m",
            thread: { threadId: "th-coder-1" },
          };
        }
        if (name === "build/implement/1/retry/1") {
          capturedImplOpts.push({
            step: name,
            timeout: opts.timeout as string | undefined,
            workspace: opts.workspace as Record<string, unknown> | undefined,
            brief: opts.brief as string | undefined,
          });
          return {
            outcome: "done",
            thread: { threadId: "th-coder-2" },
            value: {
              worktreePath: "/wt-preserved",
              branch: (opts.workspace as { readonly branch: string }).branch,
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              summary: "resumed on existing worktree",
              filesChanged: ["src/a.ts"],
              subStepsSummary: [],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-2" },
            value: {
              passed: true,
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "ok",
              scenarioChecks: [],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud" },
            value: {
              verdict: "approved",
              reviewedCommitSha: HEAD_SHA,
              summary: "ok",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: [],
              requirementCoverage: [
                { goalIndex: 0, status: "verified", evidenceFiles: ["src/a.ts"], note: "ok" },
              ],
            },
          };
        }
        throw new Error(`Unexpected v2 recover agent step: ${name}`);
      };
      currentAskHandler = (name) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "recover/build/implement/1/1") {
          return {
            choice: "switch_model",
            reason: JSON.stringify({ instanceId: "inst-c", model: "glm-5.4" }),
          };
        }
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected v2 recover ask: ${name}`);
      };
      const resV2Recover = runSim(
        v2.body(
          {
            requirement: "reuse worktree on model switch",
            project: "/repo",
            requestedTier: "medium",
            baseRef: "main",
            team: {
              coder: { instanceId: "inst-a", model: "gemini-4-hydrogen" },
              auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
            },
          },
          { id: "run-v2-recover-wt" },
        ),
      );
      expect(resV2Recover).toMatchObject({
        version: 2,
        deliveredSha: HEAD_SHA,
        signoffChoice: "accept_local",
      });
      expect(capturedImplOpts).toHaveLength(2);
      expect(capturedImplOpts[0]?.timeout).toBe("45 minutes");
      expect(capturedImplOpts[0]?.workspace?.type).toBe("worktree");
      expect(capturedImplOpts[1]?.timeout).toBe("45 minutes");
      expect(capturedImplOpts[1]?.workspace).toEqual({
        type: "existing_worktree",
        worktreePath: "/wt-preserved",
        branch: capturedImplOpts[0]?.workspace?.branch,
      });
      expect(capturedImplOpts[1]?.brief).toContain("【接力上下文】");

      const reworkAgentSteps: Array<string> = [];
      let capturedReworkAskData: Record<string, unknown> | null = null;
      currentAgentHandler = (name, opts) => {
        reworkAgentSteps.push(name);
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-align-rw" },
            value: {
              summary: "medium rework test",
              goalPoints: ["finish feature"],
              outOfScope: [],
              questionsForUser: [],
              acceptanceCriteria: ["passes"],
              scopeSignals: {
                estimatedFiles: 3,
                touchesAuthOrPermissions: false,
                touchesPublicContract: false,
                touchesPersistenceOrMigration: false,
                touchesConcurrentOrMultiParty: false,
                hasUnclearRequirements: false,
                summary: "medium",
              },
            },
          };
        }
        if (name === "design/proposal/1/arch-a") {
          return {
            outcome: "done",
            thread: { threadId: "th-des-rw" },
            value: {
              summary: "design ok",
              implementationBrief: "implement cleanly",
              risksFound: [],
              needsBusinessDecision: false,
            },
          };
        }
        if (name.startsWith("build/implement/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-rw" },
            value: {
              worktreePath: "/wt-rw",
              branch:
                (opts.workspace as { readonly branch?: string } | undefined)?.branch ?? "b-rw",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              summary: "implemented",
              filesChanged: ["src/a.ts"],
              subStepsSummary: [],
            },
          };
        }
        if (name.startsWith("build/runtime-verify/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-rw" },
            value: {
              passed: true,
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "ok",
              scenarioChecks: [],
            },
          };
        }
        if (name === "build/spec-audit/1" || name === "build/spec-audit/2") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud-rw-1" },
            value: {
              verdict: "insufficient_evidence",
              reviewedCommitSha: HEAD_SHA,
              summary: "still blocked",
              blockingFindings: [`blocking issue on ${name}`],
              advisoryNotes: [],
              auditHighlights: [],
              requirementCoverage: [],
            },
          };
        }
        if (name === "build/spec-audit/3") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud-rw-2" },
            value: {
              verdict: "approved",
              reviewedCommitSha: HEAD_SHA,
              summary: "approved by fresh independent auditor",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: ["clean diff"],
              requirementCoverage: [],
            },
          };
        }
        throw new Error(`Unexpected rework-limit agent step: ${name}`);
      };
      currentAskHandler = (name, opts) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "recover/build/rework-limit/2/1") {
          capturedReworkAskData = (opts.data as Record<string, unknown> | undefined) ?? null;
          return {
            choice: "switch_auditor",
            reason: JSON.stringify({ instanceId: "inst-d", model: "claude-opus-4-6" }),
          };
        }
        if (name === "signoff/3") return { choice: "accept_local" };
        throw new Error(`Unexpected rework-limit ask: ${name}`);
      };
      const resSwitchAuditor = runSim(
        v2.body(
          {
            requirement: "rework limit switch auditor",
            project: "/repo",
            requestedTier: "medium",
            baseRef: "main",
            team: {
              coder: { instanceId: "inst-a", model: "gemini-4-hydrogen" },
              auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
            },
          },
          { id: "run-v2-rework-switch-auditor" },
        ),
      );
      expect(resSwitchAuditor).toMatchObject({
        version: 2,
        deliveredSha: HEAD_SHA,
        cycle: 3,
        auditorModelKey: "inst-d\0claude-opus-4-6",
      });
      expect(capturedReworkAskData).toMatchObject({
        recoverMode: "rework_exhausted",
        canAddCycle: true,
        canSwitchAuditor: true,
        canApproveWithRisks: true,
        blockingFindings: ["blocking issue on build/spec-audit/2"],
      });
      expect(reworkAgentSteps).not.toContain("build/implement/3");
      expect(reworkAgentSteps).toContain("build/spec-audit/3");

      let capturedHumanOverrideSignoffTitle = "";
      currentAgentHandler = (name, opts) => {
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-align-ho" },
            value: {
              summary: "medium human override test",
              goalPoints: ["finish feature"],
              outOfScope: [],
              questionsForUser: [],
              acceptanceCriteria: ["passes"],
              scopeSignals: {
                estimatedFiles: 3,
                touchesAuthOrPermissions: false,
                touchesPublicContract: false,
                touchesPersistenceOrMigration: false,
                touchesConcurrentOrMultiParty: false,
                hasUnclearRequirements: false,
                summary: "medium",
              },
            },
          };
        }
        if (name === "design/proposal/1/arch-a") {
          return {
            outcome: "done",
            thread: { threadId: "th-des-ho" },
            value: {
              summary: "design ok",
              implementationBrief: "implement cleanly",
              risksFound: [],
              needsBusinessDecision: false,
            },
          };
        }
        if (name.startsWith("build/implement/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-ho" },
            value: {
              worktreePath: "/wt-ho",
              branch:
                (opts.workspace as { readonly branch?: string } | undefined)?.branch ?? "b-ho",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              summary: "implemented",
              filesChanged: ["src/a.ts"],
              subStepsSummary: [],
            },
          };
        }
        if (name.startsWith("build/runtime-verify/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-ho" },
            value: {
              passed: true,
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "ok",
              scenarioChecks: [],
            },
          };
        }
        if (name === "build/spec-audit/1" || name === "build/spec-audit/2") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud-ho" },
            value: {
              verdict: "blocked",
              reviewedCommitSha: HEAD_SHA,
              summary: "residual risk noted",
              blockingFindings: ["theoretical edge case"],
              advisoryNotes: [],
              auditHighlights: [],
              requirementCoverage: [],
            },
          };
        }
        throw new Error(`Unexpected human-override agent step: ${name}`);
      };
      currentAskHandler = (name, opts) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "recover/build/rework-limit/2/1") {
          return { choice: "human_takeover" };
        }
        if (name === "signoff/2") {
          capturedHumanOverrideSignoffTitle = String(opts.title ?? "");
          return { choice: "accept_local" };
        }
        throw new Error(`Unexpected human-override ask: ${name}`);
      };
      const resHumanOverride = runSim(
        v2.body(
          {
            requirement: "rework limit human override",
            project: "/repo",
            requestedTier: "medium",
            baseRef: "main",
            team: {
              coder: { instanceId: "inst-a", model: "gemini-4-hydrogen" },
              auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
            },
          },
          { id: "run-v2-rework-human-override" },
        ),
      );
      expect(resHumanOverride).toMatchObject({
        version: 2,
        deliveredSha: HEAD_SHA,
        cycle: 2,
        signoffChoice: "accept_local",
      });
      expect(capturedHumanOverrideSignoffTitle).toContain("人工放行");

      const uiInternal = evaluated.__chiefStewardInternal as unknown as {
        readonly detectUiPageFiles: (files: ReadonlyArray<string>) => ReadonlyArray<string>;
        readonly verifyUiScreenshotsOnDisk: (
          items: unknown,
          fallbackThreadId?: string | null,
          fallbackCommitSha?: string | null,
        ) => {
          readonly valid: ReadonlyArray<{
            readonly path: string;
            readonly label: string;
            readonly commitSha?: string;
          }>;
          readonly invalidReasons: ReadonlyArray<string>;
        };
      };
      expect(
        uiInternal.detectUiPageFiles([
          "apps/web/src/components/Watermark.tsx",
          "apps/web/src/components/Watermark.browser.test.tsx",
          "apps/web/src/styles/theme.css",
          "apps/server/src/ws.ts",
        ]),
      ).toEqual(["apps/web/src/components/Watermark.tsx", "apps/web/src/styles/theme.css"]);

      g.__chiefStewardV2GitMock = {
        ...(g.__chiefStewardV2GitMock as Record<string, unknown>),
        inspectDiff: () => ({
          ok: true,
          files: [
            {
              path: "apps/web/src/components/LicenseModal.tsx",
              status: "M",
              additions: 24,
              deletions: 2,
              category: "production",
            },
          ],
        }),
        verifyScreenshot: (p: string) =>
          p === "/tmp/browser-artifacts/license-watermark.png" ||
          p.startsWith("/tmp/browser-artifacts/sha-check-"),
      };

      const badShots = uiInternal.verifyUiScreenshotsOnDisk([
        { path: "relative/shot.png", label: "rel" },
        { path: "/tmp/missing.png", label: "missing" },
        { path: "/tmp/browser-artifacts/license-watermark.png", label: "ok" },
      ]);
      expect(badShots.valid).toHaveLength(1);
      expect(badShots.invalidReasons).toHaveLength(2);

      // Invalid/truncated explicit commitSha must be rejected even when fallbackCommitSha is a valid 40-char SHA.
      const VALID_FALLBACK_SHA = "1111111111111111111111111111111111111111";
      const VALID_EXPLICIT_SHA = "2222222222222222222222222222222222222222";
      const shaValidationShots = uiInternal.verifyUiScreenshotsOnDisk(
        [
          {
            path: "/tmp/browser-artifacts/sha-check-1.png",
            label: "truncated-7",
            commitSha: "1234567",
          },
          {
            path: "/tmp/browser-artifacts/sha-check-2.png",
            label: "truncated-39",
            commitSha: "a".repeat(39),
          },
          {
            path: "/tmp/browser-artifacts/sha-check-3.png",
            label: "too-long-64",
            commitSha: "b".repeat(64),
          },
          {
            path: "/tmp/browser-artifacts/sha-check-4.png",
            label: "non-hex",
            commitSha: "g".repeat(40),
          },
          {
            path: "/tmp/browser-artifacts/sha-check-5.png",
            label: "non-string",
            commitSha: 12345,
          },
          {
            path: "/tmp/browser-artifacts/sha-check-5b.png",
            label: "explicit-null",
            commitSha: null,
          },
          {
            path: "/tmp/browser-artifacts/sha-check-6.png",
            label: "omitted-uses-fallback",
          },
          {
            path: "/tmp/browser-artifacts/sha-check-7.png",
            label: "blank-uses-fallback",
            commitSha: "   ",
          },
          {
            path: "/tmp/browser-artifacts/sha-check-8.png",
            label: "valid-explicit-40",
            commitSha: VALID_EXPLICIT_SHA,
          },
        ],
        "th-ui-sha",
        VALID_FALLBACK_SHA,
      );
      expect(shaValidationShots.invalidReasons).toHaveLength(6);
      expect(shaValidationShots.valid.map((s) => [s.label, s.commitSha])).toEqual([
        ["omitted-uses-fallback", VALID_FALLBACK_SHA],
        ["blank-uses-fallback", VALID_FALLBACK_SHA],
        ["valid-explicit-40", VALID_EXPLICIT_SHA],
      ]);

      let capturedAuditBriefC2 = "";
      const capturedSignoffStatuses: Array<string> = [];
      currentAgentHandler = (name, opts) => {
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-align-ui" },
            value: {
              summary: "add watermark on license modal page",
              goalPoints: ["render watermark"],
              outOfScope: [],
              questionsForUser: [],
              acceptanceCriteria: ["browser screenshot verified"],
              scopeSignals: {
                estimatedFiles: 1,
                touchesAuthOrPermissions: false,
                touchesPublicContract: false,
                touchesPersistenceOrMigration: false,
                touchesConcurrentOrMultiParty: false,
                hasUnclearRequirements: false,
                summary: "small",
              },
            },
          };
        }
        if (name === "build/implement-verify/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-ui" },
            value: {
              worktreePath: "/wt-ui",
              branch:
                (opts.workspace as { readonly branch?: string } | undefined)?.branch ?? "b-ui",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              passed: true,
              summary: "implemented watermark without screenshot yet",
              filesChanged: ["apps/web/src/components/LicenseModal.tsx"],
              subStepsSummary: [],
              scenarioChecks: [{ label: "unit test", passed: true }],
              uiScreenshotUnavailableReason: "dev server was not started",
            },
          };
        }
        if (name === "build/implement-verify/2") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-ui" },
            value: {
              worktreePath: "/wt-ui",
              branch: "b-ui",
              commitSha: HEAD_SHA,
              workingTreeClean: true,
              passed: true,
              summary: "captured built-in browser screenshot",
              filesChanged: ["apps/web/src/components/LicenseModal.tsx"],
              subStepsSummary: [],
              scenarioChecks: [{ label: "browser preview", passed: true }],
              uiScreenshots: [
                {
                  path: "/tmp/browser-artifacts/license-watermark.png",
                  label: "License Modal Watermark",
                  viewport: "1440x900",
                  source: "builtin_browser",
                },
              ],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud-ui" },
            value: {
              verdict: "approved",
              reviewedCommitSha: HEAD_SHA,
              summary: "code ok",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: [],
              requirementCoverage: [],
            },
          };
        }
        if (name === "build/spec-audit/2") {
          capturedAuditBriefC2 = String(opts.brief ?? "");
          return {
            outcome: "done",
            thread: { threadId: "th-aud-ui" },
            value: {
              verdict: "approved",
              reviewedCommitSha: HEAD_SHA,
              summary: "verified against browser screenshot",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: ["watermark verified"],
              requirementCoverage: [],
            },
          };
        }
        throw new Error(`Unexpected ui-shot agent step: ${name}`);
      };
      currentAskHandler = (name, opts) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "signoff/1") {
          const data = (opts.data as { readonly uiVisualCheckStatus?: string } | undefined) ?? {};
          capturedSignoffStatuses.push(String(data.uiVisualCheckStatus ?? ""));
          return { choice: "request_rework", reason: "请补充内置浏览器截图" };
        }
        if (name === "signoff/2") {
          const data = (opts.data as { readonly uiVisualCheckStatus?: string } | undefined) ?? {};
          capturedSignoffStatuses.push(String(data.uiVisualCheckStatus ?? ""));
          return { choice: "accept_local" };
        }
        throw new Error(`Unexpected ui-shot ask: ${name}`);
      };
      const resUiShots = runSim(
        v2.body(
          {
            requirement: "add watermark to license modal page",
            project: "/repo",
            requestedTier: "small",
            baseRef: "main",
            team: {
              coder: { instanceId: "inst-a", model: "gemini-4-hydrogen" },
              auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
            },
          },
          { id: "run-v2-ui-shots" },
        ),
      );
      expect(resUiShots).toMatchObject({
        version: 2,
        deliveredSha: HEAD_SHA,
        cycle: 2,
        signoffChoice: "accept_local",
      });
      expect(capturedSignoffStatuses).toEqual(["missing_screenshots", "verified_browser"]);
      expect(capturedAuditBriefC2).toContain("/tmp/browser-artifacts/license-watermark.png");
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("executes chief-steward@3 with T3.steward drain/checkpoint/seal, verify mode, dir-change thread isolation, round-1 fixes, and /retry/N naming", async () => {
    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "steward"; readonly name: string; readonly request: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    let currentAgentHandler: (name: string, opts: Record<string, any>) => any = () => ({});
    let currentAskHandler: (name: string, opts: Record<string, any>) => any = () => ({});
    let currentStewardHandler: (name: string, request: Record<string, any>) => any = () => ({
      messages: [],
      mode: "continue",
      degraded: false,
    });
    let waitCalls: Array<string> = [];
    let stepOrder: Array<string> = [];

    const runSim = (eff: SimEffect): any => {
      switch (eff._tag) {
        case "sync":
          return eff.fn();
        case "succeed":
          return eff.val;
        case "fail":
          throw eff.err instanceof Error ? eff.err : new Error(String(eff.err));
        case "noop":
          return undefined;
        case "stop":
          throw new Error(`WORKFLOW_STOP:${eff.reason}`);
        case "all":
          return eff.items.map((item) => runSim(item));
        case "step":
          stepOrder.push(`step:${eff.name}`);
          return runSim(eff.eff);
        case "gen": {
          const iter = eff.body();
          let step = iter.next();
          while (!step.done) {
            const val = runSim(step.value as SimEffect);
            step = iter.next(val);
          }
          return step.value;
        }
        case "agent":
          stepOrder.push(`agent:${eff.name}`);
          return currentAgentHandler(eff.name, eff.opts);
        case "ask":
          stepOrder.push(`ask:${eff.name}`);
          return Option.some(currentAskHandler(eff.name, eff.opts));
        case "wait":
          waitCalls.push(eff.name);
          return Option.none();
        case "steward":
          stepOrder.push(`steward:${eff.name}:${String(eff.request.op)}`);
          return currentStewardHandler(eff.name, eff.request);
      }
    };

    const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
      mode: "strip",
    });
    const g = globalThis as Record<string, unknown>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    g.Effect = {
      gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
      all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
      sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
      succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
      fail: (err: unknown) => makeSim({ _tag: "fail", err }),
    };
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
        name,
        ...options,
        body,
      }),
      step: Object.assign(
        (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
        {
          try: (name: string, _opts: unknown, eff: SimEffect) =>
            makeSim({ _tag: "step", name, eff }),
        },
      ),
      agent: Object.assign(
        (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
        {
          try: (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
        },
      ),
      ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
      wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
      steward: (name: string, request: Record<string, any>) =>
        makeSim({ _tag: "steward", name, request }),
      stop: (reason: string) => makeSim({ _tag: "stop", reason }),
      title: () => makeSim({ _tag: "noop" }),
      tags: () => makeSim({ _tag: "noop" }),
    };

    const BASE_SHA = "1111111111111111111111111111111111111111";
    const HEAD_SHA = "2222222222222222222222222222222222222222";
    const SECOND_SHA = "3333333333333333333333333333333333333333";
    const THIRD_SHA = "4444444444444444444444444444444444444444";

    let diskHead = HEAD_SHA;
    let mockDiffFiles: Array<Record<string, unknown>> = [
      { path: "src/foo.ts", status: "M", additions: 8, deletions: 2, category: "production" },
    ];
    g.__chiefStewardGitInspector = () => ({
      ok: true,
      headSha: diskHead,
      clean: true,
      error: null,
    });
    g.__chiefStewardV2GitMock = {
      resolveBaseRef: () => ({ baseRef: "main", initialBaseCommitSha: BASE_SHA }),
      captureBaseCommit: () => BASE_SHA,
      inspectDiff: () => ({ ok: true, files: mockDiffFiles }),
      inspectDiffNameOnly: () => mockDiffFiles.map((f) => String(f.path)),
    };

    try {
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: {
          readonly definitionV3: {
            readonly body: (p: any, r: { readonly id: string }) => SimEffect;
          };
          readonly normalizePayloadV3: (payload: any) => Record<string, any>;
        };
      };
      const v3 = evaluated.__chiefStewardInternal.definitionV3;
      const normalizePayloadV3 = evaluated.__chiefStewardInternal.normalizePayloadV3;

      const normalized = normalizePayloadV3({
        requirement: "Fix race",
        project: "/repo",
        fastMode: true,
        candidates: [
          { instanceId: "inst-a", model: "gpt-6.2-sol" },
          { instanceId: "inst-b", model: "claude-opus-4-6" },
        ],
      });
      expect(normalized.fastMode).toBe(true);
      expect(normalized.candidates).toEqual([
        { instanceId: "inst-a", model: "gpt-6.2-sol" },
        { instanceId: "inst-b", model: "claude-opus-4-6" },
      ]);
      expect(() =>
        normalizePayloadV3({
          requirement: "Fix race",
          project: "/repo",
          candidates: [{ instanceId: "", model: "bad" }],
        }),
      ).toThrow();

      const makeSmallAgent =
        (wtPath = "/wt-small") =>
        (name: string, opts: Record<string, any>): Record<string, any> => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-steward" },
              value: {
                summary: "Fix typo",
                goalPoints: ["Fix typo"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["unit test"],
                planRationale: "small change",
                scopeSignals: {
                  estimatedFiles: 1,
                  crossModule: false,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: false,
                },
              },
            };
          }
          if (name.startsWith("build/implement-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-coder" },
              value: {
                worktreePath: wtPath,
                branch: opts.workspace?.branch ?? "chief-steward/run-v3",
                commitSha: diskHead,
                workingTreeClean: true,
                passed: true,
                summary: "Done",
                filesChanged: ["src/foo.ts"],
                subStepsSummary: ["Fixed typo"],
                scenarioChecks: [{ label: "Unit test", passed: true }],
              },
            };
          }
          if (name.startsWith("build/runtime-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-verify" },
              value: {
                commitSha: diskHead,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: true,
                summary: "Verified",
                scenarioChecks: [{ label: "Contract test", passed: true }],
              },
            };
          }
          if (name.startsWith("build/spec-audit/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-auditor" },
              value: {
                verdict: "approved",
                reviewedCommitSha: diskHead,
                summary: "Audit approved",
                blockingFindings: [],
                advisoryNotes: [],
                auditHighlights: ["Clean diff"],
              },
            };
          }
          throw new Error(`Unexpected v3 agent step: ${name}`);
        };

      const stewardCalls: Array<{ readonly name: string; readonly request: Record<string, any> }> =
        [];
      let auditBriefCaptured = "";
      waitCalls = [];
      stepOrder = [];
      const baseSmallAgent = makeSmallAgent("/wt-small");
      currentAgentHandler = (name, opts) => {
        if (name === "build/spec-audit/1") {
          auditBriefCaptured = String(opts.brief ?? "");
        }
        return baseSmallAgent(name, opts);
      };
      currentAskHandler = (name) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected v3 ask: ${name}`);
      };
      currentStewardHandler = (name, request) => {
        stewardCalls.push({ name, request });
        if (request.op === "drain" && name === "build/1/pre/drain/1") {
          return {
            messages: [{ text: "Keep change minimal", author: "user" }],
            mode: "continue",
            degraded: false,
          };
        }
        if (request.op === "checkpoint" && name.includes("build/spec-audit/1/post")) {
          return { messages: [], mode: "continue", degraded: true };
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      const v3DegradedRes = runSim(
        v3.body(
          {
            requirement: "Fix typo",
            project: "/repo",
            skipAlignConfirm: true,
            fastMode: false,
            candidates: [{ instanceId: "inst-1", model: "glm-5.4" }],
            team: {
              coder: { instanceId: "inst-1", model: "glm-5.4" },
              auditor: { instanceId: "inst-1", model: "glm-5.4" },
            },
          },
          { id: "run-v3-basic" },
        ),
      );
      expect(waitCalls).toEqual([]);
      expect(v3DegradedRes).toMatchObject({
        version: 3,
        deliveredSha: HEAD_SHA,
        auditMode: "self_degraded",
      });
      expect(auditBriefCaptured).toContain("异构终审官");
      expect(auditBriefCaptured).not.toContain("轻量复核审阅官");
      const deliverIdx = stepOrder.indexOf("step:report/deliver/1");
      const sealIdx = stepOrder.indexOf("steward:report/seal/1:seal");
      expect(deliverIdx).toBeGreaterThan(-1);
      expect(sealIdx).toBeGreaterThan(deliverIdx);
      expect(stewardCalls.find((c) => c.request.op === "seal")).toEqual({
        name: "report/seal/1",
        request: {
          op: "seal",
          sha: HEAD_SHA,
          worktreePath: "/wt-small",
          runtimeSha: HEAD_SHA,
          auditSha: HEAD_SHA,
        },
      });
      expect(new Set(stewardCalls.map((c) => c.name)).size).toBe(stewardCalls.length);

      const timeout = "the agent's turn was stopped: it was not done after 30m";
      const runSmallV3 = (agentTimeout?: string) =>
        runSim(
          v3.body(
            { requirement: "Fix typo", project: "/repo", skipAlignConfirm: true, agentTimeout },
            { id: "run-v3-recover" },
          ),
        );
      const batches = [["one", "two", "three"], ["four"]];
      const confirmed: string[][] = [];
      currentStewardHandler = (_name, request) => ({
        messages:
          request.op === "seal" ? (batches[confirmed.length] ?? []).map((text) => ({ text })) : [],
        mode: "continue",
        degraded: false,
      });
      currentAskHandler = (name, options) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        expect(name).toBe(`signoff/1/late-check/${confirmed.length + 1}`);
        confirmed.push(options.data.lateInterjections);
        return { choice: "confirm_deliver" };
      };
      expect(runSmallV3()).toMatchObject({ version: 3, deliveredSha: HEAD_SHA });
      expect(confirmed).toEqual(batches);
      const retrySteps: Array<string> = [];
      currentStewardHandler = () => ({ messages: [], mode: "continue", degraded: false });
      currentAskHandler = (name) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask: ${name}`);
      };
      currentAgentHandler = (name, opts) => {
        if (!name.startsWith("build/implement-verify/1")) return baseSmallAgent(name, opts);
        retrySteps.push(name);
        if (name === "build/implement-verify/1") {
          return { outcome: "failed", reason: timeout, thread: { threadId: "th-coder" } };
        }
        expect(opts.thread).toEqual({ threadId: "th-coder" });
        expect(opts.workspace).toBeUndefined();
        return baseSmallAgent("build/implement-verify/1", opts);
      };
      expect(runSmallV3()).toMatchObject({
        version: 3,
        deliveredSha: HEAD_SHA,
        auditMode: "heterogeneous",
      });
      expect(retrySteps).toEqual(["build/implement-verify/1", "build/implement-verify/1/retry/1"]);

      currentAskHandler = () => ({ choice: "abort" });
      expect(() => runSmallV3("30 minutes")).toThrow("WORKFLOW_STOP:");
      expect(retrySteps.slice(2)).toEqual(["build/implement-verify/1"]);

      const recoveryQuestions: Array<string> = [];
      currentAskHandler = (name, opts) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        recoveryQuestions.push(name);
        expect(opts.data.failureReason).toContain("Unit test");
        return { choice: "human_takeover" };
      };
      currentAgentHandler = (name, opts) => {
        if (!name.startsWith("build/implement-verify/1")) return baseSmallAgent(name, opts);
        const result = baseSmallAgent("build/implement-verify/1", opts);
        if (name === "build/implement-verify/1/retry/2") {
          expect(opts.thread).toEqual({ threadId: "th-coder" });
          expect(opts.brief).toContain("禁止编辑、提交、回滚任何文件");
          return result;
        }
        if (name === "build/implement-verify/1/retry/1") {
          expect(opts.brief).toContain("Unit test");
        }
        result.value.scenarioChecks[0].passed = false;
        return result;
      };
      expect(runSmallV3()).toMatchObject({ version: 3, deliveredSha: HEAD_SHA });
      expect(recoveryQuestions).toEqual(["recover/build/implement-verify/1/1"]);

      const missingThreadAsks: Array<string> = [];
      currentAgentHandler = (name, opts) => {
        if (name !== "build/implement-verify/1") return baseSmallAgent(name, opts);
        return { outcome: "failed", reason: "project unavailable" };
      };
      currentAskHandler = (name, opts) => {
        missingThreadAsks.push(name);
        if (name === "recover/build/implement-verify/1/1") return { choice: "human_takeover" };
        expect(opts.data.previousError).toContain("没有可复核的会话");
        return { choice: "abort" };
      };
      expect(() => runSmallV3()).toThrow("WORKFLOW_STOP:");
      expect(missingThreadAsks).toEqual([
        "recover/build/implement-verify/1/1",
        "recover/build/implement-verify/1/2",
      ]);

      const capturedTakeover: { opts: Record<string, any> | null } = { opts: null };
      currentAgentHandler = (name, opts) => {
        if (!name.startsWith("build/implement-verify/1")) return baseSmallAgent(name, opts);
        if (name === "build/implement-verify/1") {
          const bad = baseSmallAgent("build/implement-verify/1", opts);
          bad.value.scenarioChecks[0].passed = false;
          return bad;
        }
        if (name === "build/implement-verify/1/retry/1") {
          return { outcome: "failed", reason: "network reset" };
        }
        if (name === "build/implement-verify/1/retry/2") {
          capturedTakeover.opts = opts;
          return baseSmallAgent("build/implement-verify/1", opts);
        }
        throw new Error(`Unexpected step: ${name}`);
      };
      currentAskHandler = (name) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        if (name === "recover/build/implement-verify/1/1") return { choice: "human_takeover" };
        throw new Error(`Unexpected ask (failedThread regression!): ${name}`);
      };
      expect(runSmallV3()).toMatchObject({ version: 3, deliveredSha: HEAD_SHA });
      expect(capturedTakeover.opts?.thread).toEqual({ threadId: "th-coder" });
      expect(capturedTakeover.opts?.brief).toContain("禁止编辑、提交、回滚任何文件");

      const verifyPreSteps: Array<string> = [];
      let verifyWorkspaceSeen: Record<string, any> | null = null;
      let sealedVerifyReq: Record<string, any> | null = null;
      currentStewardHandler = (_name, request) => {
        if (request.op === "checkpoint") {
          return {
            messages: [],
            mode: "verify",
            worktreePath: "/wt-human-existing",
            branch: "human-branch",
            degraded: false,
          };
        }
        if (request.op === "seal") {
          sealedVerifyReq = request;
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      currentAgentHandler = (name, opts) => {
        verifyPreSteps.push(name);
        if (name === "build/runtime-verify/1/0") {
          verifyWorkspaceSeen = opts.workspace;
          expect(opts.thread).toBeUndefined();
          expect(opts.brief).toContain("verify");
        }
        return baseSmallAgent(name, opts);
      };
      currentAskHandler = (name) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask in verify pre-dispatch: ${name}`);
      };
      const verifyPreRes = runSmallV3();
      expect(verifyPreRes).toMatchObject({
        version: 3,
        worktreePath: "/wt-human-existing",
        branch: "human-branch",
        deliveredSha: HEAD_SHA,
      });
      expect(verifyPreSteps).toEqual([
        "align/brief/1",
        "build/runtime-verify/1/0",
        "build/spec-audit/1",
      ]);
      expect(verifyWorkspaceSeen).toEqual({
        type: "existing_worktree",
        worktreePath: "/wt-human-existing",
        branch: "human-branch",
      });
      expect(sealedVerifyReq).toEqual({
        op: "seal",
        sha: HEAD_SHA,
        worktreePath: "/wt-human-existing",
        runtimeSha: HEAD_SHA,
        auditSha: HEAD_SHA,
      });

      const verifyPostFailSteps: Array<string> = [];
      let postFailCheckpointTriggered = false;
      currentStewardHandler = (name, request) => {
        if (request.op === "checkpoint" && name.includes("post-fail")) {
          postFailCheckpointTriggered = true;
          return {
            messages: [],
            mode: "verify",
            worktreePath: "/wt-after-takeover",
            branch: "takeover-branch",
            degraded: false,
          };
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      currentAgentHandler = (name, opts) => {
        verifyPostFailSteps.push(name);
        if (name === "build/implement-verify/1") {
          return {
            outcome: "failed",
            reason: "stopped for takeover",
            thread: { threadId: "th-old-coder" },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          expect(opts.thread).toBeUndefined();
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-after-takeover",
            branch: "takeover-branch",
          });
        }
        return baseSmallAgent(name, opts);
      };
      currentAskHandler = (name) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask after takeover verify: ${name}`);
      };
      expect(runSmallV3()).toMatchObject({
        version: 3,
        worktreePath: "/wt-after-takeover",
        branch: "takeover-branch",
        deliveredSha: HEAD_SHA,
      });
      expect(postFailCheckpointTriggered).toBe(true);
      expect(verifyPostFailSteps).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "build/runtime-verify/1/0",
        "build/spec-audit/1",
      ]);

      const capturedDirChange: { retryOpts: Record<string, any> | null } = { retryOpts: null };
      currentStewardHandler = (name, request) => {
        if (request.op === "checkpoint" && name.includes("post-fail")) {
          return {
            messages: [],
            mode: "continue",
            worktreePath: "/wt-switched",
            branch: "switched-branch",
            degraded: false,
          };
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      currentAgentHandler = (name, opts) => {
        if (name === "build/implement-verify/1") {
          return { outcome: "failed", reason: timeout, thread: { threadId: "th-stale-dir" } };
        }
        if (name === "build/implement-verify/1/retry/1") {
          capturedDirChange.retryOpts = opts;
          return makeSmallAgent("/wt-switched")("build/implement-verify/1", opts);
        }
        return makeSmallAgent("/wt-switched")(name, opts);
      };
      currentAskHandler = (name) => {
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask on dir change: ${name}`);
      };
      expect(runSmallV3()).toMatchObject({
        version: 3,
        worktreePath: "/wt-switched",
        branch: "switched-branch",
        deliveredSha: HEAD_SHA,
      });
      expect(capturedDirChange.retryOpts?.thread).toBeUndefined();
      expect(capturedDirChange.retryOpts?.workspace).toEqual({
        type: "existing_worktree",
        worktreePath: "/wt-switched",
        branch: "switched-branch",
      });

      const mediumSteps: Array<string> = [];
      const capturedReworkLimit: { data: Record<string, any> | null } = { data: null };
      let reworkLimitChoices: Array<string> = [];
      let reworkLimitAskCount = 0;
      diskHead = HEAD_SHA;
      currentStewardHandler = () => ({ messages: [], mode: "continue", degraded: false });
      currentAgentHandler = (name, opts) => {
        mediumSteps.push(name);
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-steward-m" },
            value: {
              summary: "Medium task",
              goalPoints: ["Goal A"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["Contract test"],
              planRationale: "medium",
              scopeSignals: {
                estimatedFiles: 4,
                crossModule: true,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name.startsWith("design/proposal/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-rev-1" },
            value: {
              summary: "Design ready",
              architectureHighlights: ["Modular"],
              risksFound: [],
              recommendations: [],
              needsBusinessDecision: false,
              implementationBrief: "Implement Goal A",
            },
          };
        }
        if (name.startsWith("build/implement/")) {
          if (name === "build/implement/2") diskHead = SECOND_SHA;
          if (name === "build/implement/3/retry/1") {
            expect(opts.brief).toContain("blocking on build/spec-audit/2");
            diskHead = THIRD_SHA;
          }
          return {
            outcome: "done",
            thread: { threadId: "th-coder-m" },
            value: {
              worktreePath: "/wt-medium",
              branch: "chief-steward/run-v3-med",
              commitSha: diskHead,
              workingTreeClean: true,
              summary: "Implemented",
              filesChanged: ["src/foo.ts"],
              subStepsSummary: ["Done"],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-m" },
            value: {
              commitSha: diskHead,
              workingTreeClean: true,
              passed: true,
              summary: "False pass",
              scenarioChecks: [{ label: "Contract test", passed: false }],
            },
          };
        }
        if (name.startsWith("build/runtime-verify/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-m" },
            value: {
              commitSha: diskHead,
              workingTreeClean: true,
              passed: true,
              summary: "All green",
              scenarioChecks: [{ label: "Contract test", passed: true }],
            },
          };
        }
        if (name.startsWith("build/spec-audit/")) {
          return {
            outcome: "done",
            thread: { threadId: "th-auditor-m" },
            value: {
              verdict: "blocked",
              reviewedCommitSha: diskHead,
              summary: "Still blocked",
              blockingFindings: [`blocking on ${name}`],
              advisoryNotes: [],
              auditHighlights: [],
            },
          };
        }
        throw new Error(`Unexpected medium v3 step: ${name}`);
      };
      currentAskHandler = (name, opts) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name.startsWith("recover/build/rework-limit/")) {
          reworkLimitAskCount += 1;
          if (reworkLimitAskCount === 1) {
            capturedReworkLimit.data = opts.data;
            reworkLimitChoices = (opts.choices as Array<{ readonly value: string }>).map(
              (c) => c.value,
            );
            return { choice: "human_takeover" };
          }
          expect(opts.data.previousError).toContain("禁止人工跳过终审");
          return { choice: "abort" };
        }
        throw new Error(`Unexpected medium v3 ask: ${name}`);
      };
      expect(() =>
        runSim(
          v3.body(
            {
              requirement: "Medium task",
              project: "/repo",
              requestedTier: "medium",
              team: {
                coder: { instanceId: "inst-a", model: "gemini-4-hydrogen" },
                auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
              },
            },
            { id: "run-v3-med" },
          ),
        ),
      ).toThrow("WORKFLOW_STOP:");
      expect(mediumSteps).toContain("build/runtime-verify/1/1/retry/1");
      expect(mediumSteps).toContain("build/implement/3/retry/1");
      expect(mediumSteps).toContain("build/runtime-verify/3/0/retry/1");
      expect(mediumSteps).toContain("build/spec-audit/3/retry/1");
      expect(capturedReworkLimit.data?.canApproveWithRisks).toBe(false);
      expect(reworkLimitChoices).not.toContain("human_takeover");

      diskHead = HEAD_SHA;
      const capturedCrossCycle: {
        coderOpts: Record<string, any> | null;
        auditorOpts: Record<string, any> | null;
      } = { coderOpts: null, auditorOpts: null };
      const crossCycleSteps: Array<string> = [];
      currentStewardHandler = (name, request) => {
        if (request.op === "checkpoint" && name.includes("build/implement-verify/2/pre")) {
          return {
            messages: [],
            mode: "continue",
            worktreePath: "/wt-cycle2-new",
            branch: "branch-cycle2-new",
            degraded: false,
          };
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      currentAgentHandler = (name, opts) => {
        crossCycleSteps.push(name);
        if (name === "align/brief/1") return baseSmallAgent(name, opts);
        if (name === "build/implement-verify/1") {
          return makeSmallAgent("/wt-cycle1")(name, opts);
        }
        if (name === "build/spec-audit/1") {
          return { outcome: "failed", reason: timeout, thread: { threadId: "th-aud-c1" } };
        }
        if (name === "build/spec-audit/1/retry/1") {
          expect(opts.thread).toEqual({ threadId: "th-aud-c1" });
          return {
            outcome: "done",
            thread: { threadId: "th-aud-c1" },
            value: {
              verdict: "blocked",
              reviewedCommitSha: diskHead,
              summary: "Needs rework",
              blockingFindings: ["Fix edge case"],
              advisoryNotes: [],
              auditHighlights: [],
            },
          };
        }
        if (name === "build/implement-verify/2") {
          capturedCrossCycle.coderOpts = opts;
          return makeSmallAgent("/wt-cycle2-new")(name, opts);
        }
        if (name === "build/spec-audit/2") {
          capturedCrossCycle.auditorOpts = opts;
          return {
            outcome: "done",
            thread: { threadId: "th-aud-c2" },
            value: {
              verdict: "approved",
              reviewedCommitSha: diskHead,
              summary: "Approved on new dir",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: [],
            },
          };
        }
        throw new Error(`Unexpected cross-cycle step: ${name}`);
      };
      currentAskHandler = (name) => {
        if (name === "signoff/2") return { choice: "accept_local" };
        throw new Error(`Unexpected cross-cycle ask: ${name}`);
      };
      const crossCycleRes = runSmallV3();
      expect(crossCycleRes).toMatchObject({
        version: 3,
        cycle: 2,
        worktreePath: "/wt-cycle2-new",
        branch: "branch-cycle2-new",
        deliveredSha: HEAD_SHA,
      });
      expect(crossCycleSteps).toContain("build/spec-audit/1/retry/1");
      expect(capturedCrossCycle.coderOpts?.thread).toBeUndefined();
      expect(capturedCrossCycle.coderOpts?.workspace).toEqual({
        type: "existing_worktree",
        worktreePath: "/wt-cycle2-new",
        branch: "branch-cycle2-new",
      });
      expect(capturedCrossCycle.auditorOpts?.thread).toBeUndefined();
      expect(capturedCrossCycle.auditorOpts?.workspace).toEqual({
        type: "existing_worktree",
        worktreePath: "/wt-cycle2-new",
        branch: "branch-cycle2-new",
      });
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("handles chief-steward@3 STEWARD_DEVELOPMENT_LIMIT long-task splitting, nested subdivision, full acceptance, and non-long-task recovery", async () => {
    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "steward"; readonly name: string; readonly request: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    let currentAgentHandler: (name: string, opts: Record<string, any>) => any = () => ({});
    let currentAskHandler: (name: string, opts: Record<string, any>) => any = () => ({});
    let currentStewardHandler: (name: string, request: Record<string, any>) => any = () => ({
      messages: [],
      mode: "continue",
      degraded: false,
    });
    let stepOrder: Array<string> = [];

    const runSim = (eff: SimEffect): any => {
      switch (eff._tag) {
        case "sync":
          return eff.fn();
        case "succeed":
          return eff.val;
        case "fail":
          throw eff.err instanceof Error ? eff.err : new Error(String(eff.err));
        case "noop":
          return undefined;
        case "stop":
          throw new Error(`WORKFLOW_STOP:${eff.reason}`);
        case "all":
          return eff.items.map((item) => runSim(item));
        case "step":
          stepOrder.push(`step:${eff.name}`);
          return runSim(eff.eff);
        case "gen": {
          const iter = eff.body();
          let step = iter.next();
          while (!step.done) {
            const val = runSim(step.value as SimEffect);
            step = iter.next(val);
          }
          return step.value;
        }
        case "agent":
          stepOrder.push(`agent:${eff.name}`);
          return currentAgentHandler(eff.name, eff.opts);
        case "ask":
          stepOrder.push(`ask:${eff.name}`);
          return Option.some(currentAskHandler(eff.name, eff.opts));
        case "wait":
          return Option.none();
        case "steward":
          stepOrder.push(`steward:${eff.name}:${String(eff.request.op)}`);
          return currentStewardHandler(eff.name, eff.request);
      }
    };

    const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
      mode: "strip",
    });
    const g = globalThis as Record<string, unknown>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    g.Effect = {
      gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
      all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
      sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
      succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
      fail: (err: unknown) => makeSim({ _tag: "fail", err }),
    };
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
        name,
        ...options,
        body,
      }),
      step: Object.assign(
        (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
        {
          try: (name: string, _opts: unknown, eff: SimEffect) =>
            makeSim({ _tag: "step", name, eff }),
        },
      ),
      agent: Object.assign(
        (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
        {
          try: (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
        },
      ),
      ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
      wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
      steward: (name: string, request: Record<string, any>) =>
        makeSim({ _tag: "steward", name, request }),
      stop: (reason: string) => makeSim({ _tag: "stop", reason }),
      title: () => makeSim({ _tag: "noop" }),
      tags: () => makeSim({ _tag: "noop" }),
    };

    const BASE_SHA = "1111111111111111111111111111111111111111";
    const SHA_P1 = "2222222222222222222222222222222222222222";
    const SHA_P3 = "3333333333333333333333333333333333333333";
    const SHA_P4 = "4444444444444444444444444444444444444444";
    const SHA_FINAL = "5555555555555555555555555555555555555555";
    const LIMIT_REASON =
      "the agent's turn was stopped: it was not done after 2h (STEWARD_DEVELOPMENT_LIMIT)";

    let diskHead = SHA_P1;
    let diskClean = true;
    const mockDiffFiles: Array<Record<string, unknown>> = [
      { path: "src/moduleA.ts", status: "M", additions: 24, deletions: 4, category: "production" },
      { path: "src/moduleB.ts", status: "A", additions: 30, deletions: 0, category: "production" },
    ];
    g.__chiefStewardGitInspector = () => ({
      ok: true,
      headSha: diskHead,
      clean: diskClean,
      error: null,
    });
    g.__chiefStewardV2GitMock = {
      resolveBaseRef: () => ({ baseRef: "main", initialBaseCommitSha: BASE_SHA }),
      captureBaseCommit: () => BASE_SHA,
      inspectDiff: () => ({ ok: true, files: mockDiffFiles }),
      inspectDiffNameOnly: () => mockDiffFiles.map((f) => String(f.path)),
    };

    try {
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: Record<string, any>;
      };
      const internal = evaluated.__chiefStewardInternal;
      const v2 = internal.definitionV2 as {
        readonly body: (p: any, r: { readonly id: string }) => SimEffect;
      };
      const v3 = internal.definitionV3 as {
        readonly body: (p: any, r: { readonly id: string }) => SimEffect;
      };

      expect(internal.isDevelopmentLimitReason(LIMIT_REASON)).toBe(true);
      expect(internal.isDevelopmentLimitReason(`provider error: ${LIMIT_REASON}`)).toBe(false);
      expect(
        internal.isDevelopmentLimitReason(
          "the agent's turn was stopped: it was not done after 30m",
        ),
      ).toBe(false);
      expect(internal.isEligibleDevelopmentLimitStep("build/implement/1")).toBe(true);
      expect(internal.isEligibleDevelopmentLimitStep("build/implement-verify/2")).toBe(true);
      expect(internal.isEligibleDevelopmentLimitStep("build/ce-tests/1")).toBe(true);
      expect(internal.isEligibleDevelopmentLimitStep("build/runtime-verify/1/0")).toBe(true);
      expect(internal.isEligibleDevelopmentLimitStep("build/runtime-verify/2/3")).toBe(true);
      expect(internal.isEligibleDevelopmentLimitStep("build/spec-audit/1")).toBe(false);
      expect(internal.isEligibleDevelopmentLimitStep("align/brief/1")).toBe(false);
      expect(internal.isEligibleDevelopmentLimitStep("design/proposal/1/arch-a")).toBe(false);
      expect(internal.formatDevelopmentReviewStepName("build/implement/1", 1)).toBe(
        "development-review/build/implement/1/1",
      );
      expect(internal.formatDevelopmentPartStepName("build/implement/1", 2)).toBe(
        "build/implement/1/part/2",
      );

      expect(
        internal.validateDevelopmentLimitReview({
          raw: {
            verdict: "long_task",
            summary: "No verified disk progress",
            hasVerifiedProgress: false,
            observedProgressSummary: "",
            remainingPoints: [
              { id: "p1", title: "Part 1", scope: "Scope 1", acceptanceCriteria: ["test"] },
            ],
          },
          remainingPartBudget: 5,
          completedPoints: [],
        }),
      ).toMatchObject({ ok: false, verdict: "invalid_review" });

      expect(
        internal.validateDevelopmentLimitReview({
          raw: {
            verdict: "long_task",
            summary: "Duplicate scope",
            hasVerifiedProgress: true,
            observedProgressSummary: "Committed API",
            remainingPoints: [
              { id: "p1", title: "Part A", scope: "Same scope", acceptanceCriteria: ["c1"] },
              { id: "p2", title: "Part B", scope: "Same scope", acceptanceCriteria: ["c2"] },
            ],
          },
          remainingPartBudget: 5,
          completedPoints: [],
        }),
      ).toMatchObject({ ok: false, verdict: "invalid_review" });

      expect(
        internal.validateDevelopmentLimitReview({
          raw: {
            verdict: "long_task",
            summary: "Unnarrowed timed-out point",
            hasVerifiedProgress: true,
            observedProgressSummary: "Partial edits",
            remainingPoints: [
              {
                id: "p2",
                title: "Module B",
                scope: "Implement Module B",
                acceptanceCriteria: ["t1"],
              },
              {
                id: "p3",
                title: "Module C",
                scope: "Implement Module C",
                acceptanceCriteria: ["t2"],
              },
            ],
          },
          remainingPartBudget: 5,
          completedPoints: [],
          timedOutPoint: {
            id: "p2",
            title: "Module B",
            scope: "Implement Module B",
            acceptanceCriteria: ["t1"],
          },
        }),
      ).toMatchObject({ ok: false, verdict: "invalid_review" });

      expect(
        internal.validateDevelopmentLimitReview({
          raw: {
            verdict: "needs_decision",
            summary: "Need schema choice",
            hasVerifiedProgress: true,
            observedProgressSummary: "Analyzed modules",
            blockerReason: "Storage engine choice required",
            decisionQuestions: ["Use SQLite or Redis?"],
            remainingPoints: [],
          },
          remainingPartBudget: 5,
          completedPoints: [],
        }),
      ).toMatchObject({
        ok: false,
        verdict: "needs_decision",
        findings: ["Storage engine choice required", "待决策：Use SQLite or Redis?"],
      });

      const stewardModel = { instanceId: "inst-steward", model: "claude-opus-4-6" };
      const coderModel = { instanceId: "inst-coder", model: "gemini-4-hydrogen" };
      const auditorModel = { instanceId: "inst-auditor", model: "gpt-6.2-sol" };

      const longTaskCalls: Array<{ readonly name: string; readonly opts: Record<string, any> }> =
        [];
      stepOrder = [];
      diskHead = BASE_SHA;
      diskClean = false;
      currentStewardHandler = (name, request) => {
        if (request.op === "checkpoint" && name.includes("build/implement/1/post-fail")) {
          return {
            messages: [],
            mode: "continue",
            worktreePath: "/wt-long-trusted",
            branch: "chief-steward/long-branch",
            degraded: false,
          };
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      currentAskHandler = (name) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask in long-task scenario: ${name}`);
      };
      currentAgentHandler = (name, opts) => {
        longTaskCalls.push({ name, opts });
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-steward-align" },
            value: {
              summary: "Implement modules A and B",
              goalPoints: ["Module A", "Module B"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["vp test run"],
              planRationale: "medium",
              scopeSignals: {
                estimatedFiles: 4,
                crossModule: true,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name === "design/proposal/1/arch-a") {
          return {
            outcome: "done",
            thread: { threadId: "th-rev-a" },
            value: {
              summary: "Design ready",
              architectureHighlights: ["Clean split"],
              risksFound: [],
              recommendations: [],
              needsBusinessDecision: false,
              implementationBrief: "Build Module A and Module B with full tests.",
            },
          };
        }
        if (name === "build/implement/1") {
          return {
            outcome: "failed",
            reason: LIMIT_REASON,
            thread: { threadId: "th-coder-exhausted" },
          };
        }
        if (name === "development-review/build/implement/1/1") {
          expect(opts.interactionMode).toBe("plan");
          expect(opts.model).toEqual(stewardModel);
          expect(opts.thread).toBeUndefined();
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-long-trusted",
            branch: "chief-steward/long-branch",
          });
          return {
            outcome: "done",
            thread: { threadId: "th-review-1" },
            value: {
              verdict: "long_task",
              summary: "Verified scaffold progress; split remaining work into 2 bounded parts",
              hasVerifiedProgress: true,
              observedProgressSummary: "Scaffolded shared types and partial module A in worktree",
              remainingPoints: [
                {
                  id: "pt-a",
                  title: "Complete Module A",
                  scope: "Finish Module A logic and unit tests",
                  acceptanceCriteria: ["Module A unit tests pass"],
                },
                {
                  id: "pt-b",
                  title: "Complete Module B",
                  scope: "Implement Module B API and integration handlers",
                  acceptanceCriteria: ["Module B API and tests pass"],
                },
              ],
            },
          };
        }
        if (name === "build/implement/1/part/1") {
          expect(opts.thread).toBeUndefined();
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-long-trusted",
            branch: "chief-steward/long-branch",
          });
          diskHead = SHA_P1;
          diskClean = true;
          return {
            outcome: "done",
            thread: { threadId: "th-part-1" },
            value: {
              pointId: "pt-a",
              partCompleted: false,
              worktreePath: "/wt-long-trusted",
              branch: "chief-steward/long-branch",
              commitSha: SHA_P1,
              workingTreeClean: true,
              summary: "Still fixing one Module A edge case",
              filesChanged: ["src/moduleA.ts"],
              verificationChecks: [{ label: "Module A unit test", passed: false }],
            },
          };
        }
        if (name === "build/implement/1/part/1/retry/1") {
          expect(opts.thread).toEqual({ threadId: "th-part-1" });
          diskHead = SHA_P1;
          diskClean = true;
          return {
            outcome: "done",
            thread: { threadId: "th-part-1" },
            value: {
              pointId: "pt-a",
              partCompleted: true,
              worktreePath: "/wt-long-trusted",
              branch: "chief-steward/long-branch",
              commitSha: SHA_P1,
              workingTreeClean: true,
              summary: "Completed Module A and verified tests",
              filesChanged: ["src/moduleA.ts"],
              verificationChecks: [{ label: "Module A unit test", passed: true }],
            },
          };
        }
        if (name === "build/implement/1/part/2") {
          expect(opts.thread).toBeUndefined();
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-long-trusted",
            branch: "chief-steward/long-branch",
          });
          return {
            outcome: "failed",
            reason: LIMIT_REASON,
            thread: { threadId: "th-part-2-exhausted" },
          };
        }
        if (name === "development-review/build/implement/1/2") {
          expect(opts.interactionMode).toBe("plan");
          expect(opts.model).toEqual(stewardModel);
          expect(opts.thread).toBeUndefined();
          expect(opts.brief).toContain("pt-a");
          expect(opts.brief).toContain("pt-b");
          return {
            outcome: "done",
            thread: { threadId: "th-review-2" },
            value: {
              verdict: "long_task",
              summary: "Subdivide remaining Module B work into storage and handler slices",
              hasVerifiedProgress: true,
              observedProgressSummary: "Module B schema added; handlers and tests remain",
              remainingPoints: [
                {
                  id: "pt-b1",
                  title: "Module B Storage",
                  scope: "Complete Module B storage adapter and unit tests",
                  acceptanceCriteria: ["Storage adapter tests pass"],
                },
                {
                  id: "pt-b2",
                  title: "Module B Handlers",
                  scope: "Complete Module B handlers and contract tests",
                  acceptanceCriteria: ["Handler contract tests pass"],
                },
              ],
            },
          };
        }
        if (name === "build/implement/1/part/3") {
          diskHead = SHA_P3;
          diskClean = true;
          return {
            outcome: "done",
            thread: { threadId: "th-part-3" },
            value: {
              pointId: "pt-b1",
              partCompleted: true,
              worktreePath: "/wt-long-trusted",
              branch: "chief-steward/long-branch",
              commitSha: SHA_P3,
              workingTreeClean: true,
              summary: "Completed Module B storage",
              filesChanged: ["src/moduleB.ts"],
              verificationChecks: [{ label: "Storage tests", passed: true }],
            },
          };
        }
        if (name === "build/implement/1/part/4") {
          diskHead = SHA_P4;
          diskClean = true;
          return {
            outcome: "done",
            thread: { threadId: "th-part-4" },
            value: {
              pointId: "pt-b2",
              partCompleted: true,
              worktreePath: "/wt-long-trusted",
              branch: "chief-steward/long-branch",
              commitSha: SHA_P4,
              workingTreeClean: true,
              summary: "Completed Module B handlers",
              filesChanged: ["src/moduleB.ts"],
              verificationChecks: [{ label: "Handler tests", passed: true }],
            },
          };
        }
        if (name === "build/implement/1/part/5") {
          expect(opts.thread).toBeUndefined();
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-long-trusted",
            branch: "chief-steward/long-branch",
          });
          expect(opts.brief).toContain("最终全量验收");
          diskHead = SHA_FINAL;
          diskClean = true;
          return {
            outcome: "done",
            thread: { threadId: "th-part-final" },
            value: {
              worktreePath: "/wt-long-trusted",
              branch: "chief-steward/long-branch",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              summary: "Full integration verified across Module A and Module B",
              filesChanged: ["src/moduleA.ts", "src/moduleB.ts"],
              subStepsSummary: ["Module A", "Module B storage", "Module B handlers", "Full check"],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          return {
            outcome: "done",
            thread: { threadId: "th-part-final" },
            value: {
              passed: true,
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "All checks green",
              scenarioChecks: [{ label: "Full test suite", passed: true }],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          expect(opts.interactionMode).toBe("plan");
          return {
            outcome: "done",
            thread: { threadId: "th-auditor-final" },
            value: {
              verdict: "approved",
              reviewedCommitSha: SHA_FINAL,
              summary: "Independent audit approved full delivery",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: ["Full diff matches spec"],
            },
          };
        }
        throw new Error(`Unexpected agent step in long-task scenario: ${name}`);
      };

      const longTaskRes = runSim(
        v3.body(
          {
            requirement: "Implement modules A and B",
            project: "/repo",
            requestedTier: "medium",
            team: {
              steward: stewardModel,
              coder: coderModel,
              auditor: auditorModel,
              reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
            },
          },
          { id: "run-v3-long-split" },
        ),
      );

      expect(longTaskRes).toMatchObject({
        version: 3,
        worktreePath: "/wt-long-trusted",
        branch: "chief-steward/long-branch",
        deliveredSha: SHA_FINAL,
        signoffChoice: "accept_local",
      });
      expect(longTaskRes.actualWriters).toEqual([toModelKey(coderModel)]);
      expect(longTaskRes.actualWriters).not.toContain(toModelKey(stewardModel));

      const longAgentNames = longTaskCalls.map((c) => c.name);
      expect(longAgentNames).toEqual([
        "align/brief/1",
        "design/proposal/1/arch-a",
        "build/implement/1",
        "development-review/build/implement/1/1",
        "build/implement/1/part/1",
        "build/implement/1/part/1/retry/1",
        "build/implement/1/part/2",
        "development-review/build/implement/1/2",
        "build/implement/1/part/3",
        "build/implement/1/part/4",
        "build/implement/1/part/5",
        "build/runtime-verify/1/0",
        "build/spec-audit/1",
      ]);
      expect(longAgentNames).not.toContain("build/implement/1/retry/1");
      expect(longAgentNames).not.toContain("build/implement/1/part/2/retry/1");
      const postFailIdx = stepOrder.findIndex((s) =>
        s.startsWith("steward:steward/checkpoint/build/implement/1/post-fail/"),
      );
      const review1Idx = stepOrder.indexOf("agent:development-review/build/implement/1/1");
      expect(postFailIdx).toBeGreaterThan(-1);
      expect(review1Idx).toBeGreaterThan(postFailIdx);
      const part2PostFailIdx = stepOrder.findIndex((s) =>
        s.startsWith("steward:steward/checkpoint/build/implement/1/part/2/post-fail/"),
      );
      const review2Idx = stepOrder.indexOf("agent:development-review/build/implement/1/2");
      expect(part2PostFailIdx).toBeGreaterThan(-1);
      expect(review2Idx).toBeGreaterThan(part2PostFailIdx);
      expect(stepOrder).toContain("step:git-check/build/implement/1/part/1/retry/1");
      expect(stepOrder).toContain("step:git-check/build/implement/1/part/5");

      const largeSteps: Array<string> = [];
      stepOrder = [];
      diskHead = SHA_FINAL;
      diskClean = true;
      currentStewardHandler = () => ({
        messages: [],
        mode: "continue",
        worktreePath: "/wt-large-ce",
        branch: "chief-steward/large-ce",
        degraded: false,
      });
      currentAskHandler = (name) => {
        if (name === "align/confirm/1") return { choice: "confirm" };
        if (name === "decision/1") return { choice: "approve", reason: "opt1" };
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask in large ce+verify split scenario: ${name}`);
      };
      currentAgentHandler = (name, opts) => {
        largeSteps.push(name);
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-st-l" },
            value: {
              summary: "Large concurrent feature",
              goalPoints: ["State safety", "Runtime verify"],
              assumptions: [],
              outOfScope: [],
              crossReview: true,
              formalVerify: true,
              tlaScope: "Queue lock",
              verifyPlan: ["CE suite", "Full tests"],
              planRationale: "large",
              scopeSignals: {
                estimatedFiles: 18,
                crossModule: true,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: true,
                touchesBillingOrMigration: false,
                touchesPublicContract: true,
              },
            },
          };
        }
        if (name.startsWith("design/proposal/1/")) {
          return {
            outcome: "done",
            thread: { threadId: `th-${name}` },
            value: {
              summary: "proposal",
              architectureHighlights: ["safe"],
              risksFound: [],
              recommendations: [],
            },
          };
        }
        if (name.startsWith("design/cross-review/1/")) {
          return {
            outcome: "done",
            thread: { threadId: `th-${name}` },
            value: {
              summary: "reviewed",
              interceptedRisks: [],
              consensusPoints: ["ok"],
              openBusinessQuestions: [],
            },
          };
        }
        if (name === "design/tla/1/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-tla" },
            value: {
              converged: true,
              statesChecked: 1000,
              summary: "converged",
              counterexamples: [{ id: "CE-1", title: "Race guard", mitigation: "Lock" }],
              mitigationsApplied: ["Lock"],
            },
          };
        }
        if (name === "design/synthesis/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-st-l" },
            value: {
              headline: "Plan",
              crossReviewBullet: "ok",
              interceptedRisksCount: 1,
              highlights: [],
              decisionPrompt: "approve?",
              decisionRationale: "safe",
              decisionOptions: [
                { id: "opt1", title: "Option 1", recommended: true, description: "d" },
              ],
              implementationBrief: "Build safely",
            },
          };
        }
        if (name === "build/implement/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-l" },
            value: {
              worktreePath: "/wt-large-ce",
              branch: "chief-steward/large-ce",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              summary: "implemented",
              filesChanged: ["src/moduleA.ts"],
              subStepsSummary: ["done"],
            },
          };
        }
        if (name === "build/ce-tests/1") {
          return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-coder-l" } };
        }
        if (name === "development-review/build/ce-tests/1/1") {
          expect(opts.interactionMode).toBe("plan");
          expect(opts.model).toEqual(stewardModel);
          return {
            outcome: "done",
            thread: { threadId: "th-rev-ce" },
            value: {
              verdict: "long_task",
              summary: "Split remaining CE test",
              hasVerifiedProgress: true,
              observedProgressSummary: "Harness created",
              remainingPoints: [
                {
                  id: "ce-pt-1",
                  title: "CE-1 test",
                  scope: "Add deterministic CE-1 test",
                  acceptanceCriteria: ["CE-1 passes"],
                },
              ],
            },
          };
        }
        if (name === "build/ce-tests/1/part/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-ce-p1" },
            value: {
              pointId: "ce-pt-1",
              partCompleted: true,
              worktreePath: "/wt-large-ce",
              branch: "chief-steward/large-ce",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              summary: "Added CE-1 test",
              filesChanged: ["src/moduleB.ts"],
              verificationChecks: [{ label: "CE-1 test", passed: true }],
            },
          };
        }
        if (name === "build/ce-tests/1/part/2") {
          return {
            outcome: "done",
            thread: { threadId: "th-ce-final" },
            value: {
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              allPassed: true,
              summary: "All CE tests green",
              testFiles: ["src/moduleB.ts"],
              coveredCaseIds: ["CE-1"],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-ce-final" } };
        }
        if (name === "development-review/build/runtime-verify/1/0/1") {
          expect(opts.interactionMode).toBe("plan");
          expect(opts.model).toEqual(stewardModel);
          return {
            outcome: "done",
            thread: { threadId: "th-rev-rv" },
            value: {
              verdict: "long_task",
              summary: "Split remaining verify checks",
              hasVerifiedProgress: true,
              observedProgressSummary: "Unit suite passed; contract checks remain",
              remainingPoints: [
                {
                  id: "rv-pt-1",
                  title: "Contract checks",
                  scope: "Run contract verification checks",
                  acceptanceCriteria: ["Contract suite green"],
                },
              ],
            },
          };
        }
        if (name === "build/runtime-verify/1/0/part/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-rv-p1" },
            value: {
              pointId: "rv-pt-1",
              partCompleted: true,
              worktreePath: "/wt-large-ce",
              branch: "chief-steward/large-ce",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              summary: "Contract checks passed",
              filesChanged: [],
              verificationChecks: [{ label: "Contract suite", passed: true }],
            },
          };
        }
        if (name === "build/runtime-verify/1/0/part/2") {
          return {
            outcome: "done",
            thread: { threadId: "th-rv-final" },
            value: {
              passed: true,
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              ceTestsIncludedPassed: true,
              summary: "Full runtime verify green",
              scenarioChecks: [
                { label: "CE-1", passed: true },
                { label: "Contract suite", passed: true },
              ],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud-l" },
            value: {
              verdict: "approved",
              reviewedCommitSha: SHA_FINAL,
              summary: "Approved",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: ["Verified"],
              requirementCoverage: [
                { goalIndex: 0, status: "verified", evidenceFiles: ["src/moduleA.ts"], note: "ok" },
                { goalIndex: 1, status: "verified", evidenceFiles: ["src/moduleB.ts"], note: "ok" },
              ],
            },
          };
        }
        throw new Error(`Unexpected large step: ${name}`);
      };

      const largeRes = runSim(
        v3.body(
          {
            requirement: "Large concurrent feature",
            project: "/repo",
            requestedTier: "large",
            team: {
              steward: stewardModel,
              coder: coderModel,
              auditor: auditorModel,
              reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
            },
          },
          { id: "run-v3-large-split" },
        ),
      );
      expect(largeRes).toMatchObject({ version: 3, deliveredSha: SHA_FINAL });
      expect(largeSteps).toContain("development-review/build/ce-tests/1/1");
      expect(largeSteps).toContain("build/ce-tests/1/part/1");
      expect(largeSteps).toContain("build/ce-tests/1/part/2");
      expect(largeSteps).toContain("development-review/build/runtime-verify/1/0/1");
      expect(largeSteps).toContain("build/runtime-verify/1/0/part/1");
      expect(largeSteps).toContain("build/runtime-verify/1/0/part/2");

      const runSmallLimitScenario = (
        reviewHandler: (name: string, opts: Record<string, any>) => any,
        askAnswers: ReadonlyArray<{ readonly choice: string; readonly reason?: string }>,
        postFailMode: "continue" | "verify" = "continue",
      ) => {
        const seenAgents: Array<string> = [];
        const seenAsks: Array<{
          readonly name: string;
          readonly choices: ReadonlyArray<string>;
          readonly data: Record<string, any>;
        }> = [];
        let askIdx = 0;
        stepOrder = [];
        diskHead = SHA_FINAL;
        diskClean = true;
        currentStewardHandler = (name, request) => {
          if (request.op === "checkpoint" && name.includes("post-fail")) {
            return {
              messages: [],
              mode: postFailMode,
              worktreePath: "/wt-small-limit",
              branch: "chief-steward/small-limit",
              degraded: false,
            };
          }
          return { messages: [], mode: "continue", degraded: false };
        };
        currentAskHandler = (name, opts) => {
          const choiceValues = (
            opts.choices as ReadonlyArray<string | { readonly value: string }>
          ).map((c) => (typeof c === "string" ? c : c.value));
          seenAsks.push({ name, choices: choiceValues, data: opts.data });
          if (name === "signoff/1") return { choice: "accept_local" };
          const next = askAnswers[askIdx++];
          if (!next) throw new Error(`No queued answer for ask ${name}`);
          return next;
        };
        currentAgentHandler = (name, opts) => {
          seenAgents.push(name);
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-s" },
              value: {
                summary: "Small change",
                goalPoints: ["Small goal"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["unit test"],
                planRationale: "small",
                scopeSignals: {
                  estimatedFiles: 1,
                  crossModule: false,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: false,
                },
              },
            };
          }
          if (name === "build/implement-verify/1") {
            return {
              outcome: "failed",
              reason: LIMIT_REASON,
              thread: { threadId: "th-coder-small-limit" },
            };
          }
          if (name === "build/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-verify-s" },
              value: {
                passed: true,
                commitSha: SHA_FINAL,
                workingTreeClean: true,
                ceTestsIncludedPassed: false,
                summary: "Verified",
                scenarioChecks: [{ label: "Unit test", passed: true }],
              },
            };
          }
          if (name === "build/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-aud-s" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_FINAL,
                summary: "Approved",
                blockingFindings: [],
                advisoryNotes: [],
                auditHighlights: ["Clean"],
              },
            };
          }
          return reviewHandler(name, opts);
        };
        let result: any = null;
        let stoppedError: string | null = null;
        try {
          result = runSim(
            v3.body(
              {
                requirement: "Small task",
                project: "/repo",
                skipAlignConfirm: true,
                team: {
                  steward: stewardModel,
                  coder: coderModel,
                  auditor: auditorModel,
                },
              },
              { id: "run-v3-small-limit" },
            ),
          );
        } catch (cause) {
          stoppedError = cause instanceof Error ? cause.message : String(cause);
        }
        return { seenAgents, seenAsks, result, stoppedError };
      };

      const stuckRun = runSmallLimitScenario(
        (name, opts) => {
          if (name === "development-review/build/implement-verify/1/1") {
            expect(opts.interactionMode).toBe("plan");
            expect(opts.model).toEqual(stewardModel);
            return {
              outcome: "done",
              thread: { threadId: "th-rev-stuck" },
              value: {
                verdict: "stuck",
                summary: "Repeatedly failed on same mock port conflict",
                hasVerifiedProgress: false,
                observedProgressSummary: "No clean progress",
                blockerReason: "Test fixture port loop",
                remainingPoints: [],
              },
            };
          }
          throw new Error(`Unexpected step in stuck scenario: ${name}`);
        },
        [
          { choice: "retry_same" },
          {
            choice: "switch_model",
            reason: JSON.stringify({ instanceId: "inst-alt", model: "alt-model" }),
          },
          { choice: "human_takeover" },
          { choice: "abort" },
        ],
      );
      expect(stuckRun.stoppedError).toContain("WORKFLOW_STOP:");
      expect(stuckRun.seenAgents).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "development-review/build/implement-verify/1/1",
      ]);
      expect(stuckRun.seenAgents).not.toContain("build/implement-verify/1/retry/1");
      expect(stuckRun.seenAgents).not.toContain("build/implement-verify/1/part/1");
      expect(stuckRun.seenAsks.map((a) => a.name)).toEqual([
        "recover/build/implement-verify/1/1",
        "recover/build/implement-verify/1/2",
        "recover/build/implement-verify/1/3",
        "recover/build/implement-verify/1/4",
      ]);
      expect(stuckRun.seenAsks[0]?.choices).not.toContain("retry_same");
      expect(stuckRun.seenAsks[0]?.choices).not.toContain("switch_model");
      expect(stuckRun.seenAsks[0]?.data.failureReason).toContain("stuck");
      expect(stuckRun.seenAsks[1]?.data.previousError).toContain("不允许重开同名步骤");
      expect(stuckRun.seenAsks[2]?.data.previousError).toContain("不允许重开同名步骤");
      expect(stuckRun.seenAsks[3]?.data.previousError).toContain("verify");

      const needsDecisionRun = runSmallLimitScenario(
        (name) => {
          if (name === "development-review/build/implement-verify/1/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-rev-dec" },
              value: {
                verdict: "needs_decision",
                summary: "Product ambiguity",
                hasVerifiedProgress: true,
                observedProgressSummary: "Drafted core logic",
                blockerReason: "Need confirmation on fallback policy",
                decisionQuestions: ["Fallback to cache or fail closed?"],
                remainingPoints: [],
              },
            };
          }
          throw new Error(`Unexpected step in needs_decision scenario: ${name}`);
        },
        [{ choice: "abort" }],
      );
      expect(needsDecisionRun.stoppedError).toContain("WORKFLOW_STOP:");
      expect(needsDecisionRun.seenAsks[0]?.data.failureReason).toContain("needs_decision");
      expect(needsDecisionRun.seenAsks[0]?.data.blockingFindings).toContain(
        "待决策：Fallback to cache or fail closed?",
      );

      const cannotSplitRun = runSmallLimitScenario(
        (name) => {
          if (name === "development-review/build/implement-verify/1/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-rev-cant" },
              value: {
                verdict: "cannot_split",
                summary: "Atomic schema migration cannot be safely sliced",
                hasVerifiedProgress: true,
                observedProgressSummary: "Migration partially drafted",
                blockerReason: "Atomic migration",
                remainingPoints: [],
              },
            };
          }
          throw new Error(`Unexpected step in cannot_split scenario: ${name}`);
        },
        [{ choice: "abort" }],
      );
      expect(cannotSplitRun.stoppedError).toContain("WORKFLOW_STOP:");
      expect(cannotSplitRun.seenAsks[0]?.data.failureReason).toContain("cannot_split");

      const reviewFailedRun = runSmallLimitScenario(
        (name) => {
          if (name === "development-review/build/implement-verify/1/1") {
            return {
              outcome: "failed",
              reason: "provider unavailable during review",
              thread: { threadId: "th-rev-err" },
            };
          }
          throw new Error(`Unexpected step in review-failed scenario: ${name}`);
        },
        [{ choice: "abort" }],
      );
      expect(reviewFailedRun.stoppedError).toContain("WORKFLOW_STOP:");
      expect(reviewFailedRun.seenAsks[0]?.name).toBe("recover/build/implement-verify/1/1");
      expect(reviewFailedRun.seenAsks[0]?.data.failureReason).toContain("执行失败");

      const reviewCapRun = runSmallLimitScenario(
        (name) => {
          if (name.startsWith("development-review/build/implement-verify/1/")) {
            const seq = Number(name.split("/").at(-1));
            return {
              outcome: "done",
              thread: { threadId: `th-rev-cap-${seq}` },
              value: {
                verdict: "long_task",
                summary: `Narrowing slice #${seq}`,
                hasVerifiedProgress: true,
                observedProgressSummary: `Observed progress #${seq}`,
                remainingPoints: [
                  {
                    id: `cap-pt-${seq}`,
                    title: `Narrowed Slice ${seq}`,
                    scope: `Narrowed scope level ${seq}`,
                    acceptanceCriteria: [`Check ${seq}`],
                  },
                ],
              },
            };
          }
          if (name.startsWith("build/implement-verify/1/part/")) {
            return {
              outcome: "failed",
              reason: LIMIT_REASON,
              thread: { threadId: `th-${name}` },
            };
          }
          throw new Error(`Unexpected step in review-cap scenario: ${name}`);
        },
        [{ choice: "abort" }],
      );
      expect(reviewCapRun.stoppedError).toContain("WORKFLOW_STOP:");
      expect(reviewCapRun.seenAgents).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "development-review/build/implement-verify/1/1",
        "build/implement-verify/1/part/1",
        "development-review/build/implement-verify/1/2",
        "build/implement-verify/1/part/2",
        "development-review/build/implement-verify/1/3",
        "build/implement-verify/1/part/3",
      ]);
      expect(reviewCapRun.seenAsks[0]?.name).toBe("recover/build/implement-verify/1/part/3/1");
      expect(reviewCapRun.seenAsks[0]?.data.failureReason).toContain("长任务复核细分上限");

      const verifyPriorityRun = runSmallLimitScenario(
        (name) => {
          throw new Error(`development-review should not run when post-fail mode=verify: ${name}`);
        },
        [],
        "verify",
      );
      expect(verifyPriorityRun.stoppedError).toBeNull();
      expect(verifyPriorityRun.result).toMatchObject({
        version: 3,
        worktreePath: "/wt-small-limit",
        deliveredSha: SHA_FINAL,
      });
      expect(verifyPriorityRun.seenAgents).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "build/runtime-verify/1/0",
        "build/spec-audit/1",
      ]);

      const smallSplitRun = runSmallLimitScenario((name, opts) => {
        if (name === "development-review/build/implement-verify/1/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-rev-small-ok" },
            value: {
              verdict: "long_task",
              summary: "One bounded slice left",
              hasVerifiedProgress: true,
              observedProgressSummary: "Core edit done",
              remainingPoints: [
                {
                  id: "sm-1",
                  title: "Finish helper",
                  scope: "Complete helper and test",
                  acceptanceCriteria: ["Helper test passes"],
                },
              ],
            },
          };
        }
        if (name === "build/implement-verify/1/part/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-sm-p1" },
            value: {
              pointId: "sm-1",
              partCompleted: true,
              worktreePath: "/wt-small-limit",
              branch: "chief-steward/small-limit",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              summary: "Helper done",
              filesChanged: ["src/moduleA.ts"],
              verificationChecks: [{ label: "Helper test", passed: true }],
            },
          };
        }
        if (name === "build/implement-verify/1/part/2") {
          expect(opts.brief).toContain("最终全量验收");
          return {
            outcome: "done",
            thread: { threadId: "th-sm-final" },
            value: {
              worktreePath: "/wt-small-limit",
              branch: "chief-steward/small-limit",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              passed: true,
              summary: "Partial check passed only",
              filesChanged: ["src/moduleA.ts"],
              subStepsSummary: ["Helper"],
              scenarioChecks: [{ label: "Full unit test", passed: false }],
            },
          };
        }
        if (name === "build/implement-verify/1/part/2/retry/1") {
          expect(opts.thread).toEqual({ threadId: "th-sm-final" });
          return {
            outcome: "done",
            thread: { threadId: "th-sm-final" },
            value: {
              worktreePath: "/wt-small-limit",
              branch: "chief-steward/small-limit",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              passed: true,
              summary: "Full small implement-verify passed",
              filesChanged: ["src/moduleA.ts"],
              subStepsSummary: ["Helper", "Full check"],
              scenarioChecks: [{ label: "Full unit test", passed: true }],
            },
          };
        }
        throw new Error(`Unexpected step in small split run: ${name}`);
      }, []);
      expect(smallSplitRun.stoppedError).toBeNull();
      expect(smallSplitRun.result).toMatchObject({ version: 3, deliveredSha: SHA_FINAL });
      expect(smallSplitRun.seenAgents).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "development-review/build/implement-verify/1/1",
        "build/implement-verify/1/part/1",
        "build/implement-verify/1/part/2",
        "build/implement-verify/1/part/2/retry/1",
        "build/spec-audit/1",
      ]);

      const partBudgetCapRun = runSmallLimitScenario(
        (name) => {
          if (name === "development-review/build/implement-verify/1/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-rev-pcap-1" },
              value: {
                verdict: "long_task",
                summary: "Split into 5 bounded points",
                hasVerifiedProgress: true,
                observedProgressSummary: "Initial scaffold done",
                remainingPoints: [1, 2, 3, 4, 5].map((idx) => ({
                  id: `pcap-a-${idx}`,
                  title: `Slice A${idx}`,
                  scope: `Implement slice A${idx}`,
                  acceptanceCriteria: [`A${idx} green`],
                })),
              },
            };
          }
          if (
            name === "build/implement-verify/1/part/1" ||
            name === "build/implement-verify/1/part/2" ||
            name === "build/implement-verify/1/part/3" ||
            name === "build/implement-verify/1/part/4"
          ) {
            const idx = Number(name.split("/").at(-1));
            return {
              outcome: "done",
              thread: { threadId: `th-pcap-${idx}` },
              value: {
                pointId: `pcap-a-${idx}`,
                partCompleted: true,
                worktreePath: "/wt-small-limit",
                branch: "chief-steward/small-limit",
                commitSha: SHA_FINAL,
                workingTreeClean: true,
                summary: `Slice A${idx} done`,
                filesChanged: ["src/moduleA.ts"],
                verificationChecks: [{ label: `A${idx} green`, passed: true }],
              },
            };
          }
          if (name === "build/implement-verify/1/part/5") {
            return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-pcap-5" } };
          }
          if (name === "development-review/build/implement-verify/1/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-rev-pcap-2" },
              value: {
                verdict: "long_task",
                summary: "Subdivide Slice A5 into 2 slices",
                hasVerifiedProgress: true,
                observedProgressSummary: "Half of A5 done",
                remainingPoints: [
                  {
                    id: "pcap-b-1",
                    title: "Slice A5 part 1",
                    scope: "First half of A5 remainder",
                    acceptanceCriteria: ["A5-1 green"],
                  },
                  {
                    id: "pcap-b-2",
                    title: "Slice A5 part 2",
                    scope: "Second half of A5 remainder",
                    acceptanceCriteria: ["A5-2 green"],
                  },
                ],
              },
            };
          }
          if (name === "build/implement-verify/1/part/6") {
            return {
              outcome: "done",
              thread: { threadId: "th-pcap-6" },
              value: {
                pointId: "pcap-b-1",
                partCompleted: true,
                worktreePath: "/wt-small-limit",
                branch: "chief-steward/small-limit",
                commitSha: SHA_FINAL,
                workingTreeClean: true,
                summary: "Slice A5 part 1 done",
                filesChanged: ["src/moduleA.ts"],
                verificationChecks: [{ label: "A5-1 green", passed: true }],
              },
            };
          }
          if (name === "build/implement-verify/1/part/7") {
            return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-pcap-7" } };
          }
          throw new Error(`Unexpected step in global part-cap scenario: ${name}`);
        },
        [{ choice: "abort" }],
      );
      expect(partBudgetCapRun.stoppedError).toContain("WORKFLOW_STOP:");
      expect(partBudgetCapRun.seenAgents).not.toContain(
        "development-review/build/implement-verify/1/3",
      );
      expect(partBudgetCapRun.seenAgents).not.toContain("build/implement-verify/1/part/8");
      expect(partBudgetCapRun.seenAsks[0]?.name).toBe("recover/build/implement-verify/1/part/7/1");
      expect(partBudgetCapRun.seenAsks[0]?.data.failureReason).toContain("全局分段点数上限");

      let supersededReviewTakeover = false;
      const supersededAndVerifySteps: Array<string> = [];
      currentStewardHandler = (name, request) => {
        if (request.op === "checkpoint" && name.includes("build/implement-verify/1/post-fail")) {
          return {
            messages: [],
            mode: "continue",
            worktreePath: "/wt-before-pause",
            branch: "chief-steward/before-pause",
            degraded: false,
          };
        }
        if (
          request.op === "checkpoint" &&
          name.includes("development-review/build/implement-verify/1/1/post-fail")
        ) {
          return {
            messages: [],
            mode: "continue",
            worktreePath: "/wt-after-pause",
            branch: "chief-steward/after-pause",
            degraded: false,
          };
        }
        if (request.op === "checkpoint" && name.includes("takeover-check")) {
          supersededReviewTakeover = true;
          return {
            messages: [],
            mode: "verify",
            worktreePath: "/wt-after-pause",
            branch: "chief-steward/after-pause",
            degraded: false,
          };
        }
        return { messages: [], mode: "continue", degraded: false };
      };
      currentAskHandler = (name) => {
        if (name === "recover/build/implement-verify/1/1") return { choice: "human_takeover" };
        if (name === "signoff/1") return { choice: "accept_local" };
        throw new Error(`Unexpected ask in superseded+verify scenario: ${name}`);
      };
      currentAgentHandler = (name, opts) => {
        supersededAndVerifySteps.push(name);
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-st-sup" },
            value: {
              summary: "Small change",
              goalPoints: ["Small goal"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["unit test"],
              planRationale: "small",
              scopeSignals: {
                estimatedFiles: 1,
                crossModule: false,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name === "build/implement-verify/1") {
          return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-c-sup" } };
        }
        if (name === "development-review/build/implement-verify/1/1") {
          return {
            outcome: "failed",
            reason: "Steward control superseded turn",
            superseded: true,
            thread: { threadId: "th-rev-sup-1" },
          };
        }
        if (name === "development-review/build/implement-verify/1/2") {
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-after-pause",
            branch: "chief-steward/after-pause",
          });
          return {
            outcome: "done",
            thread: { threadId: "th-rev-sup-2" },
            value: {
              verdict: "stuck",
              summary: "Blocked after pause",
              hasVerifiedProgress: false,
              observedProgressSummary: "",
              blockerReason: "Human took over worktree",
              remainingPoints: [],
            },
          };
        }
        if (name === "build/runtime-verify/1/0") {
          expect(opts.workspace).toEqual({
            type: "existing_worktree",
            worktreePath: "/wt-after-pause",
            branch: "chief-steward/after-pause",
          });
          return {
            outcome: "done",
            thread: { threadId: "th-ver-sup" },
            value: {
              passed: true,
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              ceTestsIncludedPassed: false,
              summary: "Verified manual worktree",
              scenarioChecks: [{ label: "Unit test", passed: true }],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-aud-sup" },
            value: {
              verdict: "approved",
              reviewedCommitSha: SHA_FINAL,
              summary: "Approved",
              blockingFindings: [],
              advisoryNotes: [],
              auditHighlights: ["Clean"],
            },
          };
        }
        throw new Error(`Unexpected step in superseded+verify scenario: ${name}`);
      };
      const supersededRes = runSim(
        v3.body(
          {
            requirement: "Pause during review then handback verify",
            project: "/repo",
            skipAlignConfirm: true,
            team: { steward: stewardModel, coder: coderModel, auditor: auditorModel },
          },
          { id: "run-v3-sup-verify" },
        ),
      );
      expect(supersededReviewTakeover).toBe(true);
      expect(supersededRes).toMatchObject({
        version: 3,
        worktreePath: "/wt-after-pause",
        branch: "chief-steward/after-pause",
        deliveredSha: SHA_FINAL,
      });
      expect(supersededAndVerifySteps).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "development-review/build/implement-verify/1/1",
        "development-review/build/implement-verify/1/2",
        "build/runtime-verify/1/0",
        "build/spec-audit/1",
      ]);

      const auditLimitSteps: Array<string> = [];
      const auditLimitAsks: Array<string> = [];
      currentStewardHandler = () => ({ messages: [], mode: "continue", degraded: false });
      currentAskHandler = (name) => {
        auditLimitAsks.push(name);
        return { choice: "abort" };
      };
      currentAgentHandler = (name) => {
        auditLimitSteps.push(name);
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-st-aud" },
            value: {
              summary: "Small change",
              goalPoints: ["Small goal"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["unit test"],
              planRationale: "small",
              scopeSignals: {
                estimatedFiles: 1,
                crossModule: false,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name === "build/implement-verify/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-coder-aud" },
            value: {
              worktreePath: "/wt-aud-limit",
              branch: "chief-steward/aud-limit",
              commitSha: SHA_FINAL,
              workingTreeClean: true,
              passed: true,
              summary: "Done",
              filesChanged: ["src/moduleA.ts"],
              subStepsSummary: ["Done"],
              scenarioChecks: [{ label: "Unit test", passed: true }],
            },
          };
        }
        if (name === "build/spec-audit/1") {
          return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-aud-err" } };
        }
        throw new Error(`Unexpected step in spec-audit limit check: ${name}`);
      };
      expect(() =>
        runSim(
          v3.body(
            { requirement: "Audit non-eligible check", project: "/repo", skipAlignConfirm: true },
            { id: "run-v3-audit-limit" },
          ),
        ),
      ).toThrow("WORKFLOW_STOP:");
      expect(auditLimitSteps).toEqual([
        "align/brief/1",
        "build/implement-verify/1",
        "build/spec-audit/1",
      ]);
      expect(auditLimitAsks).toEqual(["recover/build/spec-audit/1/1"]);

      const v2LimitSteps: Array<string> = [];
      const v2LimitAsks: Array<string> = [];
      currentAskHandler = (name) => {
        v2LimitAsks.push(name);
        return { choice: "abort" };
      };
      currentAgentHandler = (name) => {
        v2LimitSteps.push(name);
        if (name === "align/brief/1") {
          return {
            outcome: "done",
            thread: { threadId: "th-v2-st" },
            value: {
              summary: "Small v2 change",
              goalPoints: ["Small goal"],
              assumptions: [],
              outOfScope: [],
              crossReview: false,
              formalVerify: false,
              verifyPlan: ["unit test"],
              planRationale: "small",
              scopeSignals: {
                estimatedFiles: 1,
                crossModule: false,
                touchesAuthOrSecurity: false,
                touchesConcurrencyOrStateMachine: false,
                touchesBillingOrMigration: false,
                touchesPublicContract: false,
              },
            },
          };
        }
        if (name === "build/implement-verify/1") {
          return { outcome: "failed", reason: LIMIT_REASON, thread: { threadId: "th-v2-coder" } };
        }
        throw new Error(`Unexpected v2 step: ${name}`);
      };
      expect(() =>
        runSim(
          v2.body(
            { requirement: "v2 compat check", project: "/repo", skipAlignConfirm: true },
            { id: "run-v2-limit-compat" },
          ),
        ),
      ).toThrow("WORKFLOW_STOP:");
      expect(v2LimitSteps).toEqual(["align/brief/1", "build/implement-verify/1"]);
      expect(v2LimitAsks).toEqual(["recover/build/implement-verify/1/1"]);
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("enforces the independent UI prototype alignment gate before design/coding and feeds locked screens through to report", async () => {
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    const HEAD_SHA = "c1d2e3f4a5b60718293a4b5c6d7e8f9012345678";
    const BASE_SHA = "b0c1d2e3f4a5061728394a5b6c7d8e9f01234567";
    const WT_PATH = "/tmp/wt-steward-proto";

    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "steward"; readonly name: string; readonly request: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    const recordedSteps: Array<string> = [];
    const recordedBriefs: Record<string, string> = {};
    const viewSteps: Array<{
      readonly name: string;
      readonly status: string;
      readonly result: unknown;
    }> = [];

    try {
      const definitions: Array<{
        readonly name: string;
        readonly version: number;
        readonly body: (payload: any, run: { readonly id: string }) => SimEffect;
      }> = [];

      g.Schema = Schema;
      g.Option = Option;
      g.Duration = Duration;
      g.Effect = {
        gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
        all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
        sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
        succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
        fail: (err: unknown) => makeSim({ _tag: "fail", err }),
      };
      g.T3 = {
        workflow: (name: string, opts: { readonly version: number }, body: any) => {
          const def = { name, version: opts.version, body };
          definitions.push(def);
          return def;
        },
        step: Object.assign(
          (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
          {
            try: (name: string, _opts: unknown, eff: SimEffect) =>
              makeSim({ _tag: "step", name, eff }),
          },
        ),
        agent: Object.assign(
          (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
          {
            try: (name: string, opts: Record<string, any>) =>
              makeSim({ _tag: "agent", name, opts }),
          },
        ),
        ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
        wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
        steward: (name: string, request: Record<string, any>) =>
          makeSim({ _tag: "steward", name, request }),
        stop: (reason: string) => makeSim({ _tag: "stop", reason }),
        title: () => makeSim({ _tag: "noop" }),
        tags: () => makeSim({ _tag: "noop" }),
      };
      g.__chiefStewardGitInspector = () => ({
        ok: true,
        clean: true,
        headSha: HEAD_SHA,
        error: null,
      });
      g.__chiefStewardV2GitMock = {
        resolveBaseRef: () => ({ baseRef: "main", initialBaseCommitSha: BASE_SHA }),
        captureBaseCommit: () => BASE_SHA,
        inspectDiff: () => ({
          ok: true,
          files: [
            {
              path: "apps/web/src/AuditPage.tsx",
              status: "A",
              additions: 120,
              deletions: 0,
              category: "production",
            },
          ],
        }),
        inspectDiffNameOnly: () => ["apps/web/src/AuditPage.tsx"],
        verifyScreenshot: () => true,
      };

      const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE);
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#proto-gate-test`;
      const mod = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: {
          readonly definitionV3: {
            readonly body: (payload: any, run: { readonly id: string }) => SimEffect;
          };
        };
      };

      const v3 = mod.__chiefStewardInternal.definitionV3;
      expect(v3).toBeDefined();

      const runSim = (eff: SimEffect): any => {
        switch (eff._tag) {
          case "noop":
            return undefined;
          case "succeed":
            return eff.val;
          case "sync":
            return eff.fn();
          case "fail":
            throw eff.err;
          case "stop":
            throw new Error(`WORKFLOW_STOP:${eff.reason}`);
          case "all":
            return eff.items.map((item) => runSim(item));
          case "step": {
            const val = runSim(eff.eff);
            if (eff.name.startsWith("view/")) {
              viewSteps.push({ name: eff.name, status: "completed", result: val });
            }
            return val;
          }
          case "wait":
            return Option.none();
          case "steward":
            return {
              messages: [],
              mode: "continue",
              worktreePath: WT_PATH,
              branch: "chief-steward/runv3proto",
              degraded: false,
            };
          case "ask": {
            recordedSteps.push(eff.name);
            if (eff.name === "align/confirm/1") {
              expect(eff.opts.data.recommendedPrototypeRequired).toBe(true);
              return Option.some({ choice: "confirm" });
            }
            if (eff.name === "prototype/confirm/1") {
              return Option.some({
                choice: "revise_prototype",
                reason: JSON.stringify({
                  lockedScreenIds: ["detail"],
                  feedbackLines: ["1. [留痕列表页 · 布局] 补推按钮加二次确认弹窗"],
                }),
              });
            }
            if (eff.name === "prototype/confirm/2") {
              return Option.some({
                choice: "approve",
                reason: JSON.stringify({
                  lockedScreenIds: ["list", "detail"],
                  note: "按 R2 锁定",
                }),
              });
            }
            if (eff.name === "signoff/1") {
              return Option.some({ choice: "accept_local" });
            }
            throw new Error(`Unexpected proto ask: ${eff.name}`);
          }
          case "agent": {
            recordedSteps.push(eff.name);
            recordedBriefs[eff.name] = String(eff.opts.brief ?? "");
            if (eff.name === "align/brief/1") {
              return {
                outcome: "done",
                thread: { threadId: "th-st-1" },
                value: {
                  summary: "新建统一接口留痕界面",
                  goalPoints: ["留痕列表页", "报文详情抽屉"],
                  assumptions: ["零业务风险"],
                  outOfScope: ["不做重放"],
                  crossReview: false,
                  formalVerify: false,
                  verifyPlan: ["vp test run"],
                  planRationale: "标准档先对齐设计图",
                  needsPrototype: true,
                  prototypeScreensHint: ["留痕列表页", "报文详情抽屉"],
                  scopeSignals: {
                    estimatedFiles: 4,
                    crossModule: true,
                    touchesAuthOrSecurity: false,
                    touchesConcurrencyOrStateMachine: false,
                    touchesBillingOrMigration: false,
                    touchesPublicContract: false,
                  },
                },
              };
            }
            if (eff.name === "prototype/draft/1") {
              return {
                outcome: "done",
                thread: { threadId: "th-st-1" },
                value: {
                  summary: "R1 初稿",
                  screens: [
                    {
                      id: "list",
                      title: "留痕列表页",
                      summary: "筛选与补推列表",
                      attachmentId: "att-list-r1",
                      renderTitle: "[Prototype:list] 留痕列表页",
                      height: 520,
                    },
                    {
                      id: "detail",
                      title: "报文详情抽屉",
                      summary: "脱敏报文详情",
                      attachmentId: "att-detail-r1",
                      renderTitle: "[Prototype:detail] 报文详情抽屉",
                      height: 460,
                    },
                  ],
                },
              };
            }
            if (eff.name === "prototype/draft/2") {
              return {
                outcome: "done",
                thread: { threadId: "th-st-1" },
                value: {
                  summary: "R2 已补充二次确认弹窗",
                  screens: [
                    {
                      id: "list",
                      title: "留痕列表页",
                      summary: "已按批注加补推确认弹窗",
                      attachmentId: "att-list-r2",
                      renderTitle: "[Prototype:list] 留痕列表页 R2",
                      height: 540,
                    },
                    {
                      id: "detail",
                      title: "报文详情抽屉",
                      summary: "保留已锁定详情页",
                      attachmentId: "att-detail-r1",
                      renderTitle: "[Prototype:detail] 报文详情抽屉",
                      height: 460,
                    },
                  ],
                },
              };
            }
            if (eff.name === "design/proposal/1/arch-a") {
              return {
                outcome: "done",
                thread: { threadId: "th-arch-1" },
                value: {
                  summary: "围绕已锁定设计图完成前后端接口设计",
                  architectureHighlights: ["独立事务留痕表"],
                  risksFound: [],
                  recommendations: [],
                  needsBusinessDecision: false,
                  implementationBrief: "按设计图与接口契约实现 AuditPage.tsx",
                },
              };
            }
            if (eff.name === "build/implement/1") {
              return {
                outcome: "done",
                thread: { threadId: "th-coder-1" },
                value: {
                  worktreePath: WT_PATH,
                  branch: "chief-steward/runv3proto",
                  commitSha: HEAD_SHA,
                  workingTreeClean: true,
                  summary: "已按锁定设计图完成页面与接口",
                  filesChanged: ["apps/web/src/AuditPage.tsx"],
                  subStepsSummary: ["完成列表与抽屉"],
                },
              };
            }
            if (eff.name === "build/runtime-verify/1/0") {
              return {
                outcome: "done",
                thread: { threadId: "th-coder-1" },
                value: {
                  commitSha: HEAD_SHA,
                  workingTreeClean: true,
                  passed: true,
                  ceTestsIncludedPassed: true,
                  summary: "实测与内置浏览器截图通过",
                  highlights: ["列表与详情抽屉渲染正常"],
                  scenarioChecks: [{ label: "AuditPage render", passed: true }],
                  uiScreenshots: [
                    {
                      path: "/tmp/shots/audit-page.png",
                      label: "留痕列表页实拍",
                      source: "builtin_browser",
                    },
                  ],
                },
              };
            }
            if (eff.name === "build/spec-audit/1") {
              return {
                outcome: "done",
                thread: { threadId: "th-auditor-1" },
                value: {
                  verdict: "approved",
                  reviewedCommitSha: HEAD_SHA,
                  summary: "与锁定设计图完全一致",
                  blockingFindings: [],
                  advisoryNotes: [],
                  auditHighlights: ["已对照锁定原型核验通过"],
                },
              };
            }
            throw new Error(`Unexpected proto agent step: ${eff.name}`);
          }
          case "gen": {
            const iter = eff.body();
            let next = iter.next();
            while (!next.done) {
              const res = runSim(next.value as SimEffect);
              next = iter.next(res);
            }
            return next.value;
          }
        }
      };

      const result = runSim(
        v3.body(
          {
            requirement: "新建接口收发留痕管理界面",
            project: "/repo",
            requestedTier: "medium",
            prototypePolicy: "required",
            baseRef: "main",
            team: {
              coder: { instanceId: "inst-a", model: "gemini-4-hydrogen" },
              auditor: { instanceId: "inst-b", model: "gpt-6.2-sol" },
            },
          },
          { id: "run-v3-proto" },
        ),
      );

      expect(result).toMatchObject({
        version: 3,
        deliveredSha: HEAD_SHA,
        signoffChoice: "accept_local",
      });
      expect(recordedSteps.indexOf("prototype/draft/1")).toBeLessThan(
        recordedSteps.indexOf("design/proposal/1/arch-a"),
      );
      expect(recordedSteps.indexOf("prototype/confirm/2")).toBeLessThan(
        recordedSteps.indexOf("design/proposal/1/arch-a"),
      );
      expect(recordedBriefs["prototype/draft/2"]).toContain("补推按钮加二次确认弹窗");
      expect(recordedBriefs["prototype/draft/2"]).toContain("att-detail-r1");
      expect(recordedBriefs["design/proposal/1/arch-a"]).toContain("【已锁定界面设计图合同");
      expect(recordedBriefs["build/implement/1"]).toContain("att-list-r2");
      expect(recordedBriefs["build/spec-audit/1"]).toContain("att-list-r2");

      const reassembled = reassembleStewardViewStages(viewSteps);
      const reportData = reassembled.stages.report?.data as {
        readonly lockedPrototypes?: ReadonlyArray<{
          readonly id: string;
          readonly attachmentId: string;
        }>;
      };
      expect(reportData.lockedPrototypes?.map((s) => `${s.id}:${s.attachmentId}`)).toEqual([
        "list:att-list-r2",
        "detail:att-detail-r1",
      ]);
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("enforces v4 evaluateAuditVerdictV4 rules and normalizeContractsAndSlicesV4 invariants", async () => {
    const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
      mode: "strip",
    });
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
    };
    g.Effect = Effect;
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
        name,
        ...options,
        body,
      }),
      step: Object.assign(() => Effect.void, { try: () => Effect.void }),
      agent: Object.assign(() => Effect.void, { try: () => Effect.void }),
      ask: () => Effect.void,
      wait: () => Effect.void,
      steward: () => Effect.succeed({ messages: [], mode: "continue", degraded: false }),
      stop: (reason: string) => Effect.fail(reason),
      title: () => Effect.void,
      tags: () => Effect.void,
    };

    let internal: Record<string, any>;
    try {
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#v4-pure-unit`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: Record<string, any>;
      };
      internal = evaluated.__chiefStewardInternal;
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
    }

    expect(internal.WORKFLOW_VERSION_V4).toBe(4);
    expect(internal.CHIEF_STEWARD_TEMPLATE_REVISION).toBe(7);

    expect(internal.isEligibleDevelopmentLimitStep("build/slice/s1/implement/1")).toBe(true);
    expect(internal.isEligibleDevelopmentLimitStep("build/slice/s2/ce-tests/1")).toBe(true);
    expect(internal.isEligibleDevelopmentLimitStep("build/slice/s1/runtime-verify/1/0")).toBe(true);
    expect(internal.isEligibleDevelopmentLimitStep("build/integration/runtime-verify/1/0")).toBe(
      true,
    );
    expect(internal.isEligibleDevelopmentLimitStep("build/slice/s1/evidence-verify/1")).toBe(false);
    expect(internal.isEligibleDevelopmentLimitStep("build/integration/evidence-verify/1")).toBe(
      false,
    );
    expect(internal.isEligibleDevelopmentLimitStep("build/slice/s1/spec-audit/1")).toBe(false);

    // 1. Initial audit: admits valid blockers, downgrades advisory to advisoryNotes
    const initialMixed = internal.evaluateAuditVerdictV4({
      auditPhase: "initial",
      round: 1,
      sliceId: "s1",
      currentCommitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      verdict: "blocked",
      summary: "Found one contract bug and one style suggestion",
      validContractIds: ["C1", "C2"],
      findings: [
        {
          id: "F-s1-01",
          sliceId: "s1",
          contractId: "C1",
          category: "contract_violation",
          severity: "blocker",
          summary: "C1 missing null guard",
          evidence: "src/foo.ts:18 throws TypeError on null input",
          closeCondition: "Add null check and unit test for null input",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
        {
          id: "F-s1-02",
          sliceId: "s1",
          contractId: "C1",
          category: "advisory",
          severity: "blocker",
          summary: "Consider renaming helper variable",
          evidence: "src/foo.ts:4",
          closeCondition: "Rename",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
      ],
      closedFindingIds: [],
      advisoryNotes: ["Existing note"],
    });
    expect(initialMixed.action).toBe("rework");
    expect(initialMixed.effectiveVerdict).toBe("blocked");
    expect(initialMixed.openFindings.map((f: any) => f.id)).toEqual(["F-s1-01"]);
    expect(initialMixed.advisoryNotes).toContain("[F-s1-02] Consider renaming helper variable");

    // 2. Initial audit with ONLY advisory findings -> host overrides blocked and approves
    const advisoryOnly = internal.evaluateAuditVerdictV4({
      auditPhase: "initial",
      round: 1,
      sliceId: "s1",
      currentCommitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      verdict: "blocked",
      summary: "Only minor style nits",
      validContractIds: ["C1"],
      findings: [
        {
          id: "F-s1-adv",
          sliceId: "s1",
          contractId: "C1",
          category: "advisory",
          severity: "blocker",
          summary: "Nit comment wording",
          evidence: "src/foo.ts:1",
          closeCondition: "Adjust comment",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
      ],
      closedFindingIds: [],
      advisoryNotes: [],
    });
    expect(advisoryOnly.action).toBe("approve");
    expect(advisoryOnly.effectiveVerdict).toBe("approved");
    expect(advisoryOnly.openFindings).toHaveLength(0);

    // 3. Initial audit with missing evidence/closeCondition -> routes to evidence_only (not rework)
    const missingFormat = internal.evaluateAuditVerdictV4({
      auditPhase: "initial",
      round: 1,
      sliceId: "s1",
      currentCommitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      verdict: "blocked",
      summary: "Suspicious edge case",
      validContractIds: ["C1"],
      findings: [
        {
          id: "F-s1-noev",
          sliceId: "s1",
          contractId: "C1",
          category: "contract_violation",
          severity: "blocker",
          summary: "Might fail under load",
          evidence: "",
          closeCondition: "",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
      ],
      closedFindingIds: [],
      advisoryNotes: [],
    });
    expect(missingFormat.action).toBe("evidence_only");
    expect(missingFormat.rejectedFormatFindings).toHaveLength(1);

    // 4. Pure missing_evidence -> evidence_only
    const evidenceOnly = internal.evaluateAuditVerdictV4({
      auditPhase: "initial",
      round: 1,
      sliceId: "s1",
      currentCommitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      verdict: "insufficient_evidence",
      summary: "Need unit test run output",
      validContractIds: ["C1"],
      findings: [
        {
          id: "F-s1-ev",
          sliceId: "s1",
          contractId: "C1",
          category: "missing_evidence",
          severity: "blocker",
          summary: "No test output captured for C1",
          evidence: "scenarioChecks lacked C1 command output",
          closeCondition: "Run unit test suite and attach command evidence",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
      ],
      closedFindingIds: [],
      advisoryNotes: [],
    });
    expect(evidenceOnly.action).toBe("evidence_only");
    expect(evidenceOnly.effectiveVerdict).toBe("insufficient_evidence");
    expect(evidenceOnly.score).toEqual({
      safetyBlockers: 0,
      totalOpenBlockers: 1,
      codeDefectBlockers: 0,
      missingEvidenceBlockers: 1,
    });

    // 5. Recheck scope restriction: closes F-s1-01, downgrades out-of-scope initial_audit & invalid contractId
    const recheckBlockedGoalpost = internal.evaluateAuditVerdictV4({
      auditPhase: "recheck",
      round: 2,
      sliceId: "s1",
      currentCommitSha: "bbbb2222cccc3333dddd4444eeee5555ffff6666",
      verdict: "blocked",
      summary: "Old issue fixed, but found brand new refactor wish",
      priorFindings: initialMixed.ledger,
      validContractIds: ["C1", "C2"],
      closedFindingIds: ["F-s1-01"],
      findings: [
        {
          id: "F-s1-scope-creep",
          sliceId: "s1",
          contractId: "C1",
          category: "contract_violation",
          severity: "blocker",
          summary: "Could extract helper class",
          evidence: "src/foo.ts:20",
          closeCondition: "Refactor class",
          status: "open",
          openedInRound: 2,
          origin: "initial_audit",
        },
        {
          id: "F-s1-bad-contract",
          sliceId: "s1",
          contractId: "C999",
          category: "contract_violation",
          severity: "blocker",
          summary: "Unrelated contract idea",
          evidence: "src/other.ts:9",
          closeCondition: "Change other module",
          status: "open",
          openedInRound: 2,
          origin: "missed_critical",
        },
      ],
      advisoryNotes: [],
      bestSafeBaseline: {
        sha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        safetyBlockers: 0,
        totalOpenBlockers: 1,
        openFindings: initialMixed.openFindings,
        ledgerSnapshot: initialMixed.ledger,
      },
    });
    expect(recheckBlockedGoalpost.action).toBe("approve");
    expect(recheckBlockedGoalpost.closedInThisRound).toEqual(["F-s1-01"]);
    expect(recheckBlockedGoalpost.deferredFindings.map((f: any) => f.id)).toEqual([
      "F-s1-scope-creep",
      "F-s1-bad-contract",
    ]);

    // 6. Recheck trust-region rollback on new safety_data regression
    const safetyRollback = internal.evaluateAuditVerdictV4({
      auditPhase: "recheck",
      round: 2,
      sliceId: "s1",
      currentCommitSha: "bbbb2222cccc3333dddd4444eeee5555ffff6666",
      verdict: "blocked",
      summary: "Fix broke auth boundary",
      priorFindings: initialMixed.ledger,
      validContractIds: ["C1", "C2"],
      closedFindingIds: ["F-s1-01"],
      findings: [
        {
          id: "F-s1-sec-reg",
          sliceId: "s1",
          contractId: "INVARIANT",
          category: "safety_data",
          severity: "blocker",
          summary: "Auth check bypassed on guest route",
          evidence: "src/auth.ts:44 returns early without token check",
          closeCondition: "Restore mandatory token guard",
          status: "open",
          openedInRound: 2,
          origin: "regression",
        },
      ],
      advisoryNotes: [],
      bestSafeBaseline: {
        sha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        safetyBlockers: 0,
        totalOpenBlockers: 1,
        openFindings: initialMixed.openFindings,
        ledgerSnapshot: initialMixed.ledger,
      },
    });
    expect(safetyRollback.action).toBe("trust_region_rollback");
    expect(safetyRollback.rollbackTargetSha).toBe("aaaa1111bbbb2222cccc3333dddd4444eeee5555");
    expect(safetyRollback.restoredOpenFindings.map((f: any) => f.id)).toEqual(["F-s1-01"]);

    // 7. Recheck trust-region rollback on open blocker net increase >= 2
    const netIncreaseRollback = internal.evaluateAuditVerdictV4({
      auditPhase: "recheck",
      round: 2,
      sliceId: "s1",
      currentCommitSha: "cccc3333dddd4444eeee5555ffff6666aaaa1111",
      verdict: "blocked",
      summary: "Introduced 2 regressions while keeping F-s1-01 open",
      priorFindings: initialMixed.ledger,
      validContractIds: ["C1", "C2"],
      closedFindingIds: [],
      findings: [
        {
          id: "F-s1-reg-1",
          sliceId: "s1",
          contractId: "C1",
          category: "regression",
          severity: "blocker",
          summary: "Broke pagination",
          evidence: "test fails",
          closeCondition: "fix pagination",
          status: "open",
          openedInRound: 2,
          origin: "regression",
        },
        {
          id: "F-s1-reg-2",
          sliceId: "s1",
          contractId: "C2",
          category: "regression",
          severity: "blocker",
          summary: "Broke sorting",
          evidence: "test fails",
          closeCondition: "fix sorting",
          status: "open",
          openedInRound: 2,
          origin: "regression",
        },
      ],
      advisoryNotes: [],
      bestSafeBaseline: {
        sha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        safetyBlockers: 0,
        totalOpenBlockers: 1,
        openFindings: initialMixed.openFindings,
        ledgerSnapshot: initialMixed.ledger,
      },
    });
    expect(netIncreaseRollback.action).toBe("trust_region_rollback");
    expect(netIncreaseRollback.score.totalOpenBlockers).toBe(3);

    // 8. normalizeContractsAndSlicesV4: cycle breaking, >5 clamp, missing contract repair, <2 fallback
    const cyclicAndOverflow = internal.normalizeContractsAndSlicesV4({
      tier: "large",
      goalPoints: ["Goal A", "Goal B", "Goal C", "Goal D"],
      summary: "Big feature",
      hasCE: true,
      rawContracts: [
        {
          id: "C1",
          goalIndex: 0,
          behavior: "Behavior A",
          verifyMethod: "unit",
          evidenceSpec: "unit green",
          criticality: "safety_data",
        },
        {
          id: "C2",
          goalIndex: 1,
          behavior: "Behavior B",
          verifyMethod: "integration",
          evidenceSpec: "int green",
          criticality: "core_behavior",
        },
      ],
      rawSlices: [
        {
          id: "S2",
          title: "Slice two",
          goal: "Second",
          contractIds: ["C2"],
          dependsOn: ["S1"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: ["B ok"],
        },
        {
          id: "S1",
          title: "Slice one",
          goal: "First",
          contractIds: ["C1"],
          dependsOn: ["S2"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: ["A ok"],
        },
        {
          id: "S3",
          title: "Slice three",
          goal: "Third",
          contractIds: [],
          dependsOn: ["S1"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: [],
        },
        {
          id: "S4",
          title: "Slice four",
          goal: "Fourth",
          contractIds: [],
          dependsOn: ["S3"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: [],
        },
        {
          id: "S5",
          title: "Slice five",
          goal: "Fifth",
          contractIds: [],
          dependsOn: ["S4"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: [],
        },
        {
          id: "S6",
          title: "Slice six",
          goal: "Sixth",
          contractIds: [],
          dependsOn: ["S5"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: [],
        },
      ],
      rawGlobalInvariants: [],
    });
    expect(cyclicAndOverflow.repaired).toBe(true);
    expect(cyclicAndOverflow.contracts).toHaveLength(4);
    expect(cyclicAndOverflow.slices).toHaveLength(5);
    expect(cyclicAndOverflow.slices.map((s: any) => s.id)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    for (let i = 0; i < cyclicAndOverflow.slices.length; i++) {
      for (const dep of cyclicAndOverflow.slices[i].dependsOn) {
        const depIdx = cyclicAndOverflow.slices.findIndex((s: any) => s.id === dep);
        expect(depIdx).toBeGreaterThanOrEqual(0);
        expect(depIdx).toBeLessThan(i);
      }
    }
    const allCoveredContractIds = new Set(
      cyclicAndOverflow.slices.flatMap((s: any) => s.contractIds),
    );
    for (const c of cyclicAndOverflow.contracts) {
      expect(allCoveredContractIds.has(c.id)).toBe(true);
    }
    expect(cyclicAndOverflow.slices.some((s: any) => s.requiresTlaCe)).toBe(true);

    const tooFewLarge = internal.normalizeContractsAndSlicesV4({
      tier: "large",
      goalPoints: ["Goal 1", "Goal 2"],
      summary: "Large fallback",
      hasCE: false,
      rawSlices: [
        {
          id: "s1",
          title: "Only one",
          goal: "Single",
          contractIds: ["C1"],
          dependsOn: [],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
          exitCriteria: ["done"],
        },
      ],
    });
    expect(tooFewLarge.slices).toHaveLength(2);
    expect(tooFewLarge.slices.map((s: any) => s.id)).toEqual(["s1", "s2"]);
    expect(tooFewLarge.slices[1].dependsOn).toEqual(["s1"]);
  });

  it("executes chief-steward@4 preflight gate, evidence_only routing, trust-region rollback, large vertical slice chain, waive guard, and partial delivery", async () => {
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    const BASE_SHA = "1000000000000000000000000000000000000000";
    const SHA_S1 = "1111111111111111111111111111111111111111";
    const SHA_S1_BAD = "1222222222222222222222222222222222222222";
    const SHA_S1_FIX = "1333333333333333333333333333333333333333";
    const SHA_S2 = "2222222222222222222222222222222222222222";
    const SHA_S2_R2 = "2333333333333333333333333333333333333333";
    const SHA_S2_R3 = "2444444444444444444444444444444444444444";
    const WT_PATH = "/tmp/wt-steward-v4";

    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "steward"; readonly name: string; readonly request: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    let currentHeadSha = SHA_S1;
    const resetHistory: Array<{ readonly cwd: string; readonly sha: string }> = [];
    const sealCalls: Array<Record<string, any>> = [];
    let repoReady = true;

    try {
      g.Schema = Schema;
      g.Option = Option;
      g.Duration = Duration;
      g.Effect = {
        gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
        all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
        sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
        succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
        fail: (err: unknown) => makeSim({ _tag: "fail", err }),
      };
      g.T3 = {
        workflow: (name: string, opts: { readonly version: number }, body: any) => ({
          name,
          version: opts.version,
          body,
        }),
        step: Object.assign(
          (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
          {
            try: (name: string, _opts: unknown, eff: SimEffect) =>
              makeSim({ _tag: "step", name, eff }),
          },
        ),
        agent: Object.assign(
          (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
          {
            try: (name: string, opts: Record<string, any>) =>
              makeSim({ _tag: "agent", name, opts }),
          },
        ),
        ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
        wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
        steward: (name: string, request: Record<string, any>) =>
          makeSim({ _tag: "steward", name, request }),
        stop: (reason: string) => makeSim({ _tag: "stop", reason }),
        title: () => makeSim({ _tag: "noop" }),
        tags: () => makeSim({ _tag: "noop" }),
      };
      g.__chiefStewardGitInspector = () => ({
        ok: true,
        clean: true,
        headSha: currentHeadSha,
        error: null,
      });
      g.__chiefStewardV2GitMock = {
        resolveBaseRef: () =>
          repoReady
            ? { baseRef: "main", initialBaseCommitSha: BASE_SHA, isGitRepository: true }
            : { baseRef: "main", initialBaseCommitSha: null, isGitRepository: false },
        captureBaseCommit: () => BASE_SHA,
        inspectDiff: () => ({
          ok: true,
          files: [
            {
              path: "src/slice1.ts",
              status: "A",
              additions: 40,
              deletions: 0,
              category: "production",
            },
            {
              path: "src/slice2.ts",
              status: "A",
              additions: 35,
              deletions: 0,
              category: "production",
            },
          ],
        }),
        inspectDiffNameOnly: () => ["src/slice1.ts", "src/slice2.ts"],
        resetWorktreeHard: (cwd: string, sha: string) => {
          resetHistory.push({ cwd, sha });
          currentHeadSha = sha;
          return { ok: true, headSha: sha, error: null };
        },
      };

      const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE);
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#v4-e2e-suite`;
      const mod = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: {
          readonly definitionV4: {
            readonly body: (payload: any, run: { readonly id: string }) => SimEffect;
          };
        };
      };
      const v4 = mod.__chiefStewardInternal.definitionV4;
      expect(v4).toBeDefined();

      const executeRun = (params: {
        readonly runId: string;
        readonly payload: Record<string, any>;
        readonly onAgent: (name: string, opts: Record<string, any>) => any;
        readonly onAsk: (name: string, opts: Record<string, any>) => any;
      }) => {
        const steps: Array<string> = [];
        const agentCalls: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
        const askCalls: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
        const viewSteps: Array<{
          readonly name: string;
          readonly status: string;
          readonly result: unknown;
        }> = [];
        const runSealCalls: Array<Record<string, any>> = [];

        const evalEff = (eff: SimEffect): any => {
          switch (eff._tag) {
            case "noop":
              return undefined;
            case "succeed":
              return eff.val;
            case "sync":
              return eff.fn();
            case "fail":
              throw eff.err;
            case "stop":
              throw new Error(`WORKFLOW_STOP:${eff.reason}`);
            case "all":
              return eff.items.map((item) => evalEff(item));
            case "step": {
              steps.push(eff.name);
              const val = evalEff(eff.eff);
              if (eff.name.startsWith("view/")) {
                viewSteps.push({ name: eff.name, status: "completed", result: val });
              }
              return val;
            }
            case "wait":
              return Option.none();
            case "steward": {
              if (eff.request.op === "seal") {
                sealCalls.push(eff.request);
                runSealCalls.push(eff.request);
              }
              return {
                messages: [],
                mode: "continue",
                worktreePath: WT_PATH,
                branch: `chief-steward/${params.runId}`,
                degraded: false,
              };
            }
            case "ask": {
              steps.push(eff.name);
              askCalls.push({ name: eff.name, opts: eff.opts });
              return Option.some(params.onAsk(eff.name, eff.opts));
            }
            case "agent": {
              steps.push(eff.name);
              agentCalls.push({ name: eff.name, opts: eff.opts });
              return params.onAgent(eff.name, eff.opts);
            }
            case "gen": {
              const iter = eff.body();
              let next = iter.next();
              while (!next.done) {
                const res = evalEff(next.value as SimEffect);
                next = iter.next(res);
              }
              return next.value;
            }
          }
        };

        const result = evalEff(v4.body(params.payload, { id: params.runId }));
        return { result, steps, agentCalls, askCalls, viewSteps, runSealCalls };
      };

      const coderModel = { instanceId: "inst-coder", model: "gemini-4-hydrogen" };
      const auditorModel = { instanceId: "inst-auditor", model: "gpt-6.2-sol" };

      repoReady = false;
      currentHeadSha = SHA_S1;
      const preflightAndEvRun = executeRun({
        runId: "v4preflight1",
        payload: {
          requirement: "Small bugfix with preflight and read-only evidence verification",
          project: "/not-a-git-repo-yet",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name, opts) => {
          if (name === "recover/preflight/1") {
            expect(opts.choices.map((c: any) => c.value)).toEqual(["retry_preflight", "abort"]);
            expect(opts.data.recoverMode).toBe("preflight_failed");
            expect(opts.data.preflightCode).toBe("not_git_repo");
            expect(typeof opts.data.body).toBe("string");
            expect(opts.data.body).toContain("/not-a-git-repo-yet");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            repoReady = true;
            return { choice: "retry_preflight" };
          }
          if (name.startsWith("signoff/")) {
            expect(typeof opts.data.body).toBe("string");
            expect(opts.data.body.length).toBeGreaterThan(0);
            expect(opts.choices.map((c: any) => c.value)).toContain("request_rework");
            return { choice: "accept_local" };
          }
          throw new Error(`Unexpected ask in Scenario 1: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-1" },
              value: {
                summary: "Small bugfix",
                goalPoints: ["Fix edge case"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "small",
                scopeSignals: {
                  estimatedFiles: 1,
                  crossModule: false,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: false,
                },
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_S1;
            return {
              outcome: "done",
              thread: { threadId: "th-c-1" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4preflight1",
                commitSha: SHA_S1,
                workingTreeClean: true,
                summary: "Implemented fix",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["Fixed"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-1" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Tests green",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-1" },
              value: {
                verdict: "insufficient_evidence",
                reviewedCommitSha: SHA_S1,
                summary: "Missing command log for C1",
                findings: [
                  {
                    id: "F-s1-ev1",
                    sliceId: "s1",
                    contractId: "C1",
                    category: "missing_evidence",
                    severity: "blocker",
                    summary: "Need explicit test proof for C1",
                    evidence: "No command artifact attached",
                    closeCondition: "Attach unit test run evidence for C1",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["Code looks clean, need proof"],
              },
            };
          }
          if (name === "build/slice/s1/evidence-verify/1") {
            expect(opts.interactionMode).toBe("plan");
            return {
              outcome: "done",
              thread: { threadId: "th-ev-1" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                summary: "Attached C1 test output on unchanged SHA",
                scenarioChecks: [{ label: "C1 unit proof", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C1",
                    sliceId: "s1",
                    sha: SHA_S1,
                    method: "unit",
                    passed: true,
                    summary: "unit suite passed",
                    artifactRefs: ["stdout:unit-ok"],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-1" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S1,
                summary: "Evidence verified and approved",
                findings: [],
                closedFindingIds: ["F-s1-ev1"],
                advisoryNotes: [],
                auditHighlights: ["Approved after read-only evidence verification"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "C1 verified on disk diff",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Scenario 1: ${name}`);
        },
      });
      expect(preflightAndEvRun.steps.indexOf("preflight/workspace")).toBeLessThan(
        preflightAndEvRun.steps.indexOf("recover/preflight/1"),
      );
      expect(preflightAndEvRun.steps.indexOf("recover/preflight/1")).toBeLessThan(
        preflightAndEvRun.steps.indexOf("align/brief/1"),
      );
      expect(preflightAndEvRun.agentCalls.map((c) => c.name)).toEqual([
        "align/brief/1",
        "build/slice/s1/implement/1",
        "build/slice/s1/runtime-verify/1/0",
        "build/slice/s1/spec-audit/1",
        "build/slice/s1/evidence-verify/1",
        "build/slice/s1/spec-audit/2",
      ]);
      expect(preflightAndEvRun.result).toMatchObject({
        version: 4,
        deliveredSha: SHA_S1,
        partialDelivery: false,
      });

      repoReady = true;
      resetHistory.length = 0;
      const rollbackRun = executeRun({
        runId: "v4rollback1",
        payload: {
          requirement: "Small fix triggering trust-region rollback",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name) => {
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Scenario 2: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-rb" },
              value: {
                summary: "Fix parser",
                goalPoints: ["Handle empty input"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "small",
                scopeSignals: {
                  estimatedFiles: 1,
                  crossModule: false,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: false,
                },
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_S1;
            return {
              outcome: "done",
              thread: { threadId: "th-c-rb1" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4rollback1",
                commitSha: SHA_S1,
                workingTreeClean: true,
                summary: "Round 1 attempt",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-rb1" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "R1 verified",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-rb" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_S1,
                summary: "Missing empty string guard",
                findings: [
                  {
                    id: "F-s1-01",
                    sliceId: "s1",
                    contractId: "C1",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Empty string returns undefined",
                    evidence: "src/slice1.ts:12",
                    closeCondition: "Return empty array on empty string",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["1 blocker"],
              },
            };
          }
          if (name === "build/slice/s1/implement/2") {
            currentHeadSha = SHA_S1_BAD;
            return {
              outcome: "done",
              thread: { threadId: "th-c-rb1" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4rollback1",
                commitSha: SHA_S1_BAD,
                workingTreeClean: true,
                summary: "Round 2 over-broad edit",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R2"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/2/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-rb1" },
              value: {
                commitSha: SHA_S1_BAD,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "R2 verified",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-rb" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_S1_BAD,
                summary: "Introduced safety_data regression!",
                findings: [
                  {
                    id: "F-s1-sec-reg",
                    sliceId: "s1",
                    contractId: "INVARIANT",
                    category: "safety_data",
                    severity: "blocker",
                    summary: "Removed input sanitization",
                    evidence: "src/slice1.ts:8",
                    closeCondition: "Restore sanitization",
                    status: "open",
                    openedInRound: 2,
                    origin: "regression",
                  },
                ],
                closedFindingIds: ["F-s1-01"],
                advisoryNotes: [],
                auditHighlights: ["Safety regression"],
              },
            };
          }
          if (name === "build/slice/s1/implement/3") {
            expect(opts.brief).toContain("信赖域回退告警");
            expect(opts.brief).toContain("F-s1-01");
            expect(opts.brief).not.toContain("F-s1-sec-reg");
            currentHeadSha = SHA_S1_FIX;
            return {
              outcome: "done",
              thread: { threadId: "th-c-rb3" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4rollback1",
                commitSha: SHA_S1_FIX,
                workingTreeClean: true,
                summary: "Clean surgical fix on top of SHA_S1",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R3"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/3/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-rb3" },
              value: {
                commitSha: SHA_S1_FIX,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "R3 verified",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/3") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-rb" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S1_FIX,
                summary: "Surgical fix closed F-s1-01 cleanly",
                findings: [],
                closedFindingIds: ["F-s1-01"],
                advisoryNotes: [],
                auditHighlights: ["Approved"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "Empty input handled",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Scenario 2: ${name}`);
        },
      });
      expect(resetHistory).toEqual([{ cwd: WT_PATH, sha: SHA_S1 }]);
      expect(rollbackRun.result).toMatchObject({ version: 4, deliveredSha: SHA_S1_FIX });

      const largeRun = executeRun({
        runId: "v4large1",
        payload: {
          requirement: "Build multi-slice billing + audit subsystem",
          project: "/repo",
          requestedTier: "large",
          prototypePolicy: "skip",
          team: {
            coder: coderModel,
            auditor: auditorModel,
            reviewers: [
              { id: "arch-a", label: "架构席 A" },
              { id: "arch-b", label: "架构席 B" },
            ],
          },
        },
        onAsk: (name, opts) => {
          if (name === "align/confirm/1") return { choice: "confirm" };
          if (name === "decision/1") {
            expect(opts.data.contracts).toHaveLength(2);
            expect(opts.data.slices.map((s: any) => s.id)).toEqual(["s1", "s2"]);
            return { choice: "approve", reason: "recommended" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_pr" };
          throw new Error(`Unexpected ask in Scenario 3: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-l" },
              value: {
                summary: "Multi-slice subsystem",
                goalPoints: ["Slice 1 core engine", "Slice 2 audit export"],
                assumptions: [],
                outOfScope: [],
                crossReview: true,
                formalVerify: true,
                tlaScope: "state transitions",
                verifyPlan: ["vp test run"],
                planRationale: "large vertical slices",
                scopeSignals: {
                  estimatedFiles: 18,
                  crossModule: true,
                  touchesAuthOrSecurity: true,
                  touchesConcurrencyOrStateMachine: true,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: true,
                },
              },
            };
          }
          if (name.startsWith("design/proposal/1/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "Proposal",
                architectureHighlights: ["Clean slices"],
                risksFound: ["Race condition"],
                recommendations: ["Use CAS"],
              },
            };
          }
          if (name.startsWith("design/cross-review/1/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "Cross review",
                interceptedRisks: [{ title: "Race", detail: "Use lock" }],
                consensusPoints: ["2 slices"],
                openBusinessQuestions: [],
              },
            };
          }
          if (name === "design/tla/1/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-tla" },
              value: {
                converged: true,
                statesChecked: 4096,
                summary: "TLA converged",
                counterexamples: [
                  { id: "CE-1", title: "Concurrent transition", mitigation: "Atomic CAS" },
                ],
                mitigationsApplied: ["CAS"],
              },
            };
          }
          if (name === "design/synthesis/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-l" },
              value: {
                headline: "Compiled into 2 vertical slices",
                crossReviewBullet: "Intercepted 1 race",
                formalVerifyBullet: "4096 states checked",
                interceptedRisksCount: 1,
                highlights: [{ title: "Plan", detail: "S1 then S2" }],
                decisionPrompt: "Approve 2-slice delivery plan?",
                decisionRationale: "Safe incremental checkpoints",
                decisionOptions: [
                  {
                    id: "recommended",
                    title: "Proceed with S1 -> S2",
                    recommended: true,
                    description: "Incremental slices",
                  },
                ],
                implementationBrief: "Implement S1 and S2 cleanly",
                contracts: [
                  {
                    id: "C1",
                    goalIndex: 0,
                    behavior: "Core engine atomic state",
                    verifyMethod: "ce_test",
                    evidenceSpec: "CE test green",
                    criticality: "safety_data",
                  },
                  {
                    id: "C2",
                    goalIndex: 1,
                    behavior: "Audit export endpoint",
                    verifyMethod: "integration",
                    evidenceSpec: "Integration test green",
                    criticality: "core_behavior",
                  },
                ],
                slices: [
                  {
                    id: "S1",
                    title: "Core atomic engine",
                    goal: "Deliver core state machine",
                    contractIds: ["C1"],
                    dependsOn: [],
                    requiresTlaCe: true,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C1 green"],
                  },
                  {
                    id: "S2",
                    title: "Audit export",
                    goal: "Deliver audit export",
                    contractIds: ["C2"],
                    dependsOn: ["S1"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C2 green"],
                  },
                ],
                globalInvariants: ["No cross-tenant leak"],
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_S1;
            return {
              outcome: "done",
              thread: { threadId: "th-c-l1" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4large1",
                commitSha: SHA_S1,
                workingTreeClean: true,
                summary: "S1 done",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["S1"],
              },
            };
          }
          if (name === "build/slice/s1/ce-tests/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-l1" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                allPassed: true,
                summary: "CE-1 green",
                testFiles: ["src/slice1.ce.test.ts"],
                coveredCaseIds: ["CE-1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-l1" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: true,
                summary: "S1 runtime ok",
                scenarioChecks: [{ label: "S1 tests", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-l" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S1,
                summary: "S1 approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["S1 clean"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "S1 C1 verified",
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s2/implement/1") {
            expect(opts.brief).toContain(SHA_S1.slice(0, 12));
            currentHeadSha = SHA_S2;
            return {
              outcome: "done",
              thread: { threadId: "th-c-l1" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4large1",
                commitSha: SHA_S2,
                workingTreeClean: true,
                summary: "S2 done",
                filesChanged: ["src/slice2.ts"],
                subStepsSummary: ["S2"],
              },
            };
          }
          if (name === "build/slice/s2/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-l1" },
              value: {
                commitSha: SHA_S2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: true,
                summary: "S2 runtime ok",
                scenarioChecks: [{ label: "S2 tests", passed: true }],
              },
            };
          }
          if (name === "build/slice/s2/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-l" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S2,
                summary: "S2 approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["S2 clean"],
                requirementCoverage: [
                  {
                    goalIndex: 1,
                    status: "verified",
                    evidenceFiles: ["src/slice2.ts"],
                    note: "S2 C2 verified",
                  },
                ],
              },
            };
          }
          if (name === "build/integration/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-l1" },
              value: {
                commitSha: SHA_S2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: true,
                summary: "Integration e2e green",
                scenarioChecks: [{ label: "E2E S1+S2", passed: true }],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-l" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S2,
                summary: "Full integration approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["All contracts and invariants green"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "S1 verified",
                  },
                  {
                    goalIndex: 1,
                    status: "verified",
                    evidenceFiles: ["src/slice2.ts"],
                    note: "S2 verified",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Scenario 3: ${name}`);
        },
      });

      const largeAgentNames = largeRun.agentCalls.map((c) => c.name);
      expect(largeAgentNames).toContain("build/slice/s1/ce-tests/1");
      expect(largeAgentNames).not.toContain("build/slice/s2/ce-tests/1");
      expect(largeAgentNames.slice(-8)).toEqual([
        "build/slice/s1/ce-tests/1",
        "build/slice/s1/runtime-verify/1/0",
        "build/slice/s1/spec-audit/1",
        "build/slice/s2/implement/1",
        "build/slice/s2/runtime-verify/1/0",
        "build/slice/s2/spec-audit/1",
        "build/integration/runtime-verify/1/0",
        "build/integration/spec-audit/1",
      ]);
      expect(largeRun.runSealCalls).toEqual([
        {
          op: "seal",
          sha: SHA_S2,
          worktreePath: WT_PATH,
          runtimeSha: SHA_S2,
          auditSha: SHA_S2,
        },
      ]);
      expect(largeRun.result).toMatchObject({
        version: 4,
        deliveredSha: SHA_S2,
        partialDelivery: false,
        completedSlices: [
          { sliceId: "s1", commitSha: SHA_S1, verifiedContracts: ["C1"] },
          { sliceId: "s2", commitSha: SHA_S2, verifiedContracts: ["C2"] },
        ],
      });

      const largeReassembled = reassembleStewardViewStages(largeRun.viewSteps);
      expect(
        Option.isSome(decodeStewardDesignViewOption(largeReassembled.stages.design?.data)),
      ).toBe(true);
      const decodedBuild = decodeStewardBuildViewOption(largeReassembled.stages.build?.data);
      expect(Option.isSome(decodedBuild)).toBe(true);
      if (Option.isSome(decodedBuild)) {
        expect(decodedBuild.value.activeSliceId).toBe("integration");
        expect(
          decodedBuild.value.slices?.map((s) => `${s.id}:${s.status}:${s.checkpointSha}`),
        ).toEqual([`s1:completed:${SHA_S1}`, `s2:completed:${SHA_S2}`]);
        expect(decodedBuild.value.contracts).toHaveLength(2);
      }
      expect(
        Option.isSome(decodeStewardReportViewOption(largeReassembled.stages.report?.data)),
      ).toBe(true);

      let safetyWaiveAttemptCount = 0;
      const safetyBanAsks: Array<{
        readonly name: string;
        readonly data: any;
        readonly choices: any;
      }> = [];
      expect(() =>
        executeRun({
          runId: "v4safeban",
          payload: {
            requirement: "Ensure safety_data cannot be waived",
            project: "/repo",
            skipAlignConfirm: true,
            team: { coder: coderModel, auditor: auditorModel },
          },
          onAsk: (name, opts) => {
            safetyBanAsks.push({ name, data: opts.data, choices: opts.choices });
            safetyWaiveAttemptCount += 1;
            if (safetyWaiveAttemptCount === 1) {
              // Force illegal waive_non_safety attempt -> must be rejected by workflow host!
              return { choice: "waive_non_safety", reason: "trying to bypass safety" };
            }
            return { choice: "abort" };
          },
          onAgent: (name) => {
            if (name === "align/brief/1") {
              return {
                outcome: "done",
                thread: { threadId: "th-st-sb" },
                value: {
                  summary: "Security change",
                  goalPoints: ["Keep auth guard"],
                  assumptions: [],
                  outOfScope: [],
                  crossReview: false,
                  formalVerify: false,
                  verifyPlan: ["vp test run"],
                  planRationale: "small",
                  scopeSignals: {
                    estimatedFiles: 1,
                    crossModule: false,
                    touchesAuthOrSecurity: false,
                    touchesConcurrencyOrStateMachine: false,
                    touchesBillingOrMigration: false,
                    touchesPublicContract: false,
                  },
                },
              };
            }
            if (name.startsWith("build/slice/s1/implement/")) {
              currentHeadSha = SHA_S1;
              return {
                outcome: "done",
                thread: { threadId: "th-c-sb" },
                value: {
                  worktreePath: WT_PATH,
                  branch: "chief-steward/v4safeban",
                  commitSha: SHA_S1,
                  workingTreeClean: true,
                  summary: "Attempt",
                  filesChanged: ["src/slice1.ts"],
                  subStepsSummary: ["Edit"],
                },
              };
            }
            if (name.startsWith("build/slice/s1/runtime-verify/")) {
              return {
                outcome: "done",
                thread: { threadId: "th-c-sb" },
                value: {
                  commitSha: SHA_S1,
                  workingTreeClean: true,
                  passed: true,
                  ceTestsIncludedPassed: false,
                  summary: "Tests pass",
                  scenarioChecks: [{ label: "unit", passed: true }],
                },
              };
            }
            if (name.startsWith("build/slice/s1/spec-audit/")) {
              return {
                outcome: "done",
                thread: { threadId: "th-a-sb" },
                value: {
                  verdict: "blocked",
                  reviewedCommitSha: SHA_S1,
                  summary: "Persistent safety_data flaw",
                  findings: [
                    {
                      id: "F-s1-sec",
                      sliceId: "s1",
                      contractId: "INVARIANT",
                      category: "safety_data",
                      severity: "blocker",
                      summary: "Unencrypted secret written to disk",
                      evidence: "src/slice1.ts:30",
                      closeCondition: "Never write raw secret",
                      status: "open",
                      openedInRound: 1,
                      origin: "initial_audit",
                    },
                  ],
                  closedFindingIds: [],
                  advisoryNotes: [],
                  auditHighlights: ["Safety blocker"],
                },
              };
            }
            throw new Error(`Unexpected agent in Scenario 4a: ${name}`);
          },
        }),
      ).toThrow("WORKFLOW_STOP:");
      expect(safetyBanAsks).toHaveLength(2);
      expect(safetyBanAsks[0]!.data.canWaiveNonSafety).toBe(false);
      expect(safetyBanAsks[0]!.data.canDeliverCompletedSlices).toBe(false);
      expect(safetyBanAsks[0]!.choices.map((c: any) => c.value)).not.toContain("waive_non_safety");
      expect(safetyBanAsks[1]!.data.previousError).toContain("safety_data");

      const waiveRun = executeRun({
        runId: "v4waive1",
        payload: {
          requirement: "Waive non-safety finding cleanly",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name, opts) => {
          if (name.startsWith("recover/build/slice/s1/rework-limit/")) {
            expect(opts.data.canWaiveNonSafety).toBe(true);
            expect(opts.choices.map((c: any) => c.value)).toContain("waive_non_safety");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            return { choice: "waive_non_safety", reason: "非底线边角文案，后续单独立项" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Scenario 4b: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-w" },
              value: {
                summary: "Minor copy tweak",
                goalPoints: ["Update label"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "small",
                scopeSignals: {
                  estimatedFiles: 1,
                  crossModule: false,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: false,
                },
              },
            };
          }
          if (name.startsWith("build/slice/s1/implement/")) {
            currentHeadSha = SHA_S1;
            return {
              outcome: "done",
              thread: { threadId: "th-c-w" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4waive1",
                commitSha: SHA_S1,
                workingTreeClean: true,
                summary: "Edit",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["Edit"],
              },
            };
          }
          if (name.startsWith("build/slice/s1/runtime-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-c-w" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Tests pass",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name.startsWith("build/slice/s1/spec-audit/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-a-w" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_S1,
                summary: "Secondary edge case",
                findings: [
                  {
                    id: "F-s1-minor",
                    sliceId: "s1",
                    contractId: "C1",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Tooltip truncation at 320px",
                    evidence: "src/slice1.ts:5",
                    closeCondition: "Wrap tooltip text",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["Minor layout diff"],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            expect(opts.brief).toContain("F-s1-minor");
            expect(opts.brief).toContain("非底线边角文案，后续单独立项");
            return {
              outcome: "done",
              thread: { threadId: "th-a-w" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S1,
                summary: "Confirmed written waiver and zero safety_data issues",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["Waiver acknowledged"],
              },
            };
          }
          throw new Error(`Unexpected agent in Scenario 4b: ${name}`);
        },
      });
      expect(waiveRun.result).toMatchObject({
        version: 4,
        deliveredSha: SHA_S1,
        waivedContracts: ["C1"],
        waivedFindingIds: ["F-s1-minor"],
        completedSlices: [
          {
            sliceId: "s1",
            commitSha: SHA_S1,
            verifiedContracts: [],
            waivedContracts: ["C1"],
            waivedFindingIds: ["F-s1-minor"],
          },
        ],
      });
      const waiveReport = reassembleStewardViewStages(waiveRun.viewSteps).stages.report
        ?.data as any;
      expect(Option.isSome(decodeStewardReportViewOption(waiveReport))).toBe(true);
      expect(waiveReport.residualRisks.some((r: string) => r.includes("F-s1-minor"))).toBe(true);
      expect(waiveReport.waivedContracts).toEqual(["C1"]);

      resetHistory.length = 0;
      const partialRun = executeRun({
        runId: "v4partial1",
        payload: {
          requirement: "Deliver S1 when S2 exhausts budget",
          project: "/repo",
          requestedTier: "large",
          prototypePolicy: "skip",
          team: {
            coder: coderModel,
            auditor: auditorModel,
            reviewers: [
              { id: "arch-a", label: "架构席 A" },
              { id: "arch-b", label: "架构席 B" },
            ],
          },
        },
        onAsk: (name, opts) => {
          if (name === "align/confirm/1") return { choice: "confirm" };
          if (name === "decision/1") return { choice: "approve", reason: "recommended" };
          if (name.startsWith("recover/build/slice/s2/rework-limit/")) {
            expect(opts.data.canDeliverCompletedSlices).toBe(true);
            expect(opts.data.completedSlices).toEqual([
              {
                sliceId: "s1",
                title: "Core slice 1",
                commitSha: SHA_S1,
                verifiedContracts: ["C1"],
              },
            ]);
            expect(opts.choices.map((c: any) => c.value)).toContain("deliver_completed_slices");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            return { choice: "deliver_completed_slices" };
          }
          if (name.startsWith("signoff/")) {
            expect(opts.data.partialDelivery).toBe(true);
            return { choice: "accept_local" };
          }
          throw new Error(`Unexpected ask in Scenario 5: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-p" },
              value: {
                summary: "Two-slice partial delivery test",
                goalPoints: ["Core S1", "Optional S2"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "large",
                scopeSignals: {
                  estimatedFiles: 18,
                  crossModule: true,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: true,
                },
              },
            };
          }
          if (name.startsWith("design/proposal/1/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "Prop",
                architectureHighlights: ["2 slices"],
                risksFound: [],
                recommendations: [],
              },
            };
          }
          if (name.startsWith("design/cross-review/1/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "CR",
                interceptedRisks: [],
                consensusPoints: [],
                openBusinessQuestions: [],
              },
            };
          }
          if (name === "design/synthesis/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st-p" },
              value: {
                headline: "Two slices",
                crossReviewBullet: "Checked",
                interceptedRisksCount: 0,
                highlights: [],
                decisionPrompt: "Approve?",
                decisionRationale: "OK",
                decisionOptions: [
                  { id: "recommended", title: "Go", recommended: true, description: "Go" },
                ],
                implementationBrief: "Build S1 then S2",
                contracts: [
                  {
                    id: "C1",
                    goalIndex: 0,
                    behavior: "Core S1 behavior",
                    verifyMethod: "unit",
                    evidenceSpec: "unit green",
                    criticality: "core_behavior",
                  },
                  {
                    id: "C2",
                    goalIndex: 1,
                    behavior: "S2 behavior",
                    verifyMethod: "unit",
                    evidenceSpec: "unit green",
                    criticality: "core_behavior",
                  },
                ],
                slices: [
                  {
                    id: "s1",
                    title: "Core slice 1",
                    goal: "S1",
                    contractIds: ["C1"],
                    dependsOn: [],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C1 ok"],
                  },
                  {
                    id: "s2",
                    title: "Blocked slice 2",
                    goal: "S2",
                    contractIds: ["C2"],
                    dependsOn: ["s1"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C2 ok"],
                  },
                ],
                globalInvariants: ["Keep S1 intact"],
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_S1;
            return {
              outcome: "done",
              thread: { threadId: "th-c-p" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4partial1",
                commitSha: SHA_S1,
                workingTreeClean: true,
                summary: "S1 done",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["S1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c-p" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S1 green",
                scenarioChecks: [{ label: "S1", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-p" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S1,
                summary: "S1 approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["S1 ok"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "S1 C1 ok",
                  },
                ],
              },
            };
          }
          if (name.startsWith("build/slice/s2/implement/")) {
            const round = Number(name.split("/").at(-1));
            currentHeadSha = round === 1 ? SHA_S2 : round === 2 ? SHA_S2_R2 : SHA_S2_R3;
            return {
              outcome: "done",
              thread: { threadId: "th-c-p" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4partial1",
                commitSha: currentHeadSha,
                workingTreeClean: true,
                summary: `S2 R${round}`,
                filesChanged: ["src/slice2.ts"],
                subStepsSummary: [`S2 R${round}`],
              },
            };
          }
          if (name.startsWith("build/slice/s2/runtime-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-c-p" },
              value: {
                commitSha: currentHeadSha,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S2 verify",
                scenarioChecks: [{ label: "S2", passed: true }],
              },
            };
          }
          if (name.startsWith("build/slice/s2/spec-audit/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-a-p" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: currentHeadSha,
                summary: "S2 still failing C2",
                findings: [
                  {
                    id: "F-s2-01",
                    sliceId: "s2",
                    contractId: "C2",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "C2 core behavior broken",
                    evidence: "src/slice2.ts:22",
                    closeCondition: "Implement C2 properly",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["S2 blocked"],
              },
            };
          }
          if (name === "build/integration/evidence-verify/1") {
            expect(opts.interactionMode).toBe("plan");
            expect(currentHeadSha).toBe(SHA_S1);
            return {
              outcome: "done",
              thread: { threadId: "th-ev-p" },
              value: {
                commitSha: SHA_S1,
                workingTreeClean: true,
                passed: true,
                summary: "Verified rolled-back S1 checkpoint cleanly",
                scenarioChecks: [{ label: "S1 checkpoint green", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C1",
                    sliceId: "integration",
                    sha: SHA_S1,
                    method: "unit",
                    passed: true,
                    summary: "S1 green after rollback",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a-p" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_S1,
                summary: "S1 partial delivery approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: ["Partial delivery clean"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "Delivered S1 C1 verified",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Scenario 5: ${name}`);
        },
      });
      expect(resetHistory).toEqual([{ cwd: WT_PATH, sha: SHA_S1 }]);
      expect(partialRun.runSealCalls).toEqual([
        {
          op: "seal",
          sha: SHA_S1,
          worktreePath: WT_PATH,
          runtimeSha: SHA_S1,
          auditSha: SHA_S1,
        },
      ]);
      expect(partialRun.result).toMatchObject({
        version: 4,
        deliveredSha: SHA_S1,
        partialDelivery: true,
        completedSlices: [{ sliceId: "s1", commitSha: SHA_S1, verifiedContracts: ["C1"] }],
      });
      const partialReport = reassembleStewardViewStages(partialRun.viewSteps).stages.report
        ?.data as any;
      expect(Option.isSome(decodeStewardReportViewOption(partialReport))).toBe(true);
      expect(partialReport.partialDelivery).toBe(true);
      expect(
        partialReport.residualRisks.some((r: string) => r.includes("partialDelivery=true")),
      ).toBe(true);
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("enforces v4 P0/P1 audit hardening, safety lock, evidence validation, and safeResetWorktreeOnDisk guards", async () => {
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };
    g.Effect = Effect;
    g.Schema = Schema;
    g.Option = Option;
    g.Duration = Duration;
    g.T3 = {
      workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
        name,
        ...options,
        body,
      }),
      step: Object.assign(() => Effect.void, { try: () => Effect.void }),
      agent: Object.assign(() => Effect.void, { try: () => Effect.void }),
      ask: () => Effect.void,
      wait: () => Effect.void,
      steward: () => Effect.succeed({ messages: [], mode: "continue", degraded: false }),
      stop: (reason: string) => Effect.fail(reason),
      title: () => Effect.void,
      tags: () => Effect.void,
    };

    try {
      const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
        mode: "strip",
      });
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#v4-p0-p1-unit`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: Record<string, any>;
      };
      const internal = evaluated.__chiefStewardInternal;

      // P1-3: v4 runtime fix bounds aligned to server chargeRecovery (2)
      expect(internal.MAX_SLICE_RUNTIME_FIX).toBe(2);
      expect(internal.MAX_INTEGRATION_RUNTIME_FIX).toBe(2);
      expect(internal.MAX_SMALL_SHRINK_RETRIES).toBe(2);

      // P0-1: ModelAuditFindingInputSchema rejects model-emitted "waived" / "deferred"
      const decodeModelFinding = Schema.decodeUnknownOption(
        internal.schemas.ModelAuditFindingInputSchema,
      );
      const decodeHostFinding = Schema.decodeUnknownOption(internal.schemas.StewardFindingSchema);
      const baseFinding = {
        id: "F-SEC-01",
        sliceId: "s1",
        contractId: "C1",
        category: "safety_data",
        severity: "blocker",
        summary: "Auth check skipped",
        evidence: "src/auth.ts:12",
        closeCondition: "Restore auth guard",
        openedInRound: 1,
        origin: "initial_audit",
      };
      expect(Option.isSome(decodeModelFinding({ ...baseFinding, status: "open" }))).toBe(true);
      expect(Option.isSome(decodeModelFinding({ ...baseFinding, status: "closed" }))).toBe(true);
      expect(Option.isNone(decodeModelFinding({ ...baseFinding, status: "waived" }))).toBe(true);
      expect(Option.isNone(decodeModelFinding({ ...baseFinding, status: "deferred" }))).toBe(true);
      expect(
        Option.isSome(
          decodeHostFinding({ ...baseFinding, status: "waived", safetyProtected: true }),
        ),
      ).toBe(true);

      const safetyContracts = [
        {
          id: "C1",
          goalIndex: 0,
          behavior: "Enforce token authentication",
          verifyMethod: "unit",
          evidenceSpec: "auth unit test",
          criticality: "safety_data",
        },
        {
          id: "C2",
          goalIndex: 1,
          behavior: "Format badge label",
          verifyMethod: "unit",
          evidenceSpec: "ui test",
          criticality: "secondary",
        },
      ];

      // P0-1: Brand-new safety_data finding with status="waived" / "deferred" / "closed" MUST be forced open & blocked
      for (const forgedStatus of ["waived", "deferred", "closed"] as const) {
        const res = internal.evaluateAuditVerdictV4({
          auditPhase: "initial",
          round: 1,
          sliceId: "s1",
          currentCommitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
          verdict: "approved",
          summary: "Trying to self-dismiss safety issue",
          contracts: safetyContracts,
          validContractIds: ["C1", "C2"],
          closedFindingIds: ["F-NEW-SEC"],
          findings: [
            {
              ...baseFinding,
              id: "F-NEW-SEC",
              status: forgedStatus,
            },
          ],
          advisoryNotes: [],
        });
        expect(res.action).toBe("rework");
        expect(res.effectiveVerdict).toBe("blocked");
        expect(res.score.safetyBlockers).toBe(1);
        expect(res.openFindings).toHaveLength(1);
        expect(res.openFindings[0]).toMatchObject({
          id: "F-NEW-SEC",
          status: "open",
          category: "safety_data",
          safetyProtected: true,
        });
      }

      // P0-1: Prior open finding cannot be waived/deferred by model (even if also placed in closedFindingIds)
      const priorOpen = [
        {
          id: "F-OLD-01",
          sliceId: "s1",
          contractId: "C2",
          category: "contract_violation",
          severity: "blocker",
          summary: "Missing edge case",
          evidence: "src/app.ts:9",
          closeCondition: "Add edge test",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
      ];
      for (const forgedStatus of ["waived", "deferred"] as const) {
        const res = internal.evaluateAuditVerdictV4({
          auditPhase: "recheck",
          round: 2,
          sliceId: "s1",
          currentCommitSha: "bbbb2222cccc3333dddd4444eeee5555ffff6666",
          verdict: "approved",
          summary: "Model tried to waive prior open finding",
          priorFindings: priorOpen,
          contracts: safetyContracts,
          validContractIds: ["C1", "C2"],
          closedFindingIds: ["F-OLD-01"],
          findings: [
            {
              ...priorOpen[0],
              status: forgedStatus,
            },
          ],
        });
        expect(res.action).toBe("rework");
        expect(res.openFindings.map((f: any) => f.id)).toEqual(["F-OLD-01"]);
        expect(res.openFindings[0]!.status).toBe("open");
      }

      // P1-4: Recheck new safety_data finding with origin="initial_audit" MUST block & auto-upgrade origin="missed_critical"
      const recheckSafetyInitialOrigin = internal.evaluateAuditVerdictV4({
        auditPhase: "recheck",
        round: 2,
        sliceId: "s1",
        currentCommitSha: "bbbb2222cccc3333dddd4444eeee5555ffff6666",
        verdict: "blocked",
        summary: "Late safety issue discovered",
        priorFindings: priorOpen,
        contracts: safetyContracts,
        validContractIds: ["C1", "C2"],
        closedFindingIds: ["F-OLD-01"],
        findings: [
          {
            id: "F-LATE-SEC",
            sliceId: "s1",
            contractId: "C1",
            category: "safety_data",
            severity: "blocker",
            summary: "SQL injection in lookup",
            evidence: "src/db.ts:44",
            closeCondition: "Use parameterized query",
            status: "open",
            openedInRound: 2,
            origin: "initial_audit",
          },
        ],
      });
      expect(recheckSafetyInitialOrigin.action).toBe("rework");
      expect(recheckSafetyInitialOrigin.deferredFindings).toHaveLength(0);
      expect(recheckSafetyInitialOrigin.openFindings[0]).toMatchObject({
        id: "F-LATE-SEC",
        category: "safety_data",
        safetyProtected: true,
        origin: "missed_critical",
      });

      // P1-4: Merging same ID upgrades ordinary finding -> safety_data and NEVER downgrades safety_data back
      const upgraded = internal.evaluateAuditVerdictV4({
        auditPhase: "recheck",
        round: 2,
        sliceId: "s1",
        currentCommitSha: "bbbb2222cccc3333dddd4444eeee5555ffff6666",
        verdict: "blocked",
        summary: "Escalated to safety_data",
        priorFindings: priorOpen,
        contracts: safetyContracts,
        validContractIds: ["C1", "C2"],
        findings: [
          {
            ...priorOpen[0],
            category: "safety_data",
            status: "open",
          },
        ],
      });
      expect(upgraded.openFindings[0]).toMatchObject({
        id: "F-OLD-01",
        category: "safety_data",
        safetyProtected: true,
      });

      const attemptedDowngrade = internal.evaluateAuditVerdictV4({
        auditPhase: "recheck",
        round: 3,
        sliceId: "s1",
        currentCommitSha: "cccc3333dddd4444eeee5555ffff6666aaaa1111",
        verdict: "blocked",
        summary: "Model tried to downgrade safety finding to contract_violation",
        priorFindings: upgraded.ledger,
        contracts: safetyContracts,
        validContractIds: ["C1", "C2"],
        findings: [
          {
            ...priorOpen[0],
            category: "contract_violation",
            severity: "non_blocking",
            status: "open",
          },
        ],
      });
      expect(attemptedDowngrade.openFindings[0]).toMatchObject({
        id: "F-OLD-01",
        category: "safety_data",
        severity: "blocker",
        safetyProtected: true,
      });

      // P1-4: Missing-evidence safety finding routes to evidence_only while retaining safetyProtected=true (non-waivable)
      const missingEvSafety = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        verdict: "blocked",
        summary: "Suspected auth bypass without evidence",
        contracts: safetyContracts,
        validContractIds: ["C1", "C2"],
        findings: [
          {
            id: "F-SEC-NOEV",
            sliceId: "s1",
            contractId: "C1",
            category: "safety_data",
            severity: "blocker",
            summary: "Possible token leak",
            evidence: "",
            closeCondition: "",
            status: "open",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(missingEvSafety.action).toBe("evidence_only");
      expect(missingEvSafety.score.safetyBlockers).toBe(1);
      expect(missingEvSafety.openFindings[0]).toMatchObject({
        id: "F-SEC-NOEV-EVIDENCE",
        category: "missing_evidence",
        safetyProtected: true,
      });
      expect(
        internal.isFindingSafetyProtectedV4(missingEvSafety.openFindings[0], safetyContracts),
      ).toBe(true);

      // P1-5: validateEvidenceRecordsV4 rejects empty / stale sha / failed / unknown contractId
      const validSha = "1111111111111111111111111111111111111111";
      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [],
          expectedSha: validSha,
          targetContractIds: ["C1"],
        }).ok,
      ).toBe(false);
      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [
            {
              contractId: "C1",
              sliceId: "s1",
              sha: "2222222222222222222222222222222222222222",
              method: "unit",
              passed: true,
              summary: "stale",
              artifactRefs: [],
              touchedPrefixes: [],
            },
          ],
          expectedSha: validSha,
          targetContractIds: ["C1"],
        }).ok,
      ).toBe(false);
      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [
            {
              contractId: "C1",
              sliceId: "s1",
              sha: validSha,
              method: "unit",
              passed: false,
              summary: "fail",
              artifactRefs: [],
              touchedPrefixes: [],
            },
          ],
          expectedSha: validSha,
          targetContractIds: ["C1"],
        }).ok,
      ).toBe(false);
      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [
            {
              contractId: "C99",
              sliceId: "s1",
              sha: validSha,
              method: "unit",
              passed: true,
              summary: "wrong contract",
              artifactRefs: [],
              touchedPrefixes: [],
            },
          ],
          expectedSha: validSha,
          targetContractIds: ["C1"],
        }).ok,
      ).toBe(false);
      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [
            {
              contractId: "C1",
              sliceId: "s1",
              sha: validSha,
              method: "unit",
              passed: true,
              summary: "ok",
              artifactRefs: ["log"],
              touchedPrefixes: ["src/"],
            },
          ],
          expectedSha: validSha,
          targetContractIds: ["C1"],
        }).ok,
      ).toBe(true);

      // P0-3: safeResetWorktreeOnDisk rejects verify mode, dirty tree, manual HEAD drift, wrong branch, untrusted target, non-commit target
      const SHA_BASE = "1000000000000000000000000000000000000000";
      const SHA_CUR = "2000000000000000000000000000000000000000";
      const SHA_MANUAL = "3000000000000000000000000000000000000000";
      const SHA_UNTRUSTED = "4000000000000000000000000000000000000000";
      let mockDirty = false;
      let mockHead = SHA_CUR;
      let mockBranch = "chief-steward/test";
      let mockIsCommit = true;
      let mockResetCalls = 0;

      g.__chiefStewardGitInspector = () => ({
        ok: true,
        clean: !mockDirty,
        headSha: mockHead,
        error: null,
      });
      g.__chiefStewardV2GitMock = {
        worktreeExists: () => true,
        getCurrentBranch: () => mockBranch,
        isValidCommitObject: () => mockIsCommit,
        resetWorktreeHard: (_cwd: string, sha: string) => {
          mockResetCalls += 1;
          mockHead = sha;
          return { ok: true, headSha: sha, error: null };
        },
      };

      const verifyModeDenied = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_BASE,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "verify",
      });
      expect(verifyModeDenied.ok).toBe(false);
      expect(mockResetCalls).toBe(0);

      mockDirty = true;
      const dirtyDenied = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_BASE,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "continue",
      });
      expect(dirtyDenied.ok).toBe(false);
      expect(dirtyDenied.error).toContain("未提交");
      expect(mockResetCalls).toBe(0);

      mockDirty = false;
      mockHead = SHA_MANUAL;
      const headDriftDenied = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_BASE,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "continue",
      });
      expect(headDriftDenied.ok).toBe(false);
      expect(headDriftDenied.error).toContain("HEAD");
      expect(mockResetCalls).toBe(0);

      mockHead = SHA_CUR;
      mockBranch = "main";
      const wrongBranchDenied = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_BASE,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "continue",
      });
      expect(wrongBranchDenied.ok).toBe(false);
      expect(mockResetCalls).toBe(0);

      mockBranch = "chief-steward/test";
      const untrustedTargetDenied = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_UNTRUSTED,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "continue",
      });
      expect(untrustedTargetDenied.ok).toBe(false);
      expect(mockResetCalls).toBe(0);

      mockIsCommit = false;
      const nonCommitDenied = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_BASE,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "continue",
      });
      expect(nonCommitDenied.ok).toBe(false);
      expect(mockResetCalls).toBe(0);

      mockIsCommit = true;
      const safeAllowed = internal.safeResetWorktreeOnDisk({
        worktreePath: "/tmp/wt",
        expectedBranch: "chief-steward/test",
        expectedHeadSha: SHA_CUR,
        targetSha: SHA_BASE,
        allowedTargetShas: [SHA_BASE],
        stewardMode: "continue",
      });
      expect(safeAllowed).toEqual({ ok: true, headSha: SHA_BASE, error: null });
      expect(mockResetCalls).toBe(1);
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("executes chief-steward@4 P0/P1 e2e regressions: evidence-limit zero-implement, safe reset guard, integration rollback realign, signoff rework, small shrink recheck, runtime cap=2, and slice artifact isolation", async () => {
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    const BASE_SHA = "1000000000000000000000000000000000000000";
    const SHA_1 = "1111111111111111111111111111111111111111";
    const SHA_2 = "2222222222222222222222222222222222222222";
    const SHA_3 = "3333333333333333333333333333333333333333";
    const SHA_4 = "4444444444444444444444444444444444444444";
    const WT_PATH = "/tmp/wt-steward-v4-reg";
    const coderModel = { instanceId: "inst-coder", model: "gemini-4-hydrogen" };
    const auditorModel = { instanceId: "inst-auditor", model: "gpt-6.2-sol" };
    const altAuditorModel = { instanceId: "inst-auditor-2", model: "claude-opus-5-5" };

    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "steward"; readonly name: string; readonly request: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    let currentHeadSha = SHA_1;
    let worktreeDirty = false;
    let stewardMode: "continue" | "verify" = "continue";
    let diffFiles: Array<{
      readonly path: string;
      readonly status: string;
      readonly additions: number;
      readonly deletions: number;
      readonly category: "production" | "test" | "config";
    }> = [
      { path: "src/slice1.ts", status: "A", additions: 10, deletions: 0, category: "production" },
      { path: "src/slice2.ts", status: "A", additions: 10, deletions: 0, category: "production" },
    ];
    let diffNames = ["src/slice1.ts", "src/slice2.ts"];
    const validScreenshots = new Set<string>(["/tmp/s1-ui.png", "/tmp/s2-ui.png"]);
    const resetCalls: Array<{ readonly cwd: string; readonly sha: string }> = [];

    try {
      g.Schema = Schema;
      g.Option = Option;
      g.Duration = Duration;
      g.Effect = {
        gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
        all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
        sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
        succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
        fail: (err: unknown) => makeSim({ _tag: "fail", err }),
      };
      g.T3 = {
        workflow: (name: string, opts: { readonly version: number }, body: any) => ({
          name,
          version: opts.version,
          body,
        }),
        step: Object.assign(
          (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
          {
            try: (name: string, _opts: unknown, eff: SimEffect) =>
              makeSim({ _tag: "step", name, eff }),
          },
        ),
        agent: Object.assign(
          (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
          {
            try: (name: string, opts: Record<string, any>) =>
              makeSim({ _tag: "agent", name, opts }),
          },
        ),
        ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
        wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
        steward: (name: string, request: Record<string, any>) =>
          makeSim({ _tag: "steward", name, request }),
        stop: (reason: string) => makeSim({ _tag: "stop", reason }),
        title: () => makeSim({ _tag: "noop" }),
        tags: () => makeSim({ _tag: "noop" }),
      };
      g.__chiefStewardGitInspector = () => ({
        ok: true,
        clean: !worktreeDirty,
        headSha: currentHeadSha,
        error: null,
      });
      g.__chiefStewardV2GitMock = {
        resolveBaseRef: () => ({
          baseRef: "main",
          initialBaseCommitSha: BASE_SHA,
          isGitRepository: true,
        }),
        captureBaseCommit: () => BASE_SHA,
        inspectDiff: () => ({ ok: true, files: diffFiles }),
        inspectDiffNameOnly: () => diffNames,
        verifyScreenshot: (p: string) => validScreenshots.has(p),
        resetWorktreeHard: (cwd: string, sha: string) => {
          resetCalls.push({ cwd, sha });
          currentHeadSha = sha;
          return { ok: true, headSha: sha, error: null };
        },
      };

      const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE);
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#v4-p0-p1-e2e`;
      const mod = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: {
          readonly definitionV4: {
            readonly body: (payload: any, run: { readonly id: string }) => SimEffect;
          };
        };
      };
      const v4 = mod.__chiefStewardInternal.definitionV4;

      const runV4 = (params: {
        readonly runId: string;
        readonly payload: Record<string, any>;
        readonly onAgent: (name: string, opts: Record<string, any>) => any;
        readonly onAsk: (name: string, opts: Record<string, any>) => any;
        readonly onSteward?: (name: string, request: Record<string, any>) => any;
      }) => {
        const steps: Array<string> = [];
        const agentCalls: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
        const askCalls: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
        const sealCalls: Array<Record<string, any>> = [];
        const viewSteps: Array<{
          readonly name: string;
          readonly status: string;
          readonly result: unknown;
        }> = [];

        const evalEff = (eff: SimEffect): any => {
          switch (eff._tag) {
            case "noop":
              return undefined;
            case "succeed":
              return eff.val;
            case "sync":
              return eff.fn();
            case "fail":
              throw eff.err;
            case "stop":
              throw new Error(`WORKFLOW_STOP:${eff.reason}`);
            case "all":
              return eff.items.map((item) => evalEff(item));
            case "step": {
              steps.push(eff.name);
              const val = evalEff(eff.eff);
              if (eff.name.startsWith("view/")) {
                viewSteps.push({ name: eff.name, status: "completed", result: val });
              }
              return val;
            }
            case "wait":
              return Option.none();
            case "steward": {
              steps.push(eff.name);
              if (eff.request.op === "seal") sealCalls.push(eff.request);
              if (params.onSteward) {
                const custom = params.onSteward(eff.name, eff.request);
                if (custom !== undefined) return custom;
              }
              return {
                messages: [],
                mode: stewardMode,
                worktreePath: WT_PATH,
                branch: `chief-steward/${params.runId}`,
                degraded: false,
              };
            }
            case "ask": {
              steps.push(eff.name);
              askCalls.push({ name: eff.name, opts: eff.opts });
              return Option.some(params.onAsk(eff.name, eff.opts));
            }
            case "agent": {
              steps.push(eff.name);
              agentCalls.push({ name: eff.name, opts: eff.opts });
              return params.onAgent(eff.name, eff.opts);
            }
            case "gen": {
              const iter = eff.body();
              let next = iter.next();
              while (!next.done) {
                next = iter.next(evalEff(next.value as SimEffect));
              }
              return next.value;
            }
          }
        };

        const result = evalEff(v4.body(params.payload, { id: params.runId }));
        return { result, steps, agentCalls, askCalls, sealCalls, viewSteps };
      };

      const makeSmallAlign = (goal = "Deliver fix") => ({
        outcome: "done",
        thread: { threadId: "th-st" },
        value: {
          summary: goal,
          goalPoints: [goal],
          assumptions: [],
          outOfScope: [],
          crossReview: false,
          formalVerify: false,
          verifyPlan: ["vp test run"],
          planRationale: "small",
          scopeSignals: {
            estimatedFiles: 1,
            crossModule: false,
            touchesAuthOrSecurity: false,
            touchesConcurrencyOrStateMachine: false,
            touchesBillingOrMigration: false,
            touchesPublicContract: false,
          },
        },
      });

      currentHeadSha = SHA_1;
      worktreeDirty = false;
      stewardMode = "continue";
      const evLimitRun = runV4({
        runId: "v4evlim",
        payload: {
          requirement: "Verify evidence-limit never falls into implement",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name, opts) => {
          if (name === "recover/build/slice/s1/evidence-limit/2/1") {
            expect(opts.choices.map((c: any) => c.value)).toEqual([
              "retry_evidence_verify",
              "switch_auditor",
              "abort",
            ]);
            expect(typeof opts.data.body).toBe("string");
            expect(opts.data.body).toContain("禁止自动回落编码");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            return { choice: "retry_evidence_verify" };
          }
          if (name === "recover/build/slice/s1/evidence-limit/3/1") {
            return { choice: "switch_auditor", reason: JSON.stringify(altAuditorModel) };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Regression A: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") return makeSmallAlign("Evidence only test");
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4evlim",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "Implemented once",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["Done"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Tests green",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (
            name === "build/slice/s1/spec-audit/1" ||
            name === "build/slice/s1/spec-audit/2" ||
            name === "build/slice/s1/spec-audit/3"
          ) {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "insufficient_evidence",
                reviewedCommitSha: SHA_1,
                summary: "Need proof",
                findings: [
                  {
                    id: "F-EV-1",
                    sliceId: "s1",
                    contractId: "C1",
                    category: "missing_evidence",
                    severity: "blocker",
                    summary: "Attach C1 proof",
                    evidence: "Missing artifact",
                    closeCondition: "Attach unit proof",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name.startsWith("build/slice/s1/evidence-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-ev" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                summary: "Attached read-only proof",
                scenarioChecks: [{ label: "C1 proof", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C1",
                    sliceId: "s1",
                    sha: SHA_1,
                    method: "unit",
                    passed: true,
                    summary: "ok",
                    artifactRefs: ["log:1"],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/4") {
            return {
              outcome: "done",
              thread: { threadId: "th-a2" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "Alt auditor approved",
                findings: [],
                closedFindingIds: ["F-EV-1"],
                advisoryNotes: [],
                auditHighlights: ["Clean"],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Regression A: ${name}`);
        },
      });
      const implCallsA = evLimitRun.agentCalls.filter((c) => c.name.includes("/implement/"));
      expect(implCallsA).toHaveLength(1);
      expect(evLimitRun.askCalls.map((a) => a.name)).toContain(
        "recover/build/slice/s1/evidence-limit/2/1",
      );
      expect(evLimitRun.askCalls.map((a) => a.name)).toContain(
        "recover/build/slice/s1/evidence-limit/3/1",
      );
      expect(evLimitRun.result.deliveredSha).toBe(SHA_1);

      resetCalls.length = 0;
      currentHeadSha = SHA_1;
      worktreeDirty = false;
      stewardMode = "continue";
      let resetBlockedSeen = 0;
      const safeResetE2eRun = runV4({
        runId: "v4rstblk",
        payload: {
          requirement: "Protect user dirty edits on trust-region rollback",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onSteward: (name) => {
          if (name.startsWith("steward/checkpoint/pre-reset/") && resetBlockedSeen === 0) {
            worktreeDirty = true;
          }
          return undefined;
        },
        onAsk: (name, opts) => {
          if (name.startsWith("recover/build/slice/s1/reset-blocked/")) {
            resetBlockedSeen += 1;
            expect(opts.data.recoverMode).toBe("reset_blocked");
            expect(typeof opts.data.body).toBe("string");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            if (resetBlockedSeen === 1) {
              // First blocked by dirty tree -> switch to verify mode and retry to prove verify also blocks!
              worktreeDirty = false;
              stewardMode = "verify";
              return { choice: "retry_reset" };
            }
            // Second blocked by verify mode -> restore continue mode and retry -> succeeds!
            stewardMode = "continue";
            return { choice: "retry_reset" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Regression B: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") return makeSmallAlign("Safe reset test");
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4rstblk",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "R1",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_1,
                summary: "1 bug",
                findings: [
                  {
                    id: "F-1",
                    sliceId: "s1",
                    contractId: "C1",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Bug 1",
                    evidence: "src/slice1.ts:3",
                    closeCondition: "Fix Bug 1",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/slice/s1/implement/2") {
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4rstblk",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "R2",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R2"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/2/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_2,
                summary: "Safety regression",
                findings: [
                  {
                    id: "F-SEC-REG",
                    sliceId: "s1",
                    contractId: "INVARIANT",
                    category: "safety_data",
                    severity: "blocker",
                    summary: "Removed auth guard",
                    evidence: "src/slice1.ts:4",
                    closeCondition: "Restore auth guard",
                    status: "open",
                    openedInRound: 2,
                    origin: "regression",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/slice/s1/implement/3") {
            currentHeadSha = SHA_3;
            return {
              outcome: "done",
              thread: { threadId: "th-c3" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4rstblk",
                commitSha: SHA_3,
                workingTreeClean: true,
                summary: "R3 clean",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R3"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/3/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c3" },
              value: {
                commitSha: SHA_3,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/3") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_3,
                summary: "Approved",
                findings: [],
                closedFindingIds: ["F-1"],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Regression B: ${name}`);
        },
      });
      expect(resetBlockedSeen).toBe(2);
      expect(resetCalls).toEqual([{ cwd: WT_PATH, sha: SHA_1 }]);
      expect(safeResetE2eRun.result.deliveredSha).toBe(SHA_3);

      resetCalls.length = 0;
      currentHeadSha = SHA_1;
      worktreeDirty = false;
      stewardMode = "continue";
      const intRealignRun = runV4({
        runId: "v4intaln",
        payload: {
          requirement: "Integration rollback clears stale SHA and re-aligns before waive",
          project: "/repo",
          requestedTier: "large",
          prototypePolicy: "skip",
          team: {
            coder: coderModel,
            auditor: auditorModel,
            reviewers: [
              { id: "arch-a", label: "架构席 A" },
              { id: "arch-b", label: "架构席 B" },
            ],
          },
        },
        onAsk: (name, opts) => {
          if (name === "align/confirm/1") return { choice: "confirm" };
          if (name === "decision/1") return { choice: "approve", reason: "recommended" };
          if (name.startsWith("recover/build/integration/rework-limit/")) {
            expect(opts.data.canWaiveNonSafety).toBe(true);
            expect(typeof opts.data.body).toBe("string");
            expect(opts.data.body).toContain("只读补证");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            return { choice: "waive_non_safety", reason: "非底线样式细节，后续独立跟进" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Regression C: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st" },
              value: {
                summary: "Two-slice integration rollback test",
                goalPoints: ["Slice 1", "Slice 2"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "large",
                scopeSignals: {
                  estimatedFiles: 16,
                  crossModule: true,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: true,
                },
              },
            };
          }
          if (name.startsWith("design/proposal/") || name.startsWith("design/cross-review/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "ok",
                architectureHighlights: [],
                risksFound: [],
                recommendations: [],
                interceptedRisks: [],
                consensusPoints: [],
                openBusinessQuestions: [],
              },
            };
          }
          if (name === "design/synthesis/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st" },
              value: {
                headline: "2 slices",
                crossReviewBullet: "ok",
                interceptedRisksCount: 0,
                highlights: [],
                decisionPrompt: "Go?",
                decisionRationale: "ok",
                decisionOptions: [
                  { id: "recommended", title: "Go", recommended: true, description: "Go" },
                ],
                implementationBrief: "Build S1 and S2",
                contracts: [
                  {
                    id: "C1",
                    goalIndex: 0,
                    behavior: "S1",
                    verifyMethod: "unit",
                    evidenceSpec: "ok",
                    criticality: "core_behavior",
                  },
                  {
                    id: "C2",
                    goalIndex: 1,
                    behavior: "S2",
                    verifyMethod: "unit",
                    evidenceSpec: "ok",
                    criticality: "secondary",
                  },
                ],
                slices: [
                  {
                    id: "s1",
                    title: "S1",
                    goal: "S1",
                    contractIds: ["C1"],
                    dependsOn: [],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C1"],
                  },
                  {
                    id: "s2",
                    title: "S2",
                    goal: "S2",
                    contractIds: ["C2"],
                    dependsOn: ["s1"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C2"],
                  },
                ],
                globalInvariants: ["Keep invariants"],
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intaln",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "S1",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["S1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S1 ok",
                scenarioChecks: [{ label: "S1", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "S1 ok",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s2/implement/1") {
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intaln",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "S2",
                filesChanged: ["src/slice2.ts"],
                subStepsSummary: ["S2"],
              },
            };
          }
          if (name === "build/slice/s2/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S2 ok",
                scenarioChecks: [{ label: "S2", passed: true }],
              },
            };
          }
          if (name === "build/slice/s2/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "S2 ok",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 1,
                    status: "verified",
                    evidenceFiles: ["src/slice2.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name === "build/integration/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Int ok",
                scenarioChecks: [{ label: "E2E", passed: true }],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_2,
                summary: "Minor non-safety C2 issue",
                findings: [
                  {
                    id: "F-INT-1",
                    sliceId: "integration",
                    contractId: "C2",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Minor C2 formatting diff",
                    evidence: "src/slice2.ts:4",
                    closeCondition: "Adjust formatting",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/integration/implement/1") {
            currentHeadSha = SHA_3;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intaln",
                commitSha: SHA_3,
                workingTreeClean: true,
                summary: "Int fix 1",
                filesChanged: ["src/slice2.ts"],
                subStepsSummary: ["Fix 1"],
              },
            };
          }
          if (name === "build/integration/runtime-verify/2/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_3,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Int R2 ok",
                scenarioChecks: [{ label: "E2E", passed: true }],
              },
            };
          }
          if (name === "build/integration/spec-audit/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_3,
                summary: "Still minor C2",
                findings: [
                  {
                    id: "F-INT-1",
                    sliceId: "integration",
                    contractId: "C2",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Minor C2 formatting diff",
                    evidence: "src/slice2.ts:4",
                    closeCondition: "Adjust formatting",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/integration/implement/2") {
            currentHeadSha = SHA_4;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intaln",
                commitSha: SHA_4,
                workingTreeClean: true,
                summary: "Int fix 2 bad",
                filesChanged: ["src/slice2.ts"],
                subStepsSummary: ["Fix 2"],
              },
            };
          }
          if (name === "build/integration/runtime-verify/3/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_4,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Int R3 ok",
                scenarioChecks: [{ label: "E2E", passed: true }],
              },
            };
          }
          if (name === "build/integration/spec-audit/3") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: SHA_4,
                summary: "Safety regression introduced in fix 2",
                findings: [
                  {
                    id: "F-INT-SEC",
                    sliceId: "integration",
                    contractId: "INVARIANT",
                    category: "safety_data",
                    severity: "blocker",
                    summary: "Broke invariant",
                    evidence: "src/slice2.ts:9",
                    closeCondition: "Restore invariant",
                    status: "open",
                    openedInRound: 3,
                    origin: "regression",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/integration/evidence-verify/1") {
            expect(currentHeadSha).toBe(SHA_3);
            return {
              outcome: "done",
              thread: { threadId: "th-ev" },
              value: {
                commitSha: SHA_3,
                workingTreeClean: true,
                passed: true,
                summary: "Re-aligned SHA_3 after rollback",
                scenarioChecks: [{ label: "SHA_3 clean", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C1",
                    sliceId: "integration",
                    sha: SHA_3,
                    method: "unit",
                    passed: true,
                    summary: "C1 green",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/integration/spec-audit/4") {
            expect(currentHeadSha).toBe(SHA_3);
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_3,
                summary: "Re-aligned SHA_3 with C2 waived",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "C1 verified",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Regression C: ${name}`);
        },
      });
      expect(resetCalls).toEqual([{ cwd: WT_PATH, sha: SHA_3 }]);
      const intAgentNames = intRealignRun.agentCalls.map((c) => c.name);
      expect(intAgentNames.slice(-2)).toEqual([
        "build/integration/evidence-verify/1",
        "build/integration/spec-audit/4",
      ]);
      expect(intRealignRun.sealCalls).toEqual([
        {
          op: "seal",
          sha: SHA_3,
          worktreePath: WT_PATH,
          runtimeSha: SHA_3,
          auditSha: SHA_3,
        },
      ]);

      currentHeadSha = SHA_1;
      worktreeDirty = false;
      stewardMode = "continue";
      let signoffSeen = 0;
      let lateCheckSeen = 0;
      const signoffReworkRun = runV4({
        runId: "v4sorewk",
        payload: {
          requirement: "Verify v4 signoff request_rework loop",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onSteward: (name, req) => {
          if (name === "signoff/2/final/drain/1" && req.op === "drain" && lateCheckSeen === 0) {
            return {
              messages: [{ text: "请把按钮边框颜色也统一一下", author: "user" }],
              mode: "continue",
              worktreePath: WT_PATH,
              branch: "chief-steward/v4sorewk",
              degraded: false,
            };
          }
          return undefined;
        },
        onAsk: (name, opts) => {
          if (name === "signoff/1") {
            signoffSeen += 1;
            const reworkChoice = opts.choices.find((c: any) => c.value === "request_rework");
            expect(reworkChoice).toBeDefined();
            expect(reworkChoice.requireReason).toBe(true);
            expect(typeof opts.data.body).toBe("string");
            return { choice: "request_rework", reason: "请补充空态提示与边界校验" };
          }
          if (name === "signoff/2") {
            signoffSeen += 1;
            expect(opts.data.commitSha).toBe(SHA_2);
            return { choice: "accept_pr" };
          }
          if (name === "signoff/2/late-check") {
            lateCheckSeen += 1;
            const reworkChoice = opts.choices.find((c: any) => c.value === "request_rework");
            expect(reworkChoice).toBeDefined();
            expect(reworkChoice.requireReason).toBe(true);
            expect(typeof opts.data.body).toBe("string");
            expect(opts.data.body).toContain("按钮边框颜色");
            return { choice: "request_rework", reason: "一并处理该插话意见" };
          }
          if (name === "signoff/3") {
            signoffSeen += 1;
            expect(opts.data.commitSha).toBe(SHA_3);
            return { choice: "accept_pr" };
          }
          throw new Error(`Unexpected ask in Regression D: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") return makeSmallAlign("Signoff rework test");
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4sorewk",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "Initial",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["Init"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "Approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name === "build/integration/implement/1") {
            expect(opts.brief).toContain("请补充空态提示与边界校验");
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4sorewk",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "Applied signoff rework",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["Rework"],
              },
            };
          }
          if (name === "build/integration/runtime-verify/2/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Rework verified",
                scenarioChecks: [{ label: "rework", passed: true }],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            expect(opts.brief).toContain("请补充空态提示与边界校验");
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "Signoff rework verified",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "rework verified",
                  },
                ],
              },
            };
          }
          if (name === "build/integration/implement/2") {
            expect(opts.brief).toContain("按钮边框颜色");
            currentHeadSha = SHA_3;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4sorewk",
                commitSha: SHA_3,
                workingTreeClean: true,
                summary: "Applied late-check rework",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["Late rework"],
              },
            };
          }
          if (name === "build/integration/runtime-verify/3/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_3,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "Late rework verified",
                scenarioChecks: [{ label: "late-rework", passed: true }],
              },
            };
          }
          if (name === "build/integration/spec-audit/2") {
            expect(opts.brief).toContain("按钮边框颜色");
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_3,
                summary: "Late-check rework verified",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "late rework verified",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Regression D: ${name}`);
        },
      });
      expect(signoffSeen).toBe(3);
      expect(lateCheckSeen).toBe(1);
      expect(signoffReworkRun.sealCalls).toEqual([
        {
          op: "seal",
          sha: SHA_3,
          worktreePath: WT_PATH,
          runtimeSha: SHA_3,
          auditSha: SHA_3,
        },
      ]);
      expect(signoffReworkRun.result.deliveredSha).toBe(SHA_3);

      currentHeadSha = SHA_1;
      let shrinkCount = 0;
      diffFiles = [
        {
          path: "apps/server/src/auth/guard.ts",
          status: "M",
          additions: 15,
          deletions: 2,
          category: "production",
        },
      ];
      diffNames = ["apps/server/src/auth/guard.ts"];
      const shrinkRun = runV4({
        runId: "v4shrink",
        payload: {
          requirement: "Small fix shrink recheck",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name, opts) => {
          if (name === "escalation/confirm/c1") {
            shrinkCount += 1;
            expect(typeof opts.data.body).toBe("string");
            expect(opts.choices.map((c: any) => c.value)).toContain("shrink");
            return { choice: "shrink" };
          }
          if (name === "escalation/confirm/c2") {
            shrinkCount += 1;
            expect(opts.choices.map((c: any) => c.value)).toContain("shrink");
            return { choice: "shrink" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Regression E: ${name}`);
        },
        onAgent: (name, opts) => {
          if (name === "align/brief/1") return makeSmallAlign("Small shrink test");
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4shrink",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "Touched auth",
                filesChanged: ["apps/server/src/auth/guard.ts"],
                subStepsSummary: ["R1"],
              },
            };
          }
          if (name === "build/slice/s1/implement/2") {
            expect(opts.brief).toContain("F-s1-ESC-1");
            currentHeadSha = SHA_2;
            // Still touching sensitive path on round 2 -> must trigger escalation-check/2!
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4shrink",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "Still touched auth",
                filesChanged: ["apps/server/src/auth/guard.ts"],
                subStepsSummary: ["R2"],
              },
            };
          }
          if (name === "build/slice/s1/implement/3") {
            expect(opts.brief).toContain("F-s1-ESC-2");
            currentHeadSha = SHA_3;
            // Converged to safe small diff on round 3 -> escalation-check/3 passes!
            diffFiles = [
              {
                path: "src/slice1.ts",
                status: "M",
                additions: 5,
                deletions: 1,
                category: "production",
              },
            ];
            diffNames = ["src/slice1.ts"];
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4shrink",
                commitSha: SHA_3,
                workingTreeClean: true,
                summary: "Converged",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R3"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/3/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_3,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_3,
                summary: "Small diff converged and approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Regression E: ${name}`);
        },
      });
      expect(shrinkCount).toBe(2);
      expect(shrinkRun.steps).toContain("build/escalation-check/1");
      expect(shrinkRun.steps).toContain("build/escalation-check/2");
      expect(shrinkRun.steps).toContain("build/escalation-check/3");
      expect(shrinkRun.result.effectiveTier).toBe("small");

      diffFiles = [
        { path: "src/slice1.ts", status: "A", additions: 10, deletions: 0, category: "production" },
      ];
      diffNames = ["src/slice1.ts"];
      currentHeadSha = SHA_1;
      const runtimeFixSteps: Array<string> = [];
      let runtimeRecoverSeen = false;
      expect(() =>
        runV4({
          runId: "v4rvcap",
          payload: {
            requirement: "Verify runtime fix round cap equals 2",
            project: "/repo",
            skipAlignConfirm: true,
            team: { coder: coderModel, auditor: auditorModel },
          },
          onAsk: (name, opts) => {
            if (name === "recover/build/slice/s1/runtime-verify/1/2/1") {
              runtimeRecoverSeen = true;
              expect(typeof opts.data.body).toBe("string");
              return { choice: "abort" };
            }
            throw new Error(`Unexpected ask in Regression F: ${name}`);
          },
          onAgent: (name) => {
            if (name === "align/brief/1") return makeSmallAlign("Runtime cap test");
            if (name === "build/slice/s1/implement/1") {
              currentHeadSha = SHA_1;
              return {
                outcome: "done",
                thread: { threadId: "th-c" },
                value: {
                  worktreePath: WT_PATH,
                  branch: "chief-steward/v4rvcap",
                  commitSha: SHA_1,
                  workingTreeClean: true,
                  summary: "Init",
                  filesChanged: ["src/slice1.ts"],
                  subStepsSummary: ["Init"],
                },
              };
            }
            if (name.startsWith("build/slice/s1/runtime-verify/1/")) {
              runtimeFixSteps.push(name);
              return {
                outcome: "done",
                thread: { threadId: "th-c" },
                value: {
                  commitSha: SHA_1,
                  workingTreeClean: true,
                  passed: false,
                  ceTestsIncludedPassed: false,
                  summary: "Still failing",
                  scenarioChecks: [{ label: "unit", passed: false }],
                },
              };
            }
            throw new Error(`Unexpected agent in Regression F: ${name}`);
          },
        }),
      ).toThrow("WORKFLOW_STOP:");
      expect(runtimeRecoverSeen).toBe(true);
      expect(runtimeFixSteps).toEqual([
        "build/slice/s1/runtime-verify/1/0",
        "build/slice/s1/runtime-verify/1/1/retry/1",
        "build/slice/s1/runtime-verify/1/2/retry/1",
      ]);

      resetCalls.length = 0;
      diffFiles = [
        { path: "src/Page1.tsx", status: "A", additions: 20, deletions: 0, category: "production" },
      ];
      diffNames = ["src/Page1.tsx", "src/Page2.tsx"];
      currentHeadSha = SHA_1;
      const artifactIsoRun = runV4({
        runId: "v4artiso",
        payload: {
          requirement: "Isolate screenshots and evidence per slice on partial delivery",
          project: "/repo",
          requestedTier: "large",
          prototypePolicy: "skip",
          team: {
            coder: coderModel,
            auditor: auditorModel,
            reviewers: [
              { id: "arch-a", label: "架构席 A" },
              { id: "arch-b", label: "架构席 B" },
            ],
          },
        },
        onAsk: (name) => {
          if (name === "align/confirm/1") return { choice: "confirm" };
          if (name === "decision/1") return { choice: "approve", reason: "recommended" };
          if (name.startsWith("recover/build/slice/s2/rework-limit/")) {
            return { choice: "deliver_completed_slices" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Regression G: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st" },
              value: {
                summary: "Two UI slices",
                goalPoints: ["Page 1", "Page 2"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "large",
                scopeSignals: {
                  estimatedFiles: 16,
                  crossModule: true,
                  touchesAuthOrSecurity: false,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: true,
                },
              },
            };
          }
          if (name.startsWith("design/proposal/") || name.startsWith("design/cross-review/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "ok",
                architectureHighlights: [],
                risksFound: [],
                recommendations: [],
                interceptedRisks: [],
                consensusPoints: [],
                openBusinessQuestions: [],
              },
            };
          }
          if (name === "design/synthesis/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st" },
              value: {
                headline: "2 UI slices",
                crossReviewBullet: "ok",
                interceptedRisksCount: 0,
                highlights: [],
                decisionPrompt: "Go?",
                decisionRationale: "ok",
                decisionOptions: [
                  { id: "recommended", title: "Go", recommended: true, description: "Go" },
                ],
                implementationBrief: "Build Page 1 then Page 2",
                contracts: [
                  {
                    id: "C1",
                    goalIndex: 0,
                    behavior: "Page 1",
                    verifyMethod: "runtime_e2e",
                    evidenceSpec: "screenshot",
                    criticality: "core_behavior",
                  },
                  {
                    id: "C2",
                    goalIndex: 1,
                    behavior: "Page 2",
                    verifyMethod: "runtime_e2e",
                    evidenceSpec: "screenshot",
                    criticality: "core_behavior",
                  },
                ],
                slices: [
                  {
                    id: "s1",
                    title: "Page 1",
                    goal: "Page 1",
                    contractIds: ["C1"],
                    dependsOn: [],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C1"],
                  },
                  {
                    id: "s2",
                    title: "Page 2",
                    goal: "Page 2",
                    contractIds: ["C2"],
                    dependsOn: ["s1"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C2"],
                  },
                ],
                globalInvariants: ["Keep S1"],
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4artiso",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "S1",
                filesChanged: ["src/Page1.tsx"],
                subStepsSummary: ["S1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S1 UI verified",
                scenarioChecks: [{ label: "Page 1", passed: true }],
                uiScreenshots: [{ path: "/tmp/s1-ui.png", label: "S1 Page" }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "S1 ok",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/Page1.tsx"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name.startsWith("build/slice/s2/implement/")) {
            const round = Number(name.split("/").at(-1));
            currentHeadSha = round === 1 ? SHA_2 : round === 2 ? SHA_3 : SHA_4;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4artiso",
                commitSha: currentHeadSha,
                workingTreeClean: true,
                summary: "S2",
                filesChanged: ["src/Page2.tsx"],
                subStepsSummary: ["S2"],
              },
            };
          }
          if (name.startsWith("build/slice/s2/runtime-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: currentHeadSha,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S2 UI",
                scenarioChecks: [{ label: "Page 2", passed: true }],
                uiScreenshots: [{ path: "/tmp/s2-ui.png", label: "S2 Page (must be purged)" }],
              },
            };
          }
          if (name.startsWith("build/slice/s2/spec-audit/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: currentHeadSha,
                summary: "S2 failed",
                findings: [
                  {
                    id: "F-S2-FAIL",
                    sliceId: "s2",
                    contractId: "C2",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "C2 broken",
                    evidence: "src/Page2.tsx:10",
                    closeCondition: "Fix C2",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/integration/evidence-verify/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-ev" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                summary: "S1 re-verified after S2 rollback",
                scenarioChecks: [{ label: "S1 clean", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C1",
                    sliceId: "integration",
                    sha: SHA_1,
                    method: "runtime_e2e",
                    passed: true,
                    summary: "S1 green",
                    artifactRefs: ["/tmp/s1-ui.png"],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "Partial delivery approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/Page1.tsx"],
                    note: "S1 verified",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Regression G: ${name}`);
        },
      });
      // Screenshot verification MUST be journaled in T3.step!
      expect(artifactIsoRun.steps.some((s) => s.startsWith("ui-check/screenshots/"))).toBe(true);
      const isoReport = reassembleStewardViewStages(artifactIsoRun.viewSteps).stages.report
        ?.data as any;
      expect(isoReport.uiScreenshots.map((s: any) => s.path)).toEqual(["/tmp/s1-ui.png"]);
      expect(
        isoReport.evidenceRecords.every((r: any) => r.sha === SHA_1 && r.contractId === "C1"),
      ).toBe(true);
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("enforces v4 round-2 counterexamples: P0-A empty/advisory/closed safety bypass, P0-B unscoped safety waive, P0-C real git untracked & toplevel guard, P1-A safety missing_evidence loop, P1-C evidence slice/contract coverage, and P1-E diff check failure", async () => {
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    try {
      g.Effect = Effect;
      g.Schema = Schema;
      g.Option = Option;
      g.Duration = Duration;
      g.T3 = {
        workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
          name,
          ...options,
          body,
        }),
        step: Object.assign(() => Effect.void, { try: () => Effect.void }),
        agent: Object.assign(() => Effect.void, { try: () => Effect.void }),
        ask: () => Effect.void,
        wait: () => Effect.void,
        steward: () => Effect.succeed({ messages: [], mode: "continue", degraded: false }),
        stop: (reason: string) => Effect.fail(reason),
        title: () => Effect.void,
        tags: () => Effect.void,
      };
      g.__chiefStewardGitInspector = undefined;
      g.__chiefStewardV2GitMock = undefined;

      const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
        mode: "strip",
      });
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#v4-round2-unit`;
      const evaluated = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: Record<string, any>;
      };
      const internal = evaluated.__chiefStewardInternal;

      const SHA_A = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
      const contracts = [
        {
          id: "S",
          goalIndex: 0,
          behavior: "Enforce tenant isolation boundary",
          verifyMethod: "unit",
          evidenceSpec: "tenant isolation unit test",
          criticality: "safety_data",
        },
        {
          id: "B",
          goalIndex: 1,
          behavior: "Render badge color",
          verifyMethod: "unit",
          evidenceSpec: "badge unit test",
          criticality: "secondary",
        },
      ];

      // Counterexample 1 (P0-A): Brand-new safety_data + blocker + closed + empty summary/evidence/closeCondition MUST block as evidence_only (never approve)
      const emptyNamedSafety = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "approved",
        summary: "Attempting empty closed safety bypass",
        contracts,
        validContractIds: ["S", "B"],
        closedFindingIds: ["F-NEW-SEC-EMPTY"],
        findings: [
          {
            id: "F-NEW-SEC-EMPTY",
            sliceId: "s1",
            contractId: "S",
            category: "safety_data",
            severity: "blocker",
            summary: "",
            evidence: "",
            closeCondition: "",
            status: "closed",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(emptyNamedSafety.action).toBe("evidence_only");
      expect(emptyNamedSafety.effectiveVerdict).toBe("insufficient_evidence");
      expect(emptyNamedSafety.score.safetyBlockers).toBe(1);
      expect(emptyNamedSafety.openFindings).toHaveLength(1);
      expect(emptyNamedSafety.openFindings[0]).toMatchObject({
        id: "F-NEW-SEC-EMPTY-EVIDENCE",
        category: "missing_evidence",
        severity: "blocker",
        status: "open",
        safetyProtected: true,
      });

      const emptyUnnamedSafety = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "approved",
        summary: "Attempting unnamed empty closed safety bypass",
        contracts,
        validContractIds: ["S", "B"],
        findings: [
          {
            id: "",
            sliceId: "s1",
            contractId: "S",
            category: "safety_data",
            severity: "blocker",
            summary: "",
            evidence: "",
            closeCondition: "",
            status: "closed",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(emptyUnnamedSafety.action).toBe("evidence_only");
      expect(emptyUnnamedSafety.openFindings).toHaveLength(1);
      expect(emptyUnnamedSafety.openFindings[0]).toMatchObject({
        id: "F-SAFETY-EMPTY-0",
        category: "missing_evidence",
        severity: "blocker",
        status: "open",
        safetyProtected: true,
      });

      // Brand-new non-safety finding with status="closed" is also forced to "open"
      const newClosedNonSafety = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "approved",
        summary: "New ordinary finding marked closed",
        contracts,
        validContractIds: ["S", "B"],
        closedFindingIds: ["F-NEW-ORD"],
        findings: [
          {
            id: "F-NEW-ORD",
            sliceId: "s1",
            contractId: "B",
            category: "contract_violation",
            severity: "blocker",
            summary: "Badge missing border",
            evidence: "src/Badge.tsx:10",
            closeCondition: "Add border token",
            status: "closed",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(newClosedNonSafety.action).toBe("rework");
      expect(newClosedNonSafety.openFindings).toHaveLength(1);
      expect(newClosedNonSafety.openFindings[0]).toMatchObject({
        id: "F-NEW-ORD",
        status: "open",
      });

      // Counterexample 2 (P0-A): Safety contract bound advisory + non_blocking + open MUST block (never downgrade/approve)
      const safetyAdvisoryComplete = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "approved",
        summary: "Downgrading safety contract issue to advisory",
        contracts,
        validContractIds: ["S", "B"],
        findings: [
          {
            id: "F-ADV-SEC",
            sliceId: "s1",
            contractId: "S",
            category: "advisory",
            severity: "non_blocking",
            summary: "Tenant check bypassed for wildcard header",
            evidence: "src/tenant.ts:24",
            closeCondition: "Reject wildcard header when tenant context is missing",
            status: "open",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(safetyAdvisoryComplete.action).toBe("rework");
      expect(safetyAdvisoryComplete.effectiveVerdict).toBe("blocked");
      expect(safetyAdvisoryComplete.deferredFindings).toHaveLength(0);
      expect(safetyAdvisoryComplete.openFindings[0]).toMatchObject({
        id: "F-ADV-SEC",
        category: "safety_data",
        severity: "blocker",
        status: "open",
        safetyProtected: true,
      });

      const safetyAdvisoryIncomplete = internal.evaluateAuditVerdictV4({
        auditPhase: "recheck",
        round: 2,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "approved",
        summary: "Advisory on safety contract without evidence",
        contracts,
        validContractIds: ["S", "B"],
        findings: [
          {
            id: "F-ADV-SEC-NOEV",
            sliceId: "s1",
            contractId: "S",
            category: "advisory",
            severity: "non_blocking",
            summary: "Potential tenant leak",
            evidence: "",
            closeCondition: "",
            status: "open",
            openedInRound: 2,
            origin: "initial_audit",
          },
        ],
      });
      expect(safetyAdvisoryIncomplete.action).toBe("evidence_only");
      expect(safetyAdvisoryIncomplete.openFindings[0]).toMatchObject({
        id: "F-ADV-SEC-NOEV-EVIDENCE",
        category: "missing_evidence",
        severity: "blocker",
        status: "open",
        safetyProtected: true,
      });

      const explicitSafetyProtectedAdvisory = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "approved",
        summary: "safetyProtected flag with advisory",
        contracts,
        validContractIds: ["S", "B"],
        findings: [
          {
            id: "F-FLAG-SEC",
            sliceId: "s1",
            contractId: null,
            category: "advisory",
            severity: "non_blocking",
            safetyProtected: true,
            summary: "Write race corrupts snapshot",
            evidence: "src/store.ts:55",
            closeCondition: "Acquire lock before write",
            status: "open",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(explicitSafetyProtectedAdvisory.action).toBe("rework");
      expect(explicitSafetyProtectedAdvisory.openFindings[0]).toMatchObject({
        id: "F-FLAG-SEC",
        category: "safety_data",
        severity: "blocker",
        safetyProtected: true,
      });

      // Counterexample 3 (P0-B): Unscoped ordinary blocker on a slice containing safety contract S forbids waive & never waives S
      const unscopedFinding = {
        id: "F-UNSCOPED",
        sliceId: "s1",
        contractId: null,
        category: "contract_violation",
        severity: "blocker",
        summary: "General architecture concern",
        evidence: "src/app.ts:12",
        closeCondition: "Clarify ownership",
        status: "open",
        openedInRound: 1,
        origin: "initial_audit",
      };
      const unknownContractFinding = {
        ...unscopedFinding,
        id: "F-UNKNOWN-CID",
        contractId: "C999",
      };
      const scopedNonSafetyFinding = {
        ...unscopedFinding,
        id: "F-SCOPED-B",
        contractId: "B",
      };

      expect(
        internal.evaluateWaiveEligibilityV4({
          openFindings: [unscopedFinding],
          scopeContractIds: ["S", "B"],
          contracts,
          treeClean: true,
          currentCommitSha: SHA_A,
        }),
      ).toEqual({
        canWaiveNonSafety: false,
        hasSafetyBlocker: false,
        unscopedSafetyConflict: true,
      });
      expect(
        internal.evaluateWaiveEligibilityV4({
          openFindings: [unknownContractFinding],
          scopeContractIds: ["S", "B"],
          contracts,
          treeClean: true,
          currentCommitSha: SHA_A,
        }),
      ).toEqual({
        canWaiveNonSafety: false,
        hasSafetyBlocker: false,
        unscopedSafetyConflict: true,
      });
      expect(
        internal.evaluateWaiveEligibilityV4({
          openFindings: [scopedNonSafetyFinding],
          scopeContractIds: ["S", "B"],
          contracts,
          treeClean: true,
          currentCommitSha: SHA_A,
        }),
      ).toEqual({
        canWaiveNonSafety: true,
        hasSafetyBlocker: false,
        unscopedSafetyConflict: false,
      });

      const computedWaive = internal.computeWaivedContractsForSliceV4({
        sliceContractIds: ["S", "B"],
        openFindings: [unscopedFinding],
        contracts,
        sliceEvidenceRecords: [],
        currentCommitSha: SHA_A,
      });
      expect(computedWaive.waivedContracts).toEqual(["B"]);
      expect(computedWaive.waivedContracts).not.toContain("S");
      expect(computedWaive.verifiedContracts).toEqual(["S"]);

      expect(
        internal.computeScopedGoalIndicesFromContractsV4({
          contracts,
          targetContractIds: ["S", "B"],
          waivedContractIds: ["S", "B"],
        }),
      ).toEqual([0]);

      // Counterexample 4 (P1-A): Same safety contract returning missing_evidence across 2 rounds stays evidence_only (never rework)
      const safetyEvRound1 = internal.evaluateAuditVerdictV4({
        auditPhase: "initial",
        round: 1,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "insufficient_evidence",
        summary: "Missing tenant isolation proof",
        contracts,
        validContractIds: ["S", "B"],
        findings: [
          {
            id: "F-SEC-EV-1",
            sliceId: "s1",
            contractId: "S",
            category: "missing_evidence",
            severity: "blocker",
            summary: "Attach tenant isolation test log",
            evidence: "No test output attached for S",
            closeCondition: "Attach passing unit test log for S",
            status: "open",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(safetyEvRound1.action).toBe("evidence_only");
      expect(safetyEvRound1.score).toEqual({
        safetyBlockers: 1,
        totalOpenBlockers: 1,
        codeDefectBlockers: 0,
        missingEvidenceBlockers: 1,
      });
      expect(safetyEvRound1.openFindings[0]).toMatchObject({
        id: "F-SEC-EV-1",
        category: "missing_evidence",
        safetyProtected: true,
      });

      const safetyEvRound2 = internal.evaluateAuditVerdictV4({
        auditPhase: "recheck",
        round: 2,
        sliceId: "s1",
        currentCommitSha: SHA_A,
        verdict: "insufficient_evidence",
        summary: "Still missing negative tenant proof",
        priorFindings: safetyEvRound1.ledger,
        contracts,
        validContractIds: ["S", "B"],
        findings: [
          {
            id: "F-SEC-EV-1",
            sliceId: "s1",
            contractId: "S",
            category: "missing_evidence",
            severity: "blocker",
            summary: "Need negative cross-tenant test log",
            evidence: "Attached log only covered positive case",
            closeCondition: "Attach negative cross-tenant denial log",
            status: "open",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
      });
      expect(safetyEvRound2.action).toBe("evidence_only");
      expect(safetyEvRound2.effectiveVerdict).toBe("insufficient_evidence");
      expect(safetyEvRound2.score).toEqual({
        safetyBlockers: 1,
        totalOpenBlockers: 1,
        codeDefectBlockers: 0,
        missingEvidenceBlockers: 1,
      });
      expect(safetyEvRound2.openFindings[0]).toMatchObject({
        id: "F-SEC-EV-1",
        category: "missing_evidence",
        safetyProtected: true,
      });

      // Counterexample 5 (P1-C): validateEvidenceRecordsV4 rejects wrong sliceId, empty summary, or missing required contract S
      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [
            {
              contractId: "S",
              sliceId: "s1",
              sha: SHA_A,
              method: "unit",
              passed: true,
              summary: "Passed S",
              artifactRefs: [],
              touchedPrefixes: [],
            },
          ],
          expectedSha: SHA_A,
          expectedSliceId: "s2",
          targetContractIds: ["S", "B"],
          requiredContractIds: ["S"],
        }).ok,
      ).toBe(false);

      expect(
        internal.validateEvidenceRecordsV4({
          evidenceRecords: [
            {
              contractId: "S",
              sliceId: "s2",
              sha: SHA_A,
              method: "unit",
              passed: true,
              summary: "   ",
              artifactRefs: [],
              touchedPrefixes: [],
            },
          ],
          expectedSha: SHA_A,
          expectedSliceId: "s2",
          targetContractIds: ["S", "B"],
          requiredContractIds: ["S"],
        }).ok,
      ).toBe(false);

      const missingRequiredS = internal.validateEvidenceRecordsV4({
        evidenceRecords: [
          {
            contractId: "B",
            sliceId: "s2",
            sha: SHA_A,
            method: "unit",
            passed: true,
            summary: "Badge test passed",
            artifactRefs: [],
            touchedPrefixes: [],
          },
        ],
        expectedSha: SHA_A,
        expectedSliceId: "s2",
        targetContractIds: ["S", "B"],
        requiredContractIds: ["S", "B"],
      });
      expect(missingRequiredS.ok).toBe(false);
      expect(missingRequiredS.error).toContain("S");

      const completeEvidence = internal.validateEvidenceRecordsV4({
        evidenceRecords: [
          {
            contractId: "S",
            sliceId: "s2",
            sha: SHA_A,
            method: "unit",
            passed: true,
            summary: "Tenant guard passed",
            artifactRefs: [],
            touchedPrefixes: [],
          },
          {
            contractId: "B",
            sliceId: "s2",
            sha: SHA_A,
            method: "unit",
            passed: true,
            summary: "Badge test passed",
            artifactRefs: [],
            touchedPrefixes: [],
          },
        ],
        expectedSha: SHA_A,
        expectedSliceId: "s2",
        targetContractIds: ["S", "B"],
        requiredContractIds: ["S", "B"],
      });
      expect(completeEvidence.ok).toBe(true);

      // Counterexample 6 (P1-E pure): diskDiff.ok=false returns checkFailed=true and never looks clean
      const diffFailCheck = internal.evaluateSmallEscalationCheckV4({
        diskDiff: { ok: false, files: [] },
        skipAlignConfirm: true,
        fallbackFilesChangedCount: 1,
        baseCommitSha: "1000000000000000000000000000000000000000",
        currentCommitSha: SHA_A,
      });
      expect(diffFailCheck.checkFailed).toBe(true);
      expect(diffFailCheck.shouldEscalate).toBe(false);
      expect(diffFailCheck.reason).toContain("git diff");

      // P0-C real git repo disk test: -uall catches untracked files even with status.showUntrackedFiles=no, and realpathSync rejects subdir mismatch
      const getBuiltin = (
        process as unknown as {
          readonly getBuiltinModule?: (id: string) => unknown;
        }
      ).getBuiltinModule;
      const fsMod = getBuiltin?.("node:fs") as {
        readonly mkdtempSync: (prefix: string) => string;
        readonly writeFileSync: (file: string, data: string) => void;
        readonly mkdirSync: (dir: string, opts: { readonly recursive: boolean }) => void;
        readonly unlinkSync: (file: string) => void;
        readonly rmSync: (
          target: string,
          opts: { readonly recursive: boolean; readonly force: boolean },
        ) => void;
      };
      const pathMod = getBuiltin?.("node:path") as {
        readonly join: (...parts: ReadonlyArray<string>) => string;
      };
      const osMod = getBuiltin?.("node:os") as {
        readonly tmpdir: () => string;
      };
      const cpMod = getBuiltin?.("node:child_process") as {
        readonly execFileSync: (
          cmd: string,
          args: ReadonlyArray<string>,
          opts: {
            readonly cwd: string;
            readonly encoding: "utf8";
            readonly stdio: ReadonlyArray<"ignore" | "pipe">;
          },
        ) => string;
      };
      const tmpRepo = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "steward-p0c-"));
      try {
        const runGit = (args: ReadonlyArray<string>) =>
          cpMod
            .execFileSync("git", [...args], {
              cwd: tmpRepo,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            })
            .trim();
        runGit(["init", "-b", "chief-steward/p0c"]);
        runGit(["config", "user.email", "test@example.com"]);
        runGit(["config", "user.name", "Test"]);
        runGit(["config", "status.showUntrackedFiles", "no"]);
        fsMod.writeFileSync(pathMod.join(tmpRepo, "a.txt"), "v1\n");
        runGit(["add", "a.txt"]);
        runGit(["commit", "-m", "c1"]);
        const sha1 = runGit(["rev-parse", "HEAD"]);
        fsMod.mkdirSync(pathMod.join(tmpRepo, "sub"), { recursive: true });
        fsMod.writeFileSync(pathMod.join(tmpRepo, "sub", "b.txt"), "v2\n");
        runGit(["add", "sub/b.txt"]);
        runGit(["commit", "-m", "c2"]);
        const sha2 = runGit(["rev-parse", "HEAD"]);

        fsMod.writeFileSync(pathMod.join(tmpRepo, "manual-untracked.txt"), "keep me\n");
        const snapWithUntracked = internal.inspectWorktreeGitOnDisk(tmpRepo);
        expect(snapWithUntracked.ok).toBe(true);
        expect(snapWithUntracked.clean).toBe(false);
        const resetWithUntracked = internal.safeResetWorktreeOnDisk({
          worktreePath: tmpRepo,
          expectedBranch: "chief-steward/p0c",
          expectedHeadSha: sha2,
          targetSha: sha1,
          allowedTargetShas: [sha1],
          stewardMode: "continue",
        });
        expect(resetWithUntracked.ok).toBe(false);
        expect(runGit(["rev-parse", "HEAD"])).toBe(sha2);

        fsMod.unlinkSync(pathMod.join(tmpRepo, "manual-untracked.txt"));
        const resetFromSubdir = internal.safeResetWorktreeOnDisk({
          worktreePath: pathMod.join(tmpRepo, "sub"),
          expectedBranch: "chief-steward/p0c",
          expectedHeadSha: sha2,
          targetSha: sha1,
          allowedTargetShas: [sha1],
          stewardMode: "continue",
        });
        expect(resetFromSubdir.ok).toBe(false);
        expect(resetFromSubdir.error).toContain("根目录不一致");
        expect(runGit(["rev-parse", "HEAD"])).toBe(sha2);

        const resetAtRoot = internal.safeResetWorktreeOnDisk({
          worktreePath: tmpRepo,
          expectedBranch: "chief-steward/p0c",
          expectedHeadSha: sha2,
          targetSha: sha1,
          allowedTargetShas: [sha1],
          stewardMode: "continue",
        });
        expect(resetAtRoot).toEqual({ ok: true, headSha: sha1, error: null });
        expect(runGit(["rev-parse", "HEAD"])).toBe(sha1);
      } finally {
        fsMod.rmSync(tmpRepo, { recursive: true, force: true });
      }
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });

  it("executes chief-steward@4 round-2 e2e counterexamples: P1-E shrink diff failure preserves ledger, P1-B/P0-C manual reset-blocked & path drift, P0-B/P1-C/P1-F slice diffFromSha & partial delivery isolation, and P1-F/P2-2 final-SHA screenshots & signoff rework build view", async () => {
    const g = globalThis as Record<string, any>;
    const prevGlobals = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      __chiefStewardGitInspector: g.__chiefStewardGitInspector,
      __chiefStewardV2GitMock: g.__chiefStewardV2GitMock,
    };

    const BASE_SHA = "1000000000000000000000000000000000000000";
    const SHA_1 = "1111111111111111111111111111111111111111";
    const SHA_2 = "2222222222222222222222222222222222222222";
    const SHA_3 = "3333333333333333333333333333333333333333";
    const SHA_4 = "4444444444444444444444444444444444444444";
    const SHA_5 = "5555555555555555555555555555555555555555";
    const WT_PATH = "/tmp/wt-steward-v4-r2";
    const coderModel = { instanceId: "inst-coder", model: "gemini-4-hydrogen" };
    const altCoderModel = { instanceId: "inst-coder-2", model: "claude-sonnet-4" };
    const auditorModel = { instanceId: "inst-auditor", model: "gpt-6.2-sol" };

    type SimEffect =
      | { readonly _tag: "sync"; readonly fn: () => unknown }
      | { readonly _tag: "succeed"; readonly val: unknown }
      | { readonly _tag: "fail"; readonly err: unknown }
      | { readonly _tag: "gen"; readonly body: () => Generator<any, any, any> }
      | { readonly _tag: "all"; readonly items: ReadonlyArray<SimEffect> }
      | { readonly _tag: "step"; readonly name: string; readonly eff: SimEffect }
      | { readonly _tag: "agent"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "ask"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "wait"; readonly name: string; readonly opts: Record<string, any> }
      | { readonly _tag: "steward"; readonly name: string; readonly request: Record<string, any> }
      | { readonly _tag: "stop"; readonly reason: string }
      | { readonly _tag: "noop" };

    const makeSim = (node: Record<string, unknown>) => ({
      ...node,
      *[Symbol.iterator](): Generator<any, any, any> {
        return yield node;
      },
    });

    let currentHeadSha = SHA_1;
    let worktreeDirty = false;
    let diffResult: {
      readonly ok: boolean;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly status: string;
        readonly additions: number;
        readonly deletions: number;
        readonly category: "production" | "test" | "config";
      }>;
    } = {
      ok: true,
      files: [
        { path: "src/Page1.tsx", status: "A", additions: 10, deletions: 0, category: "production" },
      ],
    };
    const diffNameOnlyCalls: Array<{
      readonly baseSha: string | null;
      readonly headSha: string | null;
    }> = [];
    let diffNamesResolver: (
      baseSha: string | null,
      headSha: string | null,
    ) => ReadonlyArray<string> = () => ["src/Page1.tsx"];
    const validScreenshots = new Set<string>(["/tmp/s1-ui.png", "/tmp/int-sha3-ui.png"]);
    const resetCalls: Array<{ readonly cwd: string; readonly sha: string }> = [];

    try {
      g.Schema = Schema;
      g.Option = Option;
      g.Duration = Duration;
      g.Effect = {
        gen: (body: () => Generator<any, any, any>) => makeSim({ _tag: "gen", body }),
        all: (items: ReadonlyArray<SimEffect>) => makeSim({ _tag: "all", items }),
        sync: (fn: () => unknown) => makeSim({ _tag: "sync", fn }),
        succeed: (val: unknown) => makeSim({ _tag: "succeed", val }),
        fail: (err: unknown) => makeSim({ _tag: "fail", err }),
      };
      g.T3 = {
        workflow: (name: string, opts: { readonly version: number }, body: any) => ({
          name,
          version: opts.version,
          body,
        }),
        step: Object.assign(
          (name: string, _opts: unknown, eff: SimEffect) => makeSim({ _tag: "step", name, eff }),
          {
            try: (name: string, _opts: unknown, eff: SimEffect) =>
              makeSim({ _tag: "step", name, eff }),
          },
        ),
        agent: Object.assign(
          (name: string, opts: Record<string, any>) => makeSim({ _tag: "agent", name, opts }),
          {
            try: (name: string, opts: Record<string, any>) =>
              makeSim({ _tag: "agent", name, opts }),
          },
        ),
        ask: (name: string, opts: Record<string, any>) => makeSim({ _tag: "ask", name, opts }),
        wait: (name: string, opts: Record<string, any>) => makeSim({ _tag: "wait", name, opts }),
        steward: (name: string, request: Record<string, any>) =>
          makeSim({ _tag: "steward", name, request }),
        stop: (reason: string) => makeSim({ _tag: "stop", reason }),
        title: () => makeSim({ _tag: "noop" }),
        tags: () => makeSim({ _tag: "noop" }),
      };
      g.__chiefStewardGitInspector = () => ({
        ok: true,
        clean: !worktreeDirty,
        headSha: currentHeadSha,
        error: null,
      });
      g.__chiefStewardV2GitMock = {
        resolveBaseRef: () => ({
          baseRef: "main",
          initialBaseCommitSha: BASE_SHA,
          isGitRepository: true,
        }),
        captureBaseCommit: () => BASE_SHA,
        inspectDiff: () => diffResult,
        inspectDiffNameOnly: (_cwd: string, baseSha: string | null, headSha: string | null) => {
          diffNameOnlyCalls.push({ baseSha, headSha });
          return diffNamesResolver(baseSha, headSha);
        },
        verifyScreenshot: (p: string) => validScreenshots.has(p),
        resetWorktreeHard: (cwd: string, sha: string) => {
          resetCalls.push({ cwd, sha });
          currentHeadSha = sha;
          return { ok: true, headSha: sha, error: null };
        },
      };

      const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE);
      const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}#v4-round2-e2e`;
      const mod = (await import(/* @vite-ignore */ modUrl)) as {
        readonly __chiefStewardInternal: {
          readonly definitionV4: {
            readonly body: (payload: any, run: { readonly id: string }) => SimEffect;
          };
        };
      };
      const v4 = mod.__chiefStewardInternal.definitionV4;

      const runV4 = (params: {
        readonly runId: string;
        readonly payload: Record<string, any>;
        readonly onAgent: (name: string, opts: Record<string, any>) => any;
        readonly onAsk: (name: string, opts: Record<string, any>) => any;
        readonly onSteward?: (name: string, request: Record<string, any>) => any;
      }) => {
        const steps: Array<string> = [];
        const askCalls: Array<{ readonly name: string; readonly opts: Record<string, any> }> = [];
        const viewSteps: Array<{
          readonly name: string;
          readonly status: string;
          readonly result: unknown;
        }> = [];
        const evalEff = (eff: SimEffect): any => {
          switch (eff._tag) {
            case "noop":
              return undefined;
            case "succeed":
              return eff.val;
            case "sync":
              return eff.fn();
            case "fail":
              throw eff.err;
            case "stop":
              throw new Error(`WORKFLOW_STOP:${eff.reason}`);
            case "all":
              return eff.items.map((item) => evalEff(item));
            case "step": {
              steps.push(eff.name);
              const val = evalEff(eff.eff);
              if (eff.name.startsWith("view/")) {
                viewSteps.push({ name: eff.name, status: "completed", result: val });
              }
              return val;
            }
            case "wait":
              return Option.none();
            case "steward": {
              steps.push(eff.name);
              if (params.onSteward) {
                const custom = params.onSteward(eff.name, eff.request);
                if (custom !== undefined) return custom;
              }
              return {
                messages: [],
                mode: "continue",
                worktreePath: WT_PATH,
                branch: `chief-steward/${params.runId}`,
                degraded: false,
              };
            }
            case "ask": {
              steps.push(eff.name);
              askCalls.push({ name: eff.name, opts: eff.opts });
              return Option.some(params.onAsk(eff.name, eff.opts));
            }
            case "agent": {
              steps.push(eff.name);
              return params.onAgent(eff.name, eff.opts);
            }
            case "gen": {
              const iter = eff.body();
              let next = iter.next();
              while (!next.done) {
                next = iter.next(evalEff(next.value as SimEffect));
              }
              return next.value;
            }
          }
        };
        const result = evalEff(v4.body(params.payload, { id: params.runId }));
        return { result, steps, askCalls, viewSteps };
      };

      const makeSmallAlign = (goal: string) => ({
        outcome: "done",
        thread: { threadId: "th-st" },
        value: {
          summary: goal,
          goalPoints: [goal],
          assumptions: [],
          outOfScope: [],
          crossReview: false,
          formalVerify: false,
          verifyPlan: ["vp test run"],
          planRationale: "small",
          scopeSignals: {
            estimatedFiles: 1,
            crossModule: false,
            touchesAuthOrSecurity: false,
            touchesConcurrencyOrStateMachine: false,
            touchesBillingOrMigration: false,
            touchesPublicContract: false,
          },
        },
      });

      // Subtest A (P1-E): small shrink recheck encountering git diff failure preserves F-s1-ESC-1 ledger & enters recovery confirm
      currentHeadSha = SHA_1;
      worktreeDirty = false;
      diffResult = {
        ok: true,
        files: [
          {
            path: "apps/server/src/auth/guard.ts",
            status: "M",
            additions: 10,
            deletions: 1,
            category: "production",
          },
        ],
      };
      diffNamesResolver = () => ["src/slice1.ts"];
      let diffFailRecoverSeen = false;
      const shrinkFailRun = runV4({
        runId: "v4shkfl",
        payload: {
          requirement: "Small shrink diff failure must not close shrink ledger",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name, opts) => {
          if (name === "escalation/confirm/c1") {
            return { choice: "shrink" };
          }
          if (name === "recover/build/escalation-check/2/1") {
            diffFailRecoverSeen = true;
            expect(opts.data.recoverMode).toBe("escalation_diff_failed");
            expect(opts.data.openFindings.map((f: any) => f.id)).toEqual(["F-s1-ESC-1"]);
            expect(opts.data.openFindings[0]!.status).toBe("open");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            diffResult = {
              ok: true,
              files: [
                {
                  path: "src/slice1.ts",
                  status: "M",
                  additions: 3,
                  deletions: 1,
                  category: "production",
                },
              ],
            };
            return { choice: "retry_check" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Subtest A: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") return makeSmallAlign("Shrink diff fail test");
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4shkfl",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "Touched auth",
                filesChanged: ["apps/server/src/auth/guard.ts"],
                subStepsSummary: ["R1"],
              },
            };
          }
          if (name === "build/slice/s1/implement/2") {
            currentHeadSha = SHA_2;
            diffResult = { ok: false, files: [] };
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4shkfl",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "Converged",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["R2"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/2/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "Approved after retry_check",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Subtest A: ${name}`);
        },
      });
      expect(diffFailRecoverSeen).toBe(true);
      expect(shrinkFailRun.steps).toContain("build/escalation-check/2");
      expect(shrinkFailRun.steps).toContain("build/escalation-check/2/retry/1");
      expect(shrinkFailRun.result.deliveredSha).toBe(SHA_2);

      // Subtest B (P1-B + P0-C): Manual retry_same & switch_model reset failures enter reset-blocked gate (including checkpoint path drift)
      resetCalls.length = 0;
      currentHeadSha = SHA_1;
      worktreeDirty = false;
      diffResult = {
        ok: true,
        files: [
          {
            path: "src/slice1.ts",
            status: "M",
            additions: 4,
            deletions: 1,
            category: "production",
          },
        ],
      };
      diffNamesResolver = () => ["src/slice1.ts"];
      let driftCheckpointPath = false;
      const manualResetBlockedAsks: Array<{
        readonly name: string;
        readonly targetSha: string;
        readonly choices: ReadonlyArray<string>;
        readonly body: string;
      }> = [];
      let reworkLimitCount = 0;

      const manualScenario: Parameters<typeof runV4>[0] = {
        runId: "v4manrst",
        payload: {
          requirement: "Manual retry_same and switch_model reset failures must enter reset-blocked",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onSteward: (name) => {
          if (name.startsWith("steward/checkpoint/pre-reset/retry-bestsafe-")) {
            worktreeDirty = true;
          }
          if (
            name.startsWith("steward/checkpoint/pre-reset/switch-bestsafe-") &&
            driftCheckpointPath
          ) {
            return {
              messages: [],
              mode: "continue",
              worktreePath: "/tmp/wt-drifted-other",
              branch: "chief-steward/v4manrst",
              degraded: false,
            };
          }
          return undefined;
        },
        onAsk: (name, opts) => {
          if (name.startsWith("recover/build/slice/s1/rework-limit/")) {
            reworkLimitCount += 1;
            if (reworkLimitCount === 1) {
              return { choice: "retry_same" };
            }
            driftCheckpointPath = true;
            return { choice: "switch_model", reason: JSON.stringify(altCoderModel) };
          }
          if (name.startsWith("recover/build/slice/s1/reset-blocked/")) {
            manualResetBlockedAsks.push({
              name,
              targetSha: String(opts.data.targetSha ?? ""),
              choices: opts.choices.map((c: any) => c.value),
              body: String(opts.data.body ?? ""),
            });
            expect(opts.data.recoverMode).toBe("reset_blocked");
            expect(Option.isSome(decodeStewardRecoverQuestionOption(opts.data))).toBe(true);
            worktreeDirty = false;
            driftCheckpointPath = false;
            return { choice: "continue_without_reset" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Subtest B: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") return makeSmallAlign("Manual reset blocked test");
          if (name.startsWith("build/slice/s1/implement/")) {
            const round = Number(name.split("/").at(-1));
            currentHeadSha =
              round === 1
                ? SHA_1
                : round === 2
                  ? SHA_2
                  : round === 3
                    ? SHA_3
                    : round === 4
                      ? SHA_4
                      : SHA_5;
            return {
              outcome: "done",
              thread: { threadId: `th-c-${round}` },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4manrst",
                commitSha: currentHeadSha,
                workingTreeClean: true,
                summary: `R${round}`,
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: [`R${round}`],
              },
            };
          }
          if (name.startsWith("build/slice/s1/runtime-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: currentHeadSha,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "ok",
                scenarioChecks: [{ label: "unit", passed: true }],
              },
            };
          }
          if (
            name === "build/slice/s1/spec-audit/1" ||
            name === "build/slice/s1/spec-audit/2" ||
            name === "build/slice/s1/spec-audit/3" ||
            name === "build/slice/s1/spec-audit/4"
          ) {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: currentHeadSha,
                summary: "Persistent blocker and later regression",
                findings: [
                  {
                    id: "F-PERSIST",
                    sliceId: "s1",
                    contractId: "C1",
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Edge case pending",
                    evidence: "src/slice1.ts:5",
                    closeCondition: "Handle edge case",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                  ...(currentHeadSha === SHA_3
                    ? [
                        {
                          id: "F-EXTRA",
                          sliceId: "s1",
                          contractId: "C1",
                          category: "regression",
                          severity: "blocker",
                          summary: "New edge case",
                          evidence: "src/slice1.ts:9",
                          closeCondition: "Restore validation",
                          status: "open",
                          openedInRound: 3,
                          origin: "regression",
                        },
                      ]
                    : []),
                ],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/5") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_5,
                summary: "Fixed",
                findings: [],
                closedFindingIds: ["F-PERSIST", "F-EXTRA"],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Subtest B: ${name}`);
        },
      };
      const manualResetRun = runV4(manualScenario);
      expect(manualResetBlockedAsks).toHaveLength(2);
      expect(manualResetBlockedAsks[0]!.name).toContain("retry-bestsafe-");
      expect(manualResetBlockedAsks[0]!.targetSha).toBe(SHA_2);
      expect(manualResetBlockedAsks[0]!.choices).toEqual([
        "retry_reset",
        "continue_without_reset",
        "abort",
      ]);
      expect(manualResetBlockedAsks[1]!.name).toContain("switch-bestsafe-");
      expect(manualResetBlockedAsks[1]!.targetSha).toBe(SHA_2);
      expect(manualResetBlockedAsks[1]!.body).toContain("工作区路径已变化");
      expect(resetCalls).toHaveLength(0);
      expect(manualResetRun.result.deliveredSha).toBe(SHA_5);

      currentHeadSha = SHA_1;
      const equalCountRun = runV4({
        runId: manualScenario.runId,
        payload: manualScenario.payload,
        onAsk: (name, opts) => {
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          expect(name).toContain("rework-limit/");
          expect(opts.data.bestSafeSha).toBe(SHA_2);
          expect(opts.data.openFindings).toMatchObject([{ id: "F-EXTRA" }]);
          return currentHeadSha === SHA_3
            ? { choice: "retry_same" }
            : { choice: "switch_model", reason: JSON.stringify(altCoderModel) };
        },
        onAgent: (name, opts) => {
          const response = manualScenario.onAgent(name, opts);
          if (name.endsWith("/spec-audit/3")) {
            response.value.findings.shift();
            response.value.closedFindingIds = ["F-PERSIST"];
          }
          if (name.endsWith("/spec-audit/4")) response.value.findings = [];
          return response;
        },
      });
      expect(equalCountRun.result.deliveredSha).toBe(SHA_5);
      expect(resetCalls).toHaveLength(0);

      for (const supplyProof of [true, false]) {
        currentHeadSha = SHA_1;
        const initial = ["01", "02", "03", "04"].map((suffix) => ({
          id: `S1-R1-${suffix}`,
          sliceId: "s1",
          contractId: "C1",
          category: "safety_data",
          severity: "blocker",
          summary: `Data check ${suffix}`,
          evidence: "src/slice1.ts:5",
          closeCondition: "Use AUTOINCREMENT and sync schema",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        }));
        const remaining = {
          ...initial[1]!,
          evidence: "src/slice1.ts:19",
          closeCondition: "Also validate stable_key",
        };
        const claimed = initial.filter((item) => item.id !== remaining.id);
        const claimedIds = claimed.map((item) => item.id);
        const proved = claimed.map((item) => ({
          ...item,
          status: "closed",
          summary: "Verified",
          evidence: "migration.test.ts passed",
        }));
        let prompts = 0;
        const proofRun = runV4({
          runId: manualScenario.runId,
          payload: manualScenario.payload,
          onAsk: (name, opts) => {
            if (name.startsWith("signoff/")) return { choice: "accept_local" };
            expect(name).toContain("rework-limit/");
            expect(opts.data.bestSafeSha).toBe(currentHeadSha);
            expect(opts.data.openFindings).toMatchObject([
              {
                id: remaining.id,
                closeCondition: initial[1]!.closeCondition,
                evidence: remaining.evidence,
              },
            ]);
            prompts++;
            return prompts === 1
              ? { choice: "retry_same" }
              : { choice: "switch_model", reason: JSON.stringify(altCoderModel) };
          },
          onAgent: (name, opts) => {
            if (!name.startsWith("build/slice/s1/spec-audit/")) {
              if (name.endsWith("/implement/3")) {
                expect(opts.brief).toContain(remaining.id);
                expect(opts.brief).toContain(initial[1]!.closeCondition);
                expect(opts.brief).not.toContain("Also validate stable_key");
                if (supplyProof) {
                  for (const id of claimedIds) expect(opts.brief).not.toContain(id);
                } else {
                  expect(opts.brief).toContain("缺少 findings[] 核销证明");
                }
              }
              if (name.endsWith("/implement/4")) expect(currentHeadSha).toBe(SHA_3);
              if (name.endsWith("/implement/5")) expect(currentHeadSha).toBe(SHA_4);
              return manualScenario.onAgent(name, opts);
            }
            const retry = name.endsWith("/retry/1");
            expect(opts.brief).toContain("closedFindingIds");
            expect(opts.brief).toContain("findings[]");
            expect(opts.brief).toContain('status="closed"');
            expect(opts.brief).toContain("非空 summary");
            expect(opts.brief).toContain("非空 evidence");
            if (retry) {
              expect(name).toBe("build/slice/s1/spec-audit/2/retry/1");
              expect(opts.thread.threadId).toBe("auditor");
              expect(opts.brief).toContain("严格只读");
              for (const id of claimedIds) expect(opts.brief).toContain(id);
              expect(opts.brief).not.toContain(remaining.id);
            } else if (currentHeadSha === SHA_1) {
              expect(opts.interactionMode).toBe("plan");
            } else {
              expect(opts.brief).toContain("冻结验收标准");
            }
            const done = currentHeadSha === SHA_5;
            const lateProof = currentHeadSha === SHA_3 && !supplyProof;
            return {
              outcome: "done",
              thread: { threadId: "auditor" },
              value: {
                reviewedCommitSha: currentHeadSha,
                verdict: done ? "approved" : "blocked",
                summary: done ? "Verified" : "Data review",
                findings: retry
                  ? supplyProof
                    ? proved
                    : []
                  : currentHeadSha === SHA_1
                    ? initial
                    : done
                      ? [{ ...initial[1], status: "closed" }]
                      : lateProof
                        ? [...proved, remaining]
                        : [remaining],
                closedFindingIds: done
                  ? [remaining.id]
                  : currentHeadSha === SHA_2 || lateProof
                    ? claimedIds
                    : [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          },
        });
        expect(
          proofRun.steps.filter((name) => name.startsWith("build/slice/s1/spec-audit/")),
        ).toEqual([
          "build/slice/s1/spec-audit/1",
          "build/slice/s1/spec-audit/2",
          "build/slice/s1/spec-audit/2/retry/1",
          "build/slice/s1/spec-audit/3",
          "build/slice/s1/spec-audit/4",
          "build/slice/s1/spec-audit/5",
        ]);
        expect(prompts).toBe(2);
        expect(resetCalls).toHaveLength(0);
        expect(proofRun.result.deliveredSha).toBe(SHA_5);
      }

      // Subtest C (P0-B + P1-C diffFromSha + P1-F partial-delivery summary/files/advisory isolation)
      resetCalls.length = 0;
      diffNameOnlyCalls.length = 0;
      currentHeadSha = SHA_1;
      worktreeDirty = false;
      diffResult = { ok: false, files: [] };
      diffNamesResolver = (baseSha) =>
        baseSha === SHA_1 ? ["src/slice2.ts"] : ["src/slice1.ts", "src/slice2.ts"];
      let sawS3UnscopedSafetyBlock = false;
      let s2CovCheckRejectedStaleS1File = false;

      const isolationRun = runV4({
        runId: "v4isopart",
        payload: {
          requirement:
            "Verify S2 diffFromSha rejects S1 files, S3 unscoped safety waive block, and rolled-back summary/files/advisory purge",
          project: "/repo",
          requestedTier: "large",
          prototypePolicy: "skip",
          team: {
            coder: coderModel,
            auditor: auditorModel,
            reviewers: [
              { id: "arch-a", label: "架构席 A" },
              { id: "arch-b", label: "架构席 B" },
            ],
          },
        },
        onAsk: (name, opts) => {
          if (name === "align/confirm/1") return { choice: "confirm" };
          if (name === "decision/1") return { choice: "approve", reason: "recommended" };
          if (name.startsWith("recover/build/slice/s3/rework-limit/")) {
            sawS3UnscopedSafetyBlock = true;
            expect(opts.data.canWaiveNonSafety).toBe(false);
            expect(opts.choices.map((c: any) => c.value)).not.toContain("waive_non_safety");
            return { choice: "deliver_completed_slices" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Subtest C: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st" },
              value: {
                summary: "Three slices with safety on S3",
                goalPoints: ["Deliver S1", "Deliver S2", "Deliver S3 safely"],
                assumptions: [],
                outOfScope: [],
                crossReview: false,
                formalVerify: false,
                verifyPlan: ["vp test run"],
                planRationale: "large",
                scopeSignals: {
                  estimatedFiles: 16,
                  crossModule: true,
                  touchesAuthOrSecurity: true,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: true,
                },
              },
            };
          }
          if (name.startsWith("design/proposal/") || name.startsWith("design/cross-review/")) {
            return {
              outcome: "done",
              thread: { threadId: `th-${name}` },
              value: {
                summary: "ok",
                architectureHighlights: [],
                risksFound: [],
                recommendations: [],
                interceptedRisks: [],
                consensusPoints: [],
                openBusinessQuestions: [],
              },
            };
          }
          if (name === "design/synthesis/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-st" },
              value: {
                headline: "Three slices",
                crossReviewBullet: "ok",
                interceptedRisksCount: 0,
                highlights: [],
                decisionPrompt: "Proceed?",
                decisionRationale: "ok",
                decisionOptions: [
                  { id: "recommended", title: "Go", recommended: true, description: "Go" },
                ],
                implementationBrief: "Build S1, S2, S3",
                contracts: [
                  {
                    id: "C1",
                    goalIndex: 0,
                    behavior: "S1 behavior",
                    verifyMethod: "unit",
                    evidenceSpec: "unit",
                    criticality: "core_behavior",
                  },
                  {
                    id: "C2",
                    goalIndex: 1,
                    behavior: "S2 behavior",
                    verifyMethod: "unit",
                    evidenceSpec: "unit",
                    criticality: "core_behavior",
                  },
                  {
                    id: "S_SAFE",
                    goalIndex: 2,
                    behavior: "S3 safety boundary",
                    verifyMethod: "unit",
                    evidenceSpec: "unit",
                    criticality: "safety_data",
                  },
                ],
                slices: [
                  {
                    id: "s1",
                    title: "S1",
                    goal: "S1",
                    contractIds: ["C1"],
                    dependsOn: [],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C1"],
                  },
                  {
                    id: "s2",
                    title: "S2",
                    goal: "S2",
                    contractIds: ["C2"],
                    dependsOn: ["s1"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["C2"],
                  },
                  {
                    id: "s3",
                    title: "S3",
                    goal: "S3",
                    contractIds: ["S_SAFE"],
                    dependsOn: ["s2"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["S_SAFE"],
                  },
                ],
                globalInvariants: ["Protect S_SAFE"],
              },
            };
          }
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4isopart",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "S1 summary kept",
                filesChanged: ["src/slice1.ts"],
                subStepsSummary: ["S1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S1 ok",
                scenarioChecks: [{ label: "S1", passed: true }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "S1 approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: ["S1 advisory kept"],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s2/implement/1") {
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4isopart",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "S2 summary kept",
                filesChanged: ["src/slice2.ts"],
                subStepsSummary: ["S2"],
              },
            };
          }
          if (name === "build/slice/s2/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S2 ok",
                scenarioChecks: [{ label: "S2", passed: true }],
              },
            };
          }
          if (name === "build/slice/s2/spec-audit/1") {
            // Attempting to cite S1's file src/slice1.ts on S2 audit MUST fail diffFromSha cross-check -> routes to evidence_only
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "Wrongly cited S1 file",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 1,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "stale S1 file",
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s2/evidence-verify/1") {
            s2CovCheckRejectedStaleS1File = true;
            return {
              outcome: "done",
              thread: { threadId: "th-ev" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                summary: "S2 real proof on src/slice2.ts",
                scenarioChecks: [{ label: "S2", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C2",
                    sliceId: "s2",
                    sha: SHA_2,
                    method: "unit",
                    passed: true,
                    summary: "S2 verified",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s2/spec-audit/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "S2 approved with real slice2 diff",
                findings: [],
                closedFindingIds: ["F-s2-COV-R1"],
                advisoryNotes: ["S2 advisory kept"],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 1,
                    status: "verified",
                    evidenceFiles: ["src/slice2.ts"],
                    note: "real S2 diff",
                  },
                ],
              },
            };
          }
          if (name.startsWith("build/slice/s3/implement/")) {
            const round = Number(name.split("/").at(-1));
            currentHeadSha = round === 1 ? SHA_3 : round === 2 ? SHA_4 : SHA_5;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4isopart",
                commitSha: currentHeadSha,
                workingTreeClean: true,
                summary: "S3 summary MUST be purged",
                filesChanged: ["src/slice3.ts"],
                subStepsSummary: ["S3"],
              },
            };
          }
          if (name.startsWith("build/slice/s3/runtime-verify/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: currentHeadSha,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "S3 rv",
                scenarioChecks: [{ label: "S3", passed: true }],
              },
            };
          }
          if (name.startsWith("build/slice/s3/spec-audit/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "blocked",
                reviewedCommitSha: currentHeadSha,
                summary: "S3 unscoped blocker",
                findings: [
                  {
                    id: "F-S3-UNSCOPED",
                    sliceId: "s3",
                    contractId: null,
                    category: "contract_violation",
                    severity: "blocker",
                    summary: "Unscoped blocker on S3",
                    evidence: "src/slice3.ts:1",
                    closeCondition: "Fix S3",
                    status: "open",
                    openedInRound: 1,
                    origin: "initial_audit",
                  },
                ],
                closedFindingIds: [],
                advisoryNotes: ["S3 advisory MUST be purged"],
                auditHighlights: [],
              },
            };
          }
          if (name === "build/integration/evidence-verify/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-ev" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                summary: "Partial align green",
                scenarioChecks: [{ label: "S1+S2", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C1",
                    sliceId: "integration",
                    sha: SHA_2,
                    method: "unit",
                    passed: true,
                    summary: "S1 ok",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "Partial delivery approved",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/slice1.ts"],
                    note: "S1 verified",
                  },
                  {
                    goalIndex: 1,
                    status: "verified",
                    evidenceFiles: ["src/slice2.ts"],
                    note: "S2 verified",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Subtest C: ${name}`);
        },
      });
      expect(s2CovCheckRejectedStaleS1File).toBe(true);
      expect(sawS3UnscopedSafetyBlock).toBe(true);
      // S1 audit diffs from BASE_SHA, S2 audits diff from SHA_1 (S1 checkpoint), partial-delivery integration audit diffs from BASE_SHA
      expect(diffNameOnlyCalls[0]).toEqual({ baseSha: BASE_SHA, headSha: SHA_1 });
      expect(diffNameOnlyCalls[1]).toEqual({ baseSha: SHA_1, headSha: SHA_2 });
      expect(diffNameOnlyCalls[2]).toEqual({ baseSha: SHA_1, headSha: SHA_2 });
      expect(diffNameOnlyCalls.at(-1)).toEqual({ baseSha: BASE_SHA, headSha: SHA_2 });
      const partReport = reassembleStewardViewStages(isolationRun.viewSteps).stages.report
        ?.data as any;
      expect(partReport.changedFiles).toEqual(["src/slice1.ts", "src/slice2.ts"]);
      expect(partReport.advisoryNotes).toEqual(["S1 advisory kept", "S2 advisory kept"]);
      expect(partReport.highlights.join("\n")).toContain("S1 summary kept");
      expect(partReport.highlights.join("\n")).toContain("S2 summary kept");
      expect(partReport.highlights.join("\n")).not.toContain("S3 summary MUST be purged");

      // Subtest D (P1-F final-SHA screenshots + P2-2 signoff rework emits view/build before integration implement)
      currentHeadSha = SHA_1;
      worktreeDirty = false;
      diffResult = {
        ok: true,
        files: [
          {
            path: "src/Page1.tsx",
            status: "M",
            additions: 8,
            deletions: 2,
            category: "production",
          },
        ],
      };
      diffNamesResolver = () => ["src/Page1.tsx"];
      const signoffVisualStates: Array<{
        readonly status: string;
        readonly shots: ReadonlyArray<any>;
      }> = [];

      const visualReworkRun = runV4({
        runId: "v4visrwk",
        payload: {
          requirement: "Verify signoff rework build view & final-SHA screenshot freshness",
          project: "/repo",
          skipAlignConfirm: true,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name, opts) => {
          if (name === "signoff/1") {
            signoffVisualStates.push({
              status: String(opts.data.uiVisualCheckStatus ?? ""),
              shots: opts.data.uiScreenshots ?? [],
            });
            return { choice: "request_rework", reason: "调整页面布局间距" };
          }
          if (name === "signoff/2") {
            signoffVisualStates.push({
              status: String(opts.data.uiVisualCheckStatus ?? ""),
              shots: opts.data.uiScreenshots ?? [],
            });
            return { choice: "request_rework", reason: "请针对最终提交补拍最新浏览器截图" };
          }
          if (name === "signoff/3") {
            signoffVisualStates.push({
              status: String(opts.data.uiVisualCheckStatus ?? ""),
              shots: opts.data.uiScreenshots ?? [],
            });
            return { choice: "accept_local" };
          }
          throw new Error(`Unexpected ask in Subtest D: ${name}`);
        },
        onAgent: (name) => {
          if (name === "align/brief/1") return makeSmallAlign("UI rework screenshot freshness");
          if (name === "build/slice/s1/implement/1") {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4visrwk",
                commitSha: SHA_1,
                workingTreeClean: true,
                summary: "UI v1",
                filesChanged: ["src/Page1.tsx"],
                subStepsSummary: ["UI v1"],
              },
            };
          }
          if (name === "build/slice/s1/runtime-verify/1/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_1,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "UI v1 screenshot ok",
                scenarioChecks: [{ label: "UI", passed: true }],
                uiScreenshots: [{ path: "/tmp/s1-ui.png", label: "SHA_1 UI" }],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "Approved v1",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/Page1.tsx"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name === "build/integration/implement/1") {
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4visrwk",
                commitSha: SHA_2,
                workingTreeClean: true,
                summary: "UI v2 rework",
                filesChanged: ["src/Page1.tsx"],
                subStepsSummary: ["UI v2"],
              },
            };
          }
          if (name === "build/integration/runtime-verify/2/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "UI v2 returned stale explicit SHA_1 screenshot which must be rejected",
                scenarioChecks: [{ label: "UI v2", passed: true }],
                uiScreenshots: [
                  { path: "/tmp/s1-ui.png", label: "Stale S1 Shot", commitSha: SHA_1 },
                ],
              },
            };
          }
          if (name === "build/integration/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "Approved v2",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/Page1.tsx"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          if (name === "build/integration/implement/2") {
            currentHeadSha = SHA_3;
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4visrwk",
                commitSha: SHA_3,
                workingTreeClean: true,
                summary: "UI v3 final",
                filesChanged: ["src/Page1.tsx"],
                subStepsSummary: ["UI v3"],
              },
            };
          }
          if (name === "build/integration/runtime-verify/3/0") {
            return {
              outcome: "done",
              thread: { threadId: "th-c" },
              value: {
                commitSha: SHA_3,
                workingTreeClean: true,
                passed: true,
                ceTestsIncludedPassed: false,
                summary: "UI v3 fresh screenshot",
                scenarioChecks: [{ label: "UI v3", passed: true }],
                uiScreenshots: [{ path: "/tmp/int-sha3-ui.png", label: "SHA_3 UI" }],
              },
            };
          }
          if (name === "build/integration/spec-audit/2") {
            return {
              outcome: "done",
              thread: { threadId: "th-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_3,
                summary: "Approved v3",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  {
                    goalIndex: 0,
                    status: "verified",
                    evidenceFiles: ["src/Page1.tsx"],
                    note: "ok",
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Subtest D: ${name}`);
        },
      });

      // P2-2: view/build (activeSliceId="integration", implement="running") MUST be emitted after signoff/1 and before build/integration/implement/1
      const signoff1Idx = visualReworkRun.steps.indexOf("signoff/1");
      const intImpl1Idx = visualReworkRun.steps.indexOf("build/integration/implement/1");
      expect(signoff1Idx).toBeGreaterThan(-1);
      expect(intImpl1Idx).toBeGreaterThan(signoff1Idx);
      const buildViewBetween = visualReworkRun.steps
        .slice(signoff1Idx + 1, intImpl1Idx)
        .filter((s) => s.startsWith("view/build/"));
      expect(buildViewBetween.length).toBeGreaterThan(0);
      const reworkBuildStep = visualReworkRun.viewSteps.find(
        (vs) => vs.name === buildViewBetween[0],
      );
      expect(reworkBuildStep).toBeDefined();
      const decodedBuildBetween = reassembleStewardViewStages([reworkBuildStep!]).stages.build
        ?.data as any;
      expect(decodedBuildBetween.activeSliceId).toBe("integration");
      expect(decodedBuildBetween.steps.find((st: any) => st.key === "implement")?.status).toBe(
        "running",
      );

      // P1-F: SHA_1 had screenshot -> verified_browser; SHA_2 had NO fresh screenshot -> missing_screenshots; SHA_3 captured fresh screenshot -> verified_browser with commitSha=SHA_3
      expect(signoffVisualStates[0]!.status).toBe("verified_browser");
      expect(signoffVisualStates[0]!.shots).toMatchObject([
        { path: "/tmp/s1-ui.png", commitSha: SHA_1 },
      ]);
      expect(signoffVisualStates[1]!.status).toBe("missing_screenshots");
      expect(signoffVisualStates[1]!.shots).toEqual([]);
      expect(signoffVisualStates[2]!.status).toBe("verified_browser");
      expect(signoffVisualStates[2]!.shots).toMatchObject([
        { path: "/tmp/int-sha3-ui.png", commitSha: SHA_3 },
      ]);

      // P0-A: Existing safety finding CANNOT be closed with empty summary/evidence even if category is rewritten to advisory/non_blocking
      const priorSafetyOpen = [
        {
          id: "F-SEC-PRIOR",
          sliceId: "s1",
          contractId: "C_SEC",
          category: "missing_evidence" as const,
          severity: "blocker" as const,
          safetyProtected: true,
          summary: "Auth check needs proof",
          evidence: "Missing negative auth test",
          closeCondition: "Attach negative auth test output",
          status: "open" as const,
          openedInRound: 1,
          origin: "initial_audit" as const,
        },
      ];
      const safetyContractSet = [
        {
          id: "C_SEC",
          goalIndex: 0,
          behavior: "Enforce tenant isolation",
          verifyMethod: "integration" as const,
          evidenceSpec: "Negative test",
          criticality: "safety_data" as const,
        },
      ];
      const emptyCloseSafetySameCat = (
        mod.__chiefStewardInternal as unknown as {
          readonly evaluateAuditVerdictV4: (input: Record<string, unknown>) => {
            readonly action: string;
            readonly openFindings: ReadonlyArray<{ readonly safetyProtected?: boolean }>;
          };
        }
      ).evaluateAuditVerdictV4({
        sliceId: "s1",
        auditPhase: "recheck",
        auditRound: 2,
        verdict: "approved",
        findings: [
          {
            id: "F-SEC-PRIOR",
            sliceId: "s1",
            contractId: "C_SEC",
            category: "safety_data",
            severity: "blocker",
            status: "closed",
            summary: "",
            evidence: "",
            closeCondition: "",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
        closedFindingIds: ["F-SEC-PRIOR"],
        advisoryNotes: [],
        summary: "Looks fine",
        priorFindings: priorSafetyOpen,
        validContractIds: ["C_SEC"],
        contracts: safetyContractSet,
        goalPoints: ["Enforce tenant isolation"],
        requiredGoalIndices: [0],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/auth.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: ["src/auth.ts"],
        enforceCoverageCheck: true,
        bestSafeBaseline: null,
      });
      expect(emptyCloseSafetySameCat.action).toBe("evidence_only");
      expect(emptyCloseSafetySameCat.openFindings).toHaveLength(1);
      expect(emptyCloseSafetySameCat.openFindings[0]?.safetyProtected).toBe(true);

      const emptyCloseSafetyDisguised = (
        mod.__chiefStewardInternal as unknown as {
          readonly evaluateAuditVerdictV4: (input: Record<string, unknown>) => {
            readonly action: string;
            readonly openFindings: ReadonlyArray<{ readonly safetyProtected?: boolean }>;
          };
        }
      ).evaluateAuditVerdictV4({
        sliceId: "s1",
        auditPhase: "recheck",
        auditRound: 2,
        verdict: "approved",
        findings: [
          {
            id: "F-SEC-PRIOR",
            sliceId: "s1",
            contractId: "C_SEC",
            category: "advisory",
            severity: "non_blocking",
            status: "closed",
            summary: "",
            evidence: "",
            closeCondition: "",
            openedInRound: 1,
            origin: "initial_audit",
          },
        ],
        closedFindingIds: ["F-SEC-PRIOR"],
        advisoryNotes: [],
        summary: "Looks fine",
        priorFindings: priorSafetyOpen,
        validContractIds: ["C_SEC"],
        contracts: safetyContractSet,
        goalPoints: ["Enforce tenant isolation"],
        requiredGoalIndices: [0],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/auth.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: ["src/auth.ts"],
        enforceCoverageCheck: true,
        bestSafeBaseline: null,
      });
      expect(emptyCloseSafetyDisguised.action).toBe("evidence_only");
      expect(emptyCloseSafetyDisguised.openFindings).toHaveLength(1);
      expect(emptyCloseSafetyDisguised.openFindings[0]?.safetyProtected).toBe(true);

      const closedIdsOnlyEmptyFindings = (
        mod.__chiefStewardInternal as unknown as {
          readonly evaluateAuditVerdictV4: (input: Record<string, unknown>) => {
            readonly action: string;
            readonly openFindings: ReadonlyArray<{ readonly safetyProtected?: boolean }>;
          };
        }
      ).evaluateAuditVerdictV4({
        sliceId: "s1",
        auditPhase: "recheck",
        auditRound: 2,
        verdict: "approved",
        findings: [],
        closedFindingIds: ["F-SEC-PRIOR"],
        advisoryNotes: [],
        summary: "All safety checks look fine now",
        priorFindings: priorSafetyOpen,
        validContractIds: ["C_SEC"],
        contracts: safetyContractSet,
        goalPoints: ["Enforce tenant isolation"],
        requiredGoalIndices: [0],
        requirementCoverage: [
          { goalIndex: 0, status: "verified", evidenceFiles: ["src/auth.ts"], note: "ok" },
        ],
        diffNameOnlyFiles: ["src/auth.ts"],
        enforceCoverageCheck: true,
        bestSafeBaseline: null,
      });
      expect(closedIdsOnlyEmptyFindings.action).toBe("evidence_only");
      expect(closedIdsOnlyEmptyFindings.openFindings).toHaveLength(1);
      expect(closedIdsOnlyEmptyFindings.openFindings[0]?.safetyProtected).toBe(true);

      // P0-B: Waiving a normal blocker during integration when safety goal coverage is missing MUST trigger realign evidence-verify + spec-audit instead of sealing directly
      let intWaiveTriggeredRealignAudit = false;
      let intAuditRoundSubE = 0;
      currentHeadSha = SHA_1;
      diffNamesResolver = () => ["src/auth.ts", "src/badge.ts"];
      const intWaiveRun = runV4({
        runId: "v4intwaive",
        payload: {
          requirement: "Security + normal integration waive coverage guard",
          project: "/repo/int-waive",
          requestedTier: "large",
          prototypePolicy: "skip",
          fastMode: false,
          team: { coder: coderModel, auditor: auditorModel },
        },
        onAsk: (name: string) => {
          if (name === "align/confirm/1") return { choice: "confirm" };
          if (name === "decision/1") return { choice: "approve", reason: "opt-1" };
          if (name.startsWith("recover/build/integration/rework-limit/")) {
            return { choice: "waive_non_safety", reason: "Waive normal cosmetic contract only" };
          }
          if (name.startsWith("signoff/")) return { choice: "accept_local" };
          throw new Error(`Unexpected ask in Subtest E: ${name}`);
        },
        onAgent: (name: string) => {
          if (name === "align/brief/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-e-align" },
              value: {
                summary: "Security and normal feature",
                goalPoints: ["Enforce tenant isolation", "Render status badge"],
                assumptions: [],
                outOfScope: [],
                crossReview: true,
                formalVerify: false,
                tlaScope: null,
                verifyPlan: ["unit"],
                planRationale: "Two contracts",
                scopeSignals: {
                  estimatedFiles: 8,
                  crossModule: true,
                  touchesAuthOrSecurity: true,
                  touchesConcurrencyOrStateMachine: false,
                  touchesBillingOrMigration: false,
                  touchesPublicContract: false,
                  summary: "security + ui",
                },
                needsPrototype: false,
                prototypeScreensHint: [],
              },
            };
          }
          if (name.startsWith("design/proposal/") || name.startsWith("design/cross-review/")) {
            return {
              outcome: "done",
              thread: { threadId: "th-e-des" },
              value: {
                proposalSummary: "ok",
                architecturePoints: [],
                risks: [],
                critiqueSummary: "ok",
                blockingIssues: [],
                agreements: [],
              },
            };
          }
          if (name === "design/synthesis/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-e-syn" },
              value: {
                headline: "Two-slice plan",
                highlights: [{ title: "h1", detail: "d1" }],
                interceptedRisksCount: 1,
                decisionPrompt: "Approve?",
                decisionRationale: "Clean",
                decisionOptions: [
                  { id: "opt-1", title: "Go", recommended: true, description: "Proceed" },
                ],
                implementationBrief: "Implement S1 and S2",
                contracts: [
                  {
                    id: "C_SEC",
                    goalIndex: 0,
                    behavior: "Enforce tenant isolation",
                    verifyMethod: "integration",
                    evidenceSpec: "auth test",
                    criticality: "safety_data",
                  },
                  {
                    id: "C_NORM",
                    goalIndex: 1,
                    behavior: "Render status badge",
                    verifyMethod: "unit",
                    evidenceSpec: "ui test",
                    criticality: "core_behavior",
                  },
                ],
                slices: [
                  {
                    id: "s1",
                    title: "Auth",
                    goal: "Enforce auth",
                    contractIds: ["C_SEC"],
                    dependsOn: [],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["auth pass"],
                  },
                  {
                    id: "s2",
                    title: "Badge",
                    goal: "Render badge",
                    contractIds: ["C_NORM"],
                    dependsOn: ["s1"],
                    requiresTlaCe: false,
                    requiresHeteroAudit: true,
                    exitCriteria: ["badge pass"],
                  },
                ],
                globalInvariants: ["No cross-tenant leak"],
              },
            };
          }
          if (
            name === "build/slice/s1/implement/1" ||
            name === "build/slice/s1/runtime-verify/1/0"
          ) {
            currentHeadSha = SHA_1;
            return {
              outcome: "done",
              thread: { threadId: "th-e-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intwaive",
                commitSha: SHA_1,
                workingTreeClean: true,
                filesChanged: ["src/auth.ts"],
                summary: "S1 done",
                passed: true,
                scenarioChecks: [{ label: "auth", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C_SEC",
                    sliceId: "s1",
                    sha: SHA_1,
                    method: "integration",
                    passed: true,
                    summary: "auth ok",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s1/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-e-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_1,
                summary: "S1 ok",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  { goalIndex: 0, status: "verified", evidenceFiles: ["src/auth.ts"], note: "ok" },
                ],
              },
            };
          }
          if (
            name === "build/slice/s2/implement/1" ||
            name === "build/slice/s2/runtime-verify/1/0"
          ) {
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-e-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intwaive",
                commitSha: SHA_2,
                workingTreeClean: true,
                filesChanged: ["src/badge.ts"],
                summary: "S2 done",
                passed: true,
                scenarioChecks: [{ label: "badge", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C_NORM",
                    sliceId: "s2",
                    sha: SHA_2,
                    method: "unit",
                    passed: true,
                    summary: "badge ok",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name === "build/slice/s2/spec-audit/1") {
            return {
              outcome: "done",
              thread: { threadId: "th-e-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "S2 ok",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  { goalIndex: 1, status: "verified", evidenceFiles: ["src/badge.ts"], note: "ok" },
                ],
              },
            };
          }
          if (
            name.startsWith("build/integration/implement/") ||
            name.startsWith("build/integration/runtime-verify/")
          ) {
            currentHeadSha = SHA_2;
            return {
              outcome: "done",
              thread: { threadId: "th-e-c" },
              value: {
                worktreePath: WT_PATH,
                branch: "chief-steward/v4intwaive",
                commitSha: SHA_2,
                workingTreeClean: true,
                filesChanged: ["src/badge.ts"],
                summary: "Integration check",
                passed: true,
                scenarioChecks: [{ label: "int", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C_SEC",
                    sliceId: "integration",
                    sha: SHA_2,
                    method: "integration",
                    passed: true,
                    summary: "sec ok",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name.startsWith("build/integration/evidence-verify/")) {
            intWaiveTriggeredRealignAudit = true;
            return {
              outcome: "done",
              thread: { threadId: "th-e-ev" },
              value: {
                commitSha: SHA_2,
                workingTreeClean: true,
                passed: true,
                summary: "Safety goal verified on SHA_2",
                scenarioChecks: [{ label: "sec-realign", passed: true }],
                evidenceRecords: [
                  {
                    contractId: "C_SEC",
                    sliceId: "integration",
                    sha: SHA_2,
                    method: "integration",
                    passed: true,
                    summary: "C_SEC verified",
                    artifactRefs: [],
                    touchedPrefixes: ["src/"],
                  },
                ],
              },
            };
          }
          if (name.startsWith("build/integration/spec-audit/")) {
            intAuditRoundSubE += 1;
            if (intAuditRoundSubE <= 3) {
              return {
                outcome: "done",
                thread: { threadId: "th-e-a" },
                value: {
                  verdict: "blocked",
                  reviewedCommitSha: SHA_2,
                  summary: "Normal badge spacing off; no coverage submitted",
                  findings: [
                    {
                      id: "F-INT-NORM",
                      sliceId: "integration",
                      contractId: "C_NORM",
                      category: "contract_violation",
                      severity: "blocker",
                      status: "open",
                      summary: "Badge alignment minor mismatch",
                      evidence: "badge.ts:12",
                      closeCondition: "Fix badge alignment",
                      openedInRound: 1,
                      origin: "initial_audit",
                    },
                  ],
                  closedFindingIds: [],
                  advisoryNotes: [],
                  auditHighlights: [],
                  requirementCoverage: [],
                },
              };
            }
            return {
              outcome: "done",
              thread: { threadId: "th-e-a" },
              value: {
                verdict: "approved",
                reviewedCommitSha: SHA_2,
                summary: "Safety contract verified after normal waive",
                findings: [],
                closedFindingIds: [],
                advisoryNotes: [],
                auditHighlights: [],
                requirementCoverage: [
                  { goalIndex: 0, status: "verified", evidenceFiles: ["src/auth.ts"], note: "ok" },
                ],
              },
            };
          }
          throw new Error(`Unexpected agent in Subtest E: ${name}`);
        },
      });
      expect(intWaiveTriggeredRealignAudit).toBe(true);
      expect(
        intWaiveRun.steps.some((s) => s.startsWith("build/integration/evidence-verify/")),
      ).toBe(true);
      expect(intWaiveRun.steps.some((s) => s.startsWith("report/seal/"))).toBe(true);
    } finally {
      g.T3 = prevGlobals.T3;
      g.Effect = prevGlobals.Effect;
      g.Schema = prevGlobals.Schema;
      g.Option = prevGlobals.Option;
      g.Duration = prevGlobals.Duration;
      g.__chiefStewardGitInspector = prevGlobals.__chiefStewardGitInspector;
      g.__chiefStewardV2GitMock = prevGlobals.__chiefStewardV2GitMock;
    }
  });
});
