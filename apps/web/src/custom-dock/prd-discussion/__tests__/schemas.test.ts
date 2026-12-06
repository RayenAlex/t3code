import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  MASCOT_AVATAR_IDS,
  MASCOT_AVATAR_POOL,
  resolveMascotAvatarId,
  resolveMascotColor,
} from "../avatars/MascotAvatar";
import { BUILT_IN_ROLES, DEFAULT_SEAT_ROLES, getBuiltInRole } from "../roles/builtInRoles";
import {
  DebateRoundViewPayload,
  ModelSpec,
  PRD_VERDICT_V1_PREFIX,
  VIEW_CHUNK_MAX_JSON_CHARS,
  WORKFLOW_RESULT_TRUNCATION_CHARS,
  chunkJsonForView,
  decodeDebateRoundView,
  decodeDiscoveryView,
  decodeGateQuestionData,
  decodeIssuesView,
  decodePrdVerdictV1,
  decodeProposalsView,
  decodeReassembledStage,
  decodeRunResult,
  encodePrdVerdictV1,
  parseViewChunkStepName,
  reassembleViewChunks,
  reassembleViewStagesFromSteps,
  summarizeUnverifiedVerbatims,
  verifyVerbatim,
} from "../schemas";

describe("prd-discussion schemas & helpers", () => {
  it("preserves string and boolean values in ModelSpec options", () => {
    const decodeModelSpec = Schema.decodeUnknownSync(ModelSpec);
    const decoded = decodeModelSpec({
      instanceId: "inst-claude",
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "ultracode", value: true },
        { id: "fastMode", value: false },
      ],
    });
    expect(decoded.options).toEqual([
      { id: "effort", value: "high" },
      { id: "ultracode", value: true },
      { id: "fastMode", value: false },
    ]);
  });

  it("verifies verbatim quotes against source corpus and surfaces unverified positions", () => {
    const corpus = "我们建议采用单 SQLite 事务内比对 UUID etag，杜绝删除后重建引发的 ABA 竞态。";
    expect(verifyVerbatim("单 SQLite  事务内比对\nUUID etag", corpus)).toEqual({
      verified: true,
      charLength: 25,
    });

    expect(verifyVerbatim("", corpus)).toEqual({
      verified: false,
      charLength: 0,
      reason: "empty_verbatim",
    });

    const overLimit = "测".repeat(201);
    expect(verifyVerbatim(overLimit, `${overLimit} 原文`)).toEqual({
      verified: false,
      charLength: 201,
      reason: "exceeds_200_chars",
    });

    expect(verifyVerbatim("改写过的句子", corpus)).toEqual({
      verified: false,
      charLength: 6,
      reason: "not_found_in_source",
    });

    expect(verifyVerbatim("有效句子", undefined)).toEqual({
      verified: false,
      charLength: 4,
      reason: "missing_source_corpus",
    });

    const warnings = summarizeUnverifiedVerbatims([
      {
        id: "I1",
        title: "CAS 并发控制",
        description: "如何防 ABA",
        coupled: false,
        status: "open",
        positions: [
          {
            seatId: "backend",
            stance: "支持 UUID etag",
            verbatim: "单 SQLite 事务内比对 UUID etag",
            verbatimVerified: true,
            verbatimCharLength: 20,
          },
          {
            seatId: "reviewer",
            stance: "质疑误改写",
            verbatim: "改写句",
            verbatimVerified: false,
            verbatimCharLength: 3,
            verbatimFailureReason: "not_found_in_source",
          },
        ],
      },
    ]);
    expect(warnings).toEqual([
      { issueId: "I1", seatId: "reviewer", reason: "not_found_in_source" },
    ]);
  });

  it("chunks and losslessly reassembles >8,000-char view/*/chunk/* payloads", () => {
    const longArgument = `${"架构边界与回放幂等细节验证🚀".repeat(900)}结尾锚点`;
    const payload: DebateRoundViewPayload = {
      round: 2,
      devilAdvocate: {
        seatIndex: 0,
        seatId: "reviewer",
        issueIds: ["I1", "I2"],
      },
      appliedInterjections: [
        {
          text: "请重点核对超长文本分块截断恢复路径",
          targetSeat: "reviewer",
          issueId: "I1",
          kind: "devil_advocate",
          messageId: "msg-001",
        },
      ],
      turns: [
        {
          seatIndex: 0,
          seatId: "reviewer",
          role: "reviewer",
          label: "审查官",
          threadId: "thread-reviewer-1",
          modelSwitched: false,
          turn: {
            round: 2,
            stanceSummary: "坚持防截断分块协议",
            changedMind: false,
            devilAdvocateMode: true,
            remarks: [
              {
                issueId: "I1",
                action: "rebut",
                stance: "必须分块写入 view/*/chunk/*",
                changedMind: false,
                targetSeatId: "backend",
                argument: longArgument,
                evidence: ["WorkflowStore.ts:168"],
              },
            ],
          },
        },
        {
          seatIndex: 1,
          seatId: "ideator",
          role: "ideator",
          label: "点子王",
          threadId: "thread-ideator-1",
          modelSwitched: true,
          turn: {
            round: 2,
            stanceSummary: "补充跨领域断点续传类比",
            changedMind: true,
            remarks: [
              {
                issueId: "I1",
                action: "concede",
                stance: "同意分块后按索引重组",
                changedMind: true,
                previousStance: "单步直出即可",
                argument: `${"分片重组校验补充说明✨".repeat(450)}完毕`,
              },
            ],
          },
        },
      ],
      merge: {
        round: 2,
        roundSummary: "两位席位就超长文本分块方案展开辩论并部分收敛",
        anyStanceChanged: true,
        consensus: [],
        stillOpen: [
          {
            id: "I1",
            title: "长发言防 8,000 字符截断",
            description: "讨论步骤结果如何无损回读",
            coupled: false,
            status: "open",
            positions: [
              {
                seatId: "reviewer",
                stance: "分块写入 view/debate/2/chunk/*",
                verbatim: "必须分块写入 view/*/chunk/*",
                verbatimVerified: true,
                verbatimCharLength: 19,
              },
            ],
          },
        ],
        independentConvergence: [],
        moderatorNote: "已保留全部原话",
        threadId: "thread-mod-1",
      },
    };

    const rawSerializedLength = JSON.stringify(payload).length;
    expect(rawSerializedLength).toBeGreaterThan(WORKFLOW_RESULT_TRUNCATION_CHARS * 2);

    const chunks = chunkJsonForView(
      "debate/2",
      payload,
      ["thread-mod-1", "thread-reviewer-1", "thread-ideator-1", "thread-mod-1"],
      VIEW_CHUNK_MAX_JSON_CHARS,
    );
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(JSON.stringify(chunk).length).toBeLessThanOrEqual(VIEW_CHUNK_MAX_JSON_CHARS);
      expect(chunk.sourceThreadIds).toEqual([
        "thread-mod-1",
        "thread-reviewer-1",
        "thread-ideator-1",
      ]);
    }

    const steps = [
      { name: "run/started-at", status: "completed", result: { startedAtMs: 1000 } },
      ...chunks.toReversed().map((chunk) => ({
        name: `view/debate/2/chunk/${chunk.chunkIndex}`,
        status: "completed",
        result: chunk,
      })),
      { name: "view/debate/3/chunk/0", status: "running", result: null },
    ];

    const reassembled = reassembleViewStagesFromSteps(steps);
    expect(reassembled.errors).toEqual({});
    const stageEntry = reassembled.stages["debate/2"];
    expect(stageEntry).toBeDefined();
    expect(stageEntry?.totalChunks).toBe(chunks.length);
    expect(stageEntry?.sourceThreadIds).toEqual([
      "thread-mod-1",
      "thread-reviewer-1",
      "thread-ideator-1",
    ]);

    const decoded = decodeReassembledStage(stageEntry, decodeDebateRoundView);
    expect(decoded).toEqual(payload);
    expect(decoded?.turns[0]?.turn.remarks[0]?.argument).toBe(longArgument);
  });

  it("reports clear errors for incomplete, corrupted, or truncated view chunks", () => {
    expect(parseViewChunkStepName("view/debate/1/chunk/0")).toEqual({
      stage: "debate/1",
      chunkIndex: 0,
    });
    expect(parseViewChunkStepName("view/verdict/2/chunk/12")).toEqual({
      stage: "verdict/2",
      chunkIndex: 12,
    });
    expect(parseViewChunkStepName("debate/1/merge")).toBeNull();

    const chunks = chunkJsonForView("issues", { ok: true, big: "x".repeat(2000) }, ["t1"], 700);
    expect(chunks.length).toBeGreaterThan(1);
    expect(() => reassembleViewChunks(chunks.slice(0, chunks.length - 1))).toThrow(/incomplete/i);

    const incompleteRes = reassembleViewStagesFromSteps([
      { name: "view/issues/chunk/0", status: "completed", result: chunks[0] },
    ]);
    expect(incompleteRes.stages.issues).toBeUndefined();
    expect(incompleteRes.errors.issues?.reason).toBe("incomplete_chunks");

    const truncatedRes = reassembleViewStagesFromSteps([
      {
        name: "view/proposals/chunk/0",
        status: "completed",
        result: '{"stage":"proposals","truncated":true',
      },
    ]);
    expect(truncatedRes.stages.proposals).toBeUndefined();
    expect(truncatedRes.errors.proposals?.reason).toBe("invalid_chunk");
  });

  it("decodes discovery, proposals, and issues views from reassembled steps", () => {
    const discoveryPayload = {
      requirement: "支持会话标签",
      project: "/tmp/demo",
      interjectChannel: "prd-discussion:interject:run-1",
      startedAtMs: 123456,
      startedAtIso: "2026-12-06T00:00:00.000Z",
      moderator: {
        seatIndex: -1,
        seatId: "moderator",
        role: "editor",
        label: "主编",
        duty: "归并议题",
        readOnly: true,
        avatarId: "glasses-purple",
      },
      seats: [],
      discovery: {
        summary: "现状总结",
        background: "背景",
        constraints: ["0 DB 迁移"],
        codeAnchors: [{ path: "apps/web/src/AppRoot.tsx", summary: "入口" }],
        unknowns: [],
      },
      threadId: "t-mod",
    };
    const proposalsPayload = { proposals: [] };
    const issuesPayload = {
      issues: [],
      consensus: [],
      stillOpen: [],
      independentConvergence: [],
      moderatorNote: null,
      threadId: "t-mod",
    };

    const { stages } = reassembleViewStagesFromSteps([
      ...chunkJsonForView("discovery", discoveryPayload, ["t-mod"]).map((chunk) => ({
        name: `view/discovery/chunk/${chunk.chunkIndex}`,
        status: "completed",
        result: chunk,
      })),
      ...chunkJsonForView("proposals", proposalsPayload, []).map((chunk) => ({
        name: `view/proposals/chunk/${chunk.chunkIndex}`,
        status: "completed",
        result: chunk,
      })),
      ...chunkJsonForView("issues", issuesPayload, ["t-mod"]).map((chunk) => ({
        name: `view/issues/chunk/${chunk.chunkIndex}`,
        status: "completed",
        result: chunk,
      })),
    ]);

    expect(decodeReassembledStage(stages.discovery, decodeDiscoveryView)).toEqual(discoveryPayload);
    expect(decodeReassembledStage(stages.proposals, decodeProposalsView)).toEqual(proposalsPayload);
    expect(decodeReassembledStage(stages.issues, decodeIssuesView)).toEqual(issuesPayload);
  });

  it("decodes GateQuestionData and RunResult snapshots", () => {
    const gate = decodeGateQuestionData({
      gateEpoch: 1,
      roundsRun: 2,
      maxExtraRounds: 2,
      remainingExtraRounds: 2,
      stopReason: "converged",
      interjectChannel: "prd-discussion:interject:run-1",
      consensusCount: 4,
      stillOpenCount: 1,
      stillOpenSummary: [{ id: "I1", title: "分块阈值", coupled: false }],
      budget: null,
      pendingInterjections: [],
    });
    expect(gate._tag).toBe("Some");

    const runResult = decodeRunResult({
      version: 1,
      runId: "run-1",
      requirement: "会话标签",
      interjectChannel: "prd-discussion:interject:run-1",
      startedAtMs: 1000,
      roundsRun: 2,
      gateEpoch: 1,
      verdict: "approved",
      stopReason: "converged",
      consensusCount: 4,
      stillOpenCount: 0,
      spentChars: 12000,
      seatThreads: [{ seatId: "reviewer", role: "reviewer", label: "审查官", threadId: "t-rev" }],
      moderatorThreadId: "t-mod",
    });
    expect(runResult._tag).toBe("Some");
  });

  it("encodes and decodes versioned PRD_VERDICT_V1 reason payloads with strict validation", () => {
    const encoded = encodePrdVerdictV1(
      {
        decisions: [
          { issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" },
          { issueId: "I2", resolution: "merge", mergedNote: "保留方案A结构并补齐B的校验" },
          { issueId: "I3", resolution: "defer" },
        ],
        note: "整体拍板通过",
      },
      {
        validSeatIds: ["reviewer", "ideator", "auditor"],
        requiredIssueIds: ["I1", "I2", "I3"],
      },
    );

    expect(encoded.startsWith(PRD_VERDICT_V1_PREFIX)).toBe(true);
    expect(
      decodePrdVerdictV1(encoded, {
        validSeatIds: ["reviewer", "ideator", "auditor"],
        requiredIssueIds: ["I1", "I2", "I3"],
      }),
    ).toEqual({
      kind: "structured",
      verdict: {
        decisions: [
          { issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" },
          { issueId: "I2", resolution: "merge", mergedNote: "保留方案A结构并补齐B的校验" },
          { issueId: "I3", resolution: "defer" },
        ],
        note: "整体拍板通过",
      },
    });

    expect(decodePrdVerdictV1(undefined)).toEqual({ kind: "empty" });
    expect(decodePrdVerdictV1("请按这个思路再完善一下")).toEqual({
      kind: "plain_text",
      text: "请按这个思路再完善一下",
    });

    expect(() =>
      encodePrdVerdictV1(
        { decisions: [{ issueId: "I1", resolution: "merge", mergedNote: "   " }] },
        { requiredIssueIds: ["I1"] },
      ),
    ).toThrow(/missing_merged_note/);

    expect(decodePrdVerdictV1(`${PRD_VERDICT_V1_PREFIX}{bad-json}`).kind).toBe(
      "invalid_structured",
    );

    expect(
      decodePrdVerdictV1(
        `${PRD_VERDICT_V1_PREFIX}${JSON.stringify({
          decisions: [{ issueId: "I1", resolution: "adopt_seat", adoptedSeat: "ghost" }],
        })}`,
        { validSeatIds: ["reviewer"], requiredIssueIds: ["I1"] },
      ),
    ).toEqual({
      kind: "invalid_structured",
      code: "unknown_adopted_seat",
      issueId: "I1",
      seatId: "ghost",
    });
  });

  it("provides 9 built-in roles and 12-16 mascot badge avatars with deterministic aliases", () => {
    expect(BUILT_IN_ROLES).toHaveLength(9);
    expect(DEFAULT_SEAT_ROLES).toEqual(["reviewer", "ideator", "auditor"]);
    expect(MASCOT_AVATAR_POOL.length).toBeGreaterThanOrEqual(12);
    expect(MASCOT_AVATAR_POOL.length).toBeLessThanOrEqual(16);

    for (const role of BUILT_IN_ROLES) {
      expect(MASCOT_AVATAR_IDS).toContain(role.avatarId);
      expect(resolveMascotAvatarId(role.id)).toBe(role.avatarId);
      expect(getBuiltInRole(role.id)).toEqual(role);
    }

    expect(resolveMascotAvatarId("verifier")).toBe("bear-graphite");
    expect(resolveMascotAvatarId("unknown-role")).toBe("plain-warm-gray");
    expect(resolveMascotColor("editor")).toBe("#8b5cf6");
    expect(resolveMascotColor("editor", "#123456")).toBe("#123456");
  });
});
