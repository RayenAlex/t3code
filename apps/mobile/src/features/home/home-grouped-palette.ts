import { isDarkThemeColor, type MobileThemeVariables } from "../../lib/mobileTheme";

export interface HomeGroupedPalette {
  readonly dark: boolean;
  readonly canvasColor: string;
  readonly cardColor: string;
  readonly borderColor: string;
  readonly dividerColor: string;
  readonly subtleFill: string;
  readonly amberDot: string;
  readonly amberText: string;
  readonly amberBg: string;
  readonly amberBorder: string;
  readonly workingDot: string;
  readonly workingText: string;
  readonly workingBg: string;
  readonly workingBorder: string;
  readonly recentDot: string;
  readonly recentBg: string;
  readonly activePillBg: string;
  readonly activePillText: string;
}

/** Colors for iOS-style inset grouped project cards over a neutral canvas. */
export function resolveHomeGroupedPalette(theme: MobileThemeVariables): HomeGroupedPalette {
  const dark = isDarkThemeColor(theme["--color-screen"]);
  const groupedCard = theme["--color-grouped-card"];
  const card = theme["--color-card"];
  // Default light themes ship a brighter screen than grouped-card, so cards need the lighter fill.
  const canvasColor = dark ? theme["--color-screen"] : groupedCard;
  const cardColor = dark ? groupedCard : card !== groupedCard ? card : "#FFFFFF";
  return {
    dark,
    canvasColor,
    cardColor,
    borderColor: dark ? "rgba(255, 255, 255, 0.075)" : "rgba(15, 23, 42, 0.06)",
    dividerColor: dark ? "rgba(255, 255, 255, 0.075)" : "rgba(60, 60, 67, 0.11)",
    subtleFill: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(118, 118, 128, 0.10)",
    amberDot: dark ? "#FBBF24" : "#F59E0B",
    amberText: dark ? "#FBBF24" : "#C25E00",
    amberBg: dark ? "rgba(251, 191, 36, 0.15)" : "rgba(245, 158, 11, 0.13)",
    amberBorder: dark ? "rgba(251, 191, 36, 0.28)" : "rgba(245, 158, 11, 0.24)",
    workingDot: dark ? "#38BDF8" : "#0284C7",
    workingText: dark ? "#38BDF8" : "#0284C7",
    workingBg: dark ? "rgba(56, 189, 248, 0.15)" : "rgba(14, 165, 233, 0.12)",
    workingBorder: dark ? "rgba(56, 189, 248, 0.26)" : "rgba(14, 165, 233, 0.22)",
    recentDot: dark ? "#34D399" : "#059669",
    recentBg: dark ? "rgba(52, 211, 153, 0.16)" : "rgba(16, 185, 129, 0.14)",
    activePillBg: theme["--color-foreground"],
    activePillText: cardColor,
  };
}
