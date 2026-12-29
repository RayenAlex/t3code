import {
  islandProgressGlyph,
  islandStepPresentation,
  type IslandStepPresentation,
  type TaskPlanStatusTone,
  type TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import { useLayoutEffect, useState } from "react";
import { View } from "react-native";
import Animated, {
  ReduceMotion,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { islandEaseOut } from "./islandWorklets";

const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const AnimatedPath = Animated.createAnimatedComponent(Path);

const PALETTE = {
  blue: "#3b82f6",
  accent: "#2456d6",
  amber: "#f59e0b",
  green: "#22c55e",
  gray: "#8e8e93",
} as const;

/**
 * Real progress ring driven by `percentValue` with smooth arc transitions and unified center glyph
 * (`islandProgressGlyph(model)`) shared by the glass island and the expanded sheet.
 */
export function ProgressRing(props: {
  readonly model: TaskPlanViewModel;
  readonly colorHex: string;
  readonly size: number;
  readonly strokeWidth: number;
  readonly animateChanges?: boolean;
}) {
  const radius = (props.size - props.strokeWidth) / 2;
  const center = props.size / 2;
  const circumference = 2 * Math.PI * radius;
  const fraction = Math.min(1, Math.max(0, props.model.percentValue / 100));
  const animateChanges = props.animateChanges !== false;
  const reducedMotion = useReducedMotion();
  // Unified inner label derived in render from the shared progress glyph helper.
  const innerText = islandProgressGlyph(props.model);

  const targetOffset = circumference * (1 - fraction);
  const arcProps = useAnimatedProps(() => ({
    strokeDashoffset: withTiming(targetOffset, {
      duration: reducedMotion || !animateChanges ? 0 : 320,
      easing: islandEaseOut,
      reduceMotion: ReduceMotion.System,
    }),
  }));

  return (
    <View
      style={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Svg width={props.size} height={props.size}>
        <Circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={PALETTE.gray}
          strokeOpacity={0.16}
          strokeWidth={props.strokeWidth}
        />
        <AnimatedCircle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={props.colorHex}
          strokeWidth={props.strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={targetOffset}
          animatedProps={arcProps}
          transform={`rotate(-90 ${center} ${center})`}
        />
      </Svg>
      <View className="absolute inset-0 items-center justify-center">
        <Text
          numberOfLines={1}
          style={{ color: props.colorHex, fontSize: props.size >= 40 ? 20 : 9, fontWeight: "800" }}
        >
          {innerText}
        </Text>
      </View>
    </View>
  );
}

function SelfDrawCheck(props: {
  readonly visible: boolean;
  readonly animate: boolean;
  readonly size: number;
}) {
  const offset = useDerivedValue(() =>
    withTiming(props.visible ? 0 : 26, {
      duration: props.animate ? 360 : 0,
      easing: islandEaseOut,
      reduceMotion: ReduceMotion.System,
    }),
  );
  const animatedProps = useAnimatedProps(() => ({ strokeDashoffset: offset.value }));
  return (
    <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
      <Svg width={props.size} height={props.size} viewBox="0 0 24 24">
        <AnimatedPath
          d="M20 6L9 17l-5-5"
          fill="none"
          stroke="#ffffff"
          strokeWidth={3.2}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={26}
          animatedProps={animatedProps}
        />
      </Svg>
    </View>
  );
}

const LABEL_CLASS: Record<IslandStepPresentation["labelTone"], string> = {
  done: "text-foreground/70",
  active: "text-foreground",
  warning: "text-foreground",
  next: "text-foreground-muted",
};

const ROLL_LINE_HEIGHT = 20;

export function RollingText(props: {
  readonly text: string;
  readonly lineHeight?: number;
  readonly className?: string;
  readonly textClassName?: string;
}) {
  const lineHeight = props.lineHeight ?? ROLL_LINE_HEIGHT;
  const reducedMotion = useReducedMotion();
  const [roll, setRoll] = useState({ current: props.text, previous: null as string | null });
  if (props.text !== roll.current) {
    setRoll({ current: props.text, previous: reducedMotion ? null : roll.current });
  }
  const progress = useSharedValue(1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Start the native text animation once the incoming and outgoing labels are mounted.
  useLayoutEffect(() => {
    if (roll.previous === null || reducedMotion) {
      progress.value = 1;
      return;
    }
    progress.value = 0;
    progress.value = withTiming(1, {
      duration: 220,
      easing: islandEaseOut,
      reduceMotion: ReduceMotion.System,
    });
  }, [progress, reducedMotion, roll]);
  const incoming = useAnimatedStyle(() => ({
    opacity: Math.min(1, progress.value * 2),
    transform: [{ translateY: (1 - progress.value) * 3 }],
  }));
  const outgoing = useAnimatedStyle(() => ({
    opacity: Math.min(1, (1 - progress.value) * 2.5),
  }));

  return (
    <View
      className={cn("justify-center overflow-hidden", props.className)}
      style={{ height: lineHeight }}
    >
      {roll.previous !== null && !reducedMotion ? (
        <Animated.View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          className="absolute inset-0 justify-center"
          style={outgoing}
        >
          <Text numberOfLines={1} className={props.textClassName}>
            {roll.previous}
          </Text>
        </Animated.View>
      ) : null}
      <Animated.View className="justify-center" style={[{ height: lineHeight }, incoming]}>
        <Text numberOfLines={1} className={props.textClassName}>
          {props.text}
        </Text>
      </Animated.View>
    </View>
  );
}

export function IslandStepRow(props: {
  readonly label: string;
  readonly rightText: string;
  readonly row: Parameters<typeof islandStepPresentation>[0];
  readonly isLast: boolean;
  readonly animateChecks: boolean;
}) {
  const visual = islandStepPresentation(props.row, { isLast: props.isLast });
  const barColor = visual.barTone === "warning" ? PALETTE.amber : PALETTE.blue;
  const rightTextClass =
    visual.rightTone === "muted"
      ? "text-foreground-muted"
      : visual.rightTone === "warning"
        ? "text-adaptive-amber-700-400"
        : "text-adaptive-sky-600-400";
  const barTarget = visual.barPercent;
  const connectorTarget = visual.connectorFilled ? 100 : 0;
  const connectorProgress = useDerivedValue(() =>
    withTiming(connectorTarget, {
      duration: 300,
      easing: islandEaseOut,
      reduceMotion: ReduceMotion.System,
    }),
  );
  const barProgress = useDerivedValue(() =>
    withTiming(barTarget, {
      duration: 300,
      easing: islandEaseOut,
      reduceMotion: ReduceMotion.System,
    }),
  );
  const connectorStyle = useAnimatedStyle(() => ({ height: `${connectorProgress.value}%` }));
  const barStyle = useAnimatedStyle(() => ({ width: `${barProgress.value}%` }));

  return (
    <View className="flex-row items-start gap-3 py-[9px]">
      <View className="w-[26px] shrink-0 items-center self-stretch">
        {!props.isLast ? (
          <View
            className="absolute left-[12px] top-[27px] bottom-[-9px] w-[2px] overflow-hidden rounded-full"
            style={{ backgroundColor: "rgba(120,120,128,0.18)" }}
          >
            <Animated.View
              className="w-full"
              style={[{ backgroundColor: PALETTE.green }, connectorStyle]}
            />
          </View>
        ) : null}
        <View
          className={cn(
            "z-10 h-[26px] w-[26px] items-center justify-center rounded-full",
            visual.doneFill ? "bg-adaptive-emerald-600-400" : "bg-card",
          )}
          style={{
            borderWidth: visual.doneFill ? 0 : 1.5,
            borderColor: visual.labelTone === "next" ? "rgba(120,120,128,0.28)" : barColor,
          }}
        >
          {!visual.checkVisible ? (
            <View className="h-[9px] w-[9px] rounded-full" style={{ backgroundColor: barColor }} />
          ) : null}
          <SelfDrawCheck animate={props.animateChecks} visible={visual.checkVisible} size={15} />
        </View>
      </View>

      <View className="min-w-0 flex-1">
        <View className="flex-row items-start justify-between gap-2">
          <Text
            numberOfLines={2}
            className={cn(
              "min-w-0 flex-1 text-[13px] leading-[1.38]",
              LABEL_CLASS[visual.labelTone],
              visual.labelBold ? "font-t3-bold" : "font-t3-medium",
            )}
          >
            {props.label}
          </Text>
          <View className="shrink-0 min-w-[44px] items-end">
            <RollingText
              text={props.rightText}
              lineHeight={ROLL_LINE_HEIGHT}
              textClassName={cn("font-mono text-[11px] tabular-nums", rightTextClass)}
            />
          </View>
        </View>
        {visual.barVisible || props.row.progressPercent !== null ? (
          <View className="mt-2">
            {visual.barVisible ? (
              <View className="h-[5px] overflow-hidden rounded-full bg-foreground/10">
                <Animated.View
                  className="h-full rounded-full"
                  style={[{ backgroundColor: barColor }, barStyle]}
                />
              </View>
            ) : null}
            {visual.durationText !== null ? (
              <Text className="mt-1 font-mono text-[10.5px] text-foreground-muted">
                {visual.durationText}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function HeroBadge(props: { readonly label: string; readonly tone: TaskPlanStatusTone }) {
  const bgColor =
    props.tone === "warning"
      ? "rgba(245,158,11,0.14)"
      : props.tone === "success"
        ? "rgba(34,197,94,0.14)"
        : "rgba(37,99,235,0.12)";
  const textColor =
    props.tone === "warning" ? "#b45309" : props.tone === "success" ? "#15803d" : "#1d4ed8";
  return (
    <View
      className="self-start flex-row items-center gap-1.5 rounded-full px-2.5 py-[3px]"
      style={{ backgroundColor: bgColor }}
    >
      <View className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: textColor }} />
      <RollingText
        text={props.label}
        lineHeight={18}
        textClassName={
          props.tone === "warning"
            ? "text-[11.5px] font-t3-bold text-adaptive-amber-700-400"
            : props.tone === "success"
              ? "text-[11.5px] font-t3-bold text-adaptive-emerald-600-400"
              : "text-[11.5px] font-t3-bold text-adaptive-sky-600-400"
        }
      />
    </View>
  );
}

export function BoltIcon(props: { readonly color: string; readonly size?: number }) {
  const size = props.size ?? 13;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        d="M13 2L3 14h8l-1 8 11-13h-8l1-7z"
        fill="none"
        stroke={props.color}
        strokeWidth={2.4}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function ShieldIcon(props: { readonly color: string; readonly size?: number }) {
  const size = props.size ?? 13;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z"
        fill="none"
        stroke={props.color}
        strokeWidth={2.2}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function RateMetricTile(props: {
  readonly title: string;
  readonly value: string;
  readonly caption: string;
}) {
  return (
    <View className="min-w-0 flex-1 rounded-[18px] bg-foreground/5 p-3.5">
      <Text numberOfLines={2} className="text-[11px] font-t3-semibold text-foreground-muted">
        {props.title}
      </Text>
      <Text numberOfLines={2} className="mt-1.5 text-[21px] font-t3-bold text-foreground">
        {props.value}
      </Text>
      <Text className="mt-1 text-[10px] text-foreground-muted">{props.caption}</Text>
    </View>
  );
}
