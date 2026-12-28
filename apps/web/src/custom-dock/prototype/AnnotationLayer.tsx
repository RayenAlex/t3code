import type { AnnotationContext } from "@t3tools/shared/htmlRender";
import type { ComponentProps, PointerEvent } from "react";
import { Fragment, useRef, useState } from "react";

import type { Badge } from "../../components/ui/badge";
import { cn } from "../../lib/utils";
import {
  ANNOTATION_DRAG_THRESHOLD_PX,
  annotationGeometry,
  annotationOrdinal,
  isAnnotationInPageState,
  rescaleAnnotationGeometry,
  type AnnotationBaseSize,
  type AnnotationBox,
  type AnnotationKind,
  type AnnotationMark,
  type AnnotationOrdinalOf,
  type PrototypeAnnotation,
  type StagePoint,
} from "../core/prototypes";
import { useDockCopy } from "../host/panelContext";
import { annotationKindLabel } from "./prototypeMessages";
import type { AnnotationDraft } from "./prototypeStore";

export const ANNOTATION_PIN = {
  inaccurate: "bg-warning text-background",
  replace: "bg-destructive text-destructive-foreground",
  layout: "bg-accent text-accent-foreground",
} as const satisfies Record<AnnotationKind, string>;

export const ANNOTATION_BADGE = {
  inaccurate: "warning",
  replace: "error",
  layout: "secondary",
} as const satisfies Record<AnnotationKind, NonNullable<ComponentProps<typeof Badge>["variant"]>>;

const ANNOTATION_BOX = {
  inaccurate: "border-dashed border-warning bg-warning/10",
  replace: "border-dashed border-destructive bg-destructive/10",
  layout: "border-accent bg-accent/10",
} as const satisfies Record<AnnotationKind, string>;

function annotationBoxStyle(box: AnnotationBox) {
  return {
    left: `${box.x}%`,
    top: `${box.y}%`,
    width: `${box.w}%`,
    height: `${box.h}%`,
  };
}

function annotationPinStyle(pin: { readonly x: number; readonly y: number }, scale: number) {
  return {
    left: `${pin.x}%`,
    top: `${pin.y}%`,
    transform: `translate(-50%, -50%) scale(${1 / scale})`,
  };
}

type Mark = AnnotationMark & { readonly kind: AnnotationKind };

function baseSizeOf(item: {
  readonly baseSize?: AnnotationBaseSize | undefined;
  readonly context?: AnnotationContext | undefined;
}): AnnotationBaseSize | undefined {
  if (item.baseSize !== undefined) return item.baseSize;
  const context = item.context;
  return context !== undefined && context.pageWidth > 0 && context.pageHeight > 0
    ? { width: context.pageWidth, height: context.pageHeight }
    : undefined;
}

function MarkBox({
  mark,
  className,
}: {
  readonly mark: Mark;
  readonly className?: string | undefined;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute rounded-md border",
        ANNOTATION_BOX[mark.kind],
        className,
      )}
      style={annotationBoxStyle(mark.box)}
    />
  );
}

interface Drag {
  readonly start: StagePoint;
  readonly current: StagePoint;
  readonly width: number;
  readonly height: number;
}

