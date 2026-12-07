import { describe, expect, it } from "vite-plus/test";

import enCopy from "../../copy/en.json";
import { createLocalFallbackWorkflowStoreClient } from "../roles/roleLibraryStore";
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

  it("keeps bundled chief-steward template self-contained and sanitizes raw shell commands", () => {
    expect(CHIEF_STEWARD_BUNDLE.targetVersions).toEqual(["chief-steward@1"]);
    expect(PRD_DISCUSSION_BUNDLE.targetVersions).toEqual(["prd-discussion@1", "prd-discussion@2"]);
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).toContain("chief-steward");
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).toContain("resumeAfter: []");
    expect(CHIEF_STEWARD_WORKFLOW_SOURCE).not.toMatch(/(?:^|\n)\s*import\s+[^;]*from\s+["']\./);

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
  });
});
