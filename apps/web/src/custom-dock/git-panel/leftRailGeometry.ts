import { useSyncExternalStore } from "react";

import { observeResize } from "../../lib/observeResize";

const SELECTOR = "[data-chat-canvas]";
const HIDDEN =
  '[data-chat-column-maximized-away="true"], [hidden], [inert], [data-right-panel-surface-content]';

export function gitRailPlacement(gutter: number, height: number) {
  if (gutter < 45 || height < 160) return null;
  const left = gutter >= 308 ? 80 : 8;
  const width = Math.min(232, Math.floor(gutter - left - 9));
  const density = width >= 198 && height >= 440 ? "card" : width >= 136 ? "label" : "icon";
  return { left, width, density } as const;
}

type Placement = NonNullable<ReturnType<typeof gitRailPlacement>> & {
  readonly canvas: HTMLElement;
};
let cached: Placement | null = null;

function findCanvas() {
  for (const canvas of document.querySelectorAll<HTMLElement>(SELECTOR)) {
    if (!canvas.closest(HIDDEN)) return canvas;
  }
  return null;
}

function readPlacement() {
  const canvas = findCanvas();
  const composer = canvas?.querySelector<HTMLElement>("[data-chat-composer-stack]");
  let next: Placement | null = null;
  if (canvas && composer) {
    const box = canvas.getBoundingClientRect();
    const gutter = composer.getBoundingClientRect().left - box.left;
    const placement = gitRailPlacement(gutter, box.height);
    if (placement) next = { ...placement, canvas };
  }
  if (
    next?.canvas !== cached?.canvas ||
    next?.left !== cached?.left ||
    next?.width !== cached?.width ||
    next?.density !== cached?.density
  )
    cached = next;
  return cached;
}

function subscribe(notify: () => void) {
  let observed: HTMLElement | null | undefined;
  let composer: HTMLElement | null | undefined;
  let last: Placement | null | undefined;
  let stopResize: (() => void) | undefined;
  const observer = new MutationObserver(sync);
  const options = {
    childList: true,
    attributes: true,
    attributeFilter: ["style", "inert", "hidden", "data-chat-column-maximized-away"],
  };

  function sync() {
    const canvas = findCanvas();
    const stack = canvas?.querySelector<HTMLElement>("[data-chat-composer-stack]") ?? null;
    if (canvas !== observed || stack !== composer) {
      observed = canvas;
      composer = stack;
      observer.disconnect();
      stopResize?.();
      if (canvas && stack) {
        // Watch the mount and layout ancestors, not the streaming message subtree.
        for (let node: HTMLElement | null = stack; node; node = node.parentElement) {
          observer.observe(node, options);
        }
        stopResize = observeResize([canvas, stack], sync);
      } else {
        observer.observe(document.body, { ...options, subtree: true });
      }
    }
    const next = readPlacement();
    if (last !== next) {
      last = next;
      notify();
    }
  }

  window.addEventListener("resize", sync);
  sync();
  return () => {
    stopResize?.();
    observer.disconnect();
    window.removeEventListener("resize", sync);
  };
}

const unavailable = () => null;
export function useGitRailPlacement() {
  return useSyncExternalStore(subscribe, readPlacement, unavailable);
}