export function AnnotationLayer(props: {
  readonly active: boolean;
  readonly scale: number;
  readonly pageSize?: AnnotationBaseSize | undefined;
  readonly annotations: readonly PrototypeAnnotation[];
  readonly selectedId: number | null;
  readonly draft: AnnotationDraft | null;
  readonly onSelect: (id: number | null) => void;
  readonly onMark: (
    mark: AnnotationMark,
    page: { readonly width: number; readonly height: number },
  ) => void;
  readonly activeStateKey?: string | null | undefined;
  readonly ordinalOf?: AnnotationOrdinalOf | undefined;
}) {
  const copy = useDockCopy();
  const [drag, setDrag] = useState<Drag | null>(null);
  const draggingPointer = useRef<number | null>(null);
  const safeScale = props.scale > 0 ? props.scale : 1;
  const stateKey = props.activeStateKey ?? null;
  const draft =
    props.draft !== null && isAnnotationInPageState(props.draft, stateKey) ? props.draft : null;
  const offset = (event: PointerEvent<HTMLDivElement>, rect: DOMRect): StagePoint => ({
    x: (event.clientX - rect.left) / safeScale,
    y: (event.clientY - rect.top) / safeScale,
  });
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!props.active || event.button !== 0 || draggingPointer.current !== null) return;
    if (event.target instanceof Element && event.target.closest("[data-annotation-pin]")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingPointer.current = event.pointerId;
    const at = offset(event, rect);
    setDrag({
      start: at,
      current: at,
      width: rect.width / safeScale,
      height: rect.height / safeScale,
    });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    setDrag({ ...drag, current: offset(event, event.currentTarget.getBoundingClientRect()) });
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (draggingPointer.current !== event.pointerId) return;
    draggingPointer.current = null;
    setDrag(null);
    if (cancelled || drag === null) return;
    const end = offset(event, event.currentTarget.getBoundingClientRect());
    props.onMark(annotationGeometry(drag.start, end, drag), {
      width: drag.width,
      height: drag.height,
    });
  };
  const dragged =
    drag !== null &&
    Math.max(Math.abs(drag.current.x - drag.start.x), Math.abs(drag.current.y - drag.start.y)) >
      ANNOTATION_DRAG_THRESHOLD_PX
      ? annotationGeometry(drag.start, drag.current, drag).box
      : null;

  const draftGeometry =
    draft !== null ? rescaleAnnotationGeometry(draft, baseSizeOf(draft), props.pageSize) : null;

  return (
    <div
      data-prototype-annotation-layer={props.active ? "active" : "passive"}
      tabIndex={-1}
      className={cn(
        "absolute inset-0 z-20 touch-none select-none outline-none",
        props.active ? "cursor-crosshair" : "pointer-events-none",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => onPointerEnd(event, false)}
      onPointerCancel={(event) => onPointerEnd(event, true)}
    >
      {props.annotations.map((annotation, index) => {
        if (!isAnnotationInPageState(annotation, stateKey)) return null;
        const selected = props.selectedId === annotation.id;
        const ordinal = annotationOrdinal(props.ordinalOf, annotation, index);
        const geometry = rescaleAnnotationGeometry(
          annotation,
          baseSizeOf(annotation),
          props.pageSize,
        );
        return (
          <Fragment key={annotation.id}>
            <MarkBox mark={geometry} className={selected ? "border-solid" : undefined} />
            <button
              type="button"
              data-annotation-pin
              aria-pressed={selected}
              aria-label={`${ordinal}. ${annotationKindLabel(copy, annotation.kind)}: ${annotation.text}`}
              className={cn(
                "pointer-events-auto absolute z-10 flex size-5 items-center justify-center rounded-full border-2 border-card font-mono text-3xs font-bold shadow-md",
                ANNOTATION_PIN[annotation.kind],
                selected && "ring-2 ring-card",
              )}
              style={annotationPinStyle(geometry.pin, props.scale)}
              onClick={() => props.onSelect(selected ? null : annotation.id)}
            >
              {ordinal}
            </button>
          </Fragment>
        );
      })}
      {draftGeometry !== null ? (
        <>
          <MarkBox mark={draftGeometry} />
          <div
            aria-hidden="true"
            className={cn(
              "absolute z-10 flex size-5 items-center justify-center rounded-full border-2 border-card font-mono text-3xs leading-none font-bold",
              ANNOTATION_PIN[draftGeometry.kind],
            )}
            style={annotationPinStyle(draftGeometry.pin, props.scale)}
          >
            +
          </div>
        </>
      ) : null}
      {dragged !== null ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute rounded border border-dashed border-accent bg-accent/15"
          style={annotationBoxStyle(dragged)}
        />
      ) : null}
    </div>
  );
}
