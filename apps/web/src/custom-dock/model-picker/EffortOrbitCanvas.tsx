import { useEffect, useRef, type RefObject } from "react";

import { observeResize } from "../../lib/observeResize";

export type EffortTier = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

type Rgb = readonly [number, number, number];

interface TierPalette {
  readonly c0: Rgb;
  readonly c1: Rgb;
  readonly c2: Rgb;
  readonly core: Rgb;
}

const effortFallbackTiers = ["minimal", "low", "medium", "high", "xhigh"] as const;
const effortTierAliases: Readonly<Record<string, EffortTier>> = {
  off: "none",
  none: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  maximum: "max",
  ultra: "ultra",
  ultrathink: "ultra",
};

const TIER_PALETTES: Readonly<Record<EffortTier, TierPalette>> = {
  none: {
    c0: [18, 22, 34],
    c1: [56, 68, 92],
    c2: [122, 138, 166],
    core: [226, 232, 240],
  },
  minimal: {
    c0: [12, 38, 46],
    c1: [15, 132, 128],
    c2: [52, 211, 198],
    core: [216, 253, 247],
  },
  low: {
    c0: [12, 42, 62],
    c1: [14, 145, 198],
    c2: [56, 211, 240],
    core: [224, 249, 255],
  },
  medium: {
    c0: [18, 28, 74],
    c1: [59, 108, 238],
    c2: [116, 178, 255],
    core: [228, 238, 255],
  },
  high: {
    c0: [24, 18, 68],
    c1: [104, 62, 224],
    c2: [176, 128, 255],
    core: [244, 236, 255],
  },
  xhigh: {
    c0: [30, 16, 62],
    c1: [146, 56, 206],
    c2: [236, 118, 194],
    core: [255, 236, 242],
  },
  max: {
    c0: [44, 14, 38],
    c1: [198, 42, 98],
    c2: [251, 118, 148],
    core: [255, 232, 238],
  },
  ultra: {
    c0: [44, 22, 28],
    c1: [212, 108, 28],
    c2: [250, 196, 62],
    core: [255, 251, 224],
  },
};

const NORM_EPSILON = 0.0015;
const VELOCITY_EPSILON = 0.015;
const ANGLE_EPSILON = 0.003;
const DRAG_BLEND_EPSILON = 0.005;
const COLOR_EPSILON = 0.4;
const RIPPLE_DURATION_SECONDS = 0.34;
const SPRING_MAX_SUBSTEP_SECONDS = 1 / 120;

interface StaticSpeck {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly parallax: number;
}

const STATIC_SPECKS: readonly StaticSpeck[] = Array.from({ length: 22 }, (_, i) => ({
  x: ((i * 37 + 13) % 100) / 100,
  y: 0.16 + ((i * 29 + 7) % 68) / 100,
  r: 0.7 + (i % 4) * 0.4,
  parallax: 0.04 + (i % 5) * 0.018,
}));

export function resolveEffortTier(id: string, step: number, count: number): EffortTier {
  const known = effortTierAliases[id.toLowerCase()];
  if (known) return known;
  const ratio = count <= 1 ? 0.5 : Math.min(1, Math.max(0, step / (count - 1)));
  return effortFallbackTiers[Math.round(ratio * (effortFallbackTiers.length - 1))] ?? "medium";
}

