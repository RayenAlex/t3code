import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { getBuiltInRole } from "./prdDiscussion";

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
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.32),
        backgroundColor: `${accent}1F`,
        borderWidth: 1,
        borderColor: `${accent}66`,
      }}
      className="items-center justify-center"
    >
      <Text
        style={{ color: accent, fontSize: Math.max(10, Math.round(size * 0.34)) }}
        className="font-t3-bold"
      >
        {monogram}
      </Text>
    </View>
  );
}
