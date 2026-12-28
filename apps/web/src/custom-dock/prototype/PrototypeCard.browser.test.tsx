import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  HTML_RENDER_ANNOTATION_SCRIPT,
  injectHtmlRenderBootstrap,
  prototypeInspectRequestMessage,
  prototypeReportStateMessage,
  readPrototypeInspectResult,
  readPrototypePageState,
  type PrototypePageState,
} from "@t3tools/shared/htmlRender";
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

const mocks = vi.hoisted(() => ({
  items: [] as OrchestrationV2ProjectedTurnItem[],
  assetUrl: "about:blank",
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadVisibleTurnItems: () => mocks.items,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: mocks.assetUrl,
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

function pointer(
  target: Element,
  type: string,
  at: { clientX: number; clientY: number },
  pointerId = 1,
) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, button: 0, ...at }));
}

const VARIANTS: ReadonlyArray<Render> = [
  ["a", "[Prototype:A] Settings nav: Sidebar nav"],
  ["b", "[Prototype:B] Settings nav: Top tabs"],
];

const pins = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-annotation-pin]")].map((pin) => pin.textContent);
const railNumbers = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-prototype-annotation]")].map(
    (card) => card.querySelector("span span")?.textContent,
  );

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
  const activeLayer = () =>
    screen.container.querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
  const at = (x: number, y: number) => {
    const bounds = activeLayer().getBoundingClientRect();
    return {
      clientX: bounds.left + bounds.width * x,
      clientY: bounds.top + bounds.height * y,
    };
  };
  const press = async (from: { clientX: number; clientY: number }, to = from) => {
    const layer = activeLayer();
    using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
    await act(() => pointer(layer, "pointerdown", from));
    if (to !== from) await act(() => pointer(layer, "pointermove", to));
    await act(() => pointer(layer, "pointerup", to));
  };
  const editor = () => screen.getByPlaceholder("Describe what is off or what to use instead…");

  await press(at(0.5, 0.5));
  await expect.element(editor()).toBeVisible();
  await userEvent.type(editor(), "Move the search up{Enter}");
  await expect.element(screen.getByText("Move the search up")).toBeVisible();

  await press(at(0.2, 0.2), at(0.4, 0.45));
  await expect.element(screen.getByText("Note: Selected region")).toBeVisible();
  await screen.getByRole("button", { name: "Replace" }).click();
  await screen.getByRole("button", { name: "Save note" }).click();
  await expect.element(screen.getByText("2 notes to send")).toBeVisible();
  expect(pins(screen.container)).toEqual(["1", "2"]);

  await screen.getByRole("button", { name: /Top tabs/ }).click();
  await expect.element(screen.getByText("B · Top tabs")).toBeVisible();
  await press(at(0.5, 0.5));
  await expect.element(editor()).toBeVisible();
  await userEvent.type(editor(), "Move the tabs down{Enter}");
  await expect.element(screen.getByText("3 notes to send")).toBeVisible();
  expect(pins(screen.container)).toEqual(["3"]);
  expect(railNumbers(screen.container)).toEqual(["3"]);
  await screen.getByRole("button", { name: "Send 3 notes for a new round" }).click();
  expect(readComposerDraftPrompt(SCOPE)).toBe(
    [
      "[Prototype feedback · Settings nav]",
      "Revise the prototype from these notes and publish the next round; do not edit feature code yet:",
      "",
      "1. [Variant A (Sidebar nav) · Inaccurate · Desktop viewport]",
      "   - Region: x 364px, y 300px on a 728×600px page (x 50%, y 50%)",
      "   - Note: Move the search up",
      "",
      "2. [Variant A (Sidebar nav) · Replace · Desktop viewport]",
      "   - Region: x 146px to 291px, y 120px to 270px on a 728×600px page (x 20% to 40%, y 20% to 45%)",
      "   - Note: Adjust this",
      "",
      "3. [Variant B (Top tabs) · Inaccurate · Desktop viewport]",
      "   - Region: x 364px, y 300px on a 728×600px page (x 50%, y 50%)",
      "   - Note: Move the tabs down",
    ].join("\n"),
  );
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
});

const TABS_TITLE = "[Prototype] Rotation tabs";
const TABS_GROUP = "run-1:Rotation tabs";
const TAB_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font-family: sans-serif; }
  nav { display: flex; gap: 8px; height: 40px; align-items: center; padding: 0 8px; }
  [role="tab"] { padding: 4px 10px; }
  h1 { font-size: 20px; line-height: 32px; height: 32px; margin: 0; padding: 0 8px; }
  h2 { font-size: 14px; line-height: 28px; height: 28px; margin: 0; padding: 0 8px; }
  [role="group"] { display: flex; gap: 8px; height: 36px; align-items: center; padding: 0 8px; }
  [aria-pressed] { padding: 4px 10px; }
  table { width: 100%; border-collapse: collapse; }
  td, th { border: 1px solid #ccc; padding: 0 4px; text-align: left; vertical-align: top; height: 40px; }
  th:nth-child(3), td:nth-child(3) { width: 60%; }
  td button { width: 100%; height: 40px; }
  #panel-rotation, #panel-capital { height: 320px; }
  [hidden] { display: none !important; }
</style></head><body>
<nav>
  <button role="tab" aria-selected="true">题材轮动</button>
  <button role="tab" aria-selected="false">资金风格</button>
</nav>
<section id="panel-rotation">
  <h1>题材轮动</h1>
  <div role="group" aria-label="分类">
    <button aria-pressed="true">申万一级</button>
    <button aria-pressed="false">概念领涨</button>
  </div>
  <section id="sw-first"><h2>板块表现</h2><table><tr><th>名称</th><th>涨跌幅</th></tr><tr><td>非银金融</td><td>+3.2%</td></tr></table></section>
  <section id="sw-concept" hidden><h2>概念表现</h2><table>
    <tr><th>名称</th><th>涨跌幅</th><th></th></tr>
    <tr><td>机器人</td><td>+5.1%</td><td><button>换</button></td></tr>
    <tr><td>煤炭</td><td>-0.21%</td><td><button>换</button></td></tr>
    <tr><td>光伏</td><td>+1.4%</td><td><button>换</button></td></tr>
  </table></section>
</section>
<section id="panel-capital" hidden>
  <h1>资金风格</h1>
  <section><h2>北向资金</h2><table><tr><th>名称</th><th>净买入</th></tr><tr><td>沪股通</td><td>+12.3亿</td></tr></table></section>
</section>
<script>
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const panels = [document.getElementById("panel-rotation"), document.getElementById("panel-capital")];
  tabs.forEach((tab, index) => tab.addEventListener("click", () => {
    tabs.forEach((other, at) => other.setAttribute("aria-selected", String(at === index)));
    panels.forEach((panel, at) => { panel.hidden = at !== index; });
  }));
  const segments = [...document.querySelectorAll('[role="group"] button')];
  const segmentPanels = [document.getElementById("sw-first"), document.getElementById("sw-concept")];
  segments.forEach((segment, index) => segment.addEventListener("click", () => {
    segments.forEach((other, at) => other.setAttribute("aria-pressed", String(at === index)));
    segmentPanels.forEach((panel, at) => { panel.hidden = at !== index; });
  }));
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.data?.method !== "test-replay") return;
    window.parent.postMessage(event.data.message, "*");
    window.parent.postMessage("test-replayed", "*");
  });
