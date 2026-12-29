import {
  buildOutputRateDetails,
  outputRateBlankText,
  outputRateTitle,
  splitRateHeroText,
  type OutputRateDetails,
} from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useServerNowMs } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { IslandRollingRateText } from "./IslandMotionVisuals.tsx";
import { MonoText } from "./SessionTaskPlanCard.tsx";
import { useTaskPlanSource } from "./SessionTaskPlanBar.tsx";

function RateMetricBox(props: {
  readonly title: string;
  readonly value: OutputRateDetails["modelOutput"];
  readonly caption: string;
  readonly highlight: boolean;
  readonly missingText: string | null;
  readonly isStreaming?: boolean;
}) {
  const theme = useTheme();
  const text = props.value === null ? outputRateBlankText(props.missingText) : props.value.text;
  const color = props.value !== null && props.highlight ? theme.working : theme.foreground;
  const unit = props.value !== null ? splitRateHeroText(props.value.text).unit : null;
  return (
    <View
      layout={{
        flex: 1,
        minWidth: 0,
        gap: 2,
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 8,
        paddingBottom: 8,
      }}
      style={{ background: theme.subtle, cornerRadius: 8 }}
    >
      <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
        {props.title}
      </Text>
      {props.highlight && props.value !== null ? (
        <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 4, flexWrap: "wrap" }}>
          <IslandRollingRateText
            value={props.value.value}
            estimated={props.value.estimated}
            size={22}
            lineHeight={30}
            weight="bold"
            color={color}
            animate={props.isStreaming ?? false}
            rolling={props.isStreaming ?? false}
          />
          {unit !== null ? (
            <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
              {unit}
            </Text>
          ) : null}
        </View>
      ) : (
        <MonoText size={22} color={color} weight="bold">
          {text}
        </MonoText>
      )}
      <Text fontSize={10} color={theme.muted}>
        {props.caption}
      </Text>
    </View>
  );
}

function UsageRow(props: {
  readonly label: string;
  readonly value: string | null;
  readonly missingText: string | null;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <Text fontSize={12} color={theme.muted} layout={{ flexShrink: 1 }} numberOfLines={0}>
        {props.label}
      </Text>
      <MonoText size={12} color={theme.foreground} weight="semibold">
        {props.value ?? outputRateBlankText(props.missingText)}
      </MonoText>
    </View>
  );
}

function NoteCard(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        gap: 6,
        borderWidth: 1,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 12,
        paddingBottom: 12,
      }}
      style={{ borderColor: theme.border, cornerRadius: 10, background: theme.card }}
    >
      {props.children}
    </View>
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
  const theme = useTheme();
  const nowMs = useServerNowMs(threadRef.environmentId, live);
  const details = buildOutputRateDetails({
    projection,
    runId,
    nowMs,
    environmentId: threadRef.environmentId,
    m,
  });
  return (
    <ScrollPage paddingHorizontal={16} paddingTop={12} paddingBottom={24} background={theme.sheet}>
      <View layout={{ flexDirection: "row", gap: 8 }}>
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
      <Text fontSize={12} color={theme.muted}>
        {details.explanation}
      </Text>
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
            <View
              layout={{ height: 6, overflow: "hidden" }}
              style={{ background: colorWithAlpha(theme.foreground, 0.14), cornerRadius: 3 }}
            >
              <View
                layout={{
                  width: `${Math.min(100, Math.max(0, details.context.usedPercent))}%`,
                  height: 6,
                }}
                style={{ background: theme.primary, cornerRadius: 3 }}
              />
            </View>
          )}
        </NoteCard>
      )}
    </ScrollPage>
  );
}

/** The output-rate sheet: what the run's model streamed at, what it averaged, and what it used. */
export function ThreadOutputRateScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadOutputRate"];
  const threadRef = scopeThreadRef(routeParams.environmentId, routeParams.threadId);
  const m = useMessages();
  const theme = useTheme();
  const { projection, live } = useTaskPlanSource(threadRef);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar
        title={{ text: outputRateTitle(m) }}
        actions={{
          items: [{ id: "close", title: m(msg`Close`), systemImage: "xmark" }],
          onSelect: (id) => {
            // Back to wherever opened it: the plan sheet, or the thread.
            if (id === "close") navigation.goBack();
          },
        }}
      />
      {projection === null ? null : (
        <OutputRateBody
          threadRef={threadRef}
          projection={projection}
          runId={routeParams.runId}
          live={live}
        />
      )}
    </View>
  );
}
