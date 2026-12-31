import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  emptyModelPartnerControlState,
  type ModelPartnerAcceptanceSnapshot,
  type ModelPartnerFindingItem,
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useMessages } from "gt-react";

// The pet's pills are sized by the app's styles, which a whole-text check has to measure.
import "~/index.css";

import { render } from "../../../test/render";
import { type ModelPartnerCatalog } from "./modelPartner.logic";
import { ComposerPartnerPet } from "./ComposerPartnerPet";
import { describePartnerDisplay, TurnModelPartnerStrip } from "./TurnModelPartnerStrip";
import type {
  PartnerPose,
  TurnModelPartnerState,
  TurnPartnerPresentation,
} from "./turnModelPartner.logic";
import type { ComposerModelPartner } from "./useComposerModelPartner";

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
const preset: ModelPartnerPreset = {
  id: ModelPartnerPresetId.make("night-shift"),
  name: "Night Shift",
  implementer: { kind: "lead" },
  reviewer: savable.reviewer,
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};
const binding: ThreadModelPartnerBinding = {
  presetId: preset.id,
  name: preset.name,
  implementer: preset.implementer,
  reviewer: preset.reviewer,
  reviewTrigger: preset.reviewTrigger,
  maxFixRounds: preset.maxFixRounds,
};

function makePartner(overrides: Partial<ComposerModelPartner> = {}): ComposerModelPartner {
  return {
    enabled: true,
    activePartner: null,
    draftFollowsDefault: true,
    availability: {
      status: "ready",
      missingRoles: [],
      unverifiedRoles: [],
      sameModelWarning: false,
    },
    availabilityOf: vi.fn(),
    presets: [preset],
    defaultPresetId: preset.id,
    sendPartner: undefined,
    activeSummary: null,
    unavailableModels: null,
    selectPartner: vi.fn(),
    selectPreset: vi.fn(),
    followDefault: vi.fn(),
    ...overrides,
  };
}

const turn = (overrides: Partial<TurnPartnerPresentation> = {}): TurnPartnerPresentation => ({
  state: reviewedTurn,
  notice: "review",
  partnerName: "Night shift",
  catalog,
  onOpenThread: vi.fn(),
  onRunReviewer: vi.fn(),
  reviewerUnavailable: null,
  onSavePartner: vi.fn(),
  onDismiss: vi.fn(),
  control: null,
  onIntervene: vi.fn(),
  canIntervene: true,
  ...overrides,
});

const strip = (overrides: Partial<TurnPartnerPresentation> = {}) => (
  <TurnModelPartnerStrip turn={turn(overrides)} />
);

type Screen = Awaited<ReturnType<typeof render>>;

/** The strip starts folded; its details open from the Expand button, as a person opens them. */
const expand = async (screen: Screen) => {
  await screen.getByRole("button", { name: "Expand" }).click();
};
const openAcceptance = async (screen: Screen) => {
  await expand(screen);
  await screen.getByRole("tab", { name: /^Acceptance/ }).click();
};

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
  await expect
    .element(screen.getByText("This turn split the work by hand. Keep it as a model partner?"))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Save partner" }).click();
  expect(onSavePartner).toHaveBeenCalledTimes(1);
});

