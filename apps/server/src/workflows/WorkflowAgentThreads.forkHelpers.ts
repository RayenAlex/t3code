import { type ProjectId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  monitorUpdateRunIds,
  subagentHoldsCompletion,
} from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  cancelledBeforeStart,
  latestRestartContinuation,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { classifyStewardProviderFailure } from "./StewardModels.ts";
import { type AgentTurn, WorkflowAgentError } from "./WorkflowAgents.ts";

const WAIT_SLICE = Duration.minutes(10);
const STEWARD_DYNAMIC_DEFAULT_QUIET_MS = Duration.toMillis(Duration.minutes(3));
const STEWARD_DYNAMIC_COMMAND_GRACE_MS = Duration.toMillis(Duration.minutes(5));
const STEWARD_DYNAMIC_COMMAND_EXIT_TAIL_MS = Duration.toMillis(Duration.seconds(30));
const MAX_FAILURE_DIAGNOSTIC_CHARS = 300;

const DYNAMIC_QUIET_EVENT_TYPES = [
  "run.output-submitted",
  "run.created",
  "run.updated",
  "provider-thread.updated",
  "turn-item.updated",
  "subagent.updated",
  "thread.deleted",
] as const;

type ThreadsService = ThreadManagement.ThreadManagementService["Service"];
type FailedMapper = (reason: string) => (cause: unknown) => WorkflowAgentError;

interface TurnResultWaitOptions {
  readonly quiet?: Duration.Duration | undefined;
  readonly untilDelegatedWorkSettled?: boolean;
  readonly dynamicQuiet?: boolean;
}

const compactDiagnosticText = (
  value: string,
  maxChars = MAX_FAILURE_DIAGNOSTIC_CHARS,
): string | undefined => {
  const normalized = value.replaceAll(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  if (normalized.length <= maxChars) return normalized;
  const last = normalized.charCodeAt(maxChars - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 2 : maxChars - 1;
  return `${normalized.slice(0, end)}…`;
};

const formatProviderFailureDiagnostic = (
  failure: OrchestrationV2ProviderFailure,
): string | undefined => {
  const message = compactDiagnosticText(failure.message);
  const failureClass =
    failure.class !== "unknown" && failure.class !== "provider_error" ? failure.class : undefined;
  const code =
    typeof failure.code === "string" ? compactDiagnosticText(failure.code, 128) : undefined;
  const lowerMessage = message?.toLowerCase() ?? "";
  const tags: Array<string> = [];
  if (failureClass !== undefined && !lowerMessage.includes(failureClass.toLowerCase())) {
    tags.push(failureClass);
  }
  if (
    code !== undefined &&
    !lowerMessage.includes(code.toLowerCase()) &&
    !tags.some((tag) => tag.toLowerCase() === code.toLowerCase())
  ) {
    tags.push(code);
  }
  if (message === undefined) {
    return tags.length > 0 ? tags.join(" / ") : undefined;
  }
  if (tags.length === 0) return message;
  const prefix = `${tags.join(" / ")}: `;
  const boundedMessage =
    compactDiagnosticText(message, Math.max(32, MAX_FAILURE_DIAGNOSTIC_CHARS - prefix.length)) ??
    message;
  return `${prefix}${boundedMessage}`;
};

export const isPersistentDynamicToolInput = (input: unknown): boolean => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  return Reflect.get(input, "persistent") === true;
};

const isAttributedWakeRun = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ownedRunIds: ReadonlySet<RunId>,
): boolean => {
  if (messages.length === 0) return false;
  let hasWakeProvenance = false;
  for (const message of messages) {
    if (message.delegatedCompletion !== undefined) {
      if (!ownedRunIds.has(message.delegatedCompletion.parentRunId)) return false;
      hasWakeProvenance = true;
      continue;
    }
    if (message.notification !== undefined) {
      const sourceRunId = message.notification.sourceRunId;
      if (sourceRunId !== undefined && !ownedRunIds.has(sourceRunId)) return false;
      hasWakeProvenance = true;
      continue;
    }
    return false;
  }
  return hasWakeProvenance;
};

