import { describe, expect, it } from "vite-plus/test";

import en from "../copy/en.json";
import zh from "../copy/zh.json";
import type { PrototypeGroup } from "../core/prototypes";
import {
  prototypeAdoptMessage,
  prototypeFeedbackMessage,
  readPrototypeDirective,
  withPrototypeDirective,
} from "./prototypeMessages";

const group: PrototypeGroup = {
  id: "run-1:Settings nav",
  topic: "Settings nav",
  variants: [
    {
      id: "a",
      key: "A",
      name: "Sidebar nav",
      htmlRender: {
        attachmentId: "a-html",
        title: "[Prototype:A] Settings nav: Sidebar nav",
        height: 600,
      },
    },
    {
      id: "b",
      key: "B",
      name: "Top tabs",
      htmlRender: {
        attachmentId: "b-html",
        title: "[Prototype:B] Settings nav: Top tabs",
        height: 600,
      },
    },
  ],
};

const annotation = (id: number, variantId: string) => ({
  id,
  groupId: group.id,
  variantId,
  viewport: "desktop" as const,
  kind: "replace" as const,
  shape: "box" as const,
  box: { x: 2.4, y: 4, w: 24.6, h: 86 },
  pin: { x: 27, y: 4 },
  text: "Merge the two groups {here}.",
});

