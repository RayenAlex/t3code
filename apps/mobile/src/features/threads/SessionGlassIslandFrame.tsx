import {
  TASK_PLAN_DASH,
  islandBarView,
  type TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import type { SubagentPillSegment } from "@t3tools/client-runtime/state/thread-subagents";
import { useMessages } from "gt-react-native";
import type { RefObject } from "react";
import type { ViewInstance } from "react-native";
import { Pressable, View } from "react-native";
import Animated, { type DerivedValue, useAnimatedStyle } from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { cn } from "../../lib/cn";
import { ProgressRing, RollingRateText, RollingText } from "./IslandPlanVisuals";

/** Island header rows (partner/agents row + task row) placed inside ThreadComposer's glass pill. */
export function SessionGlassIslandHeader(props: {
  readonly model: TaskPlanViewModel | null;
  readonly partnerPill: React.ReactNode;
  readonly agents: SubagentPillSegment | null;
  readonly onOpenAgents: () => void;
  readonly onOpenPlan: () => void;
  readonly onOpenRate: (runId: TaskPlanViewModel["outputRateRunId"]) => void;
}) {
  const m = useMessages();
  const model = props.model;
  const bar = model !== null ? islandBarView({ model, m }) : null;
  const showRingRow = model !== null && bar !== null;

  return (
    <View>
      <View className="flex-row items-center justify-between gap-2 px-[7px] pt-[1px] pb-[7px]">
        <View className="min-w-0 flex-1 flex-row items-center">{props.partnerPill}</View>
        {props.agents !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.agents.accessibilityLabel}
            onPress={props.onOpenAgents}
            className="shrink-0 flex-row items-center gap-1 rounded-full px-2.5 active:opacity-60"
            style={{ height: 26, backgroundColor: "rgba(120,120,128,0.11)" }}
          >
            <SymbolView name="person.2" size={12} tintColorClassName="text-foreground-secondary" />
            <Text className="font-mono text-[11px] font-t3-bold tabular-nums text-foreground">
              {props.agents.label}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {showRingRow && model !== null && bar !== null ? (
        <>
          <View className="mx-2.5 h-px bg-foreground/10" style={{ height: 0.5 }} />
          <View className="flex-row items-center gap-1.5 px-1 pt-[5px] pb-[3px]">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={model.expandLabel}
              onPress={props.onOpenPlan}
              className="min-w-0 flex-1 flex-row items-center gap-2.5 rounded-[20px] px-1.5 py-[6px] active:opacity-60"
            >
              <View
                className="h-[36px] w-[36px] shrink-0 items-center justify-center rounded-full"
                style={{ backgroundColor: ringTint(model) }}
              >
                <ProgressRing
                  model={model}
                  colorHex={ringHex(model)}
                  size={28}
                  strokeWidth={3}
                  animateChanges
                />
              </View>
              <View className="min-w-0 flex-1">
                <RollingText
                  text={bar.title}
                  lineHeight={19}
                  textClassName={cn(
                    "text-[12.6px] font-t3-bold leading-[1.35]",
                    model.complete && !model.historicalPlan
                      ? "text-adaptive-emerald-600-400"
                      : "text-foreground",
                  )}
                />
                <Text
                  numberOfLines={1}
                  className={cn(
                    "mt-[2px] font-mono text-[10.5px] tabular-nums",
                    bar.metaTone === "warning"
                      ? "text-adaptive-amber-700-400"
                      : "text-foreground-muted",
                  )}
                >
                  {bar.metaText}
                </Text>
              </View>
            </Pressable>

            {model.outputRateText !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={model.outputRateActionLabel}
                onPress={() => props.onOpenRate(model.outputRateRunId)}
                className="shrink-0 flex-row items-center gap-1 rounded-full border px-2.5 active:opacity-60"
                style={{
                  height: 33,
                  backgroundColor:
                    bar.metaTone === "warning" ? "rgba(245,158,11,0.12)" : "rgba(37,99,235,0.11)",
                  borderColor: "rgba(37,99,235,0.14)",
                }}
              >
                <Svg width={11} height={11} viewBox="0 0 24 24">
                  <Path
                    d="M13 2L3 14h8l-1 8 11-13h-8l1-7z"
                    fill="none"
                    stroke={bar.metaTone === "warning" ? "#b45309" : "#1d4ed8"}
                    strokeWidth={2.4}
                    strokeLinejoin="round"
                  />
                </Svg>
                {model.outputRateValue !== null ? (
                  <RollingRateText
                    value={model.outputRateValue}
                    estimated={model.outputRateEstimated}
                    animate={model.outputRateStreaming}
                    rolling={model.outputRateStreaming}
                    size={11.5}
                    lineHeight={16}
                    textClassName={cn(
                      "font-t3-bold",
                      bar.metaTone === "warning"
                        ? "text-adaptive-amber-700-400"
                        : "text-adaptive-sky-600-400",
                    )}
                  />
                ) : (
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="clip"
                    className={cn(
                      "shrink-0 font-mono text-[11.5px] font-t3-bold tabular-nums",
                      bar.metaTone === "warning"
                        ? "text-adaptive-amber-700-400"
                        : "text-adaptive-sky-600-400",
                    )}
                  >
                    {(bar.ratePillText ?? TASK_PLAN_DASH).replace(" tok/s", "")}
                  </Text>
                )}
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={model.expandLabel}
                onPress={props.onOpenPlan}
                className="h-[34px] w-7 items-center justify-center active:opacity-60"
              >
                <SymbolView
                  name="chevron.right"
                  size={13}
                  tintColorClassName="text-foreground-muted"
                />
              </Pressable>
            )}
          </View>
          <View className="mx-2.5 mt-[2px] h-px bg-foreground/10" style={{ height: 0.5 }} />
        </>
      ) : null}
    </View>
  );
}

