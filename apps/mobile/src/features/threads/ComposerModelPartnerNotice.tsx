import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";

/**
 * The partner the next turns run with, above the composer. One in use names itself and clears to
 * solo in one step. One whose models are off is an error that holds the send: falling back to
 * another model would spend the turn on work the user did not ask for.
 */
export function ComposerModelPartnerNotice(props: {
  readonly name: string;
  /** `Implementer → Reviewer`. */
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
          tone="danger"
          icon="exclamationmark.circle"
          title={gt`Model partner unavailable`}
          message={gt`${{ partner: props.name }} needs ${{ models: props.unavailableModels }}. Sending is paused until you switch to solo.`}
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
