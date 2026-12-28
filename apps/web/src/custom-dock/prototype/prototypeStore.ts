import type { AnnotationContext, PrototypeInspectResult } from "@t3tools/shared/htmlRender";
import { createContext, createElement, use, type ReactNode } from "react";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { randomUUID } from "../../lib/utils";
import {
  clampStudioZoom,
  type AnnotationBaseSize,
  type AnnotationKind,
  type AnnotationMark,
  type PrototypeAnnotation,
  type PrototypeViewport,
  type StudioZoomMode,
} from "../core/prototypes";

export type PrototypeMode = "annotate" | "browse";

export interface AnnotationDraft extends AnnotationMark {
  readonly groupId: string;
  readonly variantId: string;
  readonly viewport: PrototypeViewport;
  readonly baseSize?: AnnotationBaseSize | undefined;
  readonly kind: AnnotationKind;
  readonly text: string;
  readonly context: AnnotationContext;
  readonly inspectId: string;
}

export interface PrototypeView {
  readonly mode: PrototypeMode;
  readonly viewport: PrototypeViewport;
}

export interface PrototypeStudioState {
  readonly groupId: string;
  readonly compare: boolean;
}

const DEFAULT_VIEW: PrototypeView = { mode: "browse", viewport: "desktop" };
const EMPTY_CONTEXT: AnnotationContext = {
  stateKey: "",
  stateLabel: "",
  pageWidth: 0,
  pageHeight: 0,
};

type Inspectable = {
  readonly inspectId?: string | undefined;
  readonly context?: AnnotationContext | undefined;
};

function withInspectResult<T extends Inspectable>(
  item: T,
  requestId: string,
  result: PrototypeInspectResult,
): T {
  if (item.inspectId !== requestId) return item;
  const { state, detail } = result;
  const context: AnnotationContext = {
    stateKey: state.stateKey,
    stateLabel: state.stateLabel,
    pageWidth: state.pageWidth,
    pageHeight: state.pageHeight,
    ...(detail.selector ? { selector: detail.selector } : {}),
    ...(detail.tag ? { tag: detail.tag } : {}),
    ...(detail.sectionTitle ? { sectionTitle: detail.sectionTitle } : {}),
    ...(detail.text ? { targetText: detail.text } : {}),
  };
  return { ...item, context };
}

interface PrototypeState {
  readonly annotations: readonly PrototypeAnnotation[];
  readonly draft: AnnotationDraft | null;
  readonly selectedAnnotationId: number | null;
  readonly views: Readonly<Record<string, PrototypeView>>;
  readonly selectedVariants: Readonly<Record<string, string>>;
  readonly studio: PrototypeStudioState | null;
  readonly studioViewport: PrototypeViewport;
  readonly studioZoomMode: StudioZoomMode;
  readonly studioManualZoom: number;
  readonly studioRailOpen: boolean;
  readonly studioRightId: string | null;
  readonly startDraft: (
    mark: Omit<AnnotationDraft, "kind" | "text" | "inspectId" | "context"> & {
      readonly context?: AnnotationContext | undefined;
      readonly inspectId?: string | undefined;
    },
  ) => string;
  readonly applyInspectResult: (requestId: string, result: PrototypeInspectResult) => void;
  readonly setDraftKind: (kind: AnnotationKind) => void;
  readonly setDraftText: (text: string) => void;
  readonly cancelDraft: () => void;
  readonly commitDraft: (fallbackText: string) => void;
  readonly removeAnnotation: (id: number) => void;
  readonly clearAnnotations: (
    groupId: string,
    variantId: string,
    viewport: PrototypeViewport,
  ) => void;
  readonly selectAnnotation: (id: number | null) => void;
  readonly setView: (groupId: string, view: Partial<PrototypeView>) => void;
  readonly selectVariant: (groupId: string, variantId: string) => void;
  readonly openStudio: (groupId: string) => void;
  readonly closeStudio: () => void;
  readonly setStudioCompare: (compare: boolean) => void;
  readonly setStudioViewport: (viewport: PrototypeViewport) => void;
  readonly setStudioZoomFit: () => void;
  readonly setStudioManualZoom: (zoom: number) => void;
  readonly stepStudioZoom: (delta: number, currentScale: number) => void;
  readonly setStudioRailOpen: (open: boolean) => void;
  readonly toggleStudioRail: () => void;
  readonly setStudioRightId: (variantId: string | null) => void;
}

export type PrototypeStore = ReturnType<typeof createPrototypeStore>;

export function readPrototypeView(
  views: Readonly<Record<string, PrototypeView>>,
  groupId: string,
): PrototypeView {
  return views[groupId] ?? DEFAULT_VIEW;
}

