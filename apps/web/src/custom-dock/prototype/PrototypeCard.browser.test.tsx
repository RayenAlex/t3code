import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import { Fragment, StrictMode, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import type { TimelineRowSharedState } from "../../components/chat/timelineRowContext";
import { act, render } from "../../../test/render";
import { renderCustomDockPrototypeRow } from "./PrototypeCard";
import { PrototypeStudio } from "./PrototypeStudio";
import { createPrototypeStore, PrototypeStoreProvider } from "./prototypeStore";

const mocks = vi.hoisted(() => ({ items: [] as OrchestrationV2ProjectedTurnItem[] }));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadVisibleTurnItems: () => mocks.items,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: "about:blank",
    expiresAt: Date.now() + 60 * 60_000,
  }),
}));

const SCOPE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
const CTX: Pick<TimelineRowSharedState, "activeThreadEnvironmentId" | "threadRef"> = {
  activeThreadEnvironmentId: SCOPE.environmentId,
  threadRef: SCOPE,
};

type Render = readonly [id: string, title: string];

function renders(
  runId: string,
  entries: ReadonlyArray<Render>,
): OrchestrationV2ProjectedTurnItem[] {
  return entries.map(
    ([id, title], position) =>
      ({
        position,
        visibility: "local",
        sourceThreadId: SCOPE.threadId,
        sourceItemId: TurnItemId.make(id),
        item: {
          type: "dynamic_tool",
          status: "completed",
          id: TurnItemId.make(id),
          threadId: SCOPE.threadId,
          runId: RunId.make(runId),
          toolName: "mcp__t3-code__html_render",
          output: { htmlRender: { attachmentId: `${id}-html`, title, height: 600 }, message: "" },
        },
      }) as unknown as OrchestrationV2ProjectedTurnItem,
  );
}

function row(item: OrchestrationV2ProjectedTurnItem) {
  if (item.item.type !== "dynamic_tool") throw new Error("the fixture item is not a tool call");
  const htmlRender = htmlRenderFromToolItem(item.item);
  if (htmlRender === undefined) throw new Error("the fixture item is not a render");
  return { kind: "html-render" as const, id: item.item.id, createdAt: "", htmlRender };
}

function timeline(items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) {
  return (
    <>
      {items.map((item) => (
        <Fragment key={item.item.id}>{renderCustomDockPrototypeRow(row(item), CTX)}</Fragment>
      ))}
    </>
  );
}

function pointer(target: Element, type: string, at: { clientX: number; clientY: number }) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, ...at }));
}

const VARIANTS: ReadonlyArray<Render> = [
  ["a", "[Prototype:A] Settings nav: Sidebar nav"],
  ["b", "[Prototype:B] Settings nav: Top tabs"],
];

it("shows one review card for a set of variants and leaves other renders to the timeline", async () => {
  mocks.items = renders("run-1", [
    ["chart", "Token usage chart"],
    ...VARIANTS,
    ["c", "[Prototype:C] Settings nav: Search cards"],
  ]);
  const [chart, ...variants] = mocks.items;
  expect(renderCustomDockPrototypeRow(row(chart!), CTX)).toBeUndefined();

  await using screen = await render(timeline(variants), {
    router: false,
  });
  expect(screen.container.querySelectorAll("[data-prototype-card]")).toHaveLength(1);
  await expect
    .element(screen.getByRole("heading", { name: "Settings nav", level: 3 }))
    .toBeVisible();
  for (const name of ["Sidebar nav", "Top tabs", "Search cards"]) {
    await expect.element(screen.getByRole("button", { name: new RegExp(name) })).toBeVisible();
  }
  expect(screen.container.querySelectorAll("iframe")).toHaveLength(1);
});

