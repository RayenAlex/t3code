import {
  buildTaskPlanViewModel,
  outputRateTitle,
  taskPlanCardTitle,
} from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SessionTaskPlanCard } from "./SessionTaskPlanCard.tsx";
import { useTaskPlanModel, useTaskPlanSource } from "./SessionTaskPlanBar.tsx";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

const RATE_ACTION = "rate";
const CLOSE_ACTION = "close";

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
  const theme = useTheme();
  const model = useTaskPlanModel(projection, live, threadRef.environmentId);
  return (
    <ScrollPage paddingHorizontal={16} paddingTop={8} paddingBottom={24} background={theme.sheet}>
      <SessionTaskPlanCard model={model} onApproval={onApproval} />
    </ScrollPage>
  );
}

/** The task coordination sheet: the run's plan with its steps, and the rate details one tap away. */
export function ThreadTaskPlanScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadTaskPlan"];
  const threadRef = scopeThreadRef(routeParams.environmentId, routeParams.threadId);
  const m = useMessages();
  const theme = useTheme();
  const { projection, snapshot, live, nowMs } = useTaskPlanSource(threadRef);
  const header = snapshot === null ? null : buildTaskPlanViewModel({ snapshot, nowMs, m });
  const count = header?.countText ?? null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar
        title={{
          text: header?.cardTitle ?? taskPlanCardTitle(m),
          ...(count === null ? {} : { subtitle: count }),
        }}
        actions={{
          items: [
            {
              id: RATE_ACTION,
              title: header?.outputRateActionLabel ?? outputRateTitle(m),
              systemImage: "bolt.circle",
            },
            {
              id: CLOSE_ACTION,
              title: header?.collapseLabel ?? taskPlanCardTitle(m),
              systemImage: "xmark",
            },
          ],
          onSelect: (id) => {
            if (id === RATE_ACTION && header?.cardOutputRateRunId != null) {
              navigation.push("ThreadOutputRate", {
                ...routeParams,
                runId: header.cardOutputRateRunId,
              });
            } else if (id === CLOSE_ACTION) navigation.goBack();
          },
        }}
      />
      {projection === null ? null : (
        <SessionTaskPlanBody
          threadRef={threadRef}
          projection={projection}
          live={live}
          onApproval={() => navigation.goBack()}
        />
      )}
    </View>
  );
}