</script>
</body></html>`;

type InspectReply = {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params: {
    readonly requestId: string;
    readonly state: unknown;
    readonly detail: Record<string, unknown>;
  };
};

it("keeps each note on the prototype tab and segment it was marked on across round trips", async () => {
  await page.viewport(1280, 800);
  const labels = new Map<string, string>();
  let latest: PrototypePageState | null = null;
  let lastReply: InspectReply | null = null;
  let replayed = 0;
  const onMessage = (event: MessageEvent) => {
    if (event.data === "test-replayed") replayed += 1;
    const state = readPrototypePageState(event.data);
    if (state !== undefined) {
      latest = state;
      labels.set(state.stateKey, state.stateLabel);
    }
    if (readPrototypeInspectResult(event.data) !== undefined) {
      lastReply = event.data as InspectReply;
    }
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(TAB_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["tabs", TABS_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  const keyOf = (label: string) =>
    [...labels].find(([, stateLabel]) => stateLabel === label)?.[0] ?? "";
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(latest?.stateLabel).toBe("题材轮动 / 申万一级"));
    const frame = page.frameLocator(screen.getByTitle(TABS_TITLE));
    const activeLayer = () =>
      screen.container.querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
    const at = (x: number, y: number) => {
      const bounds = activeLayer().getBoundingClientRect();
      return {
        clientX: bounds.left + bounds.width * x,
        clientY: bounds.top + bounds.height * y,
      };
    };
    const press = async (from: { clientX: number; clientY: number }, to = from) => {
      const layer = activeLayer();
      using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
      await act(() => pointer(layer, "pointerdown", from));
      if (to !== from) await act(() => pointer(layer, "pointermove", to));
      await act(() => pointer(layer, "pointerup", to));
    };
    const editor = () => screen.getByPlaceholder("Describe what is off or what to use instead…");
    const note = async (view: string, target: RegExp | string, text: string) => {
      await expect.element(screen.getByText(`View state: ${view}`)).toBeVisible();
      await expect.element(screen.getByText(target)).toBeVisible();
      await userEvent.type(editor(), `${text}{Enter}`);
      await expect.element(screen.getByText(text)).toBeVisible();
    };
    const annotate = async () => {
      await screen.getByRole("button", { name: /^Annotate$/ }).click();
      await vi.waitFor(() => expect(activeLayer()).not.toBeNull());
    };
    const preview = () => screen.getByRole("button", { name: "Preview" }).click();
    const settled = async () => {
      await vi.waitFor(() => {
        const box = screen.container.querySelector("iframe")!.getBoundingClientRect();
        expect(box.height / box.width).toBeCloseTo(latest!.pageHeight / latest!.pageWidth, 2);
      });
    };
    const switchTo = async (view: string, control: () => Promise<void>) => {
      await control();
      await vi.waitFor(() => expect(latest?.stateLabel).toBe(view));
      await settled();
    };
    const hiddenNotes = () => screen.container.querySelector("[data-prototype-other-views]");
    const postIntoPage = async (message: InspectReply) => {
      const before = replayed;
      screen.container
        .querySelector("iframe")!
        .contentWindow!.postMessage({ method: "test-replay", message }, "*");
      await vi.waitFor(() => expect(replayed).toBe(before + 1));
    };

    await settled();
    await screen.getByRole("button", { name: "Start annotating" }).click();
    await press(at(0.2, 0.4), at(0.6, 0.58));
    await note("题材轮动 / 申万一级", /^Target: table · .*非银金融/, "表格换成卡片");
    expect(pins(screen.container)).toEqual(["1"]);

    await preview();
    await switchTo("资金风格", () => frame.getByRole("tab", { name: "资金风格" }).click());
    await annotate();
    expect(pins(screen.container)).toEqual([]);
    expect(hiddenNotes()).not.toBeNull();

    await preview();
    await switchTo("题材轮动 / 申万一级", () =>
      frame.getByRole("tab", { name: "题材轮动" }).click(),
    );
    await annotate();
    expect(pins(screen.container)).toEqual(["1"]);
    expect(hiddenNotes()).toBeNull();

    await preview();
    await switchTo("题材轮动 / 概念领涨", () =>
      frame.getByRole("button", { name: "概念领涨" }).click(),
    );
    await annotate();
    expect(pins(screen.container)).toEqual([]);
    await expect.element(screen.getByText(/^1 more notes belong to other tabs/)).toBeVisible();
    const firstKey = keyOf("题材轮动 / 申万一级");
    const conceptKey = keyOf("题材轮动 / 概念领涨");
    expect(firstKey).not.toBe("");
    expect(conceptKey).not.toBe(firstKey);

    const draftMark = {
      groupId: TABS_GROUP,
      variantId: "tabs",
      viewport: "desktop" as const,
      shape: "point" as const,
      box: { x: 63, y: 73.5, w: 14, h: 9 },
      pin: { x: 70, y: 78 },
    };
    await act(() =>
      store.getState().startDraft({
        ...draftMark,
        context: {
          stateKey: firstKey,
          stateLabel: "题材轮动 / 申万一级",
          pageWidth: 728,
          pageHeight: 236,
        },
      }),
    );
    await expect.element(screen.getByText("Note: Clicked spot")).toBeVisible();
    expect(activeLayer().textContent).not.toContain("+");
    await act(() =>
      store.getState().startDraft({
        ...draftMark,
        context: {
          stateKey: conceptKey,
          stateLabel: "题材轮动 / 概念领涨",
          pageWidth: 728,
          pageHeight: 320,
        },
      }),
    );
    expect(activeLayer().textContent).toContain("+");
    await act(() => store.getState().cancelDraft());

    await press(at(0.7, 0.66));
    await expect.element(screen.getByText("View state: 题材轮动 / 概念领涨")).toBeVisible();
    await expect.element(screen.getByText("Target: button · 换 | 煤炭 -0.21% 换")).toBeVisible();
    expect(store.getState().draft?.context).toMatchObject({
      stateKey: conceptKey,
      stateLabel: "题材轮动 / 概念领涨",
      tag: "button",
      targetText: "换 | 煤炭 -0.21% 换",
    });

    const reply = lastReply!;
    await postIntoPage({
      ...reply,
      params: { ...reply.params, detail: { ...reply.params.detail, text: "REPLAYED" } },
    });
    expect(store.getState().draft?.context?.targetText).toBe("换 | 煤炭 -0.21% 换");
    await userEvent.type(editor(), "换成行业ETF{Enter}");
    await expect.element(screen.getByText("换成行业ETF")).toBeVisible();
    expect(pins(screen.container)).toEqual(["2"]);
    await postIntoPage({
      ...reply,
      params: {
        ...reply.params,
        requestId: "never-requested",
        detail: { ...reply.params.detail, text: "FORGED" },
      },
    });
    expect(store.getState().draft).toBeNull();
    expect(
      store.getState().annotations.map((annotation) => annotation.context?.targetText),
    ).not.toContain("FORGED");

    await preview();
    await switchTo("资金风格", () => frame.getByRole("tab", { name: "资金风格" }).click());
    await annotate();
    await press(at(0.2, 0.32), at(0.6, 0.48));
    await note("资金风格", /^Target: table · .*沪股通/, "换成趋势图");
    expect(pins(screen.container)).toEqual(["3"]);

    await preview();
    await switchTo("题材轮动 / 概念领涨", () =>
      frame.getByRole("tab", { name: "题材轮动" }).click(),
    );
    await annotate();
    expect(pins(screen.container)).toEqual(["2"]);
    await expect.element(screen.getByText(/^2 more notes belong to other tabs/)).toBeVisible();
    await preview();
    await switchTo("题材轮动 / 申万一级", () =>
      frame.getByRole("button", { name: "申万一级" }).click(),
    );
    await annotate();
    expect(pins(screen.container)).toEqual(["1"]);
    await expect.element(screen.getByText(/^2 more notes belong to other tabs/)).toBeVisible();

    const capitalKey = keyOf("资金风格");
    expect(
      store
        .getState()
        .annotations.map((annotation) => [
          annotation.context?.stateKey,
          annotation.context?.stateLabel,
          annotation.context?.tag,
          annotation.context?.targetText,
        ]),
    ).toEqual([
      [firstKey, "题材轮动 / 申万一级", "table", "名称 涨跌幅 非银金融 +3.2%"],
      [conceptKey, "题材轮动 / 概念领涨", "button", "换 | 煤炭 -0.21% 换"],
      [capitalKey, "资金风格", "table", "名称 净买入 沪股通 +12.3亿"],
    ]);

    await screen.getByRole("button", { name: "Send 3 notes for a new round" }).click();
    const prompt = readComposerDraftPrompt(SCOPE) ?? "";
    const [head, first, second, third, ...rest] = prompt.split("\n\n");
    expect(head).toContain("[Prototype feedback · Rotation tabs]");
    expect(head).toContain("switch to that tab or panel first");
    expect(first).toContain("1. [Inaccurate · Desktop viewport]");
    expect(first).toContain("   - View state: 题材轮动 / 申万一级");
    expect(first).toMatch(
      /^   - Region: x \d+px to \d+px, y \d+px to \d+px on a \d+×\d+px page \(x 20% to 60%, y 40% to 58%\)$/m,
    );
    expect(first).toContain(
      "   - Target element: table (selector: #sw-first > table) | section: 板块表现 | text: 名称 涨跌幅 非银金融 +3.2%",
    );
    expect(first).toContain("   - Note: 表格换成卡片");
    expect(second).toContain("2. [Inaccurate · Desktop viewport]");
    expect(second).toContain("   - View state: 题材轮动 / 概念领涨");
    expect(second).toMatch(/^   - Region: x \d+px, y \d+px on a \d+×\d+px page \(x 70%, y 66%\)$/m);
    expect(second).toContain(
      "   - Target element: button (selector: #sw-concept > table > tbody > tr:nth-of-type(3) > td:nth-of-type(3) > button) | section: 概念表现 | text: 换 | 煤炭 -0.21% 换",
    );
    expect(second).toContain("   - Note: 换成行业ETF");
    expect(third).toContain("3. [Inaccurate · Desktop viewport]");
    expect(third).toContain("   - View state: 资金风格");
    expect(third).toMatch(
      /^   - Region: x \d+px to \d+px, y \d+px to \d+px on a \d+×\d+px page \(x 20% to 60%, y 32% to 48%\)$/m,
    );
    expect(third).toContain("selector: #panel-capital > section > table");
    expect(third).toContain("text: 名称 净买入 沪股通 +12.3亿");
    expect(third).toContain("   - Note: 换成趋势图");
    expect(rest).toEqual([]);
    expect(first).not.toContain("概念领涨");
    expect(second).not.toContain("非银金融");
    expect(third).not.toContain("题材轮动");
    expect(prompt).not.toContain("undefined");
    expect(prompt).not.toContain("REPLAYED");
    expect(prompt).not.toContain("FORGED");
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const MIXED_NAV_TITLE = "[Prototype] Mixed dashboard: 混合导航";
const MIXED_NAV_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font: 14px sans-serif; }
  table { width: 100%; border-collapse: collapse; }
  td, th { border: 1px solid #ccc; padding: 4px; text-align: left; }
  button { cursor: pointer; }
  .seg { background: #fff; }
  .seg.active { background: #ffd08a; }
  [hidden] { display: none !important; }
</style></head><body>
<main style="height:420px;padding:0">
  <div role="tablist" style="height:36px;display:flex;gap:8px;align-items:center">
    <button role="tab" aria-selected="true" style="height:32px">一级看板</button>
  </div>
  <div style="display:flex;gap:8px;height:36px;align-items:center">
    <button id="seg-a" class="seg active" style="height:32px;width:120px">申万一级</button>
    <button id="seg-b" class="seg" style="height:32px;width:120px">概念领涨</button>
  </div>
  <section id="mix-panel-a" style="height:300px"><h2 style="margin:4px 0">板块表现</h2><table><tr><th>行业</th><th>涨幅</th></tr><tr><td>非银金融</td><td>+0.82%</td></tr></table></section>
  <section id="mix-panel-b" hidden style="height:300px"><h2 style="margin:4px 0">板块表现</h2><table><tr><th>概念</th><th>涨幅</th></tr><tr><td>人形机器人</td><td>+4.10%</td></tr></table></section>
</main>
<script>
  const segA = document.getElementById("seg-a");
  const segB = document.getElementById("seg-b");
  const panelA = document.getElementById("mix-panel-a");
  const panelB = document.getElementById("mix-panel-b");
  const setSeg = (second) => {
    segA.classList.toggle("active", !second);
    segB.classList.toggle("active", second);
    panelA.hidden = second;
    panelB.hidden = !second;
  };
  segA.addEventListener("click", () => setSeg(false));
  segB.addEventListener("click", () => setSeg(true));
</script>
</body></html>`;

const TRANSITION_TITLE = "[Prototype] 收支面板过渡: 透明度切换";
const TRANSITION_PAGE = `<style>
  .pane { position: absolute; left: 0; top: 60px; width: 640px; height: 340px; transition: opacity 450ms ease; }
  [aria-hidden="true"] { opacity: 0; pointer-events: none; }
</style>
<div style="height:50px"><button id="btn-income">收入页</button><button id="btn-expense" style="margin-left:12px">支出页</button></div>
<main style="position:relative;height:420px">
  <section id="t-income" class="pane" role="tabpanel" aria-label="收入"><h2>收入</h2><table><tr><th>项目</th><th>金额</th></tr><tr><td>营业收入</td><td>1200万</td></tr></table></section>
  <section id="t-expense" class="pane" role="tabpanel" aria-label="支出" aria-hidden="true"><h2>支出</h2><table><tr><th>项目</th><th>金额</th></tr><tr><td>采购支出</td><td>800万</td></tr></table></section>
</main>
<script>
  const inc = document.getElementById("t-income");
  const exp = document.getElementById("t-expense");
  document.getElementById("btn-income").addEventListener("click", () => { inc.removeAttribute("aria-hidden"); exp.setAttribute("aria-hidden", "true"); });
  document.getElementById("btn-expense").addEventListener("click", () => { inc.setAttribute("aria-hidden", "true"); exp.removeAttribute("aria-hidden"); });
</script>`;

it("keeps mixed ARIA and class-only inner tabs isolated and survives a pointer cancellation", async () => {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(MIXED_NAV_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["mixed", MIXED_NAV_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(latest?.stateLabel).toContain("一级看板"));
    await screen.getByRole("button", { name: "Start annotating" }).click();
    const activeLayer = () =>
      screen.container.querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
    const layer = activeLayer();
    using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
    const bounds = layer.getBoundingClientRect();
    const cancelAt = { clientX: bounds.left + 120, clientY: bounds.top + 200 };
    await act(() => {
      pointer(layer, "pointerdown", cancelAt, 41);
      pointer(layer, "pointercancel", cancelAt, 41);
    });
    expect(store.getState().draft).toBeNull();

    const scale = bounds.height / latest!.pageHeight;
    const from = { clientX: bounds.left + bounds.width * 0.15, clientY: bounds.top + 100 * scale };
    const to = { clientX: bounds.left + bounds.width * 0.65, clientY: bounds.top + 145 * scale };
    await act(() => pointer(layer, "pointerdown", from, 42));
    await act(() => pointer(layer, "pointermove", to, 42));
    await act(() => pointer(layer, "pointerup", to, 42));

    const editor = () => screen.getByPlaceholder("Describe what is off or what to use instead…");
    await expect.element(editor()).toBeVisible();
    await userEvent.type(editor(), "行业表格换成卡片{Enter}");
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));
    const firstStateKey = latest!.stateKey;
    const firstStateLabel = latest!.stateLabel;

    await screen.getByRole("button", { name: "Preview" }).click();
    const frame = page.frameLocator(screen.getByTitle(MIXED_NAV_TITLE));
    await frame.getByRole("button", { name: "概念领涨" }).click();
    await vi.waitFor(() => expect(latest?.stateKey).not.toBe(firstStateKey));
    expect(latest!.stateLabel).toContain("概念领涨");
    expect(latest!.stateLabel).not.toContain("申万一级");
    await screen.getByRole("button", { name: /^Annotate$/ }).click();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual([]));
    expect(screen.container.querySelector("[data-prototype-other-views]")).not.toBeNull();

    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "申万一级" }).click();
    await vi.waitFor(() => expect(latest?.stateKey).toBe(firstStateKey));
    expect(latest!.stateLabel).toBe(firstStateLabel);
    await screen.getByRole("button", { name: /^Annotate$/ }).click();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

