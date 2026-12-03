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

interface Mote {
  x: number;
  y: number;
  r: number;
  speed: number;
  phase: number;
}

function createMotes(): Mote[] {
  return Array.from({ length: 26 }, (_, i) => ({
    x: ((i * 37 + 13) % 100) / 100,
    y: 0.16 + ((i * 29 + 7) % 68) / 100,
    r: 0.7 + (i % 4) * 0.42,
    speed: 0.055 + (i % 5) * 0.028,
    phase: ((i * 53) % 628) / 100,
  }));
}

interface CanvasParams {
  tiers: readonly EffortTier[];
  activeStep: number;
  count: number;
  inset: number;
  animate: boolean;
  dragPositionRef: RefObject<number | null>;
}

export function EffortOrbitCanvas({
  tiers,
  activeStep,
  count,
  inset,
  animate,
  dragPositionRef,
  className,
}: CanvasParams & { className?: string | undefined }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const syncLoopRef = useRef<(() => void) | null>(null);
  const paramsRef = useRef<CanvasParams>({
    tiers,
    activeStep,
    count,
    inset,
    animate,
    dragPositionRef,
  });
  const simRef = useRef<{
    currentNorm: number;
    velocity: number;
    starAngle: number;
    lastStep: number;
    motes: Mote[];
    ripples: Array<{ norm: number; age: number }>;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- push React slider state into the imperative canvas loop and sync loop start/stop when open or step changes
  useEffect(() => {
    const norm = count <= 1 ? 0.5 : activeStep / (count - 1);
    const prev = simRef.current;
    if (prev && prev.lastStep !== activeStep) {
      prev.lastStep = activeStep;
      prev.ripples.push({ norm, age: 0 });
      if (prev.ripples.length > 4) prev.ripples.shift();
    }
    paramsRef.current = { tiers, activeStep, count, inset, animate, dragPositionRef };
    syncLoopRef.current?.();
  }, [tiers, activeStep, count, inset, animate, dragPositionRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind requestAnimationFrame, IntersectionObserver, ResizeObserver, and reduced-motion lifecycle to the canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const initialNorm =
      paramsRef.current.count <= 1
        ? 0.5
        : paramsRef.current.activeStep / (paramsRef.current.count - 1);
    if (!simRef.current) {
      simRef.current = {
        currentNorm: initialNorm,
        velocity: 0,
        starAngle: initialNorm * Math.PI * 1.5,
        lastStep: paramsRef.current.activeStep,
        motes: createMotes(),
        ripples: [],
      };
    }

    const sim = simRef.current;
    const reducedQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

    let intersecting = true;
    let rafId = 0;
    let lastNow = 0;
    let elapsed = 0;

    const draw = (dt: number, staticMode: boolean) => {
      const {
        tiers: curTiers,
        activeStep: step,
        count: n,
        inset: pad,
        dragPositionRef: dragRef,
      } = paramsRef.current;
      const rect = canvas.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width <= 0 || height <= 0) return;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const draggingPos = dragRef.current;
      const isDragging = draggingPos !== null;
      const span = Math.max(0.01, 1 - 2 * pad);
      const stepNorm = n <= 1 ? 0.5 : step / (n - 1);
      const targetNorm = isDragging
        ? Math.min(1.04, Math.max(-0.04, (draggingPos - pad) / span))
        : stepNorm;

      if (staticMode) {
        sim.currentNorm = targetNorm;
        sim.velocity = 0;
        sim.starAngle = Math.min(1, Math.max(0, targetNorm)) * Math.PI * 1.5;
        sim.ripples.length = 0;
      } else {
        const frameScale = Math.min(2.4, dt * 60);
        const stiffness = isDragging ? 0.34 : 0.16;
        const damping = Math.pow(isDragging ? 0.64 : 0.72, frameScale);
        sim.velocity =
          (sim.velocity + (targetNorm - sim.currentNorm) * stiffness * frameScale) * damping;
        sim.currentNorm = Math.min(1.04, Math.max(-0.04, sim.currentNorm + sim.velocity));
        const targetAngle = Math.min(1, Math.max(0, sim.currentNorm)) * Math.PI * 1.5;
        sim.starAngle += (targetAngle - sim.starAngle) * Math.min(1, 0.14 * frameScale);
        elapsed += dt;
      }

      const clampedNorm = Math.min(1, Math.max(0, sim.currentNorm));
      const stops = curTiers.map((tier) => TIER_PALETTES[tier]);
      const pal = sampleStops(stops, clampedNorm);
      const orbX = (pad + sim.currentNorm * span) * width;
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

      const tier = curTiers[step] ?? "medium";
      const speedBoost = tier === "none" ? 0.25 : 0.65 + clampedNorm * 1.1;
      for (let wave = 0; wave < 2; wave++) {
        ctx.beginPath();
        const amp = 5 + wave * 3;
        const freq = 0.017 + wave * 0.009;
        const phase = elapsed * (1.2 + wave * 0.7) * speedBoost;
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

      if (tier !== "none") {
        const moteStep = dt * 60 * (0.006 + clampedNorm * 0.012);
        for (const mote of sim.motes) {
          if (!staticMode) {
            mote.x += mote.speed * moteStep;
            if (mote.x > 1.02) {
              mote.x = -0.02;
              mote.y = 0.16 + ((mote.phase * 100 + elapsed * 31) % 68) / 100;
            }
          }
          const mx = mote.x * fillRight;
          const my = mote.y * height + Math.sin(elapsed * 2 + mote.phase) * 2.2;
          const fade = Math.sin(Math.min(1, Math.max(0, mote.x)) * Math.PI);
          ctx.beginPath();
          ctx.arc(mx, my, mote.r, 0, Math.PI * 2);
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
        const ageDelta = dt * 1.9;
        for (let i = sim.ripples.length - 1; i >= 0; i--) {
          const ripple = sim.ripples[i]!;
          ripple.age += ageDelta;
          if (ripple.age >= 1) {
            sim.ripples.splice(i, 1);
            continue;
          }
          const rx = (pad + ripple.norm * span) * width;
          const radius = 11 + ripple.age * 24;
          ctx.beginPath();
          ctx.arc(rx, cy, radius, 0, Math.PI * 2);
          ctx.strokeStyle = rgba(pal.core, (1 - ripple.age) * 0.55);
          ctx.lineWidth = 1.25;
          ctx.stroke();
        }
      }

      for (let s = 0; s < n; s++) {
        const tx = (pad + (n <= 1 ? 0.5 : s / (n - 1)) * span) * width;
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

      const orbR = isDragging ? 13.8 : 12.6;
      const orbGrad = ctx.createRadialGradient(
        clampedOrbX - 3.5,
        cy - 3.5,
        1,
        clampedOrbX,
        cy,
        orbR,
      );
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
      const starRadius = 6.8 + (staticMode ? 0 : Math.sin(elapsed * 2.6) * 0.45);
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

    const shouldRun = () =>
      paramsRef.current.animate &&
      intersecting &&
      document.visibilityState === "visible" &&
      !reducedQuery?.matches;

    const tick = (now: number) => {
      rafId = 0;
      if (!shouldRun()) return;
      const dt = lastNow === 0 ? 1 / 60 : Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;
      draw(dt, false);
      rafId = window.requestAnimationFrame(tick);
    };

    const syncLoop = () => {
      if (shouldRun()) {
        if (rafId === 0) {
          lastNow = 0;
          rafId = window.requestAnimationFrame(tick);
        }
      } else {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        draw(0, true);
      }
    };

    syncLoopRef.current = syncLoop;

    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            intersecting = entry.isIntersecting;
            syncLoop();
          })
        : null;
    observer?.observe(canvas);

    const unobserveResize = observeResize(canvas, () => {
      if (!shouldRun()) draw(0, true);
    });

    document.addEventListener("visibilitychange", syncLoop);
    reducedQuery?.addEventListener("change", syncLoop);
    syncLoop();

    return () => {
      syncLoopRef.current = null;
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      unobserveResize();
      document.removeEventListener("visibilitychange", syncLoop);
      reducedQuery?.removeEventListener("change", syncLoop);
    };
  }, []);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
}
