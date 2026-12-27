import { useSyncExternalStore } from "react";

import { observeResize } from "~/lib/observeResize";

export type ComposerPartnerPlacement = "gutter" | "footer" | "collapsed";

/** The pet's column beside the composer card: its width, the gap that keeps it off the card, and its height. */
export const PARTNER_GUTTER_WIDTH = 102;
export const PARTNER_GUTTER_GAP = 10;
const PARTNER_GUTTER_HEIGHT = 144;

const STACK = '[data-chat-composer-stack="true"]';
const LEFT_GIT_RAIL = "[data-custom-dock-left-git]";
const GUTTER_PET = '[data-partner-pet="gutter"]';
const HERO_HEADLINE = '[data-chat-composer-hero-headline="true"]';

interface PlacementInput {
  readonly form: HTMLElement | null;
  readonly mobileViewport: boolean;
  readonly collapsed: boolean;
}

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

const overlaps = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Where the pet fits: the blank space beside the card once the lane's own inset is left clear, clear of the left git rail. */
function readComposerPartnerPlacement(form: HTMLElement): ComposerPartnerPlacement {
  const stack = form.closest<HTMLElement>(STACK);
  const canvas = form.closest<HTMLElement>("[data-chat-canvas]");
  const lane = stack?.closest<HTMLElement>(".chat-composer-lane") ?? stack?.parentElement ?? null;
  if (stack === null || canvas === null || lane === null) return "footer";
  const document = canvas.ownerDocument;
  const view = document.defaultView;
  if (view === null || document.documentElement.dataset.chatWidth === "full") return "footer";
  const card = (
    form.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]') ?? form
  ).getBoundingClientRect();
  const laneStart =
    lane.getBoundingClientRect().left +
    (Number.parseFloat(view.getComputedStyle(lane).paddingLeft) || 0);
  if (card.left - laneStart < PARTNER_GUTTER_WIDTH + PARTNER_GUTTER_GAP) return "footer";
  const pet: Box = {
    left: card.left - PARTNER_GUTTER_WIDTH - PARTNER_GUTTER_GAP,
    right: card.left - PARTNER_GUTTER_GAP,
    top: card.bottom - PARTNER_GUTTER_HEIGHT,
    bottom: card.bottom,
  };
  if (pet.top < canvas.getBoundingClientRect().top) return "footer";
  for (const rail of canvas.querySelectorAll<HTMLElement>(LEFT_GIT_RAIL)) {
    if (
      rail.checkVisibility({ visibilityProperty: true }) &&
      overlaps(pet, rail.getBoundingClientRect())
    ) {
      return "footer";
    }
  }
  return "gutter";
}

interface PlacementStore {
  readonly getSnapshot: () => ComposerPartnerPlacement;
  readonly subscribe: (notify: () => void) => () => void;
}

/** One store per composer form, so a caller that rebuilds its input object never rebuilds the observers. */
const stores = new WeakMap<HTMLElement, PlacementStore>();

/** Whether a batch of mutations added or removed an element matching `selector`, anywhere inside what was watched. */
function touchesSelector(records: ReadonlyArray<MutationRecord>, selector: string): boolean {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) {
        return true;
      }
    }
    for (const node of record.removedNodes) {
      if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) {
        return true;
      }
    }
  }
  return false;
}

const touchesLeftGitRail = (records: ReadonlyArray<MutationRecord>) =>
  touchesSelector(records, LEFT_GIT_RAIL);

const touchesPopupAnchor = (records: ReadonlyArray<MutationRecord>) =>
  touchesSelector(records, `${GUTTER_PET}, ${HERO_HEADLINE}`);

function observeComposerPartnerPlacement(form: HTMLElement, sync: () => void): () => void {
  const stack = form.closest<HTMLElement>(STACK);
  const canvas = form.closest<HTMLElement>("[data-chat-canvas]");
  const lane = stack?.closest<HTMLElement>(".chat-composer-lane") ?? stack?.parentElement ?? null;
  const view = canvas?.ownerDocument.defaultView ?? null;
  if (stack === null || canvas === null || lane === null || view === null) return () => {};
  const root = canvas.ownerDocument.documentElement;
  let stopResize: (() => void) | null = null;
  const changed = (records: ReadonlyArray<MutationRecord>) => {
    // Only a rail that appeared, went away or moved is worth a read; the timeline's own churn is not.
    const relevant =
      records.some((record) => record.type === "attributes") || touchesLeftGitRail(records);
    if (!relevant) return;
    watch();
    sync();
  };
  const observer = new MutationObserver(changed);
  const watch = () => {
    observer.disconnect();
    stopResize?.();
    // The canvas is watched whole for a rail added anywhere in it; the check on each batch is a
    // query, not a layout read, so the timeline appending messages costs nothing.
    observer.observe(canvas, { childList: true, subtree: true });
    observer.observe(root, { attributes: true, attributeFilter: ["data-chat-width"] });
    const rails = Array.from(canvas.querySelectorAll<HTMLElement>(LEFT_GIT_RAIL));
    for (const rail of rails) {
      observer.observe(rail, { attributes: true, attributeFilter: ["style", "class"] });
    }
    stopResize = observeResize([canvas, lane, stack, form, ...rails], () => sync());
  };
  const onResize = () => sync();
  watch();
  view.addEventListener("resize", onResize);
  return () => {
    observer.disconnect();
    stopResize?.();
    stopResize = null;
    view.removeEventListener("resize", onResize);
  };
}

