import { useAtomValue } from "@effect/atom-react";
import {
  buildIslandPlanViewModel,
  TASK_PLAN_DASH,
  buildTaskPlanViewModel,
  deriveSessionTaskSnapshot,
  latestDockRun,
  type TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useServerNowMs } from "../../lib/useSecondClock.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MonoText, StatusRing } from "./SessionTaskPlanCard.tsx";

/** Resolves the card's data once, against the current second, to decide what follows the clock. */
export function useTaskPlanSource(threadRef: ScopedThreadRef) {
  const detail = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const projection = detail?.projection ?? null;
  const nowMs = useServerNowMs(threadRef.environmentId, false);
  const snapshot =
    projection === null
      ? null
      : deriveSessionTaskSnapshot(projection, nowMs, {
          retainCompletedPlan: true,
          environmentId: threadRef.environmentId,
        });
  const live =
    snapshot !== null &&
    snapshot.runStartedAtMs !== null &&
    snapshot.activity.phase !== "needs_you";
  return { projection, snapshot, live, nowMs };
}

export function useTaskPlanModel(
  projection: OrchestrationV2ThreadProjection,
  live: boolean,
  environmentId: ScopedThreadRef["environmentId"],
): TaskPlanViewModel {
  const m = useMessages();
  const nowMs = useServerNowMs(environmentId, live);
  return buildTaskPlanViewModel({
    snapshot: deriveSessionTaskSnapshot(projection, nowMs, {
      retainCompletedPlan: true,
      environmentId,
    }),
    nowMs,
    m,
  });
}

/** Plan C island & sheet model: execution elapsed excludes settled human waits of this run. */
export function useIslandPlanModel(
  projection: OrchestrationV2ThreadProjection,
  live: boolean,
  environmentId: ScopedThreadRef["environmentId"],
): TaskPlanViewModel {
  const m = useMessages();
  const nowMs = useServerNowMs(environmentId, true);
  const snapshot = deriveSessionTaskSnapshot(projection, nowMs, {
    retainCompletedPlan: true,
    environmentId,
  });
  return buildIslandPlanViewModel({
    base: buildTaskPlanViewModel({ snapshot, nowMs, m }),
    projection,
    nowMs,
    pausedAtMs: snapshot.pausedAtMs,
    m,
  });
}

function SessionTaskPlanStrip({
  threadRef,
  projection,
  live,
  onOpenPlan,
  onOpenRate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly live: boolean;
  readonly onOpenPlan: () => void;
  readonly onOpenRate: (runId: RunId) => void;
}) {
  const theme = useTheme();
  const model = useTaskPlanModel(projection, live, threadRef.environmentId);
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
      <View
        layout={{ flexDirection: "row", alignItems: "center", borderWidth: 1, overflow: "hidden" }}
        style={{ borderColor: theme.border, cornerRadius: 10, background: theme.card }}
      >
        <Pressable
          onPress={onOpenPlan}
          accessibilityTitle={model.expandLabel}
          layout={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingTop: 6,
            paddingBottom: 6,
            paddingLeft: 12,
            paddingRight: 8,
          }}
        >
          <StatusRing tone={model.statusTone} size={12} />
          <Text
            fontSize={11}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1, minWidth: 0 }}
          >
            {model.stripTitleText}
          </Text>
          {model.countText === null ? null : (
            <>
              <MonoText size={11} color={theme.muted}>
                {model.countText}
              </MonoText>
              {model.stripStepsUnitText === null ? null : (
                <Text fontSize={11} color={theme.muted} layout={{ flexShrink: 0 }}>
                  {model.stripStepsUnitText}
                </Text>
              )}
            </>
          )}
          {model.elapsedClockText === null ? null : (
            <>
              <Text fontSize={11} color={theme.muted}>
                ·
              </Text>
              <MonoText size={11} color={theme.muted}>
                {model.elapsedClockText}
              </MonoText>
            </>
          )}
        </Pressable>
        <View layout={{ width: 1, alignSelf: "stretch" }} style={{ background: theme.border }} />
        <Pressable
          onPress={() => {
            if (model.outputRateRunId !== null) onOpenRate(model.outputRateRunId);
          }}
          accessibilityTitle={model.outputRateActionLabel}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 0,
            gap: 4,
            paddingTop: 6,
            paddingBottom: 6,
            paddingLeft: 10,
            paddingRight: 12,
          }}
        >
          <Icon name="bolt.circle" size={12} color={theme.muted} />
          <MonoText size={11} color={theme.muted}>
            {model.outputRateText ?? TASK_PLAN_DASH}
          </MonoText>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * The strip above the composer: the run's status at a glance, opening the task coordination
 * sheet, with its output rate beside it opening the rate details.
 */
export function SessionTaskPlanBar(props: { readonly threadRef: ScopedThreadRef }) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { projection, snapshot, live } = useTaskPlanSource(props.threadRef);
  // A finished turn keeps its plan and its rate on screen; only a thread that never ran hides this.
  if (projection === null || snapshot === null || latestDockRun(projection) === null) return null;
  const target = {
    environmentId: props.threadRef.environmentId,
    threadId: props.threadRef.threadId,
  };
  return (
    <SessionTaskPlanStrip
      threadRef={props.threadRef}
      projection={projection}
      live={live}
      onOpenPlan={() => navigation.push("ThreadTaskPlan", target)}
      onOpenRate={(runId) => navigation.push("ThreadOutputRate", { ...target, runId })}
    />
  );
}
