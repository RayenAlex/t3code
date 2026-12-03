import { describe, expect, it, vi } from "vite-plus/test";

import {
  createEffortOrbitController,
  resolveEffortTier,
  type EffortOrbitParams,
  type EffortTier,
} from "./EffortOrbitCanvas";

function createFakeContext() {
  const gradient = { addColorStop: vi.fn() };
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    setTransform: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    createRadialGradient: vi.fn(() => gradient),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    roundRect: vi.fn(),
    quadraticCurveTo: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
  };
  return ctx as unknown as CanvasRenderingContext2D;
}

function createFakeScheduler() {
  let nextId = 1;
  let now = 0;
  let totalScheduled = 0;
  const pending = new Map<number, FrameRequestCallback>();

  return {
    requestFrame: (cb: FrameRequestCallback) => {
      const id = nextId++;
      totalScheduled += 1;
      pending.set(id, cb);
      return id;
    },
    cancelFrame: (id: number) => {
      pending.delete(id);
    },
    pendingCount: () => pending.size,
    totalScheduled: () => totalScheduled,
    stepFrame: (dtMs = 1000 / 60) => {
      const entries = [...pending.entries()];
      pending.clear();
      now += dtMs;
      for (const [, cb] of entries) {
        cb(now);
      }
      return entries.length;
    },
  };
}

describe("resolveEffortTier", () => {
  it("maps known effort IDs and aliases regardless of case", () => {
    expect(resolveEffortTier("off", 0, 4)).toBe("none");
    expect(resolveEffortTier("none", 0, 4)).toBe("none");
    expect(resolveEffortTier("minimal", 0, 4)).toBe("minimal");
    expect(resolveEffortTier("low", 0, 4)).toBe("low");
    expect(resolveEffortTier("medium", 1, 4)).toBe("medium");
    expect(resolveEffortTier("high", 2, 4)).toBe("high");
    expect(resolveEffortTier("XHigh", 3, 4)).toBe("xhigh");
    expect(resolveEffortTier("maximum", 2, 4)).toBe("max");
    expect(resolveEffortTier("ultrathink", 3, 4)).toBe("ultra");
  });

  it("distributes unknown agent-specific levels across progressive color tiers", () => {
    expect(resolveEffortTier("default", 0, 4)).toBe("minimal");
    expect(resolveEffortTier("balanced", 1, 4)).toBe("low");
    expect(resolveEffortTier("deep", 2, 4)).toBe("high");
    expect(resolveEffortTier("deepest", 3, 4)).toBe("xhigh");
    expect(resolveEffortTier("single", 0, 1)).toBe("medium");
  });
});

