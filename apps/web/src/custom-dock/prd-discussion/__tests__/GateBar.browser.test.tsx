import { RegistryContext } from "@effect/atom-react";
import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowDefinitionFiles,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
} from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { render } from "../../../../test/render";
import { panelDefinition } from "../panel/PrdDiscussionDockPanel";
import {
  chunkJsonForView,
  PRD_DISCUSSION_WORKFLOW_NAME,
  type DebateRoundViewPayload,
  type DiscoveryViewPayload,
  type GateQuestionData,
  type ProposalsViewPayload,
} from "../schemas";
import { closeDiscussionShell, discussionShellStore } from "../store/discussionShellStore";
import { DiscussionShell } from "../views/DiscussionShell";
import { GateBar } from "../views/GateBar";
import { WorkflowInstallerCard } from "../views/WorkflowInstallerCard";
import {
  PRD_DISCUSSION_WORKFLOW_FILENAME,
  PRD_DISCUSSION_WORKFLOW_SOURCE,
} from "../workflow/bundledWorkflow";

const ENVIRONMENT_ID = EnvironmentId.make("env-prd-p1-3");

const hoisted = vi.hoisted(() => ({
  liveRequest: { kind: "live" },
  workflowsEnabled: true,
  canReadFs: true,
  canOperateTerminal: true,
  canOperateOrch: true,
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
  definitionFiles: {
    directory: "/tmp/t3-prd-dev/workflows",
    single: false,
    files: [],
    problems: [],
    revision: 1,
    problem: null,
  } as WorkflowDefinitionFiles,
  definitionReads: 0,
  answerCalls: [] as Array<{
    readonly runId: string;
    readonly name: string;
    readonly choice: string;
    readonly reason?: string;
  }>,
  saveCalls: [] as Array<{ readonly name: string; readonly source: string }>,
  nextAnswerReply: null as (() => Promise<AsyncResult.AsyncResult<void, unknown>>) | null,
  nextSaveReply: null as
    | ((input: { readonly name: string; readonly source: string }) => Promise<
        AsyncResult.AsyncResult<
          {
            readonly changed: boolean;
            readonly problems: ReadonlyArray<{
              readonly message: string;
              readonly line?: number;
            }>;
          },
          unknown
        >
      >)
    | null,
}));

const definitionTick = Atom.make(0);
const definitionAtom = Atom.make((get) => {
  get(definitionTick);
  hoisted.definitionReads += 1;
  return AsyncResult.success(hoisted.definitionFiles);
});

const canAnswerAtom = Atom.make(true);
const canSaveAtom = Atom.make(true);
const canResumeAtom = Atom.make(true);
const canCancelAtom = Atom.make(true);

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

vi.mock(import("../../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_envId: EnvironmentId | null, scope: string) => {
    if (scope === AuthFilesystemReadScope) return hoisted.canReadFs;
    if (scope === AuthTerminalOperateScope) return hoisted.canOperateTerminal;
    return true;
  }) as never,
}));

vi.mock(import("../../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => hoisted.liveRequest) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) => ({
        kind: "run",
        runId: target.input.runId,
      })) as never,
      workflowDefinition: (() => definitionAtom) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => canAnswerAtom,
      },
      saveWorkflowDefinition: {
        ...actual.serverEnvironment.saveWorkflowDefinition,
        permissionAtom: () => canSaveAtom,
      },
      resumeWorkflowRun: {
        ...actual.serverEnvironment.resumeWorkflowRun,
        permissionAtom: () => canResumeAtom,
      },
      cancelWorkflowRun: {
        ...actual.serverEnvironment.cancelWorkflowRun,
        permissionAtom: () => canCancelAtom,
      },
    },
  };
});

vi.mock(import("../../../state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((request: unknown) => {
      const real = actual.useEnvironmentQuery(
        request !== null && Atom.isAtom(request) ? (request as never) : null,
      );
      if (request === null || Atom.isAtom(request)) {
        return real;
      }
      const empty = {
        data: null,
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: false,
        refresh: vi.fn(),
      };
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
  };
});

