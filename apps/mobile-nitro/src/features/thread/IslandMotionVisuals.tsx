import {
  RATE_ROLL_MS,
  createRateSpringController,
  formatRollingRateNumber,
  getLocaleDigits,
  islandProgressGlyph,
  nextRateReelIndex,
  parseKeyedRateRollSlots,
  rateReelResetHomeIndex,
  shouldAnimateStepCheck,
  islandStepPresentation,
  type TaskPlanStepRow,
  type TaskPlanStatusTone,
  type TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AnimationCurve,
  Image,
  Text,
  View,
  type Animator,
  type FontAsset,
  type ViewRef,
} from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useAppearanceTypography } from "../../ui/fonts.ts";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { isReduceMotionEnabled, rasterizeSvg } from "../../ui/uikit.ts";

const RING_SVG_PX = 240;

function ringArcPath(percent: number, cx: number, cy: number, r: number): string {
  const clamped = Math.min(99.99, Math.max(0, percent));
  if (clamped <= 0.05) return "";
  const angle = (clamped / 100) * Math.PI * 2 - Math.PI / 2;
  const startX = cx;
  const startY = cy - r;
  const endX = cx + r * Math.cos(angle);
  const endY = cy + r * Math.sin(angle);
  const largeArc = clamped > 50 ? 1 : 0;
  return `M ${startX.toFixed(2)} ${startY.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${endX.toFixed(2)} ${endY.toFixed(2)}`;
}

const ringSvgCache = new Map<string, ImageLoader>();

function ringImageLoader(color: string, percentBucket: number): ImageLoader {
  const key = `${color}:${percentBucket}`;
  const hit = ringSvgCache.get(key);
  if (hit !== undefined) return hit;
  const size = 100;
  const stroke = 9;
  const r = (size - stroke) / 2;
  const arc = ringArcPath(percentBucket, size / 2, size / 2, r);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="rgba(142,142,147,0.20)" stroke-width="${stroke}"/>` +
    (arc === ""
      ? ""
      : `<path d="${arc}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round"/>`) +
    `</svg>`;
  if (ringSvgCache.size >= 160) {
    ringSvgCache.delete(ringSvgCache.keys().next().value!);
  }
  const loader = new ImageLoader(() => rasterizeSvg(svg, RING_SVG_PX), { allowCaching: true });
  ringSvgCache.set(key, loader);
  return loader;
}

/** Unified progress ring: same `percentValue` and `islandProgressGlyph` as the glass island. */
export function IslandProgressRing(props: {
  readonly model: TaskPlanViewModel;
  readonly color: string;
  readonly size: number;
  readonly textSize?: number;
}) {
  const percentValue = Math.min(100, Math.max(0, props.model.percentValue));
  const bucket = Math.round(percentValue / 2) * 2;
  const loader = useMemo(() => ringImageLoader(props.color, bucket), [props.color, bucket]);
  return (
    <View
      layout={{ width: props.size, height: props.size }}
      style={{ cornerRadius: props.size / 2 }}
    >
      <Image
        image={loader}
        resizeMode="contain"
        layout={{ position: "absolute", top: 0, left: 0, width: props.size, height: props.size }}
      />
      <View
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          width: props.size,
          height: props.size,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          fontSize={props.textSize ?? (props.size >= 40 ? 20 : 9)}
          fontWeight="bold"
          color={props.color}
          numberOfLines={1}
          iosRenderer="label"
        >
          {islandProgressGlyph(props.model)}
        </Text>
      </View>
    </View>
  );
}

const CHECK_SVG_CACHE = new Map<string, ImageLoader>();

function checkImageLoader(progressBucket: number, color: string): ImageLoader {
  const key = `${color}:${progressBucket}`;
  const hit = CHECK_SVG_CACHE.get(key);
  if (hit !== undefined) return hit;
  const offset = (26 * (100 - progressBucket)) / 100;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">` +
    `<path d="M20 6L9 17l-5-5" fill="none" stroke="${color}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="26" stroke-dashoffset="${offset.toFixed(2)}"/>` +
    `</svg>`;
  if (CHECK_SVG_CACHE.size >= 48) CHECK_SVG_CACHE.delete(CHECK_SVG_CACHE.keys().next().value!);
  const loader = new ImageLoader(() => rasterizeSvg(svg, 96), { allowCaching: true });
  CHECK_SVG_CACHE.set(key, loader);
  return loader;
}