function ringHex(model: TaskPlanViewModel): string {
  switch (model.statusTone) {
    case "warning":
      return "#f59e0b";
    case "success":
      return "#22c55e";
    case "working":
      return "#2563eb";
    case "neutral":
      return "#8e8e93";
  }
}

function ringTint(model: TaskPlanViewModel): string {
  return `${ringHex(model)}14`;
}

/** Outer glass shell wrapping the island header and the embedded ThreadComposer. */
export function SessionGlassIslandFrame(props: {
  readonly bottomInset: number;
  readonly openProgress: DerivedValue<number>;
  readonly sheetOpen: boolean;
  readonly children: React.ReactNode;
  readonly islandRef?: RefObject<ViewInstance | null>;
  readonly onLayoutChange?: () => void;
}) {
  const { openProgress } = props;
  const islandStyle = useAnimatedStyle(() => ({
    opacity: Math.max(0, 1 - openProgress.value * 3.6),
    transform: [{ translateY: openProgress.value <= 0.002 ? 0 : (1 - openProgress.value) * 14 }],
    pointerEvents: openProgress.value <= 0.002 ? ("auto" as const) : ("none" as const),
  }));
  return (
    <View
      ref={props.islandRef}
      collapsable={false}
      onLayout={props.onLayoutChange}
      className="w-full self-center px-[14px]"
      style={{ paddingBottom: props.bottomInset + 8, paddingTop: 8 }}
    >
      <Animated.View
        style={islandStyle}
        accessibilityElementsHidden={props.sheetOpen}
        importantForAccessibility={props.sheetOpen ? "no-hide-descendants" : "auto"}
      >
        <GlassSurface
          chrome="none"
          glassEffectStyle="regular"
          fallbackClassName="border border-composer-border"
          style={{
            borderRadius: 28,
            borderCurve: "continuous",
            borderWidth: 0.5,
            borderColor: "rgba(120,120,128,0.22)",
            shadowColor: "#000",
            shadowOpacity: 0.12,
            shadowRadius: 20,
            shadowOffset: { width: 0, height: 8 },
            paddingHorizontal: 6,
            paddingTop: 5,
            paddingBottom: 4,
          }}
        >
          {props.children}
        </GlassSurface>
      </Animated.View>
    </View>
  );
}
