import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import type { GeminiQuotaCardState } from "../core/geminiQuota";
import { RightRailGeminiQuotaCard } from "./RightRailGeminiQuotaCard";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const CHECKED_AT = "2026-11-24T11:55:00.000Z";

const readyCard: GeminiQuotaCardState = {
  status: "ready",
  instanceId: ProviderInstanceId.make("antigravity_2"),
  accountLabel: "rayen",
  email: "rayen@example.com",
  accentColor: "#8c7bd1",
  tier: null,
  checkedAt: CHECKED_AT,
  fiveHour: {
    window: {
      id: "gemini-5h",
      kind: "session",
      label: "Gemini · 5-hour",
      usedPercent: 18,
      resetsAt: "2026-11-24T15:30:00.000Z",
      windowDurationMins: 300,
    },
    remainingPercent: 82,
    usedPercent: 18,
    paceRemainingPercent: 70,
    pace: "under",
    tone: "normal",
  },
  weekly: {
    window: {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini · Weekly",
      usedPercent: 92,
      resetsAt: "2026-11-27T12:00:00.000Z",
      windowDurationMins: 10080,
    },
    remainingPercent: 8,
    usedPercent: 92,
    paceRemainingPercent: 43,
    pace: "ahead",
    tone: "error",
  },
};

it("renders 5-hour and weekly Gemini quota progress bars with account badge and actions", async () => {
  const onRefresh = vi.fn();
  const onOpenUsage = vi.fn();
  await using screen = await render(
    <RightRailGeminiQuotaCard
      card={readyCard}
      now={NOW}
      refreshing={false}
      onRefresh={onRefresh}
      onOpenUsage={onOpenUsage}
    />,
  );

  await expect.element(screen.getByText("rayen")).toBeVisible();
  await expect.element(screen.getByText("8% left")).toBeVisible();
  await expect.element(screen.getByText("Vertical line: even usage pace")).toBeVisible();
  await expect.element(screen.getByText(/^Updated at /)).toHaveAttribute("datetime", CHECKED_AT);

  const fiveHourBar = screen.getByRole("progressbar", { name: "5-hour" });
  const weeklyBar = screen.getByRole("progressbar", { name: "Weekly" });
  await expect.element(fiveHourBar).toHaveAttribute("aria-valuenow", "82");
  await expect.element(fiveHourBar).toHaveAttribute("aria-valuetext", "82% left");
  await expect.element(weeklyBar).toHaveAttribute("aria-valuenow", "8");

  await screen.getByRole("button", { name: "Refresh Gemini quota" }).click();
  await screen.getByRole("button", { name: "Open usage page" }).click();
  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(onOpenUsage).toHaveBeenCalledTimes(1);
});

it("does not report an unobserved quota window as exhausted or invent an update time", async () => {
  await using screen = await render(
    <RightRailGeminiQuotaCard
      card={{ ...readyCard, fiveHour: null, checkedAt: null }}
      now={NOW}
      refreshing={false}
      onRefresh={vi.fn()}
      onOpenUsage={vi.fn()}
    />,
  );

  const fiveHourBar = screen.getByRole("progressbar", { name: "5-hour" });
  await expect.element(fiveHourBar).toBeVisible();
  await expect.element(fiveHourBar).not.toHaveAttribute("aria-valuenow");
  await expect.element(screen.getByText(/^Updated at /)).not.toBeInTheDocument();
});

it("shows an unavailable notice when the current Antigravity account cannot read quota", async () => {
  const unavailableCard: GeminiQuotaCardState = {
    status: "unavailable",
    instanceId: ProviderInstanceId.make("antigravity_3"),
    accountLabel: "6200",
    email: null,
    accentColor: "#8c7bd1",
    tier: null,
    message: "Sign in with Google to see Antigravity limits.",
  };
  await using screen = await render(
    <RightRailGeminiQuotaCard
      card={unavailableCard}
      now={NOW}
      refreshing={false}
      onRefresh={vi.fn()}
      onOpenUsage={vi.fn()}
    />,
  );

  await expect.element(screen.getByText("6200")).toBeVisible();
  await expect
    .element(screen.getByText("Sign in with Google to see Antigravity limits."))
    .toBeVisible();
});

it("labels the account tier as Ultra or Pro and hides the pill when the tier is unknown", async () => {
  await using ultra = await render(
    <RightRailGeminiQuotaCard
      card={{ ...readyCard, tier: "ultra" }}
      now={NOW}
      refreshing={false}
      onRefresh={vi.fn()}
      onOpenUsage={vi.fn()}
    />,
  );
  await expect.element(ultra.getByLabelText("Google AI Ultra")).toHaveTextContent("Ultra");

  await using pro = await render(
    <RightRailGeminiQuotaCard
      card={{ ...readyCard, tier: "pro" }}
      now={NOW}
      refreshing={false}
      onRefresh={vi.fn()}
      onOpenUsage={vi.fn()}
    />,
  );
  await expect.element(pro.getByLabelText("Google AI Pro")).toHaveTextContent("Pro");

  await using unknown = await render(
    <RightRailGeminiQuotaCard
      card={readyCard}
      now={NOW}
      refreshing={false}
      onRefresh={vi.fn()}
      onOpenUsage={vi.fn()}
    />,
  );
  await expect.element(unknown.getByLabelText("Google AI Ultra")).not.toBeInTheDocument();
  await expect.element(unknown.getByLabelText("Google AI Pro")).not.toBeInTheDocument();
});
