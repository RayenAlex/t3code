export const RATE_SPRING_OMEGA = 12;
export const RATE_SPRING_VALUE_EPSILON = 0.05;
export const RATE_SPRING_VELOCITY_EPSILON = 0.4;
export const RATE_SPRING_MAX_FRAME_DT_SECONDS = 0.05;

export const RATE_ROLL_MS = 320;
export const RATE_ROLL_EASING: readonly [number, number, number, number] = [0.22, 1, 0.36, 1];
export const RATE_REEL_LEADING_NINE = 0;
export const RATE_REEL_HOME = 1;
export const RATE_REEL_TRAILING_ZERO = 11;
export const RATE_REEL_ROWS = 12;

export const RATE_REEL_DIGITS: readonly string[] = ["9", ..."0123456789", "0"];

export type RateSpringStep = {
  readonly position: number;
  readonly velocity: number;
  readonly done: boolean;
  readonly write: boolean;
};

export function stepRateSpring(input: {
  readonly position: number;
  readonly velocity: number;
  readonly target: number;
  readonly dtSeconds: number;
}): RateSpringStep {
  const dt = Math.min(RATE_SPRING_MAX_FRAME_DT_SECONDS, Math.max(0.001, input.dtSeconds));
  const delta = input.position - input.target;
  const decay = Math.exp(-RATE_SPRING_OMEGA * dt);
  const slope = input.velocity + RATE_SPRING_OMEGA * delta;
  const nextPosition = input.target + (delta + slope * dt) * decay;
  const velocity = (input.velocity - RATE_SPRING_OMEGA * slope * dt) * decay;
  const done =
    Math.abs(nextPosition - input.target) < RATE_SPRING_VALUE_EPSILON &&
    Math.abs(velocity) < RATE_SPRING_VELOCITY_EPSILON;
  if (done) {
    return { position: input.target, velocity: 0, done: true, write: true };
  }
  return {
    position: nextPosition,
    velocity,
    done: false,
    write: Math.round(input.position * 10) !== Math.round(nextPosition * 10),
  };
}

export type RateSpringScheduler = {
  readonly scheduleFrame: (callback: (nowMs: number) => void) => unknown;
  readonly cancelFrame: (handle: unknown) => void;
  readonly now: () => number;
  readonly isReducedMotion?: () => boolean;
};

export type RateSpringController = {
  readonly setTarget: (
    target: number | null,
    onUpdate: (value: number | null) => void,
    immediate?: boolean,
  ) => void;
  readonly getPosition: () => number | null;
  readonly isAnimating: () => boolean;
  readonly pause: () => void;
  readonly dispose: () => void;
};

export function createRateSpringController(scheduler: RateSpringScheduler): RateSpringController {
  let target: number | null = null;
  let position: number | null = null;
  let velocity = 0;
  let lastTime = 0;
  let frameHandle: unknown;
  let onUpdate: ((value: number | null) => void) | undefined;

  const reducedMotion = () => scheduler.isReducedMotion?.() === true;

  const stop = () => {
    if (frameHandle !== undefined) {
      scheduler.cancelFrame(frameHandle);
      frameHandle = undefined;
    }
  };

  const emit = (value: number | null) => {
    onUpdate?.(value === null ? null : Math.max(0, value));
  };

  const snap = () => {
    position = target;
    velocity = 0;
    emit(position);
  };

  const tick = (nowMs: number) => {
    frameHandle = undefined;
    if (target === null || position === null || reducedMotion()) {
      snap();
      return;
    }
    const dtSeconds = (nowMs - lastTime) / 1000;
    lastTime = nowMs;
    const next = stepRateSpring({ position, velocity, target, dtSeconds });
    position = next.position;
    velocity = next.velocity;
    if (next.done) {
      snap();
      return;
    }
    if (next.write) emit(position);
    frameHandle = scheduler.scheduleFrame(tick);
  };

  const startFrame = () => {
    lastTime = scheduler.now();
    frameHandle = scheduler.scheduleFrame(tick);
  };

  return {
    setTarget(nextTarget, nextOnUpdate, immediate = false) {
      onUpdate = nextOnUpdate;
      target = nextTarget;
      if (
        immediate ||
        target === null ||
        position === null ||
        reducedMotion() ||
        Math.abs(position - target) < RATE_SPRING_VALUE_EPSILON
      ) {
        stop();
        snap();
        return;
      }
      if (frameHandle === undefined) startFrame();
    },
    getPosition: () => position,
    isAnimating: () => frameHandle !== undefined,
    pause: stop,
    dispose: stop,
  };
}

