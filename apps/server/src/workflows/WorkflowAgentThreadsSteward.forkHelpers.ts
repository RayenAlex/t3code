import {
  CommandId,
  type MessageId,
  type ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { latestRestartContinuation } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { WorkflowAgentError, type AgentResult, type AgentTurn } from "./WorkflowAgents.ts";
import {
  isPersistentDynamicToolInput,
  resolveOwnedRunLineage,
} from "./WorkflowAgentThreads.forkHelpers.ts";
import type * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";

type ThreadsService = ThreadManagement.ThreadManagementService["Service"];
type LinkedAgents = Effect.Success<typeof WorkflowAgentLinks.make>;
type FailedMapper = (reason: string) => (cause: unknown) => WorkflowAgentError;
type DefaultModelSettings = NonNullable<
  Parameters<typeof resolveNewThreadModelSelection>[0]["settings"]
>;

const INTERRUPT_CONFIRM_TIMEOUT = Duration.seconds(20);
const INTERRUPT_REASON = "Its workflow run was cancelled";

const scopedRunIds = (runs: ReadonlyArray<OrchestrationV2Run>, anchorIds: ReadonlyArray<RunId>) => {
  const lineage = new Set<RunId>(anchorIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const run of runs) {
      const parent = run.restartContinuationOfRunId;
      if (parent === undefined) continue;
      if (lineage.has(run.id) && !lineage.has(parent)) {
        lineage.add(parent);
        changed = true;
      } else if (lineage.has(parent) && !lineage.has(run.id)) {
        lineage.add(run.id);
        changed = true;
      }
    }
  }
  return lineage;
};

