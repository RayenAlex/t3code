import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  buildOutputRateDetails,
  outputRateBlankText,
  outputRateTitle,
  splitRateHeroText,
  type OutputRateDetails,
} from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { useTaskPlanSource, type OutputRateTarget } from "./SessionTaskPlanBar";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { RollingRateText } from "./IslandPlanVisuals";

function RateMetricBox({
  title,
  value,
  caption,
  highlight,
  missingText,
  isStreaming,
}: {
  readonly title: string;
  readonly value: {
    readonly text: string;
    readonly estimated: boolean;
    readonly value: number;
  } | null;
  readonly caption: string;
  readonly highlight: boolean;
  readonly missingText: string | null;
  readonly isStreaming?: boolean;
}) {
  return (
    <View className="min-w-0 flex-1 gap-0.5 rounded-lg bg-subtle px-2.5 py-2">
      <Text className="text-2xs font-t3-medium text-foreground">{title}</Text>
      {highlight && value !== null ? (
        <View className="flex-row flex-wrap items-baseline gap-1">
          <RollingRateText
            value={value.value}
            estimated={value.estimated}
            animate={isStreaming ?? false}
            rolling={isStreaming ?? false}
            size={22}
            lineHeight={30}
            textClassName="text-adaptive-sky-600-400 font-t3-bold"
          />
          {splitRateHeroText(value.text).unit !== null ? (
            <Text className="text-xs font-t3-semibold text-foreground-muted">
              {splitRateHeroText(value.text).unit}
            </Text>
          ) : null}
        </View>
      ) : (
        <Text
          className={cn(
            "font-mono text-[22px] font-t3-bold tabular-nums",
            value !== null && highlight ? "text-adaptive-sky-600-400" : "text-foreground",
          )}
        >
          {value === null ? outputRateBlankText(missingText) : value.text}
        </Text>
      )}
      <Text className="text-2xs leading-snug text-foreground-muted">{caption}</Text>
    </View>
  );
}

function UsageRow({
  label,
  value,
  missingText,
}: {
  readonly label: string;
  readonly value: string | null;
  readonly missingText: string | null;
}) {
  return (
    <View className="flex-row items-baseline justify-between gap-2">
      <Text className="text-xs text-foreground-muted">{label}</Text>
      <Text className="font-mono text-xs font-t3-semibold tabular-nums text-foreground">
        {value ?? outputRateBlankText(missingText)}
      </Text>
    </View>
  );
}

function NoteCard({ children }: { readonly children: ReactNode }) {
  return (
    <View className="gap-1.5 rounded-xl border border-border bg-card px-3.5 py-3">{children}</View>
  );
}

function OutputRateBody({
  threadRef,
  projection,
  runId,
  live,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly runId: RunId;
  readonly live: boolean;
}) {
  const m = useMessages();
  const nowMs = useVisibleSecondClock(live, (ms) => toServerClock(threadRef.environmentId, ms));
  const details: OutputRateDetails = buildOutputRateDetails({
    projection,
    runId,
    nowMs,
    environmentId: threadRef.environmentId,
    m,
  });
  return (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-3 px-4 pt-3 pb-6"
    >
      <View className="flex-row gap-2">
        <RateMetricBox
          title={details.modelOutputTitle}
          value={details.modelOutput}
          caption={details.modelOutputCaption}
          highlight
          isStreaming={details.isStreaming}
          missingText={details.missingText}
        />
        <RateMetricBox
          title={details.turnAvgTitle}
          value={details.turnAvg}
          caption={details.turnAvgCaption}
          highlight={false}
          missingText={details.missingText}
        />
      </View>
      <Text className="text-xs leading-relaxed text-foreground-muted">{details.explanation}</Text>
      <NoteCard>
        <UsageRow
          label={details.tokensTitle}
          value={details.tokensText}
          missingText={details.missingText}
        />
        <UsageRow
          label={details.cacheTitle}
          value={details.cacheText}
          missingText={details.missingText}
        />
        <UsageRow
          label={details.latestResponseTitle}
          value={details.latestResponseText}
          missingText={details.missingText}
        />
      </NoteCard>
      {details.context === null ? null : (
        <NoteCard>
          <UsageRow
            label={details.contextTitle}
            value={details.context.text}
            missingText={details.missingText}
          />
          {details.context.usedPercent === null ? null : (
            <View className="h-1.5 overflow-hidden rounded-full bg-foreground/14">
              <View
                className="h-full rounded-full bg-primary"
                style={{ width: `${Math.min(100, Math.max(0, details.context.usedPercent))}%` }}
              />
            </View>
          )}
        </NoteCard>
      )}
    </ScrollView>
  );
}

/** The output-rate sheet: what the run's model streamed at, what it averaged, and what it used. */
export function SessionOutputRateSheet({ route }: StaticScreenProps<OutputRateTarget>) {
  const navigation = useNavigation();
  const m = useMessages();
  const threadRef = scopeThreadRef(route.params.environmentId, route.params.threadId);
  const { projection, live } = useTaskPlanSource(threadRef);
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={outputRateTitle(m)} onClose={() => navigation.goBack()} />
      <ScreenContent>
        {projection === null ? null : (
          <OutputRateBody
            threadRef={threadRef}
            projection={projection}
            runId={route.params.runId}
            live={live}
          />
        )}
      </ScreenContent>
    </View>
  );
}