it("starts folded and opens its details from the expand button, naming the state either way", async () => {
  await using screen = await render(strip({ notice: "progress" }));
  const pill = screen.getByRole("button", { name: "Partner: Night shift" });
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("button", { name: "Expand" }))
    .toHaveAttribute("aria-expanded", "false");
  // Folded, the steps are not in the document at all rather than hidden.
  expect(screen.container.querySelector("[data-model-partner-step]")).toBeNull();

  await screen.getByRole("button", { name: "Expand" }).click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(screen.getByRole("button", { name: "Collapse" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Review")).toBeInTheDocument();

  await screen.getByRole("button", { name: "Collapse" }).click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  expect(screen.container.querySelector("[data-model-partner-step]")).toBeNull();
});

it("folds again when the caller keys it to another turn", async () => {
  await using screen = await render(<TurnModelPartnerStrip key="turn:one" turn={turn()} />);
  await expand(screen);
  expect(screen.container.querySelector("[data-model-partner-step]")).not.toBeNull();
  await screen.rerender(<TurnModelPartnerStrip key="turn:two" turn={turn()} />);
  await expect
    .element(screen.getByRole("button", { name: "Expand" }))
    .toHaveAttribute("aria-expanded", "false");
  expect(screen.container.querySelector("[data-model-partner-step]")).toBeNull();
});

it("opens the child thread of a partner step that ran as one", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(strip({ notice: "progress", onOpenThread }));
  await expand(screen);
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
  await expand(screen);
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
  await expand(screen);
  await screen.getByRole("button", { name: "Plan" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(planThreadId, undefined);
});

it("shows the lead fixing the review's findings itself as its own step, with no thread to open", async () => {
  const leadFix = (status: "done" | "running") => (
    <TurnModelPartnerStrip
      turn={turn({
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
      })}
    />
  );
  const leadFixStep = (screen: Screen) =>
    screen.container.querySelector<HTMLElement>('[data-model-partner-step="lead_fix"]');
  await using screen = await render(leadFix("done"));
  await expand(screen);
  // The lead's own fix reads as its own step, labeled like every other one.
  const step = leadFixStep(screen);
  expect(step?.textContent).toBe("Lead fix");
  expect(step?.dataset.status).toBe("done");
  await expect.element(screen.getByText("Lead fix")).toBeInTheDocument();
  // The lead fixes in its own turn, so the step is not a control.
  await expect.element(screen.getByRole("button", { name: "Lead fix" })).not.toBeInTheDocument();

  await using running = await render(leadFix("running"));
  // The strip names what is happening before anything is opened.
  await expect
    .element(running.getByText("Lead is fixing the review's findings…"))
    .toBeInTheDocument();
  await expand(running);
  expect(leadFixStep(running)?.dataset.status).toBe("running");
});

it("labels lead work honestly when no implementer subagent has started yet", async () => {
  const implementStep = (screen: Screen) =>
    screen.container.querySelector<HTMLElement>('[data-model-partner-step="implement"]');

  await using unstarted = await render(
    strip({
      notice: "progress",
      state: {
        ...idleTurn,
        steps: [
          {
            id: "implement",
            status: "running",
            roleTarget: { kind: "model", selection: reviewerSelection },
          },
        ],
      },
    }),
  );
  await expect.element(unstarted.getByText("Lead working…")).toBeInTheDocument();
  await expect.element(unstarted.getByText("Implement running…")).not.toBeInTheDocument();
  await expand(unstarted);
  expect(implementStep(unstarted)?.dataset.status).toBe("idle");

  await using leadImpl = await render(
    strip({
      notice: "progress",
      state: {
        ...idleTurn,
        steps: [{ id: "implement", status: "running", roleTarget: { kind: "lead" } }],
      },
    }),
  );
  await expect.element(leadImpl.getByText("Lead working…")).toBeInTheDocument();
  await expand(leadImpl);
  expect(implementStep(leadImpl)?.dataset.status).toBe("running");

  await using delegated = await render(
    strip({
      notice: "progress",
      state: {
        ...idleTurn,
        steps: [
          {
            id: "implement",
            status: "running",
            roleTarget: { kind: "model", selection: reviewerSelection },
            subagentThreadId: ThreadId.make("thread:impl-1"),
          },
        ],
      },
    }),
  );
  await expect.element(delegated.getByText("Implement running…")).toBeInTheDocument();
  await expand(delegated);
  expect(implementStep(delegated)?.dataset.status).toBe("running");

  await using reviewing = await render(
    strip({
      notice: "progress",
      state: {
        ...idleTurn,
        steps: [
          {
            id: "implement",
            status: "running",
            roleTarget: { kind: "model", selection: reviewerSelection },
          },
          {
            id: "review",
            status: "running",
            roleTarget: { kind: "model", selection: reviewerSelection },
            subagentThreadId: ThreadId.make("thread:review-1"),
          },
        ],
      },
    }),
  );
  await expect.element(reviewing.getByText("Review running…")).toBeInTheDocument();
  await expand(reviewing);
  expect(implementStep(reviewing)?.dataset.status).toBe("idle");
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
  await expect
    .element(screen.getByRole("button", { name: "Partner: Night shift" }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByText("Code changed, but no review ran."))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Run reviewer" }).click();
  expect(onRunReviewer).toHaveBeenCalledTimes(1);
});

it("says nothing about a turn with nothing to show", async () => {
  await using screen = await render(<TurnModelPartnerStrip turn={null} partner={makePartner()} />);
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
  // Folded, the strip still says how much is open.
  await expect.element(screen.getByText("1 open blocker")).toBeInTheDocument();

  await openAcceptance(screen);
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
  // Folded, the strip reports the pass in its own words; the review's verdict opens with the tab.
  await expect.element(screen.getByText("Turn finished with a passing review")).toBeInTheDocument();
  await expect.element(screen.getByText("Independent review passed")).not.toBeInTheDocument();

  await openAcceptance(screen);
  await expect.element(screen.getByText("Independent review passed")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-acceptance-status="passed"]')).not.toBeNull();
});

it("hides the acceptance block when no review task carries a snapshot", async () => {
  await using screen = await render(strip({ notice: "progress" }));
  await expand(screen);
  await expect.element(screen.getByText("Review")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-acceptance="true"]')).toBeNull();
  await expect.element(screen.getByRole("tab", { name: /^Acceptance/ })).not.toBeInTheDocument();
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
  await openAcceptance(screen);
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
  await openAcceptance(matched);
  await expect.element(matched.getByText("Prototype match")).toBeInTheDocument();
  expect(document.querySelector('[data-partner-prototype-verdict="match"]')).not.toBeNull();

  await using absent = await render(
    strip({
      notice: "progress",
      state: { ...reviewedTurn, acceptance: baseAcceptance },
    }),
  );
  await openAcceptance(absent);
  expect(absent.container.querySelector("[data-partner-prototype-verdict]")).toBeNull();
});

it("calls onIntervene with each intervention action when its button is clicked", async () => {
  const onIntervene = vi.fn();
  await using screen = await render(
    strip({ control: { ...emptyModelPartnerControlState(), bonusFixBudget: 2 }, onIntervene }),
  );
  await expand(screen);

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
  // The pause shows on the strip before anything is opened.
  await expect.element(paused.getByText("Partner paused")).toBeInTheDocument();
  await expand(paused);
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
  await expand(stopped);
  expect(stopped.container.querySelector('[data-partner-intervention="stop"]')).toBeNull();
  await stopped.getByRole("button", { name: "Resume partner", exact: true }).click();
  expect(stoppedIntervene).toHaveBeenCalledTimes(1);
  expect(stoppedIntervene).toHaveBeenCalledWith("resume");
});

it("shows the skip notice, disables buttons without permission, and hides without a partner run", async () => {
  const onIntervene = vi.fn();
  await using allowed = await render(
    strip({
      control: { ...emptyModelPartnerControlState(), skipReviewCount: 1 },
      onIntervene,
    }),
  );
  await expand(allowed);
  await expect.element(allowed.getByText("Next review will be skipped")).toBeInTheDocument();

  await using gated = await render(
    strip({
      control: { ...emptyModelPartnerControlState(), skipReviewCount: 1 },
      onIntervene,
      canIntervene: false,
    }),
  );
  await expand(gated);
  const gatedButtons = Array.from(
    gated.container.querySelectorAll<HTMLButtonElement>("button[data-partner-intervention]"),
  );
  expect(gatedButtons.length).toBe(4);
  for (const button of gatedButtons) expect(button.disabled).toBe(true);
  for (const name of ["Pause partner", "Add fix budget", "Skip next review", "Stop auto mode"]) {
    await expect.element(gated.getByRole("button", { name, exact: true })).toBeDisabled();
  }
  expect(onIntervene).not.toHaveBeenCalled();

  // A turn that is over has no partner run to intervene in.
  await using over = await render(strip({ notice: "progress", control: null }));
  await expand(over);
  expect(over.container.querySelectorAll("[data-partner-intervention]").length).toBe(0);
  await expect
    .element(over.getByRole("button", { name: "Partner: Night shift" }))
    .toBeInTheDocument();
});

const stripWithAcceptance = (
  acceptance: ModelPartnerAcceptanceSnapshot,
  overrides: Partial<TurnPartnerPresentation> = {},
) =>
  strip({
    notice: "progress",
    state: {
      ...reviewedTurn,
      steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
      acceptance,
    },
    ...overrides,
  });

const lowCostAdvisory = (index: number): ModelPartnerFindingItem => ({
  findingId: `F-low-${index}`,
  summary: `Advisory cleanup ${index}`,
  severity: "non_blocking",
  reportedSeverity: "blocking",
  riskTier: "low_cost",
  calibrationReason: "low_cost_advisory",
  dimension: "code",
  status: "open",
});

it("shows calibrated verdict notes with the original verdict and effective pass/fail status", async () => {
  const baseAcceptance: ModelPartnerAcceptanceSnapshot = {
    items: [{ id: "R1", text: "Works", origin: "user", requiredLevel: "L2", status: "pass" }],
    findings: [lowCostAdvisory(1)],
    independentReviewPassed: true,
    reviewVerdict: "changes_needed",
    calibratedReviewVerdict: "pass",
    updatedAt: "2026-12-30T07:00:00.000Z",
  };

  await using passedScreen = await render(stripWithAcceptance(baseAcceptance));
  // Folded strip and open acceptance tab both read the calibrated pass verdict, never raw changes_needed.
  await expect
    .element(passedScreen.getByText("Turn finished with a passing review"))
    .toBeInTheDocument();
  await expect
    .element(passedScreen.getByText("Code changed, but no review ran."))
    .not.toBeInTheDocument();
  await openAcceptance(passedScreen);
  await expect.element(passedScreen.getByText("Independent review passed")).toBeInTheDocument();
  await expect.element(passedScreen.getByText("Passed with advice only")).toBeInTheDocument();
  await expect
    .element(passedScreen.getByText("Original verdict: Changes needed"))
    .toBeInTheDocument();
  expect(
    passedScreen.container.querySelector('[data-partner-verdict-calibrated="pass"]'),
  ).not.toBeNull();
  expect(
    passedScreen.container.querySelector('[data-partner-finding-calibration="low_cost_advisory"]')
      ?.textContent,
  ).toBe("Downgraded to advice");
  expect(
    passedScreen.container
      .querySelector('[data-partner-acceptance="true"]')
      ?.getAttribute("data-partner-acceptance-status"),
  ).toBe("passed");

  // Reverse calibration (pass -> changes_needed) keeps an open calibrated blocker unmet.
  const downgradedAcceptance: ModelPartnerAcceptanceSnapshot = {
    ...baseAcceptance,
    findings: [
      {
        findingId: "F-high-1",
        summary: "Balance can go negative under retry",
        severity: "blocking",
        reportedSeverity: "non_blocking",
        riskTier: "high_cost",
        calibrationReason: "high_cost_repro",
        dimension: "code",
        status: "open",
        reproduction: "Retry transfer twice concurrently",
      },
      {
        findingId: "F-prior-1",
        summary: "Session token still logged in plaintext",
        severity: "blocking",
        calibrationReason: "prior_blocker",
        dimension: "code",
        status: "open",
      },
    ],
    independentReviewPassed: false,
    reviewVerdict: "pass",
    calibratedReviewVerdict: "changes_needed",
  };
  await using unmetScreen = await render(stripWithAcceptance(downgradedAcceptance));
  await expect.element(unmetScreen.getByText("2 open blockers")).toBeInTheDocument();
  await openAcceptance(unmetScreen);
  await expect.element(unmetScreen.getByText("Acceptance not yet met")).toBeInTheDocument();
  await expect.element(unmetScreen.getByText("Original verdict: Passed")).toBeInTheDocument();
  await expect.element(unmetScreen.getByText("Passed with advice only")).not.toBeInTheDocument();
  expect(
    unmetScreen.container.querySelector('[data-partner-verdict-calibrated="changes_needed"]'),
  ).not.toBeNull();

  const riskBadges = Array.from(
    unmetScreen.container.querySelectorAll("[data-partner-finding-risk='high_cost']"),
  ).map((node) => node.textContent);
  expect(riskBadges).toEqual(["High cost"]);
  expect(
    unmetScreen.container.querySelector('[data-partner-finding-calibration="high_cost_repro"]')
      ?.textContent,
  ).toBe("High cost");
  expect(
    unmetScreen.container.querySelector('[data-partner-finding-calibration="prior_blocker"]')
      ?.textContent,
  ).toBe("Still blocking");

  // Sorting puts open blockers ahead of downgraded advice, which comes ahead of other suggestions.
  const rows = Array.from(
    unmetScreen.container.querySelectorAll('[data-partner-open-blockers="true"] li'),
  ).map((node) => node.textContent ?? "");
  expect(rows[0]).toContain("Balance can go negative under retry");
  expect(rows[1]).toContain("Session token still logged in plaintext");
});

it("expands the more-open-findings toggle to reveal a fourth downgraded finding and collapses again", async () => {
  const findings: ReadonlyArray<ModelPartnerFindingItem> = [
    { summary: "Plain nit", severity: "non_blocking", dimension: "code", status: "open" },
    lowCostAdvisory(1),
    lowCostAdvisory(2),
    lowCostAdvisory(3),
    lowCostAdvisory(4),
  ];
  const acceptance: ModelPartnerAcceptanceSnapshot = {
    items: [{ id: "R1", text: "Works", origin: "user", requiredLevel: "L2", status: "fail" }],
    findings,
    independentReviewPassed: false,
    reviewVerdict: "changes_needed",
    updatedAt: "2026-12-30T07:00:00.000Z",
  };
  await using screen = await render(stripWithAcceptance(acceptance));
  await openAcceptance(screen);

  const moreButton = screen.getByRole("button", { name: "And 2 more open findings" });
  expect(moreButton.element().getAttribute("data-partner-more-findings")).toBe("2");
  await expect.element(moreButton).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Advisory cleanup 1")).toBeInTheDocument();
  await expect.element(screen.getByText("Advisory cleanup 2")).toBeInTheDocument();
  await expect.element(screen.getByText("Advisory cleanup 3")).toBeInTheDocument();
  expect(screen.container.textContent).not.toContain("Advisory cleanup 4");

  await moreButton.click();
  await expect
    .element(screen.getByRole("button", { name: "Show fewer" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Advisory cleanup 4")).toBeInTheDocument();
  await expect.element(screen.getByText("Plain nit")).toBeInTheDocument();
  expect(
    document
      .querySelector("[data-partner-more-findings]")
      ?.getAttribute("data-partner-more-findings"),
  ).toBe("2");

  await screen.getByRole("button", { name: "Show fewer" }).click();
  await expect
    .element(screen.getByRole("button", { name: "And 2 more open findings" }))
    .toHaveAttribute("aria-expanded", "false");
  expect(screen.container.textContent).not.toContain("Advisory cleanup 4");
});

it.each([
  {
    locale: "en",
    expandLabel: "Expand",
    blockersTabPattern: /^Open blockers/,
    toggleName: "Reproducible counterexample",
    highCostLabel: "High cost",
    reproduction:
      "With 200 concurrent transfers and 500ms latency, the second write overwrites the first balance: expected 150, got 100. Repeat with GET /balance after retry.",
  },
  {
    locale: "zh",
    expandLabel: "展开",
    blockersTabPattern: /^未解决阻断/,
    toggleName: "可复现反例",
    highCostLabel: "高代价",
    reproduction:
      "在并发写入 200 条记录且网络延迟超过 500ms 时，第二个事务覆盖第一个事务的余额：期望余额为 150，实际余额为 100。重试后再次查询余额即可稳定复现该数据错误。",
  },
] as const)(
  "toggles a keyboard-accessible reproducible counterexample inside the fixed blocker panel in $locale on a narrow viewport",
  async ({ locale, expandLabel, blockersTabPattern, toggleName, highCostLabel, reproduction }) => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    await page.viewport(360, 740);
    try {
      const acceptance: ModelPartnerAcceptanceSnapshot = {
        items: [],
        findings: [
          {
            summary: "Concurrent balance overwrite loses committed updates",
            severity: "blocking",
            dimension: "code",
            status: "open",
            riskTier: "high_cost",
            calibrationReason: "high_cost_repro",
            reproduction,
          },
        ],
        independentReviewPassed: false,
        reviewVerdict: "changes_needed",
        updatedAt: "2026-12-30T07:00:00.000Z",
      };
      const container = document.createElement("div");
      container.style.width = "360px";
      await using screen = await render(stripWithAcceptance(acceptance), { container, locale });

      await screen.getByRole("button", { name: expandLabel, exact: true }).click();
      await screen.getByRole("tab", { name: blockersTabPattern }).click();

      expect(screen.container.textContent).toContain(highCostLabel);
      const panel = screen.container.querySelector<HTMLElement>("[role='tabpanel']")!;
      expect(panel.className).toContain("h-30.5");
      const heightBefore = panel.getBoundingClientRect().height;
      expect(heightBefore).toBeGreaterThan(100);
      expect(screen.container.querySelector("[data-partner-finding-reproduction]")).toBeNull();

      const toggle = screen.getByRole("button", { name: toggleName });
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      toggle.element().focus();
      expect(document.activeElement).toBe(toggle.element());

      await userEvent.keyboard("{Enter}");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      const reproNode = screen.container.querySelector<HTMLElement>(
        '[data-partner-finding-reproduction="true"]',
      );
      expect(reproNode).not.toBeNull();
      expect(reproNode?.textContent).toContain(reproduction);
      await expect.element(screen.getByText(reproduction, { exact: false })).toBeInTheDocument();

      // The fixed drawer never grows over the thread and nothing overflows horizontally.
      expect(Math.abs(panel.getBoundingClientRect().height - heightBefore)).toBeLessThanOrEqual(1);
      expect(panel.scrollHeight).toBeLessThanOrEqual(panel.clientHeight + 1);
      expect(reproNode!.scrollWidth).toBeLessThanOrEqual(reproNode!.clientWidth + 1);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

      // Space toggles it closed again without losing focus on the control.
      await userEvent.keyboard(" ");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.container.querySelector("[data-partner-finding-reproduction]")).toBeNull();
    } finally {
      await page.viewport(originalWidth, originalHeight);
    }
  },
);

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
  await openAcceptance(screen);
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
  await openAcceptance(screen);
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
  await openAcceptance(screen);
  await expect.element(screen.getByText("Prototype match")).toBeInTheDocument();
  expect(document.querySelector("[data-partner-prototype-hash]")).toBeNull();
});

const threeBlockers: ReadonlyArray<ModelPartnerFindingItem> = [
  {
    summary: "Delete missing",
    severity: "blocking",
    dimension: "requirements",
    status: "open",
  },
  {
    summary: "Contrast too low",
    severity: "blocking",
    dimension: "visual",
    status: "open",
  },
  {
    summary: "Tap target too small",
    severity: "blocking",
    dimension: "interaction",
    status: "open",
  },
];
const acceptanceWith = (findings: ReadonlyArray<ModelPartnerFindingItem>) => ({
  items: [],
  findings,
  independentReviewPassed: false,
  reviewVerdict: "changes_needed" as const,
  updatedAt: "2026-12-25T07:00:00.000Z",
});

it("counts only the findings the review left open and blocking, never a prototype difference", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: {
          ...acceptanceWith([
            threeBlockers[0]!,
            { ...threeBlockers[1]!, status: "resolved" },
            {
              summary: "Nit",
              severity: "non_blocking",
              dimension: "code",
              status: "open",
            },
          ]),
          prototypeReview: {
            verdict: "major_mismatch",
            mismatches: [{ blocking: true, description: "Delete button missing" }],
            checkedAt: "2026-12-25T07:00:00.000Z",
          },
        },
      },
    }),
  );
  await expect.element(screen.getByText("1 open blocker")).toBeInTheDocument();
  await expand(screen);
  expect(document.querySelector('[data-partner-tab-count="blockers"]')?.textContent).toBe("1");
});

