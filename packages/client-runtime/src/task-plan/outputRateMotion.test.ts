import { expect, it } from "vite-plus/test";

import {
  RATE_REEL_HOME,
  RATE_REEL_LEADING_NINE,
  RATE_REEL_TRAILING_ZERO,
  RATE_ROLL_EASING,
  RATE_ROLL_MS,
  createRateSpringController,
  createRateTransitionMachine,
  formatRollingRateNumber,
  localeDigitGlyphs,
  nextRateReelIndex,
  parseKeyedRateRollSlots,
  parseRateRollSlots,
  rateHeroBarPercent,
  rateReelResetHomeIndex,
  rateReelShownDigit,
  rateRollDurationMs,
  stepRateSpring,
} from "./outputRateMotion.ts";

function makeManualScheduler() {
  let nowMs = 1_000;
  let nextId = 1;
  const queue = new Map<number, (now: number) => void>();
  return {
    advance(ms: number) {
      nowMs += ms;
      const pending = [...queue.entries()];
      queue.clear();
      for (const [, callback] of pending) callback(nowMs);
    },
    pendingCount: () => queue.size,
    hooks: {
      scheduleFrame: (callback: (now: number) => void) => {
        const id = nextId++;
        queue.set(id, callback);
        return id;
      },
      cancelFrame: (handle: unknown) => {
        if (typeof handle === "number") queue.delete(handle);
      },
      now: () => nowMs,
    },
  };
}

it("converges a critically damped spring to tenths steps and stops with zero pending frames", () => {
  const clock = makeManualScheduler();
  const written: number[] = [];
  const controller = createRateSpringController(clock.hooks);

  controller.setTarget(
    100,
    (value) => {
      if (value !== null) written.push(value);
    },
    true,
  );
  expect(controller.getPosition()).toBe(100);
  expect(controller.isAnimating()).toBe(false);
  expect(clock.pendingCount()).toBe(0);

  controller.setTarget(183.3, (value) => {
    if (value !== null) written.push(value);
  });
  expect(controller.isAnimating()).toBe(true);
  let frames = 0;
  while (controller.isAnimating() && frames < 300) {
    clock.advance(1000 / 60);
    frames++;
  }

  expect(controller.isAnimating()).toBe(false);
  expect(clock.pendingCount()).toBe(0);
  expect(controller.getPosition()).toBe(183.3);
  expect(written.length).toBeGreaterThan(1);
  expect(written[0]).toBe(100);
  expect(written.at(-1)).toBe(183.3);
  for (let i = 1; i < written.length; i++) {
    expect(written[i]!).toBeGreaterThan(written[i - 1]!);
  }
  for (let i = 1; i < written.length - 1; i++) {
    expect(Math.round(written[i]! * 10)).toBeGreaterThan(Math.round(written[i - 1]! * 10));
  }
  expect(Math.round(written.at(-1)! * 10)).toBeGreaterThanOrEqual(Math.round(written.at(-2)! * 10));
  expect(formatRollingRateNumber(written.at(-2)!, false)).toMatch(/^~?\d+\.\d$/u);

  const settledCount = written.length;
  clock.advance(2000);
  expect(written).toHaveLength(settledCount);
  expect(clock.pendingCount()).toBe(0);
  controller.dispose();
});

it("snaps immediately on immediate=true, target=null, or reduced motion without scheduling frames", () => {
  const clock = makeManualScheduler();
  let reduced = false;
  const values: Array<number | null> = [];
  const controller = createRateSpringController({
    ...clock.hooks,
    isReducedMotion: () => reduced,
  });

  controller.setTarget(50, (v) => values.push(v));
  expect(values.at(-1)).toBe(50);
  expect(controller.isAnimating()).toBe(false);

  controller.setTarget(200, (v) => values.push(v));
  expect(controller.isAnimating()).toBe(true);
  controller.setTarget(80, (v) => values.push(v), true);
  expect(controller.isAnimating()).toBe(false);
  expect(values.at(-1)).toBe(80);
  expect(clock.pendingCount()).toBe(0);

  controller.setTarget(null, (v) => values.push(v));
  expect(values.at(-1)).toBeNull();
  expect(controller.getPosition()).toBeNull();
  expect(controller.isAnimating()).toBe(false);

  controller.setTarget(40, (v) => values.push(v));
  reduced = true;
  controller.setTarget(90, (v) => values.push(v));
  expect(values.at(-1)).toBe(90);
  expect(controller.isAnimating()).toBe(false);
  expect(clock.pendingCount()).toBe(0);
  controller.dispose();
});

