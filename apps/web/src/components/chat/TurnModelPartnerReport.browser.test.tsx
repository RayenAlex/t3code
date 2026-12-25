import type { ModelPartnerReport } from "@t3tools/contracts/modelPartner";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { TurnModelPartnerReport } from "./TurnModelPartnerReport";

const baseReport: ModelPartnerReport = {
  startedAt: "2026-12-25T08:00:00.000Z",
  endedAt: "2026-12-25T08:00:12.000Z",
  spanMs: 12_000,
  activeWorkMs: 8_500,
  delegations: {
    plan: 1,
    implement: 2,
    implementerFix: 1,
    review: 1,
    unstamped: 0,
    userCreated: 0,
  },
  roleBreakdown: [
    { role: "plan", count: 1, activeMs: 2_000 },
    { role: "implement", count: 2, activeMs: 5_000 },
    { role: "implementer_fix", count: 1, activeMs: 1_500 },
    { role: "review", count: 1, activeMs: 1_000 },
    { role: "lead", count: 2, activeMs: 8_500 },
    { role: "unstamped", count: 0, activeMs: 0 },
  ],
  review: { count: 1, openBlocking: 0, verdict: null },
  acceptance: null,
  verifiedCriteria: 0,
  totalCriteria: 0,
  uiVerifiedCriteria: 0,
  tokens: {
    totalTokens: null,
    inputTokens: 120,
    cachedInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
  },
  costUsd: null,
};

const toggleOf = (screen: Awaited<ReturnType<typeof render>>) => {
  const button = screen.container.querySelector<HTMLButtonElement>("[data-partner-report-toggle]");
  expect(button).not.toBeNull();
  return button!;
};

it("shows Unknown instead of $0 or 0 for null cost and output tokens when expanded", async () => {
  await using screen = await render(<TurnModelPartnerReport report={baseReport} />);
  await screen.getByRole("button", { name: "Expand" }).click();

  await expect.element(screen.getByText("Tokens")).toBeInTheDocument();
  const costText = screen.container.querySelector("[data-partner-report-cost]")?.textContent ?? "";
  expect(costText).toContain("Unknown");
  expect(costText).not.toContain("$0");

  const outputText =
    screen.container.querySelector('[data-partner-report-token="output"]')?.textContent ?? "";
  expect(outputText).toBe("Unknown");
  expect(outputText).not.toContain("0");

  const inputText =
    screen.container.querySelector('[data-partner-report-token="input"]')?.textContent ?? "";
  expect(inputText).toBe("120");
});

it("expands details on real click with aria-expanded true and collapses back", async () => {
  await using screen = await render(<TurnModelPartnerReport report={baseReport} />);
  const toggle = toggleOf(screen);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector("[data-partner-report-tokens]")).toBeNull();

  await screen.getByRole("button", { name: "Expand" }).click();
  expect(toggleOf(screen).getAttribute("aria-expanded")).toBe("true");
  await expect.element(screen.getByText("Tokens")).toBeInTheDocument();
  await expect.element(screen.getByText("No acceptance record")).toBeInTheDocument();

  await screen.getByRole("button", { name: "Collapse" }).click();
  expect(toggleOf(screen).getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector("[data-partner-report-tokens]")).toBeNull();
  await expect.element(screen.getByText("No acceptance record")).not.toBeInTheDocument();
});

it("renders acceptance criteria, UI-verified count, open blockers and verdict when present", async () => {
  const report: ModelPartnerReport = {
    ...baseReport,
    verifiedCriteria: 2,
    totalCriteria: 3,
    uiVerifiedCriteria: 1,
    review: { count: 1, openBlocking: 2, verdict: "changes_needed" },
    acceptance: {
      items: [
        { id: "R1", text: "a", origin: "user", requiredLevel: "L3", status: "pass" },
        { id: "R2", text: "b", origin: "user", requiredLevel: "L3", status: "pass" },
        { id: "R3", text: "c", origin: "user", requiredLevel: "L3", status: "fail" },
      ],
      findings: [
        { summary: "b1", severity: "blocking", dimension: "code", status: "open" },
        { summary: "b2", severity: "blocking", dimension: "code", status: "open" },
      ],
      independentReviewPassed: false,
      reviewVerdict: "changes_needed",
      updatedAt: "2026-12-25T08:00:00.000Z",
    },
  };
  await using screen = await render(<TurnModelPartnerReport report={report} />);
  await screen.getByRole("button", { name: "Expand" }).click();

  await expect.element(screen.getByText("Verified: 2 / 3")).toBeInTheDocument();
  await expect.element(screen.getByText("UI verified: 1")).toBeInTheDocument();
  await expect.element(screen.getByText("Open blockers: 2")).toBeInTheDocument();
  await expect.element(screen.getByText("Verdict: Changes needed")).toBeInTheDocument();
  await expect.element(screen.getByText("No acceptance record")).not.toBeInTheDocument();
});

it("labels token totals as partial scope when child usage is not fully visible", async () => {
  const report: ModelPartnerReport = {
    ...baseReport,
    tokens: { ...baseReport.tokens, totalTokens: 100, partial: true },
  };
  await using screen = await render(<TurnModelPartnerReport report={report} />);
  await screen.getByRole("button", { name: "Expand" }).click();
  await expect.element(screen.getByText(/Partial token scope/)).toBeInTheDocument();
});

it("shows human intervention count when present and omits it when undefined or tokens complete", async () => {
  const withCount: ModelPartnerReport = {
    ...baseReport,
    interventionCount: 4,
    tokens: { ...baseReport.tokens, totalTokens: 120, outputTokens: 0 },
  };
  await using screen = await render(<TurnModelPartnerReport report={withCount} />);
  await screen.getByRole("button", { name: "Expand" }).click();

  const row = screen.container.querySelector("[data-partner-report-interventions]");
  expect(row?.textContent).toBe("Interventions: 4");
  expect(screen.container.querySelector("[data-partner-report-partial-scope]")).toBeNull();

  await using without = await render(<TurnModelPartnerReport report={baseReport} />);
  await without.getByRole("button", { name: "Expand" }).click();
  expect(without.container.querySelector("[data-partner-report-interventions]")).toBeNull();
});