it("pages open blockers one at a time within a fixed stack, never past either end, or as a list", async () => {
  await using screen = await render(
    strip({
      notice: "progress",
      state: {
        ...reviewedTurn,
        steps: [{ id: "implement", status: "done", roleTarget: { kind: "lead" } }],
        acceptance: acceptanceWith(threeBlockers),
      },
    }),
  );
  await expand(screen);
  await expect.element(screen.getByText("2 open blockers")).not.toBeInTheDocument();
  await expect.element(screen.getByText("3 open blockers")).toBeInTheDocument();
  await screen.getByRole("tab", { name: /^Open blockers/ }).click();

  const panel = () => document.querySelector<HTMLElement>("[role=tabpanel]");
  const position = () => panel()?.querySelector("span.tabular-nums")?.textContent;
  expect(position()).toBe("1 / 3");
  await expect.element(screen.getByText("Delete missing")).toBeInTheDocument();
  // The stack holds its height whichever finding shows, so it never grows over the thread.
  expect(panel()?.className).toContain("h-30.5");
  await expect.element(screen.getByRole("button", { name: "Previous blocker" })).toBeDisabled();

  await screen.getByRole("button", { name: "Next blocker" }).click();
  expect(position()).toBe("2 / 3");
  await expect.element(screen.getByText("Contrast too low")).toBeInTheDocument();
  await expect.element(screen.getByText("Delete missing")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Next blocker" }).click();
  expect(position()).toBe("3 / 3");
  await expect.element(screen.getByRole("button", { name: "Next blocker" })).toBeDisabled();
  // Past the last finding the page stays on it: there is no fourth to show.
  await expect.element(screen.getByText("Tap target too small")).toBeInTheDocument();

  await screen.getByRole("button", { name: "Previous blocker" }).click();
  await screen.getByRole("button", { name: "Previous blocker" }).click();
  expect(position()).toBe("1 / 3");

  await screen.getByRole("button", { name: "List" }).click();
  for (const summary of ["Delete missing", "Contrast too low", "Tap target too small"]) {
    await expect.element(screen.getByText(summary)).toBeInTheDocument();
  }
  expect(panel()?.className).toContain("h-30.5");
  // A row picked from the list opens in the stack.
  await screen.getByRole("button", { name: /Contrast too low/ }).click();
  expect(position()).toBe("2 / 3");
  await expect.element(screen.getByText("Delete missing")).not.toBeInTheDocument();
});

it("keys duplicate-summary blockers by findingId and shows redesign and stalled-wave hints ahead of a stale pass", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const duplicateFindings: ReadonlyArray<ModelPartnerFindingItem> = [
      {
        findingId: "F1",
        summary: "Validation guard fails",
        severity: "blocking",
        dimension: "code",
        status: "open",
        stalledRounds: 2,
      },
      {
        findingId: "F2",
        summary: "Validation guard fails",
        severity: "blocking",
        dimension: "code",
        status: "open",
      },
    ];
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
                text: "Guard holds",
                origin: "user",
                requiredLevel: "L2",
                status: "pass",
                evidenceLevel: "L2",
                evidenceSource: "reviewer_self",
              },
            ],
            findings: duplicateFindings,
            independentReviewPassed: true,
            redesignRequired: true,
            reviewVerdict: "pass",
            updatedAt: "2026-12-29T00:00:00.000Z",
          },
        },
      }),
    );

    // redesignRequired and open blockers block the passing state even when independentReviewPassed is true.
    await expect.element(screen.getByText("2 open blockers")).toBeInTheDocument();
    await expect.element(screen.getByText("Design review needed")).toBeInTheDocument();
    await expect.element(screen.getByText("All done!")).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Turn finished with a passing review"))
      .not.toBeInTheDocument();

    await expand(screen);
    await screen.getByRole("tab", { name: /^Open blockers/ }).click();
    await expect
      .element(screen.getByText("This blocker persists after 2 repair waves."))
      .toBeInTheDocument();
    expect(
      document.querySelector('[role="tabpanel"] [data-partner-redesign-required="true"]')
        ?.textContent,
    ).toBe("Design review needed");

    await screen.getByRole("button", { name: "List" }).click();
    const listItems = document.querySelectorAll('[role="tabpanel"] li');
    expect(listItems.length).toBe(2);
    await expect
      .element(screen.getByText("This blocker persists after 2 repair waves."))
      .toBeInTheDocument();
    expect(
      document.querySelector('[role="tabpanel"] [data-partner-redesign-required="true"]')
        ?.textContent,
    ).toBe("Design review needed");

    await screen.getByRole("tab", { name: /^Acceptance/ }).click();
    await expect.element(screen.getByText("Acceptance not yet met")).toBeInTheDocument();
    await expect.element(screen.getByText("Independent review passed")).not.toBeInTheDocument();
    expect(document.querySelector('[data-partner-acceptance-status="passed"]')).toBeNull();
    const compactItems = document.querySelectorAll('[data-partner-open-blockers="true"] li');
    expect(compactItems.length).toBe(2);
    expect(
      document.querySelector(
        '[data-partner-open-blockers="true"] [data-partner-redesign-required="true"]',
      )?.textContent,
    ).toBe("Design review needed");
    await expect
      .element(screen.getByText("This blocker persists after 2 repair waves."))
      .toBeInTheDocument();

    const duplicateKeyWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === "string" && arg.includes("same key")),
    );
    expect(duplicateKeyWarnings).toEqual([]);
  } finally {
    errorSpy.mockRestore();
  }
});