it("restores and isolates canvas notes once a CSS opacity transition settles without new mutations", async () => {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(TRANSITION_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["motion", TRANSITION_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(latest?.stateLabel).toContain("收入"));
    await screen.getByRole("button", { name: "Start annotating" }).click();
    const layer = screen.container.querySelector<HTMLElement>(
      '[data-prototype-annotation-layer="active"]',
    )!;
    using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
    const dragBox = async (fromY: number, toY: number) => {
      const b = layer.getBoundingClientRect();
      const from = { clientX: b.left + b.width * 0.15, clientY: b.top + fromY };
      const to = { clientX: b.left + b.width * 0.7, clientY: b.top + toY };
      await act(() => pointer(layer, "pointerdown", from, 51));
      await act(() => pointer(layer, "pointermove", to, 51));
      await act(() => pointer(layer, "pointerup", to, 51));
    };
    await dragBox(110, 190);
    await expect
      .element(screen.getByPlaceholder("Describe what is off or what to use instead…"))
      .toBeVisible();
    await userEvent.type(
      screen.getByPlaceholder("Describe what is off or what to use instead…"),
      "收入表换卡片{Enter}",
    );
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));

    await screen.getByRole("button", { name: "Preview" }).click();
    const frame = page.frameLocator(screen.getByTitle(TRANSITION_TITLE));
    await frame.getByRole("button", { name: "支出页" }).click();
    await screen.getByRole("button", { name: /^Annotate$/ }).click();

    await dragBox(110, 190);
    await expect
      .element(screen.getByPlaceholder("Describe what is off or what to use instead…"))
      .toBeVisible();
    await userEvent.type(
      screen.getByPlaceholder("Describe what is off or what to use instead…"),
      "支出表换图表{Enter}",
    );
    await vi.waitFor(() => expect(store.getState().annotations).toHaveLength(2));
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["2"]));

    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "收入页" }).click();
    await screen.getByRole("button", { name: /^Annotate$/ }).click();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));

    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "支出页" }).click();
    await screen.getByRole("button", { name: /^Annotate$/ }).click();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["2"]));
    await vi.waitFor(() => {
      const saved = store.getState().annotations;
      expect(saved[0]?.context?.stateLabel).toBe("收入");
      expect(saved[1]?.context?.stateLabel).toBe("支出");
    });
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const HASH_BOX_TITLE = "[Prototype] Toolbar panel: 框选边界";
const TOOLBAR_BOX_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font: 14px sans-serif; }
  table { border-collapse: collapse; }
  td { border: 1px solid #ccc; padding: 4px 12px; }
</style></head><body>
<section style="height:360px;margin:0;padding:0">
  <button id="export-btn" style="display:block;width:240px;height:40px;margin:0;padding:0">导出报表</button>
  <table style="margin-top:40px"><tr><td style="height:28px">非银金融</td><td>+0.82%</td></tr><tr><td style="height:28px">银行</td><td>+0.75%</td></tr></table>
</section>
</body></html>`;

it("keeps boxed text inside a toolbar selection without pulling rows from below it", async () => {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(TOOLBAR_BOX_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["toolbar", HASH_BOX_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(latest).not.toBeNull());
    await screen.getByRole("button", { name: "Start annotating" }).click();
    const activeLayer = () =>
      screen.container.querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
    const dragCss = async (fromCssY: number, toCssY: number) => {
      const layer = activeLayer();
      using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
      const bounds = layer.getBoundingClientRect();
      const scale = bounds.height / latest!.pageHeight;
      const from = { clientX: bounds.left + 20 * scale, clientY: bounds.top + fromCssY * scale };
      const to = { clientX: bounds.left + 200 * scale, clientY: bounds.top + toCssY * scale };
      await act(() => pointer(layer, "pointerdown", from));
      await act(() => pointer(layer, "pointermove", to));
      await act(() => pointer(layer, "pointerup", to));
    };
    const editor = () => screen.getByPlaceholder("Describe what is off or what to use instead…");
    const draftTargetText = () => store.getState().draft?.context?.targetText ?? "";

    await dragCss(4, 34);
    await vi.waitFor(() => expect(draftTargetText()).toContain("导出报表"));
    expect(draftTargetText()).not.toContain("非银金融");
    expect(draftTargetText()).not.toContain("+0.82%");
    await userEvent.type(editor(), "改成下拉菜单{Enter}");
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));

    await dragCss(92, 150);
    await vi.waitFor(() => expect(draftTargetText()).toContain("非银金融"));
    await userEvent.type(editor(), "表格换成卡片{Enter}");
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1", "2"]));

    await screen.getByRole("button", { name: "Send 2 notes for a new round" }).click();
    const prompt = readComposerDraftPrompt(SCOPE) ?? "";
    const chunks = prompt.split("\n\n");
    const first = chunks[1] ?? "";
    const second = chunks[2] ?? "";
    expect(first).toContain("Note: 改成下拉菜单");
    expect(first).toMatch(/Target element: button[^\n]*导出报表/);
    expect(first.split("   - Target element:")[1]?.split("\n")[0]).not.toContain("非银金融");
    expect(second).toContain("Note: 表格换成卡片");
    expect(second).toContain("非银金融");
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

it("fills a draft's view state and target from one inspect reply and skips requests it never sent", () => {
  const store = createPrototypeStore();
  const inspectId = store.getState().startDraft({
    groupId: TABS_GROUP,
    variantId: "tabs",
    viewport: "desktop",
    shape: "point",
    box: { x: 63, y: 73.5, w: 14, h: 9 },
    pin: { x: 70, y: 78 },
    context: { stateKey: '["view","",""]', stateLabel: "", pageWidth: 1014, pageHeight: 236 },
  });
  expect(inspectId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const result = {
    requestId: inspectId,
    state: {
      stateKey: '["nav","",["题材轮动","概念领涨"]]',
      stateLabel: "题材轮动 / 概念领涨",
      hash: "",
      pageWidth: 1014,
      pageHeight: 320,
    },
    detail: {
      selector: "#sw-concept > table > tbody > tr:nth-of-type(3) > td:nth-of-type(3) > button",
      tag: "button",
      sectionTitle: "概念表现",
      text: "换 | 煤炭 -0.21% 换",
    },
  };
  const before = store.getState();
  store.getState().applyInspectResult("never-requested", {
    ...result,
    requestId: "never-requested",
    detail: { selector: "", tag: "", sectionTitle: "", text: "FORGED" },
  });
  expect(store.getState()).toBe(before);

  store.getState().applyInspectResult(inspectId, result);
  expect(store.getState().draft?.context).toEqual({
    stateKey: '["nav","",["题材轮动","概念领涨"]]',
    stateLabel: "题材轮动 / 概念领涨",
    pageWidth: 1014,
    pageHeight: 320,
    selector: "#sw-concept > table > tbody > tr:nth-of-type(3) > td:nth-of-type(3) > button",
    tag: "button",
    sectionTitle: "概念表现",
    targetText: "换 | 煤炭 -0.21% 换",
  });
  expect(
    store.getState().startDraft({
      groupId: TABS_GROUP,
      variantId: "tabs",
      viewport: "desktop",
      shape: "point",
      box: { x: 63, y: 73.5, w: 14, h: 9 },
      pin: { x: 70, y: 78 },
    }),
  ).not.toBe(inspectId);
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

const ASYNC_NOTE_TITLE = "[Prototype] 支出收入夹具: 异步采样归属";
const ASYNC_NOTE_PAGE = `<style>
  .footer-run { animation: footer-glow 650ms ease 1; }
  @keyframes footer-glow { from { opacity: .4; } to { opacity: .95; } }
</style>
<div style="height:44px"><button id="to-exp">去支出</button><button id="to-inc" style="margin-left:12px">去收入</button></div>
<main style="height:360px">
  <section id="p-inc" role="tabpanel" aria-label="收入"><table><tr><td>营业收入</td><td>1200万</td></tr></table></section>
  <section id="p-exp" role="tabpanel" aria-label="支出" hidden><table><tr><td>采购支出</td><td>800万</td></tr></table></section>
</main>
<footer id="foot" style="height:24px">页脚装饰区</footer>
<script>
  const pi = document.getElementById("p-inc");
  const pe = document.getElementById("p-exp");
  document.getElementById("to-exp").addEventListener("click", () => { pi.hidden = true; pe.hidden = false; });
  document.getElementById("to-inc").addEventListener("click", () => { pe.hidden = true; pi.hidden = false; });
  document.getElementById("foot").addEventListener("click", () => { document.getElementById("foot").classList.add("footer-run"); });
</script>`;

it("keeps each saved note bound to its own view and text when an unrelated footer animation is running", async () => {
  await page.viewport(1280, 800);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(ASYNC_NOTE_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["async-note", ASYNC_NOTE_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await screen.getByRole("button", { name: "Preview" }).click();
    const frame = page.frameLocator(screen.getByTitle(ASYNC_NOTE_TITLE));
    await frame.getByRole("button", { name: "去支出" }).click();
    await frame.getByText("页脚装饰区").click();
    await screen.getByRole("button", { name: /^Annotate$/ }).click();

    const layer = screen.container.querySelector<HTMLElement>(
      '[data-prototype-annotation-layer="active"]',
    )!;
    using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
    const markOnce = async (text: string, pointerId: number) => {
      const b = layer.getBoundingClientRect();
      const from = { clientX: b.left + b.width * 0.1, clientY: b.top + 46 };
      const to = { clientX: b.left + b.width * 0.6, clientY: b.top + 80 };
      await act(() => pointer(layer, "pointerdown", from, pointerId));
      await act(() => pointer(layer, "pointermove", to, pointerId));
      await act(() => pointer(layer, "pointerup", to, pointerId));
      const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
      await expect.element(editor).toBeVisible();
      await userEvent.type(editor, `${text}{Enter}`);
    };

    await markOnce("支出标注", 71);

    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "去收入" }).click();
    await screen.getByRole("button", { name: /^Annotate$/ }).click();
    await markOnce("收入标注", 72);

    await vi.waitFor(() => {
      const saved = store.getState().annotations;
      expect(saved).toHaveLength(2);
      expect(saved[0]!.context?.targetText).toBeTruthy();
      expect(saved[1]!.context?.targetText).toBeTruthy();
    });
    const [first, second] = store.getState().annotations;
    expect(first!.context?.stateLabel).toContain("支出");
    expect(first!.context?.stateLabel).not.toContain("收入");
    expect(first!.context?.targetText).toContain("采购支出");
    expect(first!.context?.targetText).not.toContain("营业收入");
    expect(second!.context?.stateLabel).toContain("收入");
    expect(second!.context?.targetText).toContain("营业收入");
    expect(second!.context?.targetText).not.toContain("采购支出");
  } finally {
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const CLASS_TRANSITION_TITLE = "[Prototype] 类切换过渡: 收入与支出";
const CLASS_TRANSITION_PAGE = `<style>
  body { margin: 0; font: 14px sans-serif; }
  .pane { position: absolute; left: 0; top: 60px; width: 640px; height: 340px; transition: opacity 450ms ease; }
  .pane.inactive { opacity: 0; }
  .pane h2 { margin: 0; height: 30px; line-height: 30px; font-size: 18px; }
  .pane .row { position: absolute; left: 0; top: 80px; width: 600px; height: 40px; line-height: 40px; }
</style>
<div style="height:50px"><button id="cb-income">收入页</button><button id="cb-expense" style="margin-left:12px">支出页</button></div>
<main style="position:relative;height:420px">
  <section id="c-income" class="pane" role="tabpanel" aria-label="收入"><h2>收入</h2><div class="row"><span>营业收入</span><span style="margin-left:40px">1200万</span></div></section>
  <section id="c-expense" class="pane inactive" role="tabpanel" aria-label="支出"><h2>支出</h2><div class="row"><span>采购支出</span><span style="margin-left:40px">800万</span></div></section>
</main>
<script>
  const ci = document.getElementById("c-income");
  const ce = document.getElementById("c-expense");
  document.getElementById("cb-income").addEventListener("click", () => { ci.classList.remove("inactive"); ce.classList.add("inactive"); });
  document.getElementById("cb-expense").addEventListener("click", () => { ci.classList.add("inactive"); ce.classList.remove("inactive"); });
</script>`;

it("binds notes saved during class-only transitions to the target view and its DOM anchors", async () => {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(CLASS_TRANSITION_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["class-motion", CLASS_TRANSITION_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(latest?.stateLabel).toContain("收入"));
    await screen.getByRole("button", { name: "Start annotating" }).click();
    const frame = page.frameLocator(screen.getByTitle(CLASS_TRANSITION_TITLE));
    const enterAnnotate = async () => {
      await screen.getByRole("button", { name: /^Annotate$/ }).click();
      expect(
        screen.container.querySelector('[data-prototype-annotation-layer="active"]') !== null,
      ).toBe(true);
    };
    const drawAndSave = async (text: string) => {
      const layer = screen.container.querySelector<HTMLElement>(
        '[data-prototype-annotation-layer="active"]',
      )!;
      using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
      const b = layer.getBoundingClientRect();
      const from = { clientX: b.left, clientY: b.top + 192 };
      const to = { clientX: b.left + b.width * 0.45, clientY: b.top + 228 };
      await act(() => pointer(layer, "pointerdown", from, 61));
      await act(() => pointer(layer, "pointermove", to, 61));
      await act(() => pointer(layer, "pointerup", to, 61));
      const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
      await expect.element(editor).toBeVisible();
      await userEvent.type(editor, `${text}{Enter}`);
    };
    const switchTo = async (name: string) => {
      await screen.getByRole("button", { name: "Preview" }).click();
      await frame.getByRole("button", { name }).click();
    };

    await switchTo("支出页");
    await enterAnnotate();
    await drawAndSave("支出表换图表");

    await vi.waitFor(() => {
      const first = store.getState().annotations[0];
      expect(first?.context?.targetText).toContain("采购支出");
      expect(first?.context?.stateLabel).toContain("支出");
      expect(first?.context?.stateLabel).not.toContain("收入");
    });

    await switchTo("收入页");
    await enterAnnotate();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual([]));
    await switchTo("支出页");
    await enterAnnotate();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));

    await switchTo("收入页");
    await switchTo("支出页");
    await switchTo("收入页");
    await enterAnnotate();
    await drawAndSave("收入表换列表");

    await vi.waitFor(() => {
      const saved = store.getState().annotations;
      expect(saved).toHaveLength(2);
      const second = saved[1]!;
      expect(second.context?.stateLabel).toContain("收入");
      expect(second.context?.targetText).toContain("营业收入");
      expect(second.context?.targetText).not.toContain("采购支出");
      expect(second.context?.selector ?? "").not.toContain("c-expense");
    });
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const PLAIN_SECTION_TITLE = "[Prototype] 普通区块过渡: 收入与支出";
const PLAIN_SECTION_PAGE = `<style>
  body { margin: 0; font: 14px sans-serif; }
  .pane { position: absolute; left: 0; top: 60px; width: 640px; height: 340px; transition: opacity 450ms ease; }
  .pane.inactive { opacity: 0; }
  .pane h2 { margin: 0; height: 30px; line-height: 30px; font-size: 18px; }
  .pane .row { position: absolute; left: 0; top: 80px; width: 600px; height: 40px; line-height: 40px; }
</style>
<div style="height:50px"><button id="ps-tab-inc">收入视图</button><button id="ps-tab-exp" style="margin-left:12px">支出视图</button></div>
<main style="position:relative;height:420px">
  <section id="ps-inc" class="pane"><h2>收入概览</h2><div class="row"><span>营业收入</span><span style="margin-left:40px">1200万</span></div></section>
  <section id="ps-exp" class="pane inactive"><h2>支出概览</h2><div class="row"><span>采购支出</span><span style="margin-left:40px">800万</span></div></section>
</main>
<script>
  const psInc = document.getElementById("ps-inc");
  const psExp = document.getElementById("ps-exp");
  document.getElementById("ps-tab-inc").addEventListener("click", () => { psInc.classList.remove("inactive"); psExp.classList.add("inactive"); });
  document.getElementById("ps-tab-exp").addEventListener("click", () => { psInc.classList.add("inactive"); psExp.classList.remove("inactive"); });
</script>`;

it("keeps mid-transition notes on plain sections bound to the settled target view", async () => {
  await page.viewport(1280, 800);
  const states: PrototypePageState[] = [];
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) states.push(state);
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(PLAIN_SECTION_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["plain-motion", PLAIN_SECTION_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(states.at(-1)?.stateLabel).toContain("收入概览"));
    await screen.getByRole("button", { name: "Start annotating" }).click();
    const frame = page.frameLocator(screen.getByTitle(PLAIN_SECTION_TITLE));
    const enterAnnotate = async () => {
      await screen.getByRole("button", { name: /^Annotate$/ }).click();
      expect(
        screen.container.querySelector('[data-prototype-annotation-layer="active"]') !== null,
      ).toBe(true);
    };
    const drawAndSave = async (text: string, id: number) => {
      const layer = screen.container.querySelector<HTMLElement>(
        '[data-prototype-annotation-layer="active"]',
      )!;
      using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
      const b = layer.getBoundingClientRect();
      const from = { clientX: b.left, clientY: b.top + 192 };
      const to = { clientX: b.left + b.width * 0.45, clientY: b.top + 228 };
      await act(() => pointer(layer, "pointerdown", from, id));
      await act(() => pointer(layer, "pointermove", to, id));
      await act(() => pointer(layer, "pointerup", to, id));
      const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
      await expect.element(editor).toBeVisible();
      await userEvent.type(editor, `${text}{Enter}`);
    };
    const switchTo = async (name: string) => {
      await screen.getByRole("button", { name: "Preview" }).click();
      await frame.getByRole("button", { name }).click();
    };

    await switchTo("支出视图");
    await enterAnnotate();
    await drawAndSave("支出区块换图表", 81);

    await vi.waitFor(() => {
      const first = store.getState().annotations[0];
      expect(first?.context?.targetText).toContain("采购支出");
      expect(first?.context?.targetText).not.toContain("营业收入");
      expect(first?.context?.stateLabel).toContain("支出概览");
      expect(first?.context?.stateLabel).not.toContain("收入概览");
      expect(first?.context?.selector).toContain("ps-exp");
    });

    await switchTo("收入视图");
    await enterAnnotate();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual([]));
    await switchTo("支出视图");
    await enterAnnotate();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));

    await switchTo("收入视图");
    await enterAnnotate();
    await drawAndSave("收入区块换列表", 82);

    await vi.waitFor(() => {
      const saved = store.getState().annotations;
      expect(saved).toHaveLength(2);
      const first = saved[0]!;
      const second = saved[1]!;
      expect(second.context?.stateLabel).toContain("收入概览");
      expect(second.context?.targetText).toContain("营业收入");
      expect(second.context?.targetText).not.toContain("采购支出");
      expect(second.context?.stateKey).not.toBe(first.context?.stateKey);
    });
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["2"]));
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const DELAYED_FADE_TITLE = "[Prototype] 延迟淡入: 收入与支出";
const DELAYED_FADE_PAGE = `<style>
  body { margin: 0; font: 14px sans-serif; }
  .pane { position: absolute; left: 0; top: 60px; width: 640px; height: 340px; }
  #df-inc { opacity: 1; transition: opacity 200ms linear 0s; }
  #df-inc.inactive { opacity: 0; }
  #df-exp { opacity: 1; transition: opacity 400ms linear 60000ms; }
  #df-exp.inactive { opacity: 0; }
  .pane h2 { margin: 0; height: 30px; line-height: 30px; font-size: 18px; }
  .target { position: absolute; left: 40px; top: 60px; width: 220px; height: 44px; }
</style>
<div style="height:50px"><button id="df-tab-inc">收入视图</button><button id="df-tab-exp" style="margin-left:12px">支出视图</button></div>
<main style="position:relative;height:420px">
  <section id="df-inc" class="pane" role="tabpanel" aria-label="收入"><h2>收入</h2><button id="inc-btn" class="target">收入明细</button></section>
  <section id="df-exp" class="pane inactive" role="tabpanel" aria-label="支出"><h2>支出</h2><button id="exp-btn" class="target">支出明细</button></section>
</main>
<script>
  const dfInc = document.getElementById("df-inc");
  const dfExp = document.getElementById("df-exp");
  document.getElementById("df-tab-inc").addEventListener("click", () => { dfInc.classList.remove("inactive"); dfExp.classList.add("inactive"); });
  document.getElementById("df-tab-exp").addEventListener("click", () => { dfInc.classList.add("inactive"); dfExp.classList.remove("inactive"); });
</script>`;

it("picks the delayed fading-in target button during transition-delay instead of the container", async () => {
  await page.viewport(1280, 800);
  const states: PrototypePageState[] = [];
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) states.push(state);
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(DELAYED_FADE_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["delayed-fade", DELAYED_FADE_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(states.at(-1)?.stateLabel).toContain("收入"));
    await screen.getByRole("button", { name: "Start annotating" }).click();
    const frame = page.frameLocator(screen.getByTitle(DELAYED_FADE_TITLE));
    const enterAnnotate = async () => {
      await screen.getByRole("button", { name: /^Annotate$/ }).click();
      expect(
        screen.container.querySelector('[data-prototype-annotation-layer="active"]') !== null,
      ).toBe(true);
    };

    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "支出视图" }).click();
    await enterAnnotate();
    await vi.waitFor(() => expect(states.at(-1)?.stateLabel).toContain("支出"));

    const layer = screen.container.querySelector<HTMLElement>(
      '[data-prototype-annotation-layer="active"]',
    )!;
    using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
    const b = layer.getBoundingClientRect();
    const current = states.at(-1)!;
    const at = {
      clientX: b.left + (150 / current.pageWidth) * b.width,
      clientY: b.top + (192 / current.pageHeight) * b.height,
    };
    await act(() => pointer(layer, "pointerdown", at, 91));
    await act(() => pointer(layer, "pointerup", at, 91));
    const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "延迟淡入按钮换主色{Enter}");

    await vi.waitFor(() => {
      const first = store.getState().annotations[0];
      expect(first?.context?.selector).toContain("exp-btn");
      expect(first?.context?.tag).toBe("button");
      expect(first?.context?.targetText).toContain("支出明细");
      expect(first?.context?.targetText).not.toContain("收入明细");
      expect(first?.context?.sectionTitle).toContain("支出");
      expect(first?.context?.stateLabel).toContain("支出");
      expect(first?.context?.stateLabel).not.toContain("收入");
    });

    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "收入视图" }).click();
    await enterAnnotate();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual([]));
    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("button", { name: "支出视图" }).click();
    await enterAnnotate();
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const GROWING_PAGE_TITLE = "[Prototype] 底部展开: 标注位置不漂移";
const GROWING_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html { padding: 0; }
  body { margin: 0; font: 14px sans-serif; }
  #target { position: absolute; left: 40px; top: 180px; width: 160px; height: 40px; }
</style></head><body>
<div style="height:40px"><button id="toggle-bottom">展开底部</button></div>
<button id="target">目标按钮</button>
<div id="spacer" style="height:460px"></div>
<script>
  const spacer = document.getElementById("spacer");
  const toggle = document.getElementById("toggle-bottom");
  let expanded = false;
  toggle.addEventListener("click", () => {
    expanded = !expanded;
    spacer.style.height = expanded ? "960px" : "460px";
    toggle.textContent = expanded ? "收起底部" : "展开底部";
  });
</script>
</body></html>`;

it("keeps a saved note on its pixel when content below it expands and collapses within the same view", async () => {
  await page.viewport(1280, 800);
  const states: PrototypePageState[] = [];
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) states.push(state);
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(GROWING_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["growing", GROWING_PAGE_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    const layer = () =>
      screen.container.querySelector<HTMLElement>("[data-prototype-annotation-layer]")!;
    const settledAt = async (height: number) => {
      await vi.waitFor(() => {
        const page = states.at(-1)!;
        expect(page.pageHeight).toBe(height);
        const bounds = layer().getBoundingClientRect();
        expect(bounds.height / (bounds.width / page.pageWidth)).toBeCloseTo(height, 0);
      });
    };
    const drawn = () => {
      const bounds = layer().getBoundingClientRect();
      const scale = bounds.width / states.at(-1)!.pageWidth;
      const pin = layer().querySelector("[data-annotation-pin]")!.getBoundingClientRect();
      const box = layer().querySelector(":scope > [aria-hidden]")!.getBoundingClientRect();
      return {
        pinY: (pin.top + pin.height / 2 - bounds.top) / scale,
        boxTop: (box.top - bounds.top) / scale,
        boxBottom: (box.bottom - bounds.top) / scale,
      };
    };
    const expectOnTarget = () => {
      expect(drawn()).toEqual({
        pinY: expect.closeTo(172, 0),
        boxTop: expect.closeTo(172, 0),
        boxBottom: expect.closeTo(228, 0),
      });
    };

    await settledAt(500);
    await screen.getByRole("button", { name: "Start annotating" }).click();
    await vi.waitFor(() => expect(layer().dataset.prototypeAnnotationLayer).toBe("active"));
    {
      const target = layer();
      using _capture = vi.spyOn(target, "setPointerCapture").mockImplementation(() => {});
      const bounds = target.getBoundingClientRect();
      const scale = bounds.height / 500;
      const from = { clientX: bounds.left + 30 * scale, clientY: bounds.top + 172 * scale };
      const to = { clientX: bounds.left + 210 * scale, clientY: bounds.top + 228 * scale };
      await act(() => pointer(target, "pointerdown", from));
      await act(() => pointer(target, "pointermove", to));
      await act(() => pointer(target, "pointerup", to));
    }
    const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "按钮换成主色{Enter}");
    await vi.waitFor(() => {
      const saved = store.getState().annotations[0];
      expect(store.getState().annotations).toHaveLength(1);
      expect(saved?.context?.targetText).toBe("目标按钮");
      expect(saved?.context?.pageHeight).toBe(500);
      expect(Math.round(saved?.baseSize?.height ?? 0)).toBe(500);
    });
    const markedKey = store.getState().annotations[0]!.context!.stateKey;
    expectOnTarget();

    await screen.getByRole("button", { name: "Preview" }).click();
    const frame = page.frameLocator(screen.getByTitle(GROWING_PAGE_TITLE));
    await frame.getByRole("button", { name: "展开底部" }).click();
    await settledAt(1000);
    expect(states.at(-1)?.stateKey).toBe(markedKey);
    expect(pins(screen.container)).toEqual(["1"]);
    expectOnTarget();

    await frame.getByRole("button", { name: "收起底部" }).click();
    await settledAt(500);
    expect(states.at(-1)?.stateKey).toBe(markedKey);
    expect(pins(screen.container)).toEqual(["1"]);
    expectOnTarget();
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const PRESSED_GROWTH_TITLE = "[Prototype] 按住期间页高翻倍: 命中与反馈不漂移";
const PRESSED_GROWTH_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html { padding: 0; }
  body { margin: 0; font: 14px sans-serif; }
  .target { position: absolute; left: 0; width: 100%; height: 40px; }
  #btn-top { top: 180px; }
  #btn-bottom { top: 380px; }
</style></head><body>
<div style="height:40px"><button id="grow-bottom">展开底部</button></div>
<button id="btn-top" class="target">上方按钮</button>
<button id="btn-bottom" class="target">下方按钮</button>
<div id="spacer" style="height:460px"></div>
<script>
  const grow = () => { document.getElementById("spacer").style.height = "960px"; };
  document.getElementById("grow-bottom").addEventListener("click", grow);
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.data?.method !== "test-grow") return;
    grow();
  });