function mixRgb(a: Rgb, b: Rgb, f: number): Rgb {
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

function rgba(c: Rgb, alpha: number) {
  return `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${alpha})`;
}

function clonePalette(p: TierPalette): TierPalette {
  return {
    c0: [p.c0[0], p.c0[1], p.c0[2]],
    c1: [p.c1[0], p.c1[1], p.c1[2]],
    c2: [p.c2[0], p.c2[1], p.c2[2]],
    core: [p.core[0], p.core[1], p.core[2]],
  };
}

function mixPalette(a: TierPalette, b: TierPalette, f: number): TierPalette {
  return {
    c0: mixRgb(a.c0, b.c0, f),
    c1: mixRgb(a.c1, b.c1, f),
    c2: mixRgb(a.c2, b.c2, f),
    core: mixRgb(a.core, b.core, f),
  };
}

function maxRgbDelta(a: Rgb, b: Rgb): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function paletteDistance(a: TierPalette, b: TierPalette): number {
  return Math.max(
    maxRgbDelta(a.c0, b.c0),
    maxRgbDelta(a.c1, b.c1),
    maxRgbDelta(a.c2, b.c2),
    maxRgbDelta(a.core, b.core),
  );
}

function sampleStops(stops: readonly TierPalette[], norm: number): TierPalette {
  if (stops.length === 0) return TIER_PALETTES.medium;
  if (stops.length === 1) return stops[0]!;
  const scaled = Math.min(1, Math.max(0, norm)) * (stops.length - 1);
  const low = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - low;
  const s0 = stops[low]!;
  const s1 = stops[low + 1]!;
  return {
    c0: mixRgb(s0.c0, s1.c0, f),
    c1: mixRgb(s0.c1, s1.c1, f),
    c2: mixRgb(s0.c2, s1.c2, f),
    core: mixRgb(s0.core, s1.core, f),
  };
}

function clipCapsule(ctx: CanvasRenderingContext2D, width: number, height: number) {
  const radius = height / 2;
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(0, 0, width, height, radius);
  } else {
    const r = Math.min(radius, width / 2);
    ctx.moveTo(r, 0);
    ctx.lineTo(width - r, 0);
    ctx.arcTo(width, 0, width, r, r);
    ctx.arcTo(width, height, width - r, height, r);
    ctx.lineTo(r, height);
    ctx.arcTo(0, height, 0, height - r, r);
    ctx.arcTo(0, 0, r, 0, r);
    ctx.closePath();
  }
  ctx.clip();
}

export interface EffortOrbitParams {
  tiers: readonly EffortTier[];
  activeStep: number;
  count: number;
  inset: number;
  animate: boolean;
  dragging?: boolean;
  dragPositionRef: RefObject<number | null>;
}

interface OrbitSimulation {
  currentNorm: number;
  velocity: number;
  starAngle: number;
  dragBlend: number;
  palette: TierPalette;
  lastStep: number;
  ripples: Array<{ norm: number; age: number }>;
}

interface ResolvedTarget {
  readonly isDragging: boolean;
  readonly span: number;
  readonly targetNorm: number;
  readonly targetPalette: TierPalette;
  readonly targetAngle: number;
  readonly targetDragBlend: number;
  readonly stops: readonly TierPalette[];
}

function resolveTarget(params: EffortOrbitParams): ResolvedTarget {
  const { tiers, activeStep, count, inset, dragPositionRef, dragging } = params;
  const draggingPos = dragPositionRef.current;
  const isDragging = Boolean(dragging) || draggingPos !== null;
  const span = Math.max(0.01, 1 - 2 * inset);
  const stepNorm = count <= 1 ? 0.5 : activeStep / (count - 1);
  const targetNorm =
    draggingPos !== null ? Math.min(1.04, Math.max(-0.04, (draggingPos - inset) / span)) : stepNorm;
  const clampedTargetNorm = Math.min(1, Math.max(0, targetNorm));
  const stops = tiers.map((tier) => TIER_PALETTES[tier]);
  return {
    isDragging,
    span,
    targetNorm,
    targetPalette: sampleStops(stops, clampedTargetNorm),
    targetAngle: clampedTargetNorm * Math.PI * 1.5,
    targetDragBlend: isDragging ? 1 : 0,
    stops,
  };
}

