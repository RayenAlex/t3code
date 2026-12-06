import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Layers,
  Lock,
  PencilRuler,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import { useRef, useState } from "react";

import { PullRequestGlyph } from "../../../components/pullRequest/pullRequestIcons";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { useThreadVisibleTurnItems } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { collectPrototypeGroups, type PrototypeGroup } from "../../core/prototypes";
import { PrototypeStudio } from "../../prototype/PrototypeStudio";
import { usePrototypeStore } from "../../prototype/prototypeStore";
import { MascotAvatar } from "../avatars/MascotAvatar";
import { usePrdDiscussionRun, type DiscussionParticipant } from "../hooks/usePrdDiscussionRun";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import { getBuiltInRole } from "../roles/builtInRoles";
import { ModelSpec } from "../schemas";
import {
  parseExecutionBoardState,
  type ActiveExecutionGate,
  type AtomicMergeMethod,
  type ContractViewPayload,
  type DispatchReceipt,
  type DispatchRoundEntry,
  type ExecutionBoardState,
  type IntegrationTestViewPayload,
  type IntegrationViewPayload,
  type PrReviewViewPayload,
  type PrStatusViewPayload,
  type RecoverQuestionData,
  type ReleaseLaunchState,
  type ReleaseReport,
  type ResolvedDesignState,
} from "./executionSchemas";

export interface ThreadOpenTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface RunMergeActionInput {
  readonly prUrl: string;
  readonly expectedHeadSha: string;
  readonly mergeMethod: AtomicMergeMethod;
}

export interface ExecutionBoardViewProps {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly openQuestions?: ReadonlyArray<WorkflowQuestion>;
  readonly active?: boolean;
  readonly onOpenThread?: (target: ThreadOpenTarget) => void;
  readonly onRunMergeAction?: (input: RunMergeActionInput) => Promise<void> | void;
}

