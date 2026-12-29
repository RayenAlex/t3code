import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { useMessages } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { environmentThreadDetails } from "../../state/threads";
import {
  buildIslandPlanViewModel,
  TASK_PLAN_DASH,
  buildTaskPlanViewModel,
  deriveSessionTaskSnapshot,
  latestDockRun,
  type TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import { TaskPlanStatusRing } from "./SessionTaskPlanCard";
import { useVisibleSecondClock } from "./use-visible-second-clock";

type TaskPlanTarget = {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly threadId: ScopedThreadRef["threadId"];
};

/** One run's rate details: the strip names the latest run, a plan's header names the run it shows. */
type OutputRateTarget = TaskPlanTarget & { readonly runId: RunId };

/** Resolves the card's data once, against the current second, to decide what follows the clock. */
export function useTaskPlanSource(threadRef: ScopedThreadRef | null) {
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const atom = useMemo(
    () =>
      environmentId === null || threadId === null
        ? Atom.make(null)
        : environmentThreadDetails.threadAtom({ environmentId, threadId } as ScopedThreadRef),
    [environmentId, threadId],
  );
  const detail = useAtomValue(atom);
  const projection = detail?.projection ?? null;
  const fallbackEnvironmentId = threadRef?.environmentId ?? null;
  const nowMs = useVisibleSecondClock(false, (ms) =>
    fallbackEnvironmentId === null ? ms : toServerClock(fallbackEnvironmentId, ms),
  );
  const snapshot =
    projection === null || fallbackEnvironmentId === null
      ? null
      : deriveSessionTaskSnapshot(projection, nowMs, {
          retainCompletedPlan: true,
          environmentId: fallbackEnvironmentId,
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
  const nowMs = useVisibleSecondClock(live, (ms) => toServerClock(environmentId, ms));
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
  const nowMs = useVisibleSecondClock(true, (ms) => toServerClock(environmentId, ms));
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
  const model = useTaskPlanModel(projection, live, threadRef.environmentId);
  return (
    <View className="mb-1.5 flex-row items-center overflow-hidden rounded-[10px] border border-border bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={model.expandLabel}
        onPress={onOpenPlan}
        className="min-w-0 flex-1 flex-row items-center gap-[5px] py-1.5 pl-3 pr-2 active:opacity-60"
      >
        <TaskPlanStatusRing tone={model.statusTone} size={12} />
        <Text numberOfLines={1} className="min-w-0 flex-1 text-[11px] font-t3-bold text-foreground">
          {model.stripTitleText}
        </Text>
        {model.countText !== null ? (
          <>
            <Text className="font-mono text-[11px] tabular-nums text-foreground-muted">
              {model.countText}
            </Text>
            {model.stripStepsUnitText !== null ? (
              <Text className="text-[11px] text-foreground-muted">{model.stripStepsUnitText}</Text>
            ) : null}
          </>
        ) : null}
        {model.elapsedClockText !== null ? (
          <>
            <Text className="text-[11px] text-foreground-muted">·</Text>
            <Text className="font-mono text-[11px] tabular-nums text-foreground-muted">
              {model.elapsedClockText}
            </Text>
          </>
        ) : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={model.outputRateActionLabel}
        onPress={() => {
          if (model.outputRateRunId !== null) onOpenRate(model.outputRateRunId);
        }}
        className="shrink-0 flex-row items-center gap-1 border-l border-border py-1.5 pl-2.5 pr-3 active:opacity-60"
      >
        <SymbolView name="bolt.circle" size={12} tintColorClassName="text-foreground-muted" />
        <Text
          className="font-mono text-[11px] tabular-nums text-foreground-muted"
          numberOfLines={1}
        >
          {model.outputRateText ?? TASK_PLAN_DASH}
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * The strip above the composer: the run's status at a glance, opening the task coordination
 * sheet, with its output rate beside it opening the rate details.
 */
export function SessionTaskPlanBar(props: { readonly threadRef: ScopedThreadRef }) {
  const navigation = useNavigation();
  const { projection, snapshot, live } = useTaskPlanSource(props.threadRef);
  // A finished turn keeps its plan and its rate on screen; only a thread that never ran hides this.
  if (projection === null || snapshot === null || latestDockRun(projection) === null) return null;
  const target: TaskPlanTarget = {
    environmentId: props.threadRef.environmentId,
    threadId: props.threadRef.threadId,
  };
  return (
    <SessionTaskPlanStrip
      threadRef={props.threadRef}
      projection={projection}
      live={live}
      onOpenPlan={() => navigation.navigate("ThreadTaskPlan", target)}
      onOpenRate={(runId) => navigation.navigate("ThreadOutputRate", { ...target, runId })}
    />
  );
}

export type { OutputRateTarget, TaskPlanTarget };