export const resolveOwnedRunLineage = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  anchorRun: OrchestrationV2Run,
  requestedRunId: RunId,
  laterUserMessages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  const runsById = new Map(runs.map((candidate) => [candidate.id, candidate]));
  const ownedRunIds = new Set<RunId>([anchorRun.id]);
  for (
    let ancestor = anchorRun.restartContinuationOfRunId;
    ancestor !== undefined && !ownedRunIds.has(ancestor);
    ancestor = runsById.get(ancestor)?.restartContinuationOfRunId
  ) {
    ownedRunIds.add(ancestor);
  }
  if (runsById.has(requestedRunId)) {
    ownedRunIds.add(requestedRunId);
  }

  const messagesByRun = Map.groupBy(laterUserMessages, (message) => message.runId);
  const laterRuns = runs
    .filter((candidate) => candidate.ordinal > anchorRun.ordinal)
    .toSorted((left, right) => left.ordinal - right.ordinal);
  for (const candidate of laterRuns) {
    if (candidate.restartContinuationOfRunId !== undefined) {
      if (ownedRunIds.has(candidate.restartContinuationOfRunId)) {
        ownedRunIds.add(candidate.id);
      }
      continue;
    }
    if (isAttributedWakeRun(messagesByRun.get(candidate.id) ?? [], ownedRunIds)) {
      ownedRunIds.add(candidate.id);
    }
  }

  const monitorRuns = monitorUpdateRunIds(laterUserMessages, runs);
  const ownedRuns = runs.filter(
    (candidate) => ownedRunIds.has(candidate.id) && candidate.status !== "rolled_back",
  );
  const continuedFrom = new Set(
    ownedRuns.flatMap((candidate) =>
      candidate.restartContinuationOfRunId === undefined
        ? []
        : [candidate.restartContinuationOfRunId],
    ),
  );
  const workOwnedRuns = ownedRuns.filter((candidate) => !monitorRuns.has(candidate.id));
  const activeOwnedRun = workOwnedRuns.find(
    (candidate) =>
      !ThreadManagement.isTerminalRunStatus(candidate.status) &&
      !(candidate.status === "queued" && candidate.queueHeld === true),
  );
  const terminalOwnedRuns = workOwnedRuns
    .filter(
      (candidate) =>
        ThreadManagement.isTerminalRunStatus(candidate.status) &&
        !continuedFrom.has(candidate.id) &&
        (candidate.id === anchorRun.id || !cancelledBeforeStart(candidate)),
    )
    .toSorted((left, right) => (runRanAfter(left, right) ? -1 : runRanAfter(right, left) ? 1 : 0));
  const latestOwnedTerminalRun = terminalOwnedRuns[0] ?? anchorRun;
  return {
    ownedRunIds,
    ownedRuns,
    terminalOwnedRuns,
    activeOwnedRun,
    latestOwnedTerminalRun,
  };
};

const isRelevantDynamicQuietEvent = (
  stored: OrchestrationV2StoredEvent,
  targetRunId: RunId,
  receiptFor: string | undefined,
  ownedRunIds: ReadonlySet<RunId>,
  hasActiveCommandGrace: boolean,
): boolean => {
  const event = stored.event as OrchestrationV2StoredEvent["event"] | undefined;
  if (event === undefined) return true;
  switch (event.type) {
    case "thread.deleted":
    case "subagent.updated":
    case "provider-thread.updated":
    case "run.created":
    case "run.updated":
      return true;
    case "run.output-submitted":
      return event.payload.runId === targetRunId || event.payload.runId === receiptFor;
    case "turn-item.updated": {
      const item = event.payload as OrchestrationV2TurnItem | undefined;
      if (item === undefined) return true;
      if (item.type !== "command_execution" || item.monitor === true) return false;
      if (item.runId === null || !ownedRunIds.has(item.runId)) return false;
      if (hasActiveCommandGrace && isOrchestrationV2WorkActive(item.status)) return false;
      return true;
    }
    default:
      return false;
  }
};

