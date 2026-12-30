import { NativeThemeHost } from "./ui/NativeThemeHost.android";
import { Box, ExtendedFloatingActionButton, Icon, Text } from "@expo/ui/jetpack-compose";
import {
  defaultMinSize,
  fillMaxWidth,
  height,
  onSizeChanged,
  size,
} from "@expo/ui/jetpack-compose/modifiers";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { I18nManager, Pressable, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";
import {
  GlassOrb,
  nativeGlassColor,
} from "../features/layout/workspace/AndroidWorkspaceNavigation";
import { androidWorkspaceNavigationColors } from "../features/layout/workspace/android-workspace-navigation-colors";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { resolveScaledTextRole } from "../lib/appearancePreferences";
import { isDarkThemeColor } from "../lib/mobileTheme";

/** Keep the animated width and icon positioning entirely inside Compose, not Yoga. */
export function ScrollComposeButton(props: {
  readonly expanded: boolean;
  readonly onPress: () => void;
  readonly size?: number;
  readonly floatingGlass?: boolean;
  readonly glassScopeId?: string;
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const gt = useGT();
  const { appearance, themeVariables: colors } = useAppearancePreferences();
  const typography = resolveScaledTextRole("footnote", appearance.baseFontSize);
  const { iconSize, fabSize: scaledFabSize } = useAndroidControlSizing();
  const fabSize = props.size ?? scaledFabSize;
  const nativeSize = Math.max(56, fabSize);
  const scale = fabSize / nativeSize;
  const nativeIconSize = Math.round(iconSize / scale);
  const [buttonWidth, setButtonWidth] = useState(nativeSize);
  const rememberWidth = ({ width }: { width: number }) => {
    setButtonWidth((previous) => Math.max(previous, width));
  };
  const reducedMotion = useReducedMotion();
  const pressProgress = useSharedValue(0);
  const orbAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + 0.12 * pressProgress.value }],
  }));
  const orbHighlightStyle = useAnimatedStyle(() => ({
    opacity: pressProgress.value,
  }));
  if (props.floatingGlass) {
    const dark = isDarkThemeColor(colors["--color-screen"] ?? "#fcfcfc");
    const glass = androidWorkspaceNavigationColors(colors, false, true).floatingGlass;
    const radius = fabSize / 2;
    const composeIconSize = Math.min(24, Math.max(19, Math.round(fabSize * 0.4)));
    const animatePress = (pressed: boolean) => {
      if (reducedMotion) {
        pressProgress.set(pressed ? 1 : 0);
        return;
      }
      pressProgress.set(
        withSpring(
          pressed ? 1 : 0,
          pressed
            ? { damping: 14, stiffness: 420, mass: 0.8 }
            : { damping: 12, stiffness: 360, mass: 0.85 },
        ),
      );
    };
    return (
      <View
        pointerEvents="box-none"
        className={props.className}
        style={[{ left: 20 }, props.style, { height: fabSize }]}
      >
        <Animated.View
          pointerEvents="none"
          importantForAccessibility="no-hide-descendants"
          style={[
            {
              position: "absolute",
              right: 0,
              top: 0,
              width: fabSize,
              height: fabSize,
              borderRadius: radius,
              elevation: dark ? 8 : 5,
              shadowColor: dark ? "#000000" : "#0F172A",
              shadowOpacity: dark ? 0.2 : 0.1,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 6 },
              alignItems: "center",
              justifyContent: "center",
              overflow: "visible",
            },
            orbAnimatedStyle,
          ]}
        >
          <GlassOrb
            scopeId={props.glassScopeId ?? ""}
            dark={dark}
            barTop={nativeGlassColor(glass.orbTop)}
            barMid={nativeGlassColor(glass.orbMiddle)}
            barBottom={nativeGlassColor(glass.orbBottom)}
            borderColor={nativeGlassColor(glass.orbBorder)}
            ringColor={nativeGlassColor(glass.orbRing)}
            style={{ position: "absolute", width: fabSize, height: fabSize }}
          />
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                top: 0,
                right: 0,
                bottom: 0,
                left: 0,
                borderRadius: radius,
                borderWidth: 1.5,
                borderColor: glass.orbHighlight,
                backgroundColor: "rgba(255, 255, 255, 0.16)",
              },
              orbHighlightStyle,
            ]}
          />
          <Svg width={composeIconSize} height={composeIconSize} viewBox="0 0 24 24" fill="none">
            <Path
              d="M12 20h9"
              stroke={glass.orbIconColor}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"
              stroke={glass.orbIconColor}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
        </Animated.View>
        <Pressable
          onPress={props.onPress}
          onPressIn={() => animatePress(true)}
          onPressOut={() => animatePress(false)}
          accessibilityRole="button"
          accessibilityLabel={gt`New thread`}
          android_ripple={{ foreground: true, borderless: true }}
          style={{
            position: "absolute",
            right: 0,
            top: 0,
            bottom: 0,
            width: fabSize,
            borderRadius: radius,
            overflow: "hidden",
          }}
        />
      </View>
    );
  }
  return (
    <View
      pointerEvents="box-none"
      className={props.className}
      style={[{ left: 20 }, props.style, { height: fabSize }]}
    >
      <View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        style={{
          transform: [{ scale }],
          transformOrigin: I18nManager.isRTL ? "top left" : "top right",
        }}
      >
        <NativeThemeHost
          matchContents={{ vertical: true }}
          ignoreSafeAreaKeyboardInsets
          style={{ width: "100%" }}
        >
          <Box modifiers={[fillMaxWidth()]} contentAlignment="centerEnd">
            <ExtendedFloatingActionButton
              expanded={props.expanded}
              containerColor={colors["--color-primary"]}
              modifiers={[
                defaultMinSize({ minWidth: nativeSize }),
                height(nativeSize),
                onSizeChanged(rememberWidth),
              ]}
            >
              <ExtendedFloatingActionButton.Icon>
                <Box modifiers={[size(nativeIconSize, nativeIconSize)]}>
                  <Icon
                    source={require("../../assets/icons/compose.xml")}
                    size={nativeIconSize}
                    tint={colors["--color-primary-foreground"]}
                  />
                </Box>
              </ExtendedFloatingActionButton.Icon>
              <ExtendedFloatingActionButton.Text>
                <Text
                  color={colors["--color-primary-foreground"]}
                  style={{
                    fontSize: typography.fontSize / scale,
                    lineHeight: typography.lineHeight / scale,
                    fontWeight: "500",
                  }}
                >
                  {gt`New thread`}
                </Text>
              </ExtendedFloatingActionButton.Text>
            </ExtendedFloatingActionButton>
          </Box>
        </NativeThemeHost>
      </View>
      {/* The visual host is wider than the button; only this target intercepts list touches. */}
      <Pressable
        onPress={props.onPress}
        accessibilityRole="button"
        accessibilityLabel={gt`New thread`}
        android_ripple={{ foreground: true }}
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          bottom: 0,
          width: props.expanded ? buttonWidth * scale : fabSize,
          borderRadius: 16 * scale,
          overflow: "hidden",
        }}
      />
    </View>
  );
}
