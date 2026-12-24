import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { WorkflowQuestion, WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { render } from "../../../../test/render";
import {
  chunkJsonForView,
  PRD_DISCUSSION_WORKFLOW_NAME,
  WORKFLOW_RESULT_TRUNCATION_CHARS,
  type DebateRoundViewPayload,
  type DiscoveryViewPayload,
  type IssuesViewPayload,
  type ProposalsViewPayload,
} from "../schemas";
import { closeDiscussionShell, openDiscussionShell } from "../store/discussionShellStore";
import { DebateRoomView } from "../views/DebateRoomView";
import { DiscussionShell } from "../views/DiscussionShell";

const ENVIRONMENT_ID = EnvironmentId.make("env-prd-test");

const hoisted = vi.hoisted(() => ({
  liveRequest: { kind: "live" },
  workflowsEnabled: true,
  snapshot: {
    workflows: [] as ReadonlyArray<{
      readonly name: string;
      readonly version: number;
      readonly triggers: ReadonlyArray<string>;
    }>,
    runs: [] as ReadonlyArray<WorkflowRun>,
    questions: [] as ReadonlyArray<WorkflowQuestion>,
  },
  runDetails: {} as Record<string, WorkflowRunDetail>,
  workflowGetRequests: [] as Array<string>,
  threadStates: {} as Record<string, EnvironmentThreadState>,
  threadAtoms: new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState, never>>
  >(),
  canOperate: true,
}));

function getOrCreateThreadAtom(key: string) {
  let atom = hoisted.threadAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState, never>>(
      AsyncResult.success(hoisted.threadStates[key] ?? EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    hoisted.threadAtoms.set(key, atom);
  }
  return atom;
}

function setMockThreadState(threadId: string, state: EnvironmentThreadState) {
  const key = `${ENVIRONMENT_ID}\0${threadId}`;
  hoisted.threadStates[key] = state;
  const existing = hoisted.threadAtoms.get(key);
  if (existing !== undefined) {
    appAtomRegistry.set(existing, AsyncResult.success(state));
  }
}

vi.mock(import("../../../components/workflows/useWorkflowEnvironmentIds"), async (original) => ({
  ...(await original()),
  useWorkflowEnvironmentIds: (() => (hoisted.workflowsEnabled ? [ENVIRONMENT_ID] : [])) as never,
}));

vi.mock(import("../../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId: ENVIRONMENT_ID, label: "Dev Laptop" }],
    connectedCount: 1,
    connectingCount: 0,
  })) as never,
  usePrimaryEnvironmentId: (() => ENVIRONMENT_ID) as never,
}));

vi.mock(import("../../../state/server"), async (original) => {
  const actual = await original();
  const canOperateAtom = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => hoisted.liveRequest) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) => ({
        kind: "run",
        runId: target.input.runId,
      })) as never,
      resumeWorkflowRun: {
        ...actual.serverEnvironment.resumeWorkflowRun,
        permissionAtom: () => canOperateAtom,
      },
      cancelWorkflowRun: {
        ...actual.serverEnvironment.cancelWorkflowRun,
        permissionAtom: () => canOperateAtom,
      },
    },
  };
});

vi.mock(import("../../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const empty = {
      data: null,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: false,
      refresh: vi.fn(),
    };
    if (request === null) return empty;
    if (request === hoisted.liveRequest) {
      return {
        data: hoisted.snapshot,
        dataUpdatedAt: 1,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
        refresh: vi.fn(),
      };
    }
    const req = request as { readonly kind?: string; readonly runId?: string };
    if (req.kind === "run" && req.runId !== undefined) {
      hoisted.workflowGetRequests.push(req.runId);
      const detail = hoisted.runDetails[req.runId] ?? null;
      return {
        data: detail,
        dataUpdatedAt: 1,
        error: null,
        failure: null,
        isPending: detail === null,
        isSuccess: detail !== null,
        refresh: vi.fn(),
      };
    }
    return empty;
  }) as never,
}));

