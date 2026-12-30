import type { HomeThreadCounts, HomeThreadFilter } from "@t3tools/client-runtime/state/thread-list";
import { msg, useMessages } from "gt-react-native";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { resolveHomeGroupedPalette } from "./home-grouped-palette";

const FILTER_ORDER: ReadonlyArray<HomeThreadFilter> = ["all", "working", "waiting", "recent"];

function CollapseToggleGlyph(props: { readonly collapsed: boolean; readonly color: string }) {
  return (
    <Svg width={14} height={14} viewBox="0 0 16 16" fill="none">
      <Path
        d={
          props.collapsed
            ? "M4.5 6.2L8 3.2l3.5 3M4.5 9.8L8 12.8l3.5-3"
            : "M4.5 3.5L8 6.5l3.5-3M4.5 12.5L8 9.5l3.5 3"
        }
        stroke={props.color}
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function HomeFilterBar(props: {
  readonly activeFilter: HomeThreadFilter;
  readonly counts: HomeThreadCounts;
  readonly allCollapsed: boolean;
  readonly hasFolders: boolean;
  readonly onSelectFilter: (filter: HomeThreadFilter) => void;
  readonly onToggleAllFolders: () => void;
}) {
  const m = useMessages();
  const { themeVariables: theme } = useAppearancePreferences();
  const palette = resolveHomeGroupedPalette(theme);
  const collapseLabel = props.allCollapsed
    ? m(msg("Expand all projects"))
    : m(msg("Collapse all projects"));

  const labelFor = (filter: HomeThreadFilter) => {
    switch (filter) {
      case "all":
        return m(msg({ context: "home thread filter, all threads" })`All`);
      case "working":
        return m(msg({ context: "home thread filter, running threads" })`Running`);
      case "waiting":
        return m(msg({ context: "home thread filter, waiting threads" })`Waiting`);
      case "recent":
        return m(msg({ context: "home thread filter, recent threads" })`Recent`);
    }
  };

  const dotFor = (filter: HomeThreadFilter) => {
    switch (filter) {
      case "working":
        return { dot: palette.workingDot, ring: palette.workingBg };
      case "waiting":
        return { dot: palette.amberDot, ring: palette.amberBg };
      case "recent":
        return { dot: palette.recentDot, ring: palette.recentBg };
      case "all":
        return null;
    }
  };

  return (
    <View style={styles.container}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.scroller}
        contentContainerStyle={styles.scrollerContent}
        keyboardShouldPersistTaps="handled"
      >
        {FILTER_ORDER.map((filter) => {
          const active = props.activeFilter === filter;
          const dot = dotFor(filter);
          const count = props.counts[filter];
          const textColor = active ? palette.activePillText : theme["--color-foreground-secondary"];
          return (
            <Pressable
              key={filter}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => props.onSelectFilter(filter)}
              style={({ pressed }) => [
                styles.pill,
                {
                  backgroundColor: active ? palette.activePillBg : palette.cardColor,
                  borderColor: active ? "transparent" : palette.borderColor,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              {dot ? (
                <View style={[styles.dotHalo, { backgroundColor: dot.ring }]}>
                  <View style={[styles.dot, { backgroundColor: dot.dot }]} />
                </View>
              ) : null}
              <Text numberOfLines={1} style={[styles.pillLabel, { color: textColor }]}>
                {labelFor(filter)}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.pillCount, { color: textColor, opacity: active ? 0.72 : 0.65 }]}
              >
                {count}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={collapseLabel}
        accessibilityState={{ disabled: !props.hasFolders }}
        disabled={!props.hasFolders}
        onPress={props.onToggleAllFolders}
        style={({ pressed }) => [
          styles.collapseHitTarget,
          { opacity: !props.hasFolders ? 0.45 : pressed ? 0.68 : 1 },
        ]}
      >
        <View
          style={[
            styles.collapseCircle,
            {
              backgroundColor: palette.cardColor,
              borderColor: palette.borderColor,
            },
          ]}
        >
          <CollapseToggleGlyph
            collapsed={props.allCollapsed}
            color={theme["--color-foreground-secondary"]}
          />
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 14,
    paddingRight: 6,
    paddingTop: Platform.OS === "android" ? 6 : 2,
    paddingBottom: 6,
    gap: 4,
  },
  scroller: {
    flex: 1,
    minWidth: 0,
  },
  scrollerContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 30,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dotHalo: {
    width: 10,
    height: 10,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pillLabel: {
    fontSize: 12,
    lineHeight: 15,
    fontWeight: "500",
  },
  pillCount: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  collapseHitTarget: {
    width: Platform.OS === "android" ? 48 : 44,
    height: Platform.OS === "android" ? 48 : 44,
    marginVertical: Platform.OS === "android" ? -9 : -7,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  collapseCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
});
