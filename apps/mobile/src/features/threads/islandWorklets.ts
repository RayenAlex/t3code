/**
 * UI-thread-only helpers for the island morph. Lives in apps/mobile/src so Metro's Reanimated
 * worklets plugin always transpiles every callee here (including helpers called by the sheet,
 * drop and rate animated styles). Never import JS-only functions from worklets below.
 */

export type WorkletRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const clampUnit = (value: number): number => {
  "worklet";
  return Math.min(1, Math.max(0, value));
};

const lerp = (from: number, to: number, t: number): number => {
  "worklet";
  return from + (to - from) * t;
};

/** Ease-out curve with pure arithmetic (no cross-runtime Easing closures). */
export function islandEaseOut(t: number): number {
  "worklet";
  const u = clampUnit(t);
  return 1 - (1 - u) * (1 - u) * (1 - u);
}

export function islandSheetTransformWorklet(islandCenterOffsetY: number, progress: number) {
  "worklet";
  const u = clampUnit(progress);
  return {
    scale: lerp(0.66, 1, u),
    translateY: lerp(islandCenterOffsetY, 0, u),
    topRadius: lerp(28, 34, u),
    bottomRadius: lerp(28, 0, u),
    contentOpacity: clampUnit((u - 0.22) / 0.68),
  };
}

export function islandRateMorphWorklet(
  width: number,
  height: number,
  dockBottomInset: number,
  navHeight: number,
  srcX: number,
  srcY: number,
  srcW: number,
  srcH: number,
  anchorTop: number,
  progress: number,
) {
  "worklet";
  const p = clampUnit(progress);
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const fallbackH = 44;
  const fromX = srcW > 0 ? srcX : Math.max(16, w - 16 - 150);
  const fromY = srcH > 0 ? srcY : Math.max(0, h - dockBottomInset - fallbackH);
  const fromW = srcW > 0 ? srcW : 150;
  const fromH = srcH > 0 ? srcH : fallbackH;

  const bottomLimit = Math.min(h, Math.max(0, h - Math.max(0, dockBottomInset)));
  const preferredMinHeight = Math.min(120, bottomLimit);
  const minTop = Math.min(bottomLimit, Math.max(0, navHeight) + 8);
  const maxTop = Math.max(minTop, bottomLimit - preferredMinHeight);
  const wantedTop = anchorTop > 0 ? Math.max(minTop, anchorTop) : minTop + 44;
  const dstTop = Math.min(maxTop, wantedTop);
  const dstHeight = Math.min(
    bottomLimit - dstTop,
    Math.max(preferredMinHeight, bottomLimit - dstTop),
  );

  const dstLeft = 16;
  const dstWidth = Math.max(0, w - 32);
  const fromScaleX = Math.max(0.05, fromW / Math.max(1, dstWidth));
  const fromScaleY = Math.max(0.05, fromH / Math.max(1, dstHeight));
  const fromTranslateX = fromX + fromW / 2 - (dstLeft + dstWidth / 2);
  const fromTranslateY = fromY + fromH / 2 - (dstTop + dstHeight / 2);

  const dockOpacity = clampUnit(1 - p * 1.5);
  return {
    dstLeft,
    dstTop,
    dstWidth,
    dstHeight,
    translateX: lerp(fromTranslateX, 0, p),
    translateY: lerp(fromTranslateY, 0, p),
    scaleX: lerp(fromScaleX, 1, p),
    scaleY: lerp(fromScaleY, 1, p),
    tintOpacity: clampUnit(1 - p * 2.2),
    glassOpacity: clampUnit(p * 1.6),
    innerOpacity: clampUnit((p - 0.45) / 0.55),
    innerTranslateY: (1 - p) * 14,
    planContentOpacity: 1 - 0.88 * p,
    planContentScale: 1 - 0.03 * p,
    dockOpacity,
    dockTranslateY: (1 - dockOpacity) * 14,
    visible: p > 0.001,
  };
}
