import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { Text, View } from "nitro-ui-renderer";

import { getBuiltInRole } from "./prdDiscussion.ts";

export function PrdDiscussionAvatar(props: {
  readonly role: string;
  readonly label: string;
  readonly color?: string;
  readonly size?: number;
}) {
  const size = props.size ?? 34;
  const roleMeta = getBuiltInRole(props.role);
  const accent = props.color ?? roleMeta?.color ?? "#64748b";
  const monogram =
    roleMeta?.monogram ??
    (props.label.trim().slice(0, 2).toUpperCase() || props.role.slice(0, 2).toUpperCase() || "AI");

  return (
    <View
      layout={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: themeColorWithAlpha(accent, 0.14),
        borderColor: themeColorWithAlpha(accent, 0.42),
        cornerRadius: Math.round(size * 0.32),
      }}
    >
      <Text fontSize={Math.max(10, Math.round(size * 0.34))} fontWeight="bold" color={accent}>
        {monogram}
      </Text>
    </View>
  );
}