function StaticCheck(props: { readonly color: string; readonly size: number }) {
  return (
    <Image
      image={checkImageLoader(100, props.color)}
      resizeMode="contain"
      layout={{ width: props.size, height: props.size }}
    />
  );
}

/** Animated self-drawing check (only mounted for newly completed steps while motion is allowed). */
function SelfDrawingCheck(props: { readonly color: string; readonly size: number }) {
  const [bucket, setBucket] = useState(() => (isReduceMotionEnabled() ? 100 : 0));
  useEffect(() => {
    if (isReduceMotionEnabled()) return;
    let raf = 0;
    let cancelled = false;
    const start = Date.now();
    const tick = () => {
      if (cancelled) return;
      const t = Math.min(1, (Date.now() - start) / 380);
      setBucket(Math.round(t * 10) * 10);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, []);
  const loader = useMemo(() => checkImageLoader(bucket, props.color), [bucket, props.color]);
  return (
    <Image image={loader} resizeMode="contain" layout={{ width: props.size, height: props.size }} />
  );
}

/** Local text roll (prototype setRoll): A rolls up out of the slot, B rolls in from below on change. */
export function IslandRollingText(props: {
  readonly text: string;
  readonly size: number;
  readonly color: string;
  readonly weight?: "medium" | "semibold" | "bold";
  readonly lineHeight?: number;
}) {
  const lineHeight = props.lineHeight ?? Math.ceil(props.size * 1.45);
  const [prevText, setPrevText] = useState(props.text);
  const [outgoing, setOutgoing] = useState<string | null>(null);
  if (prevText !== props.text) {
    setPrevText(props.text);
    setOutgoing(isReduceMotionEnabled() ? null : prevText);
  }

  const aRef = useRef<ViewRef | null>(null);
  const bRef = useRef<ViewRef | null>(null);
  useEffect(() => {
    const a = aRef.current;
    const b = bRef.current;
    if (outgoing === null || isReduceMotionEnabled()) {
      if (a !== null) {
        a.opacity = 0;
        a.setTranslation(0, -lineHeight, 0);
      }
      if (b !== null) {
        b.opacity = 1;
        b.setTranslation(0, 0, 0);
      }
      return;
    }
    if (a !== null) {
      a.opacity = 1;
      a.setTranslation(0, 0, 0);
    }
    if (b !== null) {
      b.opacity = 0;
      b.setTranslation(0, lineHeight, 0);
    }
    let raf = 0;
    let cancelled = false;
    const start = Date.now();
    const tick = () => {
      if (cancelled) return;
      const t = Math.min(1, (Date.now() - start) / 240);
      const eased = 1 - (1 - t) * (1 - t) * (1 - t);
      if (a !== null) {
        a.setTranslation(0, -eased * lineHeight, 0);
        a.opacity = t > 0.85 ? 0 : 1;
      }
      if (b !== null) {
        b.setTranslation(0, (1 - eased) * lineHeight, 0);
        b.opacity = t < 0.15 ? 0 : 1;
      }
      if (t < 1) raf = requestAnimationFrame(tick);
      else setOutgoing(null);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [outgoing, lineHeight]);

  return (
    <View layout={{ height: lineHeight, overflow: "hidden" }}>
      {outgoing === null ? null : (
        <View
          ref={aRef}
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: lineHeight,
            justifyContent: "center",
          }}
          style={{ opacity: 0 }}
        >
          <Text
            fontSize={props.size}
            fontWeight={props.weight ?? "medium"}
            color={props.color}
            numberOfLines={1}
          >
            {outgoing}
          </Text>
        </View>
      )}
      <View
        ref={bRef}
        layout={{
          height: lineHeight,
          justifyContent: "center",
        }}
      >
        <Text
          fontSize={props.size}
          fontWeight={props.weight ?? "medium"}
          color={props.color}
          numberOfLines={1}
        >
          {props.text}
        </Text>
      </View>
    </View>
  );
}

export function IslandBadge(props: { readonly label: string; readonly tone: TaskPlanStatusTone }) {
  const theme = useTheme();
  const fg =
    props.tone === "warning"
      ? theme.warning
      : props.tone === "success"
        ? theme.done
        : props.tone === "working"
          ? "#2563eb"
          : theme.muted;
  return (
    <View
      layout={{
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 2,
        paddingBottom: 2,
        flexShrink: 0,
      }}
      style={{ background: colorWithAlpha(fg, 0.12), cornerRadius: 14 }}
    >
      <View layout={{ width: 6, height: 6 }} style={{ background: fg, cornerRadius: 3 }} />
      <IslandRollingText
        text={props.label}
        size={11.5}
        weight="semibold"
        color={fg}
        lineHeight={18}
      />
    </View>
  );
}

export function IslandStepRowView(props: {
  readonly row: TaskPlanStepRow;
  readonly isLast: boolean;
}) {
  const theme = useTheme();
  const visual = islandStepPresentation(props.row, { isLast: props.isLast });
  const accent = visual.barTone === "warning" ? "#f59e0b" : "#2456d6";
  const nodeBg = visual.doneFill ? "#34c759" : theme.card;
  const labelColor =
    visual.labelTone === "next"
      ? theme.muted
      : visual.labelTone === "done"
        ? colorWithAlpha(theme.foreground, 0.72)
        : theme.foreground;

  // Track completion transitions: steps ALREADY done on first render draw statically; only steps that
  // become done later while mounted animate their check once (and never under Reduce Motion).
  const isDone = visual.checkVisible;
  const [completion, setCompletion] = useState(() => ({ everDone: isDone, animateCount: 0 }));
  if (isDone && !completion.everDone) {
    setCompletion({ everDone: true, animateCount: completion.animateCount + 1 });
  }
  const animateThisCheck = shouldAnimateStepCheck({
    wasDone: completion.animateCount === 0,
    done: isDone,
    reduceMotion: isReduceMotionEnabled(),
  });

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 12,
        paddingTop: 9,
        paddingBottom: 9,
      }}
    >
      <View layout={{ width: 26, alignItems: "center" }}>
        {props.isLast ? null : (
          <View
            layout={{ position: "absolute", top: 26, bottom: -10, left: 12, width: 2 }}
            style={{ background: "rgba(120,120,128,0.20)" }}
          >
            <View
              layout={{
                width: "100%",
                height: visual.connectorFilled ? ("100%" as const) : 0,
              }}
              style={{ background: "#34c759" }}
            />
          </View>
        )}
        <View
          layout={{
            width: 26,
            height: 26,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: visual.doneFill ? 0 : 1.5,
          }}
          style={{
            background: nodeBg,
            cornerRadius: 13,
            borderColor: visual.labelTone === "next" ? "rgba(120,120,128,0.32)" : accent,
          }}
        >
          {visual.checkVisible ? (
            animateThisCheck ? (
              <SelfDrawingCheck key={completion.animateCount} color="#ffffff" size={15} />
            ) : (
              <StaticCheck color="#ffffff" size={15} />
            )
          ) : (
            <View
              layout={{ width: 8, height: 8 }}
              style={{ background: accent, cornerRadius: 4 }}
            />
          )}
        </View>
      </View>

      <View layout={{ flex: 1, minWidth: 0 }}>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text
            fontSize={13}
            fontWeight={visual.labelBold ? "bold" : "medium"}
            color={labelColor}
            numberOfLines={2}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {props.row.label}
          </Text>
          <View layout={{ flexShrink: 0, minWidth: 44, alignItems: "flex-end" }}>
            <IslandRollingText
              text={props.row.rightText}
              size={11.5}
              weight="medium"
              color={
                visual.rightTone === "muted"
                  ? theme.muted
                  : visual.rightTone === "warning"
                    ? "#b45309"
                    : "#2456d6"
              }
              lineHeight={18}
            />
          </View>
        </View>
        {visual.barVisible ? (
          <View layout={{ marginTop: 8 }}>
            <View
              layout={{ height: 5, overflow: "hidden" }}
              style={{ background: "rgba(120,120,128,0.15)", cornerRadius: 3 }}
            >
              <View
                layout={{ width: `${visual.barPercent}%`, height: "100%" }}
                style={{ background: accent, cornerRadius: 3 }}
              />
            </View>
            {visual.durationText === null ? null : (
              <Text fontSize={10.5} color={theme.muted} layout={{ marginTop: 4 }}>
                {visual.durationText}
              </Text>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function IslandRateMetricTile(props: {
  readonly title: string;
  readonly value: string;
  readonly caption: string;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ flex: 1, minWidth: 0, padding: 14 }}
      style={{ background: colorWithAlpha(theme.foreground, 0.045), cornerRadius: 18 }}
    >
      <Text fontSize={11} fontWeight="semibold" color={theme.muted} numberOfLines={2}>
        {props.title}
      </Text>
      <Text
        fontSize={21}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={2}
        layout={{ marginTop: 6 }}
      >
        {props.value}
      </Text>
      <Text fontSize={10} color={theme.muted} layout={{ marginTop: 4 }}>
        {props.caption}
      </Text>
    </View>
  );
}

type IslandRollingRateProps = {
  readonly value?: number | null;
  readonly estimated?: boolean;
  readonly text?: string;
  readonly animate?: boolean;
  readonly rolling?: boolean;
  readonly size: number;
  readonly lineHeight?: number;
  readonly color: string;
  readonly weight?: "medium" | "semibold" | "bold";
};

type ReelRow = { readonly key: string; readonly glyph: string };

function buildReelRows(digits: readonly string[]): readonly ReelRow[] {
  const glyphs = digits.length === 10 ? digits : ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
  return [
    { key: "lead-9", glyph: glyphs[9]! },
    ...glyphs.map((glyph, d) => ({ key: `d-${d}`, glyph })),
    { key: "trail-0", glyph: glyphs[0]! },
  ];
}

type NitroReelTrack = {
  digit: number;
  mounted: boolean;
  rolling: boolean;
  index: number;
  lineHeight: number;
  column: ViewRef | null;
  animator: Animator | null;
  resetTimer: ReturnType<typeof setTimeout> | null;
  gen: number;
};

function stopNitroReel(track: NitroReelTrack) {
  if (track.animator !== null) {
    try {
      track.animator.stopAnimation(true);
    } catch {
      void 0;
    }
    track.animator = null;
  }
  if (track.resetTimer !== null) {
    clearTimeout(track.resetTimer);
    track.resetTimer = null;
  }
}

function syncNitroReel(track: NitroReelTrack, digit: number, animate: boolean) {
  const lineHeight = track.lineHeight;
  const firstSync = !track.mounted;
  track.mounted = true;
  if (firstSync || !animate || isReduceMotionEnabled()) {
    stopNitroReel(track);
    track.rolling = false;
    track.digit = digit;
    track.index = digit + 1;
    track.column?.setTranslation(0, -track.index * lineHeight, 0);
    return;
  }

  if (track.digit === digit && track.rolling) return;

  const target = nextRateReelIndex(track.index, digit);
  const home = rateReelResetHomeIndex(target);
  track.digit = digit;
  track.index = target;
  track.rolling = true;
  stopNitroReel(track);

  const column = track.column;
  if (column !== null) {
    const animator = column.animate(RATE_ROLL_MS / 1000, AnimationCurve.EaseOut, () => {
      column.setTranslation(0, -target * lineHeight, 0);
    });
    animator.startAnimation();
    track.animator = animator;
  }

  const gen = track.gen + 1;
  track.gen = gen;
  track.resetTimer = setTimeout(() => {
    if (track.gen !== gen) return;
    track.resetTimer = null;
    track.rolling = false;
    if (track.animator !== null) {
      try {
        track.animator.stopAnimation(true);
      } catch {
        void 0;
      }
    }
    const settled = home ?? track.index;
    track.index = settled;
    track.column?.setTranslation(0, -settled * track.lineHeight, 0);
  }, RATE_ROLL_MS + 30);
}

function NitroDigitReel(props: {
  readonly digit: number;
  readonly animate: boolean;
  readonly size: number;
  readonly lineHeight: number;
  readonly color: string;
  readonly weight: "medium" | "semibold" | "bold";
  readonly font?: FontAsset;
}) {
  const trackRef = useRef<NitroReelTrack | null>(null);
  if (trackRef.current === null) {
    trackRef.current = {
      digit: props.digit,
      mounted: false,
      rolling: false,
      index: props.digit + 1,
      lineHeight: props.lineHeight,
      column: null,
      animator: null,
      resetTimer: null,
      gen: 0,
    };
  }

  const localeDigits = useMemo(() => getLocaleDigits(), []);
  const reelRows = useMemo(() => buildReelRows(localeDigits), [localeDigits]);
  const widestDigit = localeDigits[8] ?? "8";

  useEffect(() => {
    const track = trackRef.current!;
    track.lineHeight = props.lineHeight;
    syncNitroReel(track, props.digit, props.animate);
  }, [props.digit, props.animate, props.lineHeight]);

  useEffect(() => {
    const track = trackRef.current!;
    return () => stopNitroReel(track);
  }, []);

  return (
    <View
      layout={{
        minWidth: Math.ceil(props.size * 0.72),
        height: props.lineHeight,
        overflow: "hidden",
        flexShrink: 0,
        paddingLeft: 1,
        paddingRight: 1,
      }}
      isUserInteractionEnabled={false}
    >
      <View
        isUserInteractionEnabled={false}
        layout={{ alignItems: "center", height: props.lineHeight }}
        style={{ opacity: 0 }}
      >
        <Text
          fontSize={props.size}
          lineHeight={props.lineHeight}
          fontWeight={props.weight}
          textAlign="center"
          numberOfLines={1}
          ellipsizeMode="clip"
          iosRenderer="core-text"
          layout={{ flexShrink: 0 }}
          {...(props.font !== undefined ? { font: props.font } : {})}
        >
          {widestDigit}
        </Text>
      </View>
      <View
        ref={(view: ViewRef | null) => {
          trackRef.current!.column = view;
        }}
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0 }}
      >
        {reelRows.map((row) => (
          <Text
            key={row.key}
            fontSize={props.size}
            lineHeight={props.lineHeight}
            fontWeight={props.weight}
            color={props.color}
            textAlign="center"
            numberOfLines={1}
            ellipsizeMode="clip"
            iosRenderer="core-text"
            layout={{ height: props.lineHeight, width: "100%" }}
            {...(props.font !== undefined ? { font: props.font } : {})}
          >
            {row.glyph}
          </Text>
        ))}
      </View>
    </View>
  );
}

type NitroRollingStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => string;
  setInput: (input: {
    value: number | null;
    estimated: boolean;
    text: string | undefined;
    animate: boolean;
  }) => void;
  dispose: () => void;
};