it("marks a click and a dragged region, then stages the notes for the model", async () => {
  mocks.items = renders("run-1", VARIANTS);
  await using screen = await render(timeline(mocks.items), {
    router: false,
  });
  await expect.element(screen.getByText(/Preview mode/)).toBeVisible();
  await screen.getByRole("button", { name: "Start annotating" }).click();
  const layer = screen.container.querySelector<HTMLElement>(
    '[data-prototype-annotation-layer="active"]',
  )!;
  using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
  const bounds = layer.getBoundingClientRect();
  const at = (x: number, y: number) => ({
    clientX: bounds.left + bounds.width * x,
    clientY: bounds.top + bounds.height * y,
  });

  await act(() => pointer(layer, "pointerdown", at(0.5, 0.5)));
  await act(() => pointer(layer, "pointerup", at(0.5, 0.5)));
  const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
  await expect.element(editor).toBeVisible();
  await userEvent.type(editor, "Move the search up{Enter}");
  await expect.element(screen.getByText("Move the search up")).toBeVisible();

  await act(() => pointer(layer, "pointerdown", at(0.2, 0.2)));
  await act(() => pointer(layer, "pointermove", at(0.4, 0.45)));
  await act(() => pointer(layer, "pointerup", at(0.4, 0.45)));
  await expect.element(screen.getByText("Note: Selected region")).toBeVisible();
  await screen.getByRole("button", { name: "Replace" }).click();
  await screen.getByRole("button", { name: "Save note" }).click();

  await expect.element(screen.getByText("2 notes to send")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-annotation-pin]")).toHaveLength(2);
  await screen.getByRole("button", { name: "Send 2 notes for a new round" }).click();
  expect(readComposerDraftPrompt(SCOPE)).toBe(
    [
      "[Prototype feedback · Settings nav]",
      "Revise the prototype from these marked regions and publish the next round; do not edit feature code yet:",
      "1. [Variant A · Inaccurate · Desktop] Region x 50%, y 50%: Move the search up",
      "2. [Variant A · Replace · Desktop] Region x 20% to 40%, y 20% to 45%: Adjust this",
    ].join("\n"),
  );
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
});

