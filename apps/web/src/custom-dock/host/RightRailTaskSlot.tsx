import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { observeResize } from "../../lib/observeResize";

const DETAILS_PANEL = '[data-thread-details-panel="inline"]';
const CHAT_CANVAS = "[data-chat-canvas]";
const COMPOSER_STACK = '[data-chat-composer-stack="true"]';
const HIDDEN = '[data-chat-column-maximized-away="true"], [hidden], [inert]';
const ATTRIBUTES = [
  "data-thread-details-panel",
  "data-chat-canvas",
  "data-chat-composer-stack",
  "data-chat-column-maximized-away",
  "hidden",
  "inert",
  "style",
];
const GAP_PX = 12;
const RIGHT_INSET_PX = 16;
const TOP_INSET_PX = 16;
const MAX_CANVAS_RAIL_WIDTH_PX = 280;
const BOTTOM_MARGIN_PX = 16;
const MIN_INLINE_HEIGHT_PX = 140;

type RightRailGeometry = {
  readonly container: HTMLElement;
  readonly right: number;
  readonly top: number;
  readonly width: number;
  readonly maxHeight: number;
};

export function computeRightRailGeometry(
  anchor: HTMLElement,
  container: HTMLElement,
): RightRailGeometry | null {
  const width = Math.round(anchor.offsetWidth);
  if (width < 180) return null;
  const top = Math.round(anchor.offsetTop + anchor.offsetHeight + GAP_PX);
  const maxHeight = Math.floor(container.clientHeight - top - BOTTOM_MARGIN_PX);
  if (maxHeight < MIN_INLINE_HEIGHT_PX) return null;
  const parsedRight = Number.parseFloat(anchor.style.right);
  const right = Number.isFinite(parsedRight)
    ? parsedRight
    : Math.max(0, Math.round(container.clientWidth - (anchor.offsetLeft + anchor.offsetWidth)));
  return { container, right, top, width, maxHeight };
}

export function computeCanvasRightRailGeometry(
  canvas: HTMLElement,
  composer: HTMLElement,
): RightRailGeometry | null {
  const canvasBox = canvas.getBoundingClientRect();
  const composerBox = composer.getBoundingClientRect();
  const rightGutter = canvasBox.right - composerBox.right;
  const width = Math.min(
    MAX_CANVAS_RAIL_WIDTH_PX,
    Math.floor(rightGutter - RIGHT_INSET_PX - GAP_PX),
  );
  if (width < 180) return null;
  const top = TOP_INSET_PX;
  const maxHeight = Math.floor(canvas.clientHeight - top - BOTTOM_MARGIN_PX);
  if (maxHeight < MIN_INLINE_HEIGHT_PX) return null;
  return { container: canvas, right: RIGHT_INSET_PX, top, width, maxHeight };
}

function readDetailsPanel(): HTMLElement | null {
  for (const panel of document.querySelectorAll<HTMLElement>(DETAILS_PANEL)) {
    if (panel.closest(HIDDEN) || panel.closest("[data-right-panel-surface-content]")) continue;
    if (panel.parentElement) return panel;
  }
  return null;
}

function readCanvasFallback(): {
  readonly canvas: HTMLElement;
  readonly composer: HTMLElement;
} | null {
  for (const canvas of document.querySelectorAll<HTMLElement>(CHAT_CANVAS)) {
    if (canvas.closest(HIDDEN) || canvas.closest("[data-right-panel-surface-content]")) continue;
    const composer = canvas.querySelector<HTMLElement>(COMPOSER_STACK);
    if (composer && !composer.closest(HIDDEN)) return { canvas, composer };
  }
  return null;
}

function sameGeometry(a: RightRailGeometry | null, b: RightRailGeometry | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.container === b.container &&
    a.right === b.right &&
    a.top === b.top &&
    a.width === b.width &&
    a.maxHeight === b.maxHeight
  );
}

let cachedGeometry: RightRailGeometry | null = null;