function isSimulationSettled(sim: OrbitSimulation, target: ResolvedTarget): boolean {
  if (target.isDragging || sim.ripples.length > 0) return false;
  return (
    Math.abs(target.targetNorm - sim.currentNorm) <= NORM_EPSILON &&
    Math.abs(sim.velocity) <= VELOCITY_EPSILON &&
    Math.abs(target.targetAngle - sim.starAngle) <= ANGLE_EPSILON &&
    Math.abs(target.targetDragBlend - sim.dragBlend) <= DRAG_BLEND_EPSILON &&
    paletteDistance(sim.palette, target.targetPalette) <= COLOR_EPSILON
  );
}

function snapSimulation(sim: OrbitSimulation, target: ResolvedTarget): void {
  sim.currentNorm = target.targetNorm;
  sim.velocity = 0;
  sim.starAngle = target.targetAngle;
  sim.dragBlend = target.targetDragBlend;
  sim.palette = clonePalette(target.targetPalette);
  sim.ripples.length = 0;
}

function stepSimulation(
  sim: OrbitSimulation,
  target: ResolvedTarget,
  dt: number,
  staticMode: boolean,
): void {
  if (staticMode) {
    snapSimulation(sim, target);
    return;
  }

  // Sub-stepped damped spring keeps settling consistent across 60Hz, 120Hz, and 240Hz displays.
  const omega = target.isDragging ? 34 : 22;
  const zeta = target.isDragging ? 0.85 : 0.76;
  const stiffness = omega * omega;
  const damping = 2 * zeta * omega;
  let remaining = dt;
  while (remaining > 0) {
    const stepDt = Math.min(remaining, SPRING_MAX_SUBSTEP_SECONDS);
    const accel = (target.targetNorm - sim.currentNorm) * stiffness - sim.velocity * damping;
    sim.velocity += accel * stepDt;
    sim.currentNorm = Math.min(1.04, Math.max(-0.04, sim.currentNorm + sim.velocity * stepDt));
    remaining -= stepDt;
  }

  const clampedNorm = Math.min(1, Math.max(0, sim.currentNorm));
  const followAlpha = 1 - Math.exp(-dt * 20);
  sim.starAngle += (clampedNorm * Math.PI * 1.5 - sim.starAngle) * followAlpha;
  sim.dragBlend += (target.targetDragBlend - sim.dragBlend) * (1 - Math.exp(-dt * 22));
  sim.palette = mixPalette(sim.palette, sampleStops(target.stops, clampedNorm), followAlpha);

  const ageDelta = dt / RIPPLE_DURATION_SECONDS;
  for (let i = sim.ripples.length - 1; i >= 0; i--) {
    const ripple = sim.ripples[i]!;
    ripple.age += ageDelta;
    if (ripple.age >= 1) {
      sim.ripples.splice(i, 1);
    }
  }

  if (isSimulationSettled(sim, target)) {
    snapSimulation(sim, target);
  }
}

export interface EffortOrbitCanvasSurface {
  width: number;
  height: number;
}

export interface EffortOrbitControllerOptions {
  canvas: EffortOrbitCanvasSurface;
  ctx: CanvasRenderingContext2D;
  initialParams: EffortOrbitParams;
  initialSize: { width: number; height: number };
  getDevicePixelRatio: () => number;
  isVisible: () => boolean;
  isReducedMotion: () => boolean;
  requestFrame: (cb: FrameRequestCallback) => number;
  cancelFrame: (id: number) => void;
}

export interface EffortOrbitController {
  update: (nextParams: EffortOrbitParams) => void;
  setSize: (width: number, height: number) => void;
  setIntersecting: (intersecting: boolean) => void;
  sync: () => void;
  dispose: () => void;
}