function createNitroRollingStore(initialText: string): NitroRollingStore {
  let text = initialText;
  let lastKey = "";
  const listeners = new Set<() => void>();
  const spring = createRateSpringController({
    scheduleFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (handle) => cancelAnimationFrame(handle as number),
    now: () => Date.now(),
    isReducedMotion: () => isReduceMotionEnabled(),
  });

  const emit = (next: string) => {
    if (next === text) return;
    text = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) spring.pause();
      };
    },
    getSnapshot: () => text,
    setInput: ({ value, estimated, text: explicitText, animate }) => {
      if (explicitText !== undefined) {
        lastKey = "";
        spring.setTarget(null, () => {}, true);
        emit(explicitText);
        return;
      }
      const allowAnimation = animate && !isReduceMotionEnabled();
      const key = `${value === null ? "n" : value}:${estimated ? 1 : 0}:${allowAnimation ? 1 : 0}`;
      if (key === lastKey) return;
      lastKey = key;
      spring.setTarget(
        value,
        (next) => emit(next !== null ? formatRollingRateNumber(next, estimated) : ""),
        !allowAnimation,
      );
      if (!spring.isAnimating()) {
        emit(value !== null ? formatRollingRateNumber(value, estimated) : "");
      }
    },
    dispose: () => spring.dispose(),
  };
}

