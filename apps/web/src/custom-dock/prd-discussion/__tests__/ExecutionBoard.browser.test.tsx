import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { createPrototypeStore, PrototypeStoreProvider } from "../../prototype/prototypeStore";
import { chunkJsonForView, PRD_DISCUSSION_WORKFLOW_NAME } from "../schemas";
import { ExecutionBoardView } from "../execution/ExecutionBoardView";

const ENVIRONMENT_ID = EnvironmentId.make("env-prd-exec-test");
const DESIGN_THREAD_ID = ThreadId.make("thread-design-1");

const hoisted = vi.hoisted(() => ({
  runDetails: {} as Record<string, WorkflowRunDetail>,
  turnItems: [] as OrchestrationV2ProjectedTurnItem[],
  answerCalls: [] as Array<{
    readonly runId: string;
    readonly name: string;
    readonly choice: string;
    readonly reason?: string;
  }>,
}));

const canAnswerAtom = Atom.make(true);
const serverSettingsAtom = Atom.make({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    "inst-1": {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: {},
    },
    "inst-2": {
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      config: {},
    },
  },
});

const mockProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("inst-1"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-06T10:00:00.000Z",
    models: [
      {
        slug: "gpt-6.2-sol",
        name: "GPT-6.2-Sol",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: ProviderInstanceId.make("inst-2"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-06T10:00:00.000Z",
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

vi.mock(import("../../../state/environments"), async (original) => ({
  ...(await original<typeof import("../../../state/environments")>()),
  useEnvironmentProviders: () => new Map([[ENVIRONMENT_ID, mockProviders]]),
}));

vi.mock(import("../../../state/entities"), async (original) => ({
  ...(await original<typeof import("../../../state/entities")>()),
  useThreadVisibleTurnItems: () => hoisted.turnItems,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: "about:blank",
    expiresAt: 1_800_000_000_000,
  }),
}));

vi.mock(import("../../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) => ({
        kind: "run",
        runId: target.input.runId,
      })) as never,
      settingsValueAtom: () => serverSettingsAtom,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => canAnswerAtom,
      },
    },
  };
});

vi.mock(import("../../../state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((request: unknown) => {
      if (request !== null && typeof request === "object" && "kind" in request) {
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
      }
      return {
        data: null,
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: false,
        refresh: vi.fn(),
      };
    }) as never,
  };
});

vi.mock(import("../../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => async (arg: { readonly input: unknown }) => {
    const input = arg.input as {
      readonly runId: string;
      readonly name: string;
      readonly choice: string;
      readonly reason?: string;
    };
    hoisted.answerCalls.push(input);
    return AsyncResult.success(undefined);
  }) as never,
}));

vi.mock(import("../../../components/workflows/useWorkflowThreadOpen"), async (original) => ({
  ...(await original()),
  useWorkflowThreadOpen: (() => ({ open: "own" as const, label: "Dev Laptop" })) as never,
}));

function acquireCleanTestEnv(): Disposable {
  hoisted.runDetails = {};
  hoisted.turnItems = [];
  hoisted.answerCalls = [];
  return {
    [Symbol.dispose]: () => {
      hoisted.runDetails = {};
      hoisted.turnItems = [];
      hoisted.answerCalls = [];
    },
  };
}

function makeRun(runId: string, status: WorkflowRun["status"] = "waiting"): WorkflowRun {
  return {
    runId,
    workflow: PRD_DISCUSSION_WORKFLOW_NAME,
    version: 2,
    title: "Execution board test run",
    status,
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:05:00.000Z",
    endedAt: status === "completed" ? "2026-12-06T10:25:00.000Z" : null,
  };
}

function makeViewSteps(
  stage: string,
  payload: unknown,
  sourceThreadIds: ReadonlyArray<string> = [],
): ReadonlyArray<WorkflowStep> {
  return chunkJsonForView(stage, payload, sourceThreadIds).map((chunk) => ({
    name: `view/${stage}/chunk/${chunk.chunkIndex}`,
    kind: "step" as const,
    status: "completed" as const,
    attempts: 1,
    detail: null,
    result: chunk,
    said: null,
    threadId: sourceThreadIds[0] ?? null,
    environmentId: ENVIRONMENT_ID,
    startedAt: "2026-12-06T10:01:00.000Z",
    endedAt: "2026-12-06T10:01:01.000Z",
  }));
}