it("cancels in-flight spring frames on dispose and ignores dt spikes beyond 50ms", () => {
  const clock = makeManualScheduler();
  const controller = createRateSpringController(clock.hooks);
  const first = stepRateSpring({ position: 0, velocity: 0, target: 100, dtSeconds: 0.5 });
  const capped = stepRateSpring({ position: 0, velocity: 0, target: 100, dtSeconds: 0.05 });
  expect(first.position).toBe(capped.position);

  controller.setTarget(0, () => {}, true);
  controller.setTarget(100, () => {});
  expect(controller.isAnimating()).toBe(true);
  controller.dispose();
  expect(controller.isAnimating()).toBe(false);
  expect(clock.pendingCount()).toBe(0);
});

it("formats rolling numbers with a fixed decimal digit so .0 boundaries keep the same slot mask", () => {
  expect(formatRollingRateNumber(183.14, false)).toBe("183.1");
  expect(formatRollingRateNumber(183.04, false)).toBe("183.0");
  expect(formatRollingRateNumber(182.95, false)).toBe("183.0");
  expect(formatRollingRateNumber(182.94, false)).toBe("182.9");
  expect(formatRollingRateNumber(183.0, true)).toBe("~183.0");
  expect(formatRollingRateNumber(1234.5, false)).toMatch(/1.234,5|1,234\.5/u);

  const maskOf = (text: string) =>
    parseRateRollSlots(text)
      .map((slot) => (slot.kind === "digit" ? "#" : slot.text))
      .join("");
  const a = maskOf(formatRollingRateNumber(183.1, false));
  const b = maskOf(formatRollingRateNumber(183.0, false));
  const c = maskOf(formatRollingRateNumber(182.9, false));
  expect(maskOf("183.0")).toBe("###.#");
  expect(a).toBe("###.#");
  expect(b).toBe(a);
  expect(c).toBe(a);
});

it("parses static segments, digit reel slots, prefixes, separators, and locale digits", () => {
  const slots = parseRateRollSlots("~1,234.5 tok/s", { digitGlyphs: localeDigitGlyphs("en-US") });
  expect(slots).toEqual([
    { kind: "text", text: "~" },
    { kind: "digit", digit: 1, glyph: "1", digitGlyphs: localeDigitGlyphs("en-US") },
    { kind: "text", text: "," },
    { kind: "digit", digit: 2, glyph: "2", digitGlyphs: localeDigitGlyphs("en-US") },
    { kind: "digit", digit: 3, glyph: "3", digitGlyphs: localeDigitGlyphs("en-US") },
    { kind: "digit", digit: 4, glyph: "4", digitGlyphs: localeDigitGlyphs("en-US") },
    { kind: "text", text: "." },
    { kind: "digit", digit: 5, glyph: "5", digitGlyphs: localeDigitGlyphs("en-US") },
    { kind: "text", text: " tok/s" },
  ]);

  const arabic = localeDigitGlyphs("ar-EG");
  const localized = parseRateRollSlots(arabic[1]! + "." + arabic[0]!, {
    digitGlyphs: arabic,
  });
  expect(localized.map((slot) => (slot.kind === "digit" ? slot.digit : slot.text))).toEqual([
    1,
    ".",
    0,
  ]);
  expect(parseRateRollSlots("Pending settlement").every((s) => s.kind === "text")).toBe(true);
});

it("rolls adjacent digits one step and wraps 9->0 / 0->9 through trailing/leading buffers then resets home", () => {
  expect(RATE_REEL_LEADING_NINE).toBe(0);
  expect(RATE_REEL_HOME).toBe(1);
  expect(RATE_REEL_TRAILING_ZERO).toBe(11);
  expect(RATE_ROLL_MS).toBe(320);
  expect(RATE_ROLL_EASING).toEqual([0.22, 1, 0.36, 1]);
  expect(rateRollDurationMs(true)).toBe(0);
  expect(rateRollDurationMs(false)).toBe(320);

  expect(rateReelShownDigit(RATE_REEL_HOME + 5)).toBe(5);
  expect(nextRateReelIndex(RATE_REEL_HOME + 2, 3)).toBe(RATE_REEL_HOME + 3);
  expect(nextRateReelIndex(RATE_REEL_HOME + 3, 2)).toBe(RATE_REEL_HOME + 2);
  expect(nextRateReelIndex(RATE_REEL_HOME + 5, 5)).toBe(RATE_REEL_HOME + 5);

  const wrapUp = nextRateReelIndex(RATE_REEL_HOME + 9, 0);
  expect(wrapUp).toBe(RATE_REEL_TRAILING_ZERO);
  expect(rateReelResetHomeIndex(wrapUp)).toBe(RATE_REEL_HOME);
  expect(rateReelResetHomeIndex(wrapUp)).toBe(RATE_REEL_HOME + 0);

  const wrapDown = nextRateReelIndex(RATE_REEL_HOME + 0, 9);
  expect(wrapDown).toBe(RATE_REEL_LEADING_NINE);
  expect(rateReelResetHomeIndex(wrapDown)).toBe(9 + RATE_REEL_HOME);
  expect(rateReelShownDigit(rateReelResetHomeIndex(wrapDown)!)).toBe(9);

  const multiStep = nextRateReelIndex(RATE_REEL_HOME + 1, 8);
  expect(rateReelShownDigit(multiStep)).toBe(8);
  expect(rateReelResetHomeIndex(RATE_REEL_HOME + 4)).toBeNull();
});