</script>
</body></html>`;

it("keeps the inspect target and the feedback pixels on the button pressed when the page grows taller mid-mark", async () => {
  await page.viewport(1280, 800);
  const states: PrototypePageState[] = [];
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) states.push(state);
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(PRESSED_GROWTH_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["pressed-growth", PRESSED_GROWTH_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    const layer = () =>
      screen.container.querySelector<HTMLElement>("[data-prototype-annotation-layer]")!;
    const settledAt = async (height: number) => {
      await vi.waitFor(() => {
        const current = states.at(-1)!;
        expect(current.pageHeight).toBe(height);
        const bounds = layer().getBoundingClientRect();
        expect(bounds.height / (bounds.width / current.pageWidth)).toBeCloseTo(height, 0);
      });
    };
    await settledAt(500);
    const pageWidth = states.at(-1)!.pageWidth;
    const markedKey = states.at(-1)!.stateKey;
    await screen.getByRole("button", { name: "Start annotating" }).click();
    await vi.waitFor(() => expect(layer().dataset.prototypeAnnotationLayer).toBe("active"));

    const pressed = layer();
    using _capture = vi.spyOn(pressed, "setPointerCapture").mockImplementation(() => {});
    const bounds = pressed.getBoundingClientRect();
    const spot = {
      clientX: bounds.left + bounds.width * 0.5,
      clientY: bounds.top + 200 * (bounds.height / 500),
    };
    await act(() => pointer(pressed, "pointerdown", spot, 95));
    screen.container
      .querySelector("iframe")!
      .contentWindow!.postMessage({ method: "test-grow" }, "*");
    await settledAt(1000);
    expect(store.getState().draft).toBeNull();
    await act(() => pointer(pressed, "pointerup", spot, 95));

    const pressedEditor = screen.getByPlaceholder("Describe what is off or what to use instead…");
    await expect.element(pressedEditor).toBeVisible();
    await userEvent.type(pressedEditor, "上方按钮换主色{Enter}");
    await vi.waitFor(() => {
      const saved = store.getState().annotations[0];
      expect(store.getState().annotations).toHaveLength(1);
      expect(saved?.context?.targetText).toBe("上方按钮");
    });
    const saved = store.getState().annotations[0]!;
    expect(saved.shape).toBe("point");
    expect(saved.context).toMatchObject({
      stateKey: markedKey,
      pageWidth,
      pageHeight: 1000,
      selector: "#btn-top",
      tag: "button",
      targetText: "上方按钮",
    });
    expect(Math.round(saved.baseSize?.width ?? 0)).toBe(pageWidth);
    expect(Math.round(saved.baseSize?.height ?? 0)).toBe(500);

    const grown = layer().getBoundingClientRect();
    const scale = grown.width / pageWidth;
    const pin = layer().querySelector("[data-annotation-pin]")!.getBoundingClientRect();
    const box = layer().querySelector(":scope > [aria-hidden]")!.getBoundingClientRect();
    expect((pin.top + pin.height / 2 - grown.top) / scale).toBeCloseTo(200, 0);
    expect((pin.left + pin.width / 2 - grown.left) / scale).toBeCloseTo(pageWidth / 2, 0);
    expect((box.top - grown.top) / scale).toBeCloseTo(177.5, 0);
    expect((box.bottom - grown.top) / scale).toBeCloseTo(222.5, 0);
    expect(pins(screen.container)).toEqual(["1"]);

    await screen.getByRole("button", { name: "Send 1 notes for a new round" }).click();
    const prompt = readComposerDraftPrompt(SCOPE) ?? "";
    const base = saved.baseSize!;
    expect(prompt).toContain(
      `x ${Math.round(base.width / 2)}px, y 200px on a ${base.width}×${base.height}px page (x 50%, y 40%)`,
    );
    expect(prompt).toContain("text: 上方按钮");
    expect(prompt).toContain("selector: #btn-top");
    expect(prompt).toContain("上方按钮换主色");
    expect(prompt).not.toContain("下方按钮");
    expect(prompt).not.toContain("btn-bottom");
    expect(prompt).not.toContain("400px");
    expect(prompt).not.toContain("1000px");
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

it("folds notes from other views in the rail by default and expands them in global order", async () => {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(TAB_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["tabs-fold", TABS_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(latest?.stateLabel).toBe("题材轮动 / 申万一级"));
    const frame = page.frameLocator(screen.getByTitle(TABS_TITLE));
    const layer = () =>
      screen.container.querySelector<HTMLElement>("[data-prototype-annotation-layer]")!;
    const rail = () =>
      screen.container.querySelector<HTMLElement>("[data-prototype-annotation-rail]")!;
    const fold = () =>
      rail().querySelector<HTMLButtonElement>("button[data-prototype-other-views]");
    const otherList = () => rail().querySelector("[data-prototype-other-views-list]");
    const cards = () => [...rail().querySelectorAll("[data-prototype-annotation]")];
    const annotate = async () => {
      await screen.getByRole("button", { name: /^Annotate$/ }).click();
      await vi.waitFor(() => expect(layer().dataset.prototypeAnnotationLayer).toBe("active"));
    };
    const saveNote = async (text: string) => {
      const target = layer();
      using _capture = vi.spyOn(target, "setPointerCapture").mockImplementation(() => {});
      const bounds = target.getBoundingClientRect();
      const at = {
        clientX: bounds.left + bounds.width * 0.5,
        clientY: bounds.top + bounds.height * 0.5,
      };
      await act(() => pointer(target, "pointerdown", at));
      await act(() => pointer(target, "pointerup", at));
      const editor = screen.getByPlaceholder("Describe what is off or what to use instead…");
      await expect.element(editor).toBeVisible();
      await userEvent.type(editor, `${text}{Enter}`);
    };

    await screen.getByRole("button", { name: "Start annotating" }).click();
    await saveNote("A视图专属意见");
    await screen.getByRole("button", { name: "Preview" }).click();
    await frame.getByRole("tab", { name: "资金风格" }).click();
    await vi.waitFor(() => expect(latest?.stateLabel).toBe("资金风格"));
    await annotate();
    await saveNote("B视图专属意见");
    await vi.waitFor(() => {
      const saved = store.getState().annotations;
      expect(saved).toHaveLength(2);
      expect(saved[0]?.context?.targetText).toBeTruthy();
      expect(saved[1]?.context?.targetText).toBeTruthy();
    });

    expect(fold()).not.toBeNull();
    expect(fold()!.getAttribute("aria-expanded")).toBe("false");
    expect(fold()!.textContent).toContain("1 more notes belong to other tabs");
    expect(otherList()).toBeNull();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]?.textContent).toContain("B视图专属意见");
    expect(railNumbers(screen.container)).toEqual(["2"]);
    expect(screen.container.textContent).not.toContain("A视图专属意见");
    expect(pins(screen.container)).toEqual(["2"]);

    await act(() => void fold()!.click());
    expect(fold()!.getAttribute("aria-expanded")).toBe("true");
    expect(fold()!.textContent).toContain("1 notes from other tabs or views are expanded below");
    expect(fold()!.textContent).not.toContain("Expand this list");
    expect(otherList()).not.toBeNull();
    expect(cards()).toHaveLength(2);
    expect(cards()[0]?.textContent).toContain("B视图专属意见");
    expect(cards()[1]?.textContent).toContain("A视图专属意见");
    expect(cards()[1]?.querySelector("[data-prototype-annotation-view]")?.textContent).toBe(
      "题材轮动 / 申万一级",
    );
    expect(railNumbers(screen.container)).toEqual(["2", "1"]);
    expect(pins(screen.container)).toEqual(["2"]);

    await act(() => void fold()!.click());
    expect(fold()!.getAttribute("aria-expanded")).toBe("false");
    expect(fold()!.textContent).toContain("1 more notes belong to other tabs");
    expect(fold()!.textContent).not.toContain("expanded below");
    expect(otherList()).toBeNull();
    expect(cards()).toHaveLength(1);
    expect(screen.container.textContent).not.toContain("A视图专属意见");
    expect(railNumbers(screen.container)).toEqual(["2"]);
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

const SWITCH_NAME_TITLE = "[Prototype] 切换命名: 面板身份";
const SWITCH_NAME_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font-family: sans-serif; }
  button { padding: 4px 10px; }
  section { padding: 8px; min-height: 60px; }
</style></head><body><main>
  <h1>账单汇总</h1>
  <div id="names">
    <button onclick="heading.textContent=this.textContent">收入</button>
    <button onclick="heading.textContent=this.textContent">其他收入</button>
    <button onclick="heading.textContent='收入 (12 笔)'">计数</button>
  </div>
  <section id="detail"><h3 id="heading">收入</h3></section>
  <div id="report-tabs">
    <button onclick="reportTitle.textContent=this.textContent + '明细'">资产</button>
    <button onclick="reportTitle.textContent=this.textContent + '明细'">负债</button>
  </div>
  <section id="report"><h3 id="reportTitle">资产明细</h3></section>
  <div role="toolbar">
    <button onclick="this.textContent='导出中'; setTimeout(() => parent.postMessage({ switchDone: true }, '*'), 0)">导出</button>
    <button>打印</button>
  </div>
  <section id="history"><h3>导出记录</h3></section>
</main></body></html>`;