it("switches variants with 1/2/3 from inside the card, which opens the studio", async () => {
  await page.viewport(1280, 800);
  mocks.items = renders("run-1", VARIANTS);
  const store = createPrototypeStore();
  const ui: ReactNode = (
    <>
      {timeline(mocks.items)}
      <PrototypeStudio scope={SCOPE} />
    </>
  );
  await using screen = await render(
    <PrototypeStoreProvider store={store}>{ui}</PrototypeStoreProvider>,
    {
      router: false,
    },
  );
  const sidebar = screen.getByRole("button", { name: /Sidebar nav/ });
  const tabs = screen.getByRole("button", { name: /Top tabs/ });
  await expect.element(sidebar).toHaveAttribute("aria-pressed", "true");
  await sidebar.click();
  await userEvent.keyboard("2");
  await expect.element(tabs).toHaveAttribute("aria-pressed", "true");
  await expect.element(sidebar).toHaveAttribute("aria-pressed", "false");
  await expect.element(screen.getByText("B · Top tabs")).toBeVisible();

  await screen.getByRole("button", { name: "Open in prototype studio" }).click();
  const studio = screen.getByRole("dialog", { name: "Prototype studio" });
  await expect.element(studio).toBeVisible();
  expect(store.getState().studio?.groupId).toBe("run-1:Settings nav");
  await userEvent.keyboard("1");
  expect(store.getState().selectedVariants["run-1:Settings nav"]).toBe("a");
  await screen.getByRole("button", { name: "Compare" }).click();
  await screen.getByRole("button", { name: "Compare" }).click();
  expect(screen.container.querySelectorAll("iframe")).toHaveLength(3);
  await expect.element(screen.getByText("Left")).toBeVisible();
  await expect.element(screen.getByText("Right")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(studio).not.toBeInTheDocument();
  expect(store.getState().studio).toBeNull();
  expect(screen.container.querySelectorAll("iframe")).toHaveLength(1);
});

it("supports zoom controls, collapsible notes rail, and live annotation inside the studio", async () => {
  await page.viewport(1280, 800);
  mocks.items = renders("run-1", [["single", "[Prototype] Model picker"]]);
  const store = createPrototypeStore();
  await using screen = await render(
    <PrototypeStoreProvider store={store}>
      {timeline(mocks.items)}
      <PrototypeStudio scope={SCOPE} />
    </PrototypeStoreProvider>,
    {
      router: false,
    },
  );

  await screen.getByRole("button", { name: "Open in prototype studio" }).click();
  const studio = screen.getByRole("dialog", { name: "Prototype studio" });
  await expect.element(studio).toBeVisible();

  await studio.getByRole("button", { name: "100%" }).click();
  await expect.element(studio.getByText("100%").first()).toBeVisible();
  await studio.getByRole("button", { name: "Zoom in" }).click();
  expect(store.getState().studioZoomMode).toBe("manual");
  expect(store.getState().studioManualZoom).toBeGreaterThan(1);
  expect(studio.element().querySelector('[data-prototype-page="enlarged"]')).not.toBeNull();

  const toggleRail = studio.getByRole("button", { name: "Toggle notes sidebar" });
  await toggleRail.click();
  expect(store.getState().studioRailOpen).toBe(false);
  await toggleRail.click();
  expect(store.getState().studioRailOpen).toBe(true);
  await studio.getByRole("button", { name: "Annotate" }).click();
  expect(
    studio.element().querySelector('[data-prototype-annotation-layer="active"]'),
  ).not.toBeNull();

  await studio.getByRole("button", { name: "Close prototype studio" }).click();
  await expect.element(studio).not.toBeInTheDocument();
});

it("lets tablet notes created in the studio be viewed and deleted inside the card", async () => {
  await page.viewport(1280, 800);
  mocks.items = renders("run-1", [["single", "[Prototype] Billing overview"]]);
  const store = createPrototypeStore();
  await using screen = await render(
    <PrototypeStoreProvider store={store}>
      {timeline(mocks.items)}
      <PrototypeStudio scope={SCOPE} />
    </PrototypeStoreProvider>,
    { router: false },
  );

  await screen.getByRole("button", { name: "Open in prototype studio" }).click();
  const studio = screen.getByRole("dialog", { name: "Prototype studio" });
  await expect.element(studio).toBeVisible();
  await studio.getByRole("button", { name: "Tablet" }).click();
  await studio.getByRole("button", { name: "Annotate" }).click();

  const studioLayer = studio
    .element()
    .querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
  using _capture = vi.spyOn(studioLayer, "setPointerCapture").mockImplementation(() => {});
  const bounds = studioLayer.getBoundingClientRect();
  const center = {
    clientX: bounds.left + bounds.width * 0.5,
    clientY: bounds.top + bounds.height * 0.5,
  };
  await act(() => pointer(studioLayer, "pointerdown", center));
  await act(() => pointer(studioLayer, "pointerup", center));
  const editor = studio.getByPlaceholder("Describe what is off or what to use instead…");
  await expect.element(editor).toBeVisible();
  await userEvent.type(editor, "Widen the tablet sidebar{Enter}");
  await expect.element(studio.getByText("Widen the tablet sidebar")).toBeVisible();

  await studio.getByRole("button", { name: "Close prototype studio" }).click();
  await expect.element(studio).not.toBeInTheDocument();

  await expect.element(screen.getByText("1 notes to send")).toBeVisible();
  await screen.getByRole("button", { name: "Tablet" }).click();
  await expect.element(screen.getByText("Widen the tablet sidebar")).toBeVisible();
  await screen.getByRole("button", { name: "Delete note" }).click();
  await expect.element(screen.getByText("No notes")).toBeVisible();
  expect(store.getState().annotations).toHaveLength(0);
});

it("keeps studio window shortcuts working when focus leaves the dialog and ignores editable inputs", async () => {
  mocks.items = renders("run-1", VARIANTS);
  const store = createPrototypeStore();
  await using screen = await render(
    <PrototypeStoreProvider store={store}>
      <button type="button">Outside focus target</button>
      {timeline(mocks.items)}
      <PrototypeStudio scope={SCOPE} />
    </PrototypeStoreProvider>,
    { router: false },
  );

  await screen.getByRole("button", { name: "Open in prototype studio" }).click();
  const studio = screen.getByRole("dialog", { name: "Prototype studio" });
  await expect.element(studio).toBeVisible();

  (document.activeElement as HTMLElement | null)?.blur();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }));
  await vi.waitFor(() => {
    expect(store.getState().selectedVariants["run-1:Settings nav"]).toBe("b");
  });

  const input = document.createElement("textarea");
  studio.element().append(input);
  input.focus();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(store.getState().selectedVariants["run-1:Settings nav"]).toBe("b");
  expect(store.getState().studio).not.toBeNull();
  input.remove();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(studio).not.toBeInTheDocument();
  expect(store.getState().studio).toBeNull();
});