vi.mock(import("../../../state/threads"), async (original) => ({
  ...(await original()),
  environmentThreadStateAtom: ((envId: EnvironmentId, threadId: ThreadId) =>
    getOrCreateThreadAtom(`${envId}\0${threadId}`)) as never,
}));

vi.mock(import("../../../components/workflows/useWorkflowThreadOpen"), async (original) => ({
  ...(await original()),
  useWorkflowThreadOpen: (() => ({ open: "own" as const, label: "Dev Laptop" })) as never,
}));

function makeThreadProjection(
  threadId: string,
  turns: ReadonlyArray<{
    readonly turnId: string;
    readonly usageStatus: "complete" | "partial" | "unavailable";
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly promptDropped?: true;
  }>,
): OrchestrationV2ThreadProjection {
  const now = DateTime.makeUnsafe("2026-12-06T10:00:00.000Z");
  return {
    thread: {
      id: ThreadId.make(threadId),
      environmentId: ENVIRONMENT_ID,
      projectId: "proj-1" as never,
      title: `Thread ${threadId}`,
      modelSelection: {
        provider: "codex",
        model: "gpt-6.2-sol",
      } as never,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      queuedTurns: [],
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      lineage: { parentThreadId: null, origin: "user" } as never,
      forkedFrom: null,
      tags: [],
      subagentsEnabled: true,
    } as never,
    checkpoints: [],
    runs: [],
    attempts: [],
    providerTurns: turns.map((entry, idx) => ({
      id: ProviderTurnId.make(entry.turnId),
      providerThreadId: ProviderThreadId.make(`pt-${threadId}`),
      nodeId: NodeId.make(`node-${idx}`),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: (idx + 1) as never,
      status: "completed",
      startedAt: now,
      completedAt: now,
      ...(entry.promptDropped ? { promptDropped: true as const } : {}),
      turnTokenUsage:
        entry.usageStatus === "complete"
          ? {
              usageScope: "main_agent" as const,
              usageStatus: "complete" as const,
              hasSubagents: false,
              inputTokens: (entry.inputTokens ?? 1000) as never,
              outputTokens: (entry.outputTokens ?? 500) as never,
            }
          : {
              usageScope: "main_agent" as const,
              usageStatus: entry.usageStatus,
              hasSubagents: false,
              ...(entry.inputTokens !== undefined
                ? { inputTokens: entry.inputTokens as never }
                : {}),
              ...(entry.outputTokens !== undefined
                ? { outputTokens: entry.outputTokens as never }
                : {}),
            },
    })),
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    contextTransfers: [],
    compactions: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

function makeThreadState(
  threadId: string,
  turns: Parameters<typeof makeThreadProjection>[1],
  options?: { readonly hasMoreHistory?: boolean },
): EnvironmentThreadState {
  return {
    data: Option.some(makeThreadProjection(threadId, turns)),
    status: "live",
    error: Option.none(),
    history: {
      historyCursor: null,
      hasMoreHistory: options?.hasMoreHistory ?? false,
      loading: false,
      error: null,
      expanded: false,
      latestLocalTurnOrdinal: null,
    },
    sequence: 10,
  };
}

function buildSampleRunDetail(longArgument: string): {
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail;
  readonly question: WorkflowQuestion;
} {
  const startedAt = "2026-12-06T10:00:00.000Z";
  const run: WorkflowRun = {
    runId: "run-prd-1",
    workflow: PRD_DISCUSSION_WORKFLOW_NAME,
    version: 1,
    title: "PRD 讨论：给 t3code 加会话标签功能",
    status: "waiting",
    detail: "等待人工裁决 gate/1",
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt,
    updatedAt: "2026-12-06T10:05:00.000Z",
    endedAt: null,
  };

  const discovery: DiscoveryViewPayload = {
    requirement: "给 t3code 加会话标签功能",
    project: "/tmp/t3-prd-demo",
    interjectChannel: "prd-discussion:interject:run-prd-1",
    startedAtMs: Date.parse(startedAt),
    startedAtIso: startedAt,
    moderator: {
      seatIndex: -1,
      seatId: "moderator",
      role: "editor",
      label: "主编（主持人）",
      duty: "抽取议题与归并立场",
      readOnly: true,
      avatarId: "glasses-purple",
      model: { instanceId: "inst-gpt", model: "gpt-6.2-sol" },
    },
    seats: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "审查官",
        duty: "专挑方案漏洞与反例",
        readOnly: true,
        avatarId: "magnifier-green",
        model: {
          instanceId: "inst-gpt",
          model: "gpt-6.2-sol",
          options: [{ id: "effort", value: "high" }],
        },
      },
      {
        seatIndex: 1,
        seatId: "ideator",
        role: "ideator",
        label: "点子王",
        duty: "跨领域类比破局",
        readOnly: true,
        avatarId: "bulb-yellow",
        model: {
          instanceId: "inst-gemini",
          model: "gemini-4-neon",
          options: [{ id: "ultracode", value: true }],
        },
      },
    ],
    discovery: {
      summary: "当前会话仅支持置顶和归档，缺少多维语义标签。",
      background: "用户需要在百余条历史线程中快速回溯。",
      constraints: ["0 DB 迁移", "远程客户端兼容"],
      codeAnchors: [
        { path: "packages/contracts/src/threadTags.ts", lines: "1-40", summary: "标签契约" },
      ],
      unknowns: ["移动端标签筛选交互"],
      rootCauseAnalysis: "用户真正缺少的是按项目与任务维度回溯会话的轻量索引，而非重型文件夹。",
    },
    threadId: "thread-mod-1",
  };

  const proposals: ProposalsViewPayload = {
    proposals: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "审查官",
        threadId: "thread-rev-1",
        proposal: {
          title: "强约束标签方案",
          stanceSummary: "限制每会话最多 5 个标签，防侧栏膨胀",
          architecture: "StoredThreadTags 存放在 thread metadata，严格长度校验。",
          keyDecisions: [],
          risksAndMitigations: [],
          openQuestions: [],
          fullText: "StoredThreadTags 存放在 thread metadata，严格长度校验并限制单线程 5 个。",
        },
      },
      {
        seatIndex: 1,
        seatId: "ideator",
        role: "ideator",
        label: "点子王",
        threadId: "thread-idea-1",
        proposal: {
          title: "智能标签与颜色分组",
          stanceSummary: "支持 AI 自动建议标签 + 一键筛选",
          architecture: "按主题与时间双维聚合标签，支持快捷键切换。",
          keyDecisions: [],
          risksAndMitigations: [],
          openQuestions: [],
          crossDomainAnalogy: "类似 Linear Labels + Gmail Categories。",
          fullText: "按主题与时间双维聚合标签，支持快捷键切换。",
        },
      },
    ],
  };

  const issuesList: IssuesViewPayload["issues"] = [
    {
      id: "I1",
      title: "标签数量上限与侧栏密度",
      description: "是否限制每个线程的标签个数",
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
          stance: "反对硬限制",
          verbatim: "未逐字引用的改写内容",
          verbatimVerified: false,
          verbatimCharLength: 11,
          verbatimFailureReason: "not_found_in_source",
        },
      ],
    },
    {
      id: "I2",
      title: "长发言分块防截断协议",
      description: "超 8,000 字符结构化产出回读方式",
      coupled: true,
      coupledReason: "同时涉及服务端截断与前端重组",
      status: "consensus",
      positions: [
        {
          seatId: "reviewer",
          stance: "支持分块索引",
          verbatim: "StoredThreadTags 存放在 thread metadata",
          verbatimVerified: true,
          verbatimCharLength: 33,
        },
        {
          seatId: "ideator",
          stance: "支持分块索引",
          verbatim: "按主题与时间双维聚合标签",
          verbatimVerified: true,
          verbatimCharLength: 13,
        },
      ],
    },
  ];

  const issues: IssuesViewPayload = {
    issues: issuesList,
    consensus: [issuesList[1]!],
    stillOpen: [issuesList[0]!],
    independentConvergence: [
      {
        topic: "统一存储于现成 Projection",
        summary: "双方均认为无需新建 SQLite 表",
        seatIds: ["reviewer", "ideator"],
        sourceQuotes: [],
        verified: true,
      },
    ],
    moderatorNote: "首轮议题抽取完成",
    threadId: "thread-mod-1",
  };

  const round1: DebateRoundViewPayload = {
    round: 1,
    devilAdvocate: null,
    appliedInterjections: [],
    turns: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "审查官",
        threadId: "thread-rev-1",
        modelSwitched: false,
        turn: {
          round: 1,
          stanceSummary: "坚持标签上限与长度校验",
          changedMind: false,
          remarks: [
            {
              issueId: "I1",
              action: "rebut",
              stance: "反对无上限标签，必须限 5 个",
              changedMind: false,
              targetSeatId: "ideator",
              targetQuote: "支持 AI 自动建议标签",
              argument: "如果不设上限，侧栏行高会在 3 行标签后彻底失控，必须保留硬上限。",
              evidence: ["apps/web/src/components/Sidebar.tsx:112"],
            },
          ],
        },
      },
      {
        seatIndex: 1,
        seatId: "ideator",
        role: "ideator",
        label: "点子王",
        threadId: "thread-idea-1",
        modelSwitched: false,
        turn: {
          round: 1,
          stanceSummary: "提出折叠更多标签的折中方案",
          changedMind: false,
          remarks: [
            {
              issueId: "I2",
              action: "evidence",
              stance: "同意分块协议并补充端到端证据",
              changedMind: false,
              argument: "同意采用 <=6,500 字符分块索引，防止 WorkflowStore 截断。",
            },
          ],
        },
      },
    ],
    merge: {
      round: 1,
      roundSummary: "I2 已达成共识，I1 仍有分歧",
      anyStanceChanged: false,
      consensus: [issues.issues[1]!],
      stillOpen: [issues.issues[0]!],
      independentConvergence: issues.independentConvergence,
      moderatorNote: "第 1 轮归并完成，I1 进入第 2 轮",
      threadId: "thread-mod-1",
    },
  };

  const round2: DebateRoundViewPayload = {
    round: 2,
    devilAdvocate: {
      seatIndex: 0,
      seatId: "reviewer",
      issueIds: ["I1"],
    },
    appliedInterjections: [],
    turns: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "审查官",
        threadId: "thread-rev-1",
        modelSwitched: false,
        turn: {
          round: 2,
          stanceSummary: "魔鬼代言人角度给出超长反驳论证",
          changedMind: false,
          devilAdvocateMode: true,
          remarks: [
            {
              issueId: "I1",
              action: "rebut",
              stance: "反对任何折叠隐藏",
              changedMind: false,
              targetSeatId: "ideator",
              targetQuote: "同意采用 <=6,500 字符分块索引",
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
        threadId: "thread-idea-2",
        modelSwitched: true,
        turn: {
          round: 2,
          stanceSummary: "被审查官反例说服，改为支持 5 标签上限",
          changedMind: true,
          remarks: [
            {
              issueId: "I1",
              action: "concede",
              stance: "同意保留 5 个上限并仅展示前 2 个",
              changedMind: true,
              previousStance: "反对硬限制",
              targetSeatId: "reviewer",
              targetQuote: "侧栏行高会在 3 行标签后彻底失控",
              argument: "接受审查官对侧栏排版的论证，改为最多 5 个标签 + 最多显示 2 枚。",
            },
          ],
        },
      },
    ],
    merge: {
      round: 2,
      roundSummary: "点子王在 I1 让步并改变主意",
      anyStanceChanged: true,
      consensus: [issues.issues[1]!],
      stillOpen: [issues.issues[0]!],
      independentConvergence: issues.independentConvergence,
      moderatorNote: "第 2 轮已收敛至最后 1 条，提交闸门裁决",
      threadId: "thread-mod-1",
    },
  };

  const discoveryChunks = chunkJsonForView("discovery", discovery, ["thread-mod-1"]);
  const proposalChunks = chunkJsonForView("proposals", proposals, [
    "thread-rev-1",
    "thread-idea-1",
  ]);
  const issueChunks = chunkJsonForView("issues", issues, [
    "thread-mod-1",
    "thread-rev-1",
    "thread-idea-1",
  ]);
  const round1Chunks = chunkJsonForView("debate/1", round1, [
    "thread-mod-1",
    "thread-rev-1",
    "thread-idea-1",
  ]);
  const round2Chunks = chunkJsonForView("debate/2", round2, [
    "thread-mod-1",
    "thread-rev-1",
    "thread-idea-2",
  ]);

  const toStep = (chunk: { readonly stage: string; readonly chunkIndex: number }) => ({
    name: `view/${chunk.stage}/chunk/${chunk.chunkIndex}`,
    kind: "step" as const,
    status: "completed" as const,
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: chunk,
    said: null,
    startedAt,
    endedAt: startedAt,
  });

  const detail: WorkflowRunDetail = {
    run,
    steps: [
      ...discoveryChunks.map(toStep),
      ...proposalChunks.map(toStep),
      ...issueChunks.map(toStep),
      ...round1Chunks.map(toStep),
      ...round2Chunks.toReversed().map(toStep),
    ],
    references: [
      {
        kind: "thread",
        key: "thread-rev-1",
        address: { threadId: "thread-rev-1" },
        title: "审查官会话",
        url: null,
        state: "open",
        steps: ["debate/1/seat/0", "debate/2/seat/0"],
        origin: "step",
      },
      {
        kind: "thread",
        key: "thread-mod-1",
        address: { threadId: "thread-mod-1" },
        title: "主持人会话",
        url: null,
        state: "open",
        steps: ["discovery", "issues", "debate/1/merge", "debate/2/merge"],
        origin: "step",
      },
    ],
  };

  const question: WorkflowQuestion = {
    runId: run.runId,
    name: "gate/1",
    request: { title: "是否按第 2 轮结论拍板？", choices: ["approved", "debate_more", "rejected"] },
    askedAt: "2026-12-06T10:05:00.000Z",
    thread: { threadId: "thread-mod-1", environmentId: null },
  };

  return { run, detail, question };
}

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(width, height) };
}

