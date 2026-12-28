import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  AnnotationContext,
  HtmlRenderReference,
  PrototypePageState,
} from "@t3tools/shared/htmlRender";
import { HTML_RENDER_COLUMN_WIDTH } from "@t3tools/shared/htmlRender";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";

export type PrototypeViewport = "desktop" | "tablet" | "mobile";

export const PROTOTYPE_VIEWPORT_WIDTHS: Readonly<Partial<Record<PrototypeViewport, number>>> = {
  tablet: 768,
  mobile: 390,
};

export function isPrototypeViewport(value: unknown): value is PrototypeViewport {
  return value === "desktop" || value === "tablet" || value === "mobile";
}

export const PROTOTYPE_DESKTOP_MIN_WIDTH = HTML_RENDER_COLUMN_WIDTH;
const PROTOTYPE_DESKTOP_MAX_WIDTH = 1280;
const STUDIO_DESKTOP_FIT_MAX_WIDTH = 960;

export type StudioZoomMode = "fit" | "manual";
const STUDIO_ZOOM_MIN = 0.5;
const STUDIO_ZOOM_MAX = 2;
export const STUDIO_ZOOM_FIT_MAX = 1.6;
export const STUDIO_ZOOM_STEP = 0.15;

export function clampStudioZoom(zoom: number): number {
  return Math.round(Math.min(STUDIO_ZOOM_MAX, Math.max(STUDIO_ZOOM_MIN, zoom)) * 100) / 100;
}

const PROTOTYPE_TITLE = /^\s*\[prototype(?::\s*([^\]\s]{1,12}))?\]\s*(\S[\s\S]*?)\s*$/i;
const TOPIC_SEPARATORS = [": ", "：", " - ", " | ", "｜"] as const;

export interface PrototypeTitle {
  readonly key: string | null;
  readonly topic: string;
  readonly name: string;
}

function splitTopic(text: string): { readonly topic: string; readonly name: string } | null {
  let at = -1;
  let width = 0;
  for (const separator of TOPIC_SEPARATORS) {
    const index = text.indexOf(separator);
    if (index > 0 && (at === -1 || index < at)) {
      at = index;
      width = separator.length;
    }
  }
  if (at === -1) return null;
  const topic = text.slice(0, at).trim();
  const name = text.slice(at + width).trim();
  return topic === "" || name === "" ? null : { topic, name };
}

export function parsePrototypeTitle(title: string): PrototypeTitle | null {
  const match = PROTOTYPE_TITLE.exec(title);
  if (match === null) return null;
  const text = match[2] ?? "";
  const key = match[1] === undefined ? null : match[1].toUpperCase();
  const split = key === null ? null : splitTopic(text);
  return split === null
    ? { key, topic: key === null ? text : "", name: text }
    : { key, topic: split.topic, name: split.name };
}

export interface PrototypeVariant {
  readonly id: string;
  readonly key: string | null;
  readonly name: string;
  readonly htmlRender: HtmlRenderReference;
}

export interface PrototypeGroup {
  readonly id: string;
  readonly topic: string;
  readonly variants: readonly PrototypeVariant[];
}

function prototypeEntry(projected: OrchestrationV2ProjectedTurnItem): {
  readonly runId: string;
  readonly topic: string;
  readonly variant: PrototypeVariant;
} | null {
  const item = projected.item;
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  const htmlRender = htmlRenderFromToolItem(item);
  if (htmlRender === undefined) return null;
  const title = parsePrototypeTitle(htmlRender.title);
  if (title === null) return null;
  return {
    runId: item.runId ?? item.id,
    topic: title.topic,
    variant: { id: item.id, key: title.key, name: title.name, htmlRender },
  };
}

export function collectPrototypeGroups(
  items: readonly OrchestrationV2ProjectedTurnItem[],
): readonly PrototypeGroup[] {
  const runs = new Map<
    string,
    { readonly topics: Map<string, PrototypeVariant[]>; readonly untitled: PrototypeVariant[] }
  >();
  for (const projected of items) {
    const entry = prototypeEntry(projected);
    if (entry === null) continue;
    const run = runs.get(entry.runId) ?? {
      topics: new Map<string, PrototypeVariant[]>(),
      untitled: [],
    };
    runs.set(entry.runId, run);
    if (entry.topic === "") run.untitled.push(entry.variant);
    else run.topics.set(entry.topic, [...(run.topics.get(entry.topic) ?? []), entry.variant]);
  }
  const groups: PrototypeGroup[] = [];
  for (const [runId, run] of runs) {
    const grouped = new Map(run.topics);
    if (run.untitled.length > 0) {
      const topic = grouped.size === 1 ? [...grouped.keys()][0] : undefined;
      const shared = topic ?? "";
      grouped.set(shared, [...(grouped.get(shared) ?? []), ...run.untitled]);
    }
    for (const [topic, variants] of grouped) {
      groups.push({ id: `${runId}:${topic}`, topic, variants });
    }
  }
  return groups;
}

