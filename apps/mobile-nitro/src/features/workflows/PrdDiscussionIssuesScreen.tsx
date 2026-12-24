import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  classifyStancePolarity,
  countPrdIssues,
  filterPrdIssues,
  parsePrdDiscussionRun,
  type IssueFilterMode,
} from "./prdDiscussion.ts";
import {
  DEFAULT_PRD_DISCUSSION_FILTER,
  prdDiscussionFilterAtom,
  prdDiscussionFilterKey,
} from "./prdDiscussionFilterAtom.ts";
import { workflowQueryError } from "./WorkflowStepCard.tsx";

function FilterChip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        height: 32,
        paddingLeft: 12,
        paddingRight: 12,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: props.selected ? theme.primary : theme.subtle,
        borderColor: props.selected ? theme.primary : theme.border,
        cornerRadius: 16,
      }}
    >
      <Text
        fontSize={12}
        fontWeight="medium"
        color={props.selected ? theme.primaryForeground : theme.foreground}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function PrdDiscussionIssuesScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PrdDiscussionIssues"];
  const { environmentId, runId } = params;

  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const snapshot = live === null ? null : withWorkflowRun(live, detail);
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);

  const parsed =
    node === undefined
      ? null
      : parsePrdDiscussionRun({
          environmentId,
          run: node.run,
          detail,
          openQuestions: node.questions,
          defaultModelLabel: m(msg("Default model")),
        });

  const [filter, setFilter] = useAtom(
    prdDiscussionFilterAtom(prdDiscussionFilterKey(environmentId, runId)),
  );

  const isAtGate = parsed?.gateQuestion !== null;
  const issues = parsed?.currentIssues ?? [];
  const counts = countPrdIssues(issues, isAtGate);
  const filteredIssues = filterPrdIssues(issues, filter.issueFilter, isAtGate);
  const participantMap = new Map((parsed?.participants ?? []).map((p) => [p.seatId, p]));

  const filterModes: ReadonlyArray<{ readonly mode: IssueFilterMode; readonly label: string }> = [
    { mode: "all", label: m(msg`All (${{ count: counts.all }})`) },
    { mode: "disputed", label: m(msg`Disputed (${{ count: counts.disputed }})`) },
    { mode: "consensus", label: m(msg`Consensus (${{ count: counts.consensus }})`) },
    { mode: "pending", label: m(msg`Pending verdict (${{ count: counts.pending }})`) },
  ];

  const error =
    detailResult._tag === "Failure"
      ? workflowQueryError(detailResult.cause, m)
      : liveResult._tag === "Failure"
        ? workflowQueryError(liveResult.cause, m)
        : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage gap={12} paddingTop={12} paddingBottom={28} paddingHorizontal={16}>
        <View key="filters" layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {filterModes.map((entry) => (
            <FilterChip
              key={entry.mode}
              label={entry.label}
              selected={filter.issueFilter === entry.mode}
              onPress={() =>
                setFilter((current) => ({
                  ...current,
                  issueFilter: entry.mode,
                }))
              }
            />
          ))}
        </View>

        <View
          key="changed-mind-row"
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <FilterChip
            label={m(msg("Only changed mind"))}
            selected={filter.onlyChangedMind}
            onPress={() =>
              setFilter((current) => ({
                ...current,
                onlyChangedMind: !current.onlyChangedMind,
              }))
            }
          />
          {filter.selectedIssueId !== null ||
          filter.onlyChangedMind ||
          filter.issueFilter !== "all" ? (
            <Button
              compact
              tone="text"
              label={m(msg("Clear filters"))}
              onPress={() => {
                setFilter(DEFAULT_PRD_DISCUSSION_FILTER);
                navigation.goBack();
              }}
            />
          ) : null}
        </View>

        {parsed === null ? (
          <Text
            key="loading"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24, paddingBottom: 24 }}
          >
            {error ?? m(msg("Loading issues…"))}
          </Text>
        ) : filteredIssues.length === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24, paddingBottom: 24 }}
          >
            {m(msg("No issues match the current filter."))}
          </Text>
        ) : (
          filteredIssues.map((issue) => {
            const selected = filter.selectedIssueId === issue.id;
            const statusLabel =
              issue.status === "consensus"
                ? m(msg("Consensus"))
                : isAtGate
                  ? m(msg("Pending"))
                  : m(msg("Disputed"));
            const statusBg =
              issue.status === "consensus"
                ? themeColorWithAlpha(theme.done, 0.14)
                : isAtGate
                  ? theme.warningBackground
                  : themeColorWithAlpha(theme.danger, 0.14);
            const statusColor =
              issue.status === "consensus"
                ? theme.done
                : isAtGate
                  ? theme.warningForeground
                  : theme.danger;

            return (
              <Pressable
                key={issue.id}
                onPress={() => {
                  setFilter((current) => ({
                    ...current,
                    selectedIssueId: current.selectedIssueId === issue.id ? null : issue.id,
                  }));
                  navigation.goBack();
                }}
                layout={{ gap: 8, padding: 14, borderWidth: 1 }}
                style={{
                  background: selected ? themeColorWithAlpha(theme.primary, 0.08) : theme.card,
                  borderColor: selected ? theme.primary : theme.border,
                  cornerRadius: 16,
                }}
              >
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text
                    fontSize={14}
                    fontWeight="semibold"
                    color={theme.foreground}
                    layout={{ flex: 1 }}
                  >
                    #{issue.id} {issue.title}
                  </Text>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    {issue.coupled ? (
                      <View
                        layout={{
                          paddingLeft: 6,
                          paddingRight: 6,
                          paddingTop: 2,
                          paddingBottom: 2,
                        }}
                        style={{
                          background: themeColorWithAlpha(theme.primary, 0.15),
                          cornerRadius: 6,
                        }}
                      >
                        <Text fontSize={11} fontWeight="medium" color={theme.primary}>
                          {m(msg("Coupled"))}
                        </Text>
                      </View>
                    ) : null}
                    <View
                      layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
                      style={{ background: statusBg, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={statusColor}>
                        {statusLabel}
                      </Text>
                    </View>
                  </View>
                </View>

                <Text fontSize={12} color={theme.secondary} numberOfLines={3}>
                  {issue.description}
                </Text>

                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {issue.positions.map((pos) => {
                    const seat = participantMap.get(pos.seatId);
                    const polarity = classifyStancePolarity(pos.stance);
                    return (
                      <View
                        key={pos.seatId}
                        layout={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          paddingLeft: 8,
                          paddingRight: 8,
                          paddingTop: 3,
                          paddingBottom: 3,
                        }}
                        style={{ background: theme.subtle, cornerRadius: 6 }}
                      >
                        <View
                          layout={{ width: 7, height: 7 }}
                          style={{ background: seat?.color ?? "#64748b", cornerRadius: 4 }}
                        />
                        <Text fontSize={11} color={theme.foreground}>
                          {seat?.label ?? pos.seatId}
                        </Text>
                        <Text fontSize={11} color={theme.muted}>
                          · {polarity === "support" ? "+" : polarity === "oppose" ? "-" : "~"}
                        </Text>
                        {!pos.verbatimVerified ? (
                          <Text fontSize={11} color={theme.warningForeground}>
                            !
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              </Pressable>
            );
          })
        )}

        {parsed && parsed.independentConvergence.length > 0 ? (
          <View key="convergence" layout={{ gap: 8, paddingTop: 4 }}>
            <View layout={{ height: 1 }} style={{ background: theme.border }} />
            <Text fontSize={12} fontWeight="medium" color={theme.muted}>
              {m(msg`Independent convergence (${{ count: parsed.independentConvergence.length }})`)}
            </Text>
            {parsed.independentConvergence.map((conv) => (
              <View
                key={conv.topic}
                layout={{ gap: 4, padding: 12, borderWidth: 1 }}
                style={{ background: theme.card, borderColor: theme.border, cornerRadius: 12 }}
              >
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text
                    fontSize={12}
                    fontWeight="semibold"
                    color={theme.foreground}
                    layout={{ flex: 1 }}
                  >
                    {conv.topic}
                  </Text>
                  <Text
                    fontSize={11}
                    fontWeight="medium"
                    color={conv.verified ? theme.done : theme.warningForeground}
                  >
                    {conv.verified ? m(msg("Verified")) : m(msg("Unverified"))}
                  </Text>
                </View>
                <Text fontSize={12} color={theme.secondary}>
                  {conv.summary}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </ScrollPage>
    </View>
  );
}
