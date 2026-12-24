import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import {
  PRD_DISCUSSION_WORKFLOW_NAME,
  PRD_VERDICT_V1_PREFIX,
  WORKFLOW_RESULT_TRUNCATION_CHARS,
  chunkJsonForView,
  type PrdVerdictV1,
  type VerifiedIssue,
} from "../schemas";
import {
  InterjectBar,
  QUICK_INTERJECT_PROMPTS,
  type InterjectSignalInput,
} from "../verdict/InterjectBar";
import {
  VerdictView,
  type VerdictParticipant,
  type VerdictViewProps,
} from "../verdict/VerdictView";
import {
  decodeVerdictReason,
  formatVerdictErrorCode,
  parseGateQuestionContext,
  reassembleVerdictHistory,
  validateAndEncodeVerdictDrafts,
} from "../verdict/verdictCodec";

const ENVIRONMENT_ID = EnvironmentId.make("env-prd-verdict-test");

const SAMPLE_PARTICIPANTS: ReadonlyArray<VerdictParticipant> = [
  {
    seatId: "reviewer",
    label: "审查官",
    avatarId: "magnifier-green",
    color: "#10b981",
    modelLabel: "gpt-6.2-sol",
  },
  {
    seatId: "ideator",
    label: "点子王",
    avatarId: "bulb-yellow",
    color: "#eab308",
    modelLabel: "gemini-4-neon",
  },
  {
    seatId: "auditor",
    label: "核查员",
    avatarId: "bear-graphite",
    color: "#64748b",
    modelLabel: "qwen4-max",
  },
];

const SAMPLE_ISSUES: ReadonlyArray<VerifiedIssue> = [
  {
    id: "I1",
    title: "标签数量上限与侧栏密度",
    description: "是否限制每个线程的标签数量上限",
    coupled: false,
    status: "open",
    positions: [
      {
        seatId: "reviewer",
        stance: "支持严格上限 5 个",
        verbatim: "限制每会话最多 5 个标签",
        verbatimVerified: true,
        verbatimCharLength: 13,
      },
      {
        seatId: "ideator",
        stance: "支持动态折叠展示",
        verbatim: "超过 3 个自动折叠为 +N",
        verbatimVerified: true,
        verbatimCharLength: 14,
      },
    ],
  },
  {
    id: "I2",
    title: "标签持久化方式",
    description: "标签存入已有 Projection 还是新建表",
    coupled: false,
    status: "open",
    positions: [
      {
        seatId: "reviewer",
        stance: "复用现有 Projection",
        verbatim: "0 数据库表结构迁移",
        verbatimVerified: true,
        verbatimCharLength: 11,
      },
      {
        seatId: "auditor",
        stance: "补充索引字段校验",
        verbatim: "写入前校验长度与字符集",
        verbatimVerified: true,
        verbatimCharLength: 12,
      },
    ],
  },
  {
    id: "I3",
    title: "分块重组防 8,000 字符截断",
    description: "长结构化产出拆分 view/*/chunk/* 写入",
    coupled: true,
    coupledReason: "同时涉及服务端步骤与前端重组器",
    status: "consensus",
    positions: [
      {
        seatId: "reviewer",
        stance: "同意分块 <= 6,500 字符",
        verbatim: "按 6,500 字符分块索引",
        verbatimVerified: true,
        verbatimCharLength: 14,
      },
      {
        seatId: "ideator",
        stance: "同意分块 <= 6,500 字符",
        verbatim: "前端按 chunkIndex 无损重组",
        verbatimVerified: true,
        verbatimCharLength: 18,
      },
    ],
  },
];

function makeRun(overrides?: Partial<WorkflowRun>): WorkflowRun {
  return {
    runId: "run-verdict-1",
    workflow: PRD_DISCUSSION_WORKFLOW_NAME,
    version: 2,
    title: "PRD 讨论：会话标签方案",
    status: "waiting",
    detail: "等待人工裁决 gate/1",
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:10:00.000Z",
    endedAt: null,
    ...overrides,
  };
}