function readGeometry(allowCanvasFallback: boolean): RightRailGeometry | null {
  const panel = readDetailsPanel();
  let next: RightRailGeometry | null =
    panel && panel.parentElement ? computeRightRailGeometry(panel, panel.parentElement) : null;
  if (next === null && allowCanvasFallback) {
    const fallback = readCanvasFallback();
    if (fallback) next = computeCanvasRightRailGeometry(fallback.canvas, fallback.composer);
  }
  if (!sameGeometry(cachedGeometry, next)) cachedGeometry = next;
  return cachedGeometry;
}

function subscribeGeometry(allowCanvasFallback: boolean, notify: () => void): () => void {
  let activePanel: HTMLElement | undefined | null;
  let activeCanvas: HTMLElement | undefined | null;
  let activeComposer: HTMLElement | undefined | null;
  let lastNotified: RightRailGeometry | null | undefined;
  let stopResize: (() => void) | null = null;
  const observer = new MutationObserver(() => sync());

  function rebind(
    panel: HTMLElement | null,
    fallback: { readonly canvas: HTMLElement; readonly composer: HTMLElement } | null,
  ) {
    const nextCanvas = panel ? null : (fallback?.canvas ?? null);
    const nextComposer = panel ? null : (fallback?.composer ?? null);
    if (panel === activePanel && nextCanvas === activeCanvas && nextComposer === activeComposer) {
      return;
    }
    activePanel = panel;
    activeCanvas = nextCanvas;
    activeComposer = nextComposer;
    stopResize?.();
    stopResize = null;
    observer.disconnect();
    const options = { childList: true, attributes: true, attributeFilter: ATTRIBUTES };
    if (panel && panel.parentElement) {
      for (let node: HTMLElement | null = panel; node; node = node.parentElement) {
        observer.observe(node, options);
      }
      stopResize = observeResize([panel, panel.parentElement], sync);
      return;
    }
    if (nextCanvas && nextComposer) {
      for (let node: HTMLElement | null = nextComposer; node; node = node.parentElement) {
        observer.observe(node, options);
      }
      stopResize = observeResize([nextCanvas, nextComposer], sync);
      return;
    }
    observer.observe(document.body, { ...options, subtree: true });
  }

  function sync() {
    const panel = readDetailsPanel();
    const fallback = panel === null && allowCanvasFallback ? readCanvasFallback() : null;
    rebind(panel, fallback);
    const next = readGeometry(allowCanvasFallback);
    if (lastNotified === next) return;
    lastNotified = next;
    notify();
  }

  window.addEventListener("resize", sync);
  sync();
  return () => {
    window.removeEventListener("resize", sync);
    stopResize?.();
    observer.disconnect();
  };
}

const noGeometry = () => null;
const noSubscription = () => () => undefined;
const subscribeDetailsGeometry = (notify: () => void) => subscribeGeometry(false, notify);
const subscribeCanvasFallbackGeometry = (notify: () => void) => subscribeGeometry(true, notify);
const readDetailsGeometry = () => readGeometry(false);
const readCanvasFallbackGeometry = () => readGeometry(true);

export function useRightRailGeometry(
  active: boolean,
  allowCanvasFallback = false,
): RightRailGeometry | null {
  return useSyncExternalStore(
    !active
      ? noSubscription
      : allowCanvasFallback
        ? subscribeCanvasFallbackGeometry
        : subscribeDetailsGeometry,
    !active ? noGeometry : allowCanvasFallback ? readCanvasFallbackGeometry : readDetailsGeometry,
    noGeometry,
  );
}

export function RightRailTaskPortal({
  geometry,
  children,
}: {
  readonly geometry: RightRailGeometry;
  readonly children: ReactNode;
}) {
  return createPortal(
    <div data-custom-dock-right-rail-slot="true">
      <aside
        data-custom-dock-right-rail="inline"
        className="pointer-events-none isolate absolute z-20 flex flex-col gap-3"
        style={{
          right: geometry.right,
          top: geometry.top,
          width: geometry.width,
          maxHeight: geometry.maxHeight,
        }}
      >
        {children}
      </aside>
    </div>,
    geometry.container,
  );
}
