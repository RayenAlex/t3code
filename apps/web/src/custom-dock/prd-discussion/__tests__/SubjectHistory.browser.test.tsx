import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunSubject,
} from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { PRD_DISCUSSION_WORKFLOW_NAME, PRD_VERDICT_V1_PREFIX, type PrdVerdictV1 } from "../schemas";
import { SubjectHistoryPanel } from "../history/SubjectHistoryPanel";
import {
  buildReopenDiscussionInput,
  buildSubjectHistoryChains,
  filterSubjectHistoryChains,
  findAdjacentSubjectRuns,
} from "../history/subjectHistory";

const ENVIRONMENT_ID = EnvironmentId.make("env-prd-subject-history");

function makeSubject(project: string, title: string, keyOverride?: string): WorkflowRunSubject {
  return {
    kind: PRD_DISCUSSION_WORKFLOW_NAME,
    key: keyOverride ?? `${project}::${title}`,
    address: { project, title },
    title,
    url: null,
  };
}

function makeStructuredVerdictReason(verdict: PrdVerdictV1): string {
  return `${PRD_VERDICT_V1_PREFIX}${JSON.stringify(verdict)}`;
}

function makeRun(overrides: Partial<WorkflowRun> & { readonly runId: string }): WorkflowRun {
  return {
    workflow: PRD_DISCUSSION_WORKFLOW_NAME,
    version: 2,
    title: "PRD 讨论：默认需求",
    status: "completed",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-06T09:00:00.000Z",
    updatedAt: "2026-12-06T09:10:00.000Z",
    endedAt: "2026-12-06T09:10:00.000Z",
    ...overrides,
  };
}

function makeCompletedResult(input: {
  readonly runId: string;
  readonly version: number;
  readonly requirement: string;
  readonly roundsRun: number;
  readonly verdictReason?: string | undefined;
  readonly consensusCount?: number;
  readonly stillOpenCount?: number;
}) {
  return {
    version: input.version,
    runId: input.runId,
    requirement: input.requirement,
    interjectChannel: `prd-discussion:interject:${input.runId}`,
    startedAtMs: 1_765_000_000_000,
    roundsRun: input.roundsRun,
    gateEpoch: 1,
    verdict: "approved",
    ...(input.verdictReason === undefined ? {} : { verdictReason: input.verdictReason }),
    stopReason: "converged",
    consensusCount: input.consensusCount ?? 2,
    stillOpenCount: input.stillOpenCount ?? 1,
    spentChars: 12_400,
    seatThreads: [{ seatId: "reviewer", role: "reviewer", label: "审查官", threadId: "th-rev-1" }],
    moderatorThreadId: "th-mod-1",
  };
}

