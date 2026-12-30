import {
  NAVIGATION_TAB_LABELS,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { requireNativeView } from "expo";
import { msg, useGT, useMessages } from "gt-react-native";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  Keyboard,
  processColor,
  useWindowDimensions,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { useToolbarLayout } from "../../../components/ui/useToolbarLayout";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { androidWorkspaceNavigationColors } from "./android-workspace-navigation-colors";
import {
  androidWorkspaceTabNavigationState,
  type AndroidWorkspaceNavigationTab,
} from "./android-workspace-tabs";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useSoftKeyboardShowing } from "../../keyboard/useSoftKeyboardShowing";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";
import { useNavigationTabOrder, useHiddenNavigationTabs } from "./navigation-tabs";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsMetrics,
} from "./floating-workspace-tabs";

// Matches RAIL_WIDTH in the native rail.
export const ANDROID_WORKSPACE_RAIL_WIDTH = 72;

interface NativeNavigationProps extends ViewProps {
  readonly rail: boolean;
  readonly floating: boolean;
  readonly tabs: readonly string[];
  readonly tabTitles: Readonly<Record<string, string>>;
  readonly expandedTabTitles: Readonly<Record<string, string>>;
  readonly newThreadTitle: string;
  readonly selectedTab: AndroidWorkspaceNavigationTab;
  readonly dark: boolean;
  readonly textScale: number;
  readonly newEnabled: boolean;
  readonly safeAreaTop: number;
  readonly safeAreaBottom: number;
  readonly headerHeight: number;
  readonly containerColor: number;
  readonly selectedColor: number;
  readonly selectedIconColor?: number;
  readonly indicatorColor: number;
  readonly unselectedColor: number;
  readonly unselectedIconColor?: number;
  readonly actionColor: number;
  readonly actionContentColor: number;
  readonly glassSurfaceTop: number;
  readonly glassSurfaceMiddle: number;
  readonly glassSurfaceBottom: number;
  readonly glassHighlightColor: number;
  readonly glassBorderColor: number;
  readonly glassLensTop: number;
  readonly glassLensBottom: number;
  readonly glassLensBorderColor: number;
  readonly glassScopeId?: string;
  readonly onTabSelected: (
    event: NativeSyntheticEvent<{ readonly tab: AndroidWorkspaceNavigationTab }>,
  ) => void;
  readonly onNewThread: () => void;
  readonly onOverlayChange: (event: NativeSyntheticEvent<{ readonly overlay: boolean }>) => void;
}

const TAB_TITLES = {
  ...NAVIGATION_TAB_LABELS,
  threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
  settings: msg("Settings"),
};

export interface GlassSourceProps extends ViewProps {
  readonly scopeId: string;
  readonly active: boolean;
}

export interface GlassOrbProps extends ViewProps {
  readonly scopeId: string;
  readonly dark: boolean;
  readonly barTop: number;
  readonly barMid: number;
  readonly barBottom: number;
  readonly borderColor: number;
  readonly ringColor: number;
}

const NativeNavigation = requireNativeView<NativeNavigationProps>("T3WorkspaceNavigation");

function resolveGlassSourceView() {
  try {
    return requireNativeView<GlassSourceProps>("T3WorkspaceNavigation", "GlassSource");
  } catch {
    return null;
  }
}

function resolveGlassOrbView() {
  try {
    return requireNativeView<GlassOrbProps>("T3WorkspaceNavigation", "GlassOrb");
  } catch {
    return null;
  }
}

const NativeGlassSource = resolveGlassSourceView();
const NativeGlassOrb = resolveGlassOrbView();

export function GlassSource(props: GlassSourceProps) {
  if (!NativeGlassSource) {
    return <View style={props.style}>{props.children}</View>;
  }
  return <NativeGlassSource {...props} />;
}

export function GlassOrb(props: GlassOrbProps) {
  if (!NativeGlassOrb) return null;
  return <NativeGlassOrb {...props} />;
}

export function nativeGlassColor(value: string) {
  if (typeof processColor !== "function") return 0;
  const color = processColor(value);
  return typeof color === "number" ? color : 0;
}

