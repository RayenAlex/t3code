import type { ReactNode } from "react";
import { Platform, View, type LayoutChangeEvent } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";
import { resolveHomeGroupedPalette } from "../../features/home/home-grouped-palette";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { KeyboardPaddedBody } from "./KeyboardPaddedBody";

const SURFACE_CLASS_NAMES = {
  sheet: "bg-sheet-solid",
  screen: "bg-screen",
  canvas: "bg-thread-canvas",
  drawer: "bg-drawer",
} as const;

/**
 * The body below a screen's AppBar. On Android it is the rounded card every pane and sheet
 * draws under its bar; a screen picks only the card's surface.
 */
export function ScreenContent({
  children,
  surface = "sheet",
  groupedCanvas = false,
  insetHorizontal,
  fitToContents = false,
  avoidsKeyboard = false,
  onLayout,
}: {
  readonly children: ReactNode;
  readonly surface?: keyof typeof SURFACE_CLASS_NAMES;
  /** Uses an open grouped background so project cards float without an enclosing sheet card. */
  readonly groupedCanvas?: boolean;
  /** Keeps the card off the window edge. Defaults to on wherever the workspace is split. */
  readonly insetHorizontal?: boolean;
  readonly fitToContents?: boolean;
  readonly avoidsKeyboard?: boolean;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const { themeVariables: theme } = useAppearancePreferences();
  const groupedStyle = groupedCanvas
    ? { backgroundColor: resolveHomeGroupedPalette(theme).canvasColor }
    : undefined;
  if (Platform.OS !== "android") {
    return onLayout || groupedStyle ? (
      <View className="flex-1" onLayout={onLayout} style={groupedStyle}>
        {children}
      </View>
    ) : (
      children
    );
  }

  if (groupedCanvas) {
    return (
      <View
        className={fitToContents ? "shrink" : "flex-1"}
        collapsable={false}
        onLayout={onLayout}
        style={[
          groupedStyle,
          { marginHorizontal: (insetHorizontal ?? layout.usesSplitView) ? 4 : 0 },
        ]}
      >
        {avoidsKeyboard && !fitToContents ? (
          <KeyboardPaddedBody>{children}</KeyboardPaddedBody>
        ) : (
          children
        )}
      </View>
    );
  }

  return (
    <View className={fitToContents ? "shrink bg-header" : "flex-1 bg-header"}>
      <View
        className={`overflow-hidden rounded-t-[28px] ${SURFACE_CLASS_NAMES[surface]}`}
        collapsable={false}
        onLayout={onLayout}
        style={{
          flexShrink: 1,
          flexGrow: fitToContents ? 0 : 1,
          flexBasis: fitToContents ? "auto" : 0,
          marginHorizontal: (insetHorizontal ?? layout.usesSplitView) ? 4 : 0,
        }}
      >
        {avoidsKeyboard && !fitToContents ? (
          <KeyboardPaddedBody>{children}</KeyboardPaddedBody>
        ) : (
          children
        )}
      </View>
    </View>
  );
}