it("keys swapped panel content by switch names and keeps one key through toolbar actions", async () => {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  const current = () => latest;
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(SWITCH_NAME_PAGE) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [["switch-names", SWITCH_NAME_TITLE]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(current()?.stateLabel).toBe("账单汇总 / 收入"));
    const frame = page.frameLocator(screen.getByTitle(SWITCH_NAME_TITLE));
    const incomeKey = current()!.stateKey;
    const switchTo = async (control: string, label: string) => {
      await frame.getByRole("button", { name: control }).click();
      await vi.waitFor(() => expect(current()?.stateLabel).toBe(label));
    };

    await switchTo("其他收入", "账单汇总 / 其他收入");
    expect(current()!.stateKey).not.toBe(incomeKey);
    await switchTo("收入", "账单汇总 / 收入");
    expect(current()!.stateKey).toBe(incomeKey);

    await switchTo("计数", "账单汇总 / 收入");
    expect(current()?.stateKey).toBe(incomeKey);
    await switchTo("收入", "账单汇总 / 收入");
    expect(current()?.stateKey).toBe(incomeKey);

    await switchTo("负债", "账单汇总 / 收入 / 负债明细");
    expect(current()!.stateKey).not.toBe(incomeKey);
    await switchTo("资产", "账单汇总 / 收入");
    expect(current()?.stateKey).toBe(incomeKey);

    const exported = new Promise<void>((resolve) => {
      const onDone = (event: MessageEvent) => {
        if (event.data?.switchDone !== true) return;
        window.removeEventListener("message", onDone);
        resolve();
      };
      window.addEventListener("message", onDone);
    });
    await frame.getByRole("button", { name: "导出" }).click();
    await exported;
    expect(current()?.stateKey).toBe(incomeKey);
    expect(current()?.stateLabel).toBe("账单汇总 / 收入");
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
});

type InspectResult = NonNullable<ReturnType<typeof readPrototypeInspectResult>>;
type PageView = ReturnType<typeof mountPrototypePage>;
const viewOf = (state: PrototypePageState) =>
  [state.stateKey, state.stateLabel, state.hash] as const;
let stableInspectSeq = 0;

function mountPrototypePage(html: string, title: string) {
  const frame = document.createElement("iframe");
  frame.title = title;
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.style.cssText = "display:block;width:728px;height:600px;border:0";
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(html) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  frame.src = url;
  document.body.appendChild(frame);
  const states: PrototypePageState[] = [];
  const signals = new Map<string, number>();
  const fromFrame = (event: MessageEvent) => event.source === frame.contentWindow;
  const onMessage = (event: MessageEvent) => {
    if (!fromFrame(event)) return;
    const state = readPrototypePageState(event.data);
    if (state !== undefined) states.push(state);
    const data = event.data as { testSignal?: unknown; testAck?: unknown } | null;
    for (const signal of [data?.testSignal, data?.testAck]) {
      if (typeof signal === "string") signals.set(signal, (signals.get(signal) ?? 0) + 1);
    }
  };
  window.addEventListener("message", onMessage);
  const post = (message: unknown) => frame.contentWindow!.postMessage(message, "*");
  return {
    frame,
    states,
    latest: () => states.at(-1) ?? null,
    signals: (name: string) => signals.get(name) ?? 0,
    send: post,
    report: async () => {
      const before = states.length;
      post(prototypeReportStateMessage());
      await vi.waitFor(() => expect(states.length).toBeGreaterThan(before));
      return states.slice(before);
    },
    inspect: async (requestId: string) => {
      let reply: InspectResult | undefined;
      const onReply = (event: MessageEvent) => {
        if (!fromFrame(event)) return;
        const result = readPrototypeInspectResult(event.data);
        if (result?.requestId === requestId) reply = result;
      };
      window.addEventListener("message", onReply);
      try {
        post(prototypeInspectRequestMessage(requestId, { x: 4, y: 6, w: 40, h: 30 }));
        await vi.waitFor(() => expect(reply).toBeDefined());
        return reply!;
      } finally {
        window.removeEventListener("message", onReply);
      }
    },
    close: () => {
      window.removeEventListener("message", onMessage);
      frame.remove();
      URL.revokeObjectURL(url);
    },
  };
}

async function expectStableView(view: PageView) {
  const first = (await view.report())[0]!;
  const later = [
    (await view.report())[0]!,
    (await view.inspect(`stable-view-${++stableInspectSeq}`)).state,
    (await view.report())[0]!,
  ];
  for (const state of later) expect(viewOf(state)).toEqual(viewOf(first));
  return first;
}

const identityDocument = (body: string, script: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font: 14px sans-serif; }
  h1 { font-size: 20px; height: 32px; margin: 0; }
  button { padding: 4px 10px; height: 28px; }
  section { padding: 8px; width: 600px; min-height: 80px; }
  h3 { font-size: 15px; height: 24px; margin: 0 0 6px; }
</style></head><body>${body}<script>
  const setTitle = (text) => { document.getElementById("title").textContent = text; };
  ${script}
</script><script>
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (data?.method === "test-set-heading") setTitle(data.text);
    if (data?.method === "test-untrusted-click") document.querySelectorAll("#flows button")[data.index].click();
    if (data?.method === "test-swap-groups") document.getElementById("primary").after(document.getElementById("secondary"));
    if (data?.method === "test-toggle-flows") {
      const flows = document.getElementById("flows");
      flows.hidden = !flows.hidden;
      window.parent.postMessage({ testSignal: flows.hidden ? "flows-hidden" : "flows-shown" }, "*");
      setTimeout(() => parent.postMessage({ testSignal: "flows-settled" }, "*"), 260);
    }
    if (data?.method === "test-set-text") document.getElementById(data.id).textContent = data.text;
    if (data?.method === "test-set-attr")
      document.querySelector(data.selector).setAttribute(data.name, data.value);
    if (data?.method === "test-set-html") document.getElementById(data.id).innerHTML = data.html;
    if (data?.method === "test-wrap-flows") {
      const flows = document.getElementById("flows");
      const wrapper = document.createElement("header");
      flows.before(wrapper);
      wrapper.append(flows);
    }
    if (data?.method) window.parent.postMessage({ testAck: data.method }, "*");
  });
