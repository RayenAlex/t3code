import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

export type IslandPartnerPillProps = {
  readonly active: boolean;
  readonly compactLabel: string | null;
  readonly summary: string | null;
  readonly unavailable: boolean;
  readonly onSwitchToSolo: () => void;
  readonly onOpenSettings: () => void;
};

/** Compact partner chip on the glass island's top row; tapping its body opens model settings. */
export function IslandPartnerPill(props: IslandPartnerPillProps) {
  const gt = useGT();
  const soloLabel = gt`Switch to solo`;
  const partnerLabel = gt`Model partner`;
  const restoreLabel = gt`Turn on`;

  return (
    <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
      {props.active && props.compactLabel !== null ? (
        <View
          className="min-w-0 shrink flex-row items-center rounded-full pl-2.5 pr-0.5"
          style={{
            height: 26,
            backgroundColor: props.unavailable ? "rgba(245,158,11,0.14)" : "rgba(37,99,235,0.09)",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.summary ?? `${partnerLabel}: ${props.compactLabel}`}
            onPress={props.onOpenSettings}
            className="min-w-0 max-w-[190px] flex-row items-center gap-1 active:opacity-60"
          >
            <Svg width={11} height={11} viewBox="0 0 24 24">
              <Path
                d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z"
                fill="none"
                stroke={props.unavailable ? "#b45309" : "#1d4ed8"}
                strokeWidth={2.2}
                strokeLinejoin="round"
              />
            </Svg>
            <Text
              numberOfLines={1}
              className="min-w-0 shrink text-[11px] font-t3-bold text-[#1d4ed8]"
            >
              {props.compactLabel}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={soloLabel}
            onPress={props.onSwitchToSolo}
            className="ml-0.5 h-[22px] w-[22px] items-center justify-center rounded-full bg-white/60 active:opacity-60"
          >
            <SymbolView name="xmark" size={10} tintColorClassName="text-foreground-muted" />
          </Pressable>
        </View>
      ) : null}

      {!props.active || props.unavailable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.active && props.unavailable ? partnerLabel : restoreLabel}
          onPress={props.active && props.unavailable ? props.onSwitchToSolo : props.onOpenSettings}
          className="shrink-0 flex-row items-center rounded-full px-2.5 active:opacity-60"
          style={{
            height: 26,
            backgroundColor:
              props.active && props.unavailable ? "rgba(245,158,11,0.14)" : "rgba(37,99,235,0.10)",
          }}
        >
          <SymbolView name="plus" size={10} tintColorClassName="text-adaptive-sky-600-400" />
          <Text
            numberOfLines={1}
            className="max-w-[168px] text-[10.5px] font-t3-bold text-adaptive-sky-600-400"
          >
            {props.active && props.unavailable ? partnerLabel : restoreLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
