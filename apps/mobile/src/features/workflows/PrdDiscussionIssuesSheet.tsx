import { useAtom } from "@effect/atom-react";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, Var, useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  classifyStancePolarity,
  countPrdIssues,
  filterPrdIssues,
  parsePrdDiscussionRun,
  type IssueFilterMode,
} from "./prdDiscussion";
import { prdDiscussionFilterAtom, prdDiscussionFilterKey } from "./prdDiscussionFilterAtom";

export type PrdDiscussionIssuesParams = {
  readonly environmentId: string;
  readonly runId: string;
};

export function PrdDiscussionIssuesSheet({ route }: StaticScreenProps<PrdDiscussionIssuesParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { runId } = route.params;

  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const snapshot = live.data === null ? null : withWorkflowRun(live.data, detail.data);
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
          detail: detail.data,
          openQuestions: node.questions,
          defaultModelLabel: gt`Default model`,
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
    { mode: "all", label: gt`All (${counts.all})` },
    { mode: "disputed", label: gt`Disputed (${counts.disputed})` },
    { mode: "consensus", label: gt`Consensus (${counts.consensus})` },
    { mode: "pending", label: gt`Pending verdict (${counts.pending})` },
  ];

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`Issues & Divergence`}
        subtitle={
          filter.selectedIssueId !== null ? gt`Filtered: #${filter.selectedIssueId}` : undefined
        }
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-3 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 12 }}
        >
          <View className="flex-row flex-wrap gap-2">
            {filterModes.map((entry) => (
              <Chip
                key={entry.mode}
                size="small"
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

          <View className="flex-row items-center justify-between gap-2">
            <Chip
              size="small"
              icon="tag"
              label={gt`Only changed mind`}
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
                size="compact"
                tone="text"
                label={gt`Clear filters`}
                onPress={() => {
                  setFilter({
                    issueFilter: "all",
                    selectedIssueId: null,
                    onlyChangedMind: false,
                  });
                  navigation.goBack();
                }}
              />
            ) : null}
          </View>

          {parsed === null ? (
            <Text className="py-6 text-center text-sm text-foreground-muted">
              {detail.error ?? live.error ?? gt`Loading issues…`}
            </Text>
          ) : filteredIssues.length === 0 ? (
            <Text className="py-6 text-center text-sm text-foreground-muted">
              {gt`No issues match the current filter.`}
            </Text>
          ) : (
            <View className="gap-2.5">
              {filteredIssues.map((issue) => {
                const selected = filter.selectedIssueId === issue.id;
                const statusLabel =
                  issue.status === "consensus"
                    ? gt`Consensus`
                    : isAtGate
                      ? gt`Pending`
                      : gt`Disputed`;
                return (
                  <Pressable
                    key={issue.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setFilter((current) => ({
                        ...current,
                        selectedIssueId: current.selectedIssueId === issue.id ? null : issue.id,
                      }));
                      navigation.goBack();
                    }}
                    className={cn(
                      "gap-2 rounded-2xl border p-3.5 active:opacity-75",
                      selected ? "border-primary bg-primary/10" : "border-border bg-card",
                    )}
                  >
                    <View className="flex-row items-start justify-between gap-2">
                      <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
                        #{issue.id} {issue.title}
                      </Text>
                      <View className="flex-row items-center gap-1.5">
                        {issue.coupled ? (
                          <View className="rounded-md bg-primary/15 px-1.5 py-0.5">
                            <Text className="font-t3-medium text-2xs text-primary">
                              {gt`Coupled`}
                            </Text>
                          </View>
                        ) : null}
                        <View
                          className={cn(
                            "rounded-md px-1.5 py-0.5",
                            issue.status === "consensus"
                              ? "bg-success/15"
                              : isAtGate
                                ? "bg-warning/20"
                                : "bg-danger/15",
                          )}
                        >
                          <Text
                            className={cn(
                              "font-t3-medium text-2xs",
                              issue.status === "consensus"
                                ? "text-success-foreground"
                                : isAtGate
                                  ? "text-warning-foreground"
                                  : "text-danger-foreground",
                            )}
                          >
                            {statusLabel}
                          </Text>
                        </View>
                      </View>
                    </View>
                    <Text className="text-xs text-foreground-secondary" numberOfLines={3}>
                      {issue.description}
                    </Text>
                    <View className="flex-row flex-wrap gap-1.5 pt-0.5">
                      {issue.positions.map((pos) => {
                        const seat = participantMap.get(pos.seatId);
                        const polarity = classifyStancePolarity(pos.stance);
                        return (
                          <View
                            key={pos.seatId}
                            className="flex-row items-center gap-1 rounded-md bg-subtle px-2 py-0.5"
                          >
                            <View
                              style={{ backgroundColor: seat?.color ?? "#64748b" }}
                              className="size-2 rounded-full"
                            />
                            <Text className="text-2xs text-foreground">
                              {seat?.label ?? pos.seatId}
                            </Text>
                            <Text className="text-2xs text-foreground-muted">
                              · {polarity === "support" ? "+" : polarity === "oppose" ? "-" : "~"}
                            </Text>
                            {!pos.verbatimVerified ? (
                              <Text className="text-2xs text-warning-foreground">!</Text>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}

          {parsed && parsed.independentConvergence.length > 0 ? (
            <View className="gap-2 border-t border-border pt-3">
              <Text className="font-t3-medium text-xs text-foreground-muted">
                <T>
                  Independent convergence (<Var>{parsed.independentConvergence.length}</Var>)
                </T>
              </Text>
              {parsed.independentConvergence.map((conv) => (
                <View
                  key={conv.topic}
                  className="gap-1 rounded-xl border border-border bg-card p-3"
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <Text className="min-w-0 flex-1 font-t3-medium text-xs text-foreground">
                      {conv.topic}
                    </Text>
                    <Text
                      className={cn(
                        "text-2xs font-t3-medium",
                        conv.verified ? "text-success-foreground" : "text-warning-foreground",
                      )}
                    >
                      {conv.verified ? gt`Verified` : gt`Unverified`}
                    </Text>
                  </View>
                  <Text className="text-xs text-foreground-secondary">{conv.summary}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
