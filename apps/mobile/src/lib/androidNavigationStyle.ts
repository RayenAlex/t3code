export type AndroidNavigationStyle = "one-ui" | "material";

export function resolveAndroidNavigationStyle(
  preference: AndroidNavigationStyle | undefined,
  manufacturer: string | null,
  previewEnabled: boolean,
  compactWindow = false,
): AndroidNavigationStyle {
  return (
    preference ??
    (manufacturer?.toLowerCase() === "samsung" || previewEnabled || compactWindow
      ? "one-ui"
      : "material")
  );
}