function shortSha(sha: string | null | undefined): string {
  if (!sha) return "-";
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function resolveDesignPrototypeGroup(
  groups: ReadonlyArray<PrototypeGroup>,
  htmlRenderItemIds: ReadonlyArray<string>,
  prototypeTopic: string | null,
): PrototypeGroup | null {
  if (groups.length === 0) return null;
  if (htmlRenderItemIds.length > 0) {
    const idSet = new Set(htmlRenderItemIds);
    const byItem = groups.find((group) => group.variants.some((variant) => idSet.has(variant.id)));
    if (byItem !== undefined) return byItem;
  }
  if (prototypeTopic !== null && prototypeTopic.trim() !== "") {
    const normalized = prototypeTopic.trim().toLowerCase();
    const byTopic = groups.find((group) => group.topic.trim().toLowerCase() === normalized);
    if (byTopic !== undefined) return byTopic;
  }
  return groups[0] ?? null;
}

const decodeModelSpec = Schema.decodeUnknownOption(ModelSpec);

function normalizeRecoveryModelSpec(raw: unknown): ModelSpec | undefined {
  const decoded = decodeModelSpec(raw);
  if (Option.isNone(decoded)) return undefined;
  const instanceId = decoded.value.instanceId.trim();
  const model = decoded.value.model.trim();
  if (instanceId === "" || model === "") return undefined;
  const options = decoded.value.options
    ?.map((entry) => ({
      id: entry.id.trim(),
      value: typeof entry.value === "string" ? entry.value.trim() : entry.value,
    }))
    .filter((entry) => entry.id !== "" && (typeof entry.value === "boolean" || entry.value !== ""));
  return {
    instanceId,
    model,
    ...(options && options.length > 0 ? { options } : {}),
  };
}

function formatRecoveryFailureDetail(detail: string, gt: ReturnType<typeof useGT>): string {
  const trimmed = detail.trim();
  if (trimmed === "interrupted") return gt`interrupted`;
  if (trimmed === "timed out") return gt`timed out`;
  const timeoutAndRunningMatch =
    /^it was not done after (.+?): its turn ended without its result, and the agent may still be at work on its thread$/u.exec(
      trimmed,
    );
  if (timeoutAndRunningMatch !== null) {
    const duration = timeoutAndRunningMatch[1]!;
    return gt`did not finish within ${duration}; its turn ended without a result and the agent may still be running`;
  }
  const timeoutMatch = /^it was not done after (.+)$/u.exec(trimmed);
  if (timeoutMatch !== null) {
    const duration = timeoutMatch[1]!;
    return gt`did not finish within ${duration}`;
  }
  return trimmed;
}

function formatRecoveryFailureReason(reason: string, gt: ReturnType<typeof useGT>): string {
  let core = reason.trim();
  if (core === "") return core;

  let stopFailedSuffix = "";
  const stopFailedMarker = "; its turn could not be stopped";
  if (core.endsWith(stopFailedMarker)) {
    core = core.slice(0, -stopFailedMarker.length).trimEnd();
    stopFailedSuffix = gt`; the running turn could not be stopped`;
  }

  let askAgainSuffix = "";
  const askAgainMarker = ", and it could not be asked again: ";
  const askAgainIndex = core.indexOf(askAgainMarker);
  if (askAgainIndex !== -1) {
    const tail = core.slice(askAgainIndex + askAgainMarker.length).trim();
    core = core.slice(0, askAgainIndex).trimEnd();
    const localizedTail = formatRecoveryFailureDetail(tail, gt);
    askAgainSuffix = gt`; follow-up request also failed: ${localizedTail}`;
  }

  let formattedCore = core;
  const stoppedPrefix = "the agent's turn was stopped: ";
  const cutShortPrefix = "the agent's turn was cut short: ";
  const startFailedPrefix = "the agent could not be started: ";
  const resultMismatchPrefix = "the agent's result did not fit: ";
  const noResultExact = "the agent did not return a result: its turn ended with none accepted";

  if (core.startsWith(stoppedPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(stoppedPrefix.length), gt);
    formattedCore = gt`Agent turn stopped: ${detail}`;
  } else if (core.startsWith(cutShortPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(cutShortPrefix.length), gt);
    formattedCore = gt`Agent turn cut short: ${detail}`;
  } else if (core.startsWith(startFailedPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(startFailedPrefix.length), gt);
    formattedCore = gt`Could not start agent: ${detail}`;
  } else if (core.startsWith(resultMismatchPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(resultMismatchPrefix.length), gt);
    formattedCore = gt`Agent output did not match the expected format: ${detail}`;
  } else if (core === noResultExact) {
    formattedCore = gt`Agent finished without submitting an accepted result.`;
  }

  return `${formattedCore}${askAgainSuffix}${stopFailedSuffix}`;
}

async function invokeMergeAction(
  handler: (input: RunMergeActionInput) => Promise<void> | void,
  input: RunMergeActionInput,
): Promise<string | null> {
  try {
    await handler(input);
    return null;
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
}

function formatAnswerFailure(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem !== "") return problem;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(failure);
}

function releaseStateBadgeVariant(
  launchState: ReleaseLaunchState,
): "success" | "warning" | "error" | "secondary" {
  switch (launchState) {
    case "launched_verified":
      return "success";
    case "launched_mismatch":
      return "error";
    case "unknown":
    case "launched_unverified":
      return "warning";
    case "not_launched":
      return "secondary";
  }
}

function releaseStateLabel(launchState: ReleaseLaunchState, gt: ReturnType<typeof useGT>): string {
  switch (launchState) {
    case "not_launched":
      return gt`Not launched (blocked before launch)`;
    case "unknown":
      return gt`Unknown (reconciliation required)`;
    case "launched_mismatch":
      return gt`Launched mismatch (manual check required)`;
    case "launched_unverified":
      return gt`Launched unverified`;
    case "launched_verified":
      return gt`Launched and verified`;
  }
}

type RailNodeState = "done" | "active" | "blocked" | "todo";

function StageRail({ state }: { readonly state: ExecutionBoardState }) {
  const designState: RailNodeState =
    state.design !== null
      ? state.activeGate?.kind === "design-gate"
        ? "active"
        : "done"
      : state.activeGate?.kind === "design-gate"
        ? "active"
        : "todo";
  const contractState: RailNodeState = state.contract !== null ? "done" : "todo";
  const dispatchState: RailNodeState = state.dispatchRounds.length > 0 ? "done" : "todo";
  const integrateState: RailNodeState =
    state.activeGate?.kind === "integrate-conflict" || state.activeGate?.kind === "test-exhausted"
      ? "blocked"
      : state.latestTest?.receipt.allPassed
        ? "done"
        : state.latestIntegration !== null
          ? "active"
          : "todo";
  const prState: RailNodeState =
    state.releaseReport !== null
      ? "done"
      : state.activeGate?.kind === "pr-checks-blocked"
        ? "blocked"
        : state.activeGate?.kind === "merge-confirm" ||
            state.activeGate?.kind === "merge-wait-timeout" ||
            state.waitingForMerge ||
            state.prStatus !== null ||
            state.prReviewRounds.length > 0
          ? "active"
          : "todo";
  const releaseState: RailNodeState =
    state.releaseReport === null
      ? state.activeGate?.kind === "release-verify" ||
        state.activeGate?.kind === "release-reconcile"
        ? "blocked"
        : "todo"
      : state.releaseReport.launchState === "launched_verified"
        ? "done"
        : "blocked";

  const nodes: ReadonlyArray<{
    readonly id: string;
    readonly state: RailNodeState;
    readonly label: React.ReactNode;
  }> = [
    { id: "design", state: designState, label: <T>Design</T> },
    { id: "contract", state: contractState, label: <T>Contract & Smoke</T> },
    { id: "dispatch", state: dispatchState, label: <T>Dispatch</T> },
    { id: "integrate", state: integrateState, label: <T>Integrate & Test</T> },
    { id: "pr", state: prState, label: <T>PR Review & Merge</T> },
    { id: "release", state: releaseState, label: <T>Release</T> },
  ];

  return (
    <div
      data-prd-execution-rail=""
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-4 py-3"
    >
      {nodes.map((node, index) => (
        <div key={node.id} className="flex items-center gap-2">
          <div
            data-prd-rail-node={node.id}
            data-prd-rail-state={node.state}
            className="flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 text-xs font-medium"
          >
            {node.state === "done" ? (
              <CheckCircle2 className="size-3.5 text-success" />
            ) : node.state === "blocked" ? (
              <AlertTriangle className="size-3.5 text-destructive" />
            ) : node.state === "active" ? (
              <RefreshCw className="size-3.5 text-info" />
            ) : (
              <span className="size-2 rounded-full bg-muted-foreground/40" />
            )}
            <span>{node.label}</span>
          </div>
          {index < nodes.length - 1 && <span className="text-xs text-muted-foreground">→</span>}
        </div>
      ))}
    </div>
  );
}

function RecoveryGatePanel({
  environmentId,
  data,
  questionName,
  disabled,
  busy,
  onAnswer,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly data: RecoverQuestionData | null;
  readonly questionName: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onAnswer: (choice: string, reason?: string) => Promise<void>;
  readonly onOpenThread: (threadId: string | null, envId?: string | null) => void;
}) {
  const gt = useGT();
  const [trackedKey, setTrackedKey] = useState(questionName);
  const [selectedModel, setSelectedModel] = useState<ModelSpec | undefined>(() =>
    normalizeRecoveryModelSpec(data?.currentModel),
  );
  const [localError, setLocalError] = useState<string | null>(null);

  if (trackedKey !== questionName) {
    setTrackedKey(questionName);
    setSelectedModel(normalizeRecoveryModelSpec(data?.currentModel));
    setLocalError(null);
  }

  const pickerEnvironmentId =
    data?.failedEnvironment !== null &&
    data?.failedEnvironment !== undefined &&
    data.failedEnvironment.trim() !== ""
      ? EnvironmentId.make(data.failedEnvironment)
      : environmentId;

  const handleSwitchModel = async () => {
    const normalized = normalizeRecoveryModelSpec(selectedModel);
    if (normalized === undefined) {
      setLocalError(gt`Select a replacement model before switching.`);
      return;
    }
    setLocalError(null);
    await onAnswer("switch_model", JSON.stringify(normalized));
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {data !== null && (
          <>
            <Badge size="sm" variant="outline">
              <code>{data.failedStep}</code>
            </Badge>
            <Badge size="sm" variant="secondary">
              {data.stage}
            </Badge>
            {data.seatId !== null && (
              <Badge size="sm" variant="info">
                {data.seatId}
              </Badge>
            )}
          </>
        )}
      </div>

      {data !== null && (
        <div
          data-prd-recover-failure=""
          className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive"
        >
          <p className="font-medium">{formatRecoveryFailureReason(data.failureReason, gt)}</p>
          {data.previousParseError !== undefined && (
            <p className="mt-1 font-mono">{data.previousParseError}</p>
          )}
        </div>
      )}

      {localError !== null && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          {localError}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-background p-3">
          <div>
            <p className="text-xs font-semibold">
              <T>1. Retry same model</T>
            </p>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              <T>Re-run the failed step with the current slot model.</T>
            </p>
          </div>
          <Button
            size="xs"
            variant="outline"
            data-prd-recover-choice="retry_same"
            disabled={disabled || busy}
            onClick={() => void onAnswer("retry_same")}
          >
            <RotateCcw className="size-3.5" />
            <T>Retry same model</T>
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-background p-3">
          <div className="flex flex-col gap-2">
            <div>
              <p className="text-xs font-semibold">
                <T>2. Switch slot model</T>
              </p>
              <p className="mt-0.5 text-2xs text-muted-foreground">
                <T>Pick a different model or reasoning effort and re-run this step.</T>
              </p>
            </div>
            <div data-prd-recover-model-picker="">
              <SeatModelPicker
                environmentId={pickerEnvironmentId}
                value={selectedModel}
                onChange={(next) => {
                  setSelectedModel(next);
                  if (localError !== null) setLocalError(null);
                }}
                disabled={disabled || busy}
                size="sm"
                className="w-full"
                placeholder={gt`Choose a replacement model`}
                ariaLabel={gt`Replacement slot model`}
              />
            </div>
          </div>
          <Button
            size="xs"
            variant="outline"
            data-prd-recover-choice="switch_model"
            disabled={disabled || busy || selectedModel === undefined}
            onClick={() => void handleSwitchModel()}
          >
            <RefreshCw className="size-3.5" />
            <T>Switch model and retry</T>
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-background p-3">
          <div>
            <p className="text-xs font-semibold">
              <T>3. Human takeover</T>
            </p>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              <T>Open the agent thread, fix manually, then continue.</T>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {data?.failedThreadId !== null && data?.failedThreadId !== undefined && (
              <Button
                size="xs"
                variant="outline"
                data-prd-recover-open-thread={data.failedThreadId}
                onClick={() => onOpenThread(data.failedThreadId, data.failedEnvironment)}
              >
                <ArrowUpRight className="size-3.5" />
                <T>Open thread</T>
              </Button>
            )}
            <Button
              size="xs"
              variant="default"
              data-prd-recover-choice="human_takeover"
              disabled={disabled || busy}
              onClick={() => void onAnswer("human_takeover")}
            >
              <T>Continue after takeover</T>
            </Button>
          </div>
        </div>

        <div className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-background p-3">
          <div>
            <p className="text-xs font-semibold">
              <T>4. Skip or rollback</T>
            </p>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              <T>Skip optional step or roll back to the previous stage.</T>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {(data === null || data.canSkip) && (
              <Button
                size="xs"
                variant="ghost"
                data-prd-recover-choice="skip"
                disabled={disabled || busy}
                onClick={() => void onAnswer("skip_or_rollback", "skip")}
              >
                <T>Skip step</T>
              </Button>
            )}
            {data?.canRollback && (
              <Button
                size="xs"
                variant="destructive-outline"
                data-prd-recover-choice="rollback"
                disabled={disabled || busy}
                onClick={() => void onAnswer("skip_or_rollback", "rollback")}
              >
                <T>Rollback stage</T>
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ActiveGateSection({
  environmentId,
  gate,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly gate: ActiveExecutionGate;
  readonly onOpenThread: (threadId: string | null, envId?: string | null) => void;
}) {
  const gt = useGT();
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "prd-discussion execution gate",
    reportFailure: false,
  });

  const questionKey = `${gate.question.runId}:${gate.question.name}`;
  const [trackedKey, setTrackedKey] = useState(questionKey);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [submittedChoice, setSubmittedChoice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  if (trackedKey !== questionKey) {
    setTrackedKey(questionKey);
    setNote("");
    setBusy(false);
    setSubmittedChoice(null);
    setError(null);
  }

  const submitAnswer = async (choice: string, reasonOverride?: string) => {
    if (submittingRef.current || busy || !canAnswer || submittedChoice !== null) return;
    submittingRef.current = true;
    setBusy(true);
    setError(null);

    const trimmedReason = (reasonOverride ?? note).trim();
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: gate.question.runId,
        name: gate.question.name,
        choice,
        ...(trimmedReason === "" ? {} : { reason: trimmedReason }),
      },
    });

    submittingRef.current = false;
    setBusy(false);

    if (result._tag === "Failure") {
      setError(formatAnswerFailure(result));
      return;
    }

    setSubmittedChoice(choice);
  };

  const title =
    typeof gate.question.request === "object" &&
    gate.question.request !== null &&
    typeof (gate.question.request as { readonly title?: unknown }).title === "string"
      ? (gate.question.request as { readonly title: string }).title
      : gate.question.name;

  const isLocked = !canAnswer || busy || submittedChoice !== null;

  return (
    <section
      data-prd-execution-gate={gate.kind}
      data-prd-execution-question={gate.question.name}
      className="flex flex-col gap-3 rounded-xl border border-warning/40 bg-card p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge size="sm" variant="warning">
            <code>{gate.question.name}</code>
          </Badge>
          <h3 className="text-sm font-semibold">{title}</h3>
        </div>
        {submittedChoice !== null && (
          <Badge size="sm" variant="success" data-prd-execution-gate-submitted={submittedChoice}>
            <T>Submitted</T>
          </Badge>
        )}
      </div>

      {!canAnswer && (
        <div
          role="alert"
          className="rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
        >
          <T>Current session lacks workflow answer permission.</T>
        </div>
      )}

      {error !== null && (
        <div
          role="alert"
          data-prd-execution-gate-error=""
          className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      {gate.kind === "merge-confirm" && (
        <div className="flex flex-col gap-3">
          <div className="rounded-lg border border-info/35 bg-info/8 px-3 py-2 text-xs">
            <T>
              Replying to this prompt only moves the workflow into the durable waiting-for-merge
              state. It never authorizes or triggers a PR merge.
            </T>
          </div>
          {gate.data !== null && (
            <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  <T>Reviewed head SHA:</T>
                </span>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                  {gate.data.reviewedHeadSha}
                </code>
                <a
                  href={gate.data.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-primary underline"
                >
                  <T>Open PR</T>
                  <ExternalLink className="size-3" />
                </a>
              </div>
              <p>{gate.data.atomicMergeReason}</p>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="abort"
              disabled={isLocked}
              onClick={() => void submitAnswer("abort")}
            >
              <XCircle className="size-3.5" />
              <T>Abort release</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="enter_wait_merged"
              disabled={isLocked}
              onClick={() => void submitAnswer("enter_wait_merged")}
            >
              <CheckCircle2 className="size-3.5" />
              <T>Enter waiting-for-merge</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "merge-wait-timeout" && (
        <div className="flex flex-col gap-3">
          {gate.data !== null && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                <T>
                  Wait attempt <Var>{gate.data.waitAttempt}</Var> timed out for SHA{" "}
                  <Var>{shortSha(gate.data.reviewedHeadSha)}</Var>.
                </T>
              </span>
              <a
                href={gate.data.prUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-primary underline"
              >
                <T>Open PR</T>
                <ExternalLink className="size-3" />
              </a>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="abort"
              disabled={isLocked}
              onClick={() => void submitAnswer("abort")}
            >
              <T>Abort release</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="continue_waiting"
              disabled={isLocked}
              onClick={() => void submitAnswer("continue_waiting")}
            >
              <T>Continue waiting</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "pr-checks-blocked" && (
        <div className="flex flex-col gap-3">
          {gate.data !== null && (
            <div className="flex flex-col gap-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="sm" variant="outline">
                  {gate.data.state}
                </Badge>
                <Badge size="sm" variant="warning">
                  {gate.data.mergeability}
                </Badge>
                <span className="font-mono text-muted-foreground">
                  {shortSha(gate.data.headSha)} / {shortSha(gate.data.reviewedHeadSha)}
                </span>
              </div>
              {gate.data.reasons.map((reasonItem) => (
                <p key={reasonItem} className="text-destructive">
                  {reasonItem}
                </p>
              ))}
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="abort"
              disabled={isLocked}
              onClick={() => void submitAnswer("abort")}
            >
              <T>Abort</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="recheck"
              disabled={isLocked}
              onClick={() => void submitAnswer("recheck")}
            >
              <RefreshCw className="size-3.5" />
              <T>Re-check PR status</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "release-verify" && (
        <div className="flex flex-col gap-3">
          <div className="rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-xs">
            <T>
              Pre-launch verification failed closed before invoking deployment. No release was
              triggered.
            </T>
          </div>
          {gate.data !== null && (
            <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="sm" variant="secondary">
                  {releaseStateLabel(gate.data.launchState, gt)}
                </Badge>
                <span className="font-mono">{gate.data.reason}</span>
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-2xs">
                <span>reviewed: {shortSha(gate.data.reviewedHeadSha)}</span>
                <span>merged: {shortSha(gate.data.mergeCommitSha)}</span>
                <span>strategy: {gate.data.mergeStrategy}</span>
              </div>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="acknowledge_stop"
              disabled={isLocked}
              onClick={() => void submitAnswer("acknowledge_stop")}
            >
              <ShieldAlert className="size-3.5" />
              <T>Acknowledge blocked release</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "release-reconcile" && (
        <div className="flex flex-col gap-3">
          <div className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive">
            <T>
              Release dispatch entered a non-verified state. Automatic retries are disabled; manual
              reconciliation is required.
            </T>
          </div>
          {gate.data !== null && (
            <div className="flex flex-col gap-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="sm" variant={releaseStateBadgeVariant(gate.data.launchState)}>
                  {releaseStateLabel(gate.data.launchState, gt)}
                </Badge>
                <span className="font-mono text-muted-foreground">{gate.data.reason}</span>
              </div>
              <div className="flex flex-wrap gap-3 font-mono text-2xs text-muted-foreground">
                <span>idempotency: {gate.data.releaseIdempotencyKey ?? "-"}</span>
                <span>expected: {shortSha(gate.data.mergeCommitSha)}</span>
                <span>deployed: {shortSha(gate.data.deployedCommitSha)}</span>
              </div>
            </div>
          )}
          <Textarea
            rows={2}
            data-prd-reconcile-reason=""
            value={note}
            disabled={isLocked}
            placeholder={gt`Optional reconciliation notes or rollback reference`}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="reconciled_abort"
              disabled={isLocked}
              onClick={() => void submitAnswer("reconciled_abort")}
            >
              <T>Mark aborted for rollback</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="reconciled_verified"
              disabled={isLocked}
              onClick={() => void submitAnswer("reconciled_verified")}
            >
              <ShieldCheck className="size-3.5" />
              <T>Confirm verified manually</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "recover" && (
        <RecoveryGatePanel
          environmentId={environmentId}
          data={gate.data}
          questionName={gate.question.name}
          disabled={!canAnswer || submittedChoice !== null}
          busy={busy}
          onAnswer={submitAnswer}
          onOpenThread={onOpenThread}
        />
      )}

      {gate.kind === "design-gate" && (
        <div className="flex flex-col gap-3">
          <Textarea
            rows={2}
            value={note}
            disabled={isLocked}
            placeholder={gt`Optional design feedback when requesting revisions`}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="rejected"
              disabled={isLocked}
              onClick={() => void submitAnswer("rejected")}
            >
              <T>Reject design</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              data-prd-gate-choice="revise"
              disabled={isLocked}
              onClick={() => void submitAnswer("revise")}
            >
              <T>Request revision</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="approved"
              disabled={isLocked}
              onClick={() => void submitAnswer("approved")}
            >
              <T>Approve design</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "integrate-conflict" && (
        <div className="flex flex-col gap-3">
          {gate.data !== null && (
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <div className="font-mono">
                {gate.data.integrationBranch} ({gate.data.integrationWorktreePath})
              </div>
              <Button
                size="xs"
                variant="outline"
                className="self-start"
                onClick={() => onOpenThread(gate.data!.integratorThreadId)}
              >
                <ArrowUpRight className="size-3.5" />
                <T>Open integrator thread</T>
              </Button>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="abort"
              disabled={isLocked}
              onClick={() => void submitAnswer("abort")}
            >
              <T>Abort integration</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="resolved_continue"
              disabled={isLocked}
              onClick={() => void submitAnswer("resolved_continue")}
            >
              <T>Conflicts resolved, verify</T>
            </Button>
          </div>
        </div>
      )}

      {gate.kind === "test-exhausted" && (
        <div className="flex flex-col gap-3">
          {gate.data !== null && (
            <div className="flex flex-col gap-1 text-xs">
              {gate.data.failures.map((failure) => (
                <div
                  key={`${failure.taskId ?? ""}:${failure.reproCmd ?? ""}:${failure.summary}`}
                  className="rounded border border-destructive/25 bg-destructive/6 px-2.5 py-1.5 text-destructive"
                >
                  {failure.taskId ? `[${failure.taskId}] ` : ""}
                  {failure.summary}
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              data-prd-gate-choice="abort"
              disabled={isLocked}
              onClick={() => void submitAnswer("abort")}
            >
              <T>Stop execution</T>
            </Button>
            <Button
              size="sm"
              variant="default"
              data-prd-gate-choice="continue_to_pr"
              disabled={isLocked}
              onClick={() => void submitAnswer("continue_to_pr")}
            >
              <T>Continue to PR anyway</T>
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function DesignCard({
  environmentId,
  design,
  active,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly design: ResolvedDesignState | null;
  readonly active: boolean;
  readonly onOpenThread: (threadId: string | null, envId?: string | null) => void;
}) {
  const designScope: ScopedThreadRef | null =
    design?.designThreadId !== null && design?.designThreadId !== undefined
      ? {
          environmentId: EnvironmentId.make(design.designEnvironmentId ?? environmentId),
          threadId: ThreadId.make(design.designThreadId),
        }
      : null;

  const designItems = useThreadVisibleTurnItems(designScope);
  const prototypeGroups = collectPrototypeGroups(designItems);
  const matchedGroup =
    design === null
      ? null
      : resolveDesignPrototypeGroup(
          prototypeGroups,
          design.htmlRenderItemIds,
          design.prototypeTopic,
        );

  const openStudio = usePrototypeStore((state) => state.openStudio);
  const activeStudio = usePrototypeStore((state) => state.studio);

  return (
    <section
      data-prd-execution-card="design"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <PencilRuler className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            <T>Design & Prototype</T>
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {design === null ? (
            <Badge size="sm" variant="outline">
              <T>Pending</T>
            </Badge>
          ) : design.skipped ? (
            <Badge size="sm" variant="secondary">
              <T>Skipped</T>
            </Badge>
          ) : (
            <>
              {design.review !== null && (
                <Badge size="sm" variant={design.review.approved ? "success" : "warning"}>
                  {design.review.approved ? <T>Review passed</T> : <T>Review findings</T>}
                </Badge>
              )}
              {design.revised && (
                <Badge size="sm" variant="info">
                  <T>
                    Revised (<Var>{Math.max(1, design.revisionCount)}</Var>)
                  </T>
                </Badge>
              )}
            </>
          )}
        </div>
      </div>

      {design === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Waiting for the design stage output.</T>
        </p>
      ) : design.skipped ? (
        <p className="text-xs text-muted-foreground">
          <T>Design stage was skipped for this workflow run.</T>
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {matchedGroup !== null ? (
              <Button
                size="xs"
                variant="default"
                data-prd-open-prototype-studio={matchedGroup.id}
                onClick={() => openStudio(matchedGroup.id)}
              >
                <PencilRuler className="size-3.5" />
                <T>Open PrototypeStudio</T>
              </Button>
            ) : (
              design.designThreadId !== null && (
                <div
                  data-prd-design-fallback=""
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-border bg-background px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  <span>
                    <T>No [Prototype] group found in the design thread yet.</T>
                  </span>
                </div>
              )
            )}
            {design.designThreadId !== null && (
              <Button
                size="xs"
                variant={matchedGroup === null ? "default" : "outline"}
                data-prd-open-design-thread={design.designThreadId}
                onClick={() =>
                  onOpenThread(design.designThreadId, design.designEnvironmentId ?? environmentId)
                }
              >
                <ArrowUpRight className="size-3.5" />
                <T>Open design thread</T>
              </Button>
            )}
          </div>

          {design.artifact !== null && (
            <div className="flex flex-col gap-2 text-xs">
              {design.artifact.screens.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-muted-foreground">
                    <T>
                      Screens (<Var>{design.artifact.screens.length}</Var>)
                    </T>
                  </span>
                  {design.artifact.screens.map((screenItem) => (
                    <div
                      key={screenItem.id}
                      className="rounded-lg border border-border bg-background px-2.5 py-1.5"
                    >
                      <span className="font-medium">{screenItem.name}</span>
                      <p className="mt-0.5 text-muted-foreground">{screenItem.summary}</p>
                    </div>
                  ))}
                </div>
              )}
              {design.review !== null && (
                <div className="rounded-lg border border-border bg-background px-2.5 py-2">
                  <span className="font-medium">
                    <T>Design review summary:</T>
                  </span>{" "}
                  <span className="text-muted-foreground">{design.review.summary}</span>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {active &&
        designScope !== null &&
        matchedGroup !== null &&
        activeStudio?.groupId === matchedGroup.id && <PrototypeStudio scope={designScope} />}
    </section>
  );
}

function ContractCard({
  contract,
  onOpenThread,
}: {
  readonly contract: ContractViewPayload | null;
  readonly onOpenThread: (threadId: string | null) => void;
}) {
  return (
    <section
      data-prd-execution-card="contract"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Layers className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            <T>Contract & Smoke Assertions</T>
          </h3>
        </div>
        {contract !== null && (
          <div className="flex items-center gap-1.5">
            <Badge size="sm" variant="info">
              <T>
                <Var>{contract.smokeAssertionCount}</Var> smoke assertions
              </T>
            </Badge>
            {contract.threadId !== null && contract.threadId !== undefined && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => onOpenThread(contract.threadId ?? null)}
              >
                <ArrowUpRight className="size-3.5" />
                <T>Thread</T>
              </Button>
            )}
          </div>
        )}
      </div>

      {contract === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Waiting for contract freeze and acceptance criteria.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-2.5 text-xs">
          <div className="flex flex-wrap gap-2 text-muted-foreground">
            <Badge size="sm" variant="outline">
              <T>
                APIs: <Var>{contract.contract.apis.length}</Var>
              </T>
            </Badge>
            <Badge size="sm" variant="outline">
              <T>
                Models: <Var>{contract.contract.dataModels.length}</Var>
              </T>
            </Badge>
            <Badge size="sm" variant="outline">
              <T>
                Acceptance: <Var>{contract.contract.acceptance.length}</Var>
              </T>
            </Badge>
            <Badge size="sm" variant="outline">
              <T>
                Tasks: <Var>{contract.orderedTaskIds.length}</Var>
              </T>
            </Badge>
          </div>

          {contract.contract.smokeAssertions.length > 0 && (
            <div className="flex flex-col gap-1">
              {contract.contract.smokeAssertions.map((assertion) => (
                <div
                  key={assertion.id}
                  className="rounded-lg border border-border bg-background px-2.5 py-1.5"
                >
                  <span className="font-mono font-medium">{assertion.id}</span>{" "}
                  <span className="text-muted-foreground">{assertion.target}</span>
                  <p className="mt-0.5 text-foreground">{assertion.expected}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function DispatchCard({
  dispatchRounds,
  latestReceipts,
  onOpenThread,
}: {
  readonly dispatchRounds: ReadonlyArray<DispatchRoundEntry>;
  readonly latestReceipts: ReadonlyArray<DispatchReceipt>;
  readonly onOpenThread: (threadId: string | null) => void;
}) {
  return (
    <section
      data-prd-execution-card="dispatch"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            <T>Worktree Dispatch Receipts</T>
          </h3>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {dispatchRounds.map((round) => (
            <Badge
              key={`${round.isFix ? "fix" : "init"}-${round.round}`}
              size="sm"
              variant="outline"
            >
              {round.isFix ? (
                <T>
                  Fix #<Var>{round.round}</Var>
                </T>
              ) : (
                <T>Initial</T>
              )}
            </Badge>
          ))}
        </div>
      </div>

      {latestReceipts.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No worktree dispatch receipts recorded yet.</T>
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {latestReceipts.map((receipt) => {
            const testsPassed = receipt.testsRun.every((testItem) => testItem.passed);
            const verified = receipt.verification?.valid ?? true;
            return (
              <div
                key={receipt.taskId}
                data-prd-dispatch-receipt={receipt.taskId}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <span className="font-mono">{receipt.taskId}</span>
                    <span>{receipt.seat}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Badge size="sm" variant={verified && testsPassed ? "success" : "warning"}>
                      {verified && testsPassed ? <T>Verified</T> : <T>Needs check</T>}
                    </Badge>
                    {receipt.threadId !== undefined && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => onOpenThread(receipt.threadId ?? null)}
                      >
                        <ArrowUpRight className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 font-mono text-2xs text-muted-foreground">
                  <span>{receipt.branch}</span>
                  <span>@</span>
                  <span>{shortSha(receipt.headSha)}</span>
                </div>
                <p className="text-muted-foreground">{receipt.notes}</p>
                {receipt.testsRun.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {receipt.testsRun.map((testRun) => (
                      <Badge
                        key={`${testRun.cmd}:${testRun.passed}:${testRun.summary ?? ""}`}
                        size="sm"
                        variant={testRun.passed ? "success" : "error"}
                      >
                        <code>{testRun.cmd}</code>
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function IntegrationAndTestCard({
  latestIntegration,
  latestTest,
  onOpenThread,
}: {
  readonly latestIntegration: IntegrationViewPayload | null;
  readonly latestTest: IntegrationTestViewPayload | null;
  readonly onOpenThread: (threadId: string | null) => void;
}) {
  return (
    <section
      data-prd-execution-card="integration"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitBranch className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            <T>Step 7.5 Branch Integration & Unified Tests</T>
          </h3>
        </div>
        {latestTest !== null && (
          <Badge size="sm" variant={latestTest.receipt.allPassed ? "success" : "error"}>
            {latestTest.receipt.allPassed ? <T>All tests passed</T> : <T>Failures found</T>}
          </Badge>
        )}
      </div>

      {latestIntegration === null && latestTest === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Waiting for Step 7.5 controlled branch integration.</T>
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {latestIntegration !== null && (
            <div
              data-prd-integration-ledger=""
              className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">
                  <T>
                    Integration Round <Var>{latestIntegration.receipt.round}</Var>
                  </T>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge size="sm" variant="info">
                    <code>{shortSha(latestIntegration.receipt.integrationHeadSha)}</code>
                  </Badge>
                  {latestIntegration.skippedAlreadyAppliedCount > 0 && (
                    <Badge size="sm" variant="secondary">
                      <T>
                        Skipped <Var>{latestIntegration.skippedAlreadyAppliedCount}</Var> applied
                      </T>
                    </Badge>
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-0.5 font-mono text-2xs text-muted-foreground">
                <span>
                  {latestIntegration.receipt.baseRef} ({shortSha(latestIntegration.receipt.baseSha)}
                  ){" -> "}
                  {latestIntegration.receipt.integrationBranch}
                </span>
                <span>{latestIntegration.receipt.integrationWorktreePath}</span>
              </div>

              <div className="flex flex-col gap-1">
                {latestIntegration.receipt.mergedTasks.map((merged) => (
                  <div
                    key={merged.taskId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2 py-1"
                  >
                    <span className="font-mono font-medium">{merged.taskId}</span>
                    <div className="flex items-center gap-1.5 font-mono text-2xs text-muted-foreground">
                      <span>{merged.appliedStrategy}</span>
                      <span>{shortSha(merged.verifiedSha)}</span>
                    </div>
                  </div>
                ))}
              </div>

              {latestIntegration.receipt.integratorThreadId !== undefined && (
                <Button
                  size="xs"
                  variant="ghost"
                  className="self-start"
                  onClick={() => onOpenThread(latestIntegration.receipt.integratorThreadId ?? null)}
                >
                  <ArrowUpRight className="size-3.5" />
                  <T>Open integrator thread</T>
                </Button>
              )}
            </div>
          )}

          {latestTest !== null && (
            <div
              data-prd-integration-test=""
              className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">
                  <T>
                    Integration Test Round <Var>{latestTest.receipt.round}</Var>
                  </T>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge size="sm" variant="outline">
                    <code>{shortSha(latestTest.lockedHeadSha)}</code>
                  </Badge>
                  {latestTest.shaAdvanced && (
                    <Badge size="sm" variant="info">
                      <T>SHA advanced</T>
                    </Badge>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1">
                {latestTest.receipt.testsRun.map((testRun) => (
                  <Badge
                    key={`${testRun.cmd}:${testRun.passed}:${testRun.outputSummary ?? ""}`}
                    size="sm"
                    variant={testRun.passed ? "success" : "error"}
                  >
                    <code>{testRun.cmd}</code>
                  </Badge>
                ))}
              </div>

              {latestTest.receipt.failures.length > 0 && (
                <div className="flex flex-col gap-1">
                  {latestTest.receipt.failures.map((failure) => (
                    <div
                      key={`${failure.taskId ?? ""}:${failure.reproCmd ?? ""}:${failure.summary}`}
                      className="rounded border border-destructive/30 bg-destructive/8 px-2 py-1 text-destructive"
                    >
                      {failure.taskId ? `[${failure.taskId}] ` : ""}
                      {failure.summary}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function PrReviewAndMergeCard({
  prReviewRounds,
  prStatus,
  waitingForMerge,
  releaseReport,
  activeGate,
  participants,
  onRunMergeAction,
}: {
  readonly prReviewRounds: ReadonlyArray<PrReviewViewPayload>;
  readonly prStatus: PrStatusViewPayload | null;
  readonly waitingForMerge: boolean;
  readonly releaseReport: ReleaseReport | null;
  readonly activeGate: ActiveExecutionGate | null;
  readonly participants: ReadonlyArray<DiscussionParticipant>;
  readonly onRunMergeAction?: (input: RunMergeActionInput) => Promise<void> | void;
}) {
  const gt = useGT();
  const reviewerRole = getBuiltInRole("reviewer");
  const integratorRole = getBuiltInRole("backend");
  const reviewerParticipant =
    participants.find((p) => p.role === "reviewer" || p.role === "auditor") ?? null;
  const integratorParticipant =
    participants.find((p) => p.role === "backend" || p.role === "frontend") ?? null;

  const mergeConfirmData = activeGate?.kind === "merge-confirm" ? activeGate.data : null;
  const effectivePrUrl =
    prStatus?.prUrl ?? mergeConfirmData?.prUrl ?? prReviewRounds.at(-1)?.prUrl ?? null;
  const effectiveReviewedHeadSha =
    prStatus?.reviewedHeadSha ??
    mergeConfirmData?.reviewedHeadSha ??
    prReviewRounds.at(-1)?.lockedReviewedHeadSha ??
    null;
  const inAppAtomicMergeAllowed =
    prStatus?.inAppAtomicMergeAllowed ?? mergeConfirmData?.inAppAtomicMergeAllowed ?? false;
  const atomicMergeMethods: ReadonlyArray<AtomicMergeMethod> =
    prStatus?.atomicMergeMethods ?? mergeConfirmData?.atomicMergeMethods ?? [];
  const atomicMergeReason =
    prStatus?.atomicMergeReason ?? mergeConfirmData?.atomicMergeReason ?? "";

  const defaultMethod: AtomicMergeMethod = atomicMergeMethods[0] ?? "squash";
  const [selectedMethod, setSelectedMethod] = useState<AtomicMergeMethod>(defaultMethod);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergeRequested, setMergeRequested] = useState(false);

  const activeMethod: AtomicMergeMethod = atomicMergeMethods.includes(selectedMethod)
    ? selectedMethod
    : defaultMethod;

  const canTriggerInAppMerge =
    inAppAtomicMergeAllowed &&
    effectivePrUrl !== null &&
    effectiveReviewedHeadSha !== null &&
    atomicMergeMethods.length > 0 &&
    releaseReport === null;

  const handleConfirmMerge = async () => {
    if (!canTriggerInAppMerge || merging) return;
    if (onRunMergeAction === undefined) {
      setMergeError(gt`No pullRequests.runAction session handler is connected.`);
      return;
    }
    setMerging(true);
    setMergeError(null);
    const failure = await invokeMergeAction(onRunMergeAction, {
      prUrl: effectivePrUrl,
      expectedHeadSha: effectiveReviewedHeadSha,
      mergeMethod: activeMethod,
    });
    setMerging(false);
    if (failure !== null) {
      setMergeError(failure);
      return;
    }
    setMergeRequested(true);
    setConfirmOpen(false);
  };

  return (
    <section
      data-prd-execution-card="pr-review"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <PullRequestGlyph.merged className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            <T>PR Review Stream & Capability-Gated Merge</T>
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {waitingForMerge && (
            <Badge size="sm" variant="info" data-prd-waiting-for-merge="">
              <T>Waiting for merge</T>
            </Badge>
          )}
          {effectivePrUrl !== null && (
            <a
              href={effectivePrUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-primary hover:underline"
            >
              <span>{effectivePrUrl}</span>
              <ExternalLink className="size-3" />
            </a>
          )}
        </div>
      </div>

      {prReviewRounds.length > 0 && (
        <div data-prd-pr-review-stream="" className="flex flex-col gap-2.5">
          {prReviewRounds.map((item) => (
            <div
              key={item.round}
              data-prd-pr-review-round={item.round}
              className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <MascotAvatar
                    avatarId={reviewerParticipant?.avatarId ?? reviewerRole?.avatarId ?? "reviewer"}
                    size={26}
                  />
                  <div className="text-xs">
                    <span className="font-semibold">
                      {reviewerParticipant?.label ?? gt`Reviewer`}
                    </span>
                    <span className="ml-2 text-muted-foreground">
                      <T>
                        Round <Var>{item.round}</Var>
                      </T>
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Badge size="sm" variant={item.review.approved ? "success" : "warning"}>
                    {item.review.approved ? <T>Approved</T> : <T>Changes requested</T>}
                  </Badge>
                  <Badge size="sm" variant="outline">
                    <code>{shortSha(item.lockedReviewedHeadSha)}</code>
                  </Badge>
                </div>
              </div>

              <p className="text-xs text-foreground">{item.review.summary}</p>

              {item.review.comments.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {item.review.comments.map((comment) => (
                    <div
                      key={`${comment.file}:${comment.line ?? 0}:${comment.severity}:${comment.comment}`}
                      className="rounded border border-border bg-card px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex items-center gap-1.5 font-mono text-2xs">
                        <Badge size="sm" variant={comment.severity === "P0" ? "error" : "warning"}>
                          {comment.severity}
                        </Badge>
                        <span>
                          {comment.file}
                          {comment.line !== undefined ? `:${comment.line}` : ""}
                        </span>
                      </div>
                      <p className="mt-1">{comment.comment}</p>
                      <p className="mt-0.5 text-muted-foreground">{comment.suggestion}</p>
                    </div>
                  ))}
                </div>
              )}

              {item.fix !== null && (
                <div className="flex items-start gap-2 rounded border border-border bg-card px-2.5 py-2 text-xs">
                  <MascotAvatar
                    avatarId={
                      integratorParticipant?.avatarId ?? integratorRole?.avatarId ?? "backend"
                    }
                    size={22}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">
                        {integratorParticipant?.label ?? gt`Integrator`}
                      </span>
                      <Badge size="sm" variant="info">
                        <code>{shortSha(item.fix.newHeadSha)}</code>
                      </Badge>
                    </div>
                    <p className="mt-0.5 text-muted-foreground">{item.fix.fixesSummary}</p>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {(prStatus !== null || mergeConfirmData !== null) && effectivePrUrl !== null && (
        <div
          data-prd-pr-merge-card=""
          className="flex flex-col gap-3 rounded-lg border border-border bg-background p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {prStatus !== null && (
                <>
                  <Badge size="sm" variant={prStatus.ok ? "success" : "warning"}>
                    {prStatus.state} / {prStatus.mergeability}
                  </Badge>
                  <span className="font-mono text-muted-foreground">
                    head: {shortSha(prStatus.headSha)}
                  </span>
                </>
              )}
              {effectiveReviewedHeadSha !== null && (
                <Badge size="sm" variant="outline">
                  <code>
                    <T>
                      reviewed: <Var>{shortSha(effectiveReviewedHeadSha)}</Var>
                    </T>
                  </code>
                </Badge>
              )}
            </div>

            <Badge size="sm" variant={inAppAtomicMergeAllowed ? "success" : "warning"}>
              {inAppAtomicMergeAllowed ? (
                <T>Atomic expectedHeadSha supported</T>
              ) : (
                <T>Manual Forge merge required</T>
              )}
            </Badge>
          </div>

          {atomicMergeReason !== "" && (
            <p className="text-xs text-muted-foreground">{atomicMergeReason}</p>
          )}

          {prStatus !== null && prStatus.reasons.length > 0 && (
            <div className="flex flex-col gap-1">
              {prStatus.reasons.map((reasonItem) => (
                <p key={reasonItem} className="text-xs text-destructive">
                  {reasonItem}
                </p>
              ))}
            </div>
          )}

          {mergeError !== null && (
            <div
              role="alert"
              data-prd-merge-error=""
              className="rounded border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
            >
              {mergeError}
            </div>
          )}

          {mergeRequested && (
            <div
              role="status"
              data-prd-merge-requested=""
              className="rounded border border-success/35 bg-success/8 px-3 py-2 text-xs text-success-foreground"
            >
              <T>
                Merge action submitted with atomic expectedHeadSha{" "}
                <Var>{shortSha(effectiveReviewedHeadSha)}</Var>.
              </T>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {inAppAtomicMergeAllowed &&
                atomicMergeMethods.map((method) => (
                  <Button
                    key={method}
                    size="xs"
                    variant={activeMethod === method ? "secondary" : "outline"}
                    data-prd-merge-method={method}
                    disabled={merging}
                    onClick={() => setSelectedMethod(method)}
                  >
                    {method}
                  </Button>
                ))}
            </div>

            <Button
              size="sm"
              variant="default"
              data-prd-inapp-merge-trigger=""
              disabled={!canTriggerInAppMerge || merging}
              onClick={() => {
                setMergeError(null);
                setConfirmOpen(true);
              }}
            >
              <Lock className="size-3.5" />
              <T>Merge in app (atomic SHA)</T>
            </Button>
          </div>

          {confirmOpen && canTriggerInAppMerge && (
            <div
              data-prd-merge-confirm-panel=""
              className="flex flex-col gap-2.5 rounded-lg border border-info/40 bg-info/8 p-3 text-xs"
            >
              <p className="font-semibold">
                <T>Confirm atomic PR merge via your current user session</T>
              </p>
              <div className="flex flex-col gap-1 font-mono text-2xs text-muted-foreground">
                <code>{effectivePrUrl}</code>
                <code>expectedHeadSha: {effectiveReviewedHeadSha}</code>
                <code>mergeMethod: {activeMethod}</code>
              </div>
              <p className="text-muted-foreground">
                <T>
                  Clicking confirm will verify required checks and pass expectedHeadSha to
                  pullRequests.runAction. If the remote head moved, the merge will abort.
                </T>
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  size="xs"
                  variant="ghost"
                  data-prd-inapp-merge-cancel=""
                  disabled={merging}
                  onClick={() => setConfirmOpen(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  data-prd-inapp-merge-confirm=""
                  disabled={merging}
                  onClick={() => void handleConfirmMerge()}
                >
                  <ShieldCheck className="size-3.5" />
                  <T>Verify and execute merge</T>
                </Button>
              </div>
            </div>
          )}

          {!inAppAtomicMergeAllowed && (
            <div
              data-prd-manual-merge-guide=""
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-xs"
            >
              <span>
                <T>
                  In-app merge is disabled because this Forge does not enforce atomic
                  expectedHeadSha. Merge manually on the Forge and verify the head SHA matches{" "}
                  <Var>{shortSha(effectiveReviewedHeadSha)}</Var>.
                </T>
              </span>
              <a
                href={effectivePrUrl}
                target="_blank"
                rel="noreferrer"
                data-prd-manual-merge-link=""
                className="inline-flex items-center gap-1 font-medium text-primary underline"
              >
                <T>Merge on Forge</T>
                <ExternalLink className="size-3.5" />
              </a>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function ReleaseReportCard({ report }: { readonly report: ReleaseReport | null }) {
  const gt = useGT();

  return (
    <section
      data-prd-execution-card="release"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Rocket className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            <T>Release Verification & Report</T>
          </h3>
        </div>
        {report !== null && (
          <Badge
            size="sm"
            variant={releaseStateBadgeVariant(report.launchState)}
            data-prd-release-state={report.launchState}
          >
            {releaseStateLabel(report.launchState, gt)}
          </Badge>
        )}
      </div>

      {report === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Release report will appear after merge verification and controlled launch.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-2.5 text-xs">
          <div className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-background p-3 font-mono text-2xs md:grid-cols-2">
            <div>reviewedHeadSha: {report.reviewedHeadSha}</div>
            <div>mergeCommitSha: {report.mergeCommitSha ?? "-"}</div>
            <div>mergeStrategy: {report.mergeStrategy}</div>
            <div>contentProofVerified: {String(report.contentProofVerified)}</div>
            <div>releaseIdempotencyKey: {report.releaseIdempotencyKey ?? "-"}</div>
            <div>deployedCommitSha: {report.deployedCommitSha ?? "-"}</div>
            <div>artifactDigest: {report.artifactDigest ?? "-"}</div>
            <div>mergeActor: {report.mergeActor ?? "-"}</div>
          </div>

          <div className="rounded-lg border border-border bg-background px-3 py-2">
            <span className="font-medium">
              <T>Reason:</T>
            </span>{" "}
            <span className="font-mono text-muted-foreground">{report.reason}</span>
          </div>

          {report.deployHookOutput.trim() !== "" && (
            <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-2xs">
              {report.deployHookOutput}
            </pre>
          )}

          {report.smokeResults.length > 0 && (
            <div className="flex flex-col gap-1">
              {report.smokeResults.map((smoke) => (
                <div
                  key={smoke.id}
                  data-prd-smoke-result={smoke.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5"
                >
                  <span className="font-mono font-medium">{smoke.id}</span>
                  <div className="flex items-center gap-2">
                    {smoke.detail !== undefined && (
                      <span className="text-muted-foreground">{smoke.detail}</span>
                    )}
                    <Badge size="sm" variant={smoke.passed ? "success" : "error"}>
                      {smoke.passed ? <T>Passed</T> : <T>Failed</T>}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function ExecutionBoardView({
  environmentId,
  run,
  openQuestions = [],
  active = true,
  onOpenThread,
  onRunMergeAction,
}: ExecutionBoardViewProps) {
  const parsed = usePrdDiscussionRun({
    environmentId,
    run,
    openQuestions,
    active,
  });

  if (parsed === null) return null;

  const state = parseExecutionBoardState(parsed.detail, openQuestions, parsed.run.runId);

  const handleOpenThread = (threadId: string | null, envId?: string | null) => {
    if (!threadId || threadId.trim() === "") return;
    onOpenThread?.({
      environmentId: envId ? EnvironmentId.make(envId) : environmentId,
      threadId: ThreadId.make(threadId),
    });
  };

  return (
    <div data-prd-execution-board="" className="mx-auto flex max-w-5xl flex-col gap-4 pb-8">
      <StageRail state={state} />

      {state.stageErrors.length > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-xl border border-destructive/35 bg-destructive/8 p-3 text-xs text-destructive"
        >
          {state.stageErrors.map((err) => (
            <div key={err.stage}>
              {err.stage}: {err.diagnostic}
            </div>
          ))}
        </div>
      )}

      {state.activeGate !== null && (
        <ActiveGateSection
          environmentId={environmentId}
          gate={state.activeGate}
          onOpenThread={handleOpenThread}
        />
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <DesignCard
          environmentId={environmentId}
          design={state.design}
          active={active}
          onOpenThread={handleOpenThread}
        />
        <ContractCard contract={state.contract} onOpenThread={handleOpenThread} />
      </div>

      <DispatchCard
        dispatchRounds={state.dispatchRounds}
        latestReceipts={state.latestReceiptsByTask}
        onOpenThread={handleOpenThread}
      />

      <IntegrationAndTestCard
        latestIntegration={state.latestIntegration}
        latestTest={state.latestTest}
        onOpenThread={handleOpenThread}
      />

      <PrReviewAndMergeCard
        prReviewRounds={state.prReviewRounds}
        prStatus={state.prStatus}
        waitingForMerge={state.waitingForMerge}
        releaseReport={state.releaseReport}
        activeGate={state.activeGate}
        participants={parsed.participants}
        {...(onRunMergeAction === undefined ? {} : { onRunMergeAction })}
      />

      <ReleaseReportCard report={state.releaseReport} />
    </div>
  );
}
