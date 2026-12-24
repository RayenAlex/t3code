import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { MagpieGlmQuota } from "@t3tools/contracts/magpieGlmQuota";
import { expect, it, vi } from "vite-plus/test";
import stylesheet from "~/index.css?inline";

import { render } from "../../../test/render";
import { GlmQuotaSelection } from "./RightRailGlmQuotaSlot";

const instanceId = ProviderInstanceId.make("magpie");
const environmentId = EnvironmentId.make("local-glm");
const remoteId = EnvironmentId.make("remote-glm");
const now = Date.parse("2026-11-25T12:00:00Z");
const binding = { instanceId, origin: "http://127.0.0.1:24819", modelAliases: ["daily"] };
const snapshot: MagpieGlmQuota = {
  status: "ready",
  checkedAt: "2026-11-25T11:58:00Z",
  expiresAt: "2026-11-25T12:13:00Z",
  windows: [
    {
      id: "glm-5h",
      kind: "session",
      label: "5 hours",
      usedPercent: 23,
      resetsAt: "2026-11-25T15:00:00Z",
    },
    {
      id: "glm-weekly",
      kind: "weekly",
      label: "7 days",
      usedPercent: 64,
      resetsAt: "2026-11-28T00:00:00Z",
    },
  ],
};
const glmModel = { instanceId, model: "zhipu/glm-5" };
const prefixedGlmModel = { instanceId, model: "claude-glm-5.3-flashx" };
const labeledGlmModel = { instanceId, model: "anthropic/magpie-7099366880" };
const nonGlmModel = { instanceId, model: "claude-sonnet" };

it("queries only for GLM and drops a late read when the model or environment changes", async () => {
  const late = Promise.withResolvers<MagpieGlmQuota>();
  const read = vi
    .fn<Parameters<typeof GlmQuotaSelection>[0]["read"]>()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce({ status: "noCard" });
  const props = { environmentId, binding, now, read };
  await using screen = await render(<GlmQuotaSelection {...props} model={nonGlmModel} />);
  const card = screen.getByRole("region", { name: "GLM quota" });
  await expect.element(card).not.toBeInTheDocument();
  expect(read).not.toHaveBeenCalled();

  await screen.rerender(<GlmQuotaSelection {...props} model={glmModel} />);
  await expect.element(card).toBeVisible();
  const signal = read.mock.calls[0]?.[1];
  expect(read).toHaveBeenCalledTimes(1);
  await screen.rerender(<GlmQuotaSelection {...props} model={nonGlmModel} />);
  expect(signal?.aborted).toBe(true);
  late.resolve(snapshot);
  await late.promise;
  await expect.element(card).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);

  await screen.rerender(<GlmQuotaSelection {...props} model={glmModel} />);
  await expect
    .element(screen.getByRole("progressbar", { name: "5-hour" }))
    .toHaveAttribute("aria-valuenow", "77");
  await expect
    .element(screen.getByRole("progressbar", { name: "7-day" }))
    .toHaveAttribute("aria-valuenow", "36");

  await screen.rerender(<GlmQuotaSelection {...props} environmentId={remoteId} model={glmModel} />);
  await expect
    .element(
      screen.getByText(
        "No matching quota card in Magpie’s cache. Check the binding and refresh in Magpie.",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("progressbar", { name: "5-hour" })).not.toBeInTheDocument();
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ environmentId: remoteId, input: glmModel });
});

it("supports an explicit alias but hides expired quota without a new request", async () => {
  const read = vi.fn<Parameters<typeof GlmQuotaSelection>[0]["read"]>().mockResolvedValue(snapshot);
  const props = { environmentId, binding, read, model: { instanceId, model: "daily" } };
  await using screen = await render(
    <div className="w-64">
      <GlmQuotaSelection {...props} now={now} />
    </div>,
  );
  await expect.element(screen.getByText("77% left")).toBeVisible();
  await expect
    .element(screen.getByRole("progressbar", { name: "5-hour" }))
    .toHaveAttribute("aria-valuenow", "77");
  await screen.rerender(
    <div className="w-64">
      <GlmQuotaSelection {...props} now={Date.parse("2026-11-25T12:13:00Z")} />
    </div>,
  );
  await expect
    .element(screen.getByText("Quota cannot be confirmed. Refresh in Magpie first."))
    .toBeVisible();
  await expect.element(screen.getByRole("progressbar", { name: "5-hour" })).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Read Magpie cache again" }).click();
  expect(read).toHaveBeenCalledTimes(2);
  await screen.rerender(
    <div className="w-64">
      <GlmQuotaSelection {...props} model={prefixedGlmModel} now={now} />
    </div>,
  );
  await expect.element(screen.getByText("77% left")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ environmentId, input: prefixedGlmModel });
  await screen.rerender(
    <div className="w-64">
      <GlmQuotaSelection
        {...props}
        model={labeledGlmModel}
        modelName="GLM-5.4 · Zhipu GLM"
        now={now}
      />
    </div>,
  );
  await expect.element(screen.getByText("77% left")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(4);
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ environmentId, input: labeledGlmModel });
});