</script></body></html>`;

const COMPOSITE_PAGE = identityDocument(
  `<main>
  <h1>账单汇总</h1>
  <div id="flows"><button onclick="setFlow('收入')">收入</button><button onclick="setFlow('支出')">支出</button></div>
  <section id="detail" aria-label="明细"><h3 id="title">收入明细</h3><p id="body">工资 1200</p></section>
</main>`,
  `const setFlow = (flow) => {
    setTitle(flow + "明细");
    document.getElementById("body").textContent = flow === "收入" ? "工资 1200" : "房租 3000";
  };`,
);

const TWO_GROUP_PAGE = identityDocument(
  `<main>
  <h1>账单汇总</h1>
  <div id="primary"><button onclick="setRegion('汇总')">汇总</button><button onclick="setRegion('明细')">明细</button></div>
  <div id="secondary"><button onclick="setFlow('收入')">收入</button><button onclick="setFlow('支出')">支出</button></div>
  <section id="detail" aria-label="明细"><h3 id="title">收入</h3><p id="body">工资 1200</p></section>
</main>`,
  `const setRegion = (region) => { document.getElementById("detail").setAttribute("aria-label", region); };
  const setFlow = (flow) => {
    setTitle(flow);
    document.getElementById("body").textContent = flow === "收入" ? "工资 1200" : "房租 3000";
  };`,
);

const flowPage = (heading: string) =>
  identityDocument(
    `<main>
  <h1>账单汇总</h1>
  <div id="flows"><button onclick="setFlow('收入')">收入</button><button onclick="setFlow('支出')">支出</button></div>
  <section id="detail"><h3 id="title">${heading}</h3><p id="body">工资 1200</p></section>
</main>`,
    "const setFlow = (flow) => setTitle(flow);",
  );

const BEHAVIOR_PAGE = identityDocument(
  `<main>
  <h1>账单汇总</h1>
  <div id="flows"><button onclick="setFlow('资产')">资产</button><button onclick="setFlow('负债')">负债</button></div>
  <section id="report"><h3 id="title">资产明细</h3><p id="body">存款 800</p></section>
</main>`,
  `const setFlow = (flow) => {
    setTitle(flow + "明细");
    document.getElementById("body").textContent = flow === "资产" ? "存款 800" : "房贷 2000";
  };`,
);

const toolbarPage = (options: { toolbar: boolean; rename: boolean; retitle: boolean }) =>
  identityDocument(
    `<main>
  <h1>账单汇总</h1>
  <div id="tools"${options.toolbar ? ' role="toolbar"' : ""}><button onclick="exporting(this)">导出</button><button>打印</button></div>
  <section id="history"><h3 id="title">导出记录</h3><p id="body">最近一次：昨天</p></section>
</main>`,
    `const exporting = (button) => {
      ${options.rename ? 'button.textContent = "导出中";' : ""}
      ${options.retitle ? 'setTitle("导出完成");' : ""}
      document.getElementById("body").textContent = "最近一次：刚刚";
      setTimeout(() => parent.postMessage({ testSignal: "settled" }, "*"), 260);
    };`,
  );

it("resolves a composite heading against an independent region name in real Chromium from the first automatic report", async () => {
  const view = mountPrototypePage(COMPOSITE_PAGE, "[Prototype] R8-1 收支明细");
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入明细"));
    const income = await expectStableView(view);
    expect(JSON.parse(income.stateKey)).toEqual(["view", ["detail|收入明细"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle("[Prototype] R8-1 收支明细"));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(JSON.parse(expense.stateKey)).toEqual(["view", ["detail|支出明细"], "账单汇总"]);
    expect(expense.stateLabel).toBe("账单汇总 / 支出明细");

    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(income));
  } finally {
    view.close();
  }
});

it("keeps two real switch groups as separate dimensions of one panel in key and label", async () => {
  const title = "[Prototype] R8-2 两组命名";
  const view = mountPrototypePage(TWO_GROUP_PAGE, title);
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 明细 / 收入"));
    const income = await expectStableView(view);
    expect(JSON.parse(income.stateKey)).toEqual(["view", ["detail|明细|收入"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle(title));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(JSON.parse(expense.stateKey)).toEqual(["view", ["detail|明细|支出"], "账单汇总"]);
    expect(expense.stateLabel).toBe("账单汇总 / 明细 / 支出");

    await frame.getByRole("button", { name: "汇总" }).click();
    const summary = await expectStableView(view);
    expect(JSON.parse(summary.stateKey)).toEqual(["view", ["detail|汇总|支出"], "账单汇总"]);
    expect(summary.stateLabel).toBe("账单汇总 / 汇总 / 支出");

    await view.send({ method: "test-swap-groups" });
    await vi.waitFor(() => expect(view.signals("test-swap-groups")).toBe(1));
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(summary));

    await frame.getByRole("button", { name: "收入" }).click();
    await frame.getByRole("button", { name: "明细" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(income));
  } finally {
    view.close();
  }
});

it("keeps one key through real toolbar feedback whatever the toolbar role, button rename, or title change", async () => {
  for (const toolbar of [true, false]) {
    for (const rename of [true, false]) {
      for (const retitle of [true, false]) {
        const title = `[Prototype] R8-3 工具栏 ${Number(toolbar)}${Number(rename)}${Number(retitle)}`;
        const view = mountPrototypePage(toolbarPage({ toolbar, rename, retitle }), title);
        try {
          await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总"));
          const before = await expectStableView(view);
          expect(JSON.parse(before.stateKey)).toEqual(["view", ["history"], "账单汇总"]);

          await page
            .frameLocator(page.getByTitle(title))
            .getByRole("button", { name: "导出" })
            .click();
          await vi.waitFor(() => expect(view.signals("settled")).toBe(1));
          expect(viewOf(await expectStableView(view))).toEqual(viewOf(before));
          for (const state of view.states) expect(viewOf(state)).toEqual(viewOf(before));
        } finally {
          view.close();
        }
      }
    }
  }
});

it("keys statically resolvable views identically across three independent iframe sessions", async () => {
  const incomeStates: PrototypePageState[] = [];
  const expenseStates: PrototypePageState[] = [];
  const first = mountPrototypePage(flowPage("收入"), "[Prototype] R8-4 实例一");
  try {
    await vi.waitFor(() => expect(first.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const frame = page.frameLocator(page.getByTitle("[Prototype] R8-4 实例一"));
    incomeStates.push(await expectStableView(first));
    await frame.getByRole("button", { name: "支出" }).click();
    expenseStates.push(await expectStableView(first));
    await frame.getByRole("button", { name: "收入" }).click();
    incomeStates.push(await expectStableView(first));
  } finally {
    first.close();
  }
  const second = mountPrototypePage(flowPage("支出"), "[Prototype] R8-4 实例二");
  try {
    await vi.waitFor(() => expect(second.latest()?.stateLabel).toBe("账单汇总 / 支出"));
    const frame = page.frameLocator(page.getByTitle("[Prototype] R8-4 实例二"));
    expenseStates.push(await expectStableView(second));
    await frame.getByRole("button", { name: "收入" }).click();
    incomeStates.push(await expectStableView(second));
    await frame.getByRole("button", { name: "支出" }).click();
    expenseStates.push(await expectStableView(second));
  } finally {
    second.close();
  }
  const third = mountPrototypePage(flowPage("加载中"), "[Prototype] R8-4 实例三");
  try {
    await vi.waitFor(() => expect(third.latest()?.stateLabel).toBe("账单汇总"));
    const loading = await expectStableView(third);
    expect(JSON.parse(loading.stateKey)).toEqual(["view", ["detail"], "账单汇总"]);
    await third.send({ method: "test-set-heading", text: "收入" });
    incomeStates.push(await expectStableView(third));
    const frame = page.frameLocator(page.getByTitle("[Prototype] R8-4 实例三"));
    await frame.getByRole("button", { name: "支出" }).click();
    expenseStates.push(await expectStableView(third));
    await frame.getByRole("button", { name: "收入" }).click();
    incomeStates.push(await expectStableView(third));
  } finally {
    third.close();
  }
  expect(JSON.parse(incomeStates[0]!.stateKey)).toEqual(["view", ["detail|收入"], "账单汇总"]);
  expect(incomeStates[0]!.stateLabel).toBe("账单汇总 / 收入");
  expect(expenseStates[0]!.stateLabel).toBe("账单汇总 / 支出");
  expect(incomeStates[0]!.stateKey).not.toBe(expenseStates[0]!.stateKey);
  for (const state of incomeStates) expect(viewOf(state)).toEqual(viewOf(incomeStates[0]!));
  for (const state of expenseStates) expect(viewOf(state)).toEqual(viewOf(expenseStates[0]!));
});

it("learns a behavior-only switch from mouse and keyboard clicks but never from programmatic or untrusted ones", async () => {
  const title = "[Prototype] 行为学习输入方式";
  const view = mountPrototypePage(BEHAVIOR_PAGE, title);
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总"));
    const bare = ["view", ["report"], "账单汇总"];
    expect(JSON.parse((await expectStableView(view)).stateKey)).toEqual(bare);
    const frame = page.frameLocator(page.getByTitle(title));
    const learned = ["view", ["report|负债明细"], "账单汇总"];

    await view.send({ method: "test-set-heading", text: "负债明细" });
    expect(JSON.parse((await view.report())[0]!.stateKey)).toEqual(bare);
    await view.send({ method: "test-set-heading", text: "资产明细" });
    await view.send({ method: "test-untrusted-click", index: 1 });
    await vi.waitFor(() => expect(view.signals("test-untrusted-click")).toBe(1));
    expect(JSON.parse((await view.report())[0]!.stateKey)).toEqual(bare);
    await view.send({ method: "test-set-heading", text: "资产明细" });

    await frame.getByRole("button", { name: "资产" }).click();
    await userEvent.keyboard("{Tab}{Enter}");
    expect(JSON.parse((await view.report())[0]!.stateKey)).toEqual(learned);
    expect(view.latest()?.stateLabel).toBe("账单汇总 / 负债明细");

    await frame.getByRole("button", { name: "资产" }).click();
    expect(JSON.parse((await view.report())[0]!.stateKey)).toEqual(bare);
    await frame.getByRole("button", { name: "资产" }).click();
    await userEvent.keyboard("{Tab} ");
    expect(JSON.parse((await view.report())[0]!.stateKey)).toEqual(learned);
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(view.states.at(-1)!));
  } finally {
    view.close();
  }
});

async function hostViewLoop(params: {
  readonly listTabs?: boolean;
  readonly targetSelector?: string;
  readonly id: string;
  readonly title: string;
  readonly page: string;
  readonly income: string;
  readonly expense: string;
}) {
  await page.viewport(1280, 800);
  let latest: PrototypePageState | null = null;
  const onMessage = (event: MessageEvent) => {
    const state =
      readPrototypePageState(event.data) ?? readPrototypeInspectResult(event.data)?.state;
    if (state !== undefined) latest = state;
  };
  window.addEventListener("message", onMessage);
  const url = URL.createObjectURL(
    new Blob([injectHtmlRenderBootstrap(params.page) + HTML_RENDER_ANNOTATION_SCRIPT], {
      type: "text/html",
    }),
  );
  mocks.items = renders("run-1", [[params.id, params.title]]);
  mocks.assetUrl = url;
  useComposerDraftStore.getState().setPrompt(SCOPE, "");
  const store = createPrototypeStore();
  const current = () => latest;
  try {
    await using screen = await render(
      <PrototypeStoreProvider store={store}>{timeline(mocks.items)}</PrototypeStoreProvider>,
      { router: false },
    );
    await vi.waitFor(() => expect(current()?.stateLabel).toBe(params.income));
    const frame = page.frameLocator(screen.getByTitle(params.title));
    const activeLayer = () =>
      screen.container.querySelector<HTMLElement>('[data-prototype-annotation-layer="active"]')!;
    const at = (x: number, y: number) => {
      const bounds = activeLayer().getBoundingClientRect();
      return { clientX: bounds.left + bounds.width * x, clientY: bounds.top + bounds.height * y };
    };
    const press = async (from: { clientX: number; clientY: number }) => {
      const layer = activeLayer();
      using _capture = vi.spyOn(layer, "setPointerCapture").mockImplementation(() => {});
      await act(() => pointer(layer, "pointerdown", from));
      await act(() => pointer(layer, "pointerup", from));
    };
    const editor = () => screen.getByPlaceholder("Describe what is off or what to use instead…");
    const annotate = async () => {
      await screen.getByRole("button", { name: /^Annotate$/ }).click();
      await vi.waitFor(() => expect(activeLayer()).not.toBeNull());
    };
    const settled = async () => {
      await vi.waitFor(() => {
        const box = screen.container.querySelector("iframe")!.getBoundingClientRect();
        expect(box.height / box.width).toBeCloseTo(current()!.pageHeight / current()!.pageWidth, 2);
      });
    };
    const switchTo = async (view: string, control: string) => {
      await screen.getByRole("button", { name: "Preview" }).click();
      if (params.listTabs) {
        await frame.getByRole("tab", { name: control === "收入" ? "列表" : "图表" }).click();
      } else await frame.getByRole("button", { name: control }).click();
      await vi.waitFor(() => expect(current()?.stateLabel).toBe(view));
      await settled();
      await annotate();
    };
    const noteOn = async (view: string, text: string) => {
      await press(at(0.5, 0.5));
      await expect.element(screen.getByText(`View state: ${view}`)).toBeVisible();
      await expect.element(editor()).toBeVisible();
      await userEvent.type(editor(), `${text}{Enter}`);
    };
    const noteA = "收入画面标注";
    const noteB = "支出画面标注";

    await settled();
    await screen.getByRole("button", { name: "Start annotating" }).click();
    await noteOn(params.income, noteA);
    expect(pins(screen.container)).toEqual(["1"]);

    await switchTo(params.expense, "支出");
    expect(pins(screen.container)).toEqual([]);
    expect(screen.container.querySelector("[data-prototype-other-views]")).not.toBeNull();
    expect(screen.container.textContent).not.toContain(noteA);

    if (params.listTabs) {
      await expect.element(screen.getByText(/^1 more notes belong to other tabs/)).toBeVisible();
      await switchTo(params.income, "收入");
      await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));
      return;
    }

    await noteOn(params.expense, noteB);
    await vi.waitFor(() => expect(store.getState().annotations).toHaveLength(2));
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["2"]));

    await switchTo(params.income, "收入");
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["1"]));
    expect(screen.container.textContent).not.toContain(noteB);

    await switchTo(params.expense, "支出");
    await vi.waitFor(() => expect(pins(screen.container)).toEqual(["2"]));
    expect(screen.container.textContent).not.toContain(noteA);

    const [first, second] = store.getState().annotations;
    expect([first?.context?.stateLabel, second?.context?.stateLabel]).toEqual([
      params.income,
      params.expense,
    ]);
    expect(first?.context?.stateKey).not.toBe(second?.context?.stateKey);
    if (params.targetSelector) {
      expect(first?.context?.selector).toBe(params.targetSelector);
      expect(second?.context?.selector).toBe(params.targetSelector);
      expect(first?.pin).toEqual(second?.pin);
    }

    await screen.getByRole("button", { name: "Send 2 notes for a new round" }).click();
    const chunks = (readComposerDraftPrompt(SCOPE) ?? "").split("\n\n");
    const chunkA = chunks.find((chunk) => chunk.includes(`Note: ${noteA}`)) ?? "";
    const chunkB = chunks.find((chunk) => chunk.includes(`Note: ${noteB}`)) ?? "";
    expect(chunkA).toContain(`View state: ${params.income}`);
    expect(chunkA).not.toContain(params.expense);
    expect(chunkB).toContain(`View state: ${params.expense}`);
    expect(chunkB).not.toContain(params.income);
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(url);
    mocks.assetUrl = "about:blank";
    useComposerDraftStore.getState().setPrompt(SCOPE, "");
  }
}

it("isolates list pins after six pressed toolbar buttons", async () => {
  const tools = ["加粗", "斜体", "下划线", "居中", "自动保存", "换行"];
  await hostViewLoop({
    listTabs: true,
    id: "toolbar-tabs",
    title: "[Prototype] 列表图表",
    income: "列表 / 明细",
    expense: "图表 / 明细",
    page: identityDocument(
      `<main><div role="toolbar">${tools.map((text) => `<button aria-pressed="true">${text}</button>`).join("")}</div>
    <div role="tablist">${["列表", "图表"].map((text, index) => `<button role="tab" aria-selected="${index === 0}" onclick="for(const tab of this.parentNode.children) tab.setAttribute('aria-selected',tab===this);setTitle(this.textContent)">${text}</button>`).join("")}</div>
    <section role="tabpanel" id="detail" aria-label="明细"><span id="title">列表</span></section></main>`,
      "",
    ),
  });
});

it("keeps marks on the same save button apart when class-only tabs switch a fixed panel", async () => {
  await hostViewLoop({
    id: "class-only-views",
    title: "[Prototype] 固定面板视图",
    targetSelector: "#save",
    income: "订单 / 收入 / 明细",
    expense: "订单 / 支出 / 明细",
    page: identityDocument(
      `<main style="min-height:400px"><h1>订单</h1><div id="flows"><button class="on">收入</button><button>支出</button></div>
      <section id="detail" role="tabpanel" aria-label="明细"><p id="title">收入记录</p>
      <button id="save" style="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)">保存</button></section></main>`,
      `for (const button of document.querySelectorAll("#flows button")) button.onclick = () => {
        for (const other of button.parentElement.children) other.classList.toggle("on", other === button);
        setTitle(button.textContent + "记录");
      };`,
    ),
  });
});

it("learns a delayed panel heading in Chromium", async () => {
  const title = "[Prototype] 延迟明细";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>订单</h1><section id="detail" role="tabpanel" aria-label="账目">
    <div id="flows"><button onclick="setTitle('收入明细')">收入</button><button onclick="setTimeout(()=>{document.getElementById('title').firstChild.nodeValue='支出明细'},40)">支出</button></div>
    <h3 id="title">收入明细</h3></section></main>`,
      "",
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()).not.toBeNull());
    const initial = await expectStableView(view);
    await page.frameLocator(page.getByTitle(title)).getByRole("button", { name: "支出" }).click();
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toContain("支出明细"));
    expect((await expectStableView(view)).stateKey).not.toBe(initial.stateKey);
  } finally {
    view.close();
  }
});