export const makeTurnResultWaiter = (deps: {
  readonly threads: ThreadsService;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly turn: AgentTurn;
  readonly failed: FailedMapper;
}) => {
  const { threads, threadId, turn, failed } = deps;

  const waitDelegatedSettled = Effect.fnUntraced(function* (runId: RunId) {
    while (true) {
      const settled = yield* threads
        .waitForThread({
          projectId: deps.projectId,
          threadId,
          runId,
          untilDelegatedWorkSettled: true,
          timeoutMs: Duration.toMillis(WAIT_SLICE),
        })
        .pipe(Effect.mapError(failed("Could not wait for the turn's background work")));
      if (!settled.timedOut || settled.run === null) return settled;
    }
  });

  const nonCompletedResult = Effect.fnUntraced(function* (targetRun: OrchestrationV2Run) {
    if (targetRun.status === "failed") {
      const errorRecords = yield* threads
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: targetRun.id,
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
        })
        .pipe(Effect.mapError(failed("Could not read the turn's failure")));
      const rootFailure = latestRootProviderFailure(targetRun, errorRecords.turnItems);
      const diagnostic =
        rootFailure === null ? undefined : formatProviderFailureDiagnostic(rootFailure);
      const providerFailure = rootFailure && classifyStewardProviderFailure(rootFailure);
      return {
        ending: "failed" as const,
        detail: diagnostic ?? targetRun.status,
        ...(providerFailure ? { providerFailure } : {}),
        reply: "",
      };
    }
    let detail: string = targetRun.status;
    if (targetRun.status === "interrupted" || targetRun.status === "cancelled") {
      const interruptRecords = yield* threads
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: targetRun.id,
          turnItemTypes: ["run_interrupt_result", "run_interrupt_request"],
        })
        .pipe(Effect.mapError(failed("Could not read the turn's stop reason")));
      const interruptResult = interruptRecords.turnItems
        .filter(
          (
            item,
          ): item is Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_result" }> =>
            item.runId === targetRun.id &&
            item.type === "run_interrupt_result" &&
            item.status !== "cancelled",
        )
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      const interruptRequest = interruptRecords.turnItems
        .filter(
          (
            item,
          ): item is Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }> =>
            item.runId === targetRun.id &&
            item.type === "run_interrupt_request" &&
            item.status !== "cancelled",
        )
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      detail =
        compactDiagnosticText(interruptResult?.message ?? interruptRequest?.message ?? "") ??
        targetRun.status;
    }
    return { ending: "stopped" as const, detail, reply: "" };
  });

  const inspectOwnedState = Effect.fnUntraced(function* (
    anchorRun: OrchestrationV2Run,
    includeTurnItems: boolean,
  ) {
    const base = yield* threads
      .getThreadRecords(threadId, ["runs", "subagents", "providerThreads"])
      .pipe(Effect.mapError(failed("Could not read the thread's background work")));
    if (base.thread.deletedAt !== null) {
      return { deleted: true as const };
    }
    const currentAnchor = latestRestartContinuation(
      base.runs,
      base.runs.find((candidate) => candidate.id === anchorRun.id) ?? anchorRun,
    );
    const laterRunIds = base.runs
      .filter((candidate) => candidate.ordinal > currentAnchor.ordinal)
      .map((candidate) => candidate.id);
    const laterUserMessages =
      laterRunIds.length === 0
        ? []
        : (yield* threads
            .getThreadRecords(threadId, ["messages"], {
              messageRoles: ["user"],
              messageRunIds: laterRunIds,
            })
            .pipe(Effect.mapError(failed("Could not read the thread's wake messages")))).messages;
    const lineage = resolveOwnedRunLineage(
      base.runs,
      currentAnchor,
      turn.turnId as RunId,
      laterUserMessages,
    );
    const turnItems = includeTurnItems
      ? (yield* threads
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [...lineage.ownedRunIds],
            turnItemTypes: ["command_execution", "subagent", "dynamic_tool"],
          })
          .pipe(Effect.mapError(failed("Could not read the thread's command state")))).turnItems
      : [];
    const ownedSubagents = base.subagents.filter(
      (task) => task.runId === null || lineage.ownedRunIds.has(task.runId),
    );
    const hasActiveTrackedWork =
      ownedSubagents.some(subagentHoldsCompletion) ||
      base.providerThreads.some((providerThread) =>
        (providerThread.pendingBackgroundTasks ?? []).some(
          (task) =>
            (task.runId === undefined || lineage.ownedRunIds.has(task.runId)) &&
            backgroundWorkHoldsCompletion([task]),
        ),
      );
    return {
      deleted: false as const,
      runs: base.runs,
      providerThreads: base.providerThreads,
      ownedSubagents,
      turnItems,
      currentAnchor,
      hasActiveTrackedWork,
      ...lineage,
    };
  });

  const runQuietPhase = Effect.fnUntraced(function* (
    initialRun: OrchestrationV2Run,
    initialQuietSince: number,
    options: TurnResultWaitOptions | undefined,
  ) {
    let run: OrchestrationV2Run = initialRun;
    let quietSince = initialQuietSince;
    const dynamicQuiet = options?.dynamicQuiet === true;
    const quietMs =
      options?.quiet !== undefined
        ? Duration.isFinite(options.quiet)
          ? Duration.toMillis(options.quiet)
          : 0
        : dynamicQuiet
          ? STEWARD_DYNAMIC_DEFAULT_QUIET_MS
          : 0;
    const owes = (candidate: OrchestrationV2Run) =>
      candidate.status === "completed" &&
      candidate.outputSchema !== undefined &&
      candidate.output === undefined;

    if (dynamicQuiet && quietMs > 0 && run.status === "completed") {
      const commandGraceMs =
        turn.receiptFor === undefined ? STEWARD_DYNAMIC_COMMAND_GRACE_MS : quietMs;
      let delegatedChecked = false;
      let quietEpochRunId = run.id;
      let quietEpochObservedAtMs: number | undefined = undefined;
      let observedDelegatedSettledAtMs = -1;
      let observedCommandTailDeadlineMs = -1;
      const activeUnawaitedCommands = new Map<string, number>();

      while (run.status === "completed") {
        if (options?.untilDelegatedWorkSettled && !delegatedChecked) {
          let hadTracked = false;
          if (owes(run)) {
            const preState = yield* inspectOwnedState(run, false);
            if (preState.deleted) break;
            hadTracked = preState.activeOwnedRun !== undefined || preState.hasActiveTrackedWork;
          }
          const settled = yield* waitDelegatedSettled(run.id);
          delegatedChecked = true;
          if (hadTracked) {
            observedDelegatedSettledAtMs = Math.max(
              observedDelegatedSettledAtMs,
              yield* Clock.currentTimeMillis,
            );
          }
          if (settled.run === null) break;
          run = settled.run;
          if (!owes(run)) break;
        }
        if (!owes(run)) break;

        const afterSequence = yield* threads
          .getThreadEventSequence(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread's event sequence")));
        const state = yield* inspectOwnedState(run, true);
        if (state.deleted) break;
        run = state.currentAnchor;
        if (run.status !== "completed") break;
        if (!owes(run)) {
          if (options?.untilDelegatedWorkSettled) {
            const settled = yield* waitDelegatedSettled(run.id);
            if (settled.run !== null) run = settled.run;
          }
          break;
        }

        if (state.activeOwnedRun !== undefined || state.hasActiveTrackedWork) {
          if (options?.untilDelegatedWorkSettled) {
            const settled = yield* waitDelegatedSettled(run.id);
            observedDelegatedSettledAtMs = Math.max(
              observedDelegatedSettledAtMs,
              yield* Clock.currentTimeMillis,
            );
            if (settled.run === null) break;
            run = settled.run;
            continue;
          }
          if (state.activeOwnedRun !== undefined) {
            yield* threads
              .waitForThread({
                projectId: deps.projectId,
                threadId,
                runId: state.activeOwnedRun.id,
                timeoutMs: Duration.toMillis(WAIT_SLICE),
              })
              .pipe(Effect.mapError(failed("Could not wait for the wake turn")));
            continue;
          }
        }

        if (
          state.latestOwnedTerminalRun.id !== run.id &&
          state.latestOwnedTerminalRun.status !== "completed"
        ) {
          return { run: state.latestOwnedTerminalRun, quietSince, stopEarly: true };
        }

        if (
          turn.receiptFor !== undefined &&
          state.runs.some(
            (candidate) =>
              candidate.id === turn.receiptFor &&
              candidate.status === "completed" &&
              candidate.output !== undefined,
          )
        )
          break;

        if (state.latestOwnedTerminalRun.id !== quietEpochRunId) {
          quietEpochRunId = state.latestOwnedTerminalRun.id;
          quietEpochObservedAtMs = undefined;
          activeUnawaitedCommands.clear();
          observedCommandTailDeadlineMs = -1;
        }

        const now = yield* Clock.currentTimeMillis;
        const anchorCandidates: Array<number> = [];
        for (const candidate of state.terminalOwnedRuns) {
          if (candidate.completedAt != null) {
            anchorCandidates.push(DateTime.toEpochMillis(candidate.completedAt));
          }
        }
        for (const subagent of state.ownedSubagents) {
          if (
            subagent.runId !== null &&
            state.ownedRunIds.has(subagent.runId) &&
            !isOrchestrationV2WorkActive(subagent.status) &&
            subagent.completedAt != null
          ) {
            anchorCandidates.push(DateTime.toEpochMillis(subagent.completedAt));
          }
        }
        for (const item of state.turnItems) {
          if (
            item.runId !== null &&
            state.ownedRunIds.has(item.runId) &&
            (item.type === "subagent" ||
              (item.type === "dynamic_tool" && !isPersistentDynamicToolInput(item.input))) &&
            !isOrchestrationV2WorkActive(item.status) &&
            item.completedAt != null
          ) {
            anchorCandidates.push(DateTime.toEpochMillis(item.completedAt));
          }
        }
        if (observedDelegatedSettledAtMs >= 0) {
          anchorCandidates.push(observedDelegatedSettledAtMs);
        }
        let quietAnchorAtMs: number;
        if (anchorCandidates.length > 0) {
          quietAnchorAtMs = Math.max(...anchorCandidates);
        } else {
          if (quietEpochObservedAtMs === undefined) {
            quietEpochObservedAtMs = now;
          }
          quietAnchorAtMs = quietEpochObservedAtMs;
        }
        const baseDeadlineMs = quietAnchorAtMs + quietMs;

        const runsById = new Map(state.runs.map((candidate) => [candidate.id, candidate]));
        const ownerCompletedAtMs = (ownerRunId: RunId): number => {
          const owner = runsById.get(ownerRunId);
          const resolved =
            owner === undefined ? undefined : latestRestartContinuation(state.runs, owner);
          return resolved?.completedAt != null
            ? DateTime.toEpochMillis(resolved.completedAt)
            : quietAnchorAtMs;
        };

        const awaitedTaskIds = new Set<string>();
        const awaitedItemIds = new Set<string>();
        const currentActiveCommands = new Map<string, number>();
        for (const providerThread of state.providerThreads) {
          for (const task of providerThread.pendingBackgroundTasks ?? []) {
            if (task.awaited === true) {
              awaitedTaskIds.add(task.taskId);
              if (task.itemId !== undefined) awaitedItemIds.add(task.itemId);
              if (task.nativeItemId !== undefined) awaitedItemIds.add(task.nativeItemId);
              continue;
            }
            if (
              task.kind !== "command" ||
              task.runId === undefined ||
              !state.ownedRunIds.has(task.runId)
            ) {
              continue;
            }
            const key = task.itemId ?? task.nativeItemId ?? task.taskId;
            const graceDeadline = ownerCompletedAtMs(task.runId) + commandGraceMs;
            const existing = currentActiveCommands.get(key);
            if (existing === undefined || graceDeadline > existing) {
              currentActiveCommands.set(key, graceDeadline);
            }
          }
        }

        let persistedTailDeadlineMs = -1;
        const completedCommandAtByKey = new Map<string, number>();
        for (const item of state.turnItems) {
          if (
            item.type !== "command_execution" ||
            item.monitor === true ||
            item.runId === null ||
            !state.ownedRunIds.has(item.runId)
          ) {
            continue;
          }
          const nativeId = item.nativeItemRef?.nativeId ?? undefined;
          if (
            awaitedItemIds.has(item.id) ||
            awaitedTaskIds.has(item.id) ||
            (nativeId !== undefined && awaitedTaskIds.has(nativeId))
          ) {
            continue;
          }
          const ownerAnchor = ownerCompletedAtMs(item.runId);
          const graceDeadline = ownerAnchor + commandGraceMs;
          if (isOrchestrationV2WorkActive(item.status)) {
            const key = item.id;
            const existing = currentActiveCommands.get(key);
            if (existing === undefined || graceDeadline > existing) {
              currentActiveCommands.set(key, graceDeadline);
            }
          } else if (item.completedAt != null) {
            const exitAtMs = DateTime.toEpochMillis(item.completedAt);
            completedCommandAtByKey.set(item.id, exitAtMs);
            if (nativeId !== undefined) completedCommandAtByKey.set(nativeId, exitAtMs);
            if (exitAtMs > ownerAnchor) {
              persistedTailDeadlineMs = Math.max(
                persistedTailDeadlineMs,
                Math.min(exitAtMs + STEWARD_DYNAMIC_COMMAND_EXIT_TAIL_MS, graceDeadline),
              );
            }
          }
        }

        for (const [key, prevGraceDeadline] of activeUnawaitedCommands) {
          if (!currentActiveCommands.has(key)) {
            const exitAtMs = completedCommandAtByKey.get(key) ?? now;
            observedCommandTailDeadlineMs = Math.max(
              observedCommandTailDeadlineMs,
              Math.min(exitAtMs + STEWARD_DYNAMIC_COMMAND_EXIT_TAIL_MS, prevGraceDeadline),
            );
            activeUnawaitedCommands.delete(key);
          }
        }
        for (const [key, graceDeadline] of currentActiveCommands) {
          activeUnawaitedCommands.set(key, graceDeadline);
        }

        let activeGraceDeadlineMs = -1;
        for (const graceDeadline of currentActiveCommands.values()) {
          if (graceDeadline > now && graceDeadline > activeGraceDeadlineMs) {
            activeGraceDeadlineMs = graceDeadline;
          }
        }
        const deadlineMs =
          activeGraceDeadlineMs > 0
            ? Math.max(baseDeadlineMs, activeGraceDeadlineMs)
            : Math.max(baseDeadlineMs, persistedTailDeadlineMs, observedCommandTailDeadlineMs);

        const remainingMs = deadlineMs - now;
        if (remainingMs <= 0) break;

        const sliceMs = Math.min(remainingMs, Duration.toMillis(WAIT_SLICE));
        const nextEvent = yield* Stream.mergeAll(
          DYNAMIC_QUIET_EVENT_TYPES.map((eventType) =>
            threads.streamStoredEventsFrom({ threadId, afterSequence, eventType }),
          ),
          { concurrency: "unbounded" },
        ).pipe(
          Stream.filter((stored) =>
            isRelevantDynamicQuietEvent(
              stored,
              run.id,
              turn.receiptFor,
              state.ownedRunIds,
              activeGraceDeadlineMs > 0,
            ),
          ),
          Stream.mapError(failed("Could not wait for the turn's result")),
          Stream.runHead,
          Effect.timeoutOption(Duration.millis(sliceMs)),
        );
        if (Option.isSome(nextEvent) && Option.isNone(nextEvent.value)) {
          yield* Effect.sleep(Duration.millis(sliceMs));
        }
      }
    } else {
      let quietExpired = false;
      while (quietMs > 0 && run.status === "completed") {
        if (options?.untilDelegatedWorkSettled) {
          const settled = yield* waitDelegatedSettled(run.id);
          if (settled.run === null) break;
          run = settled.run;
          if (!owes(run)) break;
          const ownedState = yield* inspectOwnedState(run, false);
          if (!ownedState.deleted) {
            run = ownedState.currentAnchor;
            if (run.status !== "completed") break;
            if (!owes(run)) break;
            if (
              ownedState.latestOwnedTerminalRun.id !== run.id &&
              ownedState.latestOwnedTerminalRun.status !== "completed"
            ) {
              return { run: ownedState.latestOwnedTerminalRun, quietSince, stopEarly: true };
            }
          }
          const ordinal = settled.resultRun?.ordinal ?? run.ordinal;
          if (quietExpired && ordinal <= quietSince) break;
          quietSince = ordinal;
        }
        if (!owes(run)) break;
        const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
          .waitForThread({
            projectId: deps.projectId,
            threadId,
            runId: run.id,
            untilOutput: true,
            timeoutMs: quietMs,
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
        if (owed.run === null) break;
        run = owed.run;
        quietExpired = owed.timedOut;
        if (options?.untilDelegatedWorkSettled || !quietExpired) continue;
        const latest = yield* threads
          .waitForThread({
            projectId: deps.projectId,
            threadId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the thread")));
        if (latest.run === null || latest.run.id === run.id) break;
        if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
        quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
      }
    }

    return { run, quietSince, stopEarly: false };
  });

  return { nonCompletedResult, runQuietPhase };
};