export function IslandRollingRateText(props: IslandRollingRateProps) {
  const lineHeight = props.lineHeight ?? Math.ceil(props.size * 1.45);
  if (props.text !== undefined) {
    return (
      <NitroRateSlots
        text={props.text}
        size={props.size}
        lineHeight={lineHeight}
        color={props.color}
        weight={props.weight ?? "bold"}
        animate={props.animate !== false && !isReduceMotionEnabled()}
      />
    );
  }
  return <IslandRollingValueOnly {...props} lineHeight={lineHeight} />;
}

function NitroRateSlots(props: {
  readonly text: string;
  readonly size: number;
  readonly lineHeight: number;
  readonly color: string;
  readonly weight: "medium" | "semibold" | "bold";
  readonly animate: boolean;
  readonly rolling?: boolean;
}) {
  const { monoFont } = useAppearanceTypography();
  const slots = useMemo(() => parseKeyedRateRollSlots(props.text), [props.text]);

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        height: props.lineHeight,
      }}
    >
      {slots.map((slot) =>
        slot.kind === "text" ? (
          <Text
            key={slot.key}
            fontSize={props.size}
            lineHeight={props.lineHeight}
            fontWeight={props.weight}
            color={props.color}
            numberOfLines={1}
            layout={{ flexShrink: 0 }}
            {...(monoFont !== undefined ? { font: monoFont } : {})}
          >
            {slot.text}
          </Text>
        ) : (
          <NitroDigitReel
            key={slot.key}
            digit={slot.digit}
            animate={props.rolling ?? props.animate}
            size={props.size}
            lineHeight={props.lineHeight}
            color={props.color}
            weight={props.weight}
            font={monoFont}
          />
        ),
      )}
    </View>
  );
}

