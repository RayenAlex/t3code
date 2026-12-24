import {
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { mSource } from "gt-react";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerModelPartnerControl } from "./ComposerModelPartnerControl";
import { composerModelPartnerBannerItems } from "./composerModelPartnerBanner";
import { type ModelPartnerCatalog } from "./modelPartner.logic";
import type { ComposerModelPartner } from "./useComposerModelPartner";

const reviewer = {
  kind: "model",
  selection: { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" },
} as const;
const preset: ModelPartnerPreset = {
  id: ModelPartnerPresetId.make("night-shift"),
  name: "Night Shift",
  implementer: { kind: "lead" },
  reviewer,
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};
const idle: ModelPartnerPreset = {
  id: ModelPartnerPresetId.make("idle"),
  name: "Idle",
  implementer: { kind: "lead" },
  reviewer: null,
  reviewTrigger: "manual",
  maxFixRounds: 0,
};
const binding: ThreadModelPartnerBinding = {
  presetId: preset.id,
  name: preset.name,
  implementer: preset.implementer,
  reviewer: preset.reviewer,
  reviewTrigger: preset.reviewTrigger,
  maxFixRounds: preset.maxFixRounds,
};
const ready = { status: "ready", missingRoles: [], sameModelWarning: false } as const;
const off = {
  status: "unavailable",
  missingRoles: [{ role: "reviewer", selection: reviewer.selection }],
  sameModelWarning: false,
} as const;
const catalog: ModelPartnerCatalog = { instanceEntries: [], modelOptionsByInstance: new Map() };

function makePartner(overrides: Partial<ComposerModelPartner> = {}): ComposerModelPartner {
  return {
    enabled: true,
    activePartner: null,
    draftFollowsDefault: true,
    availability: ready,
    // As the picker reads it: a role on a provider nothing provides is off.
    availabilityOf: vi.fn(
      (partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer"> | null) =>
        partner?.reviewer == null ? ready : off,
    ),
    presets: [preset, idle],
    defaultPresetId: preset.id,
    sendPartner: undefined,
    sendBlock: null,
    activeSummary: null,
    unavailableModels: null,
    selectPartner: vi.fn(),
    selectPreset: vi.fn(),
    followDefault: vi.fn(),
    ...overrides,
  };
}

function Harness(props: { readonly partner: ComposerModelPartner }) {
  const [open, setOpen] = useState(false);
  return (
    <ComposerModelPartnerControl
      environmentId={"environment:test" as never}
      size="sm"
      disabled={false}
      open={open}
      onOpenChange={setOpen}
      partner={props.partner}
      catalog={catalog}
      leadSelection={null}
      canEditPresets
      popupAlign="end"
    />
  );
}

/** The picker opens above its trigger, as it does over the composer, so the trigger starts low. */
function renderPicker(partner: ComposerModelPartner) {
  const container = document.createElement("div");
  container.style.paddingTop = "60vh";
  return render(<Harness partner={partner} />, { container });
}

it("picks a saved partner from the trigger, and the picker closes on the pick", async () => {
  const partner = makePartner();
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  // A row is named for screen readers with the separators its layout draws.
  await expect
    .element(page.getByRole("radio", { name: "Idle · Lead · No review step" }))
    .toBeInTheDocument();
  await expect
    .element(
      page.getByRole("radio", {
        name: "Night Shift · Default · Unavailable · Lead → Claude Opus 4.6 · Reviews when code changed · 1 fix round",
      }),
    )
    .toBeInTheDocument();
  await page.getByRole("radio", { name: /^Night Shift/ }).click();
  expect(partner.selectPreset).toHaveBeenCalledWith(preset);
  await expect
    .element(page.getByRole("radiogroup", { name: "Model partner" }))
    .not.toBeInTheDocument();
});

it("switches to solo from the picker", async () => {
  const partner = makePartner();
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("radio", { name: /^Solo/ }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("clears the active partner to solo from the × on its chip", async () => {
  const partner = makePartner({ activePartner: binding, activeSummary: "Lead → Opus" });
  await using screen = await render(
    <ComposerBannerStack items={composerModelPartnerBannerItems(partner, mSource)} />,
  );
  await expect.element(screen.getByText("Partner: Lead → Opus")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("holds the send while the partner's model is off, and names the model and the way out", async () => {
  const partner = makePartner({
    activePartner: binding,
    availability: off,
    activeSummary: "Lead → Opus",
    unavailableModels: "reviewer (claude-opus-4-6)",
  });
  const items = composerModelPartnerBannerItems(partner, mSource);
  expect(items.map((item) => [item.id, item.variant])).toEqual([
    ["model-partner-unavailable", "error"],
  ]);
  await using screen = await render(<ComposerBannerStack items={items} />);
  await expect
    .element(screen.getByText(/Night Shift needs reviewer \(claude-opus-4-6\)/))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("shows a thread kept on an edited preset as the partner in use, and does not tick the edited preset", async () => {
  // The thread bound Night Shift before its reviewer was added.
  const beforeTheEdit: ThreadModelPartnerBinding = { ...binding, reviewer: null };
  const partner = makePartner({ activePartner: beforeTheEdit });
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Lead" }).click();
  const inUse = page.getByRole("radio", { name: "Night Shift · Lead · No review step" });
  await expect.element(inUse).toHaveAttribute("aria-checked", "true");
  // The saved Night Shift now reviews, which is not what this thread runs.
  const edited = page.getByRole("radio", { name: /^Night Shift · Default · Unavailable/ });
  await expect.element(edited).toHaveAttribute("aria-checked", "false");
});

it("fits the full preset editor and action buttons inside the popover without horizontal clipping in Chinese", async () => {
  const partner = makePartner();
  const container = document.createElement("div");
  container.style.paddingTop = "60vh";
  await using screen = await render(<Harness partner={partner} />, { container, locale: "zh" });
  await screen.getByRole("button", { name: /模型搭档/ }).click();
  await page.getByRole("button", { name: /Night Shift/ }).click();

  const popup = document.querySelector<HTMLElement>("[data-slot='popover-popup']");
  const editor = document.querySelector<HTMLElement>("[data-model-partner-editor='true']");
  const saveButton = page.getByRole("button", { name: "保存" });
  const cancelButton = page.getByRole("button", { name: "取消" });

  await expect.element(saveButton).toBeVisible();
  await expect.element(cancelButton).toBeVisible();
  expect(popup).not.toBeNull();
  expect(editor).not.toBeNull();

  const popupRect = popup!.getBoundingClientRect();
  const editorRect = editor!.getBoundingClientRect();
  const saveRect = (await saveButton.element()).getBoundingClientRect();
  expect(editorRect.right).toBeLessThanOrEqual(popupRect.right + 1);
  expect(saveRect.right).toBeLessThanOrEqual(popupRect.right + 1);
  expect(saveRect.width).toBeGreaterThan(20);
});