function placementStore(form: HTMLElement): PlacementStore {
  const existing = stores.get(form);
  if (existing !== undefined) return existing;
  let placement = readComposerPartnerPlacement(form);
  const listeners = new Set<() => void>();
  let stop: (() => void) | null = null;
  const read = () => {
    const next = readComposerPartnerPlacement(form);
    if (next === placement) return;
    placement = next;
    for (const notify of listeners) notify();
  };
  const store: PlacementStore = {
    getSnapshot: () => placement,
    subscribe: (notify) => {
      listeners.add(notify);
      stop ??= observeComposerPartnerPlacement(form, read);
      read();
      return () => {
        listeners.delete(notify);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
      };
    },
  };
  stores.set(form, store);
  return store;
}

const WITHOUT_FORM: PlacementStore = {
  getSnapshot: () => "footer",
  subscribe: () => () => {},
};

/** Where the pet is drawn: the gutter when it fits beside the card, else wherever the composer keeps room for it. */
export function useComposerPartnerPlacement(input: PlacementInput): ComposerPartnerPlacement {
  const { form } = input;
  const store = form === null ? WITHOUT_FORM : placementStore(form);
  const measured = useSyncExternalStore(store.subscribe, store.getSnapshot);
  if (input.collapsed) return "collapsed";
  if (form === null || input.mobileViewport) return "footer";
  return measured;
}

/** The one element the pet's trigger renders into; a slot takes it in without remounting the trigger. */
export function createPartnerTriggerHost(): HTMLElement {
  const host = document.createElement("span");
  host.style.display = "contents";
  return host;
}

/** A slot's ref: while its placement is the one in use, the slot holds the trigger host, and focus inside it survives the move. */
export function bindPartnerTriggerSlot(host: HTMLElement, active: boolean) {
  return (node: HTMLElement | null) => {
    if (node === null || !active || host.parentNode === node) return;
    const document = node.ownerDocument;
    const focused = host.contains(document.activeElement)
      ? (document.activeElement as HTMLElement | null)
      : null;
    node.appendChild(host);
    focused?.focus({ preventScroll: true });
  };
}

/**
 * What the picker must clear from above: whichever of the composer stack, the standing pet (its
 * bubble included) and the draft headline starts highest. The stack is shorter than the pet when
 * no status strip sits on it, and the headline is laid out above the stack altogether.
 */
export function composerPartnerPopupAnchor(stack: HTMLElement): HTMLElement {
  let anchor: HTMLElement = stack;
  let top = stack.getBoundingClientRect().top;
  for (const candidate of [
    stack.querySelector<HTMLElement>(GUTTER_PET),
    stack.querySelector<HTMLElement>(HERO_HEADLINE),
  ]) {
    if (candidate === null || !candidate.checkVisibility({ visibilityProperty: true })) continue;
    const candidateTop = candidate.getBoundingClientRect().top;
    if (candidateTop < top) {
      anchor = candidate;
      top = candidateTop;
    }
  }
  return anchor;
}

/** The popup's left edge: the pet's own in the gutter, the stack's elsewhere, whichever of them anchors it. */
export function composerPartnerPopupAlignOffset(
  anchor: HTMLElement,
  placement: ComposerPartnerPlacement,
): number {
  if (placement !== "gutter") return 0;
  return anchor.matches(GUTTER_PET) ? 0 : -PARTNER_GUTTER_WIDTH - PARTNER_GUTTER_GAP;
}

interface AnchorStore {
  readonly getSnapshot: () => HTMLElement | null;
  readonly subscribe: (notify: () => void) => () => void;
}

const anchorStores = new WeakMap<HTMLElement, AnchorStore>();

function observeComposerPartnerPopupAnchor(stack: HTMLElement, sync: () => void): () => void {
  let stopResize: (() => void) | null = null;
  const watch = () => {
    stopResize?.();
    const targets: HTMLElement[] = [stack];
    for (const selector of [GUTTER_PET, HERO_HEADLINE]) {
      const candidate = stack.querySelector<HTMLElement>(selector);
      if (candidate !== null) targets.push(candidate);
    }
    stopResize = observeResize(targets, sync);
  };
  const observer = new MutationObserver((records) => {
    const relevant =
      records.some((record) => record.type === "attributes") || touchesPopupAnchor(records);
    if (!relevant) return;
    watch();
    sync();
  });
  observer.observe(stack, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "class"],
  });
  watch();
  return () => {
    observer.disconnect();
    stopResize?.();
    stopResize = null;
  };
}

function popupAnchorStore(stack: HTMLElement): AnchorStore {
  const existing = anchorStores.get(stack);
  if (existing !== undefined) return existing;
  let anchor: HTMLElement = stack;
  const listeners = new Set<() => void>();
  let stop: (() => void) | null = null;
  const read = () => {
    const next = composerPartnerPopupAnchor(stack);
    if (next === anchor) return;
    anchor = next;
    for (const notify of listeners) notify();
  };
  const store: AnchorStore = {
    getSnapshot: () => anchor,
    subscribe: (notify) => {
      listeners.add(notify);
      stop ??= observeComposerPartnerPopupAnchor(stack, read);
      read();
      return () => {
        listeners.delete(notify);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
      };
    },
  };
  anchorStores.set(stack, store);
  return store;
}

const WITHOUT_STACK: AnchorStore = {
  getSnapshot: () => null,
  subscribe: () => () => {},
};

/** Live anchor committed in the DOM, never selecting a soon-to-unmount gutter pet when leaving the gutter. */
export function useComposerPartnerPopupAnchor(
  stack: HTMLElement | null,
  placement: ComposerPartnerPlacement,
  open: boolean,
): HTMLElement | null {
  const store = stack !== null && open ? popupAnchorStore(stack) : WITHOUT_STACK;
  const measured = useSyncExternalStore(store.subscribe, store.getSnapshot);
  if (stack === null) return null;
  if (!open) return stack;
  if (measured === null || !measured.isConnected) return stack;
  if (placement !== "gutter" && measured.matches(GUTTER_PET)) return stack;
  return measured;
}