vi.mock(import("../../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown) => async (arg: { readonly input: unknown }) => {
    const input = arg.input as Record<string, unknown>;
    if ("choice" in input) {
      const answerInput = input as {
        readonly runId: string;
        readonly name: string;
        readonly choice: string;
        readonly reason?: string;
      };
      hoisted.answerCalls.push(answerInput);
      if (hoisted.nextAnswerReply !== null) {
        return await hoisted.nextAnswerReply();
      }
      return AsyncResult.success(undefined);
    }

    const saveInput = input as { readonly name: string; readonly source: string };
    hoisted.saveCalls.push(saveInput);
    if (hoisted.nextSaveReply !== null) {
      return await hoisted.nextSaveReply(saveInput);
    }
    hoisted.definitionFiles = {
      ...hoisted.definitionFiles,
      revision: hoisted.definitionFiles.revision + 1,
      problems: [],
      files: [
        {
          name: saveInput.name,
          source: saveInput.source,
          workflows: ["prd-discussion@1", "prd-discussion@2"],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    return AsyncResult.success({ changed: true, problems: [] });
  }) as never,
}));

function renderWithRegistry(ui: Parameters<typeof render>[0]) {
  return render(<RegistryContext.Provider value={appAtomRegistry}>{ui}</RegistryContext.Provider>);
}

function resetTestEnv(): Disposable {
  closeDiscussionShell();
  hoisted.workflowsEnabled = true;
  hoisted.canReadFs = true;
  hoisted.canOperateTerminal = true;
  hoisted.canOperateOrch = true;
  appAtomRegistry.set(canAnswerAtom, true);
  appAtomRegistry.set(canSaveAtom, true);
  hoisted.snapshot = { workflows: [], runs: [], questions: [] };
  hoisted.runDetails = {};
  hoisted.definitionFiles = {
    directory: "/tmp/t3-prd-dev/workflows",
    single: false,
    files: [],
    problems: [],
    revision: 1,
    problem: null,
  };
  hoisted.definitionReads = 0;
  hoisted.answerCalls = [];
  hoisted.saveCalls = [];
  hoisted.nextAnswerReply = null;
  hoisted.nextSaveReply = null;
  appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
  return {
    [Symbol.dispose]: () => {
      closeDiscussionShell();
    },
  };
}