it("binds studio shortcuts while open in StrictMode and cleans up on close and unmount", async () => {
  mocks.items = renders("run-1", [["single", "[Prototype] Rapid toggle"]]);
  const store = createPrototypeStore();
  store.getState().openStudio("run-1:Rapid toggle");

  const renderStudio = (enabled: boolean) => (
    <StrictMode>
      <PrototypeStoreProvider store={store}>
        {timeline(mocks.items)}
        {enabled && <PrototypeStudio scope={SCOPE} />}
      </PrototypeStoreProvider>
    </StrictMode>
  );
  await using screen = await render(renderStudio(true), { router: false });
  const studio = screen.getByRole("dialog", { name: "Prototype studio" });
  await expect.element(studio).toBeVisible();

  const zoomIn = () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "=", ctrlKey: true, cancelable: true }),
    );
  expect(zoomIn()).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(studio).not.toBeInTheDocument();
  expect(store.getState().studio).toBeNull();
  expect(zoomIn()).toBe(true);
  await screen.getByRole("button", { name: "Open in prototype studio" }).click();
  await expect.element(studio).toBeVisible();
  expect(zoomIn()).toBe(false);

  await screen.rerender(renderStudio(false));
  await expect.element(studio).not.toBeInTheDocument();
  expect(store.getState().studio).toBeNull();
  expect(zoomIn()).toBe(true);
});

it("normalizes annotation drag threshold by zoom scale across 50% and 160% zoom", async () => {
  await page.viewport(1280, 800);
  mocks.items = renders("run-1", [["single", "[Prototype] Zoom sensitivity"]]);
  const store = createPrototypeStore();

  await using screen = await render(
    <PrototypeStoreProvider store={store}>
      {timeline(mocks.items)}
      <PrototypeStudio scope={SCOPE} />
    </PrototypeStoreProvider>,
    { router: false },
  );

  await screen.getByRole("button", { name: "Open in prototype studio" }).click();
  const studio = screen.getByRole("dialog", { name: "Prototype studio" });
  await expect.element(studio).toBeVisible();
  await studio.getByRole("button", { name: "Annotate" }).click();

  const layer = studio
    .element()
    .querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
  using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});

  const dragByScreenPx = async (dx: number, dy: number) => {
    const bounds = layer.getBoundingClientRect();
    const start = {
      clientX: bounds.left + bounds.width * 0.3,
      clientY: bounds.top + bounds.height * 0.3,
    };
    const end = { clientX: start.clientX + dx, clientY: start.clientY + dy };
    await act(() => pointer(layer, "pointerdown", start));
    await act(() => pointer(layer, "pointermove", end));
    await act(() => pointer(layer, "pointerup", end));
  };

  await act(() => store.getState().setStudioManualZoom(0.5));
  await dragByScreenPx(10, 0);
  expect(store.getState().draft?.shape).toBe("box");
  await act(() => store.getState().cancelDraft());
  await dragByScreenPx(6, 0);
  expect(store.getState().draft?.shape).toBe("point");
  await act(() => store.getState().cancelDraft());

  await act(() => store.getState().setStudioManualZoom(1.6));
  await dragByScreenPx(16, 0);
  expect(store.getState().draft?.shape).toBe("point");
  await act(() => store.getState().cancelDraft());
  await dragByScreenPx(26, 0);
  expect(store.getState().draft?.shape).toBe("box");
});
