import { useAtomValue } from "@effect/atom-react";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  readWorkflowQuestion,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, Var, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  encodePrdVerdictV1,
  parsePrdDiscussionRun,
  validatePrdVerdictV1,
  type VerdictDecision,
  type VerdictResolution,
  type VerdictValidationFailure,
} from "./prdDiscussion";
import { reportFailure } from "./WorkflowStepCard";

export type PrdDiscussionVerdictParams = {
  readonly environmentId: string;
  readonly runId: string;
};

interface IssueDraftState {
  readonly resolution: VerdictResolution;
  readonly adoptedSeat: string;
  readonly mergedNote: string;
}

function formatValidationFailure(
  failure: VerdictValidationFailure,
  gt: ReturnType<typeof useGT>,
): string {
  switch (failure.code) {
    case "missing_adopted_seat":
      return gt`Select a seat to adopt for #${failure.issueId ?? ""}.`;
    case "unknown_adopted_seat":
      return gt`Selected seat for #${failure.issueId ?? ""} is not in this discussion.`;
    case "missing_merged_note":
      return gt`Enter a merge note for #${failure.issueId ?? ""}.`;
    case "missing_open_issue":
      return gt`Issue #${failure.issueId ?? ""} still needs a decision.`;
    default:
      return gt`Complete every open issue decision before submitting.`;
  }
}

