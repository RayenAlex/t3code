import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import {
  createInspectLedger,
  htmlRenderFrameHeight,
  htmlRenderFitHeight,
  injectHtmlRenderBootstrap,
  prototypeInspectRequestMessage,
  prototypeReportStateMessage,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  readPrototypeInspectResult,
  readPrototypePageState,
  withHtmlRenderAnnotation,
  type PrototypePageState,
} from "./htmlRender.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";
import { CONTAIN_SCROLL_FRAGMENT_KEY, THEME_FRAGMENT_KEY } from "./htmlRender/protocol.ts";
import { prototypeAnnotate } from "./htmlRender/assets.generated.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("preserves tall measurements through tool output while keeping scrolling frames capped", () => {
    const render = htmlRenderFromToolItem({
      toolName: "html_render",
      output: {
        htmlRender: {
          ...reference,
          height: 2000,
          heights: [
            [430, 7212],
            [520, 6156],
            [640, 5100],
            [728, 4572],
          ],
        },
      },
    })!;
    expect(htmlRenderFitHeight(render, 488)).toBe(6156);
    expect(htmlRenderFitHeight(render, 644)).toBe(5100);
    expect(htmlRenderFitHeight(render, 644, 5320)).toBe(5320);
    expect(htmlRenderFrameHeight(render, 488)).toBe(2000);
  });

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each(["<!-->", "<!--->", "<!-- x --!>"])(
    "finds the head and viewport after the comment %s",
    (comment) => {
      const html = `${comment}<html><head><meta name="viewport" content="width=1"></head><body><!-- --></body></html>`;
      const injected = injectHtmlRenderBootstrap(html);
      expect(injected.indexOf('<meta charset="utf-8">')).toBe(
        html.indexOf("<head>") + "<head>".length,
      );
      expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    },
  );
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "t3/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    const modifiedEmoji = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(197) + "👍🏽" }),
    );
    expect(modifiedEmoji?.images[0]?.name).toBe("a".repeat(197));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("opens an image the page rendered from an octet-stream data URL", () => {
    const src = "data:application/octet-stream;base64,/9j/4AAQSkZJRg==";
    expect(
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { src, name: "Photo", images: [{ src, name: "Photo" }], index: 0 },
      }),
    ).toEqual({ images: [{ src, name: "Photo" }], index: 0 });
    for (const generic of ["data:binary/octet-stream;base64,AA", "data:;base64,AA"]) {
      expect(
        readHtmlRenderImageRequest({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: generic },
        }),
      ).toEqual({ images: [{ src: generic, name: "Image" }], index: 0 });
    }
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__t3-code__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["t3-code.html_render", { structuredContent: result, content: [] }],
      ["t3-code-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "t3-code.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});

describe("withHtmlRenderAnnotation", () => {
  it("adds the annotation probe flag to the query and leaves the fragment and blob URLs alone", () => {
    expect(withHtmlRenderAnnotation("/api/asset/a.html")).toBe(
      "/api/asset/a.html?t3-proto-annotate=1",
    );
    expect(withHtmlRenderAnnotation("/api/asset/a.html?sig=1&disposition=inline")).toBe(
      "/api/asset/a.html?sig=1&disposition=inline&t3-proto-annotate=1",
    );
    expect(withHtmlRenderAnnotation("/api/asset/a.html?sig=1#t3-theme=%7B%7D&tab")).toBe(
      "/api/asset/a.html?sig=1&t3-proto-annotate=1#t3-theme=%7B%7D&tab",
    );
    expect(withHtmlRenderAnnotation("/api/asset/a.html#tab")).toBe(
      "/api/asset/a.html?t3-proto-annotate=1#tab",
    );
    expect(withHtmlRenderAnnotation("blob:null/1")).toBe("blob:null/1");
    expect(withHtmlRenderAnnotation("data:text/html,<p>x")).toBe("data:text/html,<p>x");
    expect(withHtmlRenderAnnotation("about:blank")).toBe("about:blank");
  });
});

describe("createInspectLedger", () => {
  it("consumes a registered request exactly once and forgets everything on clear", () => {
    const ledger = createInspectLedger();
    expect(ledger.consume("unregistered")).toBe(false);
    ledger.register("a");
    ledger.register("b");
    expect(ledger.consume("a")).toBe(true);
    expect(ledger.consume("a")).toBe(false);
    ledger.clear();
    expect(ledger.consume("b")).toBe(false);
    ledger.register("b");
    expect(ledger.consume("b")).toBe(true);
  });

  it("drops the oldest request past the limit and refreshes one that registers again", () => {
    const ledger = createInspectLedger(2);
    ledger.register("a");
    ledger.register("b");
    ledger.register("c");
    expect(ledger.consume("a")).toBe(false);
    expect(ledger.consume("b")).toBe(true);
    expect(ledger.consume("c")).toBe(true);
    ledger.register("d");
    ledger.register("e");
    ledger.register("d");
    ledger.register("f");
    expect(ledger.consume("e")).toBe(false);
    expect(ledger.consume("d")).toBe(true);
    expect(ledger.consume("f")).toBe(true);
  });
});

describe("prototype annotation probe messages", () => {
  const state = {
    stateKey: '["nav","",["题材轮动"]]',
    stateLabel: "题材轮动",
    hash: "",
    pageWidth: 728,
    pageHeight: 519.4,
  };
  const pageState = (params: unknown) => ({
    jsonrpc: "2.0",
    method: "t3/notifications/prototype-page-state",
    params,
  });
  const inspectResult = (params: unknown) => ({
    jsonrpc: "2.0",
    method: "t3/notifications/prototype-inspect-result",
    params,
  });

  it("reads a page state report and rejects malformed ones", () => {
    expect(readPrototypePageState(pageState({ state }))).toEqual({ ...state, pageHeight: 519 });
    const capped = readPrototypePageState(
      pageState({ state: { ...state, stateKey: "k".repeat(500), stateLabel: "v".repeat(300) } }),
    );
    expect(capped?.stateKey).toHaveLength(400);
    expect(capped?.stateLabel).toHaveLength(150);
    for (const malformed of [
      pageState({ state: { ...state, pageHeight: Number.POSITIVE_INFINITY } }),
      pageState({ state: { ...state, pageWidth: "728" } }),
      pageState({ state: { ...state, stateKey: null } }),
      pageState({ state: null }),
      pageState({}),
      { jsonrpc: "1.0", method: "t3/notifications/prototype-page-state", params: { state } },
      { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { state } },
      "state",
    ]) {
      expect(readPrototypePageState(malformed)).toBeUndefined();
    }
  });

  it("reads an inspect result and tolerates missing detail fields", () => {
    const detail = {
      selector: "#a > table",
      tag: "table",
      sectionTitle: "板块表现",
      text: "非银金融",
    };
    expect(
      readPrototypeInspectResult(inspectResult({ requestId: "draft-1", state, detail })),
    ).toEqual({ requestId: "draft-1", state: { ...state, pageHeight: 519 }, detail });
    const empty = { selector: "", tag: "", sectionTitle: "", text: "" };
    expect(readPrototypeInspectResult(inspectResult({ requestId: "draft-1", state }))).toEqual({
      requestId: "draft-1",
      state: { ...state, pageHeight: 519 },
      detail: empty,
    });
    expect(
      readPrototypeInspectResult(
        inspectResult({ requestId: "draft-1", state, detail: { selector: 1, tag: ["table"] } }),
      ),
    ).toEqual({ requestId: "draft-1", state: { ...state, pageHeight: 519 }, detail: empty });
    for (const malformed of [
      inspectResult({ requestId: "", state }),
      inspectResult({ requestId: "x".repeat(81), state }),
      inspectResult({ requestId: 1, state }),
      inspectResult({ requestId: "draft-1" }),
      inspectResult({ requestId: "draft-1", state: { ...state, pageHeight: -1 } }),
      { jsonrpc: "2.0", method: "t3/notifications/prototype-inspect-result" },
    ]) {
      expect(readPrototypeInspectResult(malformed)).toBeUndefined();
    }
  });

  it("builds the parent-to-frame requests", () => {
    expect(prototypeInspectRequestMessage("draft-1", { x: 3, y: 12, w: 55, h: 44 })).toEqual({
      jsonrpc: "2.0",
      method: "t3/prototype/inspect",
      params: { requestId: "draft-1", box: { x: 3, y: 12, w: 55, h: 44 } },
    });
    expect(
      prototypeInspectRequestMessage("draft-1", { x: 43, y: 45.5, w: 14, h: 9 }, { x: 50, y: 50 }),
    ).toEqual({
      jsonrpc: "2.0",
      method: "t3/prototype/inspect",
      params: {
        requestId: "draft-1",
        box: { x: 43, y: 45.5, w: 14, h: 9 },
        point: { x: 50, y: 50 },
      },
    });
    expect(
      prototypeInspectRequestMessage("draft-1", { x: 3, y: 12, w: 55, h: 44 }, undefined),
    ).not.toHaveProperty("params.point");
    expect(
      prototypeInspectRequestMessage("draft-1", { x: 3, y: 12, w: 55, h: 44 }),
    ).not.toHaveProperty("params.pageSize");
    const basis = { width: 500, height: 500 };
    expect(
      prototypeInspectRequestMessage(
        "draft-1",
        { x: 43, y: 45.5, w: 14, h: 9 },
        { x: 50, y: 50 },
        basis,
      ),
    ).toEqual({
      jsonrpc: "2.0",
      method: "t3/prototype/inspect",
      params: {
        requestId: "draft-1",
        box: { x: 43, y: 45.5, w: 14, h: 9 },
        point: { x: 50, y: 50 },
        pageSize: { width: 500, height: 500 },
      },
    });
    expect(
      prototypeInspectRequestMessage("draft-1", { x: 43, y: 45.5, w: 14, h: 9 }, undefined, basis),
    ).toEqual({
      jsonrpc: "2.0",
      method: "t3/prototype/inspect",
      params: {
        requestId: "draft-1",
        box: { x: 43, y: 45.5, w: 14, h: 9 },
        pageSize: { width: 500, height: 500 },
      },
    });
    expect(prototypeReportStateMessage()).toEqual({
      jsonrpc: "2.0",
      method: "t3/prototype/report-page-state",
    });
  });

  it("keeps the full box text and the deepest view labels an inspect reply carries", () => {
    const detail = {
      selector: "#sw-concept > table > tbody > tr:nth-of-type(3) > td:nth-of-type(3) > button",
      tag: "button",
      sectionTitle: "概念表现",
      text: `换 | ${"煤炭 -0.21% ".repeat(23)}`,
    };
    const result = readPrototypeInspectResult(
      inspectResult({
        requestId: "3f1c9a5e-7b2d-4c8e-9a0f-1b2c3d4e5f60",
        state: {
          ...state,
          stateLabel: "市场看板 / 题材轮动 / 概念领涨",
          stateKey: '["nav","",["题材轮动","概念领涨"]]',
        },
        detail,
      }),
    );
    expect(result?.detail.text).toHaveLength(220);
    expect(result?.detail.text).toBe(detail.text.slice(0, 220));
    expect(result?.state.stateLabel).toBe("市场看板 / 题材轮动 / 概念领涨");
    expect(result?.state.stateKey).toBe('["nav","",["题材轮动","概念领涨"]]');
  });
});