function makeGateQuestion(overrides?: Partial<WorkflowQuestion>): WorkflowQuestion {
  return {
    runId: "run-verdict-1",
    name: "gate/1",
    request: {
      title: "请对未收敛分歧逐条拍板",
      choices: ["approved", "debate_more", "rejected"],
      data: {
        gateEpoch: 1,
        roundsRun: 2,
        maxExtraRounds: 2,
        remainingExtraRounds: 2,
        stopReason: "max_rounds",
        interjectChannel: "prd-discussion:interject:run-verdict-1",
        consensusCount: 1,
        stillOpenCount: 2,
        stillOpenSummary: [
          { id: "I1", title: "标签数量上限与侧栏密度", coupled: false },
          { id: "I2", title: "标签持久化方式", coupled: false },
        ],
        budget: null,
        pendingInterjections: [],
      },
    },
    askedAt: "2026-12-06T10:10:00.000Z",
    thread: { threadId: "thread-mod-1", environmentId: null },
    ...overrides,
  };
}

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1280, 820);
  return { [Symbol.asyncDispose]: () => page.viewport(width, height) };
}

describe("VerdictView, verdictCodec & InterjectBar", () => {
  it("validates per-issue decisions and encodes PRD_VERDICT_V1 payload on approved submit", async () => {
    await using _ = await desktop();
    const onAnswer = vi.fn<NonNullable<VerdictViewProps["onAnswer"]>>(async () => {});
    const onBackToDebate = vi.fn();

    await using screen = await render(
      <VerdictView
        environmentId={ENVIRONMENT_ID}
        run={makeRun()}
        issues={SAMPLE_ISSUES}
        participants={SAMPLE_PARTICIPANTS}
        gateQuestion={makeGateQuestion()}
        onAnswer={onAnswer}
        onBackToDebate={onBackToDebate}
      />,
    );

    await expect.element(screen.getByText("#I3")).toBeVisible();
    expect(document.querySelector('[data-prd-verdict-consensus-item="I3"]')).not.toBeNull();

    await userEvent.click(screen.container.querySelector('[data-prd-verdict-submit="approved"]')!);
    expect(onAnswer).not.toHaveBeenCalled();
    await expect
      .element(screen.container.querySelector("[data-prd-verdict-form-error]") as HTMLElement)
      .toBeVisible();
    await expect
      .element(screen.container.querySelector('[data-prd-verdict-issue-error="I1"]') as HTMLElement)
      .toBeVisible();
    await expect
      .element(screen.container.querySelector('[data-prd-verdict-issue-error="I2"]') as HTMLElement)
      .toBeVisible();

    await userEvent.click(
      screen.container.querySelector('[data-prd-verdict-adopt="I1:reviewer"]')!,
    );
    await userEvent.click(screen.container.querySelector('[data-prd-verdict-blend="I2"]')!);
    await userEvent.click(screen.container.querySelector('[data-prd-verdict-submit="approved"]')!);
    expect(onAnswer).not.toHaveBeenCalled();
    const mergeErr = screen.container.querySelector('[data-prd-verdict-issue-error="I2"]');
    expect(mergeErr?.textContent).toContain("merged note");

    const mergeTextarea = screen.container.querySelector(
      'textarea[data-prd-verdict-merge-input="I2"]',
    ) as HTMLTextAreaElement;
    await userEvent.fill(mergeTextarea, "复用 Projection 并加字段长度校验");

    const overallNote = screen.container.querySelector(
      "textarea[data-prd-verdict-overall-note]",
    ) as HTMLTextAreaElement;
    await userEvent.fill(overallNote, "优先保证移动端侧栏空间");

    await userEvent.click(screen.container.querySelector('[data-prd-verdict-submit="approved"]')!);
    expect(onAnswer).toHaveBeenCalledTimes(1);

    const [questionName, payload] = onAnswer.mock.calls[0]!;
    expect(questionName).toBe("gate/1");
    expect(payload.choice).toBe("approved");
    expect(payload.reason?.startsWith(PRD_VERDICT_V1_PREFIX)).toBe(true);

    const decoded = decodeVerdictReason(payload.reason, {
      validSeatIds: ["reviewer", "ideator", "auditor"],
      requiredIssueIds: ["I1", "I2"],
    });
    expect(decoded).toEqual({
      kind: "structured",
      verdict: {
        decisions: [
          { issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" },
          { issueId: "I2", resolution: "merge", mergedNote: "复用 Projection 并加字段长度校验" },
        ],
        note: "优先保证移动端侧栏空间",
      },
    });

    await userEvent.click(
      screen.container.querySelector('[data-prd-verdict-submit="debate_more"]')!,
    );
    expect(onAnswer).toHaveBeenCalledTimes(2);
    expect(onAnswer.mock.calls[1]).toEqual([
      "gate/1",
      { choice: "debate_more", reason: "优先保证移动端侧栏空间" },
    ]);

    const verdictRoot = document.querySelector("[data-prd-verdict-view]") as HTMLElement;
    for (const el of [verdictRoot, ...verdictRoot.querySelectorAll("*")]) {
      expect(window.getComputedStyle(el).animationIterationCount).not.toBe("infinite");
    }
  });

  it("losslessly reassembles >8,000-char view/verdict/<gateEpoch>/chunk/* history and plain-text echoes", async () => {
    await using _ = await desktop();
    const longMergedNote = `VERDICT_START ${"跨端同步与合并约束补充细节🚀".repeat(650)} VERDICT_MIDDLE ${"结尾校验锚点✨".repeat(250)} VERDICT_END`;
    expect(longMergedNote.length).toBeGreaterThan(WORKFLOW_RESULT_TRUNCATION_CHARS);

    const verdict1: PrdVerdictV1 = {
      decisions: [
        { issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" },
        { issueId: "I2", resolution: "merge", mergedNote: longMergedNote },
      ],
      note: "已归档长融合方案",
    };

    const chunks = chunkJsonForView("verdict/1", verdict1, ["thread-mod-1"]);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const steps = [
      ...chunks.toReversed().map((chunk) => ({
        name: `view/${chunk.stage}/chunk/${chunk.chunkIndex}`,
        kind: "step" as const,
        status: "completed" as const,
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: chunk,
        said: null,
        startedAt: "2026-12-06T10:12:00.000Z",
        endedAt: "2026-12-06T10:12:00.000Z",
      })),
      ...chunkJsonForView(
        "verdict/2",
        { choice: "debate_more", plainText: "请补充移动端内存占用证据" },
        ["thread-mod-1"],
      ).map((chunk) => ({
        name: `view/${chunk.stage}/chunk/${chunk.chunkIndex}`,
        kind: "step" as const,
        status: "completed" as const,
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: chunk,
        said: null,
        startedAt: "2026-12-06T10:15:00.000Z",
        endedAt: "2026-12-06T10:15:00.000Z",
      })),
    ];

    const history = reassembleVerdictHistory(steps);
    expect(history.errors).toEqual([]);
    expect(history.entries).toHaveLength(2);
    expect(history.entries[0]?.kind).toBe("structured");
    expect(history.entries[1]?.kind).toBe("plain_text");

    const detail: WorkflowRunDetail = {
      run: makeRun({ status: "completed", endedAt: "2026-12-06T10:20:00.000Z" }),
      steps,
      references: [],
    };

    await using screen = await render(
      <VerdictView
        environmentId={ENVIRONMENT_ID}
        detail={detail}
        issues={SAMPLE_ISSUES}
        participants={SAMPLE_PARTICIPANTS}
        gateQuestion={null}
      />,
    );

    const renderedMergedNote = screen.container.querySelector(
      '[data-prd-verdict-history-merged-note="I2"]',
    );
    expect(renderedMergedNote?.textContent).toContain("VERDICT_START");
    expect(renderedMergedNote?.textContent).toContain("VERDICT_MIDDLE");
    expect(renderedMergedNote?.textContent).toContain("VERDICT_END");
    expect(renderedMergedNote?.textContent?.length).toBe(longMergedNote.length);

    await expect.element(screen.getByText("请补充移动端内存占用证据")).toBeVisible();
  });

  it("displays correction gate gate/N/fix/K error details, prefills previous draft, and resubmits", async () => {
    await using _ = await desktop();
    const invalidPreviousReason = `${PRD_VERDICT_V1_PREFIX}${JSON.stringify({
      decisions: [
        { issueId: "I1", resolution: "adopt_seat", adoptedSeat: "ghost-seat" },
        { issueId: "I2", resolution: "defer" },
      ],
    })}`;

    const fixQuestion = makeGateQuestion({
      name: "gate/1/fix/2",
      request: {
        title: "裁决校验未通过，请修正后重新提交",
        choices: ["approved", "debate_more", "rejected"],
        data: {
          gateEpoch: 1,
          error: "议题 #I1 所选席位「ghost-seat」不在当前讨论席位中。",
          previousReason: invalidPreviousReason,
          roundsRun: 2,
          maxExtraRounds: 2,
          remainingExtraRounds: 2,
          stopReason: "max_rounds",
          interjectChannel: "prd-discussion:interject:run-verdict-1",
          consensusCount: 1,
          stillOpenCount: 2,
          stillOpenSummary: [
            { id: "I1", title: "标签数量上限与侧栏密度", coupled: false },
            { id: "I2", title: "标签持久化方式", coupled: false },
          ],
          budget: null,
          pendingInterjections: [],
        },
      },
    });

    const parsedCtx = parseGateQuestionContext(fixQuestion, {
      validSeatIds: ["reviewer", "ideator", "auditor"],
      requiredIssueIds: ["I1", "I2"],
    });
    expect(parsedCtx?.isCorrectionGate).toBe(true);
    expect(parsedCtx?.gateEpoch).toBe(1);
    expect(parsedCtx?.fixAttempt).toBe(2);

    const onAnswer = vi.fn<NonNullable<VerdictViewProps["onAnswer"]>>(async () => {});

    await using screen = await render(
      <VerdictView
        environmentId={ENVIRONMENT_ID}
        run={makeRun()}
        issues={SAMPLE_ISSUES}
        participants={SAMPLE_PARTICIPANTS}
        gateQuestion={fixQuestion}
        onAnswer={onAnswer}
      />,
    );

    const fixBanner = screen.container.querySelector(
      "[data-prd-verdict-fix-banner]",
    ) as HTMLElement;
    await expect.element(fixBanner).toBeVisible();
    expect(fixBanner.textContent).toContain("gate/1/fix/2");
    expect(fixBanner.textContent).toContain("ghost-seat");

    await userEvent.click(screen.container.querySelector("[data-prd-verdict-prefill-fix]")!);
    await userEvent.click(screen.container.querySelector('[data-prd-verdict-submit="approved"]')!);
    expect(onAnswer).not.toHaveBeenCalled();

    await userEvent.click(screen.container.querySelector('[data-prd-verdict-adopt="I1:ideator"]')!);
    await userEvent.click(screen.container.querySelector('[data-prd-verdict-submit="approved"]')!);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer.mock.calls[0]?.[0]).toBe("gate/1/fix/2");
  });

  it("delivers interjections with @seat, #issue, 3 quick prompts, stable retry messageId, receipts, and disabled states", async () => {
    await using _ = await desktop();
    let callIndex = 0;
    const capturedInputs: Array<InterjectSignalInput> = [];

    const onSignal = vi.fn(async (input: InterjectSignalInput) => {
      capturedInputs.push(input);
      callIndex += 1;
      if (callIndex === 1) {
        throw new Error("temporary network timeout");
      }
      if (callIndex === 2) {
        return { delivery: "buffered" as const };
      }
      if (callIndex === 3) {
        return { delivery: "delivered" as const };
      }
      return { delivery: "already_delivered" as const };
    });

    const generateMessageId = vi
      .fn<() => string>()
      .mockReturnValueOnce("uuid-stable-1")
      .mockReturnValueOnce("uuid-stable-2")
      .mockReturnValueOnce("uuid-stable-3");

    await using screen = await render(
      <InterjectBar
        environmentId={ENVIRONMENT_ID}
        runId="run-verdict-1"
        runStatus="running"
        seats={[
          { seatId: "moderator", label: "主编", isModerator: true },
          { seatId: "reviewer", label: "审查官" },
          { seatId: "ideator", label: "点子王" },
        ]}
        issues={[
          { id: "I1", title: "标签数量上限" },
          { id: "I2", title: "持久化方式" },
        ]}
        onSignal={onSignal}
        generateMessageId={generateMessageId}
      />,
    );

    const seatSelect = screen.container.querySelector(
      "[data-prd-interject-seat]",
    ) as HTMLSelectElement;
    const issueSelect = screen.container.querySelector(
      "[data-prd-interject-issue]",
    ) as HTMLSelectElement;

    await userEvent.selectOptions(seatSelect, "reviewer");
    await userEvent.selectOptions(issueSelect, "I1");
    await userEvent.click(
      screen.container.querySelector('[data-prd-interject-quick="devil_advocate"]')!,
    );

    const textarea = screen.container.querySelector(
      "textarea[data-prd-interject-input]",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe(QUICK_INTERJECT_PROMPTS[0]!.prompt);

    await userEvent.click(screen.container.querySelector("[data-prd-interject-send]")!);
    await expect
      .element(screen.container.querySelector("[data-prd-interject-error]") as HTMLElement)
      .toBeVisible();
    expect(capturedInputs[0]).toEqual({
      runId: "run-verdict-1",
      messageId: "uuid-stable-1",
      value: {
        text: QUICK_INTERJECT_PROMPTS[0]!.prompt,
        kind: "devil_advocate",
        messageId: "uuid-stable-1",
        targetSeat: "reviewer",
        issueId: "I1",
      },
    });

    await userEvent.click(screen.container.querySelector("[data-prd-interject-retry]")!);
    expect(capturedInputs).toHaveLength(2);
    expect(capturedInputs[1]?.messageId).toBe("uuid-stable-1");
    await expect
      .element(
        screen.container.querySelector('[data-prd-interject-receipt="buffered"]') as HTMLElement,
      )
      .toBeVisible();

    await userEvent.click(
      screen.container.querySelector('[data-prd-interject-quick="cross_domain"]')!,
    );
    expect(textarea.value).toBe(QUICK_INTERJECT_PROMPTS[1]!.prompt);
    await userEvent.click(screen.container.querySelector("[data-prd-interject-send]")!);
    await expect
      .element(
        screen.container.querySelector('[data-prd-interject-receipt="delivered"]') as HTMLElement,
      )
      .toBeVisible();
    expect(capturedInputs[2]?.messageId).toBe("uuid-stable-2");

    await userEvent.click(
      screen.container.querySelector('[data-prd-interject-quick="root_cause"]')!,
    );
    expect(textarea.value).toBe(QUICK_INTERJECT_PROMPTS[2]!.prompt);
    await userEvent.click(screen.container.querySelector("[data-prd-interject-send]")!);
    await expect
      .element(
        screen.container.querySelector(
          '[data-prd-interject-receipt="already_delivered"]',
        ) as HTMLElement,
      )
      .toBeVisible();
    expect(capturedInputs[3]?.messageId).toBe("uuid-stable-3");

    const barRoot = document.querySelector("[data-prd-interject-bar]") as HTMLElement;
    for (const el of [barRoot, ...barRoot.querySelectorAll("*")]) {
      expect(window.getComputedStyle(el).animationIterationCount).not.toBe("infinite");
    }

    await screen.rerender(
      <InterjectBar
        environmentId={ENVIRONMENT_ID}
        runId="run-verdict-1"
        runStatus="running"
        canSignal={false}
        seats={[{ seatId: "reviewer", label: "审查官" }]}
        issues={[{ id: "I1", title: "标签数量上限" }]}
        onSignal={onSignal}
      />,
    );
    expect(
      screen.container.querySelector('[data-prd-interject-disabled-reason="no_permission"]'),
    ).not.toBeNull();
    expect(
      (screen.container.querySelector("[data-prd-interject-send]") as HTMLButtonElement).disabled,
    ).toBe(true);

    await screen.rerender(
      <InterjectBar
        environmentId={ENVIRONMENT_ID}
        runId="run-verdict-1"
        runStatus="completed"
        runEndedAt="2026-12-06T10:20:00.000Z"
        canSignal
        seats={[{ seatId: "reviewer", label: "审查官" }]}
        issues={[{ id: "I1", title: "标签数量上限" }]}
        onSignal={onSignal}
      />,
    );
    expect(
      screen.container.querySelector('[data-prd-interject-disabled-reason="run_ended"]'),
    ).not.toBeNull();
    expect(
      (screen.container.querySelector("textarea[data-prd-interject-input]") as HTMLTextAreaElement)
        .disabled,
    ).toBe(true);
  });

  it("reports validation error codes clearly via verdictCodec helpers", () => {
    const result = validateAndEncodeVerdictDrafts({
      openIssueIds: ["I1", "I2"],
      validSeatIds: ["reviewer", "ideator"],
      drafts: {
        I1: { resolution: "adopt_seat", adoptedSeat: "unknown-seat" },
        I2: { resolution: "merge", mergedNote: "   " },
      },
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors).toHaveLength(2);
      expect(result.errorsByIssueId.I1?.code).toBe("unknown_adopted_seat");
      expect(result.errorsByIssueId.I2?.code).toBe("missing_merged_note");
    }

    expect(formatVerdictErrorCode("invalid_json")).toContain("JSON");
    expect(decodeVerdictReason(`${PRD_VERDICT_V1_PREFIX}{bad`).kind).toBe("invalid_structured");
  });
});
