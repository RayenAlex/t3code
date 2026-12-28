import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  htmlRenderFileName,
  htmlRenderFitHeight,
  withHtmlRenderAnnotation,
  type AnnotationContext,
  type PrototypePageState,
} from "@t3tools/shared/htmlRender";
import { useRef, useState } from "react";

import { useLongLivedAssetUrl } from "../../assets/longLivedAssetUrls";
import { HtmlRenderDocument } from "../../components/files/BrowserDocumentFrame";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import {
  PROTOTYPE_DESKTOP_MIN_WIDTH,
  PROTOTYPE_VIEWPORT_WIDTHS,
  annotationsFor,
  fitPrototypePage,
  samePrototypePageState,
  type AnnotationMark,
  type PrototypeAnnotation,
  type PrototypeGroup,
  type PrototypeVariant,
  type PrototypeViewport,
} from "../core/prototypes";
import { useDockCopy } from "../host/panelContext";
import { AnnotationLayer } from "./AnnotationLayer";
import { type PrototypeMode, usePrototypeStore } from "./prototypeStore";
import { usePrototypeInspector } from "./usePrototypeInspector";

export const STAGE_CHROME_PX = 22;
export const STAGE_VERTICAL_CHROME_PX = 48;
const STAGE_PAGE_WIDTHS = {
  desktop: PROTOTYPE_DESKTOP_MIN_WIDTH,
  tablet: PROTOTYPE_VIEWPORT_WIDTHS.tablet ?? PROTOTYPE_DESKTOP_MIN_WIDTH,
  mobile: PROTOTYPE_VIEWPORT_WIDTHS.mobile ?? PROTOTYPE_DESKTOP_MIN_WIDTH,
} as const;