export const interruptStewardTurn = Effect.fnUntraced(function* (deps: {
  readonly threads: ThreadsService;
  readonly linked: LinkedAgents;
  readonly elsewhere: (environment: string | undefined) => string | undefined;
  readonly target: {
    readonly threadId: string;
    readonly turnId?: string | undefined;
  };
  readonly options?:
    | {
        readonly once?: boolean;
        readonly requireThreadIdle?: boolean;
        readonly reason?: string;
      }
    | undefined;
  readonly failed: FailedMapper;
}) {
  const { threads, linked, elsewhere, options, failed } = deps;
  const interruptReason = options?.reason ?? INTERRUPT_REASON;
  const target = deps.target;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(INTERRUPT_CONFIRM_TIMEOUT);
  const remainingMs = (label: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const left = deadline - now;
      return left > 0
        ? Effect.succeed(left)
        : Effect.fail(
            new WorkflowAgentError({
              reason: `Timed out confirming termination of ${label}; cannot guarantee writes have stopped.`,
            }),
          );
    });
  const stopAndConfirmThread = Effect.fn("WorkflowAgentThreads.stopAndConfirmThread")(function* (
    targetThreadId: ThreadId,
    requestedTurnId: RunId | undefined,
    isDescendant: boolean,
    ancestors: ReadonlySet<ThreadId>,
  ): Effect.fn.Return<"stopped" | "ended", WorkflowAgentError> {
    if (ancestors.has(targetThreadId)) return "ended" as const;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(targetThreadId);
    const shell = yield* threads
      .getThreadShell(targetThreadId)
      .pipe(Effect.mapError(failed("Could not read the thread")));
    if (shell === null || shell.deletedAt !== null) {
      if (options?.requireThreadIdle) {
        return yield* new WorkflowAgentError({
          reason: "Steward thread disappeared before termination was confirmed.",
        });
      }
      return "ended" as const;
    }
    const commandId = CommandId.make(
      `workflow:interrupt:${targetThreadId}:${requestedTurnId ?? ""}:${yield* Clock.currentTimeMillis}`,
    );
    let didStop = false;
    const anchorIds: Array<RunId> = [];
    if (requestedTurnId !== undefined) anchorIds.push(requestedTurnId);

    if (isDescendant) {
      const initial = yield* threads
        .getThreadRecords(targetThreadId, ["runs", "subagents", "providerThreads"])
        .pipe(Effect.mapError(failed("Could not read descendant thread")));
      const needsStop =
        initial.runs.some(
          (run) =>
            !ThreadManagement.isTerminalRunStatus(run.status) &&
            !(run.status === "queued" && run.queueHeld === true),
        ) ||
        initial.subagents.some((task) => isOrchestrationV2WorkActive(task.status)) ||
        initial.providerThreads.some(
          (providerThread) => (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
        );
      if (needsStop) {
        yield* threads
          .dispatch({
            type: "thread.stop",
            commandId,
            threadId: targetThreadId,
            stopDelegatedTasks: false,
            reason: interruptReason,
          })
          .pipe(Effect.mapError(failed("Could not stop descendant thread")));
        didStop = true;
      }
    } else {
      const stopped = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId: targetThreadId,
          commandId,
          reason: interruptReason,
          ...(requestedTurnId === undefined ? {} : { runId: requestedTurnId, followRestart: true }),
        })
        .pipe(
          Effect.catchTags({
            ThreadManagementThreadNotFoundError: () =>
              Effect.succeed({ type: "not_found" as const }),
            ThreadManagementRunNotFoundError: () => Effect.succeed({ type: "not_found" as const }),
          }),
          Effect.mapError(failed("Could not stop the thread")),
        );
      if (stopped.type === "not_found") {
        if (options?.requireThreadIdle) {
          return yield* new WorkflowAgentError({
            reason: "Steward turn disappeared before termination was confirmed.",
          });
        }
        return "ended" as const;
      }
      if (stopped.type === "interrupt_requested") {
        didStop = true;
        if (!anchorIds.includes(stopped.run.id)) anchorIds.push(stopped.run.id);
        const left = yield* remainingMs(`thread ${targetThreadId} run ${stopped.run.id}`);
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId: targetThreadId,
            runId: stopped.run.id,
            timeoutMs: left,
          })
          .pipe(
            Effect.catchTags({
              ThreadManagementThreadNotFoundError: () =>
                Effect.succeed({
                  threadId: targetThreadId,
                  run: null,
                  timedOut: false,
                }),
              ThreadManagementRunNotFoundError: () =>
                Effect.succeed({
                  threadId: targetThreadId,
                  run: null,
                  timedOut: false,
                }),
            }),
            Effect.mapError(failed("Could not confirm thread termination")),
          );
        if (waited.timedOut) {
          return yield* new WorkflowAgentError({
            reason: `Timed out confirming termination of thread ${targetThreadId} run ${stopped.run.id}; cannot guarantee writes have stopped.`,
          });
        }
        if (waited.run === null) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${targetThreadId} disappeared before confirming termination.`,
          });
        }
        if (!ThreadManagement.isTerminalRunStatus(waited.run.status)) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${targetThreadId} run ${waited.run.id} remained ${waited.run.status} after interrupt.`,
          });
        }
        if (!anchorIds.includes(waited.run.id)) {
          anchorIds.push(waited.run.id);
        }
      } else if (stopped.type === "already_terminal") {
        if (!anchorIds.includes(stopped.run.id)) anchorIds.push(stopped.run.id);
      }
    }

    const confirmedChildren = new Set<ThreadId>();
    const confirmedRemoteTasks = new Set<string>();
    while (true) {
      const afterSequence = yield* threads
        .getThreadEventSequence(targetThreadId)
        .pipe(Effect.mapError(failed("Could not read thread event sequence")));
      const records = yield* threads
        .getThreadRecords(
          targetThreadId,
          options?.requireThreadIdle
            ? ["runs", "subagents", "providerThreads", "turnItems"]
            : ["runs", "subagents", "providerThreads"],
          options?.requireThreadIdle
            ? {
                turnItemTypes: ["command_execution"],
                turnItemStatuses: ["pending", "running", "waiting"],
              }
            : undefined,
        )
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (records.thread.deletedAt !== null) {
        if (options?.requireThreadIdle) {
          return yield* new WorkflowAgentError({
            reason: "Steward thread disappeared before termination was confirmed.",
          });
        }
        return didStop ? ("stopped" as const) : ("ended" as const);
      }
      const lineage = anchorIds.length > 0 ? scopedRunIds(records.runs, anchorIds) : undefined;
      const activeRuns =
        lineage !== undefined
          ? records.runs.filter(
              (run) => lineage.has(run.id) && !ThreadManagement.isTerminalRunStatus(run.status),
            )
          : isDescendant
            ? records.runs.filter(
                (run) =>
                  !ThreadManagement.isTerminalRunStatus(run.status) &&
                  !(run.status === "queued" && run.queueHeld === true),
              )
            : records.runs.filter((run) => ThreadManagement.isActiveRun(run));

      const firstActiveRun = activeRuns[0];
      if (firstActiveRun !== undefined) {
        const left = yield* remainingMs(`thread ${targetThreadId} run ${firstActiveRun.id}`);
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId: targetThreadId,
            runId: firstActiveRun.id,
            timeoutMs: left,
          })
          .pipe(
            Effect.catchTags({
              ThreadManagementThreadNotFoundError: () =>
                Effect.succeed({
                  threadId: targetThreadId,
                  run: null,
                  timedOut: false,
                }),
              ThreadManagementRunNotFoundError: () =>
                Effect.succeed({
                  threadId: targetThreadId,
                  run: null,
                  timedOut: false,
                }),
            }),
            Effect.mapError(failed("Could not confirm thread termination")),
          );
        if (waited.timedOut) {
          return yield* new WorkflowAgentError({
            reason: `Timed out confirming termination of thread ${targetThreadId} run ${firstActiveRun.id}; cannot guarantee writes have stopped.`,
          });
        }
        if (waited.run !== null && !ThreadManagement.isTerminalRunStatus(waited.run.status)) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${targetThreadId} run ${waited.run.id} remained ${waited.run.status} after interrupt.`,
          });
        }
        if (waited.run !== null && lineage !== undefined && !anchorIds.includes(waited.run.id)) {
          anchorIds.push(waited.run.id);
        }
        continue;
      }

      const inScope = (runId: RunId | null | undefined) =>
        lineage === undefined || runId == null || lineage.has(runId);
      const scopedSubagents = records.subagents.filter((task) => inScope(task.runId));

      for (const task of scopedSubagents) {
        if (task.origin !== "app_owned") continue;
        if (task.childThreadId !== null) {
          if (confirmedChildren.has(task.childThreadId)) continue;
          const childOutcome = yield* stopAndConfirmThread(
            task.childThreadId,
            undefined,
            true,
            nextAncestors,
          );
          if (childOutcome === "stopped") didStop = true;
          confirmedChildren.add(task.childThreadId);
          continue;
        }
        if (task.remoteChild !== undefined) {
          if (confirmedRemoteTasks.has(task.id)) continue;
          if (isOrchestrationV2WorkActive(task.status) || task.remoteChild.stoppedThere !== true) {
            const remoteEnvironment = elsewhere(task.remoteChild.environmentId);
            const childOutcome =
              remoteEnvironment === undefined
                ? yield* stopAndConfirmThread(
                    task.remoteChild.threadId,
                    task.remoteChild.runId,
                    true,
                    nextAncestors,
                  )
                : yield* linked.interrupt(
                    task.remoteChild.threadId,
                    remoteEnvironment,
                    task.remoteChild.runId,
                    options,
                    yield* remainingMs(`remote descendant ${task.remoteChild.threadId}`),
                  );
            if (childOutcome === "stopped") didStop = true;
          }
          confirmedRemoteTasks.add(task.id);
        }
      }

      const hasActiveInlineDescendant = scopedSubagents.some(
        (task) =>
          isOrchestrationV2WorkActive(task.status) &&
          (task.origin === "provider_native" ||
            (task.childThreadId === null && task.remoteChild === undefined)),
      );
      const hasPendingBackground = records.providerThreads.some((providerThread) =>
        (providerThread.pendingBackgroundTasks ?? []).some((task) => inScope(task.runId)),
      );
      if (hasActiveInlineDescendant || hasPendingBackground) {
        const left = yield* remainingMs(`descendant work on thread ${targetThreadId}`);
        const nextEvent = yield* Stream.mergeAll(
          (["subagent.updated", "provider-thread.updated", "thread.deleted"] as const).map(
            (eventType) =>
              threads.streamStoredEventsFrom({
                threadId: targetThreadId,
                afterSequence,
                eventType,
              }),
          ),
          { concurrency: "unbounded" },
        ).pipe(
          Stream.mapError(failed("Could not wait for descendant work to terminate")),
          Stream.runHead,
          Effect.timeoutOption(Duration.millis(left)),
        );
        if (Option.isNone(nextEvent) || Option.isNone(nextEvent.value)) {
          return yield* new WorkflowAgentError({
            reason: `Timed out confirming descendant termination on thread ${targetThreadId}; cannot guarantee writes have stopped.`,
          });
        }
        continue;
      }

      if (
        options?.requireThreadIdle &&
        (records.runs.some((run) => !ThreadManagement.isTerminalRunStatus(run.status)) ||
          records.turnItems.some(
            (item) =>
              item.type === "command_execution" &&
              !item.monitor &&
              isOrchestrationV2WorkActive(item.status),
          ) ||
          records.subagents.some((task) => isOrchestrationV2WorkActive(task.status)) ||
          records.providerThreads.some((provider) => provider.pendingBackgroundTasks?.length))
      ) {
        return yield* new WorkflowAgentError({
          reason: "Cannot confirm the steward thread and its background work are idle.",
        });
      }
      return didStop ? ("stopped" as const) : ("ended" as const);
    }
  });

  return yield* stopAndConfirmThread(
    ThreadId.make(target.threadId),
    target.turnId === undefined ? undefined : (target.turnId as RunId),
    false,
    new Set(),
  );
});

const STEWARD_WORKTREE_BIND_TIMEOUT = Duration.seconds(15);
const awaitStewardWorktreePath = Effect.fn("WorkflowAgentThreads.awaitStewardWorktreePath")(
  function* (
    threads: ThreadsService,
    threadId: ThreadId,
    runId: RunId,
    requestedBranch: string | undefined,
  ) {
    const awaitsFinalBranch =
      requestedBranch === undefined || isTemporaryWorktreeBranch(requestedBranch);
    const deadline =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(STEWARD_WORKTREE_BIND_TIMEOUT);
    while (true) {
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const records = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      if (records.thread.deletedAt !== null) return undefined;
      const currentRun = records.runs.find((candidate) => candidate.id === runId);
      const preparing = currentRun?.status === "preparing";
      if (records.thread.worktreePath !== null && (!awaitsFinalBranch || !preparing)) {
        return records.thread.worktreePath;
      }
      if (!preparing) return records.thread.worktreePath ?? undefined;
      const left = deadline - (yield* Clock.currentTimeMillis);
      if (left <= 0) return undefined;
      const nextEvent = yield* Stream.mergeAll(
        (["thread.metadata-updated", "run.updated", "thread.deleted"] as const).map((eventType) =>
          threads.streamStoredEventsFrom({ threadId, afterSequence, eventType }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Stream.runHead, Effect.timeoutOption(Duration.millis(left)));
      if (Option.isNone(nextEvent) || Option.isNone(nextEvent.value)) return undefined;
    }
  },
);

export const resolveStewardLaunchWorktreePath = (input: {
  readonly threads: ThreadsService;
  readonly shouldAwait: boolean;
  readonly worktreePath: string | null;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly branch: string | undefined;
}): Effect.Effect<string | undefined, never> =>
  input.shouldAwait
    ? awaitStewardWorktreePath(input.threads, input.threadId, input.runId, input.branch).pipe(
        Effect.orElseSucceed(() => undefined),
      )
    : Effect.succeed(input.worktreePath ?? undefined);

export const isStewardThreadModelMismatch = (input: {
  readonly shell: {
    readonly workflowRun?:
      | { readonly environmentId: string; readonly workflow: string; readonly runId: string }
      | null
      | undefined;
    readonly modelSelection: { readonly instanceId: string; readonly model: string };
  };
  readonly model: { readonly instanceId: string; readonly model: string } | undefined;
  readonly originRunId: string;
  readonly here: string;
}): boolean =>
  input.shell.workflowRun?.environmentId !== input.here ||
  input.shell.workflowRun.workflow !== "chief-steward" ||
  input.shell.workflowRun.runId !== input.originRunId ||
  input.shell.modelSelection.instanceId !== input.model?.instanceId ||
  input.shell.modelSelection.model !== input.model.model;

export const findStewardReminderTurnId = Effect.fnUntraced(function* (deps: {
  readonly threads: ThreadsService;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly reminderFor: string;
  readonly failed: FailedMapper;
}) {
  const { threads, threadId, messageId, failed } = deps;
  const { runs } = yield* threads
    .getThreadRecords(threadId, ["runs"])
    .pipe(Effect.mapError(failed("Could not check the pending steward receipt")));
  const sent = runs.find((candidate) => candidate.userMessageId === messageId);
  if (sent) return sent.id;
  const original = runs.find((candidate) => candidate.id === deps.reminderFor);
  if (
    !original ||
    original.status !== "completed" ||
    original.output !== undefined ||
    runs.some(
      (candidate) =>
        !ThreadManagement.isTerminalRunStatus(candidate.status) ||
        (candidate.ordinal > original.ordinal && candidate.outputSchema !== undefined),
    )
  ) {
    return deps.reminderFor;
  }
  return undefined;
});

export const withStewardReceiptOutput = Effect.fnUntraced(function* (deps: {
  readonly threads: ThreadsService;
  readonly failed: FailedMapper;
  readonly turn: AgentTurn;
  readonly result: AgentResult;
}) {
  const { threads, failed, turn, result } = deps;
  if (
    turn.receiptFor === undefined ||
    result.ending !== "completed" ||
    result.output !== undefined
  ) {
    return result;
  }
  const { runs } = yield* threads
    .getThreadRecords(ThreadId.make(turn.threadId), ["runs"], {
      runIds: [turn.receiptFor as RunId],
    })
    .pipe(Effect.mapError(failed("Could not check the original steward receipt")));
  const original = runs.find((run) => run.id === turn.receiptFor);
  return original?.status === "completed" && original.output !== undefined
    ? { ...result, output: original.output.value }
    : result;
});

export const stewardThreadProgress = Effect.fnUntraced(function* (
  deps: {
    readonly threads: ThreadsService;
    readonly here: string;
    readonly failed: FailedMapper;
  },
  turn: AgentTurn,
  runId: string,
  since: number,
) {
  const { threads, here, failed } = deps;
  const threadId = ThreadId.make(turn.threadId);
  const { thread, runs, messages, subagents, providerThreads } = yield* threads
    .getThreadRecords(threadId, ["runs", "messages", "subagents", "providerThreads"], {
      messageRoles: ["user"],
    })
    .pipe(Effect.mapError(failed("Could not review development activity")));
  const original = runs.find((candidate) => candidate.id === turn.turnId);
  if (
    !original ||
    thread.deletedAt !== null ||
    thread.workflowRun?.environmentId !== here ||
    thread.workflowRun.workflow !== "chief-steward" ||
    thread.workflowRun.runId !== runId
  )
    return undefined;
  const anchor = latestRestartContinuation(runs, original);
  const { ownedRunIds, activeOwnedRun } = resolveOwnedRunLineage(
    runs,
    anchor,
    original.id,
    messages,
  );
  const pending = providerThreads.flatMap((provider) =>
    (provider.pendingBackgroundTasks ?? []).filter(
      (task) => task.runId !== undefined && ownedRunIds.has(task.runId),
    ),
  );
  const ownedChildren = subagents.filter(
    (task) => task.runId !== null && ownedRunIds.has(task.runId),
  );
  const background =
    ownedChildren.some(subagentHoldsCompletion) || backgroundWorkHoldsCompletion(pending);
  if ((!activeOwnedRun && !background) || pending.some((task) => task.needsUserAction))
    return undefined;
  const { turnItems } = yield* threads
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [...ownedRunIds],
      turnItemTypes: [
        "file_change",
        "command_execution",
        "dynamic_tool",
        "approval_request",
        "user_input_request",
      ],
    })
    .pipe(Effect.mapError(failed("Could not review development progress")));
  const now = yield* Clock.currentTimeMillis;
  const recent = (time: DateTime.Utc | null) =>
    time != null && DateTime.toEpochMillis(time) > since && DateTime.toEpochMillis(time) <= now;
  let progress = ownedChildren.some(
    (task) => task.status === "completed" && recent(task.completedAt),
  );
  for (const item of turnItems) {
    if (item.type === "approval_request" || item.type === "user_input_request") {
      if (isOrchestrationV2WorkActive(item.status)) return undefined;
      continue;
    }
    if (
      (item.type === "command_execution" &&
        (item.monitor || item.outputIndicatesFailure || (item.exitCode ?? 0) !== 0)) ||
      (item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input))
    )
      continue;
    if (item.status === "completed" && recent(item.completedAt)) progress = true;
  }
  if (progress) return "progress" as const;
  return background ? ("background" as const) : undefined;
});

export const stewardThreadContext = Effect.fnUntraced(function* (
  deps: {
    readonly threads: ThreadsService;
    readonly projects: ProjectService.ProjectService["Service"];
    readonly providers: ProviderRegistry.ProviderRegistry["Service"];
    readonly projectDefaults: (
      projectId: ProjectId,
    ) => Effect.Effect<DefaultModelSettings, WorkflowAgentError>;
    readonly projectIdOf: (project: string) => Effect.Effect<ProjectId, WorkflowAgentError>;
    readonly here: string;
    readonly failed: FailedMapper;
  },
  project: string,
  thread: string | undefined,
) {
  const { threads, projects, providers, projectDefaults, projectIdOf, here, failed } = deps;
  const projectId = yield* projectIdOf(project);
  const found = yield* projects
    .getById(projectId)
    .pipe(Effect.mapError(failed("Could not read project")));
  if (Option.isNone(found)) return yield* new WorkflowAgentError({ reason: "Unknown project" });
  const defaults = yield* projectDefaults(projectId);
  const available = yield* providers.getProviders;
  const shell =
    thread === undefined
      ? null
      : yield* threads
          .getThreadShell(ThreadId.make(thread))
          .pipe(Effect.mapError(failed("Could not resolve steward thread")));
  if (thread !== undefined && (shell === null || shell.deletedAt !== null)) {
    return yield* new WorkflowAgentError({
      reason: "Steward thread no longer exists",
    });
  }
  if (thread !== undefined && shell?.projectId !== projectId) {
    return yield* new WorkflowAgentError({
      reason: "Steward thread belongs to another project",
    });
  }
  return {
    projectRoot: found.value.workspaceRoot,
    providers: available,
    fallback:
      resolveNewThreadModelSelection({
        defaultSelection: defaults.defaultModelSelection,
        fallbackSelection: defaults.fallbackModelSelection,
        providers: available,
        settings: defaults,
        projectId,
        now: DateTime.toEpochMillis(yield* DateTime.now),
      }).selection ?? undefined,
    ...(shell
      ? {
          threadModel: shell.modelSelection,
          threadPath: shell.worktreePath,
          threadBranch: shell.branch,
          threadRunId:
            shell.workflowRun?.environmentId === here &&
            shell.workflowRun.workflow === "chief-steward"
              ? shell.workflowRun.runId
              : null,
          threadActive:
            shell.activeRunId !== null ||
            (shell.runningSubagentCount ?? 0) > 0 ||
            (shell.pendingBackgroundTasks?.length ?? 0) > 0,
        }
      : {}),
  };
});
