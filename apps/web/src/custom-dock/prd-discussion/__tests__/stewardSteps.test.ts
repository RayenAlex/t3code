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
import { CHIEF_STEWARD_TEAM_CONFIG_KEY } from "../steward/stewardSchemas";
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
    ]);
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
      };

      expect(registeredWorkflows).toEqual([
        { name: "chief-steward", version: 1 },
        { name: "chief-steward", version: 2 },
        { name: "chief-steward", version: 3 },
      ]);
      expect(evaluated.default.map((d) => `${d.name}@${d.version}`)).toEqual([
        "chief-steward@1",
        "chief-steward@2",
        "chief-steward@3",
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
        ) => {
          readonly valid: ReadonlyArray<{ readonly path: string; readonly label: string }>;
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
        verifyScreenshot: (p: string) => p === "/tmp/browser-artifacts/license-watermark.png",
      };

      const badShots = uiInternal.verifyUiScreenshotsOnDisk([
        { path: "relative/shot.png", label: "rel" },
        { path: "/tmp/missing.png", label: "missing" },
        { path: "/tmp/browser-artifacts/license-watermark.png", label: "ok" },
      ]);
      expect(badShots.valid).toHaveLength(1);
      expect(badShots.invalidReasons).toHaveLength(2);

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
});
