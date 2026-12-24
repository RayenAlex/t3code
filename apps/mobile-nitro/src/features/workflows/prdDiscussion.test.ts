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
} from "./prdDiscussion.ts";
import {
  DEFAULT_PRD_DISCUSSION_FILTER,
  prdDiscussionFilterAtom,
  prdDiscussionFilterKey,
} from "./prdDiscussionFilterAtom.ts";

const ENV_ID = EnvironmentId.make("env-nitro-test");

function makeBaseRun(overrides?: Partial<WorkflowRun>): WorkflowRun {
  return {
    runId: "run-nitro-1",
    workflow: "prd-discussion",
    version: 2,
    title: "Nitro PRD session",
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

describe("prdDiscussion (mobile-nitro)", () => {
  it("reassembles >8,000 char view/*/chunk/* stages without truncation", () => {
    const longText = "Nitro UI architecture discussion ".repeat(380);
    expect(longText.length).toBeGreaterThan(8_500);

    const discovery: DiscoveryViewPayload = {
      requirement: "Add session tags",
      project: "/repo/t3code",
      interjectChannel: "prd-discussion:interject:run-nitro-1",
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
          model: { instanceId: "inst-1", model: "gpt-6.2" },
        },
        {
          seatIndex: 1,
          seatId: "ideator",
          role: "ideator",
          label: "Ideator",
          duty: "Explore ideas",
          readOnly: true,
          avatarId: "bulb-yellow",
          model: { instanceId: "inst-2", model: "gemini-4" },
        },
      ],
      discovery: {
        summary: "Discovery summary",
        background: "Background",
        constraints: [],
        codeAnchors: [],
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
            title: "Tag index",
            stanceSummary: "Use normalized tag index",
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
      devilAdvocate: { seatIndex: 1, seatId: "ideator", issueIds: ["I1"] },
      appliedInterjections: [],
      turns: [
        {
          seatIndex: 1,
          seatId: "ideator",
          role: "ideator",
          label: "Ideator",
          threadId: "thread-turn-1",
          modelSwitched: false,
          turn: {
            round: 1,
            stanceSummary: "Prefer lightweight tags",
            changedMind: true,
            devilAdvocateMode: true,
            remarks: [
              {
                issueId: "I1",
                action: "rebut",
                stance: "Oppose extra table",
                changedMind: true,
                previousStance: "Neutral",
                targetSeatId: "reviewer",
                targetQuote: "Tag index",
                argument: longText,
                evidence: [],
              },
            ],
          },
        },
      ],
      merge: {
        round: 1,
        roundSummary: "1 open issue",
        anyStanceChanged: true,
        consensus: [],
        stillOpen: [
          {
            id: "I1",
            title: "Tag storage",
            description: "Table vs column",
            coupled: false,
            status: "open",
            positions: [],
          },
        ],
        independentConvergence: [],
        moderatorNote: null,
        threadId: "thread-merge-1",
      },
    };

    const steps = [
      ...chunkJsonForView("discovery", discovery, ["thread-disc"]),
      ...chunkJsonForView("proposals", proposals, ["thread-prop-0"]),
      ...chunkJsonForView("debate/1", round1, ["thread-turn-1", "thread-merge-1"]),
    ].map((chunk) => ({
      name: `view/${chunk.stage}/chunk/${chunk.chunkIndex}`,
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
    }));

    const run = makeBaseRun();
    const detail: WorkflowRunDetail = {
      run,
      steps,
      questions: [],
      children: [],
      references: [],
    };
    const parsed = parsePrdDiscussionRun({ environmentId: ENV_ID, run, detail });
    expect(parsed.stageErrors).toEqual([]);
    expect(parsed.proposals?.proposals[0]?.proposal.architecture).toBe(longText);
    expect(parsed.debateRounds[0]?.turns[0]?.turn.remarks[0]?.argument).toBe(longText);
    expect(findQuoteTargetMessage(parsed.streamMessages, 1, "reviewer", "I1")?.domId).toBe(
      "prd-msg-proposal-reviewer",
    );
  });

  it("handles incomplete view chunks and PRD_VERDICT_V1 encoding", () => {
    const chunks = chunkJsonForView(
      "verdict/1",
      { decisions: [{ issueId: "I1", resolution: "merge", mergedNote: "x".repeat(8_000) }] },
      [],
    );
    expect(chunks.length).toBeGreaterThan(1);
    const broken = reassembleViewStagesFromSteps([
      { name: "view/verdict/1/chunk/0", status: "completed", result: chunks[0] },
    ]);
    expect(broken.errors["verdict/1"]?.reason).toBe("incomplete_chunks");

    const encoded = encodePrdVerdictV1(
      {
        decisions: [{ issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" }],
        note: "LGTM",
      },
      { validSeatIds: ["reviewer"], requiredIssueIds: ["I1"] },
    );
    expect(encoded.startsWith(PRD_VERDICT_V1_PREFIX)).toBe(true);
    expect(decodePrdVerdictV1(encoded).kind).toBe("structured");
    expect(
      validatePrdVerdictV1(
        { decisions: [{ issueId: "I1", resolution: "merge", mergedNote: "" }] },
        { requiredIssueIds: ["I1"] },
      )?.code,
    ).toBe("missing_merged_note");
  });

  it("supports issue filtering, filter atom key, challenge presets, and workflows.signal detection", () => {
    const issues: ReadonlyArray<VerifiedIssue> = [
      { id: "I1", title: "Open", description: "d", coupled: false, status: "open", positions: [] },
      {
        id: "I2",
        title: "Done",
        description: "d",
        coupled: false,
        status: "consensus",
        positions: [],
      },
    ];
    expect(countPrdIssues(issues, true)).toEqual({ all: 2, disputed: 1, consensus: 1, pending: 1 });
    expect(filterPrdIssues(issues, "consensus", true).map((i) => i.id)).toEqual(["I2"]);
    expect(filterPrdStreamMessages([], { selectedIssueId: null, onlyChangedMind: false })).toEqual(
      [],
    );
    expect(prdDiscussionFilterKey("env1", "run1")).toBe("env1\0run1");
    expect(prdDiscussionFilterAtom("env1\0run1")).toBeDefined();
    expect(DEFAULT_PRD_DISCUSSION_FILTER.issueFilter).toBe("all");

    expect(resolveWorkflowSignalCommand({})).toBeNull();
    const signalStub = { run: () => {} };
    expect(resolveWorkflowSignalCommand({ signalWorkflowRun: signalStub })).toBe(signalStub);
    expect(PRD_CHALLENGE_PRESETS).toHaveLength(3);

    const payload = buildInterjectionSignalPayload({
      runId: "run-nitro-1",
      messageId: "msg-nitro-1",
      text: "Check cross domain",
      targetSeat: null,
      issueId: "I1",
      kind: "cross_domain",
    });
    expect(payload.value.issueId).toBe("I1");
    expect(payload.value.targetSeat).toBeUndefined();

    const gateQuestion: WorkflowQuestion = {
      runId: "run-nitro-1",
      name: "gate/1",
      askedAt: "2026-12-06T10:05:00.000Z",
      thread: null,
      request: { title: "Approve?", choices: [{ value: "approved" }] },
    };
    const parsed = parsePrdDiscussionRun({
      environmentId: ENV_ID,
      run: makeBaseRun(),
      detail: null,
      openQuestions: [gateQuestion],
    });
    expect(parsed.gateQuestion?.name).toBe("gate/1");
  });
});
