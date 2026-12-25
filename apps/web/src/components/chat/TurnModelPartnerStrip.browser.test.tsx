import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { type ModelPartnerCatalog } from "./modelPartner.logic";
import { TurnModelPartnerStrip } from "./TurnModelPartnerStrip";
import type { TurnModelPartnerState } from "./turnModelPartner.logic";

const reviewerSelection = { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" };
const catalog: ModelPartnerCatalog = {
  instanceEntries: [],
  modelOptionsByInstance: new Map(),
};
const idleTurn: TurnModelPartnerState = {
  turnId: RunId.make("run:turn"),
  subagents: [],
  steps: [],
  hasCodeChanges: false,
  needsManualReview: false,
  canRequestManualReview: false,
  savablePartner: null,
};
const reviewedTurn: TurnModelPartnerState = {
  ...idleTurn,
  hasCodeChanges: true,
  steps: [
    { id: "implement", status: "done", roleTarget: { kind: "lead" } },
    {
      id: "review",
      status: "warn",
      roleTarget: { kind: "model", selection: reviewerSelection },
      subagentThreadId: ThreadId.make("thread:review"),
    },
  ],
};
const savable = {
  name: "Lead → Opus",
  implementer: { kind: "lead" } as const,
  reviewer: { kind: "model", selection: reviewerSelection } as const,
  reviewTrigger: "on-code-change" as const,
  maxFixRounds: 1 as const,
};

const strip = (overrides: Partial<Parameters<typeof TurnModelPartnerStrip>[0]>) => (
  <TurnModelPartnerStrip
    state={reviewedTurn}
    notice="review"
    partnerName="Night shift"
    catalog={catalog}
    onOpenThread={vi.fn()}
    onRunReviewer={vi.fn()}
    reviewerUnavailable={null}
    onSavePartner={vi.fn()}
    onDismiss={vi.fn()}
    resolve={mSource}
    {...overrides}
  />
);

it("offers the review a partner turn skipped, and starts it in one click", async () => {
  const onRunReviewer = vi.fn();
  await using screen = await render(
    strip({ state: { ...reviewedTurn, needsManualReview: true }, onRunReviewer }),
  );
  await expect.element(screen.getByText("Code changed, but no review ran.")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Run reviewer" }).click();
  expect(onRunReviewer).toHaveBeenCalledTimes(1);
});

it("does not start a review the partner's reviewer cannot run, and says what it lacks", async () => {
  const onRunReviewer = vi.fn();
  await using screen = await render(
    strip({
      state: { ...reviewedTurn, needsManualReview: true },
      onRunReviewer,
      reviewerUnavailable: "reviewer (claude-opus-4-6)",
    }),
  );
  await expect
    .element(
      screen.getByText(/Night shift needs reviewer \(claude-opus-4-6\) to review the changes\./),
    )
    .toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Run reviewer" })).toBeDisabled();
  expect(onRunReviewer).not.toHaveBeenCalled();
});

it("offers to keep a split a solo turn ran by hand", async () => {
  const onSavePartner = vi.fn();
  await using screen = await render(
    strip({
      state: { ...idleTurn, savablePartner: savable },
      notice: "save",
      partnerName: null,
      onSavePartner,
    }),
  );
  await screen.getByRole("button", { name: "Save partner" }).click();
  expect(onSavePartner).toHaveBeenCalledTimes(1);
});

it("opens the child thread of a partner step that ran as one", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(strip({ notice: "progress", onOpenThread }));
  await screen.getByRole("button", { name: "Review" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(ThreadId.make("thread:review"), undefined);
  // The lead's own step has no thread to open, so it is not a control.
  await expect.element(screen.getByRole("button", { name: "Implement" })).not.toBeInTheDocument();
});

it("opens a step that ran in a linked environment as a thread there", async () => {
  const onOpenThread = vi.fn();
  const laptop = EnvironmentId.make("environment:laptop");
  await using screen = await render(
    strip({
      notice: "progress",
      onOpenThread,
      state: {
        ...reviewedTurn,
        steps: reviewedTurn.steps.map((step) =>
          step.id === "review" ? { ...step, subagentEnvironmentId: laptop } : step,
        ),
      },
    }),
  );
  await screen.getByRole("button", { name: "Review" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(ThreadId.make("thread:review"), laptop);
});

it("renders a plan step and opens its child thread when clicked", async () => {
  const onOpenThread = vi.fn();
  const planThreadId = ThreadId.make("thread:plan");
  await using screen = await render(
    strip({
      notice: "progress",
      onOpenThread,
      state: {
        ...reviewedTurn,
        steps: [
          {
            id: "plan",
            status: "done",
            roleTarget: { kind: "model", selection: reviewerSelection },
            subagentThreadId: planThreadId,
          },
          ...reviewedTurn.steps,
        ],
      },
    }),
  );
  await screen.getByRole("button", { name: "Plan" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(planThreadId, undefined);
});

it("shows the lead fixing the review's findings itself as its own step, with no thread to open", async () => {
  const leadFix = (status: "done" | "running") =>
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [
          { id: "implement", status: "done", roleTarget: { kind: "lead" } },
          {
            id: "review",
            status: "done",
            roleTarget: { kind: "model", selection: reviewerSelection },
          },
          { id: "lead_fix", status, roleTarget: { kind: "lead" } },
        ],
      },
    });
  const leadFixStep = (screen: Awaited<ReturnType<typeof render>>) =>
    screen.container.querySelector<HTMLElement>('[data-model-partner-step="lead_fix"]');
  await using screen = await render(leadFix("done"));
  // The lead's own fix reads as its own step, labeled like every other one.
  const step = leadFixStep(screen);
  expect(step?.textContent).toBe("Lead fix");
  expect(step?.dataset.status).toBe("done");
  await expect.element(screen.getByText("Lead fix")).toBeInTheDocument();
  // The lead fixes in its own turn, so the step is not a control.
  await expect.element(screen.getByRole("button", { name: "Lead fix" })).not.toBeInTheDocument();

  await using running = await render(leadFix("running"));
  expect(leadFixStep(running)?.dataset.status).toBe("running");
});

it("keeps lead self-review turns neutral with an optional manual review button and no warning", async () => {
  const onRunReviewer = vi.fn();
  await using screen = await render(
    strip({
      notice: "progress",
      onRunReviewer,
      state: {
        ...idleTurn,
        hasCodeChanges: true,
        needsManualReview: false,
        canRequestManualReview: true,
        steps: [
          { id: "implement", status: "done", roleTarget: { kind: "lead" } },
          { id: "review", status: "idle", roleTarget: { kind: "lead" } },
        ],
      },
    }),
  );
  await expect.element(screen.getByText("Partner: Night shift")).toBeInTheDocument();
  await expect
    .element(screen.getByText("Code changed, but no review ran."))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Run reviewer" }).click();
  expect(onRunReviewer).toHaveBeenCalledTimes(1);
});

it("says nothing about a turn with nothing to show", async () => {
  await using screen = await render(strip({ state: idleTurn, notice: null, partnerName: null }));
  expect(screen.container.textContent).toBe("");
});

it("shows open acceptance failures with evidence levels and sources instead of a pass", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: {
          items: [
            {
              id: "R1",
              text: "Delete button works",
              origin: "user",
              requiredLevel: "L3",
              status: "fail",
              evidenceLevel: "L3",
              evidenceSource: "reviewer_self",
            },
            {
              id: "R2",
              text: "Button stays visible at narrow widths",
              origin: "engineering",
              requiredLevel: "L3",
              status: "unverified",
              evidenceLevel: "L1",
              evidenceSource: "implementer_report",
            },
          ],
          findings: [
            {
              summary: "Delete missing",
              severity: "blocking",
              dimension: "requirements",
              status: "open",
            },
          ],
          independentReviewPassed: false,
          reviewVerdict: "changes_needed",
          updatedAt: "2026-12-25T07:00:00.000Z",
        },
      },
    }),
  );

  await expect.element(screen.getByText("Acceptance not yet met")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-acceptance-status="passed"]')).toBeNull();
  await expect.element(screen.getByText("Independent review passed")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Added check")).toBeInTheDocument();
  await expect.element(screen.getByText("Implementer report")).toBeInTheDocument();
  await expect.element(screen.getByText("Delete missing")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-criterion="R2"]')?.getAttribute("data-status")).toBe(
    "unverified",
  );
});

it("shows independent review passed only when the server marks it passed, and hides when absent", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: {
          items: [
            {
              id: "R1",
              text: "Delete button works",
              origin: "user",
              requiredLevel: "L3",
              status: "pass",
              evidenceLevel: "L3",
              evidenceSource: "reviewer_self",
            },
          ],
          findings: [],
          independentReviewPassed: true,
          reviewVerdict: "pass",
          updatedAt: "2026-12-25T07:00:00.000Z",
        },
      },
    }),
  );
  await expect.element(screen.getByText("Independent review passed")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-acceptance-status="passed"]')).not.toBeNull();
});

it("hides the acceptance block when no review task carries a snapshot", async () => {
  await using screen = await render(strip({ notice: "progress" }));
  await expect.element(screen.getByText("Review")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-acceptance="true"]')).toBeNull();
});