function buildGateFixture(remainingExtraRounds: number): {
  readonly run: WorkflowRun;
  readonly detail: WorkflowRunDetail;
  readonly question: WorkflowQuestion;
  readonly gateData: GateQuestionData;
} {
  const gateData: GateQuestionData = {
    gateEpoch: remainingExtraRounds > 0 ? 1 : 3,
    roundsRun: 2,
    maxExtraRounds: 2,
    remainingExtraRounds,
    stopReason: "round_limit",
    interjectChannel: "prd-discussion:interject:run-gate-1",
    consensusCount: 1,
    stillOpenCount: 2,
    stillOpenSummary: [
      { id: "I1", title: "是否启用自动标签", coupled: false },
      { id: "I2", title: "标签存储上限", coupled: true },
    ],
    budget: null,
    pendingInterjections: [],
  };

  const choices = [
    { value: "approved", description: "通过" },
    ...(remainingExtraRounds > 0
      ? [{ value: "debate_more", description: `再辩一轮（剩余 ${remainingExtraRounds} 轮）` }]
      : []),
    { value: "rejected", description: "否决" },
  ];

  const question: WorkflowQuestion = {
    runId: "run-gate-1",
    name: `gate/${gateData.gateEpoch}`,
    kind: "gate",
    askedAt: "2026-12-06T10:05:00.000Z",
    thread: null,
    request: {
      title: `PRD 讨论裁决（第 ${gateData.gateEpoch} 次闸门）`,
      choices,
      data: gateData,
    } as unknown as WorkflowQuestion["request"],
  };

  const run: WorkflowRun = {
    runId: "run-gate-1",
    workflow: PRD_DISCUSSION_WORKFLOW_NAME,
    version: 1,
    title: "PRD 讨论：会话标签",
    status: "waiting",
    detail: "等待裁决",
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:05:00.000Z",
    endedAt: null,
  };

  const discovery: DiscoveryViewPayload = {
    requirement: "给 t3code 加会话标签功能",
    project: "/tmp/project",
    interjectChannel: "prd-discussion:interject:run-gate-1",
    startedAtMs: Date.parse("2026-12-06T10:00:00.000Z"),
    startedAtIso: "2026-12-06T10:00:00.000Z",
    moderator: {
      seatIndex: -1,
      seatId: "moderator",
      role: "editor",
      label: "主编",
      duty: "主持",
      readOnly: true,
      avatarId: "glasses-purple",
    },
    seats: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "审查官",
        duty: "审查",
        readOnly: true,
        avatarId: "magnifier-green",
      },
      {
        seatIndex: 1,
        seatId: "ideator",
        role: "ideator",
        label: "点子王",
        duty: "提案",
        readOnly: true,
        avatarId: "bulb-yellow",
      },
    ],
    discovery: {
      summary: "当前尚未支持会话标签",
      background: "仅支持工作区",
      constraints: [],
      codeAnchors: [],
      unknowns: [],
    },
    threadId: "thread-mod",
  };

  const proposals: ProposalsViewPayload = {
    proposals: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "审查官",
        threadId: "thread-rev",
        proposal: {
          title: "保守方案",
          stanceSummary: "FIRST_REMARK_R0",
          architecture: "FIRST_REMARK_R0_BODY",
          keyDecisions: [],
          risksAndMitigations: [],
          openQuestions: [],
          fullText: "FIRST_REMARK_R0_BODY",
        },
      },
      {
        seatIndex: 1,
        seatId: "ideator",
        role: "ideator",
        label: "点子王",
        threadId: "thread-idea",
        proposal: {
          title: "创新方案",
          stanceSummary: "SECOND_REMARK_R0",
          architecture: "SECOND_REMARK_R0_BODY",
          keyDecisions: [],
          risksAndMitigations: [],
          openQuestions: [],
          fullText: "SECOND_REMARK_R0_BODY",
        },
      },
    ],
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
        threadId: "thread-rev",
        modelSwitched: false,
        turn: {
          round: 1,
          stanceSummary: "第 1 轮反驳",
          changedMind: false,
          remarks: [
            {
              issueId: "I1",
              action: "rebut",
              stance: "反对自动打标",
              changedMind: false,
              argument: "LATEST_REMARK_1",
            },
            {
              issueId: "I2",
              action: "evidence",
              stance: "补充证据",
              changedMind: false,
              argument: "LATEST_REMARK_2",
            },
          ],
        },
      },
      {
        seatIndex: 1,
        seatId: "ideator",
        role: "ideator",
        label: "点子王",
        threadId: "thread-idea",
        modelSwitched: false,
        turn: {
          round: 1,
          stanceSummary: "第 1 轮让步",
          changedMind: true,
          remarks: [
            {
              issueId: "I1",
              action: "concede",
              stance: "同意默认关闭",
              changedMind: true,
              previousStance: "默认开启",
              argument: "LATEST_REMARK_3",
            },
          ],
        },
      },
    ],
    merge: {
      round: 1,
      roundSummary: "收拢 1 项共识",
      anyStanceChanged: true,
      consensus: [
        {
          id: "I0",
          title: "手工标签可编辑",
          description: "支持增删改",
          coupled: false,
          status: "consensus",
          positions: [],
        },
      ],
      stillOpen: [
        {
          id: "I1",
          title: "是否启用自动标签",
          description: "自动建议边界",
          coupled: false,
          status: "open",
          positions: [],
        },
        {
          id: "I2",
          title: "标签存储上限",
          description: "每线程最多标签数",
          coupled: true,
          status: "open",
          positions: [],
        },
      ],
      independentConvergence: [],
      moderatorNote: null,
      threadId: "thread-mod",
    },
  };

  const makeSteps = (stage: string, data: unknown) =>
    chunkJsonForView(stage, data, []).map((chunk) => ({
      name: `view/${stage}/chunk/${chunk.chunkIndex}`,
      kind: "step" as const,
      status: "completed" as const,
      attempts: 1,
      detail: null,
      threadId: null,
      environmentId: null,
      result: chunk,
      said: null,
      startedAt: "2026-12-06T10:00:00.000Z",
      endedAt: "2026-12-06T10:01:00.000Z",
    }));

  const detail: WorkflowRunDetail = {
    run,
    steps: [
      ...makeSteps("discovery", discovery),
      ...makeSteps("proposals", proposals),
      ...makeSteps("debate/1", round1),
    ],
    references: [],
    questions: [question],
  };

  return { run, detail, question, gateData };
}

