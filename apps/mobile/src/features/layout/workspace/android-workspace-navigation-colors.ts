import {
  flattenThemeColor,
  isDarkThemeColor,
  themeAccentWithContrast,
  themeColorWithAlpha,
  themeColorWithContrast,
  type MobileThemeVariables,
} from "../../../lib/mobileTheme";

// A dark page swallows the native shadow, so the fill alone has to lift the pill off the page
// and off the cards it floats over.
function floatingContainerColor(colors: MobileThemeVariables) {
  const screen = colors["--color-screen"];
  const fill = flattenThemeColor(colors["--color-secondary"], screen);
  if (!isDarkThemeColor(screen)) return fill;
  return themeColorWithContrast(
    fill,
    [screen, flattenThemeColor(colors["--color-grouped-card"], screen)],
    1.25,
  );
}

export interface FloatingGlassNavigationColors {
  readonly surfaceTop: string;
  readonly surfaceMiddle: string;
  readonly surfaceBottom: string;
  readonly highlightColor: string;
  readonly borderColor: string;
  readonly lensTop: string;
  readonly lensBottom: string;
  readonly lensBorderColor: string;
  readonly selectedColor: string;
  readonly selectedIconColor: string;
  readonly unselectedColor: string;
  readonly unselectedIconColor: string;
  readonly orbTop: string;
  readonly orbMiddle: string;
  readonly orbBottom: string;
  readonly orbHighlight: string;
  readonly orbBorder: string;
  readonly orbRing: string;
  readonly orbIconColor: string;
}

function floatingGlassColors(colors: MobileThemeVariables): FloatingGlassNavigationColors {
  const screen = colors["--color-screen"] ?? "#fcfcfc";
  const dark = isDarkThemeColor(screen);
  const primary = colors["--color-primary"] ?? "#1b4ed8";
  const primaryText = colors["--color-primary-text"] ?? primary;
  if (dark) {
    const lensBase = flattenThemeColor(themeColorWithAlpha(primary, 0.22), "#1D202A");
    const selectedColor = themeColorWithContrast("#7CC0FF", lensBase, 4.5);
    return {
      surfaceTop: "rgba(48, 52, 64, 0.86)",
      surfaceMiddle: "rgba(26, 28, 36, 0.80)",
      surfaceBottom: "rgba(34, 37, 47, 0.88)",
      highlightColor: "rgba(255, 255, 255, 0.28)",
      borderColor: "rgba(255, 255, 255, 0.16)",
      lensTop: themeColorWithAlpha(primary, 0.3),
      lensBottom: themeColorWithAlpha(primary, 0.14),
      lensBorderColor: themeColorWithAlpha(primaryText, 0.32),
      selectedColor,
      selectedIconColor: selectedColor,
      unselectedColor: "#A1A6B3",
      unselectedIconColor: "#A1A6B3",
      orbTop: "rgba(56, 152, 255, 0.34)",
      orbMiddle: "rgba(30, 58, 96, 0.72)",
      orbBottom: "rgba(37, 99, 235, 0.42)",
      orbHighlight: "rgba(255, 255, 255, 0.28)",
      orbBorder: "rgba(255, 255, 255, 0.22)",
      orbRing: "rgba(0, 0, 0, 0.45)",
      orbIconColor: "#8AC5FF",
    };
  }
  const lensBase = flattenThemeColor(themeColorWithAlpha(primary, 0.08), "#FFFFFF");
  const brightAccent = themeAccentWithContrast(primary, ["#000000"], 5.8);
  return {
    surfaceTop: "rgba(255, 255, 255, 0.92)",
    surfaceMiddle: "rgba(250, 252, 255, 0.80)",
    surfaceBottom: "rgba(255, 255, 255, 0.90)",
    highlightColor: "rgba(255, 255, 255, 0.98)",
    borderColor: "rgba(15, 23, 42, 0.06)",
    lensTop: "rgba(255, 255, 255, 0.98)",
    lensBottom: themeColorWithAlpha(lensBase, 0.94),
    lensBorderColor: themeColorWithAlpha(brightAccent, 0.18),
    selectedColor: themeColorWithContrast(brightAccent, lensBase, 4.5),
    selectedIconColor: brightAccent,
    unselectedColor: "#647084",
    unselectedIconColor: "#748196",
    orbTop: "rgba(255, 255, 255, 0.95)",
    orbMiddle: "rgba(240, 247, 255, 0.90)",
    orbBottom: themeColorWithAlpha(
      flattenThemeColor(themeColorWithAlpha(brightAccent, 0.12), "#F0F7FF"),
      0.92,
    ),
    orbHighlight: "rgba(255, 255, 255, 0.92)",
    orbBorder: "rgba(255, 255, 255, 0.98)",
    orbRing: "rgba(15, 23, 42, 0.06)",
    orbIconColor: brightAccent,
  };
}

export function androidWorkspaceNavigationColors(
  colors: MobileThemeVariables,
  rail: boolean,
  floating = false,
) {
  const screen = colors["--color-screen"];
  const header = flattenThemeColor(colors["--color-header"], screen);
  const containerColor = rail
    ? header
    : floating
      ? floatingContainerColor(colors)
      : flattenThemeColor(themeColorWithAlpha(colors["--color-header-foreground"], 0.05), header);
  // The lifted dark pill already took the secondary fill's place, so its indicator lifts further.
  const indicatorColor = themeColorWithContrast(
    floating && isDarkThemeColor(screen)
      ? containerColor
      : flattenThemeColor(colors["--color-secondary"], containerColor),
    containerColor,
    1.5,
  );
  const floatingGlass = floatingGlassColors(colors);
  return {
    containerColor,
    indicatorColor,
    selectedColor: floating
      ? floatingGlass.selectedColor
      : themeColorWithContrast(
          flattenThemeColor(colors["--color-secondary-foreground"], indicatorColor),
          [indicatorColor, containerColor],
        ),
    unselectedColor: floating
      ? floatingGlass.unselectedColor
      : flattenThemeColor(colors["--color-header-foreground"], containerColor),
    floatingGlass,
  };
}