it("shows the partner in use on its own when the turn has nothing to show, and switches to solo", async () => {
  const partner = makePartner({ activePartner: binding, activeSummary: "Lead → Opus" });
  await using screen = await render(<TurnModelPartnerStrip turn={null} partner={partner} />);
  // Nothing to open, so the identity pill is a label rather than a control.
  await expect.element(screen.getByText("Night Shift")).toBeInTheDocument();
  await expect.element(screen.getByText("Lead → Opus")).toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Expand" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("keeps one strip for a partner with a turn, and moves switching to solo into its details", async () => {
  const partner = makePartner({ activePartner: binding, activeSummary: "Lead → Opus" });
  await using screen = await render(<TurnModelPartnerStrip turn={turn()} partner={partner} />);
  expect(screen.container.querySelectorAll('[data-model-partner-strip="true"]').length).toBe(1);
  expect(screen.container.querySelectorAll("[data-composer-banner-stack]").length).toBe(0);
  // Folded, the review the turn owes is the one action.
  await expect
    .element(screen.getByRole("button", { name: "Switch to solo" }))
    .not.toBeInTheDocument();
  await expand(screen);
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("warns without blocking when the partner in use cannot run here, and offers a one-click switch to solo", async () => {
  const partner = makePartner({
    activePartner: binding,
    availability: {
      status: "unavailable",
      missingRoles: [{ role: "reviewer", selection: reviewerSelection }],
      unverifiedRoles: [],
      sameModelWarning: false,
    },
    activeSummary: "Lead → Opus",
    unavailableModels: "reviewer (claude-opus-4-6)",
  });
  await using screen = await render(<TurnModelPartnerStrip turn={null} partner={partner} />);
  await expect
    .element(
      screen.getByText(
        /Night Shift is missing reviewer \(claude-opus-4-6\)\. You can still chat with the lead model\./,
      ),
    )
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("opens the controls of a partner run from a turn that has nothing else to show", async () => {
  const intervene = vi.fn();
  await using screen = await render(
    strip({
      state: idleTurn,
      notice: null,
      control: { ...emptyModelPartnerControlState(), paused: true },
      onIntervene: intervene,
    }),
  );
  await expect.element(screen.getByText("Partner paused")).toBeInTheDocument();
  expect(screen.container.querySelector("button[aria-label='Dismiss']")).toBeNull();
  await expand(screen);
  await screen.getByRole("button", { name: "Resume partner", exact: true }).click();
  expect(intervene).toHaveBeenCalledWith("resume");
});

/** What the pet is told of the same turn and partner the strip shows. */
function PetState(props: {
  readonly turn: TurnPartnerPresentation | null;
  readonly partner: ComposerModelPartner;
}) {
  const display = describePartnerDisplay(props.turn, props.partner, useMessages());
  return (
    <output
      data-testid="pet-state"
      data-tone={display.tone}
      data-pose={display.pose}
      data-busy={String(display.busy)}
      data-bubble={display.bubble ?? ""}
      data-plate={display.plate}
    />
  );
}

type PartnerState = {
  readonly tone: string;
  readonly pose: PartnerPose;
  readonly busy: boolean;
  readonly bubble: string | null;
  readonly plate: string;
};

function partnerStateCases() {
  const running = (id: "plan" | "implement" | "review" | "fix", started: boolean) => ({
    id,
    status: "running" as const,
    roleTarget: { kind: "model" as const, selection: reviewerSelection },
    ...(started ? { subagentThreadId: ThreadId.make(`thread:${id}`) } : {}),
  });
  const withSteps = (
    steps: TurnModelPartnerState["steps"],
    extra: Partial<TurnModelPartnerState> = {},
  ) => turn({ state: { ...idleTurn, steps, ...extra }, notice: "progress" });
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly turn: TurnPartnerPresentation | null;
    readonly partner?: Partial<ComposerModelPartner>;
    readonly text: string | null;
    readonly state: PartnerState;
  }> = [
    {
      name: "a model's implement step the lead has opened but not delegated",
      turn: withSteps([running("implement", false)]),
      text: "Lead working…",
      state: {
        tone: "info",
        pose: "thinking",
        busy: true,
        bubble: "Lead working…",
        plate: "Lead working…",
      },
    },
    {
      name: "an unstarted implement step beside a review at work",
      turn: withSteps([running("implement", false), running("review", true)]),
      text: "Review running…",
      state: {
        tone: "info",
        pose: "work-review",
        busy: true,
        bubble: "Reviewing…",
        plate: "Review",
      },
    },
    {
      name: "the lead implementing while the review runs beside it",
      turn: withSteps([
        { id: "implement", status: "running", roleTarget: { kind: "lead" } },
        running("review", true),
      ]),
      text: "Review running…",
      state: {
        tone: "info",
        pose: "work-review",
        busy: true,
        bubble: "Reviewing…",
        plate: "Review",
      },
    },
    {
      name: "the lead implementing while it fixes the review's findings",
      turn: withSteps([
        { id: "implement", status: "running", roleTarget: { kind: "lead" } },
        { id: "lead_fix", status: "running", roleTarget: { kind: "lead" } },
      ]),
      text: "Lead is fixing the review's findings…",
      state: {
        tone: "info",
        pose: "running",
        busy: true,
        bubble: "Lead fixing…",
        plate: "Lead fix",
      },
    },
    {
      name: "a delegated implementer",
      turn: withSteps([running("implement", true)]),
      text: "Implement running…",
      state: {
        tone: "info",
        pose: "running",
        busy: true,
        bubble: "Writing code…",
        plate: "Night shift",
      },
    },
    {
      name: "a plan at work",
      turn: withSteps([running("plan", true), running("implement", false)]),
      text: "Plan running…",
      state: { tone: "info", pose: "thinking", busy: true, bubble: "Planning…", plate: "Plan" },
    },
    {
      name: "a fix round",
      turn: withSteps([
        { id: "implement", status: "done", roleTarget: { kind: "lead" } },
        running("fix", true),
      ]),
      text: "Fix running…",
      state: { tone: "info", pose: "running", busy: true, bubble: "Fixing issues…", plate: "Fix" },
    },
    {
      name: "the lead fixing the review's findings",
      turn: withSteps([{ id: "lead_fix", status: "running", roleTarget: { kind: "lead" } }]),
      text: "Lead is fixing the review's findings…",
      state: {
        tone: "info",
        pose: "running",
        busy: true,
        bubble: "Lead fixing…",
        plate: "Lead fix",
      },
    },
    {
      name: "a paused partner run",
      turn: turn({
        state: idleTurn,
        notice: null,
        control: { ...emptyModelPartnerControlState(), paused: true },
      }),
      text: "Partner paused",
      state: {
        tone: "muted",
        pose: "idle-cute",
        busy: false,
        bubble: "Partner paused",
        plate: "Paused",
      },
    },
    {
      name: "a stopped partner run",
      turn: turn({
        state: idleTurn,
        notice: null,
        control: { ...emptyModelPartnerControlState(), stopped: true },
      }),
      text: "Auto mode stopped",
      state: {
        tone: "muted",
        pose: "idle-cute",
        busy: false,
        bubble: "Stopped",
        plate: "Stopped",
      },
    },
    {
      name: "a partner run with no step of its own yet",
      turn: turn({ state: idleTurn, notice: null, control: emptyModelPartnerControlState() }),
      text: null,
      state: {
        tone: "info",
        pose: "thinking",
        busy: true,
        bubble: "Working…",
        plate: "Night shift",
      },
    },
    {
      name: "a review the partner cannot run",
      turn: turn({
        state: { ...reviewedTurn, needsManualReview: true },
        reviewerUnavailable: "reviewer (claude-opus-4-6)",
      }),
      text: "Code changed, but no review ran.",
      state: {
        tone: "warn",
        pose: "failure",
        busy: false,
        bubble: "No reviewer",
        plate: "Needs attention",
      },
    },
    {
      name: "a review the turn skipped",
      turn: turn({ state: { ...reviewedTurn, needsManualReview: true } }),
      text: "Code changed, but no review ran.",
      state: {
        tone: "warn",
        pose: "failure",
        busy: false,
        bubble: "No review ran",
        plate: "Needs attention",
      },
    },
    {
      name: "a split worth keeping",
      turn: turn({
        state: { ...idleTurn, savablePartner: savable },
        notice: "save",
        partnerName: null,
      }),
      text: "This turn split the work by hand. Keep it as a model partner?",
      state: {
        tone: "ok",
        pose: "success",
        busy: false,
        bubble: "Save partner?",
        plate: "Saveable",
      },
    },
    {
      name: "a passing independent review",
      turn: turn({
        state: {
          ...reviewedTurn,
          acceptance: {
            ...acceptanceWith([]),
            independentReviewPassed: true,
            reviewVerdict: "pass",
          },
        },
        notice: "progress",
      }),
      text: "Turn finished with a passing review",
      state: { tone: "ok", pose: "success", busy: false, bubble: "All done!", plate: "Passed" },
    },
    {
      name: "redesign required overriding a stale pass",
      turn: turn({
        state: {
          ...reviewedTurn,
          acceptance: {
            ...acceptanceWith([]),
            independentReviewPassed: true,
            redesignRequired: true,
          },
        },
        notice: "progress",
      }),
      text: "Design review needed",
      state: {
        tone: "warn",
        pose: "failure",
        busy: false,
        bubble: "Needs attention",
        plate: "Needs attention",
      },
    },
    {
      name: "a verdict calibrated from changes_needed to pass",
      turn: turn({
        state: {
          ...reviewedTurn,
          acceptance: {
            ...acceptanceWith([]),
            independentReviewPassed: true,
            reviewVerdict: "changes_needed",
            calibratedReviewVerdict: "pass",
          },
        },
        notice: "progress",
      }),
      text: "Turn finished with a passing review",
      state: { tone: "ok", pose: "success", busy: false, bubble: "All done!", plate: "Passed" },
    },
    {
      name: "a verdict calibrated to changes_needed without open blockers",
      turn: turn({
        state: {
          ...reviewedTurn,
          acceptance: {
            ...acceptanceWith([lowCostAdvisory(1)]),
            independentReviewPassed: false,
            reviewVerdict: "pass",
            calibratedReviewVerdict: "changes_needed",
          },
        },
        notice: "progress",
      }),
      text: "Changes needed",
      state: {
        tone: "warn",
        pose: "failure",
        busy: false,
        bubble: "Needs attention",
        plate: "Needs attention",
      },
    },
    {
      name: "an open blocker",
      turn: turn({
        state: {
          ...reviewedTurn,
          acceptance: acceptanceWith([
            { summary: "It breaks", severity: "blocking", dimension: "code", status: "open" },
          ]),
        },
        notice: "progress",
      }),
      text: "1 open blocker",
      state: {
        tone: "warn",
        pose: "failure",
        busy: false,
        bubble: "Open blockers",
        plate: "Needs attention",
      },
    },
    {
      name: "a solo thread's finished turn",
      turn: withSteps([{ id: "implement", status: "done", roleTarget: { kind: "lead" } }]),
      text: null,
      state: { tone: "muted", pose: "sleep", busy: false, bubble: null, plate: "Night shift" },
    },
    {
      name: "a partner in use with no turn of its own",
      turn: null,
      partner: { activePartner: binding, activeSummary: "Lead → Opus" },
      text: "Lead → Opus",
      state: {
        tone: "info",
        pose: "idle-cute",
        busy: false,
        bubble: "Standing by",
        plate: "Night Shift",
      },
    },
    {
      name: "a partner in use that cannot run here",
      turn: null,
      partner: {
        activePartner: binding,
        activeSummary: "Lead → Opus",
        availability: {
          status: "unavailable",
          missingRoles: [{ role: "reviewer", selection: reviewerSelection }],
          unverifiedRoles: [],
          sameModelWarning: false,
        },
        unavailableModels: "reviewer (claude-opus-4-6)",
      },
      text: "Night Shift is missing reviewer (claude-opus-4-6). You can still chat with the lead model.",
      state: {
        tone: "warn",
        pose: "failure",
        busy: false,
        bubble: "Missing model",
        plate: "Needs attention",
      },
    },
    {
      name: "a solo thread with nothing to show",
      turn: null,
      text: null,
      state: { tone: "muted", pose: "sleep", busy: false, bubble: null, plate: "Working solo" },
    },
  ];
  return cases;
}

it("tells the pet and the strip the same state, most pressing first", async () => {
  for (const testCase of partnerStateCases()) {
    const partner = makePartner(testCase.partner);
    const ui = (
      <>
        <TurnModelPartnerStrip turn={testCase.turn} partner={partner} />
        <PetState turn={testCase.turn} partner={partner} />
      </>
    );
    await using screen = await render(ui);
    const pet = screen.container.querySelector<HTMLElement>('[data-testid="pet-state"]')!;
    expect(
      {
        tone: pet.dataset.tone,
        pose: pet.dataset.pose,
        busy: pet.dataset.busy === "true",
        bubble: pet.dataset.bubble === "" ? null : pet.dataset.bubble,
        plate: pet.dataset.plate,
      },
      testCase.name,
    ).toEqual(testCase.state);
    const strip = screen.container.querySelector('[data-model-partner-strip="true"]');
    expect(strip?.getAttribute("data-partner-tone") ?? testCase.state.tone, testCase.name).toBe(
      testCase.state.tone,
    );
    if (testCase.text === null) {
      expect(screen.container.querySelector('[role="status"]'), testCase.name).toBeNull();
    } else {
      expect(screen.container.querySelector('[role="status"]')?.textContent, testCase.name).toBe(
        testCase.text,
      );
    }
  }
});

/** The gutter pet as the composer would draw it for one of the cases. */
function GutterPet(props: {
  readonly turn: TurnPartnerPresentation | null;
  readonly partner: ComposerModelPartner;
}) {
  const display = describePartnerDisplay(props.turn, props.partner, useMessages());
  return (
    <ComposerPartnerPet
      variant="gutter"
      pose={display.pose}
      open={false}
      tone={display.tone}
      busy={display.busy}
      bubble={display.bubble}
      plate={display.plate}
      aria-label="Pet"
    />
  );
}

it.each(["en", "zh"] as const)(
  "fits every bubble and plate of the gutter pet whole in %s, with room to spare",
  async (locale) => {
    for (const testCase of partnerStateCases()) {
      const partner = makePartner(testCase.partner);
      const container = document.createElement("div");
      await using _screen = await render(
        <div style={{ width: 102 }}>
          <GutterPet turn={testCase.turn} partner={partner} />
        </div>,
        { container, locale },
      );
      for (const pill of Array.from(container.querySelectorAll("span.rounded-full.border"))) {
        const text = pill.lastElementChild as HTMLElement;
        const label = `${locale} ${testCase.name}: ${text.textContent}`;
        // A pill grows with its text up to its cap, so whole text and a pill short of the cap mean room to spare.
        expect(text.scrollWidth, label).toBeLessThanOrEqual(text.clientWidth);
        expect(pill.getBoundingClientRect().width, label).toBeLessThanOrEqual(106);
      }
    }
  },
);
