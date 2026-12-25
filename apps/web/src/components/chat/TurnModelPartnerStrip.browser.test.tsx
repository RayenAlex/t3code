import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { emptyModelPartnerControlState } from "@t3tools/contracts/modelPartner";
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

it("shows a prototype mismatch with its differences instead of an independent pass", async () => {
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
          independentReviewPassed: false,
          reviewVerdict: "pass",
          prototypeReview: {
            verdict: "major_mismatch",
            mismatches: [{ blocking: true, description: "Delete button missing" }],
            checkedAt: "2026-12-25T07:00:00.000Z",
          },
          updatedAt: "2026-12-25T07:00:00.000Z",
        },
      },
    }),
  );

  await expect.element(screen.getByText("Prototype mismatch")).toBeInTheDocument();
  await expect.element(screen.getByText(/Delete button missing/)).toBeInTheDocument();
  await expect.element(screen.getByText("Independent review passed")).not.toBeInTheDocument();
  expect(
    document.querySelector('[data-partner-prototype-verdict="major_mismatch"]'),
  ).not.toBeNull();
});

it("shows Prototype match when the prototype matches and review passed, and hides when absent", async () => {
  const baseAcceptance = {
    items: [
      {
        id: "R1",
        text: "Delete button works",
        origin: "user" as const,
        requiredLevel: "L3" as const,
        status: "pass" as const,
        evidenceLevel: "L3" as const,
        evidenceSource: "reviewer_self" as const,
      },
    ],
    findings: [],
    independentReviewPassed: true,
    reviewVerdict: "pass" as const,
    updatedAt: "2026-12-25T07:00:00.000Z",
  };
  await using matched = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        acceptance: {
          ...baseAcceptance,
          prototypeReview: {
            verdict: "match",
            mismatches: [],
            checkedAt: "2026-12-25T07:00:00.000Z",
          },
        },
      },
    }),
  );
  await expect.element(matched.getByText("Prototype match")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-prototype-verdict="match"]')).not.toBeNull();

  await using absent = await render(
    strip({
      notice: "progress",
      state: { ...reviewedTurn, acceptance: baseAcceptance },
    }),
  );
  expect(absent.container.querySelector("[data-partner-prototype-verdict]")).toBeNull();
});

it("calls onIntervene with each intervention action when its button is clicked", async () => {
  const onIntervene = vi.fn();
  await using screen = await render(
    strip({ control: { ...emptyModelPartnerControlState(), bonusFixBudget: 2 }, onIntervene }),
  );

  const clicks = [
    ["Pause partner", "pause"],
    ["Add fix budget", "add_fix_budget"],
    ["Skip next review", "skip_review_once"],
    ["Stop auto mode", "stop"],
  ] as const;
  for (const [index, [name, action]] of clicks.entries()) {
    const button = screen.getByRole("button", { name, exact: true });
    expect(button.element().getAttribute("data-partner-intervention")).toBe(action);
    await button.click();
    expect(onIntervene).toHaveBeenCalledTimes(index + 1);
    expect(onIntervene).toHaveBeenLastCalledWith(action);
  }
  await expect.element(screen.getByText("+2")).toBeInTheDocument();
  expect(screen.container.querySelector('[data-partner-intervention="resume"]')).toBeNull();
});

it("offers resume instead of pause while paused, and resume when stopped", async () => {
  const pausedIntervene = vi.fn();
  await using paused = await render(
    strip({
      control: { ...emptyModelPartnerControlState(), paused: true },
      onIntervene: pausedIntervene,
    }),
  );
  await expect.element(paused.getByText("Partner paused")).toBeInTheDocument();
  expect(paused.container.querySelector('[data-partner-intervention="pause"]')).toBeNull();
  await paused.getByRole("button", { name: "Resume partner", exact: true }).click();
  expect(pausedIntervene).toHaveBeenCalledTimes(1);
  expect(pausedIntervene).toHaveBeenCalledWith("resume");

  const stoppedIntervene = vi.fn();
  await using stopped = await render(
    strip({
      control: { ...emptyModelPartnerControlState(), stopped: true },
      onIntervene: stoppedIntervene,
    }),
  );
  await expect.element(stopped.getByText("Auto mode stopped")).toBeInTheDocument();
  expect(stopped.container.querySelector('[data-partner-intervention="stop"]')).toBeNull();
  await stopped.getByRole("button", { name: "Resume partner", exact: true }).click();
  expect(stoppedIntervene).toHaveBeenCalledTimes(1);
  expect(stoppedIntervene).toHaveBeenCalledWith("resume");
});

