import { useAtom, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  withWorkflowRun,
  workflowRunState,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  ListDataSource,
  List,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  type TextInputRef,
  View,
} from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { PrdDiscussionAvatar } from "./PrdDiscussionAvatar.tsx";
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
} from "./prdDiscussion.ts";
import {
  DEFAULT_PRD_DISCUSSION_FILTER,
  prdDiscussionFilterAtom,
  prdDiscussionFilterKey,
} from "./prdDiscussionFilterAtom.ts";
import {
  reportFailure,
  useWorkflowThreadTarget,
  workflowQueryError,
  workflowToneColor,
} from "./WorkflowStepCard.tsx";
import { useOpenWorkflowThread } from "./WorkflowSubject.tsx";

const SIGNAL_DISABLED_ATOM = Atom.make(false).pipe(
  Atom.withLabel("nitro-prd-discussion:signal-disabled"),
);

type StreamRows = { block: { readonly node: ReactNode } };

const streamRenderers: ListRenderers<StreamRows> = {
  block: ({ item }) => item.data.node,
};

function actionMetaOf(
  action: DebateStreamMessage["action"],
  resolve: MessageResolver,
  theme: ReturnType<typeof useTheme>,
): { readonly label: string; readonly bg: string; readonly fg: string } {
  switch (action) {
    case "proposal":
      return {
        label: resolve(msg("Proposal")),
        bg: themeColorWithAlpha(theme.primary, 0.14),
        fg: theme.primary,
      };
    case "rebut":
      return {
        label: resolve(msg("Rebut")),
        bg: themeColorWithAlpha(theme.danger, 0.14),
        fg: theme.danger,
      };
    case "concede":
      return {
        label: resolve(msg("Concede")),
        bg: themeColorWithAlpha(theme.done, 0.14),
        fg: theme.done,
      };
    case "question":
      return {
        label: resolve(msg("Question")),
        bg: theme.warningBackground,
        fg: theme.warningForeground,
      };
    case "evidence":
      return {
        label: resolve(msg("Evidence")),
        bg: theme.subtleStrong,
        fg: theme.secondary,
      };
    case "new_issue":
      return {
        label: resolve(msg("New issue")),
        bg: themeColorWithAlpha(theme.primary, 0.14),
        fg: theme.primary,
      };
  }
}

