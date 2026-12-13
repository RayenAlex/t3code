import { useAtomValue } from "@effect/atom-react";
import {
  allWorkflowRunNodes,
  buildStewardControlSignalInput,
  buildStewardTalkSignalInput,
  CHIEF_STEWARD_WORKFLOW_NAME,
  groupWorkflowRuns,
  isStewardControlSupported,
  readWorkflowQuestion,
  resolveStewardStatus,
  stewardAvailableActions,
  stewardControlActionLabel,
  stewardDeliveryLabel,
  stewardPhaseState,
  stewardReceiptLabel,
  stewardStatusFingerprint,
  workflowAnswer,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunState,
  type StewardStatusOverride,
  type WorkflowBeat,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  type StewardControl,
  type StewardStatus,
  type WorkflowQuestion,
} from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Crypto from "expo-crypto";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { PRD_DISCUSSION_WORKFLOW_NAME } from "./prdDiscussion";
import {
  Card,
  Facts,
  plain,
  reportFailure,
  useWorkflowThreadOpener,
  workflowRunFeedOf,
} from "./WorkflowStepCard";
import { WORKFLOW_TONE_CLASS, WorkflowChip } from "./WorkflowsScreen";
import { useWorkflowSubjectOpener, workflowSubjectLine } from "./WorkflowSubject";
import { WorkflowTimeline } from "./WorkflowTimeline";

export type WorkflowRunParams = {
  readonly environmentId: string;
  readonly runId: string;
};

// Opened by a choice the server refuses without a reason; it goes with the answer sent next.
type QuestionReason = { readonly for: string; readonly text: string };

interface PendingStewardControl {
  readonly action: StewardControl["action"];
  readonly epoch: number;
  readonly messageId: string;
}

