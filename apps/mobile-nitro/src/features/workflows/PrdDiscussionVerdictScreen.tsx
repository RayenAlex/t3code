import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  readWorkflowQuestion,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  encodePrdVerdictV1,
  parsePrdDiscussionRun,
  validatePrdVerdictV1,
  type VerdictDecision,
  type VerdictResolution,
  type VerdictValidationFailure,
} from "./prdDiscussion.ts";
import { reportFailure, workflowQueryError } from "./WorkflowStepCard.tsx";

interface IssueDraftState {
  readonly resolution: VerdictResolution;
  readonly adoptedSeat: string;
  readonly mergedNote: string;
}

function formatValidationFailure(
  failure: VerdictValidationFailure,
  resolve: MessageResolver,
): string {
  switch (failure.code) {
    case "missing_adopted_seat":
      return resolve(msg`Select a seat to adopt for #${{ issueId: failure.issueId ?? "" }}.`);
    case "unknown_adopted_seat":
      return resolve(
        msg`Selected seat for #${{ issueId: failure.issueId ?? "" }} is not in this discussion.`,
      );
    case "missing_merged_note":
      return resolve(msg`Enter a merge note for #${{ issueId: failure.issueId ?? "" }}.`);
    case "missing_open_issue":
      return resolve(msg`Issue #${{ issueId: failure.issueId ?? "" }} still needs a decision.`);
    default:
      return resolve(msg("Complete every open issue decision before submitting."));
  }
}

