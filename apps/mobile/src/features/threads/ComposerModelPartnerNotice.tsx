import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";

/**
 * The partner the next turns run with, above the composer. One in use names itself and clears to
 * solo in one step. One whose roles are unavailable warns without blocking sends to the lead model.
 */
export function ComposerModelPartnerNotice(props: {
  readonly name: string;
  /** `Planner · Implementer → Reviewer`. */
  readonly summary: string;
  /** The off models an unavailable partner needs, when it needs any. */
  readonly unavailableModels: string | null;
  readonly onSwitchToSolo: () => void;
}) {
  const gt = useGT();
  if (props.unavailableModels !== null) {
    return (
      <View className="px-1 pb-2">
        <Notice
          floating
          tone="warning"
          icon="exclamationmark.triangle"
          title={gt`Model partner role unavailable`}
          message={gt`${{ partner: props.name }} is missing ${{ models: props.unavailableModels }}. You can still chat with the lead model.`}
          action={{ label: gt`Switch to solo`, onPress: props.onSwitchToSolo }}
        />
      </View>
    );
  }
  return (
    <View className="px-1 pb-2">
      <Notice
        floating
        icon="person.2"
        message={gt`Partner: ${{ partner: props.summary }}`}
        onDismiss={props.onSwitchToSolo}
        dismissLabel={gt`Switch to solo`}
      />
    </View>
  );
}