function StewardControlCard(props: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRunNode["run"];
  readonly stewardStatus: StewardStatus | null;
  readonly onRefreshDetail: () => void;
}) {
  const { environmentId, run, stewardStatus, onRefreshDetail } = props;
  const gt = useGT();
  const m = useMessages();
  const canSignal = useAtomValue(serverEnvironment.signalWorkflowRun.permissionAtom(environmentId));
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const signalCommand = useAtomCommand(serverEnvironment.signalWorkflowRun, {
    label: "chief-steward signal",
    reportFailure: false,
  });

  const [stewardOverride, setStewardOverride] = useState<StewardStatusOverride | null>(null);
  const [pendingControl, setPendingControl] = useState<PendingStewardControl | null>(null);
  const [controlBusy, setControlBusy] = useState<StewardControl["action"] | null>(null);
  const [controlReceipt, setControlReceipt] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const [pendingNoteId, setPendingNoteId] = useState<string | null>(null);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteReceipt, setNoteReceipt] = useState<string | null>(null);

  const controlsSupported = isStewardControlSupported(run);
  const effectiveSteward = controlsSupported
    ? resolveStewardStatus(stewardStatus, stewardOverride)
    : null;
  const ended = run.endedAt !== null || effectiveSteward?.phase === "delivered";
  const signingLocked = effectiveSteward?.phase === "signing";
  const canControl = canSignal && canWriteSourceControl;
  const availableActions =
    controlsSupported && effectiveSteward !== null && !ended && !signingLocked
      ? stewardAvailableActions(effectiveSteward)
      : [];

  if (effectiveSteward === null && ended) {
    return null;
  }

  const sendControl = async (action: StewardControl["action"]) => {
    if (
      !controlsSupported ||
      effectiveSteward === null ||
      !canControl ||
      ended ||
      signingLocked ||
      controlBusy !== null
    ) {
      return;
    }
    const messageId =
      pendingControl !== null &&
      pendingControl.action === action &&
      pendingControl.epoch === effectiveSteward.epoch
        ? pendingControl.messageId
        : Crypto.randomUUID();
    const payload = buildStewardControlSignalInput({
      run,
      status: effectiveSteward,
      action,
      messageId,
    });
    if (payload === null) return;

    const baseFingerprint = stewardStatusFingerprint(stewardStatus);
    setPendingControl({ action, epoch: effectiveSteward.epoch, messageId });
    setControlBusy(action);
    setControlReceipt(null);
    const result = await signalCommand({ environmentId, input: payload });
    setControlBusy(null);
    if (result._tag === "Failure") {
      reportFailure(gt`Control action failed`, result);
      return;
    }
    setPendingControl(null);
    if (result.value.steward !== undefined) {
      setStewardOverride({ baseFingerprint, steward: result.value.steward });
    }
    onRefreshDetail();
    setControlReceipt(stewardDeliveryLabel(result.value.delivery, m));
  };

  const sendNote = async () => {
    const trimmed = noteText.trim();
    if (!canSignal || ended || signingLocked || noteBusy || trimmed === "") return;
    const messageId = pendingNoteId ?? Crypto.randomUUID();
    if (pendingNoteId === null) {
      setPendingNoteId(messageId);
    }
    const baseFingerprint = stewardStatusFingerprint(stewardStatus);
    setNoteBusy(true);
    setNoteReceipt(null);
    const result = await signalCommand({
      environmentId,
      input: buildStewardTalkSignalInput({
        runId: run.runId,
        messageId,
        text: trimmed,
      }),
    });
    setNoteBusy(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not deliver message`, result);
      return;
    }
    setPendingNoteId(null);
    setNoteText("");
    if (controlsSupported && result.value.steward !== undefined) {
      setStewardOverride({ baseFingerprint, steward: result.value.steward });
      onRefreshDetail();
    }
    setNoteReceipt(stewardDeliveryLabel(result.value.delivery, m));
  };

  const phaseInfo = effectiveSteward !== null ? stewardPhaseState(effectiveSteward.phase, m) : null;
  const receiptText = effectiveSteward !== null ? stewardReceiptLabel(effectiveSteward, m) : null;
  const cardTone = phaseInfo?.tone === "input" ? "input" : undefined;
  const worktreePath =
    effectiveSteward !== null &&
    (effectiveSteward.phase === "takeover" ||
      effectiveSteward.phase === "paused" ||
      effectiveSteward.phase === "awaiting_human")
      ? (effectiveSteward.worktreePath?.trim() ?? "")
      : "";
  const reasonText = effectiveSteward?.reason?.trim() ?? "";

  return (
    <Card tone={cardTone}>
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-t3-medium text-sm text-foreground">{gt`Chief Steward`}</Text>
        {phaseInfo === null ? null : (
          <Text className={cn("font-t3-medium text-xs", WORKFLOW_TONE_CLASS[phaseInfo.tone])}>
            {phaseInfo.label}
          </Text>
        )}
      </View>

      {effectiveSteward !== null ? (
        <View className="gap-1">
          {effectiveSteward.degraded ? (
            <Text className="text-xs font-t3-medium text-warning-foreground">
              {gt`Running in degraded mode`}
            </Text>
          ) : null}
          {receiptText === null ? null : (
            <Text className="text-xs text-foreground-secondary">{receiptText}</Text>
          )}
          {effectiveSteward.limit > 0 ? (
            <Text className="text-xs text-foreground-muted">
              {gt`Budget ${{ spent: effectiveSteward.spent }}/${{ limit: effectiveSteward.limit }}`}
            </Text>
          ) : null}
          {worktreePath === "" ? null : (
            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
              {worktreePath}
            </Text>
          )}
          {reasonText === "" ? null : (
            <Text className="text-xs text-warning-foreground">{reasonText}</Text>
          )}
        </View>
      ) : null}

      {availableActions.length > 0 ? (
        <View className="gap-2 pt-1">
          {availableActions.map((action, index) => (
            <Button
              key={action}
              size="compact"
              fullWidth
              tone={
                action === "return_verify" || action === "consent" || index === 0
                  ? "primary"
                  : "secondary"
              }
              label={stewardControlActionLabel(action, m)}
              disabled={!canControl || (controlBusy !== null && controlBusy !== action)}
              loading={controlBusy === action}
              onPress={() => void sendControl(action)}
            />
          ))}
          {canControl ? null : (
            <Text className="text-xs text-foreground-muted">
              {gt`Source-control write permission is required for Steward controls.`}
            </Text>
          )}
        </View>
      ) : null}

      {controlReceipt === null ? null : (
        <Text className="text-xs text-foreground-secondary">{controlReceipt}</Text>
      )}

      {!ended ? (
        <View className="gap-2 pt-1">
          <TextInput
            value={noteText}
            editable={canSignal && !signingLocked && !noteBusy}
            accessibilityLabel={gt`Tell Steward`}
            placeholder={
              !canSignal
                ? gt`Operate permission is required to send notes.`
                : signingLocked
                  ? gt`Finalizing sign-off; follow-up notes are locked.`
                  : gt`Add a note or ask the Chief Steward to adjust…`
            }
            onChangeText={(next) => {
              setNoteText(next);
              if (noteReceipt !== null) setNoteReceipt(null);
            }}
          />
          <Button
            size="compact"
            tone="secondary"
            label={gt`Tell Steward`}
            disabled={!canSignal || signingLocked || noteBusy || noteText.trim() === ""}
            loading={noteBusy}
            onPress={() => void sendNote()}
          />
          {noteReceipt === null ? null : (
            <Text className="text-xs text-foreground-secondary">{noteReceipt}</Text>
          )}
        </View>
      ) : null}
    </Card>
  );
}

function QuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly canAnswer: boolean;
  /** Null where this device cannot open the question's thread. */
  readonly onOpenThread: ((thread: NonNullable<WorkflowBeat["thread"]>) => void) | null;
  /** Under its step in the timeline, which already says that it asks. */
  readonly inline?: boolean;
  /** Held by the run: the card is made again under its step once the steps load. */
  readonly reason: QuestionReason | null;
  readonly onReason: (reason: QuestionReason) => void;
}) {
  const { question, reason, onReason: setReason } = props;
  const view = readWorkflowQuestion(question);
  const gt = useGT();
  const [busy, setBusy] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const choose = async ({ value: choice, requireReason }: WorkflowQuestionChoice) => {
    if (busy !== null) return;
    const given = reason?.text.trim() ?? "";
    if (requireReason && given === "") {
      setReason({ for: choice, text: reason?.text ?? "" });
      return;
    }
    setBusy(choice);
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(given === "" ? {} : { reason: given }),
      },
    });
    setBusy(null);
    reportFailure(gt`Could not send the answer`, result);
  };
  const thread = question.thread;
  return (
    <Card tone="input">
      {props.inline === true ? null : (
        <View className="flex-row items-center gap-2">
          <Text className="font-t3-medium text-xs text-warning-foreground">
            {gt({ context: "workflow run status: it waits on a person" })`Needs you`}
          </Text>
          <Text className="text-xs text-foreground-muted">
            <T>
              asked{" "}
              <Var>
                <RelativeTime timestamp={question.askedAt} />
              </Var>
            </T>
          </Text>
        </View>
      )}
      <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
      {view.body === null ? null : (
        <Text className="text-sm text-foreground-secondary">{plain(view.body)}</Text>
      )}
      {view.links.map((link) => (
        <Button
          key={`${link.label}:${link.url}`}
          tone="text"
          label={link.label}
          onPress={() => void tryOpenExternalUrl(link.url)}
        />
      ))}
      <View className="gap-2 pt-1">
        {view.choices.map((choice, index) => (
          <View key={choice.value} className="gap-1">
            <Button
              label={choice.value}
              tone={index === 0 ? "primary" : "secondary"}
              fullWidth
              disabled={!props.canAnswer || (busy !== null && busy !== choice.value)}
              loading={busy === choice.value}
              onPress={() => void choose(choice)}
            />
            {choice.description === null ? null : (
              <Text className="text-xs text-foreground-muted">{choice.description}</Text>
            )}
          </View>
        ))}
        {reason === null ? null : (
          <View className="gap-1">
            <TextInput
              autoFocus
              value={reason.text}
              editable={busy === null && props.canAnswer}
              accessibilityLabel={gt`Reason for ${{ title: view.title }}`}
              placeholder={gt`Why, in a sentence. It goes with whichever answer you pick.`}
              onChangeText={(text) => setReason({ for: reason.for, text })}
            />
            {reason.text.trim() !== "" ? null : (
              <Text className="text-xs text-foreground-muted">
                <T>
                  <Var>{reason.for}</Var> needs a reason.
                </T>
              </Text>
            )}
          </View>
        )}
        {thread === null || props.onOpenThread === null ? null : (
          <Button
            tone="text"
            label={gt`Ask the agent first`}
            onPress={() => props.onOpenThread?.(thread)}
          />
        )}
      </View>
      {props.canAnswer ? null : (
        <Text className="text-xs text-foreground-muted">
          <T>This connection can read runs but not answer them.</T>
        </Text>
      )}
    </Card>
  );
}

function RunBody(props: { readonly environmentId: EnvironmentId; readonly node: WorkflowRunNode }) {
  const { environmentId, node } = props;
  const { run } = node;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const sessionId = useEnvironmentSessionId(environmentId);
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const canOperate = useAtomValue(
    serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId),
  );
  const resume = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "workflow resume",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow cancel",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [reasons, setReasons] = useState<Readonly<Record<string, QuestionReason>>>({});
  // Steps already there when the run opens are simply shown; later ones arrive with a fade.
  const [openedAtMs] = useState(() => Date.now());
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const act = async (work: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    await work();
    acting.current = false;
    setBusy(false);
  };
  const target = { environmentId, input: { runId: run.runId } };
  const resumeRun = () =>
    act(async () => reportFailure(gt`Could not resume the run`, await resume(target)));
  const cancelRun = () =>
    act(
      () =>
        new Promise<void>((done) =>
          Dialog.alert(
            gt`Cancel this run?`,
            gt`Its agents stop and the run cannot be resumed.`,
            [
              { text: gt`Keep it`, style: "cancel", onPress: () => done() },
              {
                text: gt`Cancel run`,
                style: "destructive",
                onPress: () => {
                  void cancel(target).then((result) => {
                    reportFailure(gt`Could not cancel the run`, result);
                    done();
                  });
                },
              },
            ],
            { onDismiss: () => done() },
          ),
        ),
    );
  const openSubject = run.subject === undefined ? null : subjectOpener(run.subject);
  const threadOpener = useWorkflowThreadOpener(environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );
  const openStep = (step: string) =>
    navigation.dispatch(
      StackActions.push("WorkflowStep", { environmentId, runId: run.runId, step }),
    );

  const state = workflowRunState(node, m);
  const feed = detail.data === null ? null : workflowRunFeedOf(node, detail.data);
  const beats = (feed ?? []).flatMap((row) =>
    row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
  );
  const questionOf = (beat: WorkflowBeat) =>
    beat.kind === "ask" && beat.status === "running"
      ? (node.questions.find((question) => question.name === beat.name) ?? null)
      : null;
  const loose = node.questions.filter(
    (question) => !beats.some((beat) => questionOf(beat) === question),
  );
  const question = (asked: WorkflowQuestion, inline = false) => {
    // A step asked again is a new question, so what was typed for the last one does not follow.
    const reasonKey = `${asked.name}:${asked.askedAt}`;
    return (
      <QuestionCard
        inline={inline}
        key={`question:${asked.name}`}
        environmentId={environmentId}
        question={asked}
        canAnswer={canOperate}
        onOpenThread={asked.thread === null ? null : threadOpener(asked.thread)}
        reason={reasons[reasonKey] ?? null}
        onReason={(next) => setReasons((current) => ({ ...current, [reasonKey]: next }))}
      />
    );
  };
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
  const pause = (
    <Card tone="failed">
      <Text className="font-t3-medium text-sm text-danger-foreground">
        {gt({ context: "workflow run status" })`Paused`}
      </Text>
      <Text className="text-sm text-foreground">{run.detail ?? gt`A step failed.`}</Text>
      <Text className="text-xs text-foreground-muted">
        {run.retired
          ? gt`It cannot go on until its workflow version is registered again.`
          : run.resumesAt === null
            ? gt`It waits for you to resume it.`
            : gt`It tries again by itself, or resume it now.`}
      </Text>
      <Button
        label={gt`Resume now`}
        tone="primary"
        disabled={busy || !canOperate || run.retired}
        loading={busy}
        onPress={() => void resumeRun()}
      />
    </Card>
  );
  const ended = run.endedAt !== null;
  // A list sends a large result cut short; the run itself has all of it.
  const resultLines = workflowResultLines(detail.data?.run.result ?? run.result);
  // A result worth showing says more than the last answer it may only repeat.
  const lastAnswer = beats.findLast((beat) => beat.kind === "ask" && beat.status === "completed");
  const answered = lastAnswer === undefined ? null : workflowAnswer(lastAnswer.result);
  const resultSaysMore =
    resultLines.length > 0 &&
    !(resultLines.length === 1 && answered !== null && resultLines[0]?.value === answered.choice);

  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      // With the reason's keyboard up, a tap on a choice answers; it does not only put it away.
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-4 pt-3"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <View className="gap-1 px-1">
        <View className="flex-row items-start gap-3">
          <Text className="min-w-0 flex-1 font-t3-bold text-lg text-foreground">{run.title}</Text>
          <Text className={cn("font-t3-medium text-sm", WORKFLOW_TONE_CLASS[state.tone])}>
            {state.word}
          </Text>
        </View>
        <View className="flex-row items-center gap-2">
          <WorkflowChip name={run.workflow} />
          <Text className="text-xs text-foreground-muted">
            <T>
              <Var>{run.workflow}</Var> · started{" "}
              <Var>
                <RelativeTime timestamp={run.startedAt} />
              </Var>
            </T>
          </Text>
        </View>
        {run.subject === undefined ? null : (
          <Pressable
            accessibilityRole="link"
            disabled={openSubject === null}
            onPress={openSubject ?? undefined}
            className="flex-row items-center gap-1.5 self-start pt-1 active:opacity-60"
          >
            <Text
              className={cn(
                "text-sm",
                openSubject === null ? "text-foreground-secondary" : "text-primary",
              )}
              numberOfLines={1}
            >
              {workflowSubjectLine(run.subject)}
            </Text>
          </Pressable>
        )}
      </View>
      {run.workflow === PRD_DISCUSSION_WORKFLOW_NAME ? (
        <Card>
          <Text className="font-t3-medium text-sm text-foreground">{gt`PRD Discussion Room`}</Text>
          <Text className="text-xs text-foreground-secondary">
            {gt`View the single-column debate stream, filter issues, interject, or submit the gate verdict.`}
          </Text>
          <Button
            size="compact"
            tone="primary"
            label={gt`Open discussion room`}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("PrdDiscussionRoom", {
                  environmentId,
                  runId: run.runId,
                }),
              )
            }
          />
        </Card>
      ) : null}
      {run.workflow === CHIEF_STEWARD_WORKFLOW_NAME ? (
        <StewardControlCard
          environmentId={environmentId}
          run={run}
          stewardStatus={detail.data?.steward ?? null}
          onRefreshDetail={detail.refresh}
        />
      ) : null}
      {feed === null ? (
        <>
          <Text className="px-1 text-sm text-foreground-muted">
            {detail.error ?? gt`Loading the run's steps…`}
          </Text>
          {/* What waits on a person comes with the run, not its steps, so it stays answerable. */}
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
        </>
      ) : feed.length === 0 && run.status === "paused" && loose.length === 0 ? (
        // Paused before any step: the pause is all there is to say.
        pause
      ) : (
        <View className="gap-4">
          <WorkflowTimeline
            rows={feed}
            node={node}
            sessionId={sessionId}
            question={questionOf}
            loose={loose}
            renderQuestion={(asked) => question(asked, true)}
            pausedAt={pausedAt}
            pause={pause}
            onOpenStep={openStep}
            openedAtMs={openedAtMs}
          />
          {ended && run.status === "completed" && resultSaysMore ? (
            <View className="gap-2 border-t border-border pt-3">
              <Facts
                facts={resultLines.flatMap((line) =>
                  line.label === null ? [] : [{ label: line.label, value: line.value }],
                )}
              />
              {resultLines
                .filter((line) => line.label === null)
                .map((line) => (
                  <Text key={line.value} className="text-sm text-foreground">
                    {line.value}
                  </Text>
                ))}
            </View>
          ) : null}
        </View>
      )}
      {!ended && canOperate ? (
        <Button
          tone="text"
          label={gt`Cancel run`}
          disabled={busy}
          onPress={() => void cancelRun()}
        />
      ) : null}
    </ScreenScrollView>
  );
}