it("computes hero bar percent from numeric rates without comma truncation", () => {
  expect(rateHeroBarPercent(null)).toBeNull();
  expect(rateHeroBarPercent(0)).toBe(4);
  expect(rateHeroBarPercent(150)).toBe(50);
  expect(rateHeroBarPercent(1234.5)).toBe(96);
});

it("always returns an exact integer in [0, 11] from fractional mid-roll indices", () => {
  expect(nextRateReelIndex(10.25, 0)).toBe(11);
  expect(nextRateReelIndex(10.25, 0)).not.toBe(11.25);
  expect(rateReelResetHomeIndex(nextRateReelIndex(10.25, 0))).toBe(RATE_REEL_HOME);

  expect(nextRateReelIndex(0.75, 9)).toBe(0);
  expect(rateReelResetHomeIndex(nextRateReelIndex(0.75, 9))).toBe(9 + RATE_REEL_HOME);

  for (const current of [-3.4, -0.2, 0, 0.75, 5.5, 10.25, 11, 11.9, 25]) {
    for (let digit = 0; digit < 10; digit++) {
      const next = nextRateReelIndex(current, digit);
      expect(Number.isInteger(next)).toBe(true);
      expect(next).toBeGreaterThanOrEqual(0);
      expect(next).toBeLessThanOrEqual(11);
    }
  }
});

it("keys digit reels by place value from the right and uses locale glyphs", () => {
  const before = parseKeyedRateRollSlots("99.9").filter((s) => s.kind === "digit");
  const after = parseKeyedRateRollSlots("100.0").filter((s) => s.kind === "digit");
  expect(before.map((s) => s.key)).toEqual(["digit-r-2", "digit-r-1", "digit-r-0"]);
  expect(after.map((s) => s.key)).toEqual(["digit-r-3", "digit-r-2", "digit-r-1", "digit-r-0"]);
  const intBefore = parseKeyedRateRollSlots("99").filter((s) => s.kind === "digit");
  const intAfter = parseKeyedRateRollSlots("100").filter((s) => s.kind === "digit");
  expect(intBefore.map((s) => s.key)).toEqual(["digit-r-1", "digit-r-0"]);
  expect(intAfter.map((s) => s.key)).toEqual(["digit-r-2", "digit-r-1", "digit-r-0"]);

  const arDigits = ["٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"];
  const ar = parseKeyedRateRollSlots(`${arDigits[1]}${arDigits[2]}`, "ar-EG");
  expect(ar.map((s) => (s.kind === "digit" ? s.digit : s.text))).toEqual([1, 2]);
});

it("formats and slots wide rates (218.7, 200.8, 1234.5) into fixed-decimal place-value reels", () => {
  expect(formatRollingRateNumber(218.7, true, "en-US")).toBe("~218.7");
  expect(formatRollingRateNumber(200.8, true, "en-US")).toBe("~200.8");
  expect(formatRollingRateNumber(1234.5, true, "en-US")).toBe("~1,234.5");
  expect(formatRollingRateNumber(1234.5, false, "de-DE")).toBe("1.234,5");

  for (const [text, expectedDigits] of [
    ["~218.7", [2, 1, 8, 7]],
    ["~200.8", [2, 0, 0, 8]],
  ] as const) {
    const slots = parseKeyedRateRollSlots(text, "en-US");
    expect(slots[0]).toEqual({ kind: "text", key: "text-0", text: "~" });
    const digits = slots.filter((s) => s.kind === "digit");
    expect(digits).toHaveLength(expectedDigits.length);
    expect(digits.map((s) => (s.kind === "digit" ? s.digit : -1))).toEqual(expectedDigits);
    expect(digits.map((s) => (s.kind === "digit" ? s.key : ""))).toEqual([
      "digit-r-3",
      "digit-r-2",
      "digit-r-1",
      "digit-r-0",
    ]);
    expect(
      slots.filter((s) => s.kind === "text").map((s) => (s.kind === "text" ? s.text : "")),
    ).toEqual(["~", "."]);
  }

  const wideSlots = parseKeyedRateRollSlots("~1,234.5", "en-US");
  const wideDigits = wideSlots.filter((s) => s.kind === "digit");
  expect(wideDigits).toHaveLength(5);
  expect(wideDigits.map((s) => (s.kind === "digit" ? s.digit : -1))).toEqual([1, 2, 3, 4, 5]);
  expect(wideDigits.map((s) => (s.kind === "digit" ? s.key : ""))).toEqual([
    "digit-r-4",
    "digit-r-3",
    "digit-r-2",
    "digit-r-1",
    "digit-r-0",
  ]);
  expect(
    wideSlots.filter((s) => s.kind === "text").map((s) => (s.kind === "text" ? s.text : "")),
  ).toEqual(["~", ",", "."]);
});