describe("prototypeAnnotate script state tracking", () => {
  function matchSimple(element: FakeEl, simple: string): boolean {
    const clean = simple
      .replace(/^:scope\s*>\s*/, "")
      .replace(/:nth-of-type\(\d+\)/g, "")
      .trim();
    if (!clean) return false;
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9]*)/.exec(clean);
    if (tagMatch && element.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
    for (const cls of clean.matchAll(/\.([\w-]+)/g)) {
      if (!element.classes.has(cls[1]!)) return false;
    }
    for (const attr of clean.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
      const key = attr[1]!;
      if (element.attrs[key] === undefined) return false;
      if (attr[2] !== undefined && element.attrs[key] !== attr[2]) return false;
    }
    return true;
  }

  class FakeEl {
    readonly tagName: string;
    textContent: string;
    textParts: Array<string | FakeEl>;
    hidden = false;
    cssVisibility?: string;
    cssOpacity?: number;
    mockAnimations: unknown[] = [];
    attrs: Record<string, string>;
    style: { opacity?: string } = {};
    classes: Set<string>;
    parentElement: FakeEl | null = null;
    children: FakeEl[] = [];
    private readonly box: {
      left?: number;
      top?: number;
      width?: number;
      height?: number;
      text?: string;
    };
    constructor(
      tag: string,
      box: { left?: number; top?: number; width?: number; height?: number; text?: string },
      attrs: Record<string, string> = {},
      classes: string[] = [],
    ) {
      this.box = box;
      this.tagName = tag.toUpperCase();
      this.textContent = box.text ?? "";
      this.textParts = box.text ? [box.text] : [];
      this.attrs = { ...attrs };
      this.classes = new Set(classes);
      if (attrs.id) this.attrs.id = attrs.id;
    }
    get classList() {
      return { contains: (name: string) => this.classes.has(name) };
    }
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
    get previousElementSibling(): FakeEl | null {
      if (!this.parentElement) return null;
      const index = this.parentElement.children.indexOf(this);
      return index > 0 ? this.parentElement.children[index - 1]! : null;
    }
    appendChild(child: FakeEl) {
      child.parentElement = this;
      this.children.push(child);
      this.textParts.push(child);
      return child;
    }
    appendText(value: string) {
      this.textParts.push(value);
    }
    get innerText(): string {
      if (!this.isShown()) return "";
      return this.textParts
        .map((part) => (typeof part === "string" ? part : part.innerText))
        .filter(Boolean)
        .join(" ");
    }
    set innerText(value: string) {
      this.textParts = value ? [value] : [];
    }
    isShown(): boolean {
      if (this.hidden || !this.isShownSelf()) return false;
      return this.parentElement ? this.parentElement.isShown() : true;
    }
    isShownSelf() {
      return this.attrs.style !== "display:none" && this.attrs["aria-hidden"] !== "true";
    }
    computedVisibility(): string {
      let node: FakeEl | null = this;
      while (node) {
        if (node.cssVisibility) return node.cssVisibility;
        node = node.parentElement;
      }
      return "visible";
    }
    checkVisibility(options?: {
      opacityProperty?: boolean;
      visibilityProperty?: boolean;
    }): boolean {
      if (!this.isShown()) return false;
      if (options?.visibilityProperty && this.computedVisibility() === "hidden") return false;
      if (options?.opacityProperty) {
        let node: FakeEl | null = this;
        while (node) {
          if (node.cssOpacity === 0) return false;
          node = node.parentElement;
        }
      }
      return true;
    }
    getAnimations(): unknown[] {
      return this.mockAnimations;
    }
    matches(selector: string): boolean {
      return selector.split(",").some((part) => matchSimple(this, part.trim()));
    }
    closest(selector: string): FakeEl | null {
      let node: FakeEl | null = this;
      while (node) {
        if (node.matches(selector)) return node;
        node = node.parentElement;
      }
      return null;
    }
    contains(other: FakeEl | null): boolean {
      if (!other) return false;
      if (other === this) return true;
      let node = other.parentElement;
      while (node) {
        if (node === this) return true;
        node = node.parentElement;
      }
      return false;
    }
    compareDocumentPosition(other: FakeEl): number {
      if (other === this) return 0;
      const chain = (node: FakeEl) => {
        const nodes: FakeEl[] = [];
        for (let current: FakeEl | null = node; current; current = current.parentElement) {
          nodes.unshift(current);
        }
        return nodes;
      };
      const mine = chain(this);
      const theirs = chain(other);
      let split = 0;
      while (mine[split] !== undefined && mine[split] === theirs[split]) split += 1;
      if (split === 0) return 1;
      if (mine[split] === undefined) return 4;
      if (theirs[split] === undefined) return 2;
      const siblings = mine[split - 1]!.children;
      return siblings.indexOf(theirs[split]!) > siblings.indexOf(mine[split]!) ? 4 : 2;
    }
    getClientRects() {
      return this.isShown() ? [{}] : [];
    }
    getBoundingClientRect() {
      const left = this.box.left ?? 0;
      const top = this.box.top ?? 0;
      const width = this.box.width ?? 100;
      const height = this.box.height ?? 40;
      return { left, top, width, height, right: left + width, bottom: top + height };
    }
    querySelectorAll(selector: string): FakeEl[] {
      const out: FakeEl[] = [];
      const visit = (node: FakeEl) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    }
    querySelector(selector: string): FakeEl | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function sendRawInspect(
    probe: ReturnType<typeof createProbeEnv>,
    box: { x: number; y: number; w: number; h: number },
    id: string,
    point?: { x: number; y: number },
  ) {
    probe.sendToPage(prototypeInspectRequestMessage(id, box, point));
  }

  function createProbeEnv(
    options: { width?: number; height?: number; hash?: string; omitMain?: boolean } = {},
  ) {
    const width = options.width ?? 960;
    let height = options.height ?? 900;
    const body = new FakeEl("body", { width, height });
    const main = body.appendChild(new FakeEl("main", { width, height }));
    if (options.omitMain) body.children.splice(body.children.indexOf(main), 1);
    const selectorCounts = new Map<string, number>();
    const queryBody = body.querySelectorAll.bind(body);
    body.querySelectorAll = (selector: string) => {
      selectorCounts.set(selector, (selectorCounts.get(selector) ?? 0) + 1);
      return queryBody(selector);
    };
    const posted: Array<Record<string, unknown>> = [];
    const listeners: Record<
      string,
      Array<(event: { source: unknown; data?: unknown }) => void>
    > = {};
    let mutationCallback: (() => void) | null = null;
    let timerSeq = 0;
    const timers = new Map<number, () => void>();
    let lastHostState: PrototypePageState | null = null;
    const locationStub = { hash: options.hash ?? "" };
    let activeAnimations: unknown[] = [];
    const documentListeners: Record<
      string,
      Array<(event: { isTrusted: boolean; composedPath: () => unknown[] }) => void>
    > = {};

    const documentStub = {
      body,
      documentElement: { getBoundingClientRect: () => ({ height, width }), scrollHeight: height },
      getElementById: (id: string) => {
        const find = (node: FakeEl): FakeEl | null => {
          for (const child of node.children) {
            if (child.attrs.id === id) return child;
            const hit = find(child);
            if (hit) return hit;
          }
          return null;
        };
        return find(body);
      },
      querySelector: (selector: string) =>
        selector.includes("main")
          ? body.children.includes(main)
            ? main
            : null
          : body.querySelector(selector),
      querySelectorAll: (selector: string) => body.querySelectorAll(selector),
      elementsFromPoint: (x: number, y: number) => {
        const all: FakeEl[] = [];
        const collect = (node: FakeEl) => {
          for (const child of node.children) {
            all.push(child);
            collect(child);
          }
        };
        collect(body);
        return all
          .filter((el) => {
            if (!el.checkVisibility({ visibilityProperty: true })) return false;
            const r = el.getBoundingClientRect();
            return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
          })
          .sort((a, b) => {
            const depth = (el: FakeEl) => {
              let d = 0;
              let n: FakeEl | null = el;
              while ((n = n.parentElement)) d++;
              return d;
            };
            return depth(b) - depth(a);
          });
      },
      getAnimations: () => activeAnimations,
      addEventListener: (
        type: string,
        handler: (event: { isTrusted: boolean; composedPath: () => unknown[] }) => void,
      ) => {
        (documentListeners[type] ??= []).push(handler);
      },
      createTreeWalker: (root: FakeEl) => {
        const nodes: Array<{ nodeType: number; nodeValue: string; parentElement: FakeEl }> = [];
        const collect = (node: FakeEl) => {
          for (const part of node.textParts) {
            if (typeof part === "string") {
              if (part.trim()) nodes.push({ nodeType: 3, nodeValue: part, parentElement: node });
            } else {
              collect(part);
            }
          }
        };
        collect(root);
        return {
          nextNode: () => nodes.shift() ?? null,
        };
      },
      createRange: () => {
        let target: { nodeValue: string; parentElement: FakeEl } | null = null;
        return {
          selectNodeContents: (node: { nodeValue: string; parentElement: FakeEl }) => {
            target = node;
          },
          getBoundingClientRect: () => {
            const parent = target!.parentElement.getBoundingClientRect();
            const strings = target!.parentElement.textParts.filter(
              (part): part is string => typeof part === "string",
            );
            const index = Math.max(0, strings.indexOf(target!.nodeValue));
            const segmentHeight = parent.height / Math.max(1, strings.length);
            const top = parent.top + index * segmentHeight;
            return {
              left: parent.left,
              top,
              width: parent.width,
              height: segmentHeight,
              right: parent.right,
              bottom: top + segmentHeight,
            };
          },
        };
      },
    };
    const parentStub = {
      postMessage: (message: Record<string, unknown>) => {
        posted.push(message);
        const pageState = readPrototypePageState(message);
        if (pageState) lastHostState = pageState;
        const result = readPrototypeInspectResult(message);
        if (result) lastHostState = result.state;
      },
    };
    const sandbox: Record<string, unknown> = {
      location: locationStub,
      document: documentStub,
      MutationObserver: class {
        constructor(cb: () => void) {
          mutationCallback = cb;
        }
        observe() {}
        disconnect() {}
      },
      setTimeout: (fn: () => void) => {
        const id = ++timerSeq;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
      console: { warn: () => {}, error: () => {} },
      getComputedStyle: (el: FakeEl) => ({
        visibility: el.computedVisibility(),
        opacity: String(el.cssOpacity ?? 1),
      }),
    };
    sandbox.window = sandbox;
    sandbox.parent = parentStub;
    sandbox.innerWidth = width;
    sandbox.scrollX = 0;
    sandbox.scrollY = 0;
    sandbox.addEventListener = (
      type: string,
      handler: (event: { source: unknown; data?: unknown }) => void,
    ) => {
      (listeners[type] ??= []).push(handler);
    };
    NodeVM.runInNewContext(prototypeAnnotate, sandbox);

    const sendToPage = (data: unknown) => {
      for (const handler of listeners["message"] ?? []) handler({ source: parentStub, data });
    };
    return {
      body,
      main,
      locationStub,
      sendToPage,
      lastPosted: () => posted[posted.length - 1],
      getLastHostState: () => lastHostState,
      setAnimations: (list: unknown[]) => {
        activeAnimations = list;
      },
      setPageHeight: (next: number) => {
        height = next;
      },
      setInnerText: (el: FakeEl, text: string) => {
        el.innerText = text;
        el.textContent = text;
      },
      requestState: () => {
        const before = posted.length;
        sendToPage(prototypeReportStateMessage());
        const state = readPrototypePageState(posted[before]);
        expect(state).toBeDefined();
        return state!;
      },
      requestInspect: (box: { x: number; y: number; w: number; h: number }, id = "req-1") => {
        const before = posted.length;
        sendToPage(prototypeInspectRequestMessage(id, box));
        const result = readPrototypeInspectResult(posted[before]);
        expect(result).toBeDefined();
        return result!;
      },
      triggerMutation: () => {
        mutationCallback?.();
      },
      emitWindow: (type: string) => {
        for (const handler of listeners[type] ?? [])
          handler({ source: parentStub, data: undefined });
      },
      postedCount: () => posted.length,
      queryCount: (selector: string) => selectorCounts.get(selector) ?? 0,
      clickElement: (el: FakeEl, options: { isTrusted?: boolean } = {}) => {
        const path: FakeEl[] = [];
        for (let node: FakeEl | null = el; node; node = node.parentElement) path.push(node);
        for (const handler of documentListeners["click"] ?? []) {
          handler({ isTrusted: options.isTrusted ?? true, composedPath: () => path });
        }
      },
      runTimers: () => {
        const batch = [...timers.values()];
        timers.clear();
        for (const fn of batch) fn();
      },
      runNextTimer: () => {
        const [id, fn] = [...timers.entries()][0] ?? [];
        if (fn === undefined) return;
        timers.delete(id!);
        fn();
      },
    };
  }

  it("strips T3 fragments precisely and trims leading whitespace before truncating", () => {
    const probe = createProbeEnv({
      hash: `#view=ok&${CONTAIN_SCROLL_FRAGMENT_KEY}-mine&${THEME_FRAGMENT_KEY}=dark`,
    });
    probe.main.appendChild(new FakeEl("h1", { text: "市场看板" }));
    const button = probe.main.appendChild(
      new FakeEl("button", { text: `${" ".repeat(400)}一级看板` }),
    );
    button.attrs["role"] = "tab";
    button.attrs["aria-selected"] = "true";
    const state = probe.requestState();
    expect(state.hash).toContain("view=ok");
    expect(state.hash).toContain(`${CONTAIN_SCROLL_FRAGMENT_KEY}-mine`);
    expect(state.hash).not.toContain(`${THEME_FRAGMENT_KEY}=dark`);
    expect(state.stateLabel).toContain("市场看板");
    expect(state.stateLabel).toContain("一级看板");
  });

  it("names inner class-only active tabs in mixed navigation and restores keys on round trips", () => {
    const probe = createProbeEnv();
    probe.main.appendChild(new FakeEl("h2", { text: "板块表现" }));
    const outer = probe.main.appendChild(new FakeEl("button", { text: "一级看板" }));
    outer.attrs["role"] = "tab";
    outer.attrs["aria-selected"] = "true";
    const group = probe.main.appendChild(new FakeEl("div", {}));
    const segA = group.appendChild(
      new FakeEl("button", { text: "申万一级" }, {}, ["seg", "active"]),
    );
    const segB = group.appendChild(new FakeEl("button", { text: "概念领涨" }, {}, ["seg"]));

    const a = probe.requestState();
    expect(a.stateLabel).toContain("一级看板");
    expect(a.stateLabel).toContain("申万一级");
    expect(a.stateLabel).not.toContain("概念领涨");

    segA.classes.delete("active");
    segB.classes.add("active");
    const b = probe.requestState();
    expect(b.stateLabel).toContain("概念领涨");
    expect(b.stateLabel).not.toContain("申万一级");
    expect(b.stateLabel).not.toBe(a.stateLabel);
    expect(b.stateKey).not.toBe(a.stateKey);

    segB.classes.delete("active");
    segA.classes.add("active");
    expect(probe.requestState().stateKey).toBe(a.stateKey);
  });

  it("does not change view keys for same-view text or clock updates", () => {
    const probe = createProbeEnv({ hash: "#sector" });
    const tab = probe.main.appendChild(new FakeEl("button", { text: "题材轮动" }));
    tab.attrs["aria-pressed"] = "true";
    probe.setInnerText(probe.main, "时间 10:00 非银金融 +0.82%");
    const before = probe.requestState();
    probe.setInnerText(probe.main, "时间 10:01 非银金融 +0.99%");
    const after = probe.requestState();
    expect(after.stateKey).toBe(before.stateKey);
  });

  it("keeps the host view in sync when an inspect result races with throttled state reports", () => {
    const probe = createProbeEnv({ hash: "" });
    probe.requestState();
    expect(probe.getLastHostState()?.hash).toBe("");

    probe.locationStub.hash = "#capital";
    probe.triggerMutation();
    const inspected = probe.requestInspect({ x: 10, y: 10, w: 20, h: 20 });
    expect(inspected.state.hash).toBe("capital");
    expect(probe.getLastHostState()?.hash).toBe("capital");

    probe.locationStub.hash = "";
    probe.runTimers();
    expect(probe.getLastHostState()?.hash).toBe("");
  });

  it("limits boxed text to elements whose centers fall inside the box", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const section = probe.main.appendChild(
      new FakeEl("section", { left: 0, top: 0, width: 500, height: 500 }),
    );
    section.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 0, width: 100, height: 40, text: "导出报表" },
        { id: "export-btn" },
      ),
    );
    section.appendChild(
      new FakeEl("div", {
        left: 120,
        top: 200,
        width: 220,
        height: 40,
        text: "其他区域的成交统计",
      }),
    );

    const snugBox = probe.requestInspect({ x: 0, y: 0, w: 18, h: 7.5 });
    expect(snugBox.detail.text).toContain("导出报表");
    expect(snugBox.detail.tag).toBe("button");

    const topBox = probe.requestInspect({ x: 0, y: 0, w: 44, h: 16 }, "req-top");
    expect(topBox.detail.text).toContain("导出报表");
    expect(topBox.detail.text).not.toContain("成交统计");

    const gapBox = probe.requestInspect({ x: 0, y: 9, w: 40, h: 4 }, "req-gap");
    expect(gapBox.detail.text).toBe("");
  });

  it("distinguishes visible and nested tabpanels even when outer navigation stays fixed", () => {
    const probe = createProbeEnv();
    const outer = probe.main.appendChild(new FakeEl("button", { text: "题材轮动" }));
    outer.attrs["role"] = "tab";
    outer.attrs["aria-selected"] = "true";
    const panelA = probe.main.appendChild(
      new FakeEl(
        "section",
        { text: "指标 A 明细" },
        { id: "panel-0", role: "tabpanel", "aria-label": "申万一级" },
      ),
    );
    const panelB = probe.main.appendChild(
      new FakeEl(
        "section",
        { text: "指标 B 明细" },
        { id: "panel-1", role: "tabpanel", "aria-label": "概念领涨" },
      ),
    );
    panelB.hidden = true;

    const a = probe.requestState();
    expect(a.stateLabel).toContain("题材轮动");
    expect(a.stateLabel).toContain("申万一级");

    panelA.hidden = true;
    panelB.hidden = false;
    const b = probe.requestState();
    expect(b.stateKey).not.toBe(a.stateKey);
    expect(b.stateLabel).toContain("概念领涨");
    expect(b.stateLabel).not.toContain("申万一级");

    panelA.hidden = false;
    panelB.hidden = true;
    expect(probe.requestState().stateKey).toBe(a.stateKey);

    const nestedProbe = createProbeEnv();
    const wrapper = nestedProbe.main.appendChild(
      new FakeEl("div", {}, { id: "outer-panel", role: "tabpanel", "aria-label": "题材轮动" }),
    );
    const innerA = wrapper.appendChild(
      new FakeEl(
        "section",
        { text: "一级明细" },
        { id: "inner-0", role: "tabpanel", "aria-label": "申万一级" },
      ),
    );
    const innerB = wrapper.appendChild(
      new FakeEl(
        "section",
        { text: "概念明细" },
        { id: "inner-1", role: "tabpanel", "aria-label": "概念领涨" },
      ),
    );
    innerB.hidden = true;
    const na = nestedProbe.requestState();
    expect(na.stateLabel).toContain("申万一级");
    expect(na.stateLabel).not.toContain("概念领涨");

    innerA.hidden = true;
    innerB.hidden = false;
    const nb = nestedProbe.requestState();
    expect(nb.stateLabel).toContain("概念领涨");
    expect(nb.stateLabel).not.toContain("申万一级");

    innerA.hidden = false;
    innerB.hidden = true;
    const na2 = nestedProbe.requestState();
    expect(na2.stateLabel).toBe(na.stateLabel);
    expect(na2.stateKey).toBe(na.stateKey);
  });

  it("does not read container text for inline-only sections regardless of inline tag", () => {
    for (const tag of ["span", "strong", "em"]) {
      const probe = createProbeEnv({ width: 500, height: 500 });
      const section = probe.main.appendChild(
        new FakeEl("section", { left: 0, top: 0, width: 500, height: 500 }),
      );
      section.appendChild(
        new FakeEl(tag, { left: 200, top: 20, width: 100, height: 30, text: "导出报表" }),
      );
      section.appendChild(
        new FakeEl(tag, { left: 200, top: 420, width: 100, height: 30, text: "成交统计" }),
      );

      const middle = probe.requestInspect({ x: 40, y: 40, w: 20, h: 20 }, "req-mid");
      expect(middle.detail.text).toBe("");

      const topSpan = probe.requestInspect({ x: 40, y: 3, w: 22, h: 7 }, "req-top-span");
      expect(topSpan.detail.text).toContain("导出报表");
      expect(topSpan.detail.text).not.toContain("成交统计");
    }
  });

  it("distinguishes unnamed nested panels across sibling wrapper containers", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const outer = new FakeEl(
      "div",
      { width: 500, height: 500 },
      { id: "outer", role: "tabpanel", "aria-label": "题材轮动" },
    );
    const wrapA = new FakeEl("div", { width: 500, height: 240 }, {});
    const panelA = wrapA.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 200 },
        { role: "tabpanel", "aria-label": "申万一级" },
      ),
    );
    panelA.appendText("非银金融 +0.82%");
    const wrapB = new FakeEl("div", { top: 240, width: 500, height: 240 }, {});
    wrapB.hidden = true;
    const panelB = wrapB.appendChild(
      new FakeEl(
        "section",
        { top: 240, width: 500, height: 200 },
        { role: "tabpanel", "aria-label": "概念领涨" },
      ),
    );
    panelB.appendText("机器人概念 +4.1%");
    outer.appendChild(wrapA);
    outer.appendChild(wrapB);
    probe.main.appendChild(outer);

    const stateA = probe.requestState();
    expect(stateA.stateLabel).toContain("申万一级");
    wrapA.hidden = true;
    wrapB.hidden = false;
    const stateB = probe.requestState();
    expect(stateB.stateLabel).toContain("概念领涨");
    expect(stateB.stateKey).not.toBe(stateA.stateKey);
    wrapB.hidden = true;
    wrapA.hidden = false;
    expect(probe.requestState().stateKey).toBe(stateA.stateKey);
  });

  it("keeps inner panel names in stateLabel when several outer controls are active", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    for (const [index, label] of ["工作台", "今日", "行情"].entries()) {
      probe.main.appendChild(
        new FakeEl(
          "button",
          { left: index * 80, width: 60, height: 30, text: label },
          { "aria-pressed": "true" },
        ),
      );
    }
    const outer = new FakeEl(
      "div",
      { top: 40, width: 500, height: 450 },
      { role: "tabpanel", "aria-label": "题材轮动" },
    );
    const panelA = outer.appendChild(
      new FakeEl(
        "section",
        { top: 40, width: 500, height: 200, text: "非银金融" },
        { role: "tabpanel", "aria-label": "申万一级" },
      ),
    );
    const panelB = outer.appendChild(
      new FakeEl(
        "section",
        { top: 40, width: 500, height: 200, text: "机器人" },
        { role: "tabpanel", "aria-label": "概念领涨" },
      ),
    );
    panelB.hidden = true;
    probe.main.appendChild(outer);

    const stateA = probe.requestState();
    expect(stateA.stateLabel).toContain("申万一级");
    panelA.hidden = true;
    panelB.hidden = false;
    const stateB = probe.requestState();
    expect(stateB.stateLabel).toContain("概念领涨");
    expect(stateB.stateLabel).not.toContain("申万一级");
    expect(stateB.stateLabel).not.toBe(stateA.stateLabel);
  });

  it("captures mixed inline text and br-separated paragraphs within the selected box", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const section = new FakeEl("section", { width: 300, height: 180 });
    const p1 = new FakeEl("p", { top: 20, width: 300, height: 40, text: "禁止向外部共享" });
    p1.appendChild(new FakeEl("strong", { top: 20, width: 80, height: 24, text: "客户数据" }));
    const p2 = new FakeEl("p", { top: 80, width: 300, height: 40 });
    p2.appendText("请勿删除此账户");
    p2.appendChild(new FakeEl("br", { top: 96, width: 10, height: 4 }));
    p2.appendText("此操作不可恢复");
    section.appendChild(p1);
    section.appendChild(p2);
    probe.main.appendChild(section);

    const firstBox = probe.requestInspect({ x: 0, y: 3, w: 100, h: 10 }, "mixed-1");
    expect(firstBox.detail.text).toContain("禁止向外部共享");
    expect(firstBox.detail.text).toContain("客户数据");

    const secondBox = probe.requestInspect({ x: 0, y: 15, w: 100, h: 10 }, "mixed-2");
    expect(secondBox.detail.text).toContain("请勿删除此账户");
    expect(secondBox.detail.text).toContain("此操作不可恢复");
  });

  it("ignores visibility-hidden panels and text while honoring visible overrides", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const hiddenWrap = probe.main.appendChild(new FakeEl("div", { width: 500, height: 200 }));
    hiddenWrap.cssVisibility = "hidden";
    hiddenWrap.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 150, text: "隐藏面板" },
        { role: "tabpanel", "aria-label": "旧标签" },
      ),
    );
    const visiblePanel = probe.main.appendChild(
      new FakeEl(
        "section",
        { top: 220, width: 500, height: 150, text: "公开信息" },
        { role: "tabpanel", "aria-label": "公开视图" },
      ),
    );
    visiblePanel.cssVisibility = "visible";
    visiblePanel.appendChild(
      new FakeEl("span", { top: 220, width: 200, height: 30, text: "已删除账户" }, {}),
    ).cssVisibility = "hidden";

    const state = probe.requestState();
    expect(state.stateLabel).toContain("公开视图");
    expect(state.stateLabel).not.toContain("旧标签");
    expect(state.stateLabel).not.toContain("隐藏面板");

    const detail = probe.requestInspect({ x: 0, y: 42, w: 90, h: 30 }, "vis-text");
    expect(detail.detail.text).toContain("公开信息");
    expect(detail.detail.text).not.toContain("已删除账户");
  });

  it("distinguishes same-slot replaced anonymous panels by explicit aria-label", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const outer = probe.main.appendChild(
      new FakeEl("div", { width: 500, height: 500 }, { id: "outer", role: "tabpanel" }),
    );
    const slot = outer.appendChild(new FakeEl("div", { width: 500, height: 400 }));
    const panelA = slot.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 300, text: "非银金融" },
        { role: "tabpanel", "aria-label": "申万一级" },
      ),
    );

    const stateA = probe.requestState();
    slot.children = slot.children.filter((child) => child !== panelA);
    slot.textParts = slot.textParts.filter((part) => part !== panelA);
    const panelB = new FakeEl(
      "section",
      { width: 500, height: 300, text: "机器人概念" },
      { role: "tabpanel", "aria-label": "概念领涨" },
    );
    panelB.parentElement = slot;
    slot.children.unshift(panelB);
    slot.textParts.unshift(panelB);

    const stateB = probe.requestState();
    expect(stateB.stateLabel).toContain("概念领涨");
    expect(stateB.stateKey).not.toBe(stateA.stateKey);
  });

  it("treats opacity-zero overlapping panels as hidden and restores on toggle back", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const panelA = probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 300, text: "收入明细" },
        { role: "tabpanel", "aria-label": "收入" },
      ),
    );
    const panelB = probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 300, text: "支出明细" },
        { role: "tabpanel", "aria-label": "支出" },
      ),
    );
    panelB.cssOpacity = 0;

    const stateA = probe.requestState();
    expect(stateA.stateLabel).toContain("收入");
    expect(stateA.stateLabel).not.toContain("支出");
    panelA.cssOpacity = 0;
    panelB.cssOpacity = 1;
    const stateB = probe.requestState();
    expect(stateB.stateLabel).toContain("支出");
    expect(stateB.stateLabel).not.toContain("收入");
    expect(stateB.stateKey).not.toBe(stateA.stateKey);
    panelA.cssOpacity = 1;
    panelB.cssOpacity = 0;
    expect(probe.requestState().stateKey).toBe(stateA.stateKey);
  });

  it("reports state changes after clicks on non-navigation buttons without waiting for inspect", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const plainButton = probe.main.appendChild(
      new FakeEl("button", { width: 100, height: 30, text: "切换收支" }),
    );
    const panelA = probe.main.appendChild(
      new FakeEl(
        "section",
        { top: 40, width: 500, height: 200, text: "收入" },
        { role: "tabpanel", "aria-label": "收入" },
      ),
    );
    const panelB = probe.main.appendChild(
      new FakeEl(
        "section",
        { top: 40, width: 500, height: 200, text: "支出" },
        { role: "tabpanel", "aria-label": "支出" },
      ),
    );
    panelB.attrs["aria-hidden"] = "true";
    probe.requestState();
    expect(probe.getLastHostState()?.stateLabel).toContain("收入");

    panelA.attrs["aria-hidden"] = "true";
    panelB.attrs["aria-hidden"] = "false";
    probe.clickElement(plainButton);
    probe.runTimers();
    expect(probe.getLastHostState()?.stateLabel).toContain("支出");
    expect(probe.getLastHostState()?.stateLabel).not.toContain("收入");
  });

  it("updates host state after CSS transition or animation end without DOM mutations", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const panelA = probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 200, text: "收入" },
        { role: "tabpanel", "aria-label": "收入" },
      ),
    );
    const panelB = probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 200, text: "支出" },
        { role: "tabpanel", "aria-label": "支出" },
      ),
    );
    panelB.cssOpacity = 0;
    probe.requestState();
    const hostAKey = probe.getLastHostState()!.stateKey;

    panelA.cssOpacity = 0.5;
    panelB.cssOpacity = 0.5;
    probe.requestState();
    expect(probe.getLastHostState()!.stateKey).not.toBe(hostAKey);

    panelA.cssOpacity = 0;
    panelB.cssOpacity = 1;
    probe.emitWindow("transitionend");
    const hostBKey = probe.getLastHostState()!.stateKey;
    expect(hostBKey).not.toBe(hostAKey);
    expect(probe.getLastHostState()!.stateLabel).toBe("支出");

    panelA.cssOpacity = 0.5;
    panelB.cssOpacity = 0.5;
    probe.requestState();
    expect(probe.getLastHostState()!.stateKey).not.toBe(hostBKey);
    panelA.cssOpacity = 1;
    panelB.cssOpacity = 0;
    probe.emitWindow("transitionend");
    expect(probe.getLastHostState()!.stateKey).toBe(hostAKey);
    expect(probe.getLastHostState()!.stateLabel).toBe("收入");

    const settledCount = probe.postedCount();
    probe.emitWindow("transitionend");
    probe.emitWindow("transitioncancel");
    probe.emitWindow("animationend");
    expect(probe.postedCount()).toBe(settledCount);
  });

  it("samples inspect synchronously at request time even while unrelated animations run", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 200, text: "支出金额" },
        { role: "tabpanel", "aria-label": "支出" },
      ),
    );
    probe.setAnimations([
      {
        playState: "running",
        effect: { getComputedTiming: () => ({ iterations: 1 }) },
        finished: new Promise(() => {}),
      },
    ]);
    const before = probe.postedCount();
    sendRawInspect(probe, { x: 0, y: 5, w: 100, h: 20 }, "req-expense");
    expect(probe.postedCount()).toBe(before + 1);
    const result = readPrototypeInspectResult(probe.lastPosted())!;
    expect(result.state.stateLabel).toBe("支出");
    expect(result.detail.text).toContain("支出金额");
  });

  it("uses specified aria-hidden and inline opacity to resolve target view during opacity transitions", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const panelA = probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 200, text: "收入" },
        { role: "tabpanel", "aria-label": "收入" },
      ),
    );
    const panelB = probe.main.appendChild(
      new FakeEl(
        "section",
        { width: 500, height: 200, text: "支出" },
        { role: "tabpanel", "aria-label": "支出" },
      ),
    );
    panelB.cssOpacity = 0;
    panelB.style = { opacity: "0" };
    const stateA = probe.requestState();
    expect(stateA.stateLabel).toBe("收入");

    panelA.attrs["aria-hidden"] = "true";
    panelA.style = { opacity: "1" };
    panelA.cssOpacity = 0.6;
    panelB.style = { opacity: "1" };
    panelB.cssOpacity = 0.4;
    const during = probe.requestState();
    expect(during.stateLabel).toBe("支出");
    expect(during.stateKey).not.toBe(stateA.stateKey);

    delete panelA.attrs["aria-hidden"];
    panelB.attrs["aria-hidden"] = "true";
    panelA.style = {};
    panelB.style = {};
    panelA.cssOpacity = 0.6;
    panelB.cssOpacity = 0.4;
    expect(probe.requestState().stateKey).toBe(stateA.stateKey);
  });

  const opacityMotion = (targetOpacity: number) => ({
    playState: "running",
    effect: {
      getKeyframes: () => [{ opacity: targetOpacity === 1 ? 0 : 1 }, { opacity: targetOpacity }],
    },
  });

  it("shares target visibility across ordinary section panels, headings and text without aria roles", () => {
    const probe = createProbeEnv({ width: 500, height: 400 });
    const paneA = new FakeEl("section", { width: 500, height: 400, text: "" });
    paneA.textParts = [];
    paneA.appendChild(new FakeEl("h2", { text: "收入", width: 200, height: 24 }));
    paneA.appendChild(new FakeEl("div", { top: 60, text: "收入明细", width: 240, height: 30 }));
    probe.main.appendChild(paneA);

    const paneB = new FakeEl("section", { width: 500, height: 400 });
    paneB.textParts = [];
    paneB.appendChild(new FakeEl("h2", { text: "支出", width: 200, height: 24 }));
    paneB.appendChild(new FakeEl("div", { top: 60, text: "支出明细", width: 240, height: 30 }));
    probe.main.appendChild(paneB);

    paneA.cssOpacity = 0.5;
    paneA.mockAnimations = [opacityMotion(0)];
    paneB.cssOpacity = 0.5;
    paneB.mockAnimations = [opacityMotion(1)];
    const during = probe.requestState();
    expect(during.stateLabel).toContain("支出");
    expect(during.stateLabel).not.toContain("收入");

    paneA.cssOpacity = 0;
    paneA.mockAnimations = [];
    paneB.cssOpacity = 1;
    paneB.mockAnimations = [];
    const settled = probe.requestState();
    expect(during.stateKey).toBe(settled.stateKey);

    paneB.cssOpacity = 0.5;
    paneB.mockAnimations = [opacityMotion(1)];
    paneA.cssOpacity = 0.5;
    paneA.mockAnimations = [opacityMotion(0)];
    const box = probe.requestInspect({ x: 2, y: 13, w: 40, h: 12 }, "f4-sec");
    expect(box.detail.text).toContain("支出明细");
    expect(box.detail.text).not.toContain("收入明细");
  });

  it("does not let a nested fading-in panel mask an ancestor panel fading out", () => {
    const probe = createProbeEnv();
    const outerA = probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 200 }, { role: "tabpanel", id: "outer-a" }),
    );
    outerA.mockAnimations = [opacityMotion(0)];
    const inner = outerA.appendChild(
      new FakeEl("section", { width: 500, height: 200 }, { role: "tabpanel", id: "old-inner" }),
    );
    inner.mockAnimations = [opacityMotion(1)];

    const outerB = probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 200 }, { role: "tabpanel", id: "outer-b" }),
    );
    outerB.mockAnimations = [opacityMotion(1)];

    const state = probe.requestState();
    expect(state.stateKey).toContain("outer-b");
    expect(state.stateKey).not.toContain("old-inner");
    expect(state.stateKey).not.toContain("outer-a");
  });

  it("hits the delayed fading-in target button instead of the shared container", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const paneA = probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 500 }, { role: "tabpanel", id: "pane0" }),
    );
    paneA.cssOpacity = 0.3;
    paneA.mockAnimations = [opacityMotion(0)];
    paneA.appendChild(
      new FakeEl("button", { text: "收入明细", left: 40, top: 40, width: 200, height: 40 }),
    ).attrs.id = "inc-btn";
    paneA.appendChild(new FakeEl("h2", { text: "收入", left: 0, top: 0, width: 120, height: 24 }));

    const paneB = probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 500 }, { role: "tabpanel", id: "pane1" }),
    );
    paneB.cssOpacity = 0;
    paneB.mockAnimations = [opacityMotion(1)];
    const btnB = paneB.appendChild(
      new FakeEl("button", { text: "支出明细", left: 40, top: 40, width: 200, height: 40 }),
    );
    btnB.attrs.id = "exp-btn";
    paneB.appendChild(new FakeEl("h2", { text: "支出", left: 0, top: 0, width: 120, height: 24 }));

    const before = probe.lastPosted();
    probe.sendToPage(
      prototypeInspectRequestMessage(
        "delay-point",
        { x: 10, y: 10, w: 30, h: 10 },
        { x: 28, y: 12 },
      ),
    );
    expect(probe.lastPosted()).not.toBe(before);
    const result = readPrototypeInspectResult(probe.lastPosted());
    expect(result).toBeDefined();
    expect(result!.detail.selector).toContain("exp-btn");
    expect(result!.detail.sectionTitle).toContain("支出");
    expect(result!.detail.text).toContain("支出明细");
    expect(result!.detail.text).not.toContain("收入明细");
  });

  it("separates ordinary inner sections under a persistent primary nav control", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const nav = probe.body.appendChild(new FakeEl("nav", { width: 120, height: 400 }));
    nav.appendChild(
      new FakeEl("button", { width: 100, height: 30, text: "账单" }, { "aria-pressed": "true" }),
    );

    const incomePane = probe.main.appendChild(
      new FakeEl("section", { left: 0, top: 60, width: 500, height: 300 }),
    );
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 200, height: 24 }));

    const expensePane = probe.main.appendChild(
      new FakeEl("section", { left: 0, top: 60, width: 500, height: 300 }),
    );
    expensePane.cssOpacity = 0;
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 200, height: 24 }));

    const income = probe.requestState();
    expect(income.stateLabel).toContain("账单");
    expect(income.stateLabel).toContain("收入");

    expensePane.cssOpacity = 1;
    incomePane.cssOpacity = 0;
    const expense = probe.requestState();
    expect(expense.stateLabel).toContain("账单");
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateLabel).not.toContain("收入");
    expect(expense.stateKey).not.toBe(income.stateKey);

    incomePane.cssOpacity = 1;
    expensePane.cssOpacity = 0;
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("separates plain inner sections under a persistent tabpanel wrapper", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    const nav = probe.body.appendChild(new FakeEl("nav", { width: 120, height: 400 }));
    nav.appendChild(
      new FakeEl("button", { width: 100, height: 30, text: "账单" }, { "aria-pressed": "true" }),
    );
    const wrapper = probe.main.appendChild(
      new FakeEl("div", { top: 40, width: 500, height: 460 }, { role: "tabpanel", id: "billing" }),
    );
    const incomePane = wrapper.appendChild(
      new FakeEl("section", { left: 0, top: 40, width: 500, height: 460 }),
    );
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 200, height: 24 }));
    const expensePane = wrapper.appendChild(
      new FakeEl("section", { left: 0, top: 40, width: 500, height: 460 }),
    );
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 200, height: 24 }));
    expensePane.cssOpacity = 0;

    const income = probe.requestState();
    expect(income.stateLabel).toContain("账单");
    expect(income.stateLabel).toContain("收入");
    expect(income.stateLabel).not.toContain("支出");
    expect(income.stateKey).toContain("billing");

    expensePane.cssOpacity = 1;
    incomePane.cssOpacity = 0;
    const expense = probe.requestState();
    expect(expense.stateLabel).toContain("账单");
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateLabel).not.toContain("收入");
    expect(expense.stateKey).toContain("billing");
    expect(expense.stateKey).not.toBe(income.stateKey);

    incomePane.cssOpacity = 1;
    expensePane.cssOpacity = 0;
    expect(probe.requestState().stateKey).toBe(income.stateKey);

    incomePane.cssOpacity = 0.5;
    incomePane.mockAnimations = [opacityMotion(0)];
    expensePane.cssOpacity = 0.5;
    expensePane.mockAnimations = [opacityMotion(1)];
    expect(probe.requestState().stateKey).toBe(expense.stateKey);
  });

  it("resolves inspect targets against the page size the mark was drawn on, not the grown page", () => {
    const probe = createProbeEnv({ width: 500, height: 500 });
    probe.main.appendChild(
      new FakeEl(
        "button",
        { left: 40, top: 180, width: 200, height: 40, text: "上方按钮" },
        { id: "btn-top" },
      ),
    );
    probe.main.appendChild(
      new FakeEl(
        "button",
        { left: 40, top: 380, width: 200, height: 40, text: "下方按钮" },
        { id: "btn-bottom" },
      ),
    );
    expect(probe.requestState().pageHeight).toBe(500);
    probe.setPageHeight(1000);
    expect(probe.requestState().pageHeight).toBe(1000);

    const basis = { width: 500, height: 500 };
    const pointBox = { x: 21, y: 35.5, w: 14, h: 9 };
    probe.sendToPage(prototypeInspectRequestMessage("legacy-point", pointBox, { x: 28, y: 40 }));
    const legacy = readPrototypeInspectResult(probe.lastPosted())!;
    expect(legacy.state.pageHeight).toBe(1000);
    expect(legacy.detail.selector).toContain("btn-bottom");

    probe.sendToPage(
      prototypeInspectRequestMessage("sized-point", pointBox, { x: 28, y: 40 }, basis),
    );
    const sized = readPrototypeInspectResult(probe.lastPosted())!;
    expect(sized.requestId).toBe("sized-point");
    expect(sized.state.pageHeight).toBe(1000);
    expect(sized.detail.selector).toContain("btn-top");
    expect(sized.detail.text).toContain("上方按钮");
    expect(sized.detail.text).not.toContain("下方按钮");

    probe.sendToPage(
      prototypeInspectRequestMessage(
        "sized-box",
        { x: 8, y: 35.2, w: 40, h: 9.6 },
        undefined,
        basis,
      ),
    );
    const boxed = readPrototypeInspectResult(probe.lastPosted())!;
    expect(boxed.requestId).toBe("sized-box");
    expect(boxed.detail.selector).toContain("btn-top");
    expect(boxed.detail.text).toBe("上方按钮");
  });

  const directionalOpacityMotion = (
    opacities: number[],
    options: {
      direction?: string;
      iterations?: number;
      playbackRate?: number;
      currentIteration?: number;
    } = {},
  ) => ({
    playState: "running",
    playbackRate: options.playbackRate ?? 1,
    currentIteration: options.currentIteration ?? 0,
    effect: {
      getKeyframes: () => opacities.map((opacity) => ({ opacity })),
      getTiming: () => ({
        direction: options.direction ?? "normal",
        iterations: options.iterations ?? 1,
      }),
    },
  });

  const runDirectionalPair = (
    leftMotion: ReturnType<typeof directionalOpacityMotion>,
    rightMotion: ReturnType<typeof directionalOpacityMotion>,
    expectLeftVisible: boolean,
  ) => {
    const probe = createProbeEnv({ width: 500, height: 400 });
    const left = probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 400 }, { id: "dir-left" }),
    );
    left.cssOpacity = 0.5;
    left.appendChild(new FakeEl("h2", { text: "左侧面板", width: 200, height: 24 }));
    left.mockAnimations = [leftMotion];

    const right = probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 400 }, { id: "dir-right" }),
    );
    right.cssOpacity = 0.5;
    right.appendChild(new FakeEl("h2", { text: "右侧面板", width: 200, height: 24 }));
    right.mockAnimations = [rightMotion];

    const during = probe.requestState();
    const expectedId = expectLeftVisible ? "dir-left" : "dir-right";
    const rejectedId = expectLeftVisible ? "dir-right" : "dir-left";
    expect(during.stateKey).toContain(expectedId);
    expect(during.stateKey).not.toContain(rejectedId);

    left.mockAnimations = [];
    right.mockAnimations = [];
    left.cssOpacity = expectLeftVisible ? 1 : 0;
    right.cssOpacity = expectLeftVisible ? 0 : 1;
    const settled = probe.requestState();
    expect(during.stateKey).toBe(settled.stateKey);
  };

  it("resolves reverse direction to the first opacity keyframe", () => {
    runDirectionalPair(
      directionalOpacityMotion([1, 0], { direction: "reverse" }),
      directionalOpacityMotion([1, 0], { direction: "normal" }),
      true,
    );
  });

  it("resolves negative playbackRate to the reversed endpoint", () => {
    runDirectionalPair(
      directionalOpacityMotion([0, 1], { playbackRate: -1 }),
      directionalOpacityMotion([0, 1], { playbackRate: 1 }),
      false,
    );
  });

  it("resolves finite alternate animations to their final iteration direction", () => {
    runDirectionalPair(
      directionalOpacityMotion([0, 1], { direction: "alternate", iterations: 2 }),
      directionalOpacityMotion([0, 1], { direction: "alternate", iterations: 1 }),
      false,
    );
    runDirectionalPair(
      directionalOpacityMotion([0, 1], { direction: "alternate-reverse", iterations: 1 }),
      directionalOpacityMotion([0, 1], { direction: "alternate-reverse", iterations: 2 }),
      false,
    );
  });

  it("resolves infinite alternate animations to their first iteration direction", () => {
    const endless = (opacities: number[], direction: string) =>
      directionalOpacityMotion(opacities, {
        direction,
        iterations: Number.POSITIVE_INFINITY,
        currentIteration: 1,
      });
    runDirectionalPair(endless([0, 1], "alternate"), endless([1, 0], "alternate"), true);
    runDirectionalPair(
      endless([0, 1], "alternate-reverse"),
      endless([1, 0], "alternate-reverse"),
      false,
    );
  });

  it("keeps state keys distinct and restorable when long navigation prefixes exceed host clip limits", () => {
    const probe = createProbeEnv({ width: 500, height: 500, hash: "#" + "h".repeat(190) });
    const wrapper = probe.main.appendChild(
      new FakeEl(
        "div",
        { width: 500, height: 400 },
        { role: "tabpanel", id: "wrap-" + "a".repeat(240) },
      ),
    );
    const incomePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 200 }));
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 100, height: 24 }));
    const expensePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 200 }));
    expensePane.cssOpacity = 0;
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 100, height: 24 }));

    const income = probe.requestState();
    expensePane.cssOpacity = 1;
    incomePane.cssOpacity = 0;
    const expense = probe.requestState();
    expect(income.stateKey.length).toBeLessThanOrEqual(400);
    expect(expense.stateKey.length).toBeLessThanOrEqual(400);
    expect(income.stateLabel).not.toBe(expense.stateLabel);
    expect(expense.stateKey).not.toBe(income.stateKey);

    incomePane.cssOpacity = 1;
    expensePane.cssOpacity = 0;
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("keeps inner view signatures when constant trailing sections follow the switched panels", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    const nav = probe.body.appendChild(new FakeEl("nav", { width: 120, height: 600 }));
    nav.appendChild(
      new FakeEl("button", { width: 100, height: 30, text: "账单" }, { "aria-pressed": "true" }),
    );
    const wrapper = probe.main.appendChild(
      new FakeEl("div", { width: 600, height: 500 }, { role: "tabpanel", id: "billing" }),
    );
    const incomePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 80 }));
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 200, height: 24 }));
    const expensePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 80 }));
    expensePane.cssOpacity = 0;
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 200, height: 24 }));
    for (const [id, heading] of [
      ["help", "帮助"],
      ["news", "资讯"],
      ["stats", "统计"],
      ["tips", "贴士"],
    ] as const) {
      const extra = wrapper.appendChild(new FakeEl("section", { width: 500, height: 50 }, { id }));
      extra.appendChild(new FakeEl("h2", { text: heading, width: 120, height: 24 }));
    }

    const income = probe.requestState();
    expect(income.stateLabel).toContain("收入");
    expensePane.cssOpacity = 1;
    incomePane.cssOpacity = 0;
    const expense = probe.requestState();
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateLabel).not.toContain("收入");
    expect(expense.stateKey).not.toBe(income.stateKey);

    incomePane.cssOpacity = 1;
    expensePane.cssOpacity = 0;
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("includes inner plain section headings in stateLabel under fixed page and wrapper headings", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.body.appendChild(new FakeEl("h1", { text: "账单", width: 300, height: 32 }));
    const main = probe.main;
    const wrapper = main.appendChild(
      new FakeEl("div", { width: 600, height: 500 }, { role: "tabpanel", id: "bill-wrap" }),
    );
    wrapper.appendChild(new FakeEl("h2", { text: "账单汇总", width: 300, height: 28 }));
    const incomePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 150 }));
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 200, height: 24 }));
    const expensePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 150 }));
    expensePane.cssOpacity = 0;
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 200, height: 24 }));

    const income = probe.requestState();
    expensePane.cssOpacity = 1;
    incomePane.cssOpacity = 0;
    const expense = probe.requestState();

    expect(income.stateLabel).toContain("收入");
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateLabel).not.toContain("收入");
    expect(income.stateLabel).not.toBe(expense.stateLabel);
    expect(income.stateKey).not.toBe(expense.stateKey);

    incomePane.cssOpacity = 1;
    expensePane.cssOpacity = 0;
    const restored = probe.requestState();
    expect(restored.stateKey).toBe(income.stateKey);
    expect(restored.stateLabel).toBe(income.stateLabel);
  });

  it("distinguishes anonymous sections swapped in the same slot by their visible headings", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    const nav = probe.body.appendChild(new FakeEl("nav", { width: 120, height: 600 }));
    nav.appendChild(
      new FakeEl("button", { width: 100, height: 30, text: "账单" }, { "aria-pressed": "true" }),
    );
    probe.main.appendChild(new FakeEl("h2", { text: "账单汇总", width: 300, height: 28 }));
    const wrapper = probe.main.appendChild(
      new FakeEl("div", { width: 600, height: 500 }, { role: "tabpanel", id: "billing" }),
    );
    wrapper.appendChild(new FakeEl("div", { width: 500, height: 20 }));
    const incomePane = wrapper.appendChild(new FakeEl("section", { width: 500, height: 120 }));
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 120, height: 24 }));

    const income = probe.requestState();
    expect(income.stateLabel).toContain("收入");

    const expensePane = new FakeEl("section", { width: 500, height: 120 });
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 120, height: 24 }));
    const slotIndex = wrapper.children.indexOf(incomePane);
    wrapper.children[slotIndex] = expensePane;
    expensePane.parentElement = wrapper;

    const expense = probe.requestState();
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateKey).not.toBe(income.stateKey);

    wrapper.children[slotIndex] = incomePane;
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("labels inner plain sections when a fixed primary control sits inside main", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 0, width: 100, height: 30, text: "账单" },
        { "aria-pressed": "true" },
      ),
    );
    const wrapper = probe.main.appendChild(
      new FakeEl(
        "div",
        { left: 0, top: 40, width: 600, height: 400 },
        { role: "tabpanel", id: "billing" },
      ),
    );
    wrapper.appendChild(
      new FakeEl("h2", { text: "账单汇总", left: 0, top: 0, width: 300, height: 28 }),
    );
    const incomePane = wrapper.appendChild(
      new FakeEl("section", { left: 0, top: 40, width: 500, height: 120 }),
    );
    incomePane.appendChild(new FakeEl("h2", { text: "收入", width: 120, height: 24 }));
    const expensePane = wrapper.appendChild(
      new FakeEl("section", { left: 0, top: 40, width: 500, height: 120 }),
    );
    expensePane.hidden = true;
    expensePane.appendChild(new FakeEl("h2", { text: "支出", width: 120, height: 24 }));

    const income = probe.requestState();
    incomePane.hidden = true;
    expensePane.hidden = false;
    const expense = probe.requestState();

    expect(income.stateLabel).toContain("收入");
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateLabel).not.toContain("收入");
    expect(income.stateKey).not.toBe(expense.stateKey);

    incomePane.hidden = false;
    expensePane.hidden = true;
    const restored = probe.requestState();
    expect(restored.stateKey).toBe(income.stateKey);
    expect(restored.stateLabel).toBe(income.stateLabel);
  });

  it("keeps view labels distinct for same-slot replaced sections sharing an export button", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    const nav = probe.main.appendChild(
      new FakeEl("nav", { left: 0, top: 0, width: 600, height: 30 }),
    );
    nav.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 0, width: 100, height: 30, text: "账单" },
        { "aria-pressed": "true" },
      ),
    );
    const wrapper = probe.main.appendChild(
      new FakeEl(
        "div",
        { left: 0, top: 40, width: 600, height: 500 },
        { role: "tabpanel", id: "billing" },
      ),
    );
    wrapper.appendChild(
      new FakeEl("h2", { left: 0, top: 40, width: 300, height: 28, text: "账单汇总" }),
    );
    wrapper.appendChild(
      new FakeEl("button", { left: 0, top: 80, width: 60, height: 24, text: "收入" }),
    );
    wrapper.appendChild(
      new FakeEl("button", { left: 70, top: 80, width: 60, height: 24, text: "支出" }),
    );

    const makePane = (heading: string) => {
      const pane = new FakeEl("section", { left: 0, top: 120, width: 500, height: 200 });
      pane.appendChild(
        new FakeEl("h2", { left: 0, top: 120, width: 200, height: 24, text: heading }),
      );
      const form = pane.appendChild(
        new FakeEl("form", { left: 0, top: 150, width: 400, height: 120 }),
      );
      form.appendChild(
        new FakeEl("h3", { left: 0, top: 150, width: 200, height: 20, text: "筛选条件" }),
      );
      form.appendChild(
        new FakeEl("button", { left: 20, top: 180, width: 80, height: 28, text: "导出" }),
      );
      return pane;
    };
    const pickExport = (id: string) => {
      const before = probe.postedCount();
      sendRawInspect(probe, { x: 0, y: 0, w: 14, h: 9 }, id, {
        x: (60 / 800) * 100,
        y: (194 / 600) * 100,
      });
      expect(probe.postedCount()).toBe(before + 1);
      const result = readPrototypeInspectResult(probe.lastPosted());
      expect(result).toBeDefined();
      return result!;
    };

    const incomeSection = wrapper.appendChild(makePane("收入"));
    const income = probe.requestState();
    const incomePick = pickExport("slot-inc");
    expect(incomePick.detail.text).toContain("导出");
    expect(incomePick.state.stateLabel).toContain("收入");

    const expenseSection = makePane("支出");
    const slotIndex = wrapper.children.indexOf(incomeSection);
    wrapper.children[slotIndex] = expenseSection;
    expenseSection.parentElement = wrapper;

    const expense = probe.requestState();
    const expensePick = pickExport("slot-exp");
    expect(expensePick.detail.text).toContain("导出");
    expect(expense.stateKey).not.toBe(income.stateKey);
    expect(expense.stateLabel).toContain("支出");
    expect(expense.stateLabel).not.toContain("收入");
    expect(expensePick.state.stateLabel).not.toBe(incomePick.state.stateLabel);

    wrapper.children[slotIndex] = incomeSection;
    const restored = probe.requestState();
    expect(restored.stateKey).toBe(income.stateKey);
    expect(restored.stateLabel).toBe(income.stateLabel);
  });

  it("labels sibling plain sections in main without mistaking primary nav for segment switch", () => {
    for (const omitMain of [false, true]) {
      const probe = createProbeEnv({ width: 800, height: 600, omitMain });
      const scope = omitMain ? probe.body : probe.main;
      const nav = scope.appendChild(new FakeEl("nav", { left: 0, top: 0, width: 600, height: 30 }));
      nav.appendChild(
        new FakeEl(
          "button",
          { left: 0, top: 0, width: 100, height: 30, text: "账单" },
          { "aria-pressed": "true" },
        ),
      );
      scope.appendChild(
        new FakeEl("h2", { left: 0, top: 40, width: 300, height: 28, text: "账单汇总" }),
      );
      const incomePane = scope.appendChild(
        new FakeEl("section", { left: 0, top: 80, width: 500, height: 120 }),
      );
      incomePane.appendChild(
        new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "收入" }),
      );
      const expensePane = scope.appendChild(
        new FakeEl("section", { left: 0, top: 80, width: 500, height: 120 }),
      );
      expensePane.hidden = true;
      expensePane.appendChild(
        new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "支出" }),
      );

      const income = probe.requestState();
      expect(income.stateLabel).toContain("收入");
      expect(income.stateLabel).not.toContain("支出");

      incomePane.hidden = true;
      expensePane.hidden = false;
      const expense = probe.requestState();
      expect(expense.stateLabel).toContain("支出");
      expect(expense.stateLabel).not.toContain("收入");
      expect(expense.stateKey).not.toBe(income.stateKey);

      incomePane.hidden = false;
      expensePane.hidden = true;
      const restored = probe.requestState();
      expect(restored.stateLabel).toBe(income.stateLabel);
      expect(restored.stateKey).toBe(income.stateKey);
    }
  });

  it("reads the view label outer to inner when the page nav marks the active item with a class only", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    const nav = probe.body.appendChild(
      new FakeEl("nav", { left: 0, top: 0, width: 132, height: 300 }),
    );
    nav.appendChild(
      new FakeEl("button", { left: 0, top: 0, width: 100, height: 30, text: "情绪总览" }),
    );
    nav.appendChild(
      new FakeEl("button", { left: 0, top: 32, width: 100, height: 30, text: "题材轮动" }, {}, [
        "on",
      ]),
    );
    const page = probe.main.appendChild(
      new FakeEl(
        "section",
        { left: 140, top: 0, width: 600, height: 600 },
        { id: "page-rotation" },
      ),
    );
    page.appendChild(
      new FakeEl("h1", { left: 140, top: 0, width: 300, height: 28, text: "题材轮动" }),
    );
    const segments = page.appendChild(
      new FakeEl(
        "div",
        { left: 140, top: 60, width: 300, height: 24 },
        { role: "group", "aria-label": "板块口径" },
      ),
    );
    segments.appendChild(
      new FakeEl(
        "button",
        { left: 140, top: 60, width: 60, height: 24, text: "申万一级" },
        { "aria-pressed": "true" },
      ),
    );
    segments.appendChild(
      new FakeEl(
        "button",
        { left: 210, top: 60, width: 60, height: 24, text: "概念领涨" },
        { "aria-pressed": "false" },
      ),
    );

    const first = probe.requestState();
    expect(first.stateLabel).toBe("题材轮动 / 申万一级");

    segments.children[0]!.attrs["aria-pressed"] = "false";
    segments.children[1]!.attrs["aria-pressed"] = "true";
    const second = probe.requestState();
    expect(second.stateLabel).toBe("题材轮动 / 概念领涨");
    expect(second.stateKey).not.toBe(first.stateKey);
  });

  it("keys a fixed-id panel by the switch button that names its swapped heading", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    probe.main.appendChild(
      new FakeEl("button", { left: 0, top: 40, width: 60, height: 24, text: "收入" }),
    );
    probe.main.appendChild(
      new FakeEl("button", { left: 70, top: 40, width: 60, height: 24, text: "支出" }),
    );
    const detail = probe.main.appendChild(
      new FakeEl("section", { left: 0, top: 80, width: 500, height: 200 }, { id: "detail" }),
    );
    const title = detail.appendChild(
      new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "收入" }),
    );
    probe.main.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 300, width: 80, height: 28, text: "导出" },
        { id: "download" },
      ),
    );

    const income = probe.requestState();
    expect(income.stateLabel).toBe("账单汇总 / 收入");

    title.textContent = "支出";
    const expense = probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    expect(expense.stateKey).not.toBe(income.stateKey);

    title.textContent = "收入 (12 笔)";
    expect(probe.requestState().stateKey).toBe(income.stateKey);

    title.textContent = "收入";
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("names a switched section by switch buttons that sit above a wrapper container", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    probe.main.appendChild(
      new FakeEl("button", { left: 0, top: 40, width: 60, height: 24, text: "收入" }),
    );
    probe.main.appendChild(
      new FakeEl("button", { left: 70, top: 40, width: 60, height: 24, text: "支出" }),
    );
    const slot = probe.main.appendChild(
      new FakeEl("div", { left: 0, top: 80, width: 500, height: 200 }, { id: "slotNode" }),
    );
    const pane = slot.appendChild(
      new FakeEl("section", { left: 0, top: 80, width: 500, height: 200 }),
    );
    const title = pane.appendChild(
      new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "收入" }),
    );
    probe.main.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 300, width: 80, height: 28, text: "导出" },
        { id: "download" },
      ),
    );

    const income = probe.requestState();
    expect(income.stateLabel).toBe("账单汇总 / 收入");

    title.textContent = "支出";
    const expense = probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    expect(expense.stateKey).not.toBe(income.stateKey);
  });

  it("names icon-only active controls by their accessible label", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    const list = probe.main.appendChild(
      new FakeEl("div", { left: 0, top: 40, width: 200, height: 24 }, { role: "tablist" }),
    );
    const tableTab = list.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 40, width: 60, height: 24 },
        { role: "tab", "aria-label": "表格", "aria-selected": "true", "aria-controls": "report" },
      ),
    );
    tableTab.appendChild(new FakeEl("svg", { left: 0, top: 40, width: 20, height: 20 }));
    const chartTab = list.appendChild(
      new FakeEl(
        "button",
        { left: 70, top: 40, width: 60, height: 24 },
        { role: "tab", "aria-label": "图表", "aria-selected": "false", "aria-controls": "report" },
      ),
    );
    chartTab.appendChild(new FakeEl("svg", { left: 70, top: 40, width: 20, height: 20 }));
    probe.main.appendChild(
      new FakeEl(
        "div",
        { left: 0, top: 80, width: 500, height: 200 },
        { id: "report", role: "tabpanel" },
      ),
    );
    probe.main.appendChild(
      new FakeEl(
        "button",
        { left: 0, top: 300, width: 80, height: 28, text: "导出" },
        { id: "download" },
      ),
    );

    const table = probe.requestState();
    expect(table.stateLabel).toBe("账单汇总 / 表格");

    tableTab.attrs["aria-selected"] = "false";
    chartTab.attrs["aria-selected"] = "true";
    const chart = probe.requestState();
    expect(chart.stateLabel).toBe("账单汇总 / 图表");
    expect(chart.stateKey).not.toBe(table.stateKey);
  });

  function billingPage(
    options: {
      buttons?: string[];
      panelAttrs?: Record<string, string>;
      heading?: string;
      headingId?: string;
      toolbar?: boolean;
    } = {},
  ) {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    const group = options.toolbar
      ? probe.main.appendChild(
          new FakeEl("div", { left: 0, top: 40, width: 400, height: 24 }, { role: "toolbar" }),
        )
      : probe.main;
    const buttons = (options.buttons ?? ["收入", "支出"]).map((text, index) =>
      group.appendChild(
        new FakeEl("button", { left: index * 70, top: 40, width: 60, height: 24, text }),
      ),
    );
    const panel = probe.main.appendChild(
      new FakeEl(
        "section",
        { left: 0, top: 80, width: 500, height: 200 },
        options.panelAttrs ?? { id: "detail" },
      ),
    );
    const title = panel.appendChild(
      new FakeEl(
        "h3",
        { left: 0, top: 80, width: 200, height: 24, text: options.heading ?? "收入" },
        options.headingId ? { id: options.headingId } : {},
      ),
    );
    return { probe, buttons, panel, title };
  }

  it("keys a fixed-id panel by its own heading when switch names contain each other", () => {
    for (const order of [
      ["收入", "其他收入"],
      ["其他收入", "收入"],
    ]) {
      const { probe, title } = billingPage({ buttons: order });
      const income = probe.requestState();
      expect(income.stateLabel).toBe("账单汇总 / 收入");

      title.textContent = "其他收入";
      const other = probe.requestState();
      expect(other.stateLabel).toBe("账单汇总 / 其他收入");
      expect(other.stateKey).not.toBe(income.stateKey);

      title.textContent = "收入 (12 笔)";
      expect(probe.requestState().stateKey).toBe(income.stateKey);

      title.textContent = "收入";
      expect(probe.requestState().stateKey).toBe(income.stateKey);
    }
  });

  it("resolves aria-labelledby to its heading and keys anonymous switched panels by the switch name", () => {
    const { probe, title } = billingPage({
      panelAttrs: { "aria-labelledby": "heading" },
      headingId: "heading",
    });
    const income = probe.requestState();
    expect(income.stateLabel).toBe("账单汇总 / 收入");

    title.textContent = "支出";
    const expense = probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    expect(expense.stateKey).not.toBe(income.stateKey);

    title.textContent = "收入 (12 笔)";
    expect(probe.requestState().stateKey).toBe(income.stateKey);

    title.textContent = "收入";
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("matches single-character switch names and looks past a fixed region name", () => {
    const dayPage = billingPage({ buttons: ["日", "月"], heading: "日" });
    const day = dayPage.probe.requestState();
    dayPage.title.textContent = "月";
    const month = dayPage.probe.requestState();
    expect(month.stateLabel).toBe("账单汇总 / 月");
    expect(month.stateKey).not.toBe(day.stateKey);
    dayPage.title.textContent = "日";
    expect(dayPage.probe.requestState().stateKey).toBe(day.stateKey);

    const regionPage = billingPage({ panelAttrs: { id: "detail", "aria-label": "明细" } });
    const income = regionPage.probe.requestState();
    expect(income.stateLabel).toBe("账单汇总 / 收入");
    regionPage.title.textContent = "支出";
    const expense = regionPage.probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    expect(expense.stateKey).not.toBe(income.stateKey);
    regionPage.title.textContent = "收入";
    expect(regionPage.probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("keeps one key when an unrelated toolbar button renames itself", () => {
    for (const toolbar of [true, false]) {
      const { probe, buttons } = billingPage({
        buttons: ["导出", "打印"],
        heading: "导出记录",
        toolbar,
        panelAttrs: { id: "history" },
      });
      const before = probe.requestState();
      expect(before.stateLabel).toBe("账单汇总");

      buttons[0]!.textContent = "导出中";
      const during = probe.requestState();
      expect(during.stateKey).toBe(before.stateKey);
      expect(during.stateLabel).toBe(before.stateLabel);
    }
  });

  it("confirms a switched panel whose heading extends the clicked switch name", () => {
    const { probe, buttons, title } = billingPage({ heading: "收入明细" });
    const income = probe.requestState();

    probe.clickElement(buttons[1]!);
    title.textContent = "支出明细";
    probe.requestState();
    probe.runTimers();
    const expense = probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出明细");
    expect(expense.stateKey).not.toBe(income.stateKey);

    title.textContent = "收入明细";
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("keeps a switched panel keyed when the switch names carry changing counts", () => {
    const { probe, buttons, title } = billingPage({
      buttons: ["收入 (12)", "支出 (3)"],
      heading: "收入 (12 笔)",
    });
    const income = probe.requestState();
    expect(income.stateLabel).toBe("账单汇总 / 收入");

    buttons[0]!.textContent = "收入 (13)";
    title.textContent = "收入 (13 笔)";
    expect(probe.requestState().stateKey).toBe(income.stateKey);

    buttons[1]!.textContent = "支出 (4)";
    title.textContent = "支出 (4 笔)";
    const expense = probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    expect(expense.stateKey).not.toBe(income.stateKey);

    title.textContent = "收入 (13 笔)";
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });

  it("keeps bracketed switch names apart when only their counts differ", () => {
    const { probe, title } = billingPage({
      buttons: ["方案 (1)", "方案 (2)"],
      heading: "方案 (1)",
    });
    const first = probe.requestState();
    title.textContent = "方案 (2)";
    const second = probe.requestState();
    expect(second.stateLabel).toBe("账单汇总 / 方案 (2)");
    expect(second.stateKey).not.toBe(first.stateKey);
    title.textContent = "方案 (1)";
    expect(probe.requestState().stateKey).toBe(first.stateKey);
  });

  it("matches switch buttons that sit outside main", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    const header = probe.body.appendChild(new FakeEl("header", { width: 800, height: 40 }));
    header.appendChild(
      new FakeEl("button", { left: 0, top: 0, width: 60, height: 24, text: "收入" }),
    );
    header.appendChild(
      new FakeEl("button", { left: 70, top: 0, width: 60, height: 24, text: "支出" }),
    );
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 40, width: 300, height: 28, text: "账单汇总" }),
    );
    const detail = probe.main.appendChild(
      new FakeEl("section", { left: 0, top: 80, width: 500, height: 200 }, { id: "detail" }),
    );
    const title = detail.appendChild(
      new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "收入" }),
    );

    const income = probe.requestState();
    expect(income.stateLabel).toBe("账单汇总 / 收入");
    title.textContent = "支出";
    const expense = probe.requestState();
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    expect(expense.stateKey).not.toBe(income.stateKey);
    title.textContent = "收入";
    expect(probe.requestState().stateKey).toBe(income.stateKey);
  });
  type Probe = ReturnType<typeof createProbeEnv>;
  const viewOf = (state: PrototypePageState) =>
    [state.stateKey, state.stateLabel, state.hash] as const;
  let stableInspectSeq = 0;

  function expectStableView(probe: Probe) {
    const first = probe.requestState();
    const later = [
      probe.requestState(),
      probe.requestInspect({ x: 0, y: 0, w: 10, h: 10 }, `stable-view-${++stableInspectSeq}`).state,
      probe.requestState(),
    ];
    probe.runTimers();
    later.push(probe.requestState());
    for (const state of later) expect(viewOf(state)).toEqual(viewOf(first));
    return first;
  }

  function twoGroupPage(order: ReadonlyArray<"primary" | "secondary">, heading = "收入") {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    const makeGroup = (id: string, names: string[], top: number) => {
      const box = new FakeEl("div", { left: 0, top, width: 400, height: 24 }, { id });
      const buttons = names.map((text, index) =>
        box.appendChild(
          new FakeEl("button", { left: index * 70, top, width: 60, height: 24, text }),
        ),
      );
      return { box, buttons };
    };
    const primary = makeGroup("primary", ["汇总", "明细"], 40);
    const secondary = makeGroup("secondary", ["收入", "支出"], 70);
    for (const name of order) {
      probe.main.appendChild((name === "primary" ? primary : secondary).box);
    }
    const panel = probe.main.appendChild(
      new FakeEl(
        "section",
        { left: 0, top: 110, width: 500, height: 200 },
        { id: "detail", "aria-label": "明细" },
      ),
    );
    const title = panel.appendChild(
      new FakeEl("h3", { left: 0, top: 110, width: 200, height: 24, text: heading }),
    );
    return { probe, title, expense: secondary.buttons[1]!, secondary: secondary.buttons };
  }

  it("resolves a composite heading against an independent region name from the first sample", () => {
    const shape = { buttons: ["收入", "支出"], panelAttrs: { id: "detail", "aria-label": "明细" } };
    const page = billingPage({ ...shape, heading: "收入明细" });
    const income = expectStableView(page.probe);
    expect(income.stateKey).toContain('"detail|收入明细"');
    expect(income.stateLabel).toBe("账单汇总 / 收入明细");

    page.probe.clickElement(page.buttons[1]!);
    page.title.textContent = "支出明细";
    const expense = expectStableView(page.probe);
    expect(expense.stateKey).toContain('"detail|支出明细"');
    expect(expense.stateLabel).toBe("账单汇总 / 支出明细");

    page.title.textContent = "收入明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));

    const fromExpense = billingPage({ ...shape, heading: "支出明细" });
    expect(viewOf(expectStableView(fromExpense.probe))).toEqual(viewOf(expense));

    const fromLoading = billingPage({ ...shape, heading: "加载中" });
    const loading = expectStableView(fromLoading.probe);
    expect(JSON.parse(loading.stateKey)).toEqual(["view", ["detail"], "账单汇总"]);
    fromLoading.title.textContent = "收入明细";
    expect(viewOf(expectStableView(fromLoading.probe))).toEqual(viewOf(income));
  });

  it("keeps both switch dimensions of one panel in its key and label whatever the group order", () => {
    const seen: Array<readonly [string, string, string, string]> = [];
    for (const order of [
      ["primary", "secondary"],
      ["secondary", "primary"],
    ] as const) {
      const page = twoGroupPage(order);
      const income = expectStableView(page.probe);
      expect(income.stateKey).toContain('"detail|明细|收入"');
      expect(income.stateLabel).toBe("账单汇总 / 明细 / 收入");

      page.probe.clickElement(page.expense);
      page.title.textContent = "支出";
      const expense = expectStableView(page.probe);
      expect(expense.stateKey).toContain('"detail|明细|支出"');
      expect(expense.stateLabel).toBe("账单汇总 / 明细 / 支出");

      page.title.textContent = "收入";
      expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
      seen.push([income.stateKey, income.stateLabel, expense.stateKey, expense.stateLabel]);
    }
    expect(seen[1]).toEqual(seen[0]);
  });

  it("keeps one key through toolbar feedback with or without a toolbar role, button renames, or title changes", () => {
    for (const toolbar of [true, false]) {
      for (const rename of [true, false]) {
        for (const retitle of [true, false]) {
          const { probe, buttons, title } = billingPage({
            buttons: ["导出", "打印"],
            heading: "导出记录",
            toolbar,
            panelAttrs: { id: "history" },
          });
          const before = expectStableView(probe);
          expect(JSON.parse(before.stateKey)).toEqual(["view", ["history"], "账单汇总"]);

          probe.clickElement(buttons[0]!);
          if (rename) buttons[0]!.textContent = "导出中";
          if (retitle) title.textContent = "导出完成";
          expect(viewOf(expectStableView(probe))).toEqual(viewOf(before));

          if (rename) buttons[0]!.textContent = "导出";
          if (retitle) title.textContent = "导出记录";
          expect(viewOf(expectStableView(probe))).toEqual(viewOf(before));
        }
      }
    }
  });

  it("keys statically resolvable views identically across three independent sessions", () => {
    const switchTo = (page: ReturnType<typeof billingPage>, index: number, heading: string) => {
      page.probe.clickElement(page.buttons[index]!);
      page.title.textContent = heading;
      return expectStableView(page.probe);
    };
    const first = billingPage();
    const income = expectStableView(first.probe);
    const expense = switchTo(first, 1, "支出");
    const firstBack = switchTo(first, 0, "收入");

    const second = billingPage({ heading: "支出" });
    const secondStart = expectStableView(second.probe);
    const secondIncome = switchTo(second, 0, "收入");
    const secondBack = switchTo(second, 1, "支出");

    const third = billingPage({ heading: "加载中" });
    const loading = expectStableView(third.probe);
    third.title.textContent = "收入";
    const thirdIncome = expectStableView(third.probe);
    const thirdExpense = switchTo(third, 1, "支出");
    const thirdBack = switchTo(third, 0, "收入");

    expect(income.stateLabel).toBe("账单汇总 / 收入");
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
    for (const state of [firstBack, secondIncome, thirdIncome, thirdBack]) {
      expect(viewOf(state)).toEqual(viewOf(income));
    }
    for (const state of [secondStart, secondBack, thirdExpense]) {
      expect(viewOf(state)).toEqual(viewOf(expense));
    }
    expect(JSON.parse(loading.stateKey)).toEqual(["view", ["detail"], "账单汇总"]);
  });

  it("learns a behavior-only switch from one trusted click and keeps both states afterwards", () => {
    const page = billingPage({
      buttons: ["资产", "负债"],
      heading: "资产明细",
      panelAttrs: { id: "report" },
    });
    const start = expectStableView(page.probe);
    expect(JSON.parse(start.stateKey)).toEqual(["view", ["report"], "账单汇总"]);

    page.probe.clickElement(page.buttons[1]!);
    page.title.textContent = "负债明细";
    const liability = expectStableView(page.probe);
    expect(JSON.parse(liability.stateKey)).toEqual(["view", ["report|负债明细"], "账单汇总"]);
    expect(liability.stateLabel).toBe("账单汇总 / 负债明细");

    page.title.textContent = "资产明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
    page.title.textContent = "负债明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(liability));
    page.title.textContent = "资产明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("does not let a click back overwrite the states learned for a behavior-only switch", () => {
    const page = billingPage({
      buttons: ["资产", "负债"],
      heading: "资产明细",
      panelAttrs: { id: "report" },
    });
    const start = expectStableView(page.probe);
    page.probe.clickElement(page.buttons[1]!);
    page.title.textContent = "负债明细";
    const liability = expectStableView(page.probe);
    expect(liability.stateLabel).toBe("账单汇总 / 负债明细");

    page.probe.clickElement(page.buttons[0]!);
    page.title.textContent = "资产明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
    page.title.textContent = "负债明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(liability));
  });
  const behaviorPage = (buttons = ["资产", "负债"]) =>
    billingPage({ buttons, heading: "资产明细", panelAttrs: { id: "report" } });

  it("keeps a trusted click pending until the page state actually changes", () => {
    const page = behaviorPage();
    const start = expectStableView(page.probe);

    page.probe.clickElement(page.buttons[1]!);
    expect(viewOf(page.probe.requestState())).toEqual(viewOf(start));
    const early = page.probe.requestInspect({ x: 0, y: 0, w: 10, h: 10 }, "early-inspect");
    expect(viewOf(early.state)).toEqual(viewOf(start));

    page.title.textContent = "负债明细";
    const learned = expectStableView(page.probe);
    expect(JSON.parse(learned.stateKey)).toEqual(["view", ["report|负债明细"], "账单汇总"]);
  });

  it("learns nothing from untrusted or expired clicks while static signals still resolve", () => {
    const page = behaviorPage();
    const start = expectStableView(page.probe);
    page.probe.clickElement(page.buttons[1]!, { isTrusted: false });
    page.title.textContent = "负债明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));

    const expired = behaviorPage();
    const expiredStart = expectStableView(expired.probe);
    expired.probe.clickElement(expired.buttons[1]!);
    expired.probe.runTimers();
    expired.title.textContent = "负债明细";
    expect(viewOf(expectStableView(expired.probe))).toEqual(viewOf(expiredStart));

    const shape = { buttons: ["收入", "支出"], panelAttrs: { id: "detail", "aria-label": "明细" } };
    const composite = billingPage({ ...shape, heading: "收入明细" });
    const income = expectStableView(composite.probe);
    composite.probe.clickElement(composite.buttons[1]!, { isTrusted: false });
    composite.title.textContent = "支出明细";
    const expense = expectStableView(composite.probe);
    expect(JSON.parse(expense.stateKey)).toEqual(["view", ["detail|支出明细"], "账单汇总"]);
    expect(expense.stateKey).not.toBe(income.stateKey);
  });

  it("keeps the newest pending click alive when an older click's report callback fires first", () => {
    const page = behaviorPage(["资产", "负债", "权益"]);
    const start = expectStableView(page.probe);

    page.probe.clickElement(page.buttons[1]!);
    page.title.textContent = "负债明细";
    const liability = page.probe.requestState();
    expect(JSON.parse(liability.stateKey)).toEqual(["view", ["report|负债明细"], "账单汇总"]);

    page.probe.clickElement(page.buttons[2]!);
    page.probe.runNextTimer();
    page.title.textContent = "权益明细";
    const equity = expectStableView(page.probe);
    expect(JSON.parse(equity.stateKey)).toEqual(["view", ["report|权益明细"], "账单汇总"]);
    expect(equity.stateLabel).toBe("账单汇总 / 权益明细");

    page.title.textContent = "负债明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(liability));
    page.title.textContent = "资产明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("refuses two-state evidence from another switch group or stitched across candidate sources", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    const makeGroup = (id: string, names: string[], top: number) => {
      const box = probe.main.appendChild(
        new FakeEl("div", { left: 0, top, width: 400, height: 24 }, { id }),
      );
      return names.map((text, index) =>
        box.appendChild(
          new FakeEl("button", { left: index * 70, top, width: 60, height: 24, text }),
        ),
      );
    };
    makeGroup("reports", ["资产", "负债"], 40);
    const tools = makeGroup("tools", ["导出", "打印"], 70);
    const panel = probe.main.appendChild(
      new FakeEl("section", { left: 0, top: 110, width: 500, height: 200 }, { id: "report" }),
    );
    const title = panel.appendChild(
      new FakeEl("h3", { left: 0, top: 110, width: 200, height: 24, text: "资产明细" }),
    );
    const start = expectStableView(probe);
    probe.clickElement(tools[0]!);
    title.textContent = "负债明细";
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(start));

    const cross = createProbeEnv({ width: 800, height: 600 });
    cross.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    const switches = cross.main.appendChild(
      new FakeEl("div", { left: 0, top: 40, width: 400, height: 24 }, { id: "switches" }),
    );
    const buttons = ["资产", "负债"].map((text, index) =>
      switches.appendChild(
        new FakeEl("button", { left: index * 70, top: 40, width: 60, height: 24, text }),
      ),
    );
    const fixed = cross.main.appendChild(
      new FakeEl(
        "section",
        { left: 0, top: 80, width: 500, height: 200 },
        { id: "fixed", "aria-label": "资产明细" },
      ),
    );
    const crossStart = expectStableView(cross);
    cross.clickElement(buttons[1]!);
    fixed.appendChild(
      new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "负债明细" }),
    );
    expect(viewOf(expectStableView(cross))).toEqual(viewOf(crossStart));
    expect(JSON.parse(crossStart.stateKey)).toEqual(["view", ["fixed"], "账单汇总"]);
  });

  it("restores learned states by panel slot after the panel node is replaced", () => {
    const page = behaviorPage();
    const start = expectStableView(page.probe);
    page.probe.clickElement(page.buttons[1]!);
    page.title.textContent = "负债明细";
    const liability = expectStableView(page.probe);

    const slot = page.probe.main.children.indexOf(page.panel);
    const replaceWith = (heading: string) => {
      const replacement = new FakeEl(
        "section",
        { left: 0, top: 80, width: 500, height: 200 },
        { id: "report" },
      );
      replacement.appendChild(
        new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: heading }),
      );
      page.probe.main.children[slot] = replacement;
      replacement.parentElement = page.probe.main;
      return expectStableView(page.probe);
    };
    expect(viewOf(replaceWith("负债明细"))).toEqual(viewOf(liability));
    expect(viewOf(replaceWith("资产明细"))).toEqual(viewOf(start));
    expect(viewOf(replaceWith("负债明细"))).toEqual(viewOf(liability));
  });

  it("keeps duplicate switch cores apart by their full names across repeated samples", () => {
    const page = billingPage({ buttons: ["方案 (1)", "方案 (2)"], heading: "方案 (1)" });
    const first = expectStableView(page.probe);
    expect(JSON.parse(first.stateKey)).toEqual(["view", ["detail|方案 (1)"], "账单汇总"]);
    page.title.textContent = "方案 (2)";
    const second = expectStableView(page.probe);
    expect(JSON.parse(second.stateKey)).toEqual(["view", ["detail|方案 (2)"], "账单汇总"]);
    page.title.textContent = "方案 (1)";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(first));
  });

  it("resolves one heading once through aria-labelledby and the heading itself", () => {
    const page = billingPage({
      panelAttrs: { id: "detail", "aria-labelledby": "heading" },
      headingId: "heading",
    });
    const income = expectStableView(page.probe);
    expect(JSON.parse(income.stateKey)).toEqual(["view", ["detail|收入"], "账单汇总"]);
    expect(income.stateLabel).toBe("账单汇总 / 收入");
    page.title.textContent = "支出";
    const expense = expectStableView(page.probe);
    expect(JSON.parse(expense.stateKey)).toEqual(["view", ["detail|支出"], "账单汇总"]);
    expect(expense.stateLabel).toBe("账单汇总 / 支出");
  });

  it("keeps trailing identities apart in compacted keys and escapes separators inside names", () => {
    const probe = createProbeEnv({ width: 500, height: 500, hash: "#" + "h".repeat(190) });
    const wrapper = probe.main.appendChild(
      new FakeEl(
        "div",
        { width: 500, height: 400 },
        { role: "tabpanel", id: "wrap-" + "a".repeat(240) },
      ),
    );
    wrapper.appendChild(
      new FakeEl("button", { left: 0, top: 0, width: 60, height: 24, text: "收入" }),
    );
    wrapper.appendChild(
      new FakeEl("button", { left: 70, top: 0, width: 60, height: 24, text: "支出" }),
    );
    const detail = wrapper.appendChild(
      new FakeEl("section", { top: 40, width: 500, height: 200 }, { id: "detail" }),
    );
    const title = detail.appendChild(
      new FakeEl("h3", { top: 40, width: 200, height: 24, text: "收入" }),
    );
    const income = expectStableView(probe);
    title.textContent = "支出";
    const expense = expectStableView(probe);
    for (const state of [income, expense]) {
      expect(state.stateKey.length).toBeLessThanOrEqual(400);
      expect(state.stateKey.slice(0, 360)).toBe(income.stateKey.slice(0, 360));
    }
    expect(expense.stateKey).not.toBe(income.stateKey);
    expect(income.stateLabel).toMatch(/^收入 #…h+ \[[\da-f]{8}\]$/);
    expect(expense.stateLabel).toMatch(/^支出 #…h+ \[[\da-f]{8}\]$/);

    const pipe = billingPage({ buttons: ["明细|收入", "支出"], heading: "明细|收入" });
    const piped = expectStableView(pipe.probe);
    expect(JSON.parse(piped.stateKey)).toEqual(["view", ["detail|明细\\|收入"], "账单汇总"]);
    const twoDims = expectStableView(twoGroupPage(["primary", "secondary"]).probe);
    expect(JSON.parse(twoDims.stateKey)).toEqual(["view", ["detail|明细|收入"], "账单汇总"]);
    expect(piped.stateKey).not.toBe(twoDims.stateKey);

    const at = billingPage({
      buttons: ["收入@Home", "支出"],
      heading: "收入@Home",
      panelAttrs: {},
    });
    const atSign = expectStableView(at.probe);
    expect(JSON.parse(atSign.stateKey)).toEqual(["view", ["收入\\@Home@section3"], "账单汇总"]);
    expect(atSign.stateLabel).toBe("账单汇总 / 收入@Home");
  });

  it("scans the document for switch buttons once per sample however many panels it holds", () => {
    const scans: number[] = [];
    for (const panelCount of [1, 6]) {
      const probe = createProbeEnv({ width: 800, height: 600 });
      probe.main.appendChild(
        new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
      );
      const group = probe.main.appendChild(
        new FakeEl("div", { left: 0, top: 40, width: 400, height: 24 }),
      );
      for (const [index, text] of ["收入", "支出"].entries()) {
        group.appendChild(
          new FakeEl("button", { left: index * 70, top: 40, width: 60, height: 24, text }),
        );
      }
      for (let index = 0; index < panelCount; index++) {
        const panel = probe.main.appendChild(
          new FakeEl(
            "section",
            { left: 0, top: 80, width: 500, height: 40 },
            { id: `pane-${index}` },
          ),
        );
        panel.appendChild(
          new FakeEl("h3", { left: 0, top: 80, width: 200, height: 24, text: "收入" }),
        );
      }
      const selector =
        'button, [role="button"], [role="tab"], a, li, [aria-current="page"], [aria-current="true"]';
      const before = probe.queryCount(selector);
      probe.requestState();
      scans.push(probe.queryCount(selector) - before);
    }
    expect(scans).toEqual([1, 1]);
  });
  const hideButtons = (buttons: ReadonlyArray<FakeEl>, hidden: boolean) => {
    for (const button of buttons) button.hidden = hidden;
  };

  it("keeps a confirmed panel identity while its switch buttons are hidden and after they return", () => {
    const page = billingPage();
    const income = expectStableView(page.probe);
    expect(JSON.parse(income.stateKey)).toEqual(["view", ["detail|收入"], "账单汇总"]);

    hideButtons(page.buttons, true);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));

    hideButtons(page.buttons, false);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  it("stops reusing a confirmed identity once a candidate name no longer matches", () => {
    const page = billingPage();
    const income = expectStableView(page.probe);
    hideButtons(page.buttons, true);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));

    page.title.textContent = "合计";
    const unmatched = expectStableView(page.probe);
    expect(JSON.parse(unmatched.stateKey)).toEqual(["view", ["detail"], "账单汇总"]);
    expect(unmatched.stateLabel).toBe("账单汇总");

    page.title.textContent = "收入";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  it("never reuses an identity for a panel that was never confirmed", () => {
    const page = billingPage({
      buttons: ["导出", "打印"],
      heading: "导出记录",
      panelAttrs: { id: "history" },
    });
    const before = expectStableView(page.probe);
    expect(JSON.parse(before.stateKey)).toEqual(["view", ["history"], "账单汇总"]);

    hideButtons(page.buttons, true);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(before));
    page.title.textContent = "导出完成";
    const renamed = expectStableView(page.probe);
    expect(JSON.parse(renamed.stateKey)).toEqual(["view", ["history"], "账单汇总"]);
    hideButtons(page.buttons, false);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(renamed));
  });

  it("reuses each confirmed state of one slot on its own while the switch group is hidden", () => {
    const page = billingPage();
    const income = expectStableView(page.probe);
    page.title.textContent = "支出";
    const expense = expectStableView(page.probe);
    expect(expense.stateKey).not.toBe(income.stateKey);

    hideButtons(page.buttons, true);
    page.title.textContent = "收入";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
    page.title.textContent = "支出";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(expense));
    page.title.textContent = "收入";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  it("keeps a learned identity while its switch group is hidden without promoting the unlearned state", () => {
    const page = behaviorPage();
    const start = expectStableView(page.probe);
    page.probe.clickElement(page.buttons[1]!);
    page.title.textContent = "负债明细";
    const liability = expectStableView(page.probe);

    hideButtons(page.buttons, true);
    page.title.textContent = "资产明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
    page.title.textContent = "负债明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(liability));
  });

  it("reuses only the dimension whose switch group is hidden on a two-dimension panel", () => {
    const page = twoGroupPage(["primary", "secondary"]);
    const income = expectStableView(page.probe);
    expect(JSON.parse(income.stateKey)).toEqual(["view", ["detail|明细|收入"], "账单汇总"]);

    hideButtons(page.secondary, true);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));

    hideButtons(page.secondary, false);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  function switchPage(build: (main: FakeEl) => { buttons: FakeEl[]; title: FakeEl }): {
    probe: Probe;
    buttons: FakeEl[];
    title: FakeEl;
  } {
    const probe = createProbeEnv({ width: 800, height: 600 });
    probe.main.appendChild(
      new FakeEl("h1", { left: 0, top: 0, width: 300, height: 28, text: "账单汇总" }),
    );
    return { probe, ...build(probe.main) };
  }

  const buttonRow = (parent: FakeEl, names: string[], top: number) =>
    names.map((text, index) =>
      parent.appendChild(
        new FakeEl("button", { left: index * 70, top, width: 60, height: 24, text }),
      ),
    );

  const clickSwitch = (probe: Probe, button: FakeEl, title: FakeEl, text: string) => {
    probe.clickElement(button);
    title.textContent = text;
  };

  it.each([
    { count: 6, wrapped: false },
    { count: 25, wrapped: false },
    { count: 25, wrapped: true },
  ])("keeps tabs after $count pressed toolbar buttons (wrapped=$wrapped)", ({ count, wrapped }) => {
    const probe = createProbeEnv({ width: 2000 });
    const toolbar = probe.main.appendChild(
      new FakeEl("div", { width: 2000, height: 30 }, { role: "toolbar" }),
    );
    for (let index = 0; index < count; index++) {
      const bounds = { left: index * 70, top: 0, width: 60, height: 24 };
      const parent = wrapped ? toolbar.appendChild(new FakeEl("span", bounds)) : toolbar;
      parent.appendChild(
        new FakeEl("button", { ...bounds, text: `工具开关${index}` }, { "aria-pressed": "true" }),
      );
    }
    const tabs = buttonRow(
      probe.main.appendChild(new FakeEl("div", { width: 500, height: 30 }, { role: "tablist" })),
      ["列表", "图表"],
      40,
    );
    probe.main.appendChild(
      new FakeEl("section", { width: 500, height: 100 }, { role: "tabpanel", id: "detail" }),
    );
    const select = (selected: number) => {
      tabs.forEach((tab, index) => {
        tab.attrs.role = "tab";
        tab.attrs["aria-selected"] = String(index === selected);
      });
      return expectStableView(probe);
    };
    const list = select(0);
    const chart = select(1);
    expect(list.stateKey).not.toBe(chart.stateKey);
    expect(list.stateLabel).toContain("列表");
    expect(list.stateLabel).not.toContain("图表");
    expect(chart.stateLabel).toContain("图表");
    expect(chart.stateLabel).not.toContain("列表");
  });

  it.each([
    { attribute: "aria-pressed", on: "true", off: "false", wrapped: false },
    { attribute: "data-state", on: "active", off: "inactive", wrapped: false },
    { attribute: "aria-pressed", on: "true", off: "false", wrapped: true },
    { attribute: "data-state", on: "active", off: "inactive", wrapped: true },
    { attribute: "aria-pressed", on: "true", off: null, wrapped: false },
    { attribute: "data-state", on: "active", off: null, wrapped: false },
    { attribute: "aria-pressed", on: "true", off: null, wrapped: true },
    { attribute: "data-state", on: "active", off: null, wrapped: true },
  ])(
    "isolates nested $attribute choices from unrelated tools (off=$off, wrapped=$wrapped)",
    ({ attribute, on, off, wrapped }) => {
      const probe = createProbeEnv({ width: 2000 });
      probe.main.appendChild(
        new FakeEl(
          "button",
          { width: 100, height: 24, text: "国内" },
          { role: "tab", "aria-selected": "true" },
        ),
      );
      const toolbar = probe.main.appendChild(
        new FakeEl("div", { width: 2000, height: 30 }, { role: "toolbar" }),
      );
      const tools = buttonRow(
        toolbar,
        Array.from({ length: 25 }, (_, index) => `工具开关${index}`),
        30,
      );
      for (const button of tools) button.attrs["aria-pressed"] = "true";
      const group = probe.main.appendChild(
        new FakeEl("div", { width: 400, height: 30 }, { role: "group" }),
      );
      const toggle = group.appendChild(
        new FakeEl("button", { text: "显示单价" }, { [attribute]: on }),
      );
      const local = group.appendChild(new FakeEl("div", { width: 400, height: 30 }));
      const segments = ["列表", "图表"].map((text, index) => {
        const bounds = { left: index * 70, top: 60, width: 60, height: 24 };
        const parent = wrapped ? local.appendChild(new FakeEl("span", bounds)) : local;
        return parent.appendChild(new FakeEl("button", { ...bounds, text }));
      });
      const select = (selected: number) => {
        segments.forEach((button, index) => {
          const state = index === selected ? on : off;
          if (state === null) delete button.attrs[attribute];
          else button.attrs[attribute] = state;
        });
      };
      select(0);
      const list = expectStableView(probe);
      delete toggle.attrs[attribute];
      tools[0]!.attrs["aria-pressed"] = "false";
      expect(viewOf(expectStableView(probe))).toEqual(viewOf(list));
      select(1);
      const chart = expectStableView(probe);
      expect(chart.stateKey).not.toBe(list.stateKey);
      expect(list.stateLabel).toBe("国内 / 列表");
      expect(chart.stateLabel).toBe("国内 / 图表");
      select(0);
      expect(viewOf(expectStableView(probe))).toEqual(viewOf(list));
    },
  );

  it("ignores a marked action when the only other control is disabled", () => {
    const probe = createProbeEnv();
    probe.main.appendChild(new FakeEl("h1", { text: "订单" }));
    const group = probe.main.appendChild(new FakeEl("div", {}));
    const action = group.appendChild(new FakeEl("button", { text: "保存" }));
    group.appendChild(new FakeEl("button", { text: "导出" }, { disabled: "" }));
    const initial = expectStableView(probe);
    action.attrs["aria-pressed"] = "true";
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(initial));
  });

  it.each(["active", "on"])("keys a fixed panel by its mutually exclusive .%s switch", (marker) => {
    const probe = createProbeEnv();
    const tools = probe.main.appendChild(new FakeEl("div", {}, { role: "toolbar" }));
    tools.appendChild(new FakeEl("button", { text: "刷新" }, {}, [marker]));
    tools.appendChild(new FakeEl("button", { text: "导出" }));
    const panel = probe.main.appendChild(
      new FakeEl("section", {}, { role: "tabpanel", id: "detail" }),
    );
    panel.appendChild(new FakeEl("h2", { text: "订单明细" }));
    const action = panel.appendChild(
      new FakeEl("button", { text: "保存" }, { id: "save" }, [marker]),
    );
    const mode = probe.main.appendChild(new FakeEl("div", {}, { id: "mode" }));
    const [list, chart] = buttonRow(mode, ["列表", "图表"], 40);
    list!.classes.add(marker);
    const first = expectStableView(probe);
    action.classes.delete(marker);
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(first));

    list!.classes.delete(marker);
    chart!.classes.add(marker);
    const second = expectStableView(probe);
    expect(second.stateKey).not.toBe(first.stateKey);
    expect(first.stateLabel).toContain("列表");
    expect(second.stateLabel).toContain("图表");

    chart!.classes.delete(marker);
    list!.classes.add(marker);
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(first));
  });

  it("keeps a moved group's view stable and distinguishes swapping two groups' choices", () => {
    const probe = createProbeEnv();
    probe.main.appendChild(new FakeEl("h1", { text: "订单" }));
    const from = probe.main.appendChild(new FakeEl("div", {}, { id: "from", role: "tablist" }));
    const to = probe.main.appendChild(new FakeEl("div", {}, { id: "to", role: "tablist" }));
    const panel = probe.main.appendChild(
      new FakeEl("section", {}, { role: "tabpanel", id: "detail" }),
    );
    for (const group of [from, to]) {
      for (const button of buttonRow(group, ["上海", "北京"], 40)) button.attrs.role = "tab";
    }
    const select = (group: FakeEl, selected: number) =>
      group.children.forEach((button, index) => {
        button.attrs["aria-selected"] = String(index === selected);
      });
    select(from, 0);
    select(to, 1);
    const first = expectStableView(probe);

    probe.main.children.splice(probe.main.children.indexOf(from), 1);
    panel.appendChild(from);
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(first));

    select(from, 1);
    select(to, 0);
    const reversed = expectStableView(probe);
    expect(reversed.stateKey).not.toBe(first.stateKey);
    expect(first.stateLabel).toBe("订单 / 上海 / 北京");
    expect(reversed.stateLabel).toBe("订单 / 北京 / 上海");

    panel.children.splice(panel.children.indexOf(from), 1);
    probe.main.children.splice(probe.main.children.indexOf(to), 0, from);
    from.parentElement = probe.main;
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(reversed));
    select(from, 0);
    select(to, 1);
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(first));
  });

  it("learns a panel heading that updates within the confirmation window", () => {
    const switchFlow = (delayed: boolean) => {
      const probe = createProbeEnv();
      probe.main.appendChild(new FakeEl("h1", { width: 300, height: 28, text: "订单" }));
      const panel = probe.main.appendChild(
        new FakeEl(
          "section",
          { width: 500, height: 150 },
          { role: "tabpanel", id: "detail", "aria-label": "账目" },
        ),
      );
      const buttons = buttonRow(
        panel.appendChild(new FakeEl("div", { width: 400, height: 30 })),
        ["收入", "支出"],
        40,
      );
      const title = panel.appendChild(
        new FakeEl("h3", { width: 300, height: 28, text: "收入明细" }),
      );
      const initial = expectStableView(probe);
      if (delayed) {
        probe.clickElement(buttons[1]!);
        probe.runNextTimer();
        probe.requestState();
        title.textContent = "支出明细";
        probe.triggerMutation();
        probe.runNextTimer(); // The click window closes before the queued mutation report.
        expect(probe.getLastHostState()?.stateLabel).toContain("支出明细");
      } else clickSwitch(probe, buttons[1]!, title, "支出明细");
      return { initial, final: expectStableView(probe) };
    };
    const delayed = switchFlow(true);
    expect(delayed.final.stateKey).toBe(switchFlow(false).final.stateKey);
    expect(delayed.final.stateKey).not.toBe(delayed.initial.stateKey);
  });

  it.each(["detail", ""])(
    "keeps panel keys and labels stable across count refreshes (id=%j)",
    (id) => {
      const probe = createProbeEnv();
      const panel = probe.main.appendChild(
        new FakeEl("section", { width: 500, height: 150 }, { role: "tabpanel", id }),
      );
      const title = panel.appendChild(
        new FakeEl("h2", { width: 300, height: 28, text: "待处理 (3)" }),
      );
      const initial = expectStableView(probe);
      title.textContent = "待处理 (4)";
      expect(viewOf(expectStableView(probe))).toEqual(viewOf(initial));
    },
  );

  it("shows readable hashes alongside composite headings", () => {
    const probe = createProbeEnv({ hash: "#Sales" });
    const title = probe.main.appendChild(
      new FakeEl("h1", { width: 300, height: 28, text: "Sales & Returns" }),
    );
    for (const name of ["Sales", "Returns"]) {
      probe.main.appendChild(
        new FakeEl("section", { width: 300, height: 60 }, { role: "tabpanel", "aria-label": name }),
      );
    }
    expect(expectStableView(probe).stateLabel).toMatch(/#Sales$/);
    probe.locationStub.hash = "#Returns";
    expect(expectStableView(probe).stateLabel).toMatch(/#Returns$/);
    title.textContent = "国内海外";
    probe.locationStub.hash = "#%E5%9B%BD%E5%86%85";
    const label = expectStableView(probe).stateLabel;
    expect(label).toContain("#国内");
    expect(label).not.toContain("%E5");
  });

  it.each(["customer-1234567890", "客户😀".repeat(80)])(
    "keeps the readable route suffix and the complete route identity",
    (customer) => {
      const route = (view: string) => `#/workspace/${encodeURIComponent(customer)}/orders/${view}`;
      const probe = createProbeEnv({ hash: route("列表") });
      probe.main.appendChild(new FakeEl("h1", { text: "订单" }));
      const list = expectStableView(probe);
      probe.locationStub.hash = route("图表");
      const chart = expectStableView(probe);
      expect(chart.stateKey).not.toBe(list.stateKey);
      expect(list.stateLabel).toContain("/orders/列表");
      expect(chart.stateLabel).toContain("/orders/图表");
      for (const view of [list, chart]) {
        expect(view.stateLabel).not.toContain("%E");
        expect(view.stateLabel.length).toBeLessThanOrEqual(150);
        expect(view.stateKey.length).toBeLessThanOrEqual(400);
        expect(view.hash.length).toBeLessThanOrEqual(200);
      }
      probe.locationStub.hash = route("列表");
      expect(viewOf(expectStableView(probe))).toEqual(viewOf(list));
    },
  );

  it.each([
    {
      name: "long tab names",
      context: [],
      choices: ["North America Enterprise Revenue", "North America Enterprise Costs"],
      hash: "",
    },
    {
      name: "repeated active dimensions",
      context: ["全部", "已完成"],
      choices: ["全部", "已完成"],
      hash: "",
    },
    {
      name: "last dimension before a hash",
      context: [
        "Business account summary",
        "International operations",
        "Quarterly revenue report",
        "Commercial sales account",
      ],
      choices: ["收入", "支出"],
      hash: "#billing",
    },
  ])("distinguishes $name in keys and labels", ({ context, choices, hash }) => {
    const probe = createProbeEnv({ width: 800, height: 600, hash });
    probe.main.appendChild(new FakeEl("h1", { width: 300, height: 28, text: "账单汇总" }));
    const groups = [...context.map((text) => [text, "其他"]), choices].map((names, index) => {
      const buttons = buttonRow(
        probe.main.appendChild(new FakeEl("div", { width: 400, height: 24 })),
        names,
        40 + index * 30,
      );
      buttons.forEach((button, position) => {
        button.attrs.role = "tab";
        button.attrs["aria-selected"] = String(position === 0);
      });
      return buttons;
    });
    for (const [index, choice] of choices.entries()) {
      groups.at(-1)!.forEach((button, position) => {
        button.attrs["aria-selected"] = String(position === index);
      });
      const state = expectStableView(probe);
      expect(JSON.parse(state.stateKey)[2]).toEqual(
        [...context, choice].map((text, index) => [`/main0/div${index + 1}`, text]),
      );
      expect(state.stateLabel).toBe(
        ["账单汇总", ...context, choice].join(" / ") + (hash ? " " + hash : ""),
      );
    }
  });

  it("keeps a learned behavioral identity through a count refresh of the heading", () => {
    const page = behaviorPage(["收入", "支出"]);
    page.title.textContent = "收入明细";
    const start = expectStableView(page.probe);
    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出明细");
    const expense = expectStableView(page.probe);
    expect(JSON.parse(expense.stateKey)).toEqual(["view", ["report|支出明细"], "账单汇总"]);

    page.title.textContent = "支出明细 (12 笔)";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(expense));

    page.title.textContent = "收入明细 (3 笔)";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("learns a second switch group on a panel that already has a static dimension", () => {
    const page = switchPage((main) => {
      buttonRow(
        main.appendChild(new FakeEl("div", { width: 400, height: 24 }, { id: "primary" })),
        ["明细", "概览"],
        40,
      );
      const buttons = buttonRow(
        main.appendChild(new FakeEl("div", { width: 400, height: 24 }, { id: "secondary" })),
        ["收入", "支出"],
        70,
      );
      const panel = main.appendChild(
        new FakeEl(
          "section",
          { top: 110, width: 500, height: 200 },
          { id: "detail", "aria-label": "明细" },
        ),
      );
      const title = panel.appendChild(
        new FakeEl("h3", { top: 110, width: 200, height: 24, text: "收入统计" }),
      );
      return { buttons, title };
    });
    const start = expectStableView(page.probe);
    expect(viewOf(start)).toEqual(['["view",["detail|明细"],"账单汇总"]', "账单汇总 / 明细", ""]);

    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出统计");
    const expense = expectStableView(page.probe);
    expect(viewOf(expense)).toEqual([
      '["view",["detail|明细|支出统计"],"账单汇总"]',
      "账单汇总 / 明细 / 支出统计",
      "",
    ]);

    clickSwitch(page.probe, page.buttons[0]!, page.title, "收入统计");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("lets the active candidate of one switch group win alone across repeated visits", () => {
    const page = billingPage({ panelAttrs: { id: "detail", "aria-label": "支出" } });
    const press = (income: boolean) => {
      page.buttons[0]!.attrs["aria-pressed"] = String(income);
      page.buttons[1]!.attrs["aria-pressed"] = String(!income);
    };
    press(true);
    const income = expectStableView(page.probe);
    expect(viewOf(income)).toEqual([
      '["nav","",[["/main0","收入"]],["detail|收入"]]',
      "账单汇总 / 收入",
      "",
    ]);

    press(false);
    const expense = expectStableView(page.probe);
    expect(viewOf(expense)).toEqual([
      '["nav","",[["/main0","支出"]],["detail|支出"]]',
      "账单汇总 / 支出",
      "",
    ]);

    press(true);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  it("drops a learned identity once its switch group changes meaning", () => {
    const page = behaviorPage(["收入", "支出"]);
    page.title.textContent = "收入明细";
    const start = expectStableView(page.probe);
    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出明细");
    expect(JSON.parse(expectStableView(page.probe).stateKey)).toEqual([
      "view",
      ["report|支出明细"],
      "账单汇总",
    ]);

    page.buttons[0]!.textContent = "日";
    page.buttons[1]!.textContent = "月";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  const localSwitchPage = (names: string[]) =>
    switchPage((main) => {
      const panel = main.appendChild(
        new FakeEl(
          "section",
          { top: 80, width: 500, height: 200 },
          { id: "detail", role: "tabpanel" },
        ),
      );
      const buttons = buttonRow(
        panel.appendChild(new FakeEl("div", { width: 400, height: 24 })),
        names,
        80,
      );
      const title = panel.appendChild(
        new FakeEl("h3", { top: 110, width: 200, height: 24, text: names[0]! }),
      );
      return { buttons, title };
    });
  it("preserves qualified local views across a round trip", () => {
    const names = ["订单（国内）", "订单（海外）", "订单（待定）"];
    const page = localSwitchPage(names);
    const start = expectStableView(page.probe);
    for (const index of [1, 2, 0]) {
      clickSwitch(page.probe, page.buttons[index]!, page.title, names[index]!);
      const state = expectStableView(page.probe);
      expect(state.stateLabel).toBe(`账单汇总 / ${names[index]}`);
      if (index === 0) expect(viewOf(state)).toEqual(viewOf(start));
      else expect(JSON.parse(state.stateKey)[3]).toEqual([`detail|${names[index]}`]);
    }
  });

  it("learns a cleared badge and survives hidden count refreshes", () => {
    const page = localSwitchPage(["收件箱", "未读 (3)"]);
    clickSwitch(page.probe, page.buttons[1]!, page.title, "未读 (3)");
    page.buttons[1]!.textContent = "未读";
    const unread = expectStableView(page.probe);
    expect(JSON.parse(unread.stateKey)[3]).toEqual(["detail|未读"]);
    for (const button of page.buttons) button.hidden = true;
    page.title.textContent = "未读 (12)";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(unread));
  });

  it("uses full local names when two buttons share a count core", () => {
    const page = localSwitchPage(["方案 (1)", "方案 (2)"]);
    const start = expectStableView(page.probe);
    clickSwitch(page.probe, page.buttons[1]!, page.title, "方案 (2)");
    expect(JSON.parse(expectStableView(page.probe).stateKey)[3]).toEqual(["detail|方案 (2)"]);
    clickSwitch(page.probe, page.buttons[0]!, page.title, "方案 (1)");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("keeps an explicit panel label stable during action feedback", () => {
    const page = localSwitchPage(["导出", "取消"]);
    const start = expectStableView(page.probe);
    clickSwitch(page.probe, page.buttons[0]!, page.title, "导出中");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("names a switch group inside its own panel only once a click proves it switches", () => {
    const page = localSwitchPage(["收入", "支出"]);
    const income = expectStableView(page.probe);
    expect(viewOf(income)).toEqual(['["nav","",[],["detail"]]', "账单汇总 / 收入", ""]);

    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出");
    const expense = expectStableView(page.probe);
    expect(viewOf(expense)).toEqual(['["nav","",[],["detail|支出"]]', "账单汇总 / 支出", ""]);

    clickSwitch(page.probe, page.buttons[0]!, page.title, "收入");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  it("keeps an active control as its own label part when the page title contains it", () => {
    const page = switchPage((main) => {
      const buttons = buttonRow(
        main.appendChild(new FakeEl("div", { width: 400, height: 24 })),
        ["收入", "支出"],
        40,
      );
      main.children[0]!.textContent = "收入与支出";
      const title = main.appendChild(
        new FakeEl("section", { top: 80, width: 500, height: 200 }, { id: "detail", text: "表格" }),
      );
      return { buttons, title };
    });
    const press = (income: boolean) => {
      page.buttons[0]!.attrs["aria-pressed"] = String(income);
      page.buttons[1]!.attrs["aria-pressed"] = String(!income);
    };
    press(true);
    expect(expectStableView(page.probe).stateLabel).toBe("收入与支出 / 收入");
    press(false);
    expect(expectStableView(page.probe).stateLabel).toBe("收入与支出 / 支出");
  });

  it("ranks a heading above an aria-labelledby that points at other text", () => {
    const page = switchPage((main) => {
      const buttons = buttonRow(
        main.appendChild(new FakeEl("div", { width: 400, height: 24 })),
        ["收入", "支出"],
        40,
      );
      const panel = main.appendChild(
        new FakeEl(
          "section",
          { top: 80, width: 500, height: 200 },
          { id: "detail", "aria-labelledby": "label" },
        ),
      );
      panel.appendChild(
        new FakeEl("span", { top: 80, width: 60, height: 20, text: "收入" }, { id: "label" }),
      );
      const title = panel.appendChild(
        new FakeEl("h3", { top: 110, width: 200, height: 24, text: "收入" }),
      );
      return { buttons, title };
    });
    const income = expectStableView(page.probe);
    expect(viewOf(income)).toEqual(['["view",["detail|收入"],"账单汇总"]', "账单汇总 / 收入", ""]);

    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出");
    const expense = expectStableView(page.probe);
    expect(viewOf(expense)).toEqual(['["view",["detail|支出"],"账单汇总"]', "账单汇总 / 支出", ""]);
  });

  it("normalizes a count inside an active control name", () => {
    const page = billingPage({ panelAttrs: { id: "detail", "aria-label": "明细" } });
    page.buttons[0]!.attrs["aria-pressed"] = "true";
    page.buttons[1]!.attrs["aria-pressed"] = "false";
    const income = expectStableView(page.probe);
    page.buttons[0]!.textContent = "收入 (12)";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });

  it("forgets a pending click when the next trusted click is not a switch", () => {
    const page = behaviorPage(["收入", "支出"]);
    page.title.textContent = "收入明细";
    const start = expectStableView(page.probe);
    const lone = page.probe.main
      .appendChild(new FakeEl("div", { left: 0, top: 320, width: 400, height: 28 }))
      .appendChild(
        new FakeEl("button", { left: 0, top: 320, width: 80, height: 28, text: "导出" }),
      );
    page.probe.clickElement(page.buttons[1]!);
    page.probe.clickElement(lone);
    page.title.textContent = "支出明细";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });
  it("normalizes a count inside an active navigation link", () => {
    const probe = createProbeEnv({ width: 800, height: 600 });
    const nav = probe.body.appendChild(new FakeEl("nav", { width: 800, height: 40 }));
    const inbox = nav.appendChild(
      new FakeEl(
        "a",
        { left: 0, top: 0, width: 100, height: 24, text: "收件箱 (3)" },
        { "aria-current": "page" },
      ),
    );
    nav.appendChild(new FakeEl("a", { left: 110, top: 0, width: 60, height: 24, text: "其他" }));
    const before = expectStableView(probe);
    expect(before.stateLabel).toBe("收件箱");
    inbox.textContent = "收件箱 (4)";
    expect(viewOf(expectStableView(probe))).toEqual(viewOf(before));
  });

  it("does not bring back a losing dimension when its live switch group moves in the tree", () => {
    const page = billingPage({ panelAttrs: { id: "detail", "aria-label": "支出" } });
    const press = (income: boolean) => {
      page.buttons[0]!.attrs["aria-pressed"] = String(income);
      page.buttons[1]!.attrs["aria-pressed"] = String(!income);
    };
    const group = page.buttons[0]!.parentElement!;
    const path = () => page.probe.main.children.indexOf(group);
    press(true);
    const income = expectStableView(page.probe);
    press(false);
    const expense = expectStableView(page.probe);
    expect(viewOf(expense)).toEqual([
      '["nav","",[["/main0","支出"]],["detail|支出"]]',
      "账单汇总 / 支出",
      "",
    ]);

    const banner = new FakeEl("div", { left: 0, top: 0, width: 800, height: 30, text: "公告" });
    page.probe.main.children.splice(path(), 0, banner);
    banner.parentElement = page.probe.main;
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(expense));

    press(true);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(income));
  });
  it("keeps a learned identity when leaving and re-entering a view whose title carries a count", () => {
    const page = behaviorPage(["收入", "支出"]);
    page.title.textContent = "收入明细";
    const start = expectStableView(page.probe);
    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出明细");
    const expense = expectStableView(page.probe);

    page.title.textContent = "支出明细 (12 笔)";
    clickSwitch(page.probe, page.buttons[0]!, page.title, "收入明细");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));

    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出明细 (12 笔)");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(expense));

    page.title.textContent = "支出明细 (13 笔)";
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(expense));
  });

  it("keeps a learned identity when its switch group moves to another container", () => {
    const page = behaviorPage(["收入", "支出"]);
    page.title.textContent = "收入明细";
    const start = expectStableView(page.probe);
    clickSwitch(page.probe, page.buttons[1]!, page.title, "支出明细");
    const expense = expectStableView(page.probe);

    const header = new FakeEl("header", { left: 0, top: 40, width: 400, height: 24 });
    for (const button of page.buttons) {
      page.probe.main.children.splice(page.probe.main.children.indexOf(button), 1);
      header.appendChild(button);
    }
    page.probe.main.appendChild(header);
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(expense));

    clickSwitch(page.probe, page.buttons[0]!, page.title, "收入明细");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(start));
  });

  it("keeps an active control exact when the page title shows the same name", () => {
    const page = switchPage((main) => {
      const buttons = buttonRow(
        main.appendChild(new FakeEl("div", { width: 400, height: 24 })),
        ["收入", "支出"],
        40,
      );
      const title = main.appendChild(
        new FakeEl(
          "section",
          { top: 80, width: 500, height: 200 },
          { id: "detail", role: "tabpanel", "aria-label": "收入与支出", text: "操作" },
        ),
      );
      return { buttons, title };
    });
    const press = (income: boolean) => {
      page.buttons[0]!.attrs["aria-pressed"] = String(income);
      page.buttons[1]!.attrs["aria-pressed"] = String(!income);
      page.probe.main.children[0]!.textContent = income ? "收入" : "支出";
    };
    press(true);
    expect(expectStableView(page.probe).stateLabel).toBe("收入 / 收入与支出");
    press(false);
    expect(expectStableView(page.probe).stateLabel).toBe("支出 / 收入与支出");
  });

  it("keeps bracketed business qualifiers apart in active control names", () => {
    const page = billingPage({ buttons: ["订单（国内）", "订单（海外）"] });
    page.buttons[0]!.attrs["aria-pressed"] = "true";
    page.buttons[1]!.attrs["aria-pressed"] = "false";
    const domestic = expectStableView(page.probe);
    expect(viewOf(domestic)).toEqual([
      '["nav","",[["/main0","订单（国内）"]],["detail"]]',
      "账单汇总 / 订单（国内）",
      "",
    ]);

    page.buttons[0]!.attrs["aria-pressed"] = "false";
    page.buttons[1]!.attrs["aria-pressed"] = "true";
    const overseas = expectStableView(page.probe);
    expect(viewOf(overseas)).toEqual([
      '["nav","",[["/main0","订单（海外）"]],["detail"]]',
      "账单汇总 / 订单（海外）",
      "",
    ]);
  });

  it("does not treat the action buttons of a panel as a switch", () => {
    const page = switchPage((main) => {
      const panel = main.appendChild(
        new FakeEl("section", { top: 80, width: 500, height: 200 }, { id: "detail" }),
      );
      const title = panel.appendChild(
        new FakeEl("h3", { top: 80, width: 200, height: 24, text: "导出" }),
      );
      const buttons = buttonRow(
        panel.appendChild(new FakeEl("div", { width: 400, height: 24 })),
        ["导出", "取消"],
        110,
      );
      return { buttons, title };
    });
    const before = expectStableView(page.probe);
    expect(JSON.parse(before.stateKey)).toEqual(["view", ["detail"], "账单汇总"]);

    clickSwitch(page.probe, page.buttons[0]!, page.title, "导出中");
    expect(viewOf(expectStableView(page.probe))).toEqual(viewOf(before));
  });
});
