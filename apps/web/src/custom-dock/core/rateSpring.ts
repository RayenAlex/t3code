import { useLayoutEffect, useRef } from "react";

const OMEGA = 12;
const VALUE_EPSILON = 0.05;
const VELOCITY_EPSILON = 0.4;
const MAX_FRAME_DT_SECONDS = 0.05;

type FormatRate = (value: number | null) => string;

export function createRateSpring(node: Pick<HTMLElement, "textContent">) {
  const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  let target: number | null = null;
  let position: number | null = null;
  let velocity = 0;
  let lastTime = 0;
  let frame: number | undefined;
  let format: FormatRate = () => "";
  let renderedFormat: FormatRate | undefined;

  function write(value: number | null) {
    renderedFormat = format;
    const text = format(value === null ? null : Math.max(0, value));
    if (node.textContent !== text) node.textContent = text;
  }

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }

  function snap() {
    position = target;
    velocity = 0;
    write(position);
  }

  function step(now: number) {
    frame = undefined;
    if (target === null || position === null || reducedMotion?.matches) {
      snap();
      return;
    }

    const dt = Math.min(MAX_FRAME_DT_SECONDS, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    const delta = position - target;
    const decay = Math.exp(-OMEGA * dt);
    const slope = velocity + OMEGA * delta;
    const nextPosition = target + (delta + slope * dt) * decay;
    velocity = (velocity - OMEGA * slope * dt) * decay;

    if (Math.abs(nextPosition - target) < VALUE_EPSILON && Math.abs(velocity) < VELOCITY_EPSILON) {
      snap();
      return;
    }

    const changed = Math.round(position * 10) !== Math.round(nextPosition * 10);
    position = nextPosition;
    if (changed || format !== renderedFormat) write(position);
    frame = requestAnimationFrame(step);
  }

  return {
    setTarget(rate: number | null, nextFormat: FormatRate) {
      format = nextFormat;
      target = rate;
      if (target === null || position === null || reducedMotion?.matches) {
        stop();
        snap();
      } else if (frame === undefined) {
        if (Math.abs(position - target) < VALUE_EPSILON) {
          snap();
        } else {
          if (format !== renderedFormat) write(position);
          lastTime = performance.now();
          frame = requestAnimationFrame(step);
        }
      }
    },
    dispose: stop,
  };
}

export function useRateSpring() {
  const valueRef = useRef<HTMLSpanElement>(null);
  const springRef = useRef<ReturnType<typeof createRateSpring>>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the animation frame for this text node and cancels it on unmount
  useLayoutEffect(() => {
    const node = valueRef.current;
    if (node === null) return;
    const spring = createRateSpring(node);
    springRef.current = spring;
    return spring.dispose;
  }, []);

  return { valueRef, springRef };
}