describe("prototype messages", () => {
  it("name the chosen variant and leave a lone prototype unlettered", () => {
    expect(prototypeAdoptMessage(en, group, "b")).toBe(
      "[Prototype decision · Settings nav]\nThe user approved variant B (Top tabs). Build the real feature code with this structure and layout.",
    );
    const single: PrototypeGroup = { ...group, topic: "", variants: [group.variants[1]!] };
    expect(prototypeAdoptMessage(en, single, "b")).toBe(
      "[Prototype decision · Prototype]\nThe user approved this prototype. Build the real feature code with its structure and layout.",
    );
    expect(prototypeAdoptMessage(en, group, "missing")).toBe("");
  });

  it("list each mark with its variant, kind, viewport and page region", () => {
    const message = prototypeFeedbackMessage(en, group, [annotation(1, "b"), annotation(2, "a")]);
    expect(message.split("\n")).toEqual([
      "[Prototype feedback · Settings nav]",
      "Revise the prototype from these notes and publish the next round; do not edit feature code yet:",
      "",
      "1. [Variant B (Top tabs) · Replace · Desktop viewport]",
      "   - Region: x 2% to 27%, y 4% to 90%",
      "   - Note: Merge the two groups {here}.",
      "",
      "2. [Variant A (Sidebar nav) · Replace · Desktop viewport]",
      "   - Region: x 2% to 27%, y 4% to 90%",
      "   - Note: Merge the two groups {here}.",
    ]);
  });

  it("describe each note's view state, target element and pixel region without mixing notes", () => {
    const context = (
      stateLabel: string,
      selector: string,
      targetText: string,
      pageHeight: number,
    ) => ({
      stateKey: JSON.stringify(["", [stateLabel], stateLabel, ""]),
      stateLabel,
      pageWidth: 728,
      pageHeight,
      selector,
      tag: "table",
      sectionTitle: "板块表现",
      targetText,
    });
    const notes = [
      {
        ...annotation(1, "a"),
        context: context("题材轮动", "#panel-rotation > section > table", "非银金融 +3.2%", 900),
      },
      {
        ...annotation(2, "b"),
        context: context("资金风格", "#panel-capital > section > table", "沪股通 +12.3亿", 1200),
      },
    ];
    const [head, first, second, ...rest] = prototypeFeedbackMessage(en, group, notes).split("\n\n");

    expect(head).toBe(
      [
        "[Prototype feedback · Settings nav]",
        "Revise the prototype from these notes and publish the next round; do not edit feature code yet:",
        en.protoMsgGuide,
      ].join("\n"),
    );
    expect(first).toBe(
      [
        "1. [Variant A (Sidebar nav) · Replace · Desktop viewport]",
        "   - View state: 题材轮动",
        "   - Region: x 17px to 197px, y 36px to 810px on a 728×900px page (x 2% to 27%, y 4% to 90%)",
        "   - Target element: table (selector: #panel-rotation > section > table) | section: 板块表现 | text: 非银金融 +3.2%",
        "   - Note: Merge the two groups {here}.",
      ].join("\n"),
    );
    expect(second).toBe(
      [
        "2. [Variant B (Top tabs) · Replace · Desktop viewport]",
        "   - View state: 资金风格",
        "   - Region: x 17px to 197px, y 48px to 1080px on a 728×1200px page (x 2% to 27%, y 4% to 90%)",
        "   - Target element: table (selector: #panel-capital > section > table) | section: 板块表现 | text: 沪股通 +12.3亿",
        "   - Note: Merge the two groups {here}.",
      ].join("\n"),
    );
    expect(rest).toEqual([]);
    expect(first).not.toContain("资金风格");
    expect(second).not.toContain("题材轮动");
    expect(first).not.toContain("沪股通");
    expect(second).not.toContain("非银金融");
  });

  it("report pixels and the page size from the mark's base size after the inspect reply saw a taller page", () => {
    const context = {
      stateKey: '["nav","",["账单"]]',
      stateLabel: "账单",
      pageWidth: 728,
      pageHeight: 1000,
      selector: "#btn-top",
      tag: "button",
      targetText: "上方按钮",
    };
    const baseSize = { width: 728, height: 500 };
    const pinned = {
      ...annotation(1, "a"),
      shape: "point" as const,
      box: { x: 43, y: 35.5, w: 14, h: 9 },
      pin: { x: 50, y: 40 },
      baseSize,
      context,
    };
    const boxed = {
      ...annotation(2, "b"),
      box: { x: 20, y: 34, w: 40, h: 12 },
      pin: { x: 60, y: 34 },
      baseSize,
      context,
    };
    const message = prototypeFeedbackMessage(en, group, [pinned, boxed]);
    expect(message).toContain("x 364px, y 200px on a 728×500px page (x 50%, y 40%)");
    expect(message).toContain(
      "x 146px to 437px, y 170px to 230px on a 728×500px page (x 20% to 60%, y 34% to 46%)",
    );
    expect(message).not.toContain("1000px");
    expect(message).not.toContain("400px");
    const chinese = prototypeFeedbackMessage(zh, group, [pinned]);
    expect(chinese).toContain("x 364px, y 200px（页面 728×500px，x 50%, y 40%）");
    expect(chinese).not.toContain("1000px");

    for (const unusable of [undefined, { width: 0, height: 500 }, { width: 728, height: 0 }]) {
      const fallback = prototypeFeedbackMessage(en, group, [{ ...pinned, baseSize: unusable }]);
      expect(fallback).toContain("x 364px, y 400px on a 728×1000px page (x 50%, y 40%)");
      expect(fallback).not.toContain("500px");
    }
  });

  it("distinguishes same-name views at the same target without sending their saved keys", () => {
    const firstKey = '["nav","/internal-route-a",["Orders"],["raw-internal-view-a"]]';
    const secondKey = '["nav","/internal-route-b",["Orders"],["raw-internal-view-b"]]';
    const note = (id: number, variantId: string, stateKey: string, stateLabel = "Orders") => ({
      ...annotation(id, variantId),
      context: {
        stateKey,
        stateLabel,
        pageWidth: 960,
        pageHeight: 720,
        selector: "#save",
        tag: "button",
        targetText: "Save",
      },
    });
    const notes = [
      note(1, "a", firstKey),
      note(2, "a", secondKey),
      note(3, "a", firstKey),
      note(4, "b", secondKey),
      note(5, "a", ""),
      note(6, "a", firstKey, ""),
      note(7, "a", secondKey, ""),
    ];
    const message = prototypeFeedbackMessage(en, group, notes);
    const blocks = message.split("\n\n").slice(1);
    expect(
      blocks.map((block) => block.split("\n").find((line) => line.includes("View state:"))),
    ).toEqual([
      "   - View state: Orders (same-name view 1)",
      "   - View state: Orders (same-name view 2)",
      "   - View state: Orders (same-name view 1)",
      "   - View state: Orders",
      "   - View state: Orders",
      "   - View state: Unnamed view 1",
      "   - View state: Unnamed view 2",
    ]);
    expect(blocks.every((block) => block.includes("selector: #save"))).toBe(true);
    expect(message).not.toContain("internal-route");
    expect(message).not.toContain("raw-internal-view");
    expect(prototypeFeedbackMessage(zh, group, notes)).toContain("视图状态：Orders（同名视图 2）");
  });

  it("omit the parts a note's probe did not report instead of leaving empty labels", () => {
    const sparse: PrototypeGroup = { ...group, topic: "", variants: [group.variants[1]!] };
    const notes = [
      {
        ...annotation(1, "b"),
        shape: "point" as const,
        pin: { x: 50, y: 25 },
        context: { stateKey: "k", stateLabel: "", pageWidth: 400, pageHeight: 800, tag: "ul" },
      },
      {
        ...annotation(2, "b"),
        context: {
          stateKey: "k",
          stateLabel: "北向资金",
          pageWidth: 0,
          pageHeight: 800,
          sectionTitle: "北向资金",
        },
      },
    ];
    const [head, first, second] = prototypeFeedbackMessage(zh, sparse, notes).split("\n\n");

    expect(head).toBe(
      "[原型修改反馈 · 原型方案]\n请基于以下标注调整原型并输出下一版（仍暂不改写业务代码）：\n定位说明：各条标注可能处于原型内不同的标签页/视图状态（见各条的「视图状态」），请先切换到对应的标签页或面板；以目标选择器与框内文本定位具体组件，坐标是标注时该视图下的页面位置，不要跨视图直接套用坐标。",
    );
    expect(first).toBe(
      [
        "1. [需更换 · 桌面视口]",
        "   - 区域：x 200px, y 200px（页面 400×800px，x 50%, y 25%）",
        "   - 目标元素：ul",
        "   - 修改意见：Merge the two groups {here}.",
      ].join("\n"),
    );
    expect(second).toBe(
      [
        "2. [需更换 · 桌面视口]",
        "   - 视图状态：北向资金",
        "   - 区域：x 2% to 27%, y 4% to 90%",
        "   - 目标元素：区块：北向资金",
        "   - 修改意见：Merge the two groups {here}.",
      ].join("\n"),
    );
  });

  it("keep second-level tabs and a clicked control distinguishable in the Chinese feedback", () => {
    const board: PrototypeGroup = {
      id: "run-1:市场看板",
      topic: "市场看板",
      variants: [
        {
          id: "board",
          key: null,
          name: "市场看板",
          htmlRender: { attachmentId: "board-html", title: "[Prototype] 市场看板", height: 376 },
        },
      ],
    };
    const view = (stateKey: string, stateLabel: string) => ({
      stateKey,
      stateLabel,
      pageWidth: 1014,
      pageHeight: 376,
    });
    const notes = [
      {
        ...annotation(1, "board"),
        kind: "inaccurate" as const,
        box: { x: 20, y: 40, w: 40, h: 18 },
        pin: { x: 60, y: 40 },
        text: "表格换成卡片",
        context: {
          ...view('["nav","",["题材轮动","申万一级"]]', "市场看板 / 题材轮动 / 申万一级"),
          selector: "#sw-first > table",
          tag: "table",
          sectionTitle: "板块表现",
          targetText: "名称 涨跌幅 非银金融 +3.2%",
        },
      },
      {
        ...annotation(2, "board"),
        kind: "inaccurate" as const,
        shape: "point" as const,
        box: { x: 63, y: 61.5, w: 14, h: 9 },
        pin: { x: 70, y: 66 },
        text: "换成行业ETF",
        context: {
          ...view('["nav","",["题材轮动","概念领涨"]]', "市场看板 / 题材轮动 / 概念领涨"),
          selector: "#sw-concept > table > tbody > tr:nth-of-type(3) > td:nth-of-type(3) > button",
          tag: "button",
          sectionTitle: "概念表现",
          targetText: "换 | 煤炭 -0.21% 换",
        },
      },
      {
        ...annotation(3, "board"),
        box: { x: 20, y: 32, w: 40, h: 16 },
        pin: { x: 60, y: 32 },
        text: "换成趋势图",
        context: {
          ...view('["nav","",["资金风格"]]', "资金风格"),
          selector: "#panel-capital > section > table",
          tag: "table",
          sectionTitle: "北向资金",
          targetText: "名称 净买入 沪股通 +12.3亿",
        },
      },
    ];
    const message = prototypeFeedbackMessage(zh, board, notes);
    expect(message).toBe(
      [
        "[原型修改反馈 · 市场看板]",
        "请基于以下标注调整原型并输出下一版（仍暂不改写业务代码）：",
        zh.protoMsgGuide,
        "",
        "1. [不够准确 · 桌面视口]",
        "   - 视图状态：市场看板 / 题材轮动 / 申万一级",
        "   - 区域：x 203px to 608px, y 150px to 218px（页面 1014×376px，x 20% to 60%, y 40% to 58%）",
        "   - 目标元素：table（选择器：#sw-first > table）｜区块：板块表现｜内容：名称 涨跌幅 非银金融 +3.2%",
        "   - 修改意见：表格换成卡片",
        "",
        "2. [不够准确 · 桌面视口]",
        "   - 视图状态：市场看板 / 题材轮动 / 概念领涨",
        "   - 区域：x 710px, y 248px（页面 1014×376px，x 70%, y 66%）",
        "   - 目标元素：button（选择器：#sw-concept > table > tbody > tr:nth-of-type(3) > td:nth-of-type(3) > button）｜区块：概念表现｜内容：换 | 煤炭 -0.21% 换",
        "   - 修改意见：换成行业ETF",
        "",
        "3. [需更换 · 桌面视口]",
        "   - 视图状态：资金风格",
        "   - 区域：x 203px to 608px, y 120px to 180px（页面 1014×376px，x 20% to 60%, y 32% to 48%）",
        "   - 目标元素：table（选择器：#panel-capital > section > table）｜区块：北向资金｜内容：名称 净买入 沪股通 +12.3亿",
        "   - 修改意见：换成趋势图",
      ].join("\n"),
    );
    const [first, second, third] = message.split("\n\n").slice(1);
    expect(first).not.toContain("概念领涨");
    expect(second).not.toContain("非银金融");
    expect(third).not.toContain("题材轮动");
  });

  it("keep one leading turn directive in the composer and swap or remove it", () => {
    const first = "(Show a prototype first this turn; don't edit code yet.)";
    const skip = "(Skip the prototype this turn and edit code directly.)";
    const draft = withPrototypeDirective("Redo the nav", "first", first);
    expect(draft).toBe(`${first}\nRedo the nav`);
    expect(readPrototypeDirective(draft)).toBe("first");
    expect(withPrototypeDirective(draft, "skip", skip)).toBe(`${skip}\nRedo the nav`);
    expect(withPrototypeDirective(draft, null, skip)).toBe("Redo the nav");
    expect(readPrototypeDirective("Redo the nav")).toBeNull();
  });
});