function IslandRollingValueOnly(
  props: Omit<IslandRollingRateProps, "text"> & { readonly lineHeight: number },
) {
  const initialValue =
    props.value !== undefined && props.value !== null && Number.isFinite(props.value)
      ? Math.max(0, props.value)
      : null;
  const initialText = formatRollingRateNumber(initialValue ?? 0, props.estimated ?? false);
  const [store] = useState(() => createNitroRollingStore(initialText));
  const displayText = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const animate = props.animate !== false && !isReduceMotionEnabled();
  const estimated = props.estimated ?? false;

  useEffect(() => {
    store.setInput({ value: initialValue, estimated, text: undefined, animate });
  }, [store, initialValue, estimated, animate]);

  return (
    <View layout={{ flexShrink: 0, height: props.lineHeight }}>
      <NitroRateSlots
        text={displayText}
        size={props.size}
        lineHeight={props.lineHeight}
        color={props.color}
        weight={props.weight ?? "bold"}
        animate={animate}
        rolling={props.rolling}
      />
    </View>
  );
}

export function IslandRateHeroBar(props: {
  readonly percent: number | null;
  readonly animate?: boolean;
}) {
  const trackRef = useRef<ViewRef | null>(null);
  const fillRef = useRef<ViewRef | null>(null);
  const stateRef = useRef<{ animator: Animator | null; trackWidth: number }>({
    animator: null,
    trackWidth: 0,
  });

  const percent = props.percent;
  const animate = props.animate !== false;

  useEffect(() => {
    const state = stateRef.current;
    if (state.animator !== null) {
      try {
        state.animator.stopAnimation(true);
      } catch {
        void 0;
      }
    }

    const fraction = percent === null ? 0 : Math.min(1, Math.max(0, percent / 100));
    let raf = 0;
    const measure = () => {
      const measured = trackRef.current?.getFrame().width ?? 0;
      if (measured > 0) state.trackWidth = measured;
      return state.trackWidth;
    };
    const applyTransform = () => {
      const fill = fillRef.current;
      if (fill === null) return;
      const trackWidth = measure();
      fill.setScale(Math.max(0.0001, fraction), 1, 1);
      fill.setTranslation((-trackWidth * (1 - fraction)) / 2, 0, 0);
    };

    if (!animate || isReduceMotionEnabled()) {
      applyTransform();
    } else {
      measure();
      const fill = fillRef.current;
      if (fill !== null && state.trackWidth > 0) {
        const animator = fill.animate(0.24, AnimationCurve.EaseOut, applyTransform);
        state.animator = animator;
        animator.startAnimation();
      } else {
        applyTransform();
      }
    }

    if (state.trackWidth <= 0) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        applyTransform();
      });
    }

    return () => {
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [percent, animate]);

  useEffect(() => {
    const state = stateRef.current;
    return () => {
      if (state.animator !== null) {
        try {
          state.animator.stopAnimation(true);
        } catch {
          void 0;
        }
      }
    };
  }, []);

  return (
    <View
      ref={trackRef}
      layout={{ marginTop: 12, height: 7, overflow: "hidden" }}
      style={{ background: "rgba(255,255,255,0.75)", cornerRadius: 4 }}
    >
      <View
        ref={(view: ViewRef | null) => {
          fillRef.current = view;
        }}
        layout={{ width: "100%", height: "100%" }}
        style={{ background: "#2f6bff", cornerRadius: 4, scaleX: 0.0001 }}
      />
    </View>
  );
}