export function AndroidWorkspaceNavigation(props: {
  readonly onNewThread: () => void;
  readonly rail?: boolean;
  readonly floating?: boolean;
  readonly fillWidth?: boolean;
  readonly paneWidth?: number;
  readonly glassScopeId?: string;
  readonly onSelect?: () => void;
  /** The rail needs the whole workspace while it widens over the list. */
  readonly onOverlayChange?: (overlay: boolean) => void;
}) {
  const workspace = useWorkspaceTabs()!;
  const gt = useGT();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const root = useAndroidWorkspaceRoot();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  const connectionState = useWorkspaceConnectionState();
  const keyboardVisible = useSoftKeyboardShowing();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { themeAppearance, themeVariables: colors } = useAppearancePreferences();
  const { scale, fabSize } = useAndroidControlSizing();
  const window = useWindowDimensions();
  const rail = Boolean(props.rail);
  const floating = !rail && Boolean(props.floating);
  const tabs = [...visibleNavigationTabs(order, hidden, rail ? 5 : 4), "settings" as const];
  const { containerColor, indicatorColor, selectedColor, unselectedColor, floatingGlass } =
    androidWorkspaceNavigationColors(colors, rail, floating);
  const selectedTab = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    root?.settingsOpen ?? false,
    hidden,
    rail ? 5 : 4,
  );
  // FloatingWorkspaceTabs starts the bar at the left inset, so a cutout narrows the room.
  const barWidth = floatingTabsBarWidth(props.paneWidth ?? window.width, insets.left);
  const metrics = floatingTabsMetrics(tabs.length, scale, fabSize, barWidth, props.fillWidth);
  if (!rail && keyboardVisible) return null;

  return (
    <View
      style={
        // The rail draws its own surface and pads the system bars; while open it spans the
        // workspace, so the rest of it must stay transparent.
        rail
          ? { flex: 1 }
          : floating
            ? { overflow: "visible" }
            : { backgroundColor: containerColor, paddingBottom: insets.bottom }
      }
    >
      <NativeNavigation
        rail={rail}
        floating={floating}
        tabs={tabs}
        tabTitles={Object.fromEntries(tabs.map((tab) => [tab, m(TAB_TITLES[tab])]))}
        expandedTabTitles={{ pullRequests: gt`Pull requests` }}
        newThreadTitle={gt`New thread`}
        selectedTab={selectedTab}
        dark={themeAppearance === "dark"}
        textScale={scale}
        newEnabled={connectionState.hasConnections}
        safeAreaTop={toolbar.paddingTop}
        safeAreaBottom={insets.bottom}
        headerHeight={toolbar.height}
        containerColor={nativeGlassColor(containerColor)}
        selectedColor={nativeGlassColor(selectedColor)}
        selectedIconColor={nativeGlassColor(
          floating ? floatingGlass.selectedIconColor : selectedColor,
        )}
        indicatorColor={nativeGlassColor(indicatorColor)}
        unselectedColor={nativeGlassColor(unselectedColor)}
        unselectedIconColor={nativeGlassColor(
          floating ? floatingGlass.unselectedIconColor : unselectedColor,
        )}
        actionColor={nativeGlassColor(colors["--color-primary"])}
        actionContentColor={nativeGlassColor(colors["--color-primary-foreground"])}
        glassSurfaceTop={nativeGlassColor(floatingGlass.surfaceTop)}
        glassSurfaceMiddle={nativeGlassColor(floatingGlass.surfaceMiddle)}
        glassSurfaceBottom={nativeGlassColor(floatingGlass.surfaceBottom)}
        glassHighlightColor={nativeGlassColor(floatingGlass.highlightColor)}
        glassBorderColor={nativeGlassColor(floatingGlass.borderColor)}
        glassLensTop={nativeGlassColor(floatingGlass.lensTop)}
        glassLensBottom={nativeGlassColor(floatingGlass.lensBottom)}
        glassLensBorderColor={nativeGlassColor(floatingGlass.lensBorderColor)}
        glassScopeId={floating ? (props.glassScopeId ?? "") : ""}
        onTabSelected={(event) => {
          Keyboard.dismiss();
          const tab = event.nativeEvent.tab;
          if (tab !== "settings") workspace.dispatch({ type: "select", tab });
          // Reset the root stack even when a nested settings navigator has focus.
          // The provider renders inside the root stack's layout, so the container's root state is
          // that stack's current state.
          const rootState = rootNavigationRef.getRootState();
          // Between list tabs over Home alone the reset changes nothing, but its new state object
          // still re-renders every screen that reads focus.
          const alreadyHome =
            tab !== "settings" &&
            rootState?.routes.length === 1 &&
            rootState.routes[0]?.name === "Home";
          if (root && rootState && !alreadyHome) {
            navigation.dispatch({
              ...CommonActions.reset(
                androidWorkspaceTabNavigationState(rootState, tab, layout.usesSplitView),
              ),
              target: root.key,
            });
          }
          props.onSelect?.();
        }}
        onNewThread={() => {
          Keyboard.dismiss();
          props.onNewThread();
        }}
        onOverlayChange={(event) => props.onOverlayChange?.(event.nativeEvent.overlay)}
        style={
          rail
            ? { flex: 1 }
            : floating
              ? {
                  width: metrics.pill + 2 * FLOATING_TABS.shadow,
                  height: metrics.height + 2 * FLOATING_TABS.shadow,
                }
              : { height: 80 * Math.max(1, scale) }
        }
      />
    </View>
  );
}

export function FloatingWorkspaceTabs(props: {
  readonly fillWidth?: boolean;
  readonly onNewThread: () => void;
  readonly paneWidth?: number;
  readonly glassScopeId?: string;
  readonly onSelect?: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: Math.max(insets.left, FLOATING_TABS.edge) - FLOATING_TABS.shadow,
        right: 0,
        bottom: insets.bottom + FLOATING_TABS.bottom - FLOATING_TABS.shadow,
        alignItems: "flex-start",
        overflow: "visible",
      }}
    >
      <AndroidWorkspaceNavigation {...props} floating />
    </View>
  );
}