/** One run, read from top to bottom: what each agent said, the question it asks, how it ended. */
export function WorkflowRunRouteScreen({ route }: StaticScreenProps<WorkflowRunParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const { runId } = route.params;
  // A run the list leaves out is read on its own: the list holds only the newest runs.
  const lookUp = live.data !== null && !live.data.runs.some((run) => run.runId === runId);
  const unlisted = useEnvironmentQuery(
    lookUp ? serverEnvironment.workflowRun({ environmentId, input: { runId } }) : null,
  );
  const snapshot =
    live.data === null || (lookUp && unlisted.data === null && unlisted.error === null)
      ? null
      : withWorkflowRun(live.data, unlisted.data);
  const gt = useGT();
  const navigation = useNavigation();
  const groups =
    snapshot === null
      ? null
      : groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions);
  const node =
    groups === null
      ? undefined
      : allWorkflowRunNodes(groups).find((candidate) => candidate.run.runId === runId);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={node?.run.workflow ?? gt({ context: "noun, page title for one workflow run" })`Run`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {snapshot === null ? (
        <EmptyState
          variant="plain"
          title={live.error === null ? gt`Loading the run…` : gt`Could not load the run`}
          detail={live.error ?? gt`One moment.`}
        />
      ) : node === undefined ? (
        <EmptyState
          variant="plain"
          title={gt`This run is not in the list`}
          detail={unlisted.error ?? gt`It may be older than the runs this server still lists.`}
        />
      ) : (
        <RunBody key={node.run.runId} environmentId={environmentId} node={node} />
      )}
    </View>
  );
}