export function prototypeGroupForRow(
  groups: readonly PrototypeGroup[],
  row: { readonly id: string; readonly htmlRender: HtmlRenderReference },
): PrototypeGroup | null {
  const group = groups.find((candidate) =>
    candidate.variants.some((variant) => variant.id === row.id),
  );
  if (group !== undefined) return group.variants[0]?.id === row.id ? group : null;
  const title = parsePrototypeTitle(row.htmlRender.title);
  if (title === null) return null;
  return {
    id: row.id,
    topic: title.topic || title.name,
    variants: [{ id: row.id, key: title.key, name: title.name, htmlRender: row.htmlRender }],
  };
}

export type AnnotationKind = "inaccurate" | "replace" | "layout";
export const PROTOTYPE_ANNOTATION_KINDS: readonly AnnotationKind[] = [
  "inaccurate",
  "replace",
  "layout",
];

export interface AnnotationBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface AnnotationBaseSize {
  readonly width: number;
  readonly height: number;
}

export interface AnnotationMark {
  readonly shape: "box" | "point";
  readonly box: AnnotationBox;
  readonly pin: { readonly x: number; readonly y: number };
}

export interface PrototypeAnnotation extends AnnotationMark {
  readonly id: number;
  readonly groupId: string;
  readonly variantId: string;
  readonly viewport: PrototypeViewport;
  readonly kind: AnnotationKind;
  readonly text: string;
  readonly context?: AnnotationContext;
  readonly inspectId?: string;
  readonly baseSize?: AnnotationBaseSize | undefined;
}

export const ANNOTATION_DRAG_THRESHOLD_PX = 14;
const POINT_BOX_PERCENT = { w: 14, h: 9 } as const;

export interface StagePoint {
  readonly x: number;
  readonly y: number;
}

export function annotationGeometry(
  start: StagePoint,
  end: StagePoint,
  page: { readonly width: number; readonly height: number },
): AnnotationMark {
  const width = Math.max(page.width, 1);
  const height = Math.max(page.height, 1);
  const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);
  const percent = (value: number, total: number) => (value / total) * 100;
  const x1 = clamp(start.x, width);
  const y1 = clamp(start.y, height);
  const x2 = clamp(end.x, width);
  const y2 = clamp(end.y, height);
  if (Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) > ANNOTATION_DRAG_THRESHOLD_PX) {
    const box = {
      x: percent(Math.min(x1, x2), width),
      y: percent(Math.min(y1, y2), height),
      w: percent(Math.abs(x2 - x1), width),
      h: percent(Math.abs(y2 - y1), height),
    };
    return { shape: "box", box, pin: { x: Math.min(96, box.x + box.w), y: Math.max(4, box.y) } };
  }
  const pin = { x: percent(x1, width), y: percent(y1, height) };
  return {
    shape: "point",
    box: {
      x: clamp(pin.x - POINT_BOX_PERCENT.w / 2, 100 - POINT_BOX_PERCENT.w),
      y: clamp(pin.y - POINT_BOX_PERCENT.h / 2, 100 - POINT_BOX_PERCENT.h),
      w: POINT_BOX_PERCENT.w,
      h: POINT_BOX_PERCENT.h,
    },
    pin,
  };
}

const isPositiveSize = (size: AnnotationBaseSize | undefined): size is AnnotationBaseSize =>
  size !== undefined && size.width > 0 && size.height > 0;

export function rescaleAnnotationGeometry<T extends AnnotationMark>(
  mark: T,
  fromSize: AnnotationBaseSize | undefined,
  toSize: AnnotationBaseSize | undefined,
): T {
  if (!isPositiveSize(fromSize) || !isPositiveSize(toSize)) return mark;
  const scaleX = fromSize.width / toSize.width;
  const scaleY = fromSize.height / toSize.height;
  const { box, pin } = mark;
  return {
    ...mark,
    box: { x: box.x * scaleX, y: box.y * scaleY, w: box.w * scaleX, h: box.h * scaleY },
    pin: { x: pin.x * scaleX, y: pin.y * scaleY },
  };
}

const whole = (value: number) => String(Math.round(value));