describe("createEffortOrbitController", () => {
  const tiers: readonly EffortTier[] = ["high", "xhigh", "max", "ultra"];

  it("renders a settled initial frame and schedules zero rAF frames while idle", () => {
    const scheduler = createFakeScheduler();
    const ctx = createFakeContext();
    const canvas = { width: 0, height: 0 };
    const dragPositionRef = { current: null as number | null };

    const controller = createEffortOrbitController({
      canvas,
      ctx,
      initialParams: {
        tiers,
        activeStep: 0,
        count: tiers.length,
        inset: 0.08,
        animate: true,
        dragging: false,
        dragPositionRef,
      },
      initialSize: { width: 320, height: 42 },
      getDevicePixelRatio: () => 2,
      isVisible: () => true,
      isReducedMotion: () => false,
      requestFrame: scheduler.requestFrame,
      cancelFrame: scheduler.cancelFrame,
    });

    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(84);
    expect(scheduler.pendingCount()).toBe(0);
    expect(scheduler.totalScheduled()).toBe(0);

    controller.dispose();
  });

  it("animates a tier change and stops scheduling rAF frames once settled", () => {
    const scheduler = createFakeScheduler();
    const ctx = createFakeContext();
    const canvas = { width: 0, height: 0 };
    const dragPositionRef = { current: null as number | null };
    const baseParams: EffortOrbitParams = {
      tiers,
      activeStep: 0,
      count: tiers.length,
      inset: 0.08,
      animate: true,
      dragging: false,
      dragPositionRef,
    };

    const controller = createEffortOrbitController({
      canvas,
      ctx,
      initialParams: baseParams,
      initialSize: { width: 320, height: 42 },
      getDevicePixelRatio: () => 1,
      isVisible: () => true,
      isReducedMotion: () => false,
      requestFrame: scheduler.requestFrame,
      cancelFrame: scheduler.cancelFrame,
    });

    controller.update({ ...baseParams, activeStep: 3 });
    expect(scheduler.pendingCount()).toBe(1);

    let frames = 0;
    while (scheduler.pendingCount() > 0 && frames < 60) {
      scheduler.stepFrame(1000 / 60);
      frames += 1;
    }

    expect(frames).toBeGreaterThan(0);
    expect(frames).toBeLessThanOrEqual(30);
    expect(scheduler.pendingCount()).toBe(0);

    const scheduledAtSettle = scheduler.totalScheduled();
    // Advancing idle frames must not schedule any further work.
    for (let i = 0; i < 10; i++) {
      expect(scheduler.stepFrame(1000 / 60)).toBe(0);
    }
    expect(scheduler.totalScheduled()).toBe(scheduledAtSettle);

    controller.dispose();
  });

  it("tracks live drags via rAF, updates dimensions via setSize, and settles back to idle on release", () => {
    const scheduler = createFakeScheduler();
    const ctx = createFakeContext();
    const canvas = { width: 0, height: 0 };
    const dragPositionRef = { current: null as number | null };
    const baseParams: EffortOrbitParams = {
      tiers,
      activeStep: 0,
      count: tiers.length,
      inset: 0.08,
      animate: true,
      dragging: false,
      dragPositionRef,
    };

    const controller = createEffortOrbitController({
      canvas,
      ctx,
      initialParams: baseParams,
      initialSize: { width: 300, height: 42 },
      getDevicePixelRatio: () => 1,
      isVisible: () => true,
      isReducedMotion: () => false,
      requestFrame: scheduler.requestFrame,
      cancelFrame: scheduler.cancelFrame,
    });

    // Resize while idle redraws immediately without spinning up rAF.
    controller.setSize(360, 42);
    expect(canvas.width).toBe(360);
    expect(scheduler.pendingCount()).toBe(0);

    // Drag start wakes rAF and keeps running while dragging.
    dragPositionRef.current = 0.65;
    controller.update({ ...baseParams, dragging: true });
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.stepFrame(1000 / 60);
    expect(scheduler.pendingCount()).toBe(1);

    // Release commits step and settles back to 0 pending rAF frames.
    dragPositionRef.current = null;
    controller.update({ ...baseParams, activeStep: 2, dragging: false });
    let settleFrames = 0;
    while (scheduler.pendingCount() > 0 && settleFrames < 60) {
      scheduler.stepFrame(1000 / 60);
      settleFrames += 1;
    }
    expect(settleFrames).toBeLessThanOrEqual(30);
    expect(scheduler.pendingCount()).toBe(0);

    controller.dispose();
  });

  it("draws statically with zero rAF frames when reduced motion is enabled", () => {
    const scheduler = createFakeScheduler();
    const ctx = createFakeContext();
    const canvas = { width: 0, height: 0 };
    const dragPositionRef = { current: null as number | null };
    const baseParams: EffortOrbitParams = {
      tiers,
      activeStep: 0,
      count: tiers.length,
      inset: 0.08,
      animate: true,
      dragging: false,
      dragPositionRef,
    };

    const controller = createEffortOrbitController({
      canvas,
      ctx,
      initialParams: baseParams,
      initialSize: { width: 320, height: 42 },
      getDevicePixelRatio: () => 1,
      isVisible: () => true,
      isReducedMotion: () => true,
      requestFrame: scheduler.requestFrame,
      cancelFrame: scheduler.cancelFrame,
    });

    controller.update({ ...baseParams, activeStep: 2 });
    expect(scheduler.pendingCount()).toBe(0);
    expect(scheduler.totalScheduled()).toBe(0);

    controller.dispose();
  });
});