export function PrdDiscussionVerdictSheet({
  route,
}: StaticScreenProps<PrdDiscussionVerdictParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { runId } = route.params;

  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const canOperate = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "prd verdict answer",
    reportFailure: false,
  });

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

  const gateQuestion = parsed?.gateQuestion ?? null;
  const view = gateQuestion === null ? null : readWorkflowQuestion(gateQuestion);
  const openIssues = parsed?.stillOpenIssues ?? [];
  const seats = parsed?.debateSeats ?? [];
  const defaultSeatId = seats[0]?.seatId ?? "";

  const [drafts, setDrafts] = useState<Readonly<Record<string, IssueDraftState>>>({});
  const [selectedChoice, setSelectedChoice] = useState<string | null>(null);
  const [overallNote, setOverallNote] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const choices = view?.choices ?? [];
  const activeChoice =
    selectedChoice !== null && choices.some((c) => c.value === selectedChoice)
      ? selectedChoice
      : (choices[0]?.value ?? "approved");

  const draftFor = (issueId: string): IssueDraftState =>
    drafts[issueId] ?? {
      resolution: "adopt_seat",
      adoptedSeat: defaultSeatId,
      mergedNote: "",
    };

  const updateDraft = (issueId: string, patch: Partial<IssueDraftState>) => {
    setValidationError(null);
    setDrafts((current) => {
      const base = current[issueId] ?? {
        resolution: "adopt_seat",
        adoptedSeat: defaultSeatId,
        mergedNote: "",
      };
      return {
        ...current,
        [issueId]: { ...base, ...patch },
      };
    });
  };

  const submit = async (choiceOverride?: string) => {
    if (gateQuestion === null || busy || !canOperate) return;
    const choice = choiceOverride ?? activeChoice;
    const trimmedNote = overallNote.trim();
    const isApprovalChoice = choice === "approved" || choice === choices[0]?.value;

    let reasonToSend: string | undefined = trimmedNote === "" ? undefined : trimmedNote;

    if (
      isApprovalChoice &&
      openIssues.length > 0 &&
      choice !== "debate_more" &&
      choice !== "rejected"
    ) {
      const decisions: Array<VerdictDecision> = openIssues.map((issue) => {
        const draft = draftFor(issue.id);
        if (draft.resolution === "adopt_seat") {
          return {
            issueId: issue.id,
            resolution: "adopt_seat",
            adoptedSeat: draft.adoptedSeat,
          };
        }
        if (draft.resolution === "merge") {
          return {
            issueId: issue.id,
            resolution: "merge",
            mergedNote: draft.mergedNote.trim(),
          };
        }
        return {
          issueId: issue.id,
          resolution: "defer",
        };
      });

      const verdict = {
        decisions,
        ...(trimmedNote === "" ? {} : { note: trimmedNote }),
      };
      const validSeatIds = seats.map((s) => s.seatId);
      const requiredIssueIds = openIssues.map((i) => i.id);
      const failure = validatePrdVerdictV1(verdict, {
        validSeatIds,
        requiredIssueIds,
      });
      if (failure !== null) {
        setValidationError(formatValidationFailure(failure, gt));
        return;
      }
      reasonToSend = encodePrdVerdictV1(verdict, {
        validSeatIds,
        requiredIssueIds,
      });
    }

    setValidationError(null);
    setBusy(true);
    const result = await answer({
      environmentId,
      input: {
        runId: gateQuestion.runId,
        name: gateQuestion.name,
        choice,
        ...(reasonToSend === undefined ? {} : { reason: reasonToSend }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not submit verdict`, result);
      return;
    }
    navigation.goBack();
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`Verdict Gate`}
        subtitle={gateQuestion ? gateQuestion.name : undefined}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
        >
          {parsed === null ? (
            <Text className="py-6 text-center text-sm text-foreground-muted">
              {detail.error ?? live.error ?? gt`Loading verdict state…`}
            </Text>
          ) : gateQuestion === null || view === null ? (
            <View className="gap-3">
              <View className="gap-1.5 rounded-2xl border border-border bg-card p-4">
                <Text className="font-t3-medium text-base text-foreground">
                  {gt`No active decision gate`}
                </Text>
                <Text className="text-sm text-foreground-secondary">
                  {parsed.run.endedAt !== null
                    ? gt`This discussion run has finished.`
                    : gt`Models are still debating or preparing the next gate.`}
                </Text>
              </View>

              {parsed.recordedVerdict !== null ? (
                <View className="gap-2 rounded-2xl border border-border bg-card p-4">
                  <Text className="font-t3-medium text-sm text-foreground">
                    {gt`Recorded verdict`}
                  </Text>
                  {parsed.recordedVerdict.note ? (
                    <Text className="text-xs text-foreground-secondary">
                      {parsed.recordedVerdict.note}
                    </Text>
                  ) : null}
                  {parsed.recordedVerdict.decisions.map((decision) => (
                    <View
                      key={decision.issueId}
                      className="gap-1 rounded-xl border border-border-subtle bg-subtle px-3 py-2"
                    >
                      <Text className="font-t3-medium text-xs text-foreground">
                        #{decision.issueId} ·{" "}
                        {decision.resolution === "adopt_seat"
                          ? gt`Adopt ${decision.adoptedSeat ?? ""}`
                          : decision.resolution === "merge"
                            ? gt`Merge`
                            : gt`Defer`}
                      </Text>
                      {decision.mergedNote ? (
                        <Text className="text-xs text-foreground-secondary">
                          {decision.mergedNote}
                        </Text>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          ) : (
            <>
              <View className="gap-1.5 rounded-2xl border border-warning-border bg-warning p-4">
                <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
                {parsed.gateData !== null ? (
                  <Text className="text-xs text-foreground-secondary">
                    <T>
                      Round <Var>{parsed.gateData.roundsRun}</Var> · Consensus{" "}
                      <Var>{parsed.gateData.consensusCount}</Var> · Open{" "}
                      <Var>{parsed.gateData.stillOpenCount}</Var> · Extra rounds left{" "}
                      <Var>{parsed.gateData.remainingExtraRounds}</Var>
                    </T>
                  </Text>
                ) : null}
              </View>

              <View className="gap-2">
                <Text className="font-t3-medium text-xs text-foreground-muted">
                  {gt`Gate decision`}
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  {choices.map((choice) => (
                    <Chip
                      key={choice.value}
                      label={choice.value}
                      selected={activeChoice === choice.value}
                      disabled={busy}
                      onPress={() => {
                        setValidationError(null);
                        setSelectedChoice(choice.value);
                      }}
                    />
                  ))}
                </View>
              </View>

              {activeChoice !== "debate_more" &&
              activeChoice !== "rejected" &&
              openIssues.length > 0 ? (
                <View className="gap-3">
                  <Text className="font-t3-medium text-xs text-foreground-muted">
                    <T>
                      Per-issue resolutions (<Var>{openIssues.length}</Var>)
                    </T>
                  </Text>
                  {openIssues.map((issue) => {
                    const draft = draftFor(issue.id);
                    return (
                      <View
                        key={issue.id}
                        className="gap-2.5 rounded-2xl border border-border bg-card p-3.5"
                      >
                        <Text className="font-t3-medium text-sm text-foreground">
                          #{issue.id} {issue.title}
                        </Text>
                        <View className="flex-row flex-wrap gap-1.5">
                          <Chip
                            size="small"
                            label={gt`Adopt seat`}
                            selected={draft.resolution === "adopt_seat"}
                            onPress={() => updateDraft(issue.id, { resolution: "adopt_seat" })}
                          />
                          <Chip
                            size="small"
                            label={gt`Merge`}
                            selected={draft.resolution === "merge"}
                            onPress={() => updateDraft(issue.id, { resolution: "merge" })}
                          />
                          <Chip
                            size="small"
                            label={gt`Defer`}
                            selected={draft.resolution === "defer"}
                            onPress={() => updateDraft(issue.id, { resolution: "defer" })}
                          />
                        </View>

                        {draft.resolution === "adopt_seat" ? (
                          <View className="flex-row flex-wrap gap-1.5">
                            {seats.map((seat) => {
                              const picked = draft.adoptedSeat === seat.seatId;
                              return (
                                <Pressable
                                  key={seat.seatId}
                                  accessibilityRole="button"
                                  accessibilityState={{ selected: picked }}
                                  onPress={() =>
                                    updateDraft(issue.id, { adoptedSeat: seat.seatId })
                                  }
                                  className={cn(
                                    "rounded-xl border px-2.5 py-1.5",
                                    picked
                                      ? "border-primary bg-primary/15"
                                      : "border-border bg-subtle",
                                  )}
                                >
                                  <Text
                                    className={cn(
                                      "text-xs",
                                      picked
                                        ? "font-t3-medium text-primary"
                                        : "text-foreground-secondary",
                                    )}
                                  >
                                    {seat.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : null}

                        {draft.resolution === "merge" ? (
                          <TextInput
                            value={draft.mergedNote}
                            editable={!busy && canOperate}
                            multiline
                            accessibilityLabel={gt`Merge note for #${issue.id}`}
                            placeholder={gt`Write the synthesized decision for #${issue.id}…`}
                            placeholderTextColorClassName="accent-foreground-muted"
                            onChangeText={(text) => updateDraft(issue.id, { mergedNote: text })}
                            className="min-h-16 rounded-xl border border-input bg-background px-3 py-2 text-sm text-foreground"
                          />
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}

              <View className="gap-1.5">
                <Text className="font-t3-medium text-xs text-foreground-muted">
                  {gt`Overall note (optional)`}
                </Text>
                <TextInput
                  value={overallNote}
                  editable={!busy && canOperate}
                  multiline
                  accessibilityLabel={gt`Overall verdict note`}
                  placeholder={gt`Add a summary note or guidance for the next step…`}
                  placeholderTextColorClassName="accent-foreground-muted"
                  onChangeText={(text) => {
                    setValidationError(null);
                    setOverallNote(text);
                  }}
                  className="min-h-16 rounded-xl border border-input bg-card px-3 py-2 text-sm text-foreground"
                />
              </View>

              {validationError !== null ? (
                <Text className="text-xs text-danger-foreground">{validationError}</Text>
              ) : null}

              {!canOperate ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`This connection can read runs but not answer them.`}
                </Text>
              ) : null}

              <Button
                tone="primary"
                fullWidth
                disabled={!canOperate || busy}
                loading={busy}
                label={
                  activeChoice === "debate_more"
                    ? gt`Request another round`
                    : activeChoice === "rejected"
                      ? gt`Reject proposal`
                      : gt`Submit verdict`
                }
                onPress={() => void submit()}
              />
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