it("keeps notes on the composite income and expense views apart and labels each for the model", async () => {
  await hostViewLoop({
    id: "composite-views",
    title: "[Prototype] 复合标题视图闭环",
    page: COMPOSITE_PAGE,
    income: "账单汇总 / 收入明细",
    expense: "账单汇总 / 支出明细",
  });
});

it("keeps notes on the two-dimension income and expense views apart and labels each for the model", async () => {
  await hostViewLoop({
    id: "two-group-views",
    title: "[Prototype] 两组命名视图闭环",
    page: TWO_GROUP_PAGE,
    income: "账单汇总 / 明细 / 收入",
    expense: "账单汇总 / 明细 / 支出",
  });
});

it("keeps a confirmed panel identity in real Chromium while its switch group is hidden and after it returns", async () => {
  const title = "[Prototype] 隐藏切换组";
  const view = mountPrototypePage(flowPage("收入"), title);
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const confirmed = await expectStableView(view);
    expect(JSON.parse(confirmed.stateKey)).toEqual(["view", ["detail|收入"], "账单汇总"]);
    const toggleFlows = async (signal: "flows-hidden" | "flows-shown") => {
      const before = view.signals("flows-settled");
      await view.send({ method: "test-toggle-flows" });
      await vi.waitFor(() => expect(view.signals("flows-settled")).toBe(before + 1));
      expect(view.signals(signal)).toBe(1);
      expect(viewOf(await expectStableView(view))).toEqual(viewOf(confirmed));
      for (const state of view.states) expect(viewOf(state)).toEqual(viewOf(confirmed));
    };
    await toggleFlows("flows-hidden");
    await toggleFlows("flows-shown");
  } finally {
    view.close();
  }
});

const FLOWS = `<div id="flows"><button onclick="setFlow('收入')">收入</button><button onclick="setFlow('支出')">支出</button></div>`;
const keyOf = (state: PrototypePageState) => JSON.parse(state.stateKey);
const settleSignal = async (view: PageView, signal: string) => {
  await vi.waitFor(() => expect(view.signals(signal)).toBeGreaterThan(0));
};

it("keeps a learned behavioral identity through a count refresh and drops it when its group changes in real Chromium", async () => {
  const title = "[Prototype] 行为映射计数刷新";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1>${FLOWS}<section id="report"><h3 id="title">收入明细</h3></section></main>`,
      `const setFlow = (flow) => setTitle(flow + "明细");`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总"));
    const start = await expectStableView(view);
    expect(keyOf(start)).toEqual(["view", ["report"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle(title));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["view", ["report|支出明细"], "账单汇总"]);
    expect(expense.stateLabel).toBe("账单汇总 / 支出明细");

    await view.send({ method: "test-set-text", id: "title", text: "支出明细 (12 笔)" });
    await settleSignal(view, "test-set-text");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(expense));

    await view.send({
      method: "test-set-html",
      id: "flows",
      html: "<button>日</button><button>月</button>",
    });
    await settleSignal(view, "test-set-html");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
  } finally {
    view.close();
  }
});

it("learns a second switch group on a panel that already carries a static dimension in real Chromium", async () => {
  const title = "[Prototype] 静态维度与二级学习";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><div id="primary"><button>明细</button><button>概览</button></div>${FLOWS}<section id="detail" aria-label="明细"><h3 id="title">收入统计</h3></section></main>`,
      `const setFlow = (flow) => setTitle(flow + "统计");`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 明细"));
    const start = await expectStableView(view);
    expect(keyOf(start)).toEqual(["view", ["detail|明细"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle(title));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["view", ["detail|明细|支出统计"], "账单汇总"]);
    expect(expense.stateLabel).toBe("账单汇总 / 明细 / 支出统计");

    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
  } finally {
    view.close();
  }
});

const PRESSED_FLOWS = `<div id="flows"><button aria-pressed="true">收入</button><button aria-pressed="false">支出</button></div>`;
const PRESS_ON_CLICK = `document.querySelectorAll("#flows button").forEach((button, index, all) => {
  button.addEventListener("click", () => all.forEach((other, at) => other.setAttribute("aria-pressed", String(at === index))));
});`;

it("lets the active candidate of a live switch group win alone across repeated visits in real Chromium", async () => {
  const title = "[Prototype] 同组胜选维度";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1>${PRESSED_FLOWS}<section id="detail" aria-label="支出"><h3 id="title">收入</h3></section></main>`,
      PRESS_ON_CLICK,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const income = await expectStableView(view);
    expect(keyOf(income)).toEqual(["nav", "", [["#flows", "收入"]], ["detail|收入"]]);
    const frame = page.frameLocator(page.getByTitle(title));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["nav", "", [["#flows", "支出"]], ["detail|支出"]]);
    expect(expense.stateLabel).toBe("账单汇总 / 支出");

    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(income));
  } finally {
    view.close();
  }
});

it("keeps the fourth active dimension stable across synthetic and trusted clicks", async () => {
  const title = "[Prototype] 第四维页签";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1>${["今年", "全站", "月"].map((name) => `<div><button aria-pressed="true">${name}</button><button>其他</button></div>`).join("")}
    <section role="tabpanel" id="detail" aria-label="明细"><div id="flows" role="tablist">
    <button role="tab" aria-selected="true">收入</button><button role="tab" aria-selected="false">支出</button></div><h3 id="title">收入</h3></section></main>`,
      `document.getElementById("flows").onclick = function(event) {
      for (const tab of this.children) tab.setAttribute("aria-selected", String(tab === event.target));
      setTitle(event.target.textContent);
    };`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateKey).toContain("收入"));
    const start = await expectStableView(view);
    expect(start.stateLabel).toContain("收入");
    await view.send({ method: "test-untrusted-click", index: 1 });
    await settleSignal(view, "test-untrusted-click");
    expect((await expectStableView(view)).stateLabel).toContain("支出");
    await page.frameLocator(page.getByTitle(title)).getByRole("tab", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
  } finally {
    view.close();
  }
});

it("preserves local identities across a panel boundary and ambiguous group replacement", async () => {
  const title = "[Prototype] 切换组布局变更";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><section id="detail" role="tabpanel" aria-label="明细">${FLOWS}<h3 id="title">收入</h3></section></main>`,
      `const setFlow = (flow) => setTitle(flow);
    window.addEventListener("message", ({data}) => {
      const group = document.getElementById("flows");
      const panel = document.getElementById("detail");
      if (data?.method === "test-move") panel.before(group);
      if (data?.method === "test-duplicate") {
        group.id = "newGroup";
        panel.append(group);
        const copy = group.cloneNode(true);
        copy.id = "copy";
        panel.append(copy);
      }
    });`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 明细"));
    const start = await expectStableView(view);
    await view.send({ method: "test-move" });
    await settleSignal(view, "test-move");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
    await page.frameLocator(page.getByTitle(title)).getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["nav", "", [], ["detail|支出"]]);
    await view.send({ method: "test-duplicate" });
    await settleSignal(view, "test-duplicate");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(expense));
  } finally {
    view.close();
  }
});

const LOCAL_SWITCH_PAGE = identityDocument(
  `<main><h1>账单汇总</h1><section id="detail" role="tabpanel">${FLOWS}<h3 id="title">收入</h3><p>正文</p></section></main>`,
  `const setFlow = (flow) => setTitle(flow);`,
);

it("resolves a switch group that lives inside its own panel in real Chromium", async () => {
  const title = "[Prototype] 面板内部切换";
  const view = mountPrototypePage(LOCAL_SWITCH_PAGE, title);
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const income = await expectStableView(view);
    expect(keyOf(income)).toEqual(["nav", "", [], ["detail"]]);
    const frame = page.frameLocator(page.getByTitle(title));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["nav", "", [], ["detail|支出"]]);
    expect(expense.stateLabel).toBe("账单汇总 / 支出");

    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(income));
  } finally {
    view.close();
  }
});

it("keeps an active control as its own label part when the page title contains it in real Chromium", async () => {
  const title = "[Prototype] 标题包含激活名";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>收入与支出</h1>${PRESSED_FLOWS}<section id="detail">表格</section></main>`,
      PRESS_ON_CLICK,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("收入与支出 / 收入"));
    const frame = page.frameLocator(page.getByTitle(title));
    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(expense.stateLabel).toBe("收入与支出 / 支出");
    expect(keyOf(expense)).toEqual(["nav", "", [["#flows", "支出"]], ["detail"]]);
  } finally {
    view.close();
  }
});

