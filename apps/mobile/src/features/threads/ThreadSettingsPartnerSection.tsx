import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";

/** One choice in the partner section: solo, a saved preset, or the partner a thread already holds. */
export interface ThreadSettingsPartnerChoice {
  readonly key: string;
  readonly title: string;
  /** `Implementer → Reviewer`; null for solo. */
  readonly summary: string | null;
  readonly selected: boolean;
  readonly isDefault?: boolean;
  readonly unavailable?: boolean;
  readonly onPress: () => void;
}

function PartnerChoiceRow(props: { readonly choice: ThreadSettingsPartnerChoice }) {
  const gt = useGT();
  const { choice } = props;
  return (
    <View className={cn("mb-[2px] rounded-xl", choice.selected && "bg-grouped-card")}>
      <Pressable
        accessibilityLabel={[choice.title, choice.summary].filter(Boolean).join(", ")}
        accessibilityRole="radio"
        accessibilityState={{ checked: choice.selected }}
        className="mx-[8px] min-h-[48px] flex-row items-center gap-2 py-1.5 pl-[12px] pr-[8px] active:opacity-70"
        onPress={choice.onPress}
      >
        <View className="min-w-0 flex-1">
          <View className="flex-row items-center gap-[8px]">
            <Text
              className={cn(
                "min-w-0 shrink text-base text-foreground",
                choice.selected ? "font-t3-semibold" : "font-t3-medium",
              )}
              numberOfLines={2}
            >
              {choice.title}
            </Text>
            {choice.isDefault ? (
              <View className="rounded-md bg-foreground/[0.07] px-1.5 py-0.5">
                <Text className="text-3xs font-t3-semibold text-foreground-muted">
                  {gt({ context: "marks the partner new threads start with" })`Default`}
                </Text>
              </View>
            ) : null}
            {choice.unavailable ? (
              <Text className="text-xs text-warning-foreground">
                {gt({ context: "model partner whose models are switched off" })`Unavailable`}
              </Text>
            ) : null}
          </View>
          {choice.summary ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {choice.summary}
            </Text>
          ) : null}
        </View>
        <View className="size-6 shrink-0 items-center justify-center">
          {choice.selected ? (
            <SymbolView
              name="checkmark"
              size={17}
              tintColorClassName="accent-icon"
              type="monochrome"
              weight="semibold"
            />
          ) : null}
        </View>
      </Pressable>
    </View>
  );
}

/** The sheet's first section: who implements and who reviews the next turns, and solo to turn it off. */
export function ThreadSettingsPartnerSection(props: {
  readonly choices: ReadonlyArray<ThreadSettingsPartnerChoice>;
  /** A draft that left the default can return to it. */
  readonly followDefault?: { readonly label: string; readonly onPress: () => void };
}) {
  const gt = useGT();
  const followDefault = props.followDefault;
  return (
    <View className="pb-2">
      <View className="flex-row items-center gap-[6px] px-[14px] pt-[5px] pb-[6px]">
        <SymbolView
          name="person.2"
          size={13}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <Text className="text-xs font-t3-semibold text-foreground-muted" numberOfLines={1}>
          {gt({ context: "section heading for the model partner picker" })`Model partner`}
        </Text>
      </View>
      {props.choices.map((choice) => (
        <PartnerChoiceRow key={choice.key} choice={choice} />
      ))}
      {followDefault ? (
        <Pressable
          accessibilityRole="button"
          className="mx-[8px] min-h-[46px] justify-center rounded-xl px-[12px] active:opacity-60 android:min-h-[48px]"
          onPress={followDefault.onPress}
        >
          <Text className="text-[15px] text-foreground-muted" numberOfLines={1}>
            {followDefault.label}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