export function createEffortOrbitController({
  canvas,
  ctx,
  initialParams,
  initialSize,
  getDevicePixelRatio,
  isVisible,
  isReducedMotion,
  requestFrame,
  cancelFrame,
}: EffortOrbitControllerOptions): EffortOrbitController {
  let params = initialParams;
  let cachedWidth = Math.round(initialSize.width);
  let cachedHeight = Math.round(initialSize.height);
  let intersecting = true;
  let rafId = 0;
  let lastNow = 0;
  let disposed = false;

  const initialTarget = resolveTarget(initialParams);
  const sim: OrbitSimulation = {
    currentNorm: initialTarget.targetNorm,
    velocity: 0,
    starAngle: initialTarget.targetAngle,
    dragBlend: initialTarget.targetDragBlend,
    palette: clonePalette(initialTarget.targetPalette),
    lastStep: initialParams.activeStep,
    ripples: [],
  };

  const canAnimate = () =>
    !disposed && params.animate && intersecting && isVisible() && !isReducedMotion();

  const stopLoop = () => {
    if (rafId !== 0) {
      cancelFrame(rafId);
      rafId = 0;
    }
    lastNow = 0;
  };

  const draw = (dt: number, staticMode: boolean) => {
    const width = cachedWidth;
    const height = cachedHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = Math.min(2, getDevicePixelRatio() || 1);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const target = resolveTarget(params);
    stepSimulation(sim, target, dt, staticMode);

    const { tiers: curTiers, activeStep: step, count: n, inset: pad } = params;
    const clampedNorm = Math.min(1, Math.max(0, sim.currentNorm));
    const pal = sim.palette;
    const orbX = (pad + sim.currentNorm * target.span) * width;
    const clampedOrbX = Math.min(width - height * 0.45, Math.max(height * 0.45, orbX));
    const cy = height / 2;

    const baseGrad = ctx.createLinearGradient(0, 0, width, 0);
    baseGrad.addColorStop(0, "#080a13");
    baseGrad.addColorStop(0.55, rgba(pal.c0, 0.44));
    baseGrad.addColorStop(1, "#0b0d18");
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, width, height);

    const fillRight = Math.min(
      width,
      clampedNorm > 0.96 ? width : Math.max(height, clampedOrbX + height * 0.5),
    );
    ctx.save();
    clipCapsule(ctx, fillRight, height);

    const fillGrad = ctx.createLinearGradient(0, 0, Math.max(height, fillRight), 0);
    fillGrad.addColorStop(0, rgba(pal.c0, 0.94));
    fillGrad.addColorStop(0.52, rgba(pal.c1, 0.88));
    fillGrad.addColorStop(0.88, rgba(pal.c2, 0.95));
    fillGrad.addColorStop(1, rgba(pal.core, 0.72));
    ctx.fillStyle = fillGrad;
    ctx.fillRect(0, 0, width, height);

    for (let wave = 0; wave < 2; wave++) {
      ctx.beginPath();
      const amp = 5 + wave * 3;
      const freq = 0.017 + wave * 0.009;
      const phase = (clampedNorm * 4.2 + wave * 1.35) * (0.9 + wave * 0.25);
      ctx.moveTo(0, height);
      for (let x = 0; x <= fillRight + 8; x += 8) {
        const y = cy + Math.sin(x * freq - phase) * amp + Math.cos(x * 0.008 + phase * 0.6) * 3;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(fillRight + 8, height);
      ctx.closePath();
      const waveGrad = ctx.createLinearGradient(0, cy - 12, 0, height);
      waveGrad.addColorStop(0, rgba(wave === 0 ? pal.core : pal.c2, wave === 0 ? 0.24 : 0.18));
      waveGrad.addColorStop(1, rgba(pal.c1, 0));
      ctx.fillStyle = waveGrad;
      ctx.fill();
    }

    const tier = curTiers[step] ?? "medium";
    if (tier !== "none") {
      for (const speck of STATIC_SPECKS) {
        const shiftedX = (speck.x + clampedNorm * speck.parallax) % 1;
        const mx = shiftedX * fillRight;
        const my = speck.y * height;
        const fade = Math.sin(shiftedX * Math.PI);
        ctx.beginPath();
        ctx.arc(mx, my, speck.r, 0, Math.PI * 2);
        ctx.fillStyle = rgba(pal.core, fade * (0.42 + clampedNorm * 0.36));
        ctx.fill();
      }
    }
    ctx.restore();

    const halo = ctx.createRadialGradient(clampedOrbX, cy, 2, clampedOrbX, cy, 56);
    halo.addColorStop(0, rgba(pal.core, 0.52));
    halo.addColorStop(0.38, rgba(pal.c2, 0.26));
    halo.addColorStop(1, rgba(pal.c1, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(clampedOrbX - 60, 0, 120, height);

    if (!staticMode) {
      for (const ripple of sim.ripples) {
        const rx = (pad + ripple.norm * target.span) * width;
        const radius = 11 + ripple.age * 24;
        ctx.beginPath();
        ctx.arc(rx, cy, radius, 0, Math.PI * 2);
        ctx.strokeStyle = rgba(pal.core, (1 - ripple.age) * 0.55);
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    }

    for (let s = 0; s < n; s++) {
      const tx = (pad + (n <= 1 ? 0.5 : s / (n - 1)) * target.span) * width;
      const orbDist = Math.abs(tx - clampedOrbX);
      if (orbDist < 13) continue;
      const fade = Math.min(1, (orbDist - 13) / 10);
      const passed = tx < clampedOrbX;
      ctx.beginPath();
      ctx.arc(tx, cy, passed ? 1.7 : 1.35, 0, Math.PI * 2);
      ctx.fillStyle = passed
        ? `rgba(255,255,255,${(0.62 * fade).toFixed(3)})`
        : `rgba(255,255,255,${(0.22 * fade).toFixed(3)})`;
      ctx.fill();
    }

    const orbR = 12.6 + sim.dragBlend * 1.2;
    const orbGrad = ctx.createRadialGradient(clampedOrbX - 3.5, cy - 3.5, 1, clampedOrbX, cy, orbR);
    orbGrad.addColorStop(0, "#ffffff");
    orbGrad.addColorStop(0.5, rgba(pal.core, 0.96));
    orbGrad.addColorStop(0.88, rgba(pal.c2, 0.95));
    orbGrad.addColorStop(1, rgba(pal.c1, 0.95));
    ctx.beginPath();
    ctx.arc(clampedOrbX, cy, orbR, 0, Math.PI * 2);
    ctx.fillStyle = orbGrad;
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.72)";
    ctx.lineWidth = 0.85;
    ctx.stroke();

    ctx.save();
    ctx.translate(clampedOrbX, cy);
    ctx.rotate(sim.starAngle);
    const starRadius =
      6.8 + (staticMode ? 0 : sim.dragBlend * 0.5 + Math.min(0.45, Math.abs(sim.velocity) * 0.14));
    ctx.beginPath();
    ctx.moveTo(0, -starRadius);
    ctx.quadraticCurveTo(0, 0, starRadius, 0);
    ctx.quadraticCurveTo(0, 0, 0, starRadius);
    ctx.quadraticCurveTo(0, 0, -starRadius, 0);
    ctx.quadraticCurveTo(0, 0, 0, -starRadius);
    ctx.closePath();
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.restore();

    const glint = ctx.createLinearGradient(clampedOrbX - 42, 0, clampedOrbX + 42, 0);
    glint.addColorStop(0, "rgba(255,255,255,0)");
    glint.addColorStop(0.5, rgba(pal.core, 0.65));
    glint.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = glint;
    ctx.fillRect(clampedOrbX - 42, 0.5, 84, 1);
  };

  const tick = (now: number) => {
    rafId = 0;
    if (!canAnimate()) return;
    const dt = lastNow === 0 ? 1 / 60 : Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
    lastNow = now;
    draw(dt, false);
    if (!isSimulationSettled(sim, resolveTarget(params))) {
      rafId = requestFrame(tick);
    } else {
      lastNow = 0;
    }
  };

  const sync = () => {
    if (disposed) return;
    if (!intersecting || !isVisible()) {
      stopLoop();
      return;
    }
    const target = resolveTarget(params);
    if (canAnimate() && !isSimulationSettled(sim, target)) {
      if (rafId === 0) {
        lastNow = 0;
        rafId = requestFrame(tick);
      }
      return;
    }
    stopLoop();
    draw(0, true);
  };

  const update = (nextParams: EffortOrbitParams) => {
    if (disposed) return;
    const norm = nextParams.count <= 1 ? 0.5 : nextParams.activeStep / (nextParams.count - 1);
    const stepChanged = sim.lastStep !== nextParams.activeStep;
    params = nextParams;
    if (stepChanged) {
      sim.lastStep = nextParams.activeStep;
      if (canAnimate()) {
        sim.ripples.push({ norm, age: 0 });
        if (sim.ripples.length > 4) sim.ripples.shift();
      }
    }
    sync();
  };

  const setSize = (width: number, height: number) => {
    if (disposed) return;
    const nextW = Math.round(width);
    const nextH = Math.round(height);
    if (nextW === cachedWidth && nextH === cachedHeight) return;
    cachedWidth = nextW;
    cachedHeight = nextH;
    if (rafId === 0 && intersecting && isVisible()) {
      draw(0, !canAnimate());
    }
  };

  const setIntersecting = (nextIntersecting: boolean) => {
    if (disposed || intersecting === nextIntersecting) return;
    intersecting = nextIntersecting;
    sync();
  };

  const dispose = () => {
    disposed = true;
    stopLoop();
  };

  sync();

  return { update, setSize, setIntersecting, sync, dispose };
}

export function EffortOrbitCanvas({
  tiers,
  activeStep,
  count,
  inset,
  animate,
  dragging = false,
  dragPositionRef,
  className,
}: EffortOrbitParams & { className?: string | undefined }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<EffortOrbitController | null>(null);
  const initialParamsRef = useRef<EffortOrbitParams>({
    tiers,
    activeStep,
    count,
    inset,
    animate,
    dragging,
    dragPositionRef,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- push React slider state into the demand-driven canvas controller
  useEffect(() => {
    const nextParams: EffortOrbitParams = {
      tiers,
      activeStep,
      count,
      inset,
      animate,
      dragging,
      dragPositionRef,
    };
    initialParamsRef.current = nextParams;
    controllerRef.current?.update(nextParams);
  }, [tiers, activeStep, count, inset, animate, dragging, dragPositionRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind ResizeObserver, IntersectionObserver, visibility, and reduced-motion lifecycle to the canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

    const initialRect = canvas.getBoundingClientRect();
    const controller = createEffortOrbitController({
      canvas,
      ctx,
      initialParams: initialParamsRef.current,
      initialSize: { width: initialRect.width, height: initialRect.height },
      getDevicePixelRatio: () => window.devicePixelRatio || 1,
      isVisible: () => document.visibilityState === "visible",
      isReducedMotion: () => reducedQuery?.matches ?? false,
      requestFrame: (cb) => window.requestAnimationFrame(cb),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
    });
    controllerRef.current = controller;

    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            controller.setIntersecting(entry.isIntersecting);
          })
        : null;
    observer?.observe(canvas);

    const unobserveResize = observeResize(canvas, (entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      controller.setSize(entry.contentRect.width, entry.contentRect.height);
    });

    const handleSync = () => controller.sync();
    document.addEventListener("visibilitychange", handleSync);
    reducedQuery?.addEventListener("change", handleSync);

    return () => {
      controllerRef.current = null;
      controller.dispose();
      observer?.disconnect();
      unobserveResize();
      document.removeEventListener("visibilitychange", handleSync);
      reducedQuery?.removeEventListener("change", handleSync);
    };
  }, []);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
}