it("ranks a changing heading above an aria-labelledby that points at fixed text in real Chromium", async () => {
  const title = "[Prototype] 引用固定文字";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1>${FLOWS}<section id="detail" aria-labelledby="label"><span id="label">收入</span><h3 id="title">收入</h3></section></main>`,
      `const setFlow = (flow) => setTitle(flow);`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const income = await expectStableView(view);
    expect(keyOf(income)).toEqual(["view", ["detail|收入"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle(title));

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["view", ["detail|支出"], "账单汇总"]);
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
  } finally {
    view.close();
  }
});

it("normalizes a count inside an active switch name in real Chromium", async () => {
  const title = "[Prototype] 激活名计数";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><div id="flows"><button id="income" aria-pressed="true" onclick="press(0)">收入</button><button aria-pressed="false" onclick="press(1)">支出</button></div><section id="detail" aria-label="明细"><h3 id="title">收入</h3></section></main>`,
      `const press = (index) => document.querySelectorAll("#flows button").forEach((button, at) => button.setAttribute("aria-pressed", String(at === index)));`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const income = await expectStableView(view);
    await view.send({ method: "test-set-text", id: "income", text: "收入 (12)" });
    await settleSignal(view, "test-set-text");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(income));
  } finally {
    view.close();
  }
});

it("keeps replaced anonymous panels and icon tabs apart in real Chromium", async () => {
  const title = "[Prototype] 替换与图标";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1>${FLOWS}<div id="slot"><section><h3>收入</h3></section></div></main>`,
      `const setFlow = (flow) => {
        document.getElementById("slot").innerHTML = '<section><h3>' + flow + '</h3></section>';
      };`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const income = await expectStableView(view);
    expect(keyOf(income)).toEqual(["view", ["收入@#slot/section0"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle(title));
    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["view", ["支出@#slot/section0"], "账单汇总"]);
    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(income));
  } finally {
    view.close();
  }

  const labelledTitle = "[Prototype] 替换后引用重解析";
  const labelled = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1>${FLOWS}<div id="slot"><section aria-labelledby="label"><h3 id="label">收入</h3></section></div></main>`,
      `const setFlow = (flow) => {
        document.getElementById("slot").innerHTML = '<section aria-labelledby="label"><h3 id="label">' + flow + '</h3></section>';
      };`,
    ),
    labelledTitle,
  );
  try {
    await vi.waitFor(() => expect(labelled.latest()?.stateLabel).toBe("账单汇总 / 收入"));
    const income = await expectStableView(labelled);
    expect(keyOf(income)).toEqual(["view", ["收入@#slot/section0"], "账单汇总"]);
    const frame = page.frameLocator(page.getByTitle(labelledTitle));
    await frame.getByRole("button", { name: "支出" }).click();
    expect(keyOf(await expectStableView(labelled))).toEqual([
      "view",
      ["支出@#slot/section0"],
      "账单汇总",
    ]);
  } finally {
    labelled.close();
  }

  const iconTitle = "[Prototype] 图标标签页";
  const icons = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><div id="flows" role="tablist">${["表格", "图表"]
        .map(
          (name, index) =>
            `<button role="tab" aria-label="${name}" aria-selected="${!index}" aria-controls="report"><svg width="20" height="20"><rect width="20" height="10"></rect></svg></button>`,
        )
        .join("")}</div><div id="report" role="tabpanel" aria-live="polite"></div></main>`,
      `document.querySelectorAll("#flows [role=tab]").forEach((tab) => tab.addEventListener("click", () => {
        for (const other of document.querySelectorAll("#flows [role=tab]"))
          other.setAttribute("aria-selected", String(other === tab));
        document.getElementById("report").textContent = tab.getAttribute("aria-label");
      }));`,
    ),
    iconTitle,
  );
  try {
    await vi.waitFor(() => expect(icons.latest()?.stateLabel).toBe("账单汇总 / 表格"));
    const table = await expectStableView(icons);
    expect(keyOf(table)).toEqual(["nav", "", [["#flows", "表格"]], ["report"]]);
    await page.frameLocator(page.getByTitle(iconTitle)).getByRole("tab", { name: "图表" }).click();
    const chart = await expectStableView(icons);
    expect(keyOf(chart)).toEqual(["nav", "", [["#flows", "图表"]], ["report"]]);
    expect(chart.stateLabel).toBe("账单汇总 / 图表");
  } finally {
    icons.close();
  }
});

it("keeps notes on the views of a switch group inside its own panel apart and labels each for the model", async () => {
  await hostViewLoop({
    id: "local-switch-views",
    title: "[Prototype] 面板内部切换闭环",
    page: LOCAL_SWITCH_PAGE,
    income: "账单汇总 / 收入",
    expense: "账单汇总 / 支出",
  });
});

it("keeps notes on the active-candidate views of one switch group apart and labels each for the model", async () => {
  await hostViewLoop({
    id: "pressed-candidate-views",
    title: "[Prototype] 同组胜选维度闭环",
    page: identityDocument(
      `<main><h1>账单汇总</h1>${PRESSED_FLOWS}<section id="detail" aria-label="支出"><h3 id="title">收入</h3><p>正文</p></section></main>`,
      PRESS_ON_CLICK,
    ),
    income: "账单汇总 / 收入",
    expense: "账单汇总 / 支出",
  });
});

const PREFIX_PAGE = identityDocument(
  `<main><h1>账单汇总</h1>${FLOWS}<section id="report"><h3 id="title">收入明细</h3></section></main>`,
  `const setFlow = (flow) => setTitle(flow + "明细");`,
);

it("keeps a learned identity across round trips of a view whose title carries a count in real Chromium", async () => {
  const title = "[Prototype] 计数视图往返";
  const view = mountPrototypePage(PREFIX_PAGE, title);
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总"));
    const start = await expectStableView(view);
    const frame = page.frameLocator(page.getByTitle(title));
    const retitle = async (text: string) => {
      await view.send({ method: "test-set-text", id: "title", text });
      await settleSignal(view, "test-set-text");
    };

    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["view", ["report|支出明细"], "账单汇总"]);

    await retitle("支出明细 (12 笔)");
    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
    await frame.getByRole("button", { name: "支出" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(expense));
    await retitle("支出明细 (13 笔)");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(expense));
  } finally {
    view.close();
  }
});

it("keeps a learned identity when its switch group moves to another container in real Chromium", async () => {
  const title = "[Prototype] 切换组移动";
  const view = mountPrototypePage(PREFIX_PAGE, title);
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总"));
    const start = await expectStableView(view);
    const frame = page.frameLocator(page.getByTitle(title));
    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);

    await view.send({ method: "test-wrap-flows" });
    await settleSignal(view, "test-wrap-flows");
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(expense));
    await frame.getByRole("button", { name: "收入" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
  } finally {
    view.close();
  }
});

it("keeps an active control exact when the page title shows the same name in real Chromium", async () => {
  const title = "[Prototype] 标题与激活名相同";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1 id="page">收入</h1>${PRESSED_FLOWS}<section id="detail" role="tabpanel" aria-label="收入与支出"><h3>操作</h3></section></main>`,
      `document.querySelectorAll("#flows button").forEach((button) => button.addEventListener("click", () => {
        for (const other of document.querySelectorAll("#flows button"))
          other.setAttribute("aria-pressed", String(other === button));
        document.getElementById("page").textContent = button.textContent;
      }));`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("收入 / 收入与支出"));
    await page.frameLocator(page.getByTitle(title)).getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(expense.stateLabel).toBe("支出 / 收入与支出");
    expect(keyOf(expense)).toEqual(["nav", "", [["#flows", "支出"]], ["detail"]]);
  } finally {
    view.close();
  }
});

it("keeps bracketed business qualifiers apart in active control names in real Chromium", async () => {
  const title = "[Prototype] 括号业务限定";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><div id="flows"><button aria-pressed="true">订单（国内）</button><button aria-pressed="false">订单（海外）</button></div><section id="detail">表格</section></main>`,
      PRESS_ON_CLICK,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 订单（国内）"));
    const domestic = await expectStableView(view);
    expect(keyOf(domestic)).toEqual(["nav", "", [["#flows", "订单（国内）"]], ["detail"]]);
    await page
      .frameLocator(page.getByTitle(title))
      .getByRole("button", { name: "订单（海外）" })
      .click();
    const overseas = await expectStableView(view);
    expect(keyOf(overseas)).toEqual(["nav", "", [["#flows", "订单（海外）"]], ["detail"]]);
    expect(overseas.stateLabel).toBe("账单汇总 / 订单（海外）");
  } finally {
    view.close();
  }
});

it.each([true, false])(
  "retains the original switch ownership across moves (inside=%s)",
  async (inside) => {
    const title = "[Prototype] 移动切换组";
    const view = mountPrototypePage(
      identityDocument(
        `<main><h1>账单汇总</h1>${inside ? "" : FLOWS}<section id="detail" role="tabpanel" aria-label="明细">${inside ? FLOWS : ""}<h3 id="title">收入</h3></section></main>`,
        `
    const setFlow=setTitle;
    window.addEventListener("message",event=>{
      if(event.data?.method!=="move-switches")return;
      const group=document.getElementById("flows");
      const panel=document.getElementById("detail");
      if(panel.contains(group))panel.before(group);else panel.prepend(group);
    });
  `,
      ),
      title,
    );
    try {
      await vi.waitFor(() =>
        expect(view.latest()?.stateLabel).toBe(
          inside ? "账单汇总 / 明细" : "账单汇总 / 明细 / 收入",
        ),
      );
      const start = await expectStableView(view);
      expect(keyOf(start)).toEqual(["nav", "", [], [inside ? "detail" : "detail|收入"]]);
      for (let step = 0; step < 2; step++) {
        await view.send({ method: "move-switches" });
        expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
      }
      const frame = page.frameLocator(page.getByTitle(title));
      await frame.getByRole("button", { name: "支出" }).click();
      expect(keyOf(await expectStableView(view))).toEqual(["nav", "", [], ["detail|支出"]]);
      await frame.getByRole("button", { name: "收入" }).click();
      expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
    } finally {
      view.close();
    }
  },
);

it("restores the unnamed initial view after cloning a renamed switch group", async () => {
  const title = "[Prototype] 同名切换组";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><section id="detail" role="tabpanel" aria-label="明细">${FLOWS}<h3 id="title">收入</h3><div id="copy"></div></section></main>`,
      `const setFlow=setTitle;`,
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总 / 明细"));
    const start = await expectStableView(view);
    const frame = page.frameLocator(page.getByTitle(title));
    await frame.getByRole("button", { name: "支出" }).click();
    const expense = await expectStableView(view);
    expect(keyOf(expense)).toEqual(["nav", "", [], ["detail|支出"]]);
    await view.send({ method: "test-set-attr", selector: "#flows", name: "id", value: "new" });
    await view.send({
      method: "test-set-html",
      id: "copy",
      html: FLOWS.replace('id="flows"', 'id="twin"'),
    });
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(expense));
    await frame.getByRole("button", { name: "收入" }).first().click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
  } finally {
    view.close();
  }
});

it("keeps a sole panel heading stable when an action changes it", async () => {
  const title = "[Prototype] 单标题操作";
  const view = mountPrototypePage(
    identityDocument(
      `<main><section id="detail" role="tabpanel"><h2 id="title">导出</h2><div><button onclick="setTitle('导出中')">导出</button><button>取消</button></div></section></main>`,
      "",
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("导出"));
    const start = await expectStableView(view);
    await page.frameLocator(page.getByTitle(title)).getByRole("button", { name: "导出" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(start));
  } finally {
    view.close();
  }
});

it("does not let a panel's own action buttons change its identity in real Chromium", async () => {
  const title = "[Prototype] 面板操作按钮";
  const view = mountPrototypePage(
    identityDocument(
      `<main><h1>账单汇总</h1><section id="detail"><h3 id="title">导出</h3><div id="flows"><button onclick="setTitle('导出中')">导出</button><button>取消</button></div></section></main>`,
      "",
    ),
    title,
  );
  try {
    await vi.waitFor(() => expect(view.latest()?.stateLabel).toBe("账单汇总"));
    const before = await expectStableView(view);
    expect(keyOf(before)).toEqual(["view", ["detail"], "账单汇总"]);
    await page.frameLocator(page.getByTitle(title)).getByRole("button", { name: "导出" }).click();
    expect(viewOf(await expectStableView(view))).toEqual(viewOf(before));
    for (const state of view.states) expect(viewOf(state)).toEqual(viewOf(before));
  } finally {
    view.close();
  }
});