function makeTimerScheduler() {
  let nowMs = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  return {
    advance(ms: number) {
      const target = nowMs + ms;
      for (;;) {
        let dueId: number | null = null;
        let dueAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < dueAt) {
            dueAt = t.at;
            dueId = id;
          }
        }
        if (dueId === null) break;
        const entry = timers.get(dueId)!;
        timers.delete(dueId);
        nowMs = entry.at;
        entry.cb();
      }
      nowMs = target;
    },
    pendingCount: () => timers.size,
    hooks: {
      setTimeout: (cb: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { at: nowMs + ms, cb });
        return id;
      },
      clearTimeout: (handle: unknown) => {
        if (typeof handle === "number") timers.delete(handle);
      },
    },
  };
}

it("freezes rolling during rate enter/exit windows and cancels stale timers on rapid reversals", () => {
  const clock = makeTimerScheduler();
  const machine = createRateTransitionMachine({
    initialOpen: false,
    reducedMotion: false,
    enterMs: 420,
    exitMs: 340,
    scheduler: clock.hooks,
  });
  let notifications = 0;
  const unsub = machine.subscribe(() => {
    notifications++;
  });
  expect(machine.getPhase()).toBe("rest-closed");

  machine.sync(true, false);
  expect(machine.getPhase()).toBe("opening");
  machine.sync(true, false);
  clock.advance(300);
  expect(machine.getPhase()).toBe("opening");
  clock.advance(120);
  expect(machine.getPhase()).toBe("rest-open");
  expect(clock.pendingCount()).toBe(0);

  machine.sync(false, false);
  expect(machine.getPhase()).toBe("closing");
  machine.sync(true, false);
  expect(machine.getPhase()).toBe("opening");
  clock.advance(250);
  machine.sync(false, false);
  expect(machine.getPhase()).toBe("closing");
  clock.advance(340);
  expect(machine.getPhase()).toBe("rest-closed");
  expect(clock.pendingCount()).toBe(0);

  machine.sync(true, true);
  expect(machine.getPhase()).toBe("rest-open");
  expect(clock.pendingCount()).toBe(0);
  machine.sync(false, true);
  expect(machine.getPhase()).toBe("rest-closed");

  machine.sync(true, false);
  expect(machine.getPhase()).toBe("opening");
  machine.dispose();
  expect(clock.pendingCount()).toBe(0);
  clock.advance(1000);
  expect(machine.getPhase()).toBe("opening");
  expect(notifications).toBeGreaterThan(0);
  unsub();
});

it("supports longer direct-open enter window override before unlocking Hero motion", () => {
  const clock = makeTimerScheduler();
  const machine = createRateTransitionMachine({
    initialOpen: false,
    reducedMotion: false,
    enterMs: 740,
    exitMs: 360,
    scheduler: clock.hooks,
  });
  const unsub = machine.subscribe(() => {});
  machine.sync(true, false, 740);
  clock.advance(360);
  expect(machine.getPhase()).toBe("opening");
  clock.advance(380);
  expect(machine.getPhase()).toBe("rest-open");

  machine.sync(false, false);
  clock.advance(360);
  expect(machine.getPhase()).toBe("rest-closed");

  machine.sync(true, false, 360);
  clock.advance(359);
  expect(machine.getPhase()).toBe("opening");
  clock.advance(1);
  expect(machine.getPhase()).toBe("rest-open");
  unsub();
  machine.dispose();
});

it("stops its pending transition timer when the last subscriber unsubscribes (unmount safe)", () => {
  const clock = makeTimerScheduler();
  const machine = createRateTransitionMachine({
    initialOpen: true,
    reducedMotion: false,
    enterMs: 420,
    scheduler: clock.hooks,
  });
  const unsub = machine.subscribe(() => {});
  expect(clock.pendingCount()).toBe(1);
  unsub();
  expect(clock.pendingCount()).toBe(0);
  clock.advance(1000);
  expect(machine.getPhase()).toBe("opening");
  machine.dispose();
});