export function PrototypeStage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly group: PrototypeGroup;
  readonly variant: PrototypeVariant;
  readonly viewport: PrototypeViewport;
  readonly mode: PrototypeMode;
  readonly caption: string;
  readonly annotate: boolean;
  readonly layoutOverride?: { readonly width: number; readonly scale: number } | undefined;
  readonly elevated?: boolean | undefined;
  readonly onContentHeight?: ((height: number) => void) | undefined;
  readonly onPageState?: ((state: PrototypePageState) => void) | undefined;
  readonly ordinalOf?: ((annotation: PrototypeAnnotation) => number) | undefined;
}) {
  const copy = useDockCopy();
  const { group, variant, viewport } = props;
  const annotations = usePrototypeStore((state) =>
    annotationsFor(state.annotations, group.id, variant.id, viewport),
  );
  const draft = usePrototypeStore((state) =>
    state.draft !== null &&
    state.draft.groupId === group.id &&
    state.draft.variantId === variant.id &&
    state.draft.viewport === viewport
      ? state.draft
      : null,
  );
  const selectedId = usePrototypeStore((state) => state.selectedAnnotationId);
  const startDraft = usePrototypeStore((state) => state.startDraft);
  const selectAnnotation = usePrototypeStore((state) => state.selectAnnotation);
  const [columnWidth, setColumnWidth] = useState<number | null>(null);
  const observeColumn = (box: HTMLDivElement) => {
    setColumnWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry !== undefined) setColumnWidth(entry.contentRect.width);
    });
  };
  const [contentHeight, setContentHeight] = useState<number | undefined>(undefined);
  const handleContentHeight = (height: number) => {
    setContentHeight(height);
    props.onContentHeight?.(height);
  };
  const [pageState, setPageState] = useState<PrototypePageState | null>(null);
  const latestState = useRef<PrototypePageState | null>(null);
  const onPageState = useStableCallback((next: PrototypePageState) => {
    if (samePrototypePageState(latestState.current, next)) return;
    latestState.current = next;
    setPageState(next);
    props.onPageState?.(next);
  });
  const { attach, inspect } = usePrototypeInspector(onPageState);
  const onMark = (
    mark: AnnotationMark,
    page: { readonly width: number; readonly height: number },
  ) => {
    const baseSize = { width: Math.round(page.width), height: Math.round(page.height) };
    const context: AnnotationContext = {
      stateKey: pageState?.stateKey ?? "",
      stateLabel: pageState?.stateLabel ?? "",
      pageWidth: baseSize.width,
      pageHeight: baseSize.height,
    };
    const inspectId = startDraft({
      ...mark,
      groupId: group.id,
      variantId: variant.id,
      viewport,
      baseSize,
      context,
    });
    inspect(inspectId, mark.box, mark.shape === "point" ? mark.pin : undefined, baseSize);
  };
  const assetUrl = useLongLivedAssetUrl(props.environmentId, {
    _tag: "attachment",
    attachmentId: variant.htmlRender.attachmentId,
    fileName: htmlRenderFileName(variant.htmlRender.title),
    mimeType: "text/html",
    disposition: "inline",
  });
  const inner =
    columnWidth === null ? STAGE_PAGE_WIDTHS[viewport] : Math.max(columnWidth - STAGE_CHROME_PX, 1);
  const { width, scale } = props.layoutOverride ?? fitPrototypePage(viewport, inner);
  const pageHeight = htmlRenderFitHeight(variant.htmlRender, width, contentHeight);
  const annotating = props.annotate && props.mode === "annotate";
  const pageScaleState = scale < 1 ? "scaled" : scale > 1 ? "enlarged" : "natural";
  const frameRadiusClass =
    props.elevated === true
      ? viewport === "mobile"
        ? "rounded-2xl shadow-xl"
        : "rounded-xl shadow-lg"
      : "rounded-md";

  return (
    <div ref={props.layoutOverride === undefined ? observeColumn : undefined} className="min-w-0">
      <div
        data-prototype-stage
        className={cn("mx-auto overflow-hidden border border-border bg-card", frameRadiusClass)}
        style={{ width: width * scale + STAGE_CHROME_PX }}
      >
        <div className="flex h-6 items-center justify-between gap-2 border-b border-border bg-muted px-2.5 text-2xs text-muted-foreground">
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="flex shrink-0 gap-1">
              {[0, 1, 2].map((dot) => (
                <span key={dot} className="size-1.5 rounded-full bg-border" />
              ))}
            </span>
            <span className="truncate">{props.caption}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2 font-mono text-3xs">
            {props.elevated === true ? (
              <span>
                {Math.round(width)}×{Math.round(pageHeight)} · {Math.round(scale * 100)}%
              </span>
            ) : null}
            {annotating ? (
              <span className="font-sans text-2xs">{copy.protoModeAnnotate}</span>
            ) : null}
          </span>
        </div>
        <div className="flex justify-center bg-background p-2.5">
          <div
            data-prototype-page={pageScaleState}
            className="relative"
            style={{ width: width * scale, height: pageHeight * scale }}
          >
            <div
              className="relative"
              style={{
                width,
                height: pageHeight,
                transform: scale !== 1 ? `scale(${scale})` : undefined,
                transformOrigin: "top left",
              }}
            >
              {assetUrl._tag === "Success" ? (
                <div ref={attach} className="contents">
                  <HtmlRenderDocument
                    src={withHtmlRenderAnnotation(assetUrl.url)}
                    title={variant.htmlRender.title}
                    threadRef={props.threadRef}
                    className="block size-full"
                    containScroll
                    onContentHeight={handleContentHeight}
                  />
                </div>
              ) : assetUrl._tag === "Failure" ? (
                <p className="flex size-full items-center justify-center p-4 text-center text-xs text-muted-foreground">
                  {copy.protoLoadFailed}
                </p>
              ) : null}
              {props.annotate ? (
                <AnnotationLayer
                  active={props.mode === "annotate"}
                  scale={scale}
                  pageSize={{ width, height: pageHeight }}
                  annotations={annotations}
                  selectedId={selectedId}
                  draft={draft}
                  activeStateKey={pageState?.stateKey || null}
                  ordinalOf={props.ordinalOf}
                  onSelect={selectAnnotation}
                  onMark={onMark}
                />
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