function makePrototypeToolItem(itemId: string, title: string): OrchestrationV2ProjectedTurnItem {
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: DESIGN_THREAD_ID,
    sourceItemId: TurnItemId.make(itemId),
    item: {
      type: "dynamic_tool",
      status: "completed",
      id: TurnItemId.make(itemId),
      threadId: DESIGN_THREAD_ID,
      runId: RunId.make("proto-run-1"),
      toolName: "mcp__t3-code__html_render",
      output: {
        htmlRender: {
          attachmentId: `${itemId}-html`,
          title,
          height: 600,
        },
        message: "",
      },
    },
  } as unknown as OrchestrationV2ProjectedTurnItem;
}

function makeDetail(
  run: WorkflowRun,
  steps: ReadonlyArray<WorkflowStep>,
  questions: ReadonlyArray<WorkflowQuestion> = [],
): WorkflowRunDetail {
  return {
    run,
    steps,
    questions,
    references: [],
  };
}

describe("ExecutionBoardView", () => {
  it("links PrototypeStudio via scoped [Prototype] items and falls back to opening the design thread when absent", async () => {
    using _env = acquireCleanTestEnv();
    const run = makeRun("run-design-1");
    const prototypeStore = createPrototypeStore();

    hoisted.turnItems = [
      makePrototypeToolItem("item-html-rev-1", "[Prototype:A] Thread Tags: Studio"),
    ];
    hoisted.runDetails[run.runId] = makeDetail(run, [
      ...makeViewSteps(
        "design",
        {
          skipped: false,
          artifact: {
            designThreadId: DESIGN_THREAD_ID,
            designEnvironmentId: ENVIRONMENT_ID,
            htmlRenderItemIds: ["item-html-0"],
            prototypeTopic: "Thread Tags",
            screens: [{ id: "S1", name: "Main Board", summary: "Initial draft" }],
            copy: [],
            interactions: [],
          },
          review: {
            approved: false,
            summary: "Needs clearer tag overflow badge",
            findings: [
              {
                severity: "P1",
                area: "Header",
                issue: "Overflow unclear",
                suggestion: "Add +N counter",
              },
            ],
            copyFeedback: [],
          },
          revised: false,
          designThreadId: DESIGN_THREAD_ID,
          designEnvironmentId: ENVIRONMENT_ID,
          htmlRenderItemIds: ["item-html-0"],
          prototypeTopic: "Thread Tags",
        },
        [DESIGN_THREAD_ID],
      ),
      ...makeViewSteps(
        "design-revised/1",
        {
          revision: 1,
          artifact: {
            designThreadId: DESIGN_THREAD_ID,
            designEnvironmentId: ENVIRONMENT_ID,
            htmlRenderItemIds: ["item-html-rev-1"],
            prototypeTopic: "Thread Tags",
            screens: [{ id: "S1", name: "Revised Board", summary: "Updated with +N counter" }],
            copy: [],
            interactions: [],
          },
          designThreadId: DESIGN_THREAD_ID,
          designEnvironmentId: ENVIRONMENT_ID,
          htmlRenderItemIds: ["item-html-rev-1"],
        },
        [DESIGN_THREAD_ID],
      ),
    ]);

    const onOpenThread = vi.fn();
    await using screen = await render(
      <PrototypeStoreProvider store={prototypeStore}>
        <ExecutionBoardView
          environmentId={ENVIRONMENT_ID}
          run={run}
          active
          onOpenThread={onOpenThread}
        />
      </PrototypeStoreProvider>,
    );

    const openStudioBtn = screen.container.querySelector("[data-prd-open-prototype-studio]");
    expect(openStudioBtn).not.toBeNull();
    expect(openStudioBtn?.getAttribute("data-prd-open-prototype-studio")).toBe(
      "proto-run-1:Thread Tags",
    );
    await expect.element(screen.getByText("Revised Board")).toBeVisible();

    await userEvent.click(openStudioBtn as HTMLElement);
    await expect.element(page.getByRole("dialog", { name: "Prototype studio" })).toBeVisible();
    prototypeStore.getState().closeStudio();

    hoisted.turnItems = [];
    await screen.rerender(
      <PrototypeStoreProvider store={prototypeStore}>
        <ExecutionBoardView
          environmentId={ENVIRONMENT_ID}
          run={run}
          active
          onOpenThread={onOpenThread}
        />
      </PrototypeStoreProvider>,
    );

    expect(screen.container.querySelector("[data-prd-open-prototype-studio]")).toBeNull();
    expect(screen.container.querySelector("[data-prd-design-fallback]")).not.toBeNull();
    const fallbackBtn = screen.container.querySelector("[data-prd-open-design-thread]");
    expect(fallbackBtn).not.toBeNull();
    await userEvent.click(fallbackBtn as HTMLElement);
    expect(onOpenThread).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      threadId: DESIGN_THREAD_ID,
    });
  });

  it("renders Step 7.5 integration ledger, Step 8 locked SHA, merge-confirm gate, and atomic expectedHeadSha merge", async () => {
    using _env = acquireCleanTestEnv();
    const run = makeRun("run-merge-1");
    const reviewedHeadSha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
    const prUrl = "https://github.com/org/repo/pull/418";

    const mergeConfirmQuestion: WorkflowQuestion = {
      runId: run.runId,
      name: "merge-confirm/1",
      kind: "merge-confirm",
      askedAt: "2026-12-06T10:12:00.000Z",
      thread: null,
      request: {
        title: "Enter waiting-for-merge state",
        data: {
          prUrl,
          reviewedHeadSha,
          inAppAtomicMergeAllowed: true,
          atomicMergeMethods: ["squash", "merge"],
          atomicMergeReason: "GitHub enforces atomic expectedHeadSha.",
          smokeAssertions: [
            { id: "SMOKE-1", target: "api/tags", expected: "Tag persists after reload" },
          ],
          answerDoesNotAuthorizeMerge: true,
        },
      },
    };

    const acceptanceThenKey = "then" as const;
    const baseSteps: Array<WorkflowStep> = [
      ...makeViewSteps("contract", {
        contract: {
          apis: [
            {
              name: "tags.set",
              method: "RPC",
              pathOrRpc: "threads.setTags",
              requestSummary: "{ threadId, tags }",
              responseSummary: "{ ok }",
            },
          ],
          dataModels: [{ name: "ThreadTag", fields: ["id", "name"], invariants: ["unique"] }],
          acceptance: [
            { id: "AC-1", given: "thread", when: "tag added", [acceptanceThenKey]: "persists" },
          ],
          smokeAssertions: [
            { id: "SMOKE-1", target: "api/tags", expected: "Tag persists after reload" },
          ],
          tasks: [
            {
              taskId: "T1",
              title: "DB & RPC",
              ownerRole: "backend",
              description: "Implement backend RPC",
              targetFiles: ["apps/server/src/ws.ts"],
              dependsOn: [],
              acceptanceIds: ["AC-1"],
            },
          ],
        },
        orderedTaskIds: ["T1"],
        smokeAssertionCount: 1,
        threadId: "thread-contract-1",
      }),
      ...makeViewSteps("dispatch/0", {
        round: 0,
        receipts: [
          {
            taskId: "T1",
            seat: "backend",
            worktreePath: "/tmp/wt-t1",
            branch: "feat/tags-t1",
            headSha: "1111111122222222333333334444444455555555",
            files: ["apps/server/src/ws.ts"],
            testsRun: [{ cmd: "vp test run ws.test.ts", passed: false }],
            notes: "Initial implementation",
            verification: { valid: true, shaFormatValid: true, allTestsPassed: false, errors: [] },
          },
        ],
      }),
      ...makeViewSteps("dispatch/fix/1", {
        fixRound: 1,
        targetedTaskIds: ["T1"],
        receipts: [
          {
            taskId: "T1",
            seat: "backend",
            worktreePath: "/tmp/wt-t1",
            branch: "feat/tags-t1",
            headSha: "2222222233333333444444445555555566666666",
            files: ["apps/server/src/ws.ts"],
            testsRun: [{ cmd: "vp test run ws.test.ts", passed: true }],
            notes: "Fixed edge test",
            verification: { valid: true, shaFormatValid: true, allTestsPassed: true, errors: [] },
          },
        ],
      }),
      ...makeViewSteps("integrate/1", {
        receipt: {
          round: 1,
          integratorSeatId: "backend",
          integratorThreadId: "thread-int-1",
          baseRef: "main",
          baseSha: "9999999988888888777777776666666655555555",
          integrationBranch: "prd/int-run-1",
          integrationWorktreePath: "/tmp/wt-int",
          status: "integrated",
          mergedTasks: [
            {
              taskId: "T1",
              branch: "feat/tags-t1",
              verifiedSha: "2222222233333333444444445555555566666666",
              appliedStrategy: "cherry-pick",
              appliedCommitSha: "3333333344444444555555556666666677777777",
            },
          ],
          appliedCommits: [
            {
              taskId: "T1",
              sourceSha: "2222222233333333444444445555555566666666",
              appliedCommitSha: "3333333344444444555555556666666677777777",
              round: 1,
            },
          ],
          integrationHeadSha: "3333333344444444555555556666666677777777",
          conflictResolutions: [],
          cleanupPolicy: {
            cleanupTaskWorktreesOnSuccess: true,
            cleanedWorktreePaths: ["/tmp/wt-t1"],
            preservedIntegrationWorktree: true,
          },
        },
        skippedAlreadyAppliedCount: 1,
      }),
      ...makeViewSteps("test/1", {
        receipt: {
          round: 1,
          integrationWorktreePath: "/tmp/wt-int",
          baseIntegrationHeadSha: "3333333344444444555555556666666677777777",
          latestHeadSha: reviewedHeadSha,
          committedChanges: true,
          testsRun: [{ cmd: "vp run check:changed", passed: true }],
          acceptanceChecks: [{ id: "AC-1", passed: true }],
          smokePreviewChecks: [{ id: "SMOKE-1", passed: true }],
          allPassed: true,
          failures: [],
        },
        shaAdvanced: true,
        lockedHeadSha: reviewedHeadSha,
      }),
      ...makeViewSteps("pr-review/1", {
        round: 1,
        prUrl,
        review: {
          round: 1,
          approved: true,
          reviewedHeadSha,
          summary: "0 P0 issues found; checks green.",
          comments: [],
        },
        fix: null,
        retest: null,
        lockedReviewedHeadSha: reviewedHeadSha,
      }),
      ...makeViewSteps("pr-status", {
        ok: true,
        prUrl,
        state: "open",
        headSha: reviewedHeadSha,
        reviewedHeadSha,
        mergeability: "mergeable",
        inAppAtomicMergeAllowed: true,
        atomicMergeMethods: ["squash", "merge"],
        atomicMergeReason: "GitHub enforces expectedHeadSha atomically.",
        reasons: [],
      }),
    ];

    hoisted.runDetails[run.runId] = makeDetail(run, baseSteps, [mergeConfirmQuestion]);
    const onRunMergeAction = vi.fn().mockResolvedValue(undefined);

    await using screen = await render(
      <ExecutionBoardView
        environmentId={ENVIRONMENT_ID}
        run={run}
        openQuestions={[mergeConfirmQuestion]}
        active
        onRunMergeAction={onRunMergeAction}
      />,
    );

    expect(screen.container.querySelector("[data-prd-integration-ledger]")?.textContent).toContain(
      "333333334444",
    );
    expect(screen.container.querySelector("[data-prd-integration-ledger]")?.textContent).toContain(
      "Skipped 1 applied",
    );
    expect(screen.container.querySelector("[data-prd-integration-test]")?.textContent).toContain(
      "SHA advanced",
    );
    expect(screen.container.querySelector("[data-prd-integration-test]")?.textContent).toContain(
      "aaaa1111bbbb",
    );

    const enterWaitBtn = screen.container.querySelector(
      '[data-prd-gate-choice="enter_wait_merged"]',
    );
    expect(enterWaitBtn).not.toBeNull();
    await userEvent.click(enterWaitBtn as HTMLElement);
    expect(hoisted.answerCalls).toEqual([
      {
        runId: run.runId,
        name: "merge-confirm/1",
        choice: "enter_wait_merged",
      },
    ]);
    expect(onRunMergeAction).not.toHaveBeenCalled();

    hoisted.runDetails[run.runId] = makeDetail(run, [
      ...baseSteps,
      {
        name: "pr/wait-merged/1",
        kind: "wait",
        status: "running",
        attempts: 1,
        detail: null,
        result: null,
        said: null,
        threadId: null,
        environmentId: ENVIRONMENT_ID,
        startedAt: "2026-12-06T10:15:00.000Z",
        endedAt: null,
      },
    ]);

    await screen.rerender(
      <ExecutionBoardView
        environmentId={ENVIRONMENT_ID}
        run={run}
        openQuestions={[]}
        active
        onRunMergeAction={onRunMergeAction}
      />,
    );

    await expect
      .element(screen.container.querySelector("[data-prd-waiting-for-merge]") as HTMLElement)
      .toBeVisible();

    await userEvent.click(
      screen.container.querySelector('[data-prd-merge-method="merge"]') as HTMLElement,
    );
    const mergeTrigger = screen.container.querySelector(
      "[data-prd-inapp-merge-trigger]",
    ) as HTMLButtonElement;
    expect(mergeTrigger.disabled).toBe(false);
    await userEvent.click(mergeTrigger);

    const confirmPanel = screen.container.querySelector("[data-prd-merge-confirm-panel]");
    expect(confirmPanel?.textContent).toContain(reviewedHeadSha);
    await userEvent.click(
      screen.container.querySelector("[data-prd-inapp-merge-confirm]") as HTMLElement,
    );

    expect(onRunMergeAction).toHaveBeenCalledWith({
      prUrl,
      expectedHeadSha: reviewedHeadSha,
      mergeMethod: "merge",
    });
  });

  it("disables in-app merge button and guides manual Forge merge when inAppAtomicMergeAllowed is false", async () => {
    using _env = acquireCleanTestEnv();
    const run = makeRun("run-non-atomic-1");
    const prUrl = "https://cursor-origin.example/pr/99";
    const reviewedHeadSha = "bbbb1111cccc2222dddd3333eeee4444ffff5555";

    hoisted.runDetails[run.runId] = makeDetail(run, [
      ...makeViewSteps("pr-status", {
        ok: true,
        prUrl,
        state: "open",
        headSha: reviewedHeadSha,
        reviewedHeadSha,
        mergeability: "mergeable",
        inAppAtomicMergeAllowed: false,
        atomicMergeMethods: [],
        atomicMergeReason: "Forge cursor-origin lacks atomic expectedHeadSha enforcement.",
        reasons: [],
      }),
    ]);

    const onRunMergeAction = vi.fn();
    await using screen = await render(
      <ExecutionBoardView
        environmentId={ENVIRONMENT_ID}
        run={run}
        active
        onRunMergeAction={onRunMergeAction}
      />,
    );

    const trigger = screen.container.querySelector(
      "[data-prd-inapp-merge-trigger]",
    ) as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.disabled).toBe(true);

    const manualGuide = screen.container.querySelector("[data-prd-manual-merge-guide]");
    expect(manualGuide).not.toBeNull();
    const manualLink = screen.container.querySelector(
      "[data-prd-manual-merge-link]",
    ) as HTMLAnchorElement;
    expect(manualLink.getAttribute("href")).toBe(prUrl);
    expect(onRunMergeAction).not.toHaveBeenCalled();
  });

  it("renders all five ReleaseReport launchStates honestly and handles release-verify/1, release-reconcile/1, and recover/1", async () => {
    using _env = acquireCleanTestEnv();
    const run = makeRun("run-release-1");
    const prUrl = "https://github.com/org/repo/pull/419";
    const reviewedHeadSha = "aaaa0000bbbb1111cccc2222dddd3333eeee4444";
    const mergeCommitSha = "ffff9999eeee8888dddd7777cccc6666bbbb5555";

    const buildReport = (
      launchState:
        | "not_launched"
        | "unknown"
        | "launched_mismatch"
        | "launched_unverified"
        | "launched_verified",
      reason: string,
      deployedCommitSha: string | null = null,
    ) => ({
      prUrl,
      reviewedHeadSha,
      mergeCommitSha,
      mergeStrategy: "squash" as const,
      contentProofVerified: launchState !== "not_launched",
      checksReverifiedAtMerge: true,
      checksReverifiedAtRelease: launchState !== "not_launched",
      launchState,
      reason,
      releaseIdempotencyKey: `${run.runId}:${mergeCommitSha}`,
      deployedCommitSha,
      artifactDigest: launchState === "launched_verified" ? "sha256:abc123" : null,
      mergeActor: "maintainer",
      deployHookOutput: "deploy-hook log",
      smokeResults:
        launchState === "launched_verified"
          ? [{ id: "SMOKE-1", passed: true, detail: "200 OK" }]
          : [],
    });

    const verifyReport = buildReport("not_launched", "content_attribution_failed:rebase_no_base");
    const verifyQuestion: WorkflowQuestion = {
      runId: run.runId,
      name: "release-verify/1",
      kind: "release-verify",
      askedAt: "2026-12-06T10:20:00.000Z",
      thread: null,
      request: {
        title: "Pre-launch verification blocked",
        data: verifyReport,
      },
    };
    hoisted.runDetails[run.runId] = makeDetail(run, makeViewSteps("release", verifyReport), [
      verifyQuestion,
    ]);

    await using screen = await render(
      <ExecutionBoardView
        environmentId={ENVIRONMENT_ID}
        run={run}
        openQuestions={[verifyQuestion]}
        active
      />,
    );

    expect(
      screen.container
        .querySelector("[data-prd-release-state]")
        ?.getAttribute("data-prd-release-state"),
    ).toBe("not_launched");
    await userEvent.click(
      screen.container.querySelector('[data-prd-gate-choice="acknowledge_stop"]') as HTMLElement,
    );
    expect(hoisted.answerCalls.at(-1)).toEqual({
      runId: run.runId,
      name: "release-verify/1",
      choice: "acknowledge_stop",
    });

    const unknownReport = buildReport("unknown", "interrupted_after_dispatch");
    const reconcileQuestion: WorkflowQuestion = {
      runId: run.runId,
      name: "release-reconcile/1",
      kind: "release-reconcile",
      askedAt: "2026-12-06T10:21:00.000Z",
      thread: null,
      request: {
        title: "Release reconciliation required",
        data: unknownReport,
      },
    };
    hoisted.runDetails[run.runId] = makeDetail(run, makeViewSteps("release", unknownReport), [
      reconcileQuestion,
    ]);
    await screen.rerender(
      <ExecutionBoardView
        environmentId={ENVIRONMENT_ID}
        run={run}
        openQuestions={[reconcileQuestion]}
        active
      />,
    );
    expect(
      screen.container
        .querySelector("[data-prd-release-state]")
        ?.getAttribute("data-prd-release-state"),
    ).toBe("unknown");
    await userEvent.fill(
      screen.container.querySelector("[data-prd-reconcile-reason]") as HTMLElement,
      "Verified deployed SHA on prod",
    );
    await userEvent.click(
      screen.container.querySelector('[data-prd-gate-choice="reconciled_verified"]') as HTMLElement,
    );
    expect(hoisted.answerCalls.at(-1)).toEqual({
      runId: run.runId,
      name: "release-reconcile/1",
      choice: "reconciled_verified",
      reason: "Verified deployed SHA on prod",
    });

    const mismatchReport = buildReport(
      "launched_mismatch",
      "deployed_commit_mismatch",
      "0000111122223333444455556666777788889999",
    );
    hoisted.runDetails[run.runId] = makeDetail(run, makeViewSteps("release", mismatchReport));
    await screen.rerender(<ExecutionBoardView environmentId={ENVIRONMENT_ID} run={run} active />);
    expect(
      screen.container
        .querySelector("[data-prd-release-state]")
        ?.getAttribute("data-prd-release-state"),
    ).toBe("launched_mismatch");

    const unverifiedReport = buildReport(
      "launched_unverified",
      "publisher_did_not_report_deployed_commit_sha",
    );
    hoisted.runDetails[run.runId] = makeDetail(run, makeViewSteps("release", unverifiedReport));
    await screen.rerender(<ExecutionBoardView environmentId={ENVIRONMENT_ID} run={run} active />);
    expect(
      screen.container
        .querySelector("[data-prd-release-state]")
        ?.getAttribute("data-prd-release-state"),
    ).toBe("launched_unverified");

    const verifiedReport = buildReport(
      "launched_verified",
      "deployed_commit_verified",
      mergeCommitSha,
    );
    const recoverQuestion: WorkflowQuestion = {
      runId: run.runId,
      name: "recover/1",
      kind: "recover",
      askedAt: "2026-12-06T10:22:00.000Z",
      thread: null,
      request: {
        title: "Step failed recovery",
        data: {
          recoverSeq: 1,
          baseStepName: "test/0",
          failedStep: "test/0",
          stage: "test",
          attempt: 0,
          seatId: "backend",
          failureReason: "the agent's turn was stopped: interrupted",
          failedThreadId: "thread-failed-1",
          failedEnvironment: ENVIRONMENT_ID,
          currentModel: { instanceId: "inst-1", model: "gpt-6.2-sol" },
          canSkip: true,
          canRollback: true,
        },
      },
    };
    hoisted.runDetails[run.runId] = makeDetail(run, makeViewSteps("release", verifiedReport), [
      recoverQuestion,
    ]);
    const onOpenThread = vi.fn();
    await screen.rerender(
      <ExecutionBoardView
        environmentId={ENVIRONMENT_ID}
        run={run}
        openQuestions={[recoverQuestion]}
        active
        onOpenThread={onOpenThread}
      />,
    );

    expect(
      screen.container
        .querySelector("[data-prd-release-state]")
        ?.getAttribute("data-prd-release-state"),
    ).toBe("launched_verified");
    expect(screen.container.querySelector('[data-prd-smoke-result="SMOKE-1"]')).not.toBeNull();

    await userEvent.click(
      screen.container.querySelector("[data-prd-recover-open-thread]") as HTMLElement,
    );
    expect(onOpenThread).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-failed-1"),
    });

    expect(screen.container.querySelector("[data-prd-recover-failure]")?.textContent).toContain(
      "Agent turn stopped: interrupted",
    );
    expect(screen.container.querySelector("[data-prd-recover-model-input]")).toBeNull();

    const pickerTrigger = screen.container.querySelector(
      "[data-prd-recover-model-picker] [data-prd-seat-model-trigger]",
    ) as HTMLElement;
    expect(pickerTrigger).not.toBeNull();
    expect(pickerTrigger.textContent).toContain("6.2 Sol");

    await userEvent.click(pickerTrigger);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /Gemini 4 Neon/ }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click();

    expect(pickerTrigger.textContent).toContain("Neon");
    await userEvent.click(
      screen.container.querySelector('[data-prd-recover-choice="switch_model"]') as HTMLElement,
    );
    expect(hoisted.answerCalls.at(-1)).toEqual({
      runId: run.runId,
      name: "recover/1",
      choice: "switch_model",
      reason: '{"instanceId":"inst-2","model":"gemini-4-neon"}',
    });

    const boardRoot = screen.container.querySelector("[data-prd-execution-board]");
    expect(boardRoot).not.toBeNull();
    const allElements = [boardRoot!, ...boardRoot!.querySelectorAll("*")];
    for (const el of allElements) {
      expect(window.getComputedStyle(el).animationIterationCount).not.toBe("infinite");
    }
  });
});