export function formatAnnotationArea(mark: AnnotationMark): string {
  const { box, pin } = mark;
  return mark.shape === "point"
    ? `x ${whole(pin.x)}%, y ${whole(pin.y)}%`
    : `x ${whole(box.x)}% to ${whole(box.x + box.w)}%, y ${whole(box.y)}% to ${whole(box.y + box.h)}%`;
}

export function annotationBaseSize(
  mark: { readonly baseSize?: AnnotationBaseSize | undefined },
  context: AnnotationContext | undefined,
): AnnotationBaseSize | null {
  if (isPositiveSize(mark.baseSize)) return mark.baseSize;
  if (context !== undefined && context.pageWidth > 0 && context.pageHeight > 0) {
    return { width: context.pageWidth, height: context.pageHeight };
  }
  return null;
}

export function formatAnnotationPixels(
  mark: AnnotationMark & { readonly baseSize?: AnnotationBaseSize | undefined },
  context: AnnotationContext | undefined,
): string | null {
  const size = annotationBaseSize(mark, context);
  if (size === null) return null;
  const px = (value: number, total: number) => `${Math.round((value / 100) * total)}px`;
  const { box, pin } = mark;
  return mark.shape === "point"
    ? `x ${px(pin.x, size.width)}, y ${px(pin.y, size.height)}`
    : `x ${px(box.x, size.width)} to ${px(box.x + box.w, size.width)}, y ${px(box.y, size.height)} to ${px(box.y + box.h, size.height)}`;
}

export function isAnnotationInPageState(
  annotation: { readonly context?: AnnotationContext | undefined },
  stateKey: string | null | undefined,
): boolean {
  const marked = annotation.context?.stateKey;
  return !stateKey || !marked || marked === stateKey;
}

export function samePrototypePageState(
  left: PrototypePageState | null | undefined,
  right: PrototypePageState,
): boolean {
  return (
    left !== null &&
    left !== undefined &&
    left.stateKey === right.stateKey &&
    left.stateLabel === right.stateLabel &&
    left.hash === right.hash &&
    left.pageWidth === right.pageWidth &&
    left.pageHeight === right.pageHeight
  );
}

export function annotationsFor(
  annotations: readonly PrototypeAnnotation[],
  groupId: string,
  variantId: string,
  viewport: PrototypeViewport,
): readonly PrototypeAnnotation[] {
  return annotations.filter(
    (annotation) =>
      annotation.groupId === groupId &&
      annotation.variantId === variantId &&
      annotation.viewport === viewport,
  );
}

export type AnnotationOrdinalOf = (annotation: PrototypeAnnotation) => number;

export function annotationOrdinal(
  ordinalOf: AnnotationOrdinalOf | undefined,
  annotation: PrototypeAnnotation,
  index: number,
): number {
  const ordinal = ordinalOf?.(annotation) ?? 0;
  return ordinal > 0 ? ordinal : index + 1;
}

export function fitPrototypePage(
  viewport: PrototypeViewport,
  available: number,
): { readonly width: number; readonly scale: number } {
  const fixed = PROTOTYPE_VIEWPORT_WIDTHS[viewport];
  const width =
    fixed !== undefined
      ? fixed
      : Math.min(PROTOTYPE_DESKTOP_MAX_WIDTH, Math.max(PROTOTYPE_DESKTOP_MIN_WIDTH, available));
  return { width, scale: Math.min(1, available / width) };
}

export function fitStudioPage(params: {
  readonly viewport: PrototypeViewport;
  readonly availableWidth: number;
  readonly availableHeight: number;
  readonly pageHeight: number;
  readonly zoomMode: StudioZoomMode;
  readonly manualZoom: number;
}): { readonly width: number; readonly scale: number } {
  const fixed = PROTOTYPE_VIEWPORT_WIDTHS[params.viewport];
  const safeWidth = Math.max(params.availableWidth, 1);
  const safeHeight = Math.max(params.availableHeight, 1);
  const safePageHeight = Math.max(params.pageHeight, 1);
  const width =
    fixed !== undefined
      ? fixed
      : Math.min(STUDIO_DESKTOP_FIT_MAX_WIDTH, Math.max(PROTOTYPE_DESKTOP_MIN_WIDTH, safeWidth));
  if (params.zoomMode === "manual") {
    return { width, scale: clampStudioZoom(params.manualZoom) };
  }
  const widthScale = safeWidth / width;
  if (widthScale < 1) {
    return { width, scale: widthScale };
  }
  const heightScale = safeHeight / safePageHeight;
  const scale = Math.min(widthScale, Math.max(1, heightScale), STUDIO_ZOOM_FIT_MAX);
  return { width, scale };
}
