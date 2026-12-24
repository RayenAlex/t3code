import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  buildInterjectionSignalPayload,
  chunkJsonForView,
  countPrdIssues,
  decodePrdVerdictV1,
  encodePrdVerdictV1,
  filterPrdIssues,
  filterPrdStreamMessages,
  findQuoteTargetMessage,
  parsePrdDiscussionRun,
  PRD_CHALLENGE_PRESETS,
  PRD_VERDICT_V1_PREFIX,
  reassembleViewStagesFromSteps,
  resolveWorkflowSignalCommand,
  validatePrdVerdictV1,
  type DebateRoundViewPayload,
  type DiscoveryViewPayload,
  type ProposalsViewPayload,
  type VerifiedIssue,
} from "./prdDiscussion";

const ENV_ID = EnvironmentId.make("env-test");

function makeBaseRun(overrides?: Partial<WorkflowRun>): WorkflowRun {
  return {
    runId: "run-prd-1",
    workflow: "prd-discussion",
    version: 2,
    title: "Session tags",
    status: "waiting",
    detail: "Waiting at gate/1",
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:05:00.000Z",
    endedAt: null,
    ...overrides,
  };
}

describe("prdDiscussion (mobile)", () => {
  it("reassembles >8,000 char view/*/chunk/* stages without truncation", () => {
    const longText = "Long architectural rationale ".repeat(450);
    expect(longText.length).toBeGreaterThan(8_500);

    const discovery: DiscoveryViewPayload = {
      requirement: "Add session tags",
      project: "/repo/t3code",
      interjectChannel: "prd-discussion:interject:run-prd-1",
      startedAtMs: 1_700_000_000_000,
      startedAtIso: "2026-12-06T10:00:00.000Z",
      moderator: {
        seatIndex: -1,
        seatId: "moderator",
        role: "editor",
        label: "Editor",
        duty: "Synthesize",
        readOnly: true,
        avatarId: "glasses-purple",
        model: { instanceId: "inst-mod", model: "claude-opus" },
      },
      seats: [
        {
          seatIndex: 0,
          seatId: "reviewer",
          role: "reviewer",
          label: "Reviewer",
          duty: "Review risks",
          readOnly: true,
          avatarId: "magnifier-green",
          model: {
            instanceId: "inst-1",
            model: "gpt-6.2",
            options: [
              { id: "fastMode", value: false },
              { id: "effort", value: "high" },
            ],
          },
        },
        {
          seatIndex: 1,
          seatId: "auditor",
          role: "auditor",
          label: "Auditor",
          duty: "Security check",
          readOnly: true,
          avatarId: "bear-graphite",
          model: { instanceId: "inst-2", model: "gemini-4" },
        },
      ],
      discovery: {
        summary: "Discovery summary",
        background: "Background",
        constraints: ["No breaking migrations"],
        codeAnchors: [{ path: "apps/server/src/ws.ts", summary: "WS handler" }],
        unknowns: [],
      },
      threadId: "thread-disc",
    };

    const proposals: ProposalsViewPayload = {
      proposals: [
        {
          seatIndex: 0,
          seatId: "reviewer",
          role: "reviewer",
          label: "Reviewer",
          threadId: "thread-prop-0",
          proposal: {
            title: "Normalized tag table",
            stanceSummary: "Use normalized tag table",
            architecture: longText,
            keyDecisions: [],
            risksAndMitigations: [],
            openQuestions: [],
            fullText: longText,
          },
        },
      ],
    };

    const round1: DebateRoundViewPayload = {
      round: 1,
      devilAdvocate: { seatIndex: 1, seatId: "auditor", issueIds: ["I1"] },
      appliedInterjections: [
        { text: "Check SQLite migration", targetSeat: "auditor", issueId: "I1" },
      ],
      turns: [
        {
          seatIndex: 1,
          seatId: "auditor",
          role: "auditor",
          label: "Auditor",
          threadId: "thread-turn-1",
          modelSwitched: true,
          turn: {
            round: 1,
            stanceSummary: "Adopt JSON tag column with index",
            changedMind: true,
            devilAdvocateMode: true,
            remarks: [
              {
                issueId: "I1",
                action: "rebut",
                stance: "Oppose extra join table",
                changedMind: true,
                previousStance: "Support join table",
                targetSeatId: "reviewer",
                targetQuote: "Normalized tag table",
                argument: longText,
                evidence: ["apps/server/src/persistence/Migrations/110_Workflows.ts"],
              },
            ],
          },
        },
      ],
      merge: {
        round: 1,
        roundSummary: "1 open issue remaining",
        anyStanceChanged: true,
        consensus: [],
        stillOpen: [
          {
            id: "I1",
            title: "Storage format",
            description: "Join table vs JSON column",
            coupled: false,
            status: "open",
            positions: [
              {
                seatId: "reviewer",
                stance: "Support join table",
                verbatim: "Normalized tag table",
                verbatimVerified: true,
                verbatimCharLength: 20,
              },
              {
                seatId: "auditor",
                stance: "Oppose extra join table",
                verbatim: "Adopt JSON tag column",
                verbatimVerified: false,
                verbatimCharLength: 21,
                verbatimFailureReason: "not_found_in_source",
              },
            ],
          },
        ],
        independentConvergence: [],
        moderatorNote: "Focus on migration overhead",
        threadId: "thread-merge-1",
      },
    };

    const chunkSteps = [
      ...chunkJsonForView("discovery", discovery, ["thread-disc"]).map((chunk) => ({
        name: `view/discovery/chunk/${chunk.chunkIndex}`,
        kind: "step" as const,
        status: "completed" as const,
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: chunk,
        said: null,
        startedAt: "2026-12-06T10:00:00.000Z",
        endedAt: "2026-12-06T10:00:01.000Z",
      })),
      ...chunkJsonForView("proposals", proposals, ["thread-prop-0"]).map((chunk) => ({
        name: `view/proposals/chunk/${chunk.chunkIndex}`,
        kind: "step" as const,
        status: "completed" as const,
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: chunk,
        said: null,
        startedAt: "2026-12-06T10:01:00.000Z",
        endedAt: "2026-12-06T10:01:01.000Z",
      })),
      ...chunkJsonForView("debate/1", round1, ["thread-turn-1", "thread-merge-1"]).map((chunk) => ({
        name: `view/debate/1/chunk/${chunk.chunkIndex}`,
        kind: "step" as const,
        status: "completed" as const,
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: chunk,
        said: null,
        startedAt: "2026-12-06T10:02:00.000Z",
        endedAt: "2026-12-06T10:02:01.000Z",
      })),
    ];

    // Reversed step order still reassembles deterministically.
    const reversedSteps = [...chunkSteps].reverse();
    expect(reversedSteps.filter((s) => s.name.startsWith("view/debate/1/")).length).toBeGreaterThan(
      1,
    );

    const run = makeBaseRun();
    const detail: WorkflowRunDetail = {
      run,
      steps: reversedSteps,
      questions: [],
      children: [],
      references: [],
    };

    const parsed = parsePrdDiscussionRun({
      environmentId: ENV_ID,
      run,
      detail,
    });

    expect(parsed.stageErrors).toEqual([]);
    expect(parsed.proposals?.proposals[0]?.proposal.architecture).toBe(longText);
    expect(parsed.debateRounds[0]?.turns[0]?.turn.remarks[0]?.argument).toBe(longText);
    expect(parsed.streamMessages).toHaveLength(2);
    expect(parsed.streamMessages[1]?.changedMind).toBe(true);
    expect(parsed.streamMessages[1]?.devilAdvocate).toBe(true);
    expect(parsed.streamMessages[1]?.verbatimUnverified).toBe(true);

    const quoteTarget = findQuoteTargetMessage(
      parsed.streamMessages,
      1,
      parsed.streamMessages[1]?.targetSeatId,
      parsed.streamMessages[1]?.issueId ?? null,
    );
    expect(quoteTarget?.domId).toBe("prd-msg-proposal-reviewer");
  });

  it("reports incomplete chunk diagnostics cleanly", () => {
    const chunks = chunkJsonForView("debate/1", { big: "x".repeat(8_500) }, ["t1"]);
    expect(chunks.length).toBeGreaterThan(1);
    const partial = reassembleViewStagesFromSteps([
      { name: "view/debate/1/chunk/0", status: "completed", result: chunks[0] },
    ]);
    expect(partial.errors["debate/1"]?.reason).toBe("incomplete_chunks");
  });

  it("encodes, validates, and decodes PRD_VERDICT_V1 payloads", () => {
    const valid = {
      decisions: [
        { issueId: "I1", resolution: "adopt_seat" as const, adoptedSeat: "reviewer" },
        { issueId: "I2", resolution: "merge" as const, mergedNote: "Combine caching + TTL" },
        { issueId: "I3", resolution: "defer" as const },
      ],
      note: "Proceed to implementation",
    };

    const encoded = encodePrdVerdictV1(valid, {
      validSeatIds: ["reviewer", "auditor"],
      requiredIssueIds: ["I1", "I2", "I3"],
    });
    expect(encoded.startsWith(PRD_VERDICT_V1_PREFIX)).toBe(true);

    const decoded = decodePrdVerdictV1(encoded, {
      validSeatIds: ["reviewer", "auditor"],
      requiredIssueIds: ["I1", "I2", "I3"],
    });
    expect(decoded).toEqual({ kind: "structured", verdict: valid });

    expect(
      validatePrdVerdictV1(
        { decisions: [{ issueId: "I1", resolution: "merge", mergedNote: "   " }] },
        { requiredIssueIds: ["I1"] },
      ),
    ).toEqual({ code: "missing_merged_note", issueId: "I1" });

    expect(
      validatePrdVerdictV1(
        { decisions: [{ issueId: "I1", resolution: "adopt_seat", adoptedSeat: "ghost" }] },
        { validSeatIds: ["reviewer"], requiredIssueIds: ["I1"] },
      ),
    ).toEqual({ code: "unknown_adopted_seat", issueId: "I1", seatId: "ghost" });

    expect(decodePrdVerdictV1("plain approval note")).toEqual({
      kind: "plain_text",
      text: "plain approval note",
    });
  });

  it("filters issues and stream messages by divergence state and issue id", () => {
    const issues: ReadonlyArray<VerifiedIssue> = [
      {
        id: "I1",
        title: "Open issue",
        description: "Desc",
        coupled: false,
        status: "open",
        positions: [],
      },
      {
        id: "I2",
        title: "Consensus issue",
        description: "Desc",
        coupled: true,
        status: "consensus",
        positions: [],
      },
    ];

    expect(countPrdIssues(issues, false)).toEqual({
      all: 2,
      disputed: 1,
      consensus: 1,
      pending: 0,
    });
    expect(countPrdIssues(issues, true)).toEqual({
      all: 2,
      disputed: 1,
      consensus: 1,
      pending: 1,
    });
    expect(filterPrdIssues(issues, "disputed", false).map((i) => i.id)).toEqual(["I1"]);
    expect(filterPrdIssues(issues, "consensus", false).map((i) => i.id)).toEqual(["I2"]);
    expect(filterPrdIssues(issues, "pending", true).map((i) => i.id)).toEqual(["I1"]);
    expect(filterPrdIssues(issues, "pending", false)).toEqual([]);

    const filtered = filterPrdStreamMessages(
      [
        {
          domId: "m1",
          round: 1,
          seatId: "reviewer",
          role: "reviewer",
          label: "Reviewer",
          modelLabel: "gpt",
          avatarId: "magnifier-green",
          color: "#10b981",
          isModerator: false,
          modelSwitched: false,
          threadId: null,
          action: "rebut",
          stance: "oppose",
          issueId: "I1",
          changedMind: false,
          devilAdvocate: false,
          body: "body 1",
          extraSections: [],
          evidence: [],
          verbatimUnverified: false,
        },
        {
          domId: "m2",
          round: 1,
          seatId: "auditor",
          role: "auditor",
          label: "Auditor",
          modelLabel: "gemini",
          avatarId: "bear-graphite",
          color: "#64748b",
          isModerator: false,
          modelSwitched: false,
          threadId: null,
          action: "concede",
          stance: "support",
          issueId: "I2",
          changedMind: true,
          devilAdvocate: false,
          body: "body 2",
          extraSections: [],
          evidence: [],
          verbatimUnverified: false,
        },
      ],
      { selectedIssueId: "I2", onlyChangedMind: true },
    );
    expect(filtered.map((m) => m.domId)).toEqual(["m2"]);
  });

  it("detects P2A-2 workflows.signal conditionally and builds interjection payloads", () => {
    expect(resolveWorkflowSignalCommand({})).toBeNull();

    const mockSignal = { run: () => {}, label: "workflows.signal" };
    expect(resolveWorkflowSignalCommand({ signalWorkflowRun: mockSignal })).toBe(mockSignal);
    expect(resolveWorkflowSignalCommand({ workflowsSignal: mockSignal })).toBe(mockSignal);

    expect(PRD_CHALLENGE_PRESETS.map((p) => p.kind)).toEqual([
      "devil_advocate",
      "cross_domain",
      "root_cause",
    ]);

    const payload = buildInterjectionSignalPayload({
      runId: "run-1",
      messageId: "msg-1",
      text: "  Verify edge cases  ",
      targetSeat: "auditor",
      issueId: "I1",
      kind: "devil_advocate",
    });
    expect(payload).toEqual({
      runId: "run-1",
      messageId: "msg-1",
      value: {
        text: "Verify edge cases",
        kind: "devil_advocate",
        messageId: "msg-1",
        targetSeat: "auditor",
        issueId: "I1",
      },
    });
  });

  it("extracts gateQuestion and gateData when gate/1 is open", () => {
    const question: WorkflowQuestion = {
      runId: "run-prd-1",
      name: "gate/1",
      askedAt: "2026-12-06T10:05:00.000Z",
      thread: null,
      request: {
        title: "Approve PRD?",
        choices: [{ value: "approved" }, { value: "debate_more" }, { value: "rejected" }],
        data: {
          gateEpoch: 1,
          roundsRun: 2,
          maxExtraRounds: 2,
          remainingExtraRounds: 2,
          stopReason: "converged",
          interjectChannel: "prd-discussion:interject:run-prd-1",
          consensusCount: 3,
          stillOpenCount: 1,
          stillOpenSummary: [{ id: "I1", title: "Storage", coupled: false }],
          budget: null,
        },
      },
    };
    const parsed = parsePrdDiscussionRun({
      environmentId: ENV_ID,
      run: makeBaseRun(),
      detail: null,
      openQuestions: [question],
    });
    expect(parsed.gateQuestion?.name).toBe("gate/1");
    expect(parsed.gateData?.remainingExtraRounds).toBe(2);
  });
});