export function createPrototypeStore() {
  let nextAnnotationId = 1;
  return createStore<PrototypeState>()((set) => ({
    annotations: [],
    draft: null,
    selectedAnnotationId: null,
    views: {},
    selectedVariants: {},
    studio: null,
    studioViewport: "desktop",
    studioZoomMode: "fit",
    studioManualZoom: 1,
    studioRailOpen: true,
    studioRightId: null,
    startDraft: (mark) => {
      const inspectId = mark.inspectId ?? randomUUID();
      set({
        draft: {
          ...mark,
          context: mark.context ?? EMPTY_CONTEXT,
          inspectId,
          kind: "inaccurate",
          text: "",
        },
        selectedAnnotationId: null,
      });
      return inspectId;
    },
    applyInspectResult: (requestId, result) =>
      set((state) => {
        const draft =
          state.draft === null ? null : withInspectResult(state.draft, requestId, result);
        const annotations = state.annotations.map((annotation) =>
          withInspectResult(annotation, requestId, result),
        );
        const draftMatched = draft !== null && draft !== state.draft;
        const annotationMatched = annotations.some(
          (annotation, index) => annotation !== state.annotations[index],
        );
        if (!draftMatched && !annotationMatched) return state;
        return {
          ...(draftMatched ? { draft } : {}),
          ...(annotationMatched ? { annotations } : {}),
        };
      }),
    setDraftKind: (kind) =>
      set((state) => (state.draft === null ? state : { draft: { ...state.draft, kind } })),
    setDraftText: (text) =>
      set((state) => (state.draft === null ? state : { draft: { ...state.draft, text } })),
    cancelDraft: () => set({ draft: null }),
    commitDraft: (fallbackText) =>
      set((state) => {
        if (state.draft === null) return state;
        const annotation: PrototypeAnnotation = {
          ...state.draft,
          id: nextAnnotationId++,
          text: state.draft.text.trim() || fallbackText,
        };
        return {
          annotations: [...state.annotations, annotation],
          draft: null,
          selectedAnnotationId: annotation.id,
        };
      }),
    removeAnnotation: (id) =>
      set((state) => ({
        annotations: state.annotations.filter((annotation) => annotation.id !== id),
        selectedAnnotationId: state.selectedAnnotationId === id ? null : state.selectedAnnotationId,
      })),
    clearAnnotations: (groupId, variantId, viewport) =>
      set((state) => ({
        annotations: state.annotations.filter(
          (annotation) =>
            annotation.groupId !== groupId ||
            annotation.variantId !== variantId ||
            annotation.viewport !== viewport,
        ),
        draft:
          state.draft !== null &&
          state.draft.groupId === groupId &&
          state.draft.variantId === variantId
            ? null
            : state.draft,
      })),
    selectAnnotation: (selectedAnnotationId) => set({ selectedAnnotationId }),
    setView: (groupId, view) =>
      set((state) => ({
        draft: null,
        views: {
          ...state.views,
          [groupId]: { ...(state.views[groupId] ?? DEFAULT_VIEW), ...view },
        },
      })),
    selectVariant: (groupId, variantId) =>
      set((state) => ({
        draft: null,
        selectedVariants: { ...state.selectedVariants, [groupId]: variantId },
      })),
    openStudio: (groupId) =>
      set((state) => ({
        studio: { groupId, compare: false },
        studioViewport: state.views[groupId]?.viewport ?? state.studioViewport,
        studioZoomMode: "fit",
        studioManualZoom: 1,
        studioRightId: null,
      })),
    closeStudio: () => set({ studio: null }),
    setStudioCompare: (compare) =>
      set((state) =>
        state.studio === null
          ? state
          : { studio: { ...state.studio, compare }, studioRightId: null },
      ),
    setStudioViewport: (studioViewport) => set({ studioViewport, draft: null }),
    setStudioZoomFit: () => set({ studioZoomMode: "fit" }),
    setStudioManualZoom: (zoom) =>
      set({ studioZoomMode: "manual", studioManualZoom: clampStudioZoom(zoom) }),
    stepStudioZoom: (delta, currentScale) =>
      set((state) => {
        const base = state.studioZoomMode === "fit" ? currentScale : state.studioManualZoom;
        return {
          studioZoomMode: "manual",
          studioManualZoom: clampStudioZoom(base + delta),
        };
      }),
    setStudioRailOpen: (studioRailOpen) => set({ studioRailOpen }),
    toggleStudioRail: () => set((state) => ({ studioRailOpen: !state.studioRailOpen })),
    setStudioRightId: (studioRightId) => set({ studioRightId }),
  }));
}

const PrototypeStoreContext = createContext<PrototypeStore>(createPrototypeStore());

export function PrototypeStoreProvider(props: {
  readonly store: PrototypeStore;
  readonly children: ReactNode;
}) {
  return createElement(PrototypeStoreContext, { value: props.store }, props.children);
}

export function usePrototypeStoreApi(): PrototypeStore {
  return use(PrototypeStoreContext);
}

export function usePrototypeStore<T>(selector: (state: PrototypeState) => T): T {
  return useStore(usePrototypeStoreApi(), useShallow(selector));
}