const ASCII_DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export function localeDigitGlyphs(locale?: string): readonly string[] {
  const format =
    locale === undefined
      ? new Intl.NumberFormat(undefined, { useGrouping: false })
      : new Intl.NumberFormat(locale, { useGrouping: false });
  const glyphs = Array.from({ length: 10 }, (_, digit) => format.format(digit));
  if (new Set(glyphs).size !== 10 || glyphs.some((g) => g.length === 0)) {
    return ASCII_DIGITS;
  }
  return glyphs;
}

export function getLocaleDigits(locale?: string): readonly string[] {
  return localeDigitGlyphs(locale);
}

export type RateRollSlot =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "digit";
      readonly digit: number;
      readonly glyph: string;
      readonly digitGlyphs: readonly string[];
    };

export function parseRateRollSlots(
  text: string,
  options?: { readonly digitGlyphs?: readonly string[]; readonly locale?: string },
): RateRollSlot[] {
  const digitGlyphs = options?.digitGlyphs ?? localeDigitGlyphs(options?.locale);
  const glyphs = digitGlyphs.length === 10 ? digitGlyphs : ASCII_DIGITS;
  const slots: RateRollSlot[] = [];
  let pendingText = "";
  for (const char of Array.from(text)) {
    const digit = glyphs.indexOf(char);
    if (digit === -1) {
      pendingText += char;
      continue;
    }
    if (pendingText !== "") {
      slots.push({ kind: "text", text: pendingText });
      pendingText = "";
    }
    slots.push({ kind: "digit", digit, glyph: char, digitGlyphs: glyphs });
  }
  if (pendingText !== "") slots.push({ kind: "text", text: pendingText });
  return slots;
}

export type KeyedRateRollSlot =
  | { readonly kind: "text"; readonly key: string; readonly text: string }
  | { readonly kind: "digit"; readonly key: string; readonly digit: number };

export function parseKeyedRateRollSlots(text: string, locale?: string): KeyedRateRollSlot[] {
  const parsed = parseRateRollSlots(text, { digitGlyphs: getLocaleDigits(locale) });
  const totalDigits = parsed.filter((slot) => slot.kind === "digit").length;
  const out: KeyedRateRollSlot[] = [];
  let digitIndex = 0;
  let textIndex = 0;
  for (const slot of parsed) {
    if (slot.kind === "digit") {
      out.push({
        kind: "digit",
        key: `digit-r-${totalDigits - 1 - digitIndex}`,
        digit: slot.digit,
      });
      digitIndex++;
    } else {
      out.push({ kind: "text", key: `text-${textIndex++}`, text: slot.text });
    }
  }
  return out;
}

export function rateReelShownDigit(index: number): number {
  "worklet";
  return (((Math.round(index) - RATE_REEL_HOME) % 10) + 10) % 10;
}

export function nextRateReelIndex(currentIndex: number, nextDigit: number): number {
  "worklet";
  const base = Math.max(0, Math.min(RATE_REEL_TRAILING_ZERO, Math.round(currentIndex)));
  const shown = rateReelShownDigit(base);
  const target = ((Math.round(nextDigit) % 10) + 10) % 10;
  if (target === (shown + 1) % 10 && base < RATE_REEL_TRAILING_ZERO) {
    return base + 1;
  }
  if (target === (shown + 9) % 10 && base > RATE_REEL_LEADING_NINE) {
    return base - 1;
  }
  return target + RATE_REEL_HOME;
}

export function rateReelResetHomeIndex(index: number): number | null {
  "worklet";
  if (index === RATE_REEL_TRAILING_ZERO) return RATE_REEL_HOME;
  if (index === RATE_REEL_LEADING_NINE) return 9 + RATE_REEL_HOME;
  return null;
}

export type RateReelStep = {
  readonly targetIndex: number;
  readonly settledIndex: number;
  readonly resetHomeIndex: number | null;
};

export function resolveRateReelStep(currentIndex: number, nextDigit: number): RateReelStep {
  const targetIndex = nextRateReelIndex(currentIndex, nextDigit);
  const resetHomeIndex = rateReelResetHomeIndex(targetIndex);
  return {
    targetIndex,
    settledIndex: resetHomeIndex ?? targetIndex,
    resetHomeIndex,
  };
}