describe("subjectHistory pure logic", () => {
  it("chains runs by server subject chronologically and computes reopenCount and verdict summaries", () => {
    const tagSubject = makeSubject("/repo/t3code", "Add thread tagging");
    const offlineSubject = makeSubject("/repo/t3code", "Offline composer drafts");
    const otherProjectTagSubject = makeSubject("/repo/other", "Add thread tagging");

    const runs: ReadonlyArray<WorkflowRun> = [
      makeRun({
        runId: "run-tag-2",
        version: 2,
        title: "PRD 讨论：Add thread tagging",
        status: "waiting",
        detail: "等待人工裁决 gate/1",
        subject: tagSubject,
        startedAt: "2026-12-06T10:00:00.000Z",
        updatedAt: "2026-12-06T10:15:00.000Z",
        endedAt: null,
      }),
      makeRun({
        runId: "run-tag-1",
        version: 1,
        title: "PRD 讨论：Add thread tagging",
        status: "completed",
        subject: tagSubject,
        startedAt: "2026-12-06T08:00:00.000Z",
        updatedAt: "2026-12-06T08:25:00.000Z",
        endedAt: "2026-12-06T08:25:00.000Z",
        result: makeCompletedResult({
          runId: "run-tag-1",
          version: 1,
          requirement: "Add thread tagging",
          roundsRun: 3,
          verdictReason: makeStructuredVerdictReason({
            decisions: [
              { issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" },
              { issueId: "I2", resolution: "merge", mergedNote: "Reuse SQLite projection" },
              { issueId: "I3", resolution: "defer" },
            ],
            note: "Ship tags without schema migration",
          }),
        }),
      }),
      makeRun({
        runId: "run-offline-1",
        version: 2,
        title: "PRD 讨论：Offline composer drafts",
        status: "completed",
        subject: offlineSubject,
        startedAt: "2026-12-06T09:00:00.000Z",
        updatedAt: "2026-12-06T09:20:00.000Z",
        endedAt: "2026-12-06T09:20:00.000Z",
        result: makeCompletedResult({
          runId: "run-offline-1",
          version: 2,
          requirement: "Offline composer drafts",
          roundsRun: 2,
          verdictReason: "Approved with conflict-safe sync",
        }),
      }),
      makeRun({
        runId: "run-other-repo-tag",
        version: 2,
        title: "PRD 讨论：Add thread tagging",
        status: "completed",
        subject: otherProjectTagSubject,
        startedAt: "2026-12-06T07:00:00.000Z",
        updatedAt: "2026-12-06T07:15:00.000Z",
        endedAt: "2026-12-06T07:15:00.000Z",
      }),
      makeRun({
        runId: "run-non-prd",
        workflow: "other-workflow",
        version: 1,
        title: "Unrelated workflow",
        status: "completed",
      }),
    ];

    const openQuestions: ReadonlyArray<WorkflowQuestion> = [
      {
        runId: "run-tag-2",
        name: "gate/1",
        request: { title: "Gate", choices: ["approved", "debate_more", "rejected"] },
        askedAt: "2026-12-06T10:15:00.000Z",
        thread: null,
      },
    ];

    const chains = buildSubjectHistoryChains(runs, { openQuestions });

    expect(chains).toHaveLength(3);
    expect(chains[0]?.title).toBe("Add thread tagging");
    expect(chains[0]?.project).toBe("/repo/t3code");
    expect(chains[0]?.totalRuns).toBe(2);
    expect(chains[0]?.reopenCount).toBe(1);
    expect(chains[0]?.totalRounds).toBe(3);
    expect(chains[0]?.latestStatus).toBe("waiting");
    expect(chains[0]?.hasOpenQuestion).toBe(true);
    expect(chains[0]?.runs.map((entry) => entry.run.runId)).toEqual(["run-tag-1", "run-tag-2"]);
    expect(chains[0]?.runs[0]?.isInitial).toBe(true);
    expect(chains[0]?.runs[0]?.isReopen).toBe(false);
    expect(chains[0]?.runs[0]?.verdictSummary.decisionCounts).toEqual({
      adopt: 1,
      merge: 1,
      defer: 1,
    });
    expect(chains[0]?.runs[0]?.verdictSummary.detail).toBe("Ship tags without schema migration");
    expect(chains[0]?.runs[1]?.isReopen).toBe(true);
    expect(chains[0]?.runs[1]?.reopenIndex).toBe(1);
    expect(chains[0]?.runs[1]?.hasOpenQuestion).toBe(true);

    expect(chains[1]?.title).toBe("Offline composer drafts");
    expect(chains[1]?.reopenCount).toBe(0);
    expect(chains[2]?.project).toBe("/repo/other");
    expect(chains[2]?.reopenCount).toBe(0);

    const adjacentFromFirst = findAdjacentSubjectRuns(chains, "run-tag-1");
    expect(adjacentFromFirst?.previousRun).toBeNull();
    expect(adjacentFromFirst?.nextRun?.run.runId).toBe("run-tag-2");

    const adjacentFromSecond = findAdjacentSubjectRuns(chains, "run-tag-2");
    expect(adjacentFromSecond?.previousRun?.run.runId).toBe("run-tag-1");
    expect(adjacentFromSecond?.nextRun).toBeNull();
  });

  it("degrades runs without server subject to isolated single-run chains and filters cleanly", () => {
    const legacyA = makeRun({
      runId: "legacy-1",
      version: 1,
      title: "PRD 讨论：临时方案",
      status: "completed",
      startedAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:10:00.000Z",
    });
    const legacyB = makeRun({
      runId: "legacy-2",
      version: 1,
      title: "PRD 讨论：临时方案",
      status: "cancelled",
      detail: "Cancelled by user",
      startedAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:05:00.000Z",
    });

    const chains = buildSubjectHistoryChains([legacyA, legacyB]);

    expect(chains).toHaveLength(2);
    for (const chain of chains) {
      expect(chain.hasServerSubject).toBe(false);
      expect(chain.isDegradedSingle).toBe(true);
      expect(chain.totalRuns).toBe(1);
      expect(chain.reopenCount).toBe(0);
      expect(chain.title).toBe("临时方案");
      expect(chain.effectiveSubject.kind).toBe(PRD_DISCUSSION_WORKFLOW_NAME);
      expect(chain.effectiveSubject.title).toBe("临时方案");
    }

    expect(filterSubjectHistoryChains(chains, { status: "completed" })).toHaveLength(1);
    expect(filterSubjectHistoryChains(chains, { status: "failed" })).toHaveLength(1);
    expect(
      filterSubjectHistoryChains(chains, { query: "legacy-2" }).map((c) => c.latestRun.run.runId),
    ).toEqual(["legacy-2"]);
  });

  it("builds reopen discussion input preserving the same subject and previous run summary", () => {
    const subject = makeSubject("/repo/t3code", "Multi-surface sync");
    const runs: ReadonlyArray<WorkflowRun> = [
      makeRun({
        runId: "run-sync-1",
        version: 1,
        title: "PRD 讨论：Multi-surface sync",
        status: "completed",
        subject,
        startedAt: "2026-12-06T08:00:00.000Z",
        updatedAt: "2026-12-06T08:30:00.000Z",
        result: makeCompletedResult({
          runId: "run-sync-1",
          version: 1,
          requirement: "Sync thread state across Web, Desktop, and Mobile",
          roundsRun: 3,
          verdictReason: "Keep thin WS snapshots",
        }),
      }),
    ];

    const [chain] = buildSubjectHistoryChains(runs);
    expect(chain).toBeDefined();
    const reopen = buildReopenDiscussionInput(chain!, {
      extraContext: "Include offline queue reconciliation",
    });

    expect(reopen.subject).toEqual(subject);
    expect(reopen.previousRunId).toBe("run-sync-1");
    expect(reopen.previousVersion).toBe(1);
    expect(reopen.reopenAttempt).toBe(2);
    expect(reopen.project).toBe("/repo/t3code");
    expect(reopen.requirement).toContain("Multi-surface sync");
    expect(reopen.requirement).toContain("run-sync-1");
    expect(reopen.requirement).toContain("Keep thin WS snapshots");
    expect(reopen.requirement).toContain("Include offline queue reconciliation");

    const startPayload = reopen.buildWorkflowStartInput({
      environmentId: ENVIRONMENT_ID,
      maxRounds: 4,
      crossDomain: true,
      idempotencyKey: "fixed-reopen-key",
    });

    expect(startPayload).toEqual({
      environmentId: ENVIRONMENT_ID,
      workflow: PRD_DISCUSSION_WORKFLOW_NAME,
      version: 2,
      idempotencyKey: "fixed-reopen-key",
      subject,
      input: {
        requirement: reopen.requirement,
        project: "/repo/t3code",
        maxRounds: 4,
        crossDomain: true,
      },
    });
  });
});

describe("SubjectHistoryPanel", () => {
  it("renders subject timelines, switches historical runs, filters, and triggers reopen callback", async () => {
    const tagSubject = makeSubject("/repo/t3code", "Thread tagging");
    const runs: ReadonlyArray<WorkflowRun> = [
      makeRun({
        runId: "run-hist-1",
        version: 1,
        title: "PRD 讨论：Thread tagging",
        status: "completed",
        subject: tagSubject,
        startedAt: "2026-12-06T08:00:00.000Z",
        updatedAt: "2026-12-06T08:20:00.000Z",
        result: makeCompletedResult({
          runId: "run-hist-1",
          version: 1,
          requirement: "Thread tagging",
          roundsRun: 2,
          verdictReason: makeStructuredVerdictReason({
            decisions: [{ issueId: "I1", resolution: "adopt_seat", adoptedSeat: "reviewer" }],
          }),
        }),
      }),
      makeRun({
        runId: "run-hist-2",
        version: 2,
        title: "PRD 讨论：Thread tagging",
        status: "waiting",
        detail: "Waiting at gate/1",
        subject: tagSubject,
        startedAt: "2026-12-06T10:00:00.000Z",
        updatedAt: "2026-12-06T10:15:00.000Z",
        endedAt: null,
      }),
      makeRun({
        runId: "run-unlinked-1",
        version: 1,
        title: "PRD 讨论：Standalone legacy run",
        status: "completed",
        startedAt: "2026-12-06T07:00:00.000Z",
        updatedAt: "2026-12-06T07:10:00.000Z",
      }),
    ];

    const openQuestions: ReadonlyArray<WorkflowQuestion> = [
      {
        runId: "run-hist-2",
        name: "gate/1",
        request: { title: "Gate", choices: ["approved", "debate_more", "rejected"] },
        askedAt: "2026-12-06T10:15:00.000Z",
        thread: null,
      },
    ];

    const onSelectRun = vi.fn();
    const onReopenSubject = vi.fn();

    await using screen = await render(
      <SubjectHistoryPanel
        runs={runs}
        openQuestions={openQuestions}
        selectedRunId="run-hist-2"
        onSelectRun={onSelectRun}
        onReopenSubject={onReopenSubject}
      />,
    );

    await expect.element(screen.getByText("Thread tagging")).toBeVisible();
    await expect.element(screen.getByText("Standalone legacy run")).toBeVisible();
    await expect
      .element(screen.container.querySelector("[data-prd-history-reopen-badge]") as HTMLElement)
      .toBeVisible();
    await expect
      .element(screen.container.querySelector("[data-prd-history-unlinked-badge]") as HTMLElement)
      .toBeVisible();

    const selectedItem = screen.container.querySelector(
      '[data-prd-history-run="run-hist-2"]',
    ) as HTMLElement;
    await expect.element(selectedItem).toHaveAttribute("data-selected", "true");
    await expect
      .element(
        screen.container.querySelector(
          '[data-prd-history-run="run-hist-1"] [data-prd-history-version]',
        ) as HTMLElement,
      )
      .toHaveTextContent("v1");
    await expect
      .element(selectedItem.querySelector("[data-prd-history-version]") as HTMLElement)
      .toHaveTextContent("v2");

    await userEvent.click(
      screen.container.querySelector('[data-prd-history-select-run="run-hist-1"]')!,
    );
    expect(onSelectRun).toHaveBeenCalledWith("run-hist-1");

    await userEvent.click(screen.container.querySelector("[data-prd-history-prev]")!);
    expect(onSelectRun).toHaveBeenCalledTimes(2);
    expect(onSelectRun).toHaveBeenLastCalledWith("run-hist-1");

    await userEvent.click(
      screen.container.querySelector(
        '[data-prd-history-reopen-btn="subject:prd-discussion::/repo/t3code::Thread tagging"]',
      )!,
    );
    expect(onReopenSubject).toHaveBeenCalledTimes(1);
    expect(onReopenSubject.mock.calls[0]?.[0]).toMatchObject({
      subject: tagSubject,
      previousRunId: "run-hist-2",
      reopenAttempt: 3,
      project: "/repo/t3code",
    });

    await userEvent.click(screen.container.querySelector('[data-prd-history-filter="needs_you"]')!);
    await expect.element(screen.getByText("Thread tagging")).toBeVisible();
    await expect.element(screen.getByText("Standalone legacy run")).not.toBeInTheDocument();

    await userEvent.fill(
      screen.container.querySelector("[data-prd-history-search]") as HTMLInputElement,
      "nonexistent-keyword",
    );
    await expect
      .element(screen.container.querySelector("[data-prd-history-no-match]") as HTMLElement)
      .toBeVisible();
  });
});