it("shows a Magpie balance without substituting a progress bar", async () => {
  const read = vi.fn<Parameters<typeof GlmQuotaSelection>[0]["read"]>().mockResolvedValue({
    ...snapshot,
    windows: [],
    balance: "≈¥88.00",
  });
  await using screen = await render(
    <GlmQuotaSelection
      environmentId={environmentId}
      binding={undefined}
      gptBinding={binding}
      model={{ instanceId, model: "gpt-6.1" }}
      now={now}
      read={read}
    />,
  );
  const card = screen.getByRole("region", { name: "GPT quota" });
  await expect.element(card.getByText("Balance reported by Magpie")).toBeVisible();
  await expect.element(card.getByText("≈¥88.00")).toBeVisible();
  await expect.element(card.getByRole("progressbar")).not.toBeInTheDocument();
});

it("shows remaining quota from Magpie usage percentages and keeps non-percent metrics as text", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const read = vi.fn<Parameters<typeof GlmQuotaSelection>[0]["read"]>().mockResolvedValue({
    ...snapshot,
    windows: [],
    balance: "5h 40% · 周 11.7% · 账号 3.00",
    balanceParts: [
      { label: "5h", text: "40%", percent: 40 },
      { label: "周", text: "11.7%", percent: 11.7 },
      { label: "账号", text: "3.00" },
    ],
  });
  await using screen = await render(
    <div style={{ width: 220 }}>
      <GlmQuotaSelection
        environmentId={environmentId}
        binding={undefined}
        gptBinding={binding}
        model={{ instanceId, model: "gpt-6.1" }}
        now={now}
        read={read}
      />
    </div>,
  );
  const card = screen.getByRole("region", { name: "GPT quota" });
  await expect.element(card.getByText("60% left")).toBeVisible();
  await expect.element(card.getByText("88% left")).toBeVisible();
  const element = card.element();
  expect(element.querySelector("dl")).toBeNull();
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
  for (const [name, percent] of [
    ["5h", 60],
    ["周", 88],
  ] as const) {
    const progress = card.getByRole("progressbar", { name });
    await expect.element(progress).toHaveAttribute("aria-valuenow", String(percent));
    await expect.element(progress).toHaveAttribute("aria-valuetext", `${percent}% left`);
    const track = progress.element();
    const width = track.getBoundingClientRect().width;
    expect(width).toBeGreaterThan(0);
    expect(track.firstElementChild!.getBoundingClientRect().width / width).toBeCloseTo(
      percent / 100,
    );
  }
  await expect.element(card.getByRole("progressbar", { name: "账号" })).not.toBeInTheDocument();
  const footer = element.querySelector("footer");
  expect(footer).not.toBeNull();
  expect(footer!.textContent).toContain("账号");
  expect(footer!.textContent).toContain("3.00");
});

it("shows every Codex account and hides each account's expired windows", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const read = vi.fn<Parameters<typeof GlmQuotaSelection>[0]["read"]>().mockResolvedValue({
    ...snapshot,
    windows: [],
    accounts: [
      {
        label: "Work Codex",
        checkedAt: snapshot.checkedAt,
        expiresAt: snapshot.expiresAt,
        windows: [
          snapshot.windows[0]!,
          { ...snapshot.windows[1]!, resetsAt: "2026-11-25T11:00:00Z" },
        ],
      },
      {
        label: "Other Codex",
        checkedAt: snapshot.checkedAt,
        expiresAt: snapshot.expiresAt,
        windows: [snapshot.windows[1]!],
      },
    ],
  });
  await using screen = await render(
    <GlmQuotaSelection
      environmentId={environmentId}
      binding={undefined}
      gptBinding={binding}
      model={{ instanceId, model: "gpt-6.1" }}
      now={now}
      read={read}
    />,
  );
  const card = screen.getByRole("region", { name: "GPT quota" });
  await expect.element(card.getByText("Work Codex")).toBeVisible();
  await expect.element(card.getByText("Other Codex")).toBeVisible();
  await expect.element(card.getByRole("progressbar", { name: "5-hour" })).toBeVisible();
  await expect.element(card.getByRole("progressbar", { name: "7-day" })).toBeVisible();
  expect(card.getByRole("progressbar", { name: "5-hour" }).element()).toBeTruthy();
  expect(card.getByRole("progressbar", { name: "7-day" }).element()).toBeTruthy();
});

it("shows a separate GPT title and re-reads when changing from GLM to GPT", async () => {
  const gptModel = { instanceId, model: "openai/magpie-route" };
  const read = vi.fn<Parameters<typeof GlmQuotaSelection>[0]["read"]>().mockResolvedValue(snapshot);
  const props = { environmentId, binding, now, read };
  await using screen = await render(
    <div className="w-64">
      <GlmQuotaSelection {...props} model={glmModel} />
    </div>,
  );
  await expect.element(screen.getByRole("region", { name: "GLM quota" })).toBeVisible();
  await screen.rerender(
    <div className="w-64">
      <GlmQuotaSelection
        {...props}
        binding={binding}
        gptBinding={{ ...binding, modelAliases: [] }}
        model={gptModel}
        modelName="GPT-6.1 · Codex"
      />
    </div>,
  );
  await expect.element(screen.getByRole("region", { name: "GPT quota" })).toBeVisible();
  await expect.element(screen.getByText("77% left")).toBeVisible();
  await expect.element(screen.getByText("36% left")).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "GLM quota" })).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ environmentId, input: gptModel });
});