function acquireCleanTestEnv(): Disposable {
  closeDiscussionShell();
  hoisted.workflowsEnabled = true;
  hoisted.snapshot = { workflows: [], runs: [], questions: [] };
  hoisted.runDetails = {};
  hoisted.workflowGetRequests = [];
  hoisted.threadStates = {};
  hoisted.threadAtoms.clear();
  return {
    [Symbol.dispose]: () => {
      closeDiscussionShell();
    },
  };
}

describe("DebateStream & DebateRoomView", () => {
  it("fetches workflows.get only when DiscussionShell is open and reassembles >8,000-char chunks", async () => {
    using _env = acquireCleanTestEnv();
    await using _ = await desktop();
    const longArgument = `START_ANCHOR_9K ${"长发言分块无损重组验证内容🚀".repeat(520)} MIDDLE_ANCHOR_9K ${"结尾分段细节验证✨".repeat(250)} END_ANCHOR_9K`;
    expect(longArgument.length).toBeGreaterThan(WORKFLOW_RESULT_TRUNCATION_CHARS);

    const { run, detail, question } = buildSampleRunDetail(longArgument);
    hoisted.snapshot = {
      workflows: [{ name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] }],
      runs: [run],
      questions: [question],
    };
    hoisted.runDetails[run.runId] = detail;

    setMockThreadState(
      "thread-mod-1",
      makeThreadState("thread-mod-1", [
        { turnId: "t-mod-1", usageStatus: "complete", inputTokens: 2000, outputTokens: 500 },
      ]),
    );
    setMockThreadState(
      "thread-rev-1",
      makeThreadState("thread-rev-1", [
        { turnId: "t-rev-1", usageStatus: "complete", inputTokens: 3000, outputTokens: 1000 },
        { turnId: "t-rev-1", usageStatus: "complete", inputTokens: 3000, outputTokens: 1000 },
      ]),
    );
    setMockThreadState(
      "thread-idea-1",
      makeThreadState("thread-idea-1", [
        { turnId: "t-idea-1", usageStatus: "complete", inputTokens: 1500, outputTokens: 500 },
      ]),
    );
    setMockThreadState(
      "thread-idea-2",
      makeThreadState("thread-idea-2", [
        { turnId: "t-idea-2", usageStatus: "complete", inputTokens: 1000, outputTokens: 500 },
      ]),
    );

    const fakeRouter = { navigate: vi.fn() } as never;
    await using screen = await render(<DiscussionShell router={fakeRouter} />);

    expect(hoisted.workflowGetRequests).toEqual([]);

    openDiscussionShell({ tab: "debate", environmentId: ENVIRONMENT_ID, runId: run.runId });

    await expect.element(screen.getByText("给 t3code 加会话标签功能")).toBeVisible();
    expect(hoisted.workflowGetRequests).toContain(run.runId);

    const tokenBadge = document.querySelector("[data-prd-token-summary]");
    expect(tokenBadge?.getAttribute("data-prd-token-summary")).toBe("complete");
    expect(tokenBadge?.textContent).toContain("10.0k tok");

    const bodies = Array.from(document.querySelectorAll("[data-prd-message-body]"));
    const longBody = bodies.find((el) => el.textContent?.includes("START_ANCHOR_9K"));
    expect(longBody?.textContent).toContain("MIDDLE_ANCHOR_9K");
    expect(longBody?.textContent).toContain("END_ANCHOR_9K");
    expect(longBody?.textContent?.length).toBe(longArgument.length);

    const roomRoot = document.querySelector("[data-prd-debate-room]");
    expect(roomRoot).not.toBeNull();
    const allElements = [roomRoot!, ...roomRoot!.querySelectorAll("*")];
    for (const el of allElements) {
      const style = window.getComputedStyle(el);
      expect(style.animationIterationCount).not.toBe("infinite");
    }
  });

  it("renders nameplates, quote jumps, changedMind, devil's advocate border, issue filters, and Open Thread", async () => {
    using _env = acquireCleanTestEnv();
    await using _ = await desktop();
    const { run, detail, question } = buildSampleRunDetail("第 2 轮强反对者视角详细质询意见。");
    hoisted.runDetails[run.runId] = detail;

    setMockThreadState(
      "thread-mod-1",
      makeThreadState("thread-mod-1", [
        { turnId: "t-mod-1", usageStatus: "complete", inputTokens: 1200, outputTokens: 300 },
      ]),
    );
    setMockThreadState(
      "thread-rev-1",
      makeThreadState("thread-rev-1", [
        { turnId: "t-rev-1", usageStatus: "complete", inputTokens: 2000, outputTokens: 500 },
      ]),
    );
    setMockThreadState(
      "thread-idea-1",
      makeThreadState(
        "thread-idea-1",
        [{ turnId: "t-idea-1", usageStatus: "partial", inputTokens: 400 }],
        {
          hasMoreHistory: true,
        },
      ),
    );

    const onOpenThread = vi.fn();
    const onGoToVerdict = vi.fn();

    await using screen = await render(
      <DebateRoomView
        environmentId={ENVIRONMENT_ID}
        run={run}
        runs={[run]}
        openQuestions={[question]}
        active
        onGoToVerdict={onGoToVerdict}
        onOpenThread={onOpenThread}
      />,
    );

    const tokenBadge = document.querySelector("[data-prd-token-summary]");
    expect(tokenBadge?.getAttribute("data-prd-token-summary")).toBe("partial");
    expect(tokenBadge?.textContent).toContain("Partial");

    expect(document.querySelectorAll("[data-prd-mascot]").length).toBeGreaterThanOrEqual(4);
    const nameplates = Array.from(document.querySelectorAll("[data-prd-nameplate]")).map(
      (el) => el.textContent ?? "",
    );
    expect(nameplates.some((text) => text.includes("审查官") && text.includes("gpt-6.2-sol"))).toBe(
      true,
    );
    expect(
      nameplates.some((text) => text.includes("点子王") && text.includes("gemini-4-neon")),
    ).toBe(true);

    expect(document.querySelectorAll('[data-devil-advocate="true"]').length).toBeGreaterThanOrEqual(
      1,
    );
    expect(document.querySelectorAll('[data-changed-mind="true"]').length).toBeGreaterThanOrEqual(
      1,
    );
    expect(document.querySelector("[data-prd-changed-mind-callout]")?.textContent).toContain(
      "反对硬限制",
    );
    expect(document.querySelector("[data-prd-round-divider='0']")).not.toBeNull();
    expect(document.querySelector("[data-prd-round-divider='1']")).not.toBeNull();
    expect(document.querySelector("[data-prd-round-divider='2']")).not.toBeNull();
    expect(document.querySelector("[data-prd-verbatim-unverified='true']")).not.toBeNull();

    const quoteBtn = document.querySelector<HTMLButtonElement>("[data-prd-quote-jump]");
    expect(quoteBtn).not.toBeNull();
    const jumpTargetId = quoteBtn!.getAttribute("data-prd-quote-jump");
    expect(jumpTargetId).toBeTruthy();
    await userEvent.click(quoteBtn!);
    await expect
      .element(document.getElementById(jumpTargetId!) as HTMLElement)
      .toHaveAttribute("data-jump-highlighted", "true");

    await userEvent.click(screen.container.querySelector('[data-prd-issue-item="I2"]')!);
    await expect
      .element(document.querySelector("[data-prd-active-issue-banner]") as HTMLElement)
      .toBeVisible();
    expect(document.querySelectorAll("[data-prd-message-id]").length).toBe(1);

    await screen.getByRole("button", { name: "Show all" }).first().click();
    expect(document.querySelectorAll("[data-prd-message-id]").length).toBeGreaterThan(2);

    await userEvent.click(screen.container.querySelector("[data-prd-filter-changed-mind]")!);
    expect(document.querySelectorAll("[data-prd-message-id]").length).toBe(1);
    await userEvent.click(screen.container.querySelector("[data-prd-filter-changed-mind]")!);

    await userEvent.click(screen.container.querySelector('[data-prd-open-thread="reviewer"]')!);
    expect(onOpenThread).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-rev-1"),
    });

    await userEvent.click(screen.container.querySelector("[data-prd-go-to-verdict]")!);
    expect(onGoToVerdict).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-prd-interject-bar]")).not.toBeNull();
  });

  it("reports unavailable tokens honestly when all thread usage data is missing or unavailable", async () => {
    using _env = acquireCleanTestEnv();
    await using _ = await desktop();
    const { run, detail } = buildSampleRunDetail("无 Token 场景测试内容");
    hoisted.runDetails[run.runId] = detail;

    setMockThreadState(
      "thread-mod-1",
      makeThreadState("thread-mod-1", [{ turnId: "t-mod-u", usageStatus: "unavailable" }]),
    );
    setMockThreadState(
      "thread-rev-1",
      makeThreadState("thread-rev-1", [{ turnId: "t-rev-u", usageStatus: "unavailable" }]),
    );

    await using screen = await render(
      <DebateRoomView environmentId={ENVIRONMENT_ID} run={run} active />,
    );

    const tokenBadge = document.querySelector("[data-prd-token-summary]");
    expect(tokenBadge?.getAttribute("data-prd-token-summary")).toBe("unavailable");
    await expect.element(screen.getByText("Tokens unavailable")).toBeVisible();
  });
});
