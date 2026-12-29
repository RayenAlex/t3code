import {
  islandBarView,
  islandRingColorHex,
  type TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { resolveSubagentPillSegment } from "@t3tools/client-runtime/state/thread-subagents";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import {
  openModelPicker,
  useComposerModelPartner,
  useThreadPicks,
} from "../modelPicker/ModelPicker.tsx";
import { modelPartnerSummary } from "../modelPicker/modelPartner.logic.ts";
import {
  IslandProgressRing,
  IslandRollingRateText,
  IslandRollingText,
} from "./IslandMotionVisuals.tsx";
import { useIslandPlanModel, useTaskPlanSource } from "./SessionTaskPlanBar.tsx";
import { useThreadHasSubagents, useThreadTurnSubagents } from "./ThreadAgentsScreen.tsx";

type IslandHeaderProps = {
  readonly model: TaskPlanViewModel | null;
  readonly threadRef: ScopedThreadRef;
  readonly onOpenPlan: () => void;
  readonly onOpenRate: (rateRunId: RunId | null) => void;
  readonly onOpenAgents: () => void;
};

export function GlassIslandHeaderSlot(props: Omit<IslandHeaderProps, "model">) {
  const source = useTaskPlanSource(props.threadRef);
  if (source.projection !== null && source.snapshot !== null) {
    return (
      <IslandHeaderLive
        projection={source.projection}
        live={source.live}
        threadRef={props.threadRef}
        onOpenPlan={props.onOpenPlan}
        onOpenRate={props.onOpenRate}
        onOpenAgents={props.onOpenAgents}
      />
    );
  }
  return <IslandHeaderBody {...props} model={null} />;
}

function IslandHeaderLive(
  props: Omit<IslandHeaderProps, "model"> & {
    readonly projection: NonNullable<ReturnType<typeof useTaskPlanSource>["projection"]>;
    readonly live: boolean;
  },
) {
  const model = useIslandPlanModel(props.projection, props.live, props.threadRef.environmentId);
  return <IslandHeaderBody {...props} model={model} />;
}

function IslandHeaderBody(props: IslandHeaderProps) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef, model } = props;
  const picks = useThreadPicks(threadRef);
  const connected = useAtomValue(
    environmentPresentations.presentationAtom(threadRef.environmentId),
    (presentation) => presentation?.connection.phase === "connected",
  );
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const modelPartner = useComposerModelPartner(threadRef, picks, {
    canChange: canOperate,
    catalogKnown: connected && picks.config != null,
  });

  const hasSubagents = useThreadHasSubagents(threadRef);
  const turn = useThreadTurnSubagents(threadRef);
  const agents = useMemo(
    () => (hasSubagents ? resolveSubagentPillSegment(turn, m) : null),
    [hasSubagents, m, turn],
  );

  const bar = model !== null ? islandBarView({ model, m }) : null;
  const activePartner = modelPartner?.state.activePartner ?? null;
  const partnerSummary =
    activePartner !== null && modelPartner !== null
      ? modelPartnerSummary(activePartner, modelPartner.catalog, m)
      : null;
  const partnerUnavailable = modelPartner?.availability.status === "unavailable";
  const soloLabel = m(msg("Switch to solo"));
  const partnerTitle = m(msg("Model partner"));

  const ringColor = model !== null ? islandRingColorHex(model) : "#8e8e93";

  return (
    <View layout={{ paddingLeft: 5, paddingRight: 5 }}>
      {/* Row 1: partner chip on the left, agents pill on the right */}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingLeft: 2,
          paddingRight: 2,
          paddingTop: 1,
          paddingBottom: 7,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          {modelPartner !== null && activePartner !== null && partnerSummary !== null ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                height: 26,
                paddingLeft: 9,
                paddingRight: 2,
                flexShrink: 1,
                minWidth: 0,
              }}
              style={{
                background: partnerUnavailable ? "rgba(245,158,11,0.14)" : "rgba(37,99,235,0.09)",
                cornerRadius: 13,
              }}
            >
              <Pressable
                onPress={() => openModelPicker(threadRef)}
                accessibilityTitle={`${partnerTitle}: ${partnerSummary}`}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  maxWidth: 196,
                  minWidth: 0,
                }}
              >
                <Icon
                  name="sparkles"
                  size={11}
                  color={partnerUnavailable ? "#b45309" : "#1d4ed8"}
                />
                <Text
                  fontSize={11}
                  fontWeight="bold"
                  color="#1d4ed8"
                  numberOfLines={1}
                  layout={{ flexShrink: 1, minWidth: 0 }}
                >
                  {partnerSummary}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => modelPartner.select(null)}
                accessibilityTitle={soloLabel}
                layout={{
                  width: 22,
                  height: 22,
                  alignItems: "center",
                  justifyContent: "center",
                  marginLeft: 4,
                }}
                style={{ background: "rgba(255,255,255,0.6)", cornerRadius: 11 }}
              >
                <Icon name="xmark" size={10} color={theme.muted} />
              </Pressable>
            </View>
          ) : null}
          {modelPartner !== null && (activePartner === null || partnerUnavailable) ? (
            <Pressable
              onPress={() => openModelPicker(threadRef)}
              accessibilityTitle={partnerTitle}
              layout={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                justifyContent: "center",
                flexShrink: 0,
              }}
              style={{ background: "rgba(37,99,235,0.10)", cornerRadius: 13 }}
            >
              <Text fontSize={10.5} fontWeight="bold" color="#2456d6" numberOfLines={1}>
                {m(msg`Turn on`)}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {agents === null ? null : (
          <Pressable
            onPress={props.onOpenAgents}
            accessibilityTitle={agents.accessibilityLabel}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 26,
              paddingLeft: 9,
              paddingRight: 9,
              flexShrink: 0,
            }}
            style={{ background: "rgba(120,120,128,0.11)", cornerRadius: 13 }}
          >
            <Icon name="person.2" size={12} color={theme.secondary} />
            <Text fontSize={11} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
              {agents.label}
            </Text>
          </Pressable>
        )}
      </View>

      {model !== null && bar !== null ? (
        <>
          <View
            layout={{ height: 0.5, marginLeft: 5, marginRight: 5 }}
            style={{ background: theme.borderSubtle }}
          />
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingTop: 4,
              paddingBottom: 3,
            }}
          >
            <Pressable
              onPress={props.onOpenPlan}
              accessibilityTitle={model.expandLabel}
              layout={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingLeft: 4,
                paddingRight: 4,
                paddingTop: 5,
                paddingBottom: 5,
              }}
            >
              <View
                layout={{
                  width: 36,
                  height: 36,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
                style={{ background: colorWithAlpha(ringColor, 0.08), cornerRadius: 18 }}
              >
                <IslandProgressRing model={model} color={ringColor} size={28} textSize={9} />
              </View>
              <View layout={{ flex: 1, minWidth: 0 }}>
                <View layout={{ marginTop: 1 }}>
                  <IslandRollingText
                    text={bar.title}
                    size={12.6}
                    weight="bold"
                    color={model.complete && !model.historicalPlan ? "#15803d" : theme.foreground}
                    lineHeight={18}
                  />
                </View>
                <Text
                  fontSize={10.5}
                  color={bar.metaTone === "warning" ? "#b45309" : theme.muted}
                  numberOfLines={1}
                  layout={{ marginTop: 2 }}
                >
                  {bar.metaText}
                </Text>
              </View>
            </Pressable>

            {model.outputRateText !== null ? (
              <Pressable
                onPress={() => props.onOpenRate(model.outputRateRunId ?? null)}
                accessibilityTitle={model.outputRateActionLabel}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  height: 33,
                  paddingLeft: 10,
                  paddingRight: 10,
                  flexShrink: 0,
                  borderWidth: 0.5,
                }}
                style={{
                  background:
                    bar.metaTone === "warning" ? "rgba(245,158,11,0.12)" : "rgba(37,99,235,0.11)",
                  borderColor: "rgba(37,99,235,0.14)",
                  cornerRadius: 17,
                }}
              >
                <Icon
                  name="bolt.circle"
                  size={11}
                  color={bar.metaTone === "warning" ? "#b45309" : "#1d4ed8"}
                />
                {model.outputRateValue !== null ? (
                  <IslandRollingRateText
                    value={model.outputRateValue}
                    estimated={model.outputRateEstimated}
                    animate={model.outputRateStreaming}
                    rolling={model.outputRateStreaming}
                    size={11.5}
                    lineHeight={16}
                    weight="bold"
                    color={bar.metaTone === "warning" ? "#b45309" : "#1d4ed8"}
                  />
                ) : (
                  <Text
                    fontSize={11.5}
                    fontWeight="bold"
                    color={bar.metaTone === "warning" ? "#b45309" : "#1d4ed8"}
                    numberOfLines={1}
                    ellipsizeMode="clip"
                    iosRenderer="core-text"
                    layout={{ flexShrink: 0 }}
                  >
                    {(bar.ratePillText ?? "–").replace(" tok/s", "")}
                  </Text>
                )}
              </Pressable>
            ) : (
              <Pressable
                onPress={props.onOpenPlan}
                accessibilityTitle={model.expandLabel}
                layout={{
                  width: 28,
                  height: 34,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <Icon name="chevron.right" size={13} color={theme.muted} />
              </Pressable>
            )}
          </View>
          <View
            layout={{ height: 0.5, marginLeft: 5, marginRight: 5, marginBottom: 2 }}
            style={{ background: theme.borderSubtle }}
          />
        </>
      ) : null}
    </View>
  );
}
