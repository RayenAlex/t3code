import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AnnotationContext } from "@t3tools/shared/htmlRender";

import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { dispatchSnapShotComposerFocus } from "../../lib/desktopSnapShot";
import en from "../copy/en.json";
import zh from "../copy/zh.json";
import type {
  AnnotationKind,
  PrototypeAnnotation,
  PrototypeGroup,
  PrototypeViewport,
} from "../core/prototypes";
import {
  annotationBaseSize,
  formatAnnotationArea,
  formatAnnotationPixels,
} from "../core/prototypes";

export type PrototypeCopy = typeof en;

function fill(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

const KIND_COPY = {
  inaccurate: "protoKindInaccurate",
  replace: "protoKindReplace",
  layout: "protoKindLayout",
} as const satisfies Record<AnnotationKind, keyof PrototypeCopy>;

const VIEWPORT_COPY = {
  desktop: "protoViewportDesktop",
  tablet: "protoViewportTablet",
  mobile: "protoViewportMobile",
} as const satisfies Record<PrototypeViewport, keyof PrototypeCopy>;

const VIEWPORT_MESSAGE_COPY = {
  desktop: "protoMsgViewportDesktop",
  tablet: "protoMsgViewportTablet",
  mobile: "protoMsgViewportMobile",
} as const satisfies Record<PrototypeViewport, keyof PrototypeCopy>;

export function annotationKindLabel(copy: PrototypeCopy, kind: AnnotationKind): string {
  return copy[KIND_COPY[kind]];
}

export function prototypeViewportLabel(copy: PrototypeCopy, viewport: PrototypeViewport): string {
  return copy[VIEWPORT_COPY[viewport]];
}

function variantKey(group: PrototypeGroup, key: string | null): string | null {
  return key !== null && group.variants.length > 1 ? key : null;
}

function topicLabel(copy: PrototypeCopy, group: PrototypeGroup): string {
  return group.topic || copy.protoUntitled;
}

function decision(
  copy: PrototypeCopy,
  group: PrototypeGroup,
  variantId: string,
  templates: readonly [single: string, variant: string],
): string {
  const variant = group.variants.find((candidate) => candidate.id === variantId);
  if (variant === undefined) return "";
  const topic = topicLabel(copy, group);
  const key = variantKey(group, variant.key);
  return key === null
    ? fill(templates[0], { topic })
    : fill(templates[1], { topic, key, name: variant.name });
}

export function prototypeAdoptMessage(
  copy: PrototypeCopy,
  group: PrototypeGroup,
  variantId: string,
): string {
  return decision(copy, group, variantId, [copy.protoMsgAdoptSingle, copy.protoMsgAdoptVariant]);
}

export function prototypeAdjustMessage(
  copy: PrototypeCopy,
  group: PrototypeGroup,
  variantId: string,
): string {
  return decision(copy, group, variantId, [copy.protoMsgAdjustSingle, copy.protoMsgAdjustVariant]);
}

function annotationArea(copy: PrototypeCopy, annotation: PrototypeAnnotation): string {
  const percent = formatAnnotationArea(annotation);
  const context = annotation.context;
  if (context === undefined) return percent;
  const size = annotationBaseSize(annotation, context);
  const pixels = formatAnnotationPixels(annotation, context);
  if (size === null || pixels === null) return percent;
  return fill(copy.protoMsgAreaDetailed, {
    pixels,
    size: fill(copy.protoMsgPageSize, { width: size.width, height: size.height }),
    percent,
  });
}

function selectorLabel(copy: PrototypeCopy, context: AnnotationContext): string {
  if (!context.selector) return context.tag ?? "";
  if (!context.tag) return fill(copy.protoMsgTargetSelector, { selector: context.selector });
  return fill(copy.protoMsgTargetTagSelector, { tag: context.tag, selector: context.selector });
}

function annotationTarget(copy: PrototypeCopy, context: AnnotationContext): string {
  return [
    selectorLabel(copy, context),
    context.sectionTitle ? fill(copy.protoMsgTargetSection, { section: context.sectionTitle }) : "",
    context.targetText ? fill(copy.protoMsgTargetText, { text: context.targetText }) : "",
  ]
    .filter(Boolean)
    .join(copy.protoMsgTargetSeparator);
}

function feedbackViewLabels(copy: PrototypeCopy, annotations: readonly PrototypeAnnotation[]) {
  const scope = ({ variantId, context }: PrototypeAnnotation) =>
    JSON.stringify([variantId, context?.stateLabel ?? ""]);
  const keysByLabel = new Map<string, Map<string, number>>();
  for (const annotation of annotations) {
    const key = annotation.context?.stateKey;
    if (!key) continue;
    const label = scope(annotation);
    const keys = keysByLabel.get(label) ?? new Map<string, number>();
    if (!keys.has(key)) keys.set(key, keys.size + 1);
    keysByLabel.set(label, keys);
  }
  return annotations.map((annotation) => {
    const label = annotation.context?.stateLabel ?? "";
    const key = annotation.context?.stateKey;
    const keys = keysByLabel.get(scope(annotation));
    if (!key || keys === undefined || keys.size < 2) return label;
    const number = keys.get(key);
    return number === undefined
      ? label
      : fill(label ? copy.protoMsgSharedViewName : copy.protoMsgUnnamedView, { label, number });
  });
}

function annotationBlock(
  copy: PrototypeCopy,
  group: PrototypeGroup,
  annotation: PrototypeAnnotation,
  index: number,
  viewLabel: string,
): string {
  const context = annotation.context;
  const marked = group.variants.find((variant) => variant.id === annotation.variantId);
  const key = variantKey(group, marked?.key ?? null);
  const header = {
    index: index + 1,
    kind: annotationKindLabel(copy, annotation.kind),
    viewport: copy[VIEWPORT_MESSAGE_COPY[annotation.viewport]],
  };
  const lines = [
    key === null
      ? fill(copy.protoMsgItemHeaderSingle, header)
      : fill(copy.protoMsgItemHeaderVariant, { ...header, key, name: marked?.name ?? "" }),
  ];
  if (viewLabel) lines.push(fill(copy.protoMsgItemState, { state: viewLabel }));
  lines.push(fill(copy.protoMsgItemArea, { area: annotationArea(copy, annotation) }));
  if (context !== undefined) {
    const target = annotationTarget(copy, context);
    if (target !== "") lines.push(fill(copy.protoMsgItemTarget, { target }));
  }
  lines.push(fill(copy.protoMsgItemNote, { text: annotation.text }));
  return lines.join("\n");
}

export function prototypeFeedbackMessage(
  copy: PrototypeCopy,
  group: PrototypeGroup,
  annotations: readonly PrototypeAnnotation[],
): string {
  const viewLabels = feedbackViewLabels(copy, annotations);
  const guided = annotations.some((annotation, index) => {
    const context = annotation.context;
    return !!viewLabels[index] || (context !== undefined && annotationTarget(copy, context) !== "");
  });
  return fill(copy.protoMsgFeedback, {
    topic: topicLabel(copy, group),
    guide: guided ? `${copy.protoMsgGuide}\n\n` : "\n",
    lines: annotations
      .map((annotation, index) =>
        annotationBlock(copy, group, annotation, index, viewLabels[index] ?? ""),
      )
      .join("\n\n"),
  });
}

export type PrototypeDirective = "first" | "skip";

const DIRECTIVES: ReadonlyArray<{ readonly id: PrototypeDirective; readonly text: string }> = [
  { id: "first", text: zh.protoDirectiveFirst },
  { id: "first", text: en.protoDirectiveFirst },
  { id: "skip", text: zh.protoDirectiveSkip },
  { id: "skip", text: en.protoDirectiveSkip },
];

export function readPrototypeDirective(prompt: string): PrototypeDirective | null {
  const firstLine = prompt.split("\n", 1)[0]?.trim() ?? "";
  return DIRECTIVES.find((directive) => directive.text === firstLine)?.id ?? null;
}

export function withPrototypeDirective(
  prompt: string,
  directive: PrototypeDirective | null,
  text: string,
): string {
  const [firstLine = "", ...rest] = prompt.split("\n");
  const body = DIRECTIVES.some((entry) => entry.text === firstLine.trim())
    ? rest.join("\n")
    : prompt;
  return directive === null ? body : `${text}\n${body}`;
}

export function stagePrototypeMessage(scope: ScopedThreadRef, message: string): void {
  const current = withPrototypeDirective(readComposerDraftPrompt(scope) ?? "", null, "").trim();
  useComposerDraftStore.getState().setPrompt(scope, current ? `${current}\n\n${message}` : message);
  dispatchSnapShotComposerFocus();
}

export function stagePrototypeDirective(
  scope: ScopedThreadRef,
  directive: PrototypeDirective | null,
  text: string,
): void {
  useComposerDraftStore
    .getState()
    .setPrompt(
      scope,
      withPrototypeDirective(readComposerDraftPrompt(scope) ?? "", directive, text),
    );
  dispatchSnapShotComposerFocus();
}
