import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { buildTaskPlanViewModel, taskPlanCardTitle } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useMessages } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SessionTaskPlanCard, TaskPlanCountPill } from "./SessionTaskPlanCard";
import { useTaskPlanModel, useTaskPlanSource, type TaskPlanTarget } from "./SessionTaskPlanBar";

function SessionTaskPlanBody({
  threadRef,
  projection,
  live,
  onApproval,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly live: boolean;
  readonly onApproval: () => void;
}) {
  const model = useTaskPlanModel(projection, live, threadRef.environmentId);
  return (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-4 pt-2 pb-6"
    >
      <SessionTaskPlanCard model={model} onApproval={onApproval} />
    </ScrollView>
  );
}

/** The task coordination sheet: the run's plan with its steps, and the rate details one tap away. */
export function SessionTaskPlanSheet({ route }: StaticScreenProps<TaskPlanTarget>) {
  const navigation = useNavigation();
  const m = useMessages();
  const threadRef = scopeThreadRef(route.params.environmentId, route.params.threadId);
  const { projection, snapshot, live, nowMs } = useTaskPlanSource(threadRef);
  const header = snapshot === null ? null : buildTaskPlanViewModel({ snapshot, nowMs, m });
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={header?.cardTitle ?? taskPlanCardTitle(m)}
        onClose={() => navigation.goBack()}
        actions={
          header === null
            ? undefined
            : [
                {
                  accessibilityLabel: header.outputRateActionLabel,
                  icon: "bolt.circle",
                  onPress: () => {
                    if (header.cardOutputRateRunId !== null) {
                      navigation.navigate("ThreadOutputRate", {
                        ...route.params,
                        runId: header.cardOutputRateRunId,
                      });
                    }
                  },
                },
              ]
        }
        trailing={header === null ? undefined : <TaskPlanCountPill model={header} />}
      />
      <ScreenContent>
        {projection === null ? null : (
          <SessionTaskPlanBody
            threadRef={threadRef}
            projection={projection}
            live={live}
            onApproval={() => navigation.goBack()}
          />
        )}
      </ScreenContent>
    </View>
  );
}