describe("P1-3 GateBar, PrdDiscussionDockPanel & WorkflowInstaller", () => {
  it("submits workflows.answer with reason, blocks re-entrancy while inflight, echoes errors, and enforces remainingExtraRounds", async () => {
    using _env = resetTestEnv();
    const { question, gateData } = buildGateFixture(2);

    let resolveInflight: ((val: AsyncResult.AsyncResult<void, unknown>) => void) | null = null;
    hoisted.nextAnswerReply = () =>
      new Promise((resolve) => {
        resolveInflight = resolve;
      });

    await using screen = await renderWithRegistry(
      <GateBar environmentId={ENVIRONMENT_ID} question={question} gateData={gateData} />,
    );

    const reasonInput =
      screen.container.querySelector<HTMLTextAreaElement>("[data-prd-gate-reason]")!;
    await userEvent.fill(reasonInput, "需要补充延迟与并发指标");

    const debateMoreBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-prd-gate-choice="debate_more"]',
    )!;
    const approveBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-prd-gate-choice="approved"]',
    )!;
    const rejectBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-prd-gate-choice="rejected"]',
    )!;

    expect(debateMoreBtn.textContent).toContain("2 left");
    await userEvent.click(debateMoreBtn);

    expect(hoisted.answerCalls).toHaveLength(1);
    expect(hoisted.answerCalls[0]).toEqual({
      runId: "run-gate-1",
      name: "gate/1",
      choice: "debate_more",
      reason: "需要补充延迟与并发指标",
    });

    expect(debateMoreBtn.disabled).toBe(true);
    expect(approveBtn.disabled).toBe(true);
    expect(rejectBtn.disabled).toBe(true);
    expect(reasonInput.disabled).toBe(true);

    resolveInflight!(AsyncResult.failure(Cause.fail({ problem: "Gate answer conflict" })));

    await expect.element(screen.getByText("Gate answer conflict")).toBeVisible();
    expect(hoisted.answerCalls).toHaveLength(1);
    expect(reasonInput.value).toBe("需要补充延迟与并发指标");
    expect(approveBtn.disabled).toBe(false);

    hoisted.nextAnswerReply = null;
    await userEvent.click(approveBtn);
    expect(hoisted.answerCalls).toHaveLength(2);
    expect(hoisted.answerCalls[1]).toEqual({
      runId: "run-gate-1",
      name: "gate/1",
      choice: "approved",
      reason: "需要补充延迟与并发指标",
    });
    await expect
      .element(
        screen.container.querySelector("[data-prd-gate-submitted='approved']") as HTMLElement,
      )
      .toBeVisible();

    const exhausted = buildGateFixture(0);
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <GateBar
          environmentId={ENVIRONMENT_ID}
          question={exhausted.question}
          gateData={exhausted.gateData}
        />
      </RegistryContext.Provider>,
    );
    const exhaustedDebateBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-prd-gate-choice="debate_more"]',
    )!;
    expect(exhaustedDebateBtn.disabled).toBe(true);

    const exhaustedRejectBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-prd-gate-choice="rejected"]',
    )!;
    await userEvent.click(exhaustedRejectBtn);
    expect(hoisted.answerCalls).toHaveLength(3);
    expect(hoisted.answerCalls[2]?.choice).toBe("rejected");
  });

  it("renders PrdDiscussionDockPanel with latest 3 remarks, disputed/pending counts, fullscreen launch, and idle install entry", async () => {
    using _env = resetTestEnv();
    const { run, detail, question } = buildGateFixture(1);
    hoisted.snapshot = {
      workflows: [{ name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] }],
      runs: [run],
      questions: [question],
    };
    hoisted.runDetails[run.runId] = detail;

    const fakeRouter = { navigate: vi.fn() } as never;
    await using screen = await renderWithRegistry(
      <>
        {panelDefinition.renderIdlePanel!()}
        <DiscussionShell router={fakeRouter} />
      </>,
    );

    expect(screen.container.querySelector("[data-prd-dock-disputed-count]")?.textContent).toBe("2");
    expect(screen.container.querySelector("[data-prd-dock-pending-count]")?.textContent).toBe("2");

    const remarkEls = Array.from(screen.container.querySelectorAll("[data-prd-dock-remark]"));
    expect(remarkEls).toHaveLength(3);
    expect(remarkEls[0]?.textContent).toContain("LATEST_REMARK_3");
    expect(remarkEls[1]?.textContent).toContain("LATEST_REMARK_2");
    expect(remarkEls[2]?.textContent).toContain("LATEST_REMARK_1");
    expect(screen.container.textContent).not.toContain("FIRST_REMARK_R0_BODY");

    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>("[data-prd-open-verdict]")!,
    );
    expect(discussionShellStore.getState().open).toBe(true);
    expect(discussionShellStore.getState().activeTab).toBe("verdict");
    await expect.element(page.getByRole("button", { name: "Approve verdict" })).toBeVisible();

    closeDiscussionShell();
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>("[data-prd-open-studio]")!,
    );
    expect(discussionShellStore.getState().open).toBe(true);
    expect(discussionShellStore.getState().activeTab).toBe("debate");

    const allEls = Array.from(document.querySelectorAll("*"));
    for (const el of allEls) {
      expect(window.getComputedStyle(el).animationIterationCount).not.toBe("infinite");
    }
  });

  it("enforces permissions, single-file mode, diff confirmation with remote-change refresh, problems validation, readback, and idempotency", async () => {
    using _env = resetTestEnv();

    expect(PRD_DISCUSSION_WORKFLOW_SOURCE).toContain("prd-discussion");
    expect(PRD_DISCUSSION_WORKFLOW_SOURCE).not.toMatch(/(?:^|\n)\s*import\s+[^;]*from\s+["']\./);

    hoisted.canReadFs = false;
    await using screen = await renderWithRegistry(
      <WorkflowInstallerCard environmentId={ENVIRONMENT_ID} workflowsEnabled installed={false} />,
    );

    const installBtn = () =>
      screen.container.querySelector<HTMLButtonElement>("[data-prd-install-workflow]")!;
    expect(installBtn().disabled).toBe(true);
    const permEl1 = screen.container.querySelector(
      "[data-prd-install-permission-error]",
    ) as HTMLElement;
    await expect.element(permEl1).toBeVisible();
    expect(permEl1.textContent).toContain("filesystem:read");
    expect(hoisted.saveCalls).toHaveLength(0);

    hoisted.canReadFs = true;
    appAtomRegistry.set(canSaveAtom, false);
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <WorkflowInstallerCard environmentId={ENVIRONMENT_ID} workflowsEnabled installed={false} />
      </RegistryContext.Provider>,
    );
    expect(installBtn().disabled).toBe(true);
    const permEl2 = screen.container.querySelector(
      "[data-prd-install-permission-error]",
    ) as HTMLElement;
    await expect.element(permEl2).toBeVisible();
    expect(permEl2.textContent).toContain("terminal:operate");
    expect(hoisted.saveCalls).toHaveLength(0);

    appAtomRegistry.set(canSaveAtom, true);
    hoisted.definitionFiles = {
      directory: "/tmp/t3-prd-dev/workflows",
      single: true,
      files: [
        {
          name: "other-workflow.ts",
          source: "// single file mode",
          workflows: ["other@1"],
          problems: [],
        },
      ],
      problems: [],
      revision: 1,
      problem: null,
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <WorkflowInstallerCard environmentId={ENVIRONMENT_ID} workflowsEnabled installed={false} />
      </RegistryContext.Provider>,
    );
    await userEvent.click(installBtn());
    await expect
      .element(
        screen.container.querySelector(
          '[data-prd-install-error="single_mode_blocked"]',
        ) as HTMLElement,
      )
      .toBeVisible();
    expect(hoisted.saveCalls).toHaveLength(0);

    hoisted.definitionFiles = {
      directory: "/tmp/t3-prd-dev/workflows",
      single: false,
      files: [
        {
          name: PRD_DISCUSSION_WORKFLOW_FILENAME,
          source: PRD_DISCUSSION_WORKFLOW_SOURCE,
          workflows: ["prd-discussion@1", "prd-discussion@2"],
          problems: [],
        },
      ],
      problems: [],
      revision: 2,
      problem: null,
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await userEvent.click(installBtn());
    await expect
      .element(
        screen.container.querySelector('[data-prd-install-status="idempotent"]') as HTMLElement,
      )
      .toBeVisible();
    expect(hoisted.saveCalls).toHaveLength(0);

    hoisted.definitionFiles = {
      directory: "/tmp/t3-prd-dev/workflows",
      single: false,
      files: [
        {
          name: PRD_DISCUSSION_WORKFLOW_FILENAME,
          source: "// old v0 definition\nconst OLD_MARKER = true;\n",
          workflows: ["prd-discussion@1", "prd-discussion@2"],
          problems: [],
        },
      ],
      problems: [],
      revision: 3,
      problem: null,
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await userEvent.click(installBtn());

    const diffDialog = page.getByRole("dialog");
    await expect.element(diffDialog).toBeVisible();
    await expect.element(page.getByText(/OLD_MARKER/)).toBeVisible();

    hoisted.definitionFiles = {
      directory: "/tmp/t3-prd-dev/workflows",
      single: false,
      files: [
        {
          name: PRD_DISCUSSION_WORKFLOW_FILENAME,
          source: "// remote changed concurrently\nconst CONCURRENT_REMOTE_EDIT = 42;\n",
          workflows: ["prd-discussion@1", "prd-discussion@2"],
          problems: [],
        },
      ],
      problems: [],
      revision: 4,
      problem: null,
    };
    await userEvent.click(document.querySelector<HTMLButtonElement>("[data-prd-diff-confirm]")!);

    expect(hoisted.saveCalls).toHaveLength(0);
    await expect
      .element(document.querySelector("[data-prd-diff-remote-changed]") as HTMLElement)
      .toBeVisible();
    await expect.element(page.getByText(/CONCURRENT_REMOTE_EDIT/)).toBeVisible();

    hoisted.nextSaveReply = async () =>
      AsyncResult.success({
        changed: true,
        problems: [{ message: "Unexpected token", line: 12 }],
      });
    await userEvent.click(document.querySelector<HTMLButtonElement>("[data-prd-diff-confirm]")!);
    expect(hoisted.saveCalls).toHaveLength(1);
    const problemsEl = screen.container.querySelector(
      '[data-prd-install-error="save_problems"]',
    ) as HTMLElement;
    await expect.element(problemsEl).toBeVisible();
    expect(problemsEl.textContent).toContain("Unexpected token");

    hoisted.nextSaveReply = async () => {
      hoisted.definitionFiles = {
        ...hoisted.definitionFiles,
        revision: 5,
        files: [
          {
            name: PRD_DISCUSSION_WORKFLOW_FILENAME,
            source: PRD_DISCUSSION_WORKFLOW_SOURCE,
            workflows: [],
            problems: [],
          },
        ],
      };
      return AsyncResult.success({ changed: true, problems: [] });
    };
    await userEvent.click(installBtn());
    await userEvent.click(document.querySelector<HTMLButtonElement>("[data-prd-diff-confirm]")!);
    const readbackEl = screen.container.querySelector(
      '[data-prd-install-error="readback_failed"]',
    ) as HTMLElement;
    await expect.element(readbackEl).toBeVisible();
    expect(readbackEl.textContent).toContain("prd-discussion@1");

    hoisted.nextSaveReply = null;
    await userEvent.click(installBtn());
    await expect
      .element(
        screen.container.querySelector('[data-prd-install-status="installed"]') as HTMLElement,
      )
      .toBeVisible();
    expect(hoisted.definitionReads).toBeGreaterThanOrEqual(4);
  });
});