export function rateRollDurationMs(reducedMotion = false): number {
  return reducedMotion ? 0 : RATE_ROLL_MS;
}

const FIXED_RATE_FORMATTERS = new Map<string, Intl.NumberFormat>();

export function formatRollingRateNumber(
  value: number,
  estimated: boolean,
  locale?: string,
): string {
  let formatter = FIXED_RATE_FORMATTERS.get(locale ?? "");
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    FIXED_RATE_FORMATTERS.set(locale ?? "", formatter);
  }
  const prefix = estimated ? "~" : "";
  return `${prefix}${formatter.format(Number.isFinite(value) ? Math.max(0, value) : 0)}`;
}

export const RATE_HERO_FULL_SCALE = 300;

export function rateHeroBarPercent(rate: number | null): number | null {
  if (rate === null || !Number.isFinite(rate)) return null;
  return Math.min(96, Math.max(4, (Math.max(0, rate) / RATE_HERO_FULL_SCALE) * 100));
}

export type RateTransitionPhase = "rest-closed" | "opening" | "rest-open" | "closing";

export type RateTransitionTimerScheduler = {
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
};

export type RateTransitionMachine = {
  readonly getPhase: () => RateTransitionPhase;
  readonly subscribe: (listener: () => void) => () => void;
  readonly sync: (open: boolean, reducedMotion: boolean, enterMsOverride?: number) => void;
  readonly dispose: () => void;
};

/**
 * Tracks rate-card enter/exit transition windows outside React so consumers can freeze rolling
 * springs & JS streaming ticks until the compositor morph finishes (and resume them afterwards).
 * `sync` is idempotent and safe to call on every commit.
 */
export function createRateTransitionMachine(input: {
  readonly initialOpen: boolean;
  readonly reducedMotion: boolean;
  readonly enterMs?: number;
  readonly exitMs?: number;
  readonly scheduler: RateTransitionTimerScheduler;
}): RateTransitionMachine {
  const enterMs = input.enterMs ?? 420;
  const exitMs = input.exitMs ?? 340;
  let activeEnterMs = enterMs;
  let open = input.initialOpen;
  let reduced = input.reducedMotion;
  let phase: RateTransitionPhase = reduced
    ? open
      ? "rest-open"
      : "rest-closed"
    : open
      ? "opening"
      : "rest-closed";
  let timer: unknown = null;
  const listeners = new Set<() => void>();

  const clearTimer = () => {
    if (timer !== null) {
      input.scheduler.clearTimeout(timer);
      timer = null;
    }
  };

  const setPhase = (next: RateTransitionPhase) => {
    if (phase === next) return;
    phase = next;
    for (const listener of listeners) listener();
  };

  const schedule = (ms: number, target: RateTransitionPhase) => {
    clearTimer();
    timer = input.scheduler.setTimeout(() => {
      timer = null;
      setPhase(target);
    }, ms);
  };

  if (phase === "opening") schedule(enterMs, "rest-open");

  const resumePendingTimer = () => {
    if (timer !== null || reduced) return;
    if (phase === "opening") schedule(activeEnterMs, "rest-open");
    else if (phase === "closing") schedule(exitMs, "rest-closed");
  };

  return {
    getPhase: () => phase,
    subscribe: (listener) => {
      listeners.add(listener);
      resumePendingTimer();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) clearTimer();
      };
    },
    sync: (nextOpen, nextReduced, enterMsOverride) => {
      if (nextOpen === open && nextReduced === reduced) {
        if (listeners.size > 0) resumePendingTimer();
        return;
      }
      const wasOpen = open;
      open = nextOpen;
      reduced = nextReduced;
      clearTimer();
      if (reduced) {
        setPhase(open ? "rest-open" : "rest-closed");
        return;
      }
      if (open) {
        activeEnterMs = enterMsOverride ?? enterMs;
        setPhase("opening");
        schedule(activeEnterMs, "rest-open");
        return;
      }
      if (wasOpen || phase === "rest-open" || phase === "opening") {
        setPhase("closing");
        schedule(exitMs, "rest-closed");
      } else {
        setPhase("rest-closed");
      }
    },
    dispose: () => {
      clearTimer();
      listeners.clear();
    },
  };
}
