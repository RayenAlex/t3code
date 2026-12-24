import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  withWorkflowRun,
  workflowRunState,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, Var, useGT, useMessages } from "gt-react-native";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useRef, useState } from "react";
import { Pressable, ScrollView, View, type ScrollViewInstance } from "react-native";
import * as Crypto from "expo-crypto";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { cn } from "../../lib/cn";
import { NativeScrollViewMarker as ScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { PrdDiscussionAvatar } from "./PrdDiscussionAvatar";
import {
  buildInterjectionSignalPayload,
  filterPrdStreamMessages,
  findQuoteTargetMessage,
  formatModelLabel,
  parsePrdDiscussionRun,
  PRD_CHALLENGE_PRESETS,
  resolveWorkflowSignalCommand,
  type DebateStreamMessage,
  type InterjectionKind,
  type ParsedPrdDiscussionRun,
} from "./prdDiscussion";
import {
  DEFAULT_PRD_DISCUSSION_FILTER,
  prdDiscussionFilterAtom,
  prdDiscussionFilterKey,
} from "./prdDiscussionFilterAtom";
import { reportFailure, useWorkflowThreadOpener } from "./WorkflowStepCard";
import { WORKFLOW_TONE_CLASS } from "./WorkflowsScreen";

export type PrdDiscussionRoomParams = {
  readonly environmentId: string;
  readonly runId: string;
};

const SIGNAL_DISABLED_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-prd-discussion:signal-disabled"),
);

function actionLabelOf(
  action: DebateStreamMessage["action"],
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly bgClass: string; readonly textClass: string } {
  switch (action) {
    case "proposal":
      return { label: gt`Proposal`, bgClass: "bg-primary/15", textClass: "text-primary" };
    case "rebut":
      return { label: gt`Rebut`, bgClass: "bg-danger/15", textClass: "text-danger-foreground" };
    case "concede":
      return { label: gt`Concede`, bgClass: "bg-success/15", textClass: "text-success-foreground" };
    case "question":
      return {
        label: gt`Question`,
        bgClass: "bg-warning/20",
        textClass: "text-warning-foreground",
      };
    case "evidence":
      return {
        label: gt`Evidence`,
        bgClass: "bg-subtle-strong",
        textClass: "text-foreground-secondary",
      };
    case "new_issue":
      return { label: gt`New issue`, bgClass: "bg-primary/15", textClass: "text-primary" };
  }
}