it("shows the skip notice, disables buttons without permission, and hides without onIntervene", async () => {
  const onIntervene = vi.fn();
  await using allowed = await render(
    strip({
      control: { ...emptyModelPartnerControlState(), skipReviewCount: 1 },
      onIntervene,
    }),
  );
  await expect.element(allowed.getByText("Next review will be skipped")).toBeInTheDocument();

  await using gated = await render(
    strip({
      control: { ...emptyModelPartnerControlState(), skipReviewCount: 1 },
      onIntervene,
      canIntervene: false,
    }),
  );
  const gatedButtons = Array.from(
    gated.container.querySelectorAll<HTMLButtonElement>("button[data-partner-intervention]"),
  );
  expect(gatedButtons.length).toBe(4);
  for (const button of gatedButtons) expect(button.disabled).toBe(true);
  for (const name of ["Pause partner", "Add fix budget", "Skip next review", "Stop auto mode"]) {
    await expect.element(gated.getByRole("button", { name, exact: true })).toBeDisabled();
  }
  expect(onIntervene).not.toHaveBeenCalled();

  await using withoutHandler = await render(strip({ control: emptyModelPartnerControlState() }));
  expect(withoutHandler.container.querySelectorAll("[data-partner-intervention]").length).toBe(0);
  await expect.element(withoutHandler.getByText("Partner: Night shift")).toBeInTheDocument();
});

it("shows finding dimension tags for open findings and the prototype short hash", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: {
          items: [{ id: "R1", text: "Works", origin: "user", requiredLevel: "L1", status: "fail" }],
          findings: [
            {
              summary: "Mismatch on copy",
              severity: "blocking",
              dimension: "requirements",
              status: "open",
            },
            {
              summary: "Button contrast",
              severity: "non_blocking",
              dimension: "visual",
              status: "open",
            },
          ],
          independentReviewPassed: false,
          reviewVerdict: "changes_needed",
          prototypeHash: "deadbeefcafebabe",
          prototypeReview: {
            verdict: "match",
            mismatches: [],
            checkedAt: "2026-12-25T07:00:00.000Z",
          },
          updatedAt: "2026-12-25T07:00:00.000Z",
        },
      },
    }),
  );

  await expect.element(screen.getByText("Mismatch on copy")).toBeInTheDocument();
  await expect.element(screen.getByText("Button contrast")).toBeInTheDocument();
  expect(
    document.querySelector('[data-partner-finding-dimension="requirements"]')?.textContent,
  ).toBe("Requirements");
  expect(document.querySelector('[data-partner-finding-dimension="visual"]')?.textContent).toBe(
    "Visual",
  );
  expect(document.querySelector("[data-partner-prototype-hash]")?.textContent).toBe("#deadbeef");
});

it("prioritizes blocking findings ahead of suggestions and shows how many open findings are not listed", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: {
          items: [{ id: "R1", text: "Works", origin: "user", requiredLevel: "L1", status: "fail" }],
          findings: [
            { summary: "Nit one", severity: "non_blocking", dimension: "code", status: "open" },
            { summary: "Nit two", severity: "non_blocking", dimension: "code", status: "open" },
            { summary: "Nit three", severity: "non_blocking", dimension: "code", status: "open" },
            {
              summary: "Real blocker at the end",
              severity: "blocking",
              dimension: "code",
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
  await expect.element(screen.getByText("Real blocker at the end")).toBeInTheDocument();
  await expect.element(screen.getByText("Nit one")).toBeInTheDocument();
  await expect.element(screen.getByText("Nit two")).toBeInTheDocument();
  expect(
    document
      .querySelector("[data-partner-more-findings]")
      ?.getAttribute("data-partner-more-findings"),
  ).toBe("1");
  const items = Array.from(document.querySelectorAll('[data-partner-open-blockers="true"] li'));
  expect(items[0]?.textContent).toContain("Real blocker at the end");
});

it("omits prototype hash badge when prototypeHash is absent", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: {
          items: [{ id: "R1", text: "Works", origin: "user", requiredLevel: "L1", status: "pass" }],
          findings: [],
          independentReviewPassed: true,
          reviewVerdict: "pass",
          prototypeReview: {
            verdict: "match",
            mismatches: [],
            checkedAt: "2026-12-25T07:00:00.000Z",
          },
          updatedAt: "2026-12-25T07:00:00.000Z",
        },
      },
    }),
  );
  await expect.element(screen.getByText("Prototype match")).toBeInTheDocument();
  expect(document.querySelector("[data-partner-prototype-hash]")).toBeNull();
});
