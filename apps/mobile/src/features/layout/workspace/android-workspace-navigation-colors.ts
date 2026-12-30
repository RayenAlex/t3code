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
  if (dark) {
    const selectedColor = themeColorWithContrast("#7CC0FF", ["#303033", "#383b44"], 4.8);
    return {
      surfaceTop: "rgba(39, 42, 49, 0.44)",
      surfaceMiddle: "rgba(24, 26, 32, 0.38)",
      surfaceBottom: "rgba(30, 33, 40, 0.44)",
      highlightColor: "rgba(255, 255, 255, 0.24)",
      borderColor: "rgba(255, 255, 255, 0.14)",
      lensTop: "rgba(255, 255, 255, 0.105)",
      lensBottom: "rgba(255, 255, 255, 0.105)",
      lensBorderColor: "rgba(255, 255, 255, 0.16)",
      selectedColor,
      selectedIconColor: selectedColor,
      unselectedColor: "#FFFFFF",
      unselectedIconColor: "#FFFFFF",
      orbTop: "rgba(39, 42, 49, 0.44)",
      orbMiddle: "rgba(24, 26, 32, 0.38)",
      orbBottom: "rgba(30, 33, 40, 0.44)",
      orbHighlight: "rgba(255, 255, 255, 0.24)",
      orbBorder: "rgba(255, 255, 255, 0.16)",
      orbRing: "rgba(255, 255, 255, 0.10)",
      orbIconColor: selectedColor,
    };
  }
  const restPillSurface = flattenThemeColor("rgba(15, 23, 42, 0.075)", "#FFFFFF");
  const selectedIconColor =
    primary.toLowerCase() === "#1b4ed8"
      ? "#007AFF"
      : themeAccentWithContrast(primary, ["#000000"], 5.8);
  return {
    surfaceTop: "rgba(255, 255, 255, 0.40)",
    surfaceMiddle: "rgba(255, 255, 255, 0.30)",
    surfaceBottom: "rgba(255, 255, 255, 0.36)",
    highlightColor: "rgba(255, 255, 255, 0.85)",
    borderColor: "rgba(15, 23, 42, 0.08)",
    lensTop: "rgba(15, 23, 42, 0.075)",
    lensBottom: "rgba(15, 23, 42, 0.075)",
    lensBorderColor: "rgba(255, 255, 255, 0.45)",
    selectedColor: themeColorWithContrast(selectedIconColor, ["#e7e7e9", restPillSurface], 4.65),
    selectedIconColor,
    unselectedColor: "#111111",
    unselectedIconColor: "#111111",
    orbTop: "rgba(255, 255, 255, 0.40)",
    orbMiddle: "rgba(255, 255, 255, 0.30)",
    orbBottom: "rgba(255, 255, 255, 0.36)",
    orbHighlight: "rgba(255, 255, 255, 0.85)",
    orbBorder: "rgba(255, 255, 255, 0.45)",
    orbRing: "rgba(15, 23, 42, 0.08)",
    orbIconColor: selectedIconColor,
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