function PrdDiscussionRoomBody(props: {
  readonly environmentId: EnvironmentId;
  readonly parsed: ParsedPrdDiscussionRun;
  readonly statusWord: string;
  readonly statusToneClass: string;
  readonly detailError: string | null;
}) {
  const { environmentId, parsed } = props;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const registry = useContext(RegistryContext);

  const [filter, setFilter] = useAtom(
    prdDiscussionFilterAtom(prdDiscussionFilterKey(environmentId, parsed.run.runId)),
  );
  const [discoveryExpanded, setDiscoveryExpanded] = useState(false);
  const [highlightedDomId, setHighlightedDomId] = useState<string | null>(null);
  const [composerHeight, setComposerHeight] = useState(118);

  const [draftText, setDraftText] = useState("");
  const [targetSeatId, setTargetSeatId] = useState<string | null>(null);
  const [targetIssueId, setTargetIssueId] = useState<string | null>(null);
  const [interjectKind, setInterjectKind] = useState<InterjectionKind>("free");
  const [sendingSignal, setSendingSignal] = useState(false);
  const [signalNotice, setSignalNotice] = useState<string | null>(null);

  const scrollRef = useRef<ScrollViewInstance>(null);
  const messageYByDomId = useRef<Record<string, number>>({});
  const pendingJumpDomId = useRef<string | null>(null);
  const didInitialScrollToLatestRef = useRef(false);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingMessageIdRef = useRef<string | null>(null);

  const attachScrollView = (node: ScrollViewInstance | null) => {
    scrollRef.current = node;
    return () => {
      scrollRef.current = null;
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  };

  const signalCommand = resolveWorkflowSignalCommand(serverEnvironment);
  const canSignal = useAtomValue(
    signalCommand?.permissionAtom
      ? signalCommand.permissionAtom(environmentId)
      : SIGNAL_DISABLED_ATOM,
  );

  const threadOpener = useWorkflowThreadOpener(environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );

  const participantBySeatId = new Map(parsed.participants.map((p) => [p.seatId, p]));
  const issueById = new Map(parsed.currentIssues.map((i) => [i.id, i]));
  const allMessages = parsed.streamMessages;
  const filteredMessages = filterPrdStreamMessages(allMessages, filter);
  const messageIndexByDomId = new Map(allMessages.map((m, idx) => [m.domId, idx]));

  const hasActiveFilter =
    filter.selectedIssueId !== null || filter.onlyChangedMind || filter.issueFilter !== "all";
  const selectedIssue =
    filter.selectedIssueId === null ? null : (issueById.get(filter.selectedIssueId) ?? null);
  const isEnded = parsed.run.endedAt !== null;
  const isAtGate = parsed.gateQuestion !== null;
  const signalAvailable = signalCommand !== null;
  const canSendNow =
    signalAvailable && canSignal && !isEnded && !sendingSignal && draftText.trim() !== "";

  const jumpToMessage = (targetDomId: string) => {
    const currentlyVisible = filteredMessages.some((m) => m.domId === targetDomId);
    if (!currentlyVisible) {
      setFilter(DEFAULT_PRD_DISCUSSION_FILTER);
    }
    setHighlightedDomId(targetDomId);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedDomId((current) => (current === targetDomId ? null : current));
    }, 1800);

    const targetY = messageYByDomId.current[targetDomId];
    if (currentlyVisible && targetY !== undefined) {
      scrollRef.current?.scrollTo({ y: Math.max(0, targetY - 24), animated: true });
    } else {
      pendingJumpDomId.current = targetDomId;
    }
  };

  const cycleTargetSeat = () => {
    const seats = parsed.debateSeats;
    if (seats.length === 0) return;
    if (targetSeatId === null) {
      setTargetSeatId(seats[0]!.seatId);
      return;
    }
    const idx = seats.findIndex((s) => s.seatId === targetSeatId);
    if (idx < 0 || idx + 1 >= seats.length) {
      setTargetSeatId(null);
    } else {
      setTargetSeatId(seats[idx + 1]!.seatId);
    }
  };

  const cycleTargetIssue = () => {
    const issues = parsed.currentIssues;
    if (issues.length === 0) return;
    if (targetIssueId === null) {
      setTargetIssueId(issues[0]!.id);
      return;
    }
    const idx = issues.findIndex((i) => i.id === targetIssueId);
    if (idx < 0 || idx + 1 >= issues.length) {
      setTargetIssueId(null);
    } else {
      setTargetIssueId(issues[idx + 1]!.id);
    }
  };

  const applyPreset = (kind: Exclude<InterjectionKind, "free">, prompt: string) => {
    setInterjectKind(kind);
    setDraftText(prompt);
    setSignalNotice(null);
    pendingMessageIdRef.current = null;
  };

  const sendInterjection = async () => {
    if (!canSendNow || signalCommand === null) return;
    const messageId = pendingMessageIdRef.current ?? Crypto.randomUUID();
    pendingMessageIdRef.current = messageId;
    const input = buildInterjectionSignalPayload({
      runId: parsed.run.runId,
      messageId,
      text: draftText,
      targetSeat: targetSeatId,
      issueId: targetIssueId,
      kind: interjectKind,
    });
    setSendingSignal(true);
    setSignalNotice(null);
    const result = await runAtomCommand(
      registry,
      signalCommand,
      { environmentId, input },
      { label: "prd-discussion signal", reportFailure: false },
    );
    setSendingSignal(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not send interjection`, result);
      return;
    }
    pendingMessageIdRef.current = null;
    setDraftText("");
    setInterjectKind("free");
    setSignalNotice(
      isAtGate
        ? gt`Queued for the next round if you choose Debate more.`
        : gt`Interjection delivered to the discussion mailbox.`,
    );
  };

  const rounds = [...new Set(filteredMessages.map((m) => m.round))].sort((a, b) => a - b);

  const openIssuesSheet = () =>
    navigation.dispatch(
      StackActions.push("PrdDiscussionIssues", {
        environmentId,
        runId: parsed.run.runId,
      }),
    );

  const openVerdictSheet = () =>
    navigation.dispatch(
      StackActions.push("PrdDiscussionVerdict", {
        environmentId,
        runId: parsed.run.runId,
      }),
    );

  const openRawTimeline = () =>
    navigation.dispatch(
      StackActions.push("WorkflowRun", {
        environmentId,
        runId: parsed.run.runId,
      }),
    );

  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      <AppBar
        title={gt`PRD Discussion`}
        subtitle={
          parsed.currentRound > 0
            ? gt`Round ${parsed.currentRound} · ${parsed.stillOpenIssues.length} open`
            : parsed.run.title
        }
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        actions={[
          {
            accessibilityLabel: gt`Filter issues`,
            icon: hasActiveFilter
              ? "line.3.horizontal.decrease.circle.fill"
              : "line.3.horizontal.decrease.circle",
            selected: hasActiveFilter,
            onPress: openIssuesSheet,
          },
          {
            accessibilityLabel: gt`Verdict gate`,
            icon: isAtGate ? "checkmark.circle.fill" : "checkmark.circle",
            selected: isAtGate,
            onPress: openVerdictSheet,
          },
        ]}
        menus={[
          {
            title: gt`More`,
            icon: "ellipsis.circle",
            items: [
              {
                id: "issues",
                title: gt`Issues & divergence (${parsed.currentIssues.length})`,
                icon: "line.3.horizontal.decrease.circle",
                onPress: openIssuesSheet,
              },
              {
                id: "verdict",
                title: isAtGate ? gt`Answer verdict gate` : gt`Verdict status`,
                icon: "checkmark.circle",
                onPress: openVerdictSheet,
              },
              {
                id: "timeline",
                title: gt`View workflow timeline`,
                icon: "text.alignleft",
                onPress: openRawTimeline,
              },
            ],
          },
        ]}
      />

      <ScrollViewMarker style={{ flex: 1 }}>
        <ScrollView
          ref={attachScrollView}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => {
            const targetId = pendingJumpDomId.current;
            if (targetId !== null) {
              const y = messageYByDomId.current[targetId];
              if (y !== undefined) {
                scrollRef.current?.scrollTo({ y: Math.max(0, y - 24), animated: true });
                pendingJumpDomId.current = null;
              }
              return;
            }
            if (!didInitialScrollToLatestRef.current && filteredMessages.length > 0) {
              didInitialScrollToLatestRef.current = true;
              scrollRef.current?.scrollToEnd({ animated: false });
            }
          }}
          contentContainerClassName="gap-3 px-4 pt-3"
          contentContainerStyle={{ paddingBottom: composerHeight + insets.bottom + 24 }}
        >
          {/* Summary Banner */}
          <View className="gap-2 rounded-2xl border border-border bg-card p-3.5">
            <View className="flex-row items-start justify-between gap-2">
              <Text className="min-w-0 flex-1 font-t3-bold text-base text-foreground">
                {parsed.discovery?.requirement ?? parsed.run.title}
              </Text>
              <Text className={cn("font-t3-medium text-xs", props.statusToneClass)}>
                {props.statusWord}
              </Text>
            </View>
            <View className="flex-row flex-wrap gap-1.5">
              <View className="rounded-md bg-subtle px-2 py-0.5">
                <Text className="text-2xs text-foreground-secondary">
                  {parsed.currentRound > 0 ? gt`Round ${parsed.currentRound}` : gt`Preparing`}
                </Text>
              </View>
              <View className="rounded-md bg-subtle px-2 py-0.5">
                <Text className="text-2xs text-foreground-secondary">
                  <T>
                    Consensus <Var>{parsed.consensusIssues.length}</Var>
                  </T>
                </Text>
              </View>
              <View
                className={cn(
                  "rounded-md px-2 py-0.5",
                  parsed.stillOpenIssues.length > 0 ? "bg-warning/20" : "bg-success/15",
                )}
              >
                <Text
                  className={cn(
                    "text-2xs font-t3-medium",
                    parsed.stillOpenIssues.length > 0
                      ? "text-warning-foreground"
                      : "text-success-foreground",
                  )}
                >
                  <T>
                    Open <Var>{parsed.stillOpenIssues.length}</Var>
                  </T>
                </Text>
              </View>
            </View>

            {isAtGate ? (
              <Button
                size="compact"
                tone="primary"
                label={gt`Open verdict sheet`}
                onPress={openVerdictSheet}
              />
            ) : null}
          </View>

          {props.detailError !== null || parsed.stageErrors.length > 0 ? (
            <View className="gap-1 rounded-2xl border border-danger-border bg-danger/10 p-3">
              {props.detailError !== null ? (
                <Text className="text-xs text-danger-foreground">{props.detailError}</Text>
              ) : null}
              {parsed.stageErrors.map((err) => (
                <Text key={err.stage} className="text-xs text-danger-foreground">
                  {gt`Stage ${err.stage}: ${err.reason}`}
                </Text>
              ))}
            </View>
          ) : null}

          {hasActiveFilter ? (
            <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-primary/30 bg-primary/10 px-3.5 py-2.5">
              <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
                {selectedIssue !== null
                  ? gt`Filtered by #${selectedIssue.id}: ${selectedIssue.title}`
                  : filter.onlyChangedMind
                    ? gt`Showing only changed-mind remarks`
                    : gt`Issue filter: ${filter.issueFilter}`}
              </Text>
              <Button
                size="compact"
                tone="text"
                label={gt`Clear`}
                onPress={() => setFilter(DEFAULT_PRD_DISCUSSION_FILTER)}
              />
            </View>
          ) : null}

          {/* Participants Strip */}
          {parsed.participants.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="gap-2 py-0.5"
            >
              {parsed.participants.map((participant) => {
                const openThread =
                  participant.latestThreadId === null
                    ? null
                    : threadOpener({
                        threadId: participant.latestThreadId,
                        environmentId: null,
                      });
                return (
                  <Pressable
                    key={participant.seatId}
                    accessibilityRole="button"
                    disabled={openThread === null}
                    onPress={openThread ?? undefined}
                    className="w-44 gap-1.5 rounded-2xl border border-border bg-card p-3 active:opacity-75"
                  >
                    <View className="flex-row items-center gap-2">
                      <PrdDiscussionAvatar
                        role={participant.role}
                        label={participant.label}
                        color={participant.color}
                        size={30}
                      />
                      <View className="min-w-0 flex-1">
                        <Text className="font-t3-medium text-xs text-foreground" numberOfLines={1}>
                          {participant.label}
                        </Text>
                        <Text
                          className="font-mono text-3xs text-foreground-muted"
                          numberOfLines={1}
                        >
                          {formatModelLabel(participant.model, gt`Default model`)}
                        </Text>
                      </View>
                    </View>
                    <View className="flex-row items-center justify-between">
                      <Text className="text-3xs text-foreground-muted">
                        {participant.isModerator
                          ? gt`Moderator`
                          : participant.readOnly
                            ? gt`Read-only`
                            : gt`Writable`}
                      </Text>
                      {openThread !== null ? (
                        <Text className="text-3xs font-t3-medium text-primary">{gt`Thread`}</Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {/* Discovery Brief */}
          {parsed.discovery !== null && !hasActiveFilter ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setDiscoveryExpanded((current) => !current)}
              className="gap-2 rounded-2xl border border-border bg-card p-3.5"
            >
              <View className="flex-row items-center justify-between gap-2">
                <Text className="font-t3-medium text-xs text-foreground">
                  {gt`Discovery brief`}
                </Text>
                <SymbolView
                  name={discoveryExpanded ? "chevron.up" : "chevron.down"}
                  size={13}
                  tintColorClassName="accent-icon-muted"
                />
              </View>
              <Text
                className="text-xs leading-relaxed text-foreground-secondary"
                numberOfLines={discoveryExpanded ? undefined : 3}
              >
                {parsed.discovery.discovery.summary}
              </Text>
              {discoveryExpanded && parsed.discovery.discovery.rootCauseAnalysis ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  <Text className="font-t3-medium text-2xs text-foreground">
                    {gt`Root-cause analysis`}
                  </Text>
                  <Text className="text-xs text-foreground-secondary">
                    {parsed.discovery.discovery.rootCauseAnalysis}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          ) : null}

          {/* Stream */}
          {parsed.detail === null ? (
            <Text className="py-6 text-center text-sm text-foreground-muted">
              {gt`Loading discussion rounds…`}
            </Text>
          ) : filteredMessages.length === 0 ? (
            <View className="items-center gap-3 py-8">
              <Text className="text-sm text-foreground-muted">
                {gt`No remarks match the active filter.`}
              </Text>
              {hasActiveFilter ? (
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt`Show all remarks`}
                  onPress={() => setFilter(DEFAULT_PRD_DISCUSSION_FILTER)}
                />
              ) : null}
            </View>
          ) : (
            rounds.map((roundNum) => {
              const roundMessages = filteredMessages.filter((m) => m.round === roundNum);
              const roundPayload =
                roundNum > 0
                  ? (parsed.debateRounds.find((r) => r.round === roundNum) ?? null)
                  : null;
              const mergeThreadOpener =
                roundPayload !== null
                  ? threadOpener({
                      threadId: roundPayload.merge.threadId,
                      environmentId: null,
                    })
                  : null;

              return (
                <View key={roundNum} className="gap-3">
                  {/* Round Divider */}
                  <View className="items-center py-1">
                    <View className="rounded-full border border-border bg-subtle px-3 py-1">
                      <Text className="font-t3-medium text-2xs text-foreground-secondary">
                        {roundNum === 0
                          ? gt`R0 · Blind Proposals`
                          : roundPayload !== null
                            ? gt`Round ${roundNum} · ${roundPayload.merge.stillOpen.length} open`
                            : gt`Round ${roundNum}`}
                      </Text>
                    </View>
                  </View>

                  {roundPayload !== null && roundPayload.appliedInterjections.length > 0 ? (
                    <View className="gap-1 rounded-2xl border border-primary/30 bg-primary/10 p-3">
                      <Text className="font-t3-medium text-2xs text-primary">
                        <T>
                          Applied interjections (
                          <Var>{roundPayload.appliedInterjections.length}</Var>)
                        </T>
                      </Text>
                      {roundPayload.appliedInterjections.map((item, idx) => (
                        <Text key={item.messageId ?? idx} className="text-xs text-foreground">
                          {item.targetSeat ? `@${item.targetSeat} ` : ""}
                          {item.issueId ? `#${item.issueId} ` : ""}
                          {item.text}
                        </Text>
                      ))}
                    </View>
                  ) : null}

                  {roundMessages.map((msg) => {
                    const actionMeta = actionLabelOf(msg.action, gt);
                    const indexInAll = messageIndexByDomId.get(msg.domId) ?? 0;
                    const quoteTarget = findQuoteTargetMessage(
                      allMessages,
                      indexInAll,
                      msg.targetSeatId,
                      msg.issueId,
                    );
                    const targetSeatLabel = msg.targetSeatId
                      ? (participantBySeatId.get(msg.targetSeatId)?.label ?? msg.targetSeatId)
                      : "";
                    const msgIssue =
                      msg.issueId !== null ? (issueById.get(msg.issueId) ?? null) : null;
                    const msgThreadOpener =
                      msg.threadId === null
                        ? null
                        : threadOpener({ threadId: msg.threadId, environmentId: null });
                    const highlighted = highlightedDomId === msg.domId;

                    return (
                      <View
                        key={msg.domId}
                        onLayout={(event) => {
                          messageYByDomId.current[msg.domId] = event.nativeEvent.layout.y;
                          if (pendingJumpDomId.current === msg.domId) {
                            scrollRef.current?.scrollTo({
                              y: Math.max(0, event.nativeEvent.layout.y - 24),
                              animated: true,
                            });
                            pendingJumpDomId.current = null;
                          }
                        }}
                        className={cn(
                          "gap-2.5 rounded-2xl border p-3.5",
                          msg.devilAdvocate
                            ? "border-danger-border bg-card"
                            : msg.changedMind
                              ? "border-success-border bg-card"
                              : "border-border bg-card",
                          highlighted ? "border-2 border-primary" : undefined,
                        )}
                      >
                        {/* Header: Avatar + Two-Line Nameplate + Badges */}
                        <View className="flex-row items-start justify-between gap-2">
                          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
                            <PrdDiscussionAvatar
                              role={msg.role}
                              label={msg.label}
                              color={msg.color}
                              size={34}
                            />
                            <View className="min-w-0 flex-1">
                              <Text
                                style={{ color: msg.color }}
                                className="font-t3-bold text-sm"
                                numberOfLines={1}
                              >
                                {msg.label}
                              </Text>
                              <Text
                                className="font-mono text-2xs text-foreground-muted"
                                numberOfLines={1}
                              >
                                {msg.modelLabel}
                              </Text>
                            </View>
                          </View>

                          <View className="flex-row flex-wrap items-center justify-end gap-1">
                            <View className={cn("rounded-md px-2 py-0.5", actionMeta.bgClass)}>
                              <Text className={cn("font-t3-medium text-2xs", actionMeta.textClass)}>
                                {actionMeta.label}
                              </Text>
                            </View>
                            {msg.devilAdvocate ? (
                              <View className="rounded-md bg-danger/15 px-2 py-0.5">
                                <Text className="font-t3-medium text-2xs text-danger-foreground">
                                  {gt`Devil's advocate`}
                                </Text>
                              </View>
                            ) : null}
                            {msg.modelSwitched ? (
                              <View className="rounded-md bg-warning/20 px-2 py-0.5">
                                <Text className="font-t3-medium text-2xs text-warning-foreground">
                                  {gt`Model switched`}
                                </Text>
                              </View>
                            ) : null}
                            {msg.verbatimUnverified ? (
                              <View className="rounded-md bg-warning/20 px-2 py-0.5">
                                <Text className="font-t3-medium text-2xs text-warning-foreground">
                                  {gt`Unverified quote`}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                        </View>

                        {/* Stance Summary */}
                        <Text className="font-t3-medium text-xs text-foreground-secondary">
                          {msg.stance}
                        </Text>

                        {/* Quote Jump Pill */}
                        {quoteTarget !== null ||
                        (msg.targetQuote !== undefined && msg.targetQuote !== "") ? (
                          <Pressable
                            accessibilityRole="button"
                            disabled={quoteTarget === null}
                            onPress={() => {
                              if (quoteTarget !== null) jumpToMessage(quoteTarget.domId);
                            }}
                            className="flex-row items-center gap-1.5 rounded-xl border border-border-subtle bg-subtle px-2.5 py-1.5 active:opacity-75"
                          >
                            <Text className="font-t3-medium text-2xs text-foreground-muted">
                              @{targetSeatLabel}
                            </Text>
                            <Text
                              className="min-w-0 flex-1 text-2xs text-foreground-secondary"
                              numberOfLines={2}
                            >
                              {msg.targetQuote ?? quoteTarget?.body.slice(0, 80) ?? ""}
                            </Text>
                          </Pressable>
                        ) : null}

                        {/* Changed Mind Callout */}
                        {msg.changedMind ? (
                          <View className="rounded-xl border border-success-border bg-success/10 px-3 py-2">
                            <Text className="font-t3-medium text-xs text-success-foreground">
                              {msg.previousStance
                                ? gt`Changed stance: ${msg.previousStance} → ${msg.stance}`
                                : gt`Changed stance in Round ${msg.round}`}
                            </Text>
                          </View>
                        ) : null}

                        {/* Body */}
                        <Text selectable className="text-sm leading-relaxed text-foreground">
                          {msg.body}
                        </Text>

                        {msg.extraSections.map((section) => (
                          <View
                            key={section.kind}
                            className="gap-1 rounded-xl border border-border-subtle bg-subtle p-2.5"
                          >
                            <Text className="font-t3-medium text-2xs text-foreground-muted">
                              {section.kind === "full_proposal"
                                ? gt`Full proposal`
                                : gt`Cross-domain analogy`}
                            </Text>
                            <Text selectable className="text-xs leading-relaxed text-foreground">
                              {section.text}
                            </Text>
                          </View>
                        ))}

                        {msg.evidence.length > 0 ? (
                          <View className="flex-row flex-wrap gap-1.5">
                            {msg.evidence.map((ev) => (
                              <View key={ev} className="rounded-md bg-subtle px-2 py-0.5">
                                <Text className="font-mono text-3xs text-foreground-muted">
                                  {ev}
                                </Text>
                              </View>
                            ))}
                          </View>
                        ) : null}

                        {/* Footer: Issue filter + Thread link */}
                        <View className="flex-row items-center justify-between border-t border-border-subtle pt-2">
                          {msgIssue !== null ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() =>
                                setFilter((current) => ({
                                  ...current,
                                  selectedIssueId:
                                    current.selectedIssueId === msgIssue.id ? null : msgIssue.id,
                                }))
                              }
                              className="min-w-0 flex-1 pr-2 active:opacity-70"
                            >
                              <Text className="text-2xs text-primary" numberOfLines={1}>
                                #{msgIssue.id} {msgIssue.title}
                              </Text>
                            </Pressable>
                          ) : (
                            <Text className="font-mono text-2xs text-foreground-muted">
                              R{msg.round}
                            </Text>
                          )}

                          {msgThreadOpener !== null ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={msgThreadOpener}
                              className="flex-row items-center gap-1 active:opacity-70"
                            >
                              <Text className="font-t3-medium text-2xs text-primary">
                                {gt`Thread`}
                              </Text>
                              <SymbolView
                                name="arrow.up.right"
                                size={11}
                                tintColorClassName="accent-primary"
                              />
                            </Pressable>
                          ) : null}
                        </View>
                      </View>
                    );
                  })}

                  {roundPayload !== null && roundPayload.merge.moderatorNote ? (
                    <View className="gap-1.5 rounded-2xl border border-border bg-grouped-card p-3">
                      <View className="flex-row items-center justify-between gap-2">
                        <Text className="font-t3-medium text-xs text-foreground">
                          {gt`Moderator merge (R${roundNum})`}
                        </Text>
                        {mergeThreadOpener !== null ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={mergeThreadOpener}
                            className="active:opacity-70"
                          >
                            <Text className="text-2xs font-t3-medium text-primary">
                              {gt`Thread`}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                      <Text className="text-xs text-foreground-secondary">
                        {roundPayload.merge.moderatorNote}
                      </Text>
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </ScrollView>
      </ScrollViewMarker>

      {/* Bottom Interjection Composer */}
      <View
        className="absolute inset-x-3 bottom-0"
        style={{ paddingBottom: Math.max(insets.bottom, 8) }}
        onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}
      >
        <GlassSurface chrome="none" className="gap-2 rounded-3xl p-2.5">
          {/* Quick @seat, #issue & 3 Challenge Presets */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="gap-1.5"
          >
            <Chip
              size="small"
              label={
                targetSeatId === null
                  ? gt`@All seats`
                  : `@${participantBySeatId.get(targetSeatId)?.label ?? targetSeatId}`
              }
              selected={targetSeatId !== null}
              onPress={cycleTargetSeat}
            />
            <Chip
              size="small"
              label={targetIssueId === null ? gt`#Any issue` : `#${targetIssueId}`}
              selected={targetIssueId !== null}
              onPress={cycleTargetIssue}
            />
            <Chip
              size="small"
              label={gt`Devil's advocate`}
              selected={interjectKind === "devil_advocate"}
              onPress={() =>
                applyPreset(
                  "devil_advocate",
                  PRD_CHALLENGE_PRESETS.find((p) => p.kind === "devil_advocate")!.prompt,
                )
              }
            />
            <Chip
              size="small"
              label={gt`Cross-domain`}
              selected={interjectKind === "cross_domain"}
              onPress={() =>
                applyPreset(
                  "cross_domain",
                  PRD_CHALLENGE_PRESETS.find((p) => p.kind === "cross_domain")!.prompt,
                )
              }
            />
            <Chip
              size="small"
              label={gt`Root cause`}
              selected={interjectKind === "root_cause"}
              onPress={() =>
                applyPreset(
                  "root_cause",
                  PRD_CHALLENGE_PRESETS.find((p) => p.kind === "root_cause")!.prompt,
                )
              }
            />
          </ScrollView>

          <View className="flex-row items-end gap-2">
            <TextInput
              accessibilityLabel={gt`Interjection input`}
              multiline
              maxLength={4000}
              value={draftText}
              onChangeText={(text) => {
                setDraftText(text);
                if (text.trim() === "") setInterjectKind("free");
              }}
              editable={!isEnded && !sendingSignal}
              placeholder={
                isEnded
                  ? gt`Discussion ended`
                  : signalAvailable
                    ? gt`Interject with @seat or #issue…`
                    : gt`Draft interjection (awaiting workflows.signal)…`
              }
              placeholderTextColorClassName="accent-foreground-muted"
              className="max-h-24 min-h-10 min-w-0 flex-1 rounded-2xl border-0 bg-transparent px-3 py-2 text-sm text-foreground"
            />
            <Button
              size="compact"
              tone="contrast"
              label={sendingSignal ? gt`Sending…` : gt`Send`}
              disabled={!canSendNow}
              loading={sendingSignal}
              onPress={() => void sendInterjection()}
            />
          </View>

          {signalNotice !== null ? (
            <Text className="px-2 text-2xs text-foreground-secondary">{signalNotice}</Text>
          ) : !signalAvailable ? (
            <Text className="px-2 text-2xs text-foreground-muted">
              {gt`Interjection delivery activates automatically once workflows.signal is enabled.`}
            </Text>
          ) : !canSignal ? (
            <Text className="px-2 text-2xs text-foreground-muted">
              {gt`This connection can read runs but not send interjections.`}
            </Text>
          ) : isAtGate ? (
            <Text className="px-2 text-2xs text-warning-foreground">
              {gt`At verdict gate: new interjections wait for Debate more.`}
            </Text>
          ) : null}
        </GlassSurface>
      </View>
    </KeyboardAvoidingView>
  );
}

export function PrdDiscussionRoomRouteScreen({
  route,
}: StaticScreenProps<PrdDiscussionRoomParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { runId } = route.params;
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const lookUp = live.data !== null && !live.data.runs.some((run) => run.runId === runId);
  const snapshot =
    live.data === null || (lookUp && detail.data === null && detail.error === null)
      ? null
      : withWorkflowRun(live.data, detail.data);
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();

  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);

  if (snapshot === null || node === undefined) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={gt`PRD Discussion`}
          onBack={() => {
            if (navigation.canGoBack()) navigation.goBack();
          }}
        />
        <EmptyState
          variant="plain"
          title={
            snapshot === null
              ? live.error === null
                ? gt`Loading discussion…`
                : gt`Could not load discussion`
              : gt`This run is not in the list`
          }
          detail={
            snapshot === null
              ? (live.error ?? gt`One moment.`)
              : (detail.error ?? gt`It may be older than the runs this server still lists.`)
          }
        />
      </View>
    );
  }

  const state = workflowRunState(node, m);
  const parsed = parsePrdDiscussionRun({
    environmentId,
    run: node.run,
    detail: detail.data,
    openQuestions: node.questions,
    defaultModelLabel: gt`Default model`,
  });

  return (
    <PrdDiscussionRoomBody
      key={node.run.runId}
      environmentId={environmentId}
      parsed={parsed}
      statusWord={state.word}
      statusToneClass={WORKFLOW_TONE_CLASS[state.tone]}
      detailError={detail.error}
    />
  );
}