function InterjectChip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        height: 28,
        paddingLeft: 10,
        paddingRight: 10,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: props.selected ? theme.primary : theme.subtle,
        borderColor: props.selected ? theme.primary : theme.border,
        cornerRadius: 14,
      }}
    >
      <Text
        fontSize={11}
        fontWeight="medium"
        color={props.selected ? theme.primaryForeground : theme.foreground}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function PrdDiscussionRoomBody(props: {
  readonly environmentId: EnvironmentId;
  readonly parsed: ParsedPrdDiscussionRun;
  readonly statusWord: string;
  readonly statusColor: string;
  readonly detailError: string | null;
}) {
  const { environmentId, parsed } = props;
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const threadTarget = useWorkflowThreadTarget(environmentId);
  const openThread = useOpenWorkflowThread();

  const [filter, setFilter] = useAtom(
    prdDiscussionFilterAtom(prdDiscussionFilterKey(environmentId, parsed.run.runId)),
  );
  const [discoveryExpanded, setDiscoveryExpanded] = useState(false);
  const [highlightedDomId, setHighlightedDomId] = useState<string | null>(null);

  const inputRef = useRef<TextInputRef>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingMessageIdRef = useRef<string | null>(null);

  const [draftText, setDraftText] = useState("");
  const [targetSeatId, setTargetSeatId] = useState<string | null>(null);
  const [targetIssueId, setTargetIssueId] = useState<string | null>(null);
  const [interjectKind, setInterjectKind] = useState<InterjectionKind>("free");
  const [sendingSignal, setSendingSignal] = useState(false);
  const [signalNotice, setSignalNotice] = useState<string | null>(null);

  const [rows] = useState(
    () =>
      new ListDataSource<StreamRows>({
        isContentEqualByType: { block: (left, right) => left.data.node === right.data.node },
      }),
  );

  // Clear pending quote highlight timer on unmount.
  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
    },
    [],
  );

  const signalCommand = resolveWorkflowSignalCommand(serverEnvironment);
  const canSignal = useAtomValue(
    signalCommand?.permissionAtom
      ? signalCommand.permissionAtom(environmentId)
      : SIGNAL_DISABLED_ATOM,
  );

  const participantBySeatId = new Map(parsed.participants.map((p) => [p.seatId, p]));
  const issueById = new Map(parsed.currentIssues.map((i) => [i.id, i]));
  const allMessages = parsed.streamMessages;
  const filteredMessages = filterPrdStreamMessages(allMessages, filter);
  const messageIndexByDomId = new Map(allMessages.map((entry, idx) => [entry.domId, idx]));

  const hasActiveFilter =
    filter.selectedIssueId !== null || filter.onlyChangedMind || filter.issueFilter !== "all";
  const selectedIssue =
    filter.selectedIssueId === null ? null : (issueById.get(filter.selectedIssueId) ?? null);
  const isEnded = parsed.run.endedAt !== null;
  const isAtGate = parsed.gateQuestion !== null;
  const signalAvailable = signalCommand !== null;
  const canSendNow =
    signalAvailable && canSignal && !isEnded && !sendingSignal && draftText.trim() !== "";

  const openIssuesSheet = () =>
    navigation.push("PrdDiscussionIssues", {
      environmentId,
      runId: parsed.run.runId,
    });

  const openVerdictSheet = () =>
    navigation.push("PrdDiscussionVerdict", {
      environmentId,
      runId: parsed.run.runId,
    });

  const openRawTimeline = () =>
    navigation.push("WorkflowRun", {
      environmentId,
      runId: parsed.run.runId,
      title: parsed.run.workflow,
    });

  const highlightQuotedMessage = (targetDomId: string) => {
    const visible = filteredMessages.some((entry) => entry.domId === targetDomId);
    if (!visible) {
      setFilter(DEFAULT_PRD_DISCUSSION_FILTER);
    }
    setHighlightedDomId(targetDomId);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedDomId((current) => (current === targetDomId ? null : current));
    }, 1800);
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
    inputRef.current?.setText(prompt);
    setSignalNotice(null);
    pendingMessageIdRef.current = null;
  };

  const sendInterjection = async () => {
    if (!canSendNow || signalCommand === null) return;
    const messageId = pendingMessageIdRef.current ?? randomUUID();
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
      appAtomRegistry,
      signalCommand,
      { environmentId, input },
      { reportFailure: false },
    );
    setSendingSignal(false);
    if (result._tag === "Failure") {
      reportFailure(mNow(msg("Could not send interjection")), result);
      return;
    }
    pendingMessageIdRef.current = null;
    setDraftText("");
    inputRef.current?.setText("");
    inputRef.current?.blur();
    setInterjectKind("free");
    setSignalNotice(
      isAtGate
        ? mNow(msg("Queued for the next round if you choose Debate more."))
        : mNow(msg("Interjection delivered to the discussion mailbox.")),
    );
  };

  const blocks: Array<{ readonly key: string; readonly node: ReactNode }> = [];

  blocks.push({
    key: "summary-banner",
    node: (
      <View
        layout={{ gap: 8, padding: 14, borderWidth: 1, marginBottom: 12 }}
        style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text fontSize={16} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
            {parsed.discovery?.requirement ?? parsed.run.title}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={props.statusColor}>
            {props.statusWord}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <View
            layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3 }}
            style={{ background: theme.subtle, cornerRadius: 6 }}
          >
            <Text fontSize={11} color={theme.secondary}>
              {parsed.currentRound > 0
                ? m(msg`Round ${{ round: parsed.currentRound }}`)
                : m(msg("Preparing"))}
            </Text>
          </View>
          <View
            layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3 }}
            style={{ background: theme.subtle, cornerRadius: 6 }}
          >
            <Text fontSize={11} color={theme.secondary}>
              {m(msg`Consensus ${{ count: parsed.consensusIssues.length }}`)}
            </Text>
          </View>
          <View
            layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3 }}
            style={{
              background:
                parsed.stillOpenIssues.length > 0
                  ? theme.warningBackground
                  : themeColorWithAlpha(theme.done, 0.14),
              cornerRadius: 6,
            }}
          >
            <Text
              fontSize={11}
              fontWeight="medium"
              color={parsed.stillOpenIssues.length > 0 ? theme.warningForeground : theme.done}
            >
              {m(msg`Open ${{ count: parsed.stillOpenIssues.length }}`)}
            </Text>
          </View>
        </View>
        {isAtGate ? (
          <Button
            compact
            tone="primary"
            label={m(msg("Open verdict sheet"))}
            onPress={openVerdictSheet}
          />
        ) : null}
      </View>
    ),
  });

  if (props.detailError !== null || parsed.stageErrors.length > 0) {
    blocks.push({
      key: "errors",
      node: (
        <View
          layout={{ gap: 4, padding: 12, borderWidth: 1, marginBottom: 12 }}
          style={{
            background: themeColorWithAlpha(theme.danger, 0.08),
            borderColor: theme.dangerBorder,
            cornerRadius: 14,
          }}
        >
          {props.detailError !== null ? (
            <Text fontSize={12} color={theme.danger}>
              {props.detailError}
            </Text>
          ) : null}
          {parsed.stageErrors.map((err) => (
            <Text key={err.stage} fontSize={12} color={theme.danger}>
              {m(msg`Stage ${{ stage: err.stage }}: ${{ reason: err.reason }}`)}
            </Text>
          ))}
        </View>
      ),
    });
  }

  if (hasActiveFilter) {
    blocks.push({
      key: "active-filter",
      node: (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 14,
            paddingRight: 10,
            paddingTop: 8,
            paddingBottom: 8,
            borderWidth: 1,
            marginBottom: 12,
          }}
          style={{
            background: themeColorWithAlpha(theme.primary, 0.1),
            borderColor: themeColorWithAlpha(theme.primary, 0.3),
            cornerRadius: 14,
          }}
        >
          <Text fontSize={12} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
            {selectedIssue !== null
              ? m(msg`Filtered by #${{ id: selectedIssue.id }}: ${{ title: selectedIssue.title }}`)
              : filter.onlyChangedMind
                ? m(msg("Showing only changed-mind remarks"))
                : m(msg`Issue filter: ${{ mode: filter.issueFilter }}`)}
          </Text>
          <Button
            compact
            tone="text"
            label={m(msg("Clear"))}
            onPress={() => setFilter(DEFAULT_PRD_DISCUSSION_FILTER)}
          />
        </View>
      ),
    });
  }

  if (parsed.participants.length > 0) {
    blocks.push({
      key: "participants",
      node: (
        <ScrollView
          layout={{ flex: undefined, flexDirection: "row", height: 92, marginBottom: 12 }}
        >
          <ScrollViewContent layout={{ flexDirection: "row", gap: 8 }}>
            {parsed.participants.map((participant) => {
              const target =
                participant.latestThreadId === null
                  ? null
                  : threadTarget({ threadId: participant.latestThreadId, environmentId: null });
              return (
                <Pressable
                  key={participant.seatId}
                  onPress={() => {
                    if (target !== null) openThread(target, participant.label);
                  }}
                  layout={{ width: 172, gap: 6, padding: 12, borderWidth: 1 }}
                  style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
                >
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <PrdDiscussionAvatar
                      role={participant.role}
                      label={participant.label}
                      color={participant.color}
                      size={28}
                    />
                    <View layout={{ flex: 1 }}>
                      <Text
                        fontSize={12}
                        fontWeight="medium"
                        color={theme.foreground}
                        numberOfLines={1}
                      >
                        {participant.label}
                      </Text>
                      <Text fontSize={10} color={theme.muted} numberOfLines={1}>
                        {formatModelLabel(participant.model, m(msg("Default model")))}
                      </Text>
                    </View>
                  </View>
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <Text fontSize={10} color={theme.muted}>
                      {participant.isModerator
                        ? m(msg("Moderator"))
                        : participant.readOnly
                          ? m(msg("Read-only"))
                          : m(msg("Writable"))}
                    </Text>
                    {target !== null ? (
                      <Text fontSize={10} fontWeight="medium" color={theme.primary}>
                        {m(msg("Thread"))}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      ),
    });
  }

  if (parsed.discovery !== null && !hasActiveFilter) {
    blocks.push({
      key: "discovery",
      node: (
        <Pressable
          onPress={() => setDiscoveryExpanded((current) => !current)}
          layout={{ gap: 6, padding: 14, borderWidth: 1, marginBottom: 12 }}
          style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
        >
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
              {m(msg("Discovery brief"))}
            </Text>
            <Icon
              name={discoveryExpanded ? "chevron.up" : "chevron.down"}
              size={13}
              color={theme.iconMuted}
            />
          </View>
          <Text fontSize={12} color={theme.secondary} numberOfLines={discoveryExpanded ? 0 : 3}>
            {parsed.discovery.discovery.summary}
          </Text>
          {discoveryExpanded && parsed.discovery.discovery.rootCauseAnalysis ? (
            <View layout={{ gap: 4, paddingTop: 6 }}>
              <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
              <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                {m(msg("Root-cause analysis"))}
              </Text>
              <Text fontSize={12} color={theme.secondary}>
                {parsed.discovery.discovery.rootCauseAnalysis}
              </Text>
            </View>
          ) : null}
        </Pressable>
      ),
    });
  }

  if (parsed.detail === null) {
    blocks.push({
      key: "loading-rounds",
      node: (
        <Text
          fontSize={14}
          color={theme.muted}
          textAlign="center"
          layout={{ paddingTop: 24, paddingBottom: 24 }}
        >
          {m(msg("Loading discussion rounds…"))}
        </Text>
      ),
    });
  } else if (filteredMessages.length === 0) {
    blocks.push({
      key: "empty-stream",
      node: (
        <View layout={{ alignItems: "center", gap: 10, paddingTop: 24, paddingBottom: 24 }}>
          <Text fontSize={14} color={theme.muted}>
            {m(msg("No remarks match the active filter."))}
          </Text>
          {hasActiveFilter ? (
            <Button
              compact
              tone="secondary"
              label={m(msg("Show all remarks"))}
              onPress={() => setFilter(DEFAULT_PRD_DISCUSSION_FILTER)}
            />
          ) : null}
        </View>
      ),
    });
  } else {
    const rounds = [...new Set(filteredMessages.map((entry) => entry.round))].sort((a, b) => a - b);
    for (const roundNum of rounds) {
      const roundMessages = filteredMessages.filter((entry) => entry.round === roundNum);
      const roundPayload =
        roundNum > 0 ? (parsed.debateRounds.find((r) => r.round === roundNum) ?? null) : null;

      blocks.push({
        key: `round-divider-${roundNum}`,
        node: (
          <View layout={{ alignItems: "center", paddingTop: 4, paddingBottom: 10 }}>
            <View
              layout={{
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 5,
                paddingBottom: 5,
                borderWidth: 1,
              }}
              style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 999 }}
            >
              <Text fontSize={11} fontWeight="medium" color={theme.secondary}>
                {roundNum === 0
                  ? m(msg("R0 · Blind Proposals"))
                  : roundPayload !== null
                    ? m(
                        msg`Round ${{ round: roundNum }} · ${{ open: roundPayload.merge.stillOpen.length }} open`,
                      )
                    : m(msg`Round ${{ round: roundNum }}`)}
              </Text>
            </View>
          </View>
        ),
      });

      if (roundPayload !== null && roundPayload.appliedInterjections.length > 0) {
        blocks.push({
          key: `interjections-${roundNum}`,
          node: (
            <View
              layout={{ gap: 4, padding: 12, borderWidth: 1, marginBottom: 10 }}
              style={{
                background: themeColorWithAlpha(theme.primary, 0.08),
                borderColor: themeColorWithAlpha(theme.primary, 0.28),
                cornerRadius: 14,
              }}
            >
              <Text fontSize={11} fontWeight="semibold" color={theme.primary}>
                {m(
                  msg`Applied interjections (${{ count: roundPayload.appliedInterjections.length }})`,
                )}
              </Text>
              {roundPayload.appliedInterjections.map((item, idx) => (
                <Text key={item.messageId ?? String(idx)} fontSize={12} color={theme.foreground}>
                  {item.targetSeat ? `@${item.targetSeat} ` : ""}
                  {item.issueId ? `#${item.issueId} ` : ""}
                  {item.text}
                </Text>
              ))}
            </View>
          ),
        });
      }

      for (const entry of roundMessages) {
        const actionMeta = actionMetaOf(entry.action, m, theme);
        const indexInAll = messageIndexByDomId.get(entry.domId) ?? 0;
        const quoteTarget = findQuoteTargetMessage(
          allMessages,
          indexInAll,
          entry.targetSeatId,
          entry.issueId,
        );
        const targetSeatLabel = entry.targetSeatId
          ? (participantBySeatId.get(entry.targetSeatId)?.label ?? entry.targetSeatId)
          : "";
        const msgIssue = entry.issueId !== null ? (issueById.get(entry.issueId) ?? null) : null;
        const thread =
          entry.threadId === null
            ? null
            : threadTarget({ threadId: entry.threadId, environmentId: null });
        const highlighted = highlightedDomId === entry.domId;

        blocks.push({
          key: entry.domId,
          node: (
            <View
              layout={{ gap: 8, padding: 14, borderWidth: highlighted ? 2 : 1, marginBottom: 12 }}
              style={{
                background: theme.card,
                borderColor: highlighted
                  ? theme.primary
                  : entry.devilAdvocate
                    ? theme.dangerBorder
                    : entry.changedMind
                      ? theme.done
                      : theme.border,
                cornerRadius: 16,
              }}
            >
              {/* Header: Avatar + Nameplate + Badges */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1 }}>
                  <PrdDiscussionAvatar
                    role={entry.role}
                    label={entry.label}
                    color={entry.color}
                    size={34}
                  />
                  <View layout={{ flex: 1 }}>
                    <Text fontSize={14} fontWeight="bold" color={entry.color} numberOfLines={1}>
                      {entry.label}
                    </Text>
                    <Text fontSize={11} color={theme.muted} numberOfLines={1}>
                      {entry.modelLabel}
                    </Text>
                  </View>
                </View>

                <View
                  layout={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    justifyContent: "flex-end",
                    gap: 4,
                  }}
                >
                  <View
                    layout={{ paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2 }}
                    style={{ background: actionMeta.bg, cornerRadius: 6 }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={actionMeta.fg}>
                      {actionMeta.label}
                    </Text>
                  </View>
                  {entry.devilAdvocate ? (
                    <View
                      layout={{ paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2 }}
                      style={{
                        background: themeColorWithAlpha(theme.danger, 0.14),
                        cornerRadius: 6,
                      }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={theme.danger}>
                        {m(msg("Devil's advocate"))}
                      </Text>
                    </View>
                  ) : null}
                  {entry.modelSwitched ? (
                    <View
                      layout={{ paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2 }}
                      style={{ background: theme.warningBackground, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={theme.warningForeground}>
                        {m(msg("Model switched"))}
                      </Text>
                    </View>
                  ) : null}
                  {entry.verbatimUnverified ? (
                    <View
                      layout={{ paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2 }}
                      style={{ background: theme.warningBackground, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={theme.warningForeground}>
                        {m(msg("Unverified quote"))}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>

              <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                {entry.stance}
              </Text>

              {quoteTarget !== null ||
              (entry.targetQuote !== undefined && entry.targetQuote !== "") ? (
                <Pressable
                  onPress={() => {
                    if (quoteTarget !== null) highlightQuotedMessage(quoteTarget.domId);
                  }}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 10,
                    paddingRight: 10,
                    paddingTop: 6,
                    paddingBottom: 6,
                    borderWidth: 1,
                  }}
                  style={{
                    background: theme.subtle,
                    borderColor: theme.borderSubtle,
                    cornerRadius: 10,
                  }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                    @{targetSeatLabel}
                  </Text>
                  <Text
                    fontSize={11}
                    color={theme.secondary}
                    numberOfLines={2}
                    layout={{ flex: 1 }}
                  >
                    {entry.targetQuote ?? quoteTarget?.body.slice(0, 80) ?? ""}
                  </Text>
                </Pressable>
              ) : null}

              {entry.changedMind ? (
                <View
                  layout={{
                    paddingLeft: 10,
                    paddingRight: 10,
                    paddingTop: 6,
                    paddingBottom: 6,
                    borderWidth: 1,
                  }}
                  style={{
                    background: themeColorWithAlpha(theme.done, 0.1),
                    borderColor: themeColorWithAlpha(theme.done, 0.35),
                    cornerRadius: 10,
                  }}
                >
                  <Text fontSize={12} fontWeight="medium" color={theme.done}>
                    {entry.previousStance
                      ? m(
                          msg`Changed stance: ${{ prev: entry.previousStance }} → ${{ next: entry.stance }}`,
                        )
                      : m(msg`Changed stance in Round ${{ round: entry.round }}`)}
                  </Text>
                </View>
              ) : null}

              <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                {entry.body}
              </Text>

              {entry.extraSections.map((section) => (
                <View
                  key={section.kind}
                  layout={{ gap: 4, padding: 10, borderWidth: 1 }}
                  style={{
                    background: theme.subtle,
                    borderColor: theme.borderSubtle,
                    cornerRadius: 10,
                  }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                    {section.kind === "full_proposal"
                      ? m(msg("Full proposal"))
                      : m(msg("Cross-domain analogy"))}
                  </Text>
                  <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
                    {section.text}
                  </Text>
                </View>
              ))}

              {entry.evidence.length > 0 ? (
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {entry.evidence.map((ev) => (
                    <View
                      key={ev}
                      layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3 }}
                      style={{ background: theme.subtle, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} color={theme.muted}>
                        {ev}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingTop: 2,
                }}
              >
                {msgIssue !== null ? (
                  <Pressable
                    onPress={() =>
                      setFilter((current) => ({
                        ...current,
                        selectedIssueId:
                          current.selectedIssueId === msgIssue.id ? null : msgIssue.id,
                      }))
                    }
                    layout={{ flex: 1, paddingRight: 8 }}
                  >
                    <Text fontSize={11} color={theme.primary} numberOfLines={1}>
                      {`#${msgIssue.id} ${msgIssue.title}`}
                    </Text>
                  </Pressable>
                ) : (
                  <Text fontSize={11} color={theme.muted}>
                    {`R${entry.round}`}
                  </Text>
                )}

                {thread !== null ? (
                  <Pressable
                    onPress={() => openThread(thread, entry.label)}
                    layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={theme.primary}>
                      {m(msg("Thread"))}
                    </Text>
                    <Icon name="arrow.up.right" size={11} color={theme.primary} />
                  </Pressable>
                ) : null}
              </View>
            </View>
          ),
        });
      }

      if (roundPayload !== null && roundPayload.merge.moderatorNote) {
        const mergeThread = threadTarget({
          threadId: roundPayload.merge.threadId,
          environmentId: null,
        });
        blocks.push({
          key: `merge-note-${roundNum}`,
          node: (
            <View
              layout={{ gap: 6, padding: 12, borderWidth: 1, marginBottom: 14 }}
              style={{
                background: theme.groupedCard,
                borderColor: theme.border,
                cornerRadius: 14,
              }}
            >
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
                  {m(msg`Moderator merge (R${{ round: roundNum }})`)}
                </Text>
                {mergeThread !== null ? (
                  <Pressable onPress={() => openThread(mergeThread, m(msg("Moderator")))}>
                    <Text fontSize={11} fontWeight="medium" color={theme.primary}>
                      {m(msg("Thread"))}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Text fontSize={12} color={theme.secondary}>
                {roundPayload.merge.moderatorNote}
              </Text>
            </View>
          ),
        });
      }
    }
  }

  // The native List owns its rows outside React, so each render hands it the current blocks.
  useEffect(() => {
    rows.replaceData(blocks.map(({ key, node }) => ({ type: "block", key, data: { node } })));
  });

  const list = (
    <List
      dataSource={rows}
      renderers={streamRenderers}
      estimatedItemSize={120}
      contentPadding={{
        left: insets.left + 16,
        right: insets.right + 16,
        top: 12,
        bottom: 16,
      }}
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
    />
  );

  const composer = (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 12,
        right: insets.right + 12,
        bottom: bottomInset + 8,
      }}
    >
      <LiquidGlassView
        style={{
          cornerRadius: 22,
          ...(Platform.OS === "android"
            ? {
                background: theme.composerSurface,
                borderWidth: 1,
                borderColor: theme.composerBorder,
              }
            : {}),
        }}
        layout={{ gap: 8, padding: 10 }}
      >
        <ScrollView layout={{ flex: undefined, flexDirection: "row", height: 30 }}>
          <ScrollViewContent layout={{ flexDirection: "row", gap: 6 }}>
            <InterjectChip
              label={
                targetSeatId === null
                  ? m(msg("@All seats"))
                  : `@${participantBySeatId.get(targetSeatId)?.label ?? targetSeatId}`
              }
              selected={targetSeatId !== null}
              onPress={cycleTargetSeat}
            />
            <InterjectChip
              label={targetIssueId === null ? m(msg("#Any issue")) : `#${targetIssueId}`}
              selected={targetIssueId !== null}
              onPress={cycleTargetIssue}
            />
            <InterjectChip
              label={m(msg("Devil's advocate"))}
              selected={interjectKind === "devil_advocate"}
              onPress={() =>
                applyPreset(
                  "devil_advocate",
                  PRD_CHALLENGE_PRESETS.find((p) => p.kind === "devil_advocate")!.prompt,
                )
              }
            />
            <InterjectChip
              label={m(msg("Cross-domain"))}
              selected={interjectKind === "cross_domain"}
              onPress={() =>
                applyPreset(
                  "cross_domain",
                  PRD_CHALLENGE_PRESETS.find((p) => p.kind === "cross_domain")!.prompt,
                )
              }
            />
            <InterjectChip
              label={m(msg("Root cause"))}
              selected={interjectKind === "root_cause"}
              onPress={() =>
                applyPreset(
                  "root_cause",
                  PRD_CHALLENGE_PRESETS.find((p) => p.kind === "root_cause")!.prompt,
                )
              }
            />
          </ScrollViewContent>
        </ScrollView>

        <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
          <TextInput
            ref={inputRef}
            multiline
            defaultValue={draftText}
            placeholder={
              isEnded
                ? m(msg("Discussion ended"))
                : signalAvailable
                  ? m(msg("Interject with @seat or #issue…"))
                  : m(msg("Draft interjection (awaiting workflows.signal)…"))
            }
            onTextChanged={(change) => {
              setDraftText(change.text);
              if (change.text.trim() === "") setInterjectKind("free");
            }}
            layout={{
              flex: 1,
              minHeight: 36,
              maxHeight: 110,
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 6,
              paddingBottom: 6,
            }}
          />
          <Button
            compact
            tone="primary"
            label={sendingSignal ? m(msg("Sending…")) : m(msg("Send"))}
            disabled={!canSendNow}
            onPress={() => void sendInterjection()}
          />
        </View>

        {signalNotice !== null ? (
          <Text fontSize={11} color={theme.secondary} layout={{ paddingLeft: 8 }}>
            {signalNotice}
          </Text>
        ) : !signalAvailable ? (
          <Text fontSize={11} color={theme.muted} layout={{ paddingLeft: 8 }}>
            {m(
              msg(
                "Interjection delivery activates automatically once workflows.signal is enabled.",
              ),
            )}
          </Text>
        ) : !canSignal ? (
          <Text fontSize={11} color={theme.muted} layout={{ paddingLeft: 8 }}>
            {m(msg("This connection can read runs but not send interjections."))}
          </Text>
        ) : isAtGate ? (
          <Text fontSize={11} color={theme.warningForeground} layout={{ paddingLeft: 8 }}>
            {m(msg("At verdict gate: new interjections wait for Debate more."))}
          </Text>
        ) : null}
      </LiquidGlassView>
    </View>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("PRD Discussion")),
          subtitle:
            parsed.currentRound > 0
              ? m(
                  msg`Round ${{ round: parsed.currentRound }} · ${{ open: parsed.stillOpenIssues.length }} open`,
                )
              : parsed.run.title,
        }}
        actions={{
          items: [
            {
              id: "issues",
              title: m(msg("Filter issues")),
              systemImage: hasActiveFilter
                ? "line.3.horizontal.decrease.circle.fill"
                : "line.3.horizontal.decrease.circle",
            },
            {
              id: "verdict",
              title: m(msg("Verdict gate")),
              systemImage: isAtGate ? "checkmark.circle.fill" : "checkmark.circle",
            },
          ],
          onSelect: (id) => {
            if (id === "issues") openIssuesSheet();
            if (id === "verdict") openVerdictSheet();
          },
        }}
        menu={{
          title: m(msg("PRD Discussion")),
          items: [
            {
              id: "issues",
              title: m(msg`Issues & divergence (${{ count: parsed.currentIssues.length }})`),
              icon: "line.3.horizontal.decrease.circle",
              onPress: openIssuesSheet,
            },
            {
              id: "verdict",
              title: isAtGate ? m(msg("Answer verdict gate")) : m(msg("Verdict status")),
              icon: "checkmark.circle",
              onPress: openVerdictSheet,
            },
            {
              id: "timeline",
              title: m(msg("View workflow timeline")),
              icon: "text.alignleft",
              onPress: openRawTimeline,
            },
          ],
        }}
      />

      <KeyboardInset layout={{ flex: 1 }}>
        {list}
        {composer}
      </KeyboardInset>
    </View>
  );
}

export function PrdDiscussionRoomScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["PrdDiscussionRoom"];
  const { environmentId, runId } = params;

  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const lookingUp =
    live !== null &&
    !live.runs.some((run) => run.runId === runId) &&
    detailResult._tag === "Initial";
  const snapshot = live === null || lookingUp ? null : withWorkflowRun(live, detail);

  const liveError = liveResult._tag === "Failure" ? workflowQueryError(liveResult.cause, m) : null;
  const detailError =
    detailResult._tag === "Failure" ? workflowQueryError(detailResult.cause, m) : null;
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);

  if (snapshot === null || node === undefined) {
    return (
      <View
        layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6, padding: 24 }}
        style={{ background: theme.screen }}
      >
        <NavigationBar title={{ text: m(msg("PRD Discussion")) }} />
        <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
          {snapshot === null
            ? liveError === null
              ? m(msg("Loading discussion…"))
              : m(msg("Could not load discussion"))
            : m(msg("This run is not in the list"))}
        </Text>
        <Text fontSize={14} color={theme.muted} textAlign="center">
          {snapshot === null
            ? (liveError ?? m(msg("One moment.")))
            : (detailError ?? m(msg("It may be older than the runs this server still lists.")))}
        </Text>
      </View>
    );
  }

  const state = workflowRunState(node, m);
  const parsed = parsePrdDiscussionRun({
    environmentId,
    run: node.run,
    detail,
    openQuestions: node.questions,
    defaultModelLabel: m(msg("Default model")),
  });

  return (
    <PrdDiscussionRoomBody
      key={node.run.runId}
      environmentId={environmentId}
      parsed={parsed}
      statusWord={state.word}
      statusColor={workflowToneColor(theme, state.tone)}
      detailError={detailError}
    />
  );
}