function PillOption(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      layout={{
        minHeight: 32,
        paddingLeft: 12,
        paddingRight: 12,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: props.selected ? themeColorWithAlpha(theme.primary, 0.14) : theme.subtle,
        borderColor: props.selected ? theme.primary : theme.border,
        cornerRadius: 12,
      }}
    >
      <Text
        fontSize={12}
        fontWeight={props.selected ? "semibold" : "medium"}
        color={props.selected ? theme.primary : theme.secondary}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function PrdDiscussionVerdictScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PrdDiscussionVerdict"];
  const { environmentId, runId } = params;

  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const canOperate = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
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

  const submit = async () => {
    if (gateQuestion === null || busy || !canOperate) return;
    const trimmedNote = overallNote.trim();
    const isApprovalChoice = activeChoice === "approved" || activeChoice === choices[0]?.value;

    let reasonToSend: string | undefined = trimmedNote === "" ? undefined : trimmedNote;

    if (
      isApprovalChoice &&
      openIssues.length > 0 &&
      activeChoice !== "debate_more" &&
      activeChoice !== "rejected"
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
        setValidationError(formatValidationFailure(failure, m));
        return;
      }
      reasonToSend = encodePrdVerdictV1(verdict, {
        validSeatIds,
        requiredIssueIds,
      });
    }

    setValidationError(null);
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerWorkflowQuestion,
      {
        environmentId,
        input: {
          runId: gateQuestion.runId,
          name: gateQuestion.name,
          choice: activeChoice,
          ...(reasonToSend === undefined ? {} : { reason: reasonToSend }),
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") {
      reportFailure(mNow(msg("Could not submit verdict")), result);
      return;
    }
    navigation.goBack();
  };

  const error =
    detailResult._tag === "Failure"
      ? workflowQueryError(detailResult.cause, m)
      : liveResult._tag === "Failure"
        ? workflowQueryError(liveResult.cause, m)
        : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage gap={14} paddingTop={12} paddingBottom={32} paddingHorizontal={16}>
        {parsed === null ? (
          <Text
            key="loading"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24, paddingBottom: 24 }}
          >
            {error ?? m(msg("Loading verdict state…"))}
          </Text>
        ) : gateQuestion === null || view === null ? (
          <View key="no-gate" layout={{ gap: 12 }}>
            <View
              layout={{ gap: 6, padding: 16, borderWidth: 1 }}
              style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
            >
              <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
                {m(msg("No active decision gate"))}
              </Text>
              <Text fontSize={14} color={theme.secondary}>
                {parsed.run.endedAt !== null
                  ? m(msg("This discussion run has finished."))
                  : m(msg("Models are still debating or preparing the next gate."))}
              </Text>
            </View>

            {parsed.recordedVerdict !== null ? (
              <View
                layout={{ gap: 8, padding: 16, borderWidth: 1 }}
                style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
              >
                <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                  {m(msg("Recorded verdict"))}
                </Text>
                {parsed.recordedVerdict.note ? (
                  <Text fontSize={13} color={theme.secondary}>
                    {parsed.recordedVerdict.note}
                  </Text>
                ) : null}
                {parsed.recordedVerdict.decisions.map((decision) => (
                  <View
                    key={decision.issueId}
                    layout={{
                      gap: 4,
                      paddingLeft: 12,
                      paddingRight: 12,
                      paddingTop: 8,
                      paddingBottom: 8,
                      borderWidth: 1,
                    }}
                    style={{
                      background: theme.subtle,
                      borderColor: theme.borderSubtle,
                      cornerRadius: 12,
                    }}
                  >
                    <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                      #{decision.issueId} ·{" "}
                      {decision.resolution === "adopt_seat"
                        ? m(msg`Adopt ${{ seat: decision.adoptedSeat ?? "" }}`)
                        : decision.resolution === "merge"
                          ? m(msg("Merge"))
                          : m(msg("Defer"))}
                    </Text>
                    {decision.mergedNote ? (
                      <Text fontSize={12} color={theme.secondary}>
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
            <View
              key="gate-header"
              layout={{ gap: 6, padding: 16, borderWidth: 1 }}
              style={{
                background: theme.warningBackground,
                borderColor: theme.warningBorder,
                cornerRadius: 16,
              }}
            >
              <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
                {view.title}
              </Text>
              {parsed.gateData !== null ? (
                <Text fontSize={12} color={theme.secondary}>
                  {m(
                    msg`Round ${{ round: parsed.gateData.roundsRun }} · Consensus ${{ consensus: parsed.gateData.consensusCount }} · Open ${{ open: parsed.gateData.stillOpenCount }} · Extra rounds left ${{ left: parsed.gateData.remainingExtraRounds }}`,
                  )}
                </Text>
              ) : null}
            </View>

            <View key="choices" layout={{ gap: 8 }}>
              <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                {m(msg("Gate decision"))}
              </Text>
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {choices.map((choice) => (
                  <PillOption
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
              <View key="per-issue" layout={{ gap: 10 }}>
                <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                  {m(msg`Per-issue resolutions (${{ count: openIssues.length }})`)}
                </Text>
                {openIssues.map((issue) => {
                  const draft = draftFor(issue.id);
                  return (
                    <View
                      key={issue.id}
                      layout={{ gap: 10, padding: 14, borderWidth: 1 }}
                      style={{
                        background: theme.card,
                        borderColor: theme.border,
                        cornerRadius: 16,
                      }}
                    >
                      <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                        #{issue.id} {issue.title}
                      </Text>

                      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        <PillOption
                          label={m(msg("Adopt seat"))}
                          selected={draft.resolution === "adopt_seat"}
                          onPress={() => updateDraft(issue.id, { resolution: "adopt_seat" })}
                        />
                        <PillOption
                          label={m(msg("Merge"))}
                          selected={draft.resolution === "merge"}
                          onPress={() => updateDraft(issue.id, { resolution: "merge" })}
                        />
                        <PillOption
                          label={m(msg("Defer"))}
                          selected={draft.resolution === "defer"}
                          onPress={() => updateDraft(issue.id, { resolution: "defer" })}
                        />
                      </View>

                      {draft.resolution === "adopt_seat" ? (
                        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          {seats.map((seat) => (
                            <PillOption
                              key={seat.seatId}
                              label={seat.label}
                              selected={draft.adoptedSeat === seat.seatId}
                              onPress={() => updateDraft(issue.id, { adoptedSeat: seat.seatId })}
                            />
                          ))}
                        </View>
                      ) : null}

                      {draft.resolution === "merge" ? (
                        <View
                          layout={{
                            paddingLeft: 12,
                            paddingRight: 12,
                            paddingTop: 8,
                            paddingBottom: 8,
                            borderWidth: 1,
                          }}
                          style={{
                            background: theme.inputBackground,
                            borderColor: theme.inputBorder,
                            cornerRadius: 12,
                          }}
                        >
                          <TextInput
                            multiline
                            defaultValue={draft.mergedNote}
                            placeholder={m(
                              msg`Write the synthesized decision for #${{ id: issue.id }}…`,
                            )}
                            onTextChanged={(change) =>
                              updateDraft(issue.id, { mergedNote: change.text })
                            }
                            layout={{ minHeight: 56 }}
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            <View key="overall-note" layout={{ gap: 6 }}>
              <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                {m(msg("Overall note (optional)"))}
              </Text>
              <View
                layout={{
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 8,
                  paddingBottom: 8,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.inputBackground,
                  borderColor: theme.inputBorder,
                  cornerRadius: 12,
                }}
              >
                <TextInput
                  multiline
                  defaultValue={overallNote}
                  placeholder={m(msg("Add a summary note or guidance for the next step…"))}
                  onTextChanged={(change) => {
                    setValidationError(null);
                    setOverallNote(change.text);
                  }}
                  layout={{ minHeight: 56 }}
                />
              </View>
            </View>

            {validationError !== null ? (
              <Text key="error" fontSize={12} color={theme.danger}>
                {validationError}
              </Text>
            ) : null}

            {!canOperate ? (
              <Text key="readonly" fontSize={12} color={theme.muted}>
                {m(msg("This connection can read runs but not answer them."))}
              </Text>
            ) : null}

            <Button
              key="submit"
              tone="primary"
              fullWidth
              disabled={!canOperate || busy}
              label={
                activeChoice === "debate_more"
                  ? m(msg("Request another round"))
                  : activeChoice === "rejected"
                    ? m(msg("Reject proposal"))
                    : m(msg("Submit verdict"))
              }
              onPress={() => void submit()}
            />
          </>
        )}
      </ScrollPage>
    </View>
  );
}
