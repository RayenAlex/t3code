import { useRef } from "react";

const ROLL_MS = 320;
const ROLL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const LEADING_NINE = 0;
const HOME = 1;
const TRAILING_ZERO = 11;
const REEL_ROWS = 12;

type TextSlot = { readonly node: HTMLElement };
type ReelSlot = { readonly column: HTMLElement; index: number };
type Slot = TextSlot | ReelSlot;

const NO_DIGITS = {
  setRolling() {},
  setLocale() {},
  dispose() {},
};

function localeDigits(locale: string): readonly string[] {
  const format = new Intl.NumberFormat(locale, { useGrouping: false });
  return Array.from({ length: 10 }, (_, digit) => format.format(digit));
}

function reducedMotion(): boolean {
  return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function isReel(slot: Slot): slot is ReelSlot {
  return "column" in slot;
}

function shownDigit(slot: ReelSlot): number {
  return (slot.index - HOME + 10) % 10;
}

function reelFrame(digits: readonly string[]): { frame: HTMLElement; column: HTMLElement } {
  const frame = document.createElement("span");
  frame.dataset.rateReel = "true";
  frame.style.cssText =
    "display:inline-block;overflow:hidden;height:1lh;vertical-align:top;text-align:center";
  const column = document.createElement("span");
  column.dataset.rateColumn = "true";
  column.style.cssText = "display:block";
  for (const glyph of [digits[9]!, ...digits, digits[0]!]) {
    const row = document.createElement("span");
    row.textContent = glyph;
    row.style.cssText = "display:block;height:1lh";
    column.append(row);
  }
  frame.append(column);
  return { frame, column };
}

export function createRateDigits(host: HTMLElement) {
  const value = host.querySelector<HTMLElement>("[data-rate-value]");
  const visual = host.querySelector<HTMLElement>("[data-rate-visual]");
  if (value === null || visual === null) return NO_DIGITS;

  let locale: string | null = null;
  let digits: readonly string[] = [];
  let mask = "";
  let slots: readonly Slot[] = [];
  let rolling = false;
  const settleTimers = new Set<ReturnType<typeof setTimeout>>();

  const clearTimers = () => {
    for (const timer of settleTimers) clearTimeout(timer);
    settleTimers.clear();
  };

  const place = (slot: ReelSlot, index: number, animate: boolean) => {
    slot.index = index;
    slot.column.dataset.rateIndex = String(index);
    slot.column.style.transition =
      animate && rolling && !reducedMotion() ? `transform ${ROLL_MS}ms ${ROLL_EASING}` : "none";
    slot.column.style.transform = `translateY(calc(${-index} * 100% / ${REEL_ROWS}))`;
    slot.column.style.willChange = animate && rolling ? "transform" : "";
    const home = index === TRAILING_ZERO ? HOME : index === LEADING_NINE ? 9 + HOME : null;
    if (home === null) return;
    const timer = setTimeout(() => {
      settleTimers.delete(timer);
      if (slot.index === index) place(slot, home, false);
    }, ROLL_MS + 40);
    settleTimers.add(timer);
  };

  const neighbourIndex = (slot: ReelSlot, digit: number) => {
    const shown = shownDigit(slot);
    if (digit === (shown + 1) % 10 && slot.index < TRAILING_ZERO) return slot.index + 1;
    if (digit === (shown + 9) % 10 && slot.index > LEADING_NINE) return slot.index - 1;
    return digit + HOME;
  };

  const render = (animate: boolean) => {
    const chars = Array.from(value.textContent ?? "");
    const nextMask = chars.map((char) => (digits.includes(char) ? "#" : char)).join("");
    if (nextMask === mask) {
      let position = 0;
      for (const slot of slots) {
        if (!isReel(slot)) {
          position += Array.from(slot.node.textContent ?? "").length;
          continue;
        }
        const digit = digits.indexOf(chars[position]!);
        position += 1;
        if (digit >= 0 && digit !== shownDigit(slot))
          place(slot, neighbourIndex(slot, digit), animate);
      }
      return;
    }
    mask = nextMask;
    clearTimers();
    const nextSlots: Slot[] = [];
    const nodes: HTMLElement[] = [];
    let pending = "";
    const flush = () => {
      if (pending === "") return;
      const node = document.createElement("span");
      node.dataset.rateText = "true";
      node.textContent = pending;
      nextSlots.push({ node });
      nodes.push(node);
      pending = "";
    };
    for (const char of chars) {
      const digit = digits.indexOf(char);
      if (digit < 0) {
        pending += char;
        continue;
      }
      flush();
      const { frame, column } = reelFrame(digits);
      const slot: ReelSlot = { column, index: -1 };
      nextSlots.push(slot);
      nodes.push(frame);
      place(slot, digit + HOME, false);
    }
    flush();
    slots = nextSlots;
    visual.replaceChildren(...nodes);
  };

  const observer = new MutationObserver(() => render(true));
  observer.observe(value, { characterData: true, childList: true, subtree: true });
  render(false);

  return {
    setRolling(next: boolean) {
      if (rolling === next) return;
      rolling = next;
      if (next) return;
      clearTimers();
      for (const slot of slots) {
        if (isReel(slot)) place(slot, shownDigit(slot) + HOME, false);
      }
    },
    setLocale(next: string) {
      if (locale === next) return;
      locale = next;
      digits = localeDigits(next);
      mask = "";
      render(false);
    },
    dispose() {
      observer.disconnect();
      clearTimers();
      visual.replaceChildren();
    },
  };
}

export type RateDigits = ReturnType<typeof createRateDigits>;

export function useRateDigitsRef(apply: (digits: RateDigits) => void) {
  const entryRef = useRef<{ node: HTMLElement; digits: RateDigits } | null>(null);

  return (node: HTMLElement | null) => {
    if (node === null) return;
    let entry = entryRef.current;
    if (entry === null || entry.node !== node) {
      entry?.digits.dispose();
      entry = { node, digits: createRateDigits(node) };
      entryRef.current = entry;
    }
    apply(entry.digits);
    return () => {
      queueMicrotask(() => {
        if (entryRef.current === entry && !node.isConnected) {
          entry.digits.dispose();
          entryRef.current = null;
        }
      });
    };
  };
}
