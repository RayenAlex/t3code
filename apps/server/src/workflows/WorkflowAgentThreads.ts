// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  isOrchestrationV2WorkActive,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { OrchestratorCommandRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import {
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import { noteReference } from "./runReferences.ts";
import { type IssueAddress, linkedPullRequestReferences, WorkflowForge } from "./WorkflowForge.ts";
import { withoutRoutineSpans } from "@t3tools/shared/observability";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
const ISSUE_LINK_TIMEOUT = Duration.seconds(30);
const INTERRUPT_CONFIRM_TIMEOUT = Duration.seconds(20);
const INTERRUPT_REASON = "Its workflow run was cancelled";

// A message refused before it was stored says why (such as its length), so the script can fix it.
const isRejected = Schema.is(OrchestratorCommandRejectedError);
const isLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const refusalOf = (cause: unknown): string | undefined =>
  isRejected(cause)
    ? typeof cause.cause === "string"
      ? cause.cause
      : undefined
    : isLaunchError(cause)
      ? refusalOf(cause.cause)
      : undefined;

const failed = (reason: string) => (cause: unknown) =>
  new WorkflowAgentError({
    reason: `${reason}: ${refusalOf(cause) ?? (cause instanceof Error ? cause.message : String(cause))}`,
  });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const linked = yield* WorkflowAgentLinks.make;
  const forge = yield* WorkflowForge;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const scope = yield* Effect.scope;
  // The step records its turn only once `start` returns, so a slow or down tracker must not
  // hold that up or cost the step its agent.
  const showIssue = (issue: IssueAddress | undefined, threadId: string) =>
    issue === undefined
      ? Effect.void
      : forge.issues.read(issue).pipe(
          Effect.flatMap((detail) =>
            threadIssues.link({
              threadId: ThreadId.make(threadId),
              ref: {
                projectId: detail.projectId,
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              },
              url: detail.url,
              displayKey: detail.displayKey,
              title: detail.title,
              source: "agent",
            }),
          ),
          Effect.timeout(ISSUE_LINK_TIMEOUT),
          Effect.catch((error) =>
            Effect.logWarning("Could not link a workflow agent's thread to its issue", {
              threadId,
              cause: error,
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.logWarning("Stopped linking a workflow agent's thread to its issue", {
              threadId,
            }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
  // What the agent opened or linked while it worked is part of what its step touched.
  const noteLinked = (threadId: ThreadId, sinceMillis: number | undefined) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : Effect.forEach(linkedPullRequestReferences(shell, sinceMillis), noteReference, {
              discard: true,
            }),
      ),
      Effect.ignore,
    );
  const here = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** The linked environment a step names, or nothing when it names this one. */
  const elsewhere = (environment: string | undefined) =>
    environment === here ? undefined : environment;

  // Thread, message and command ids all derive from the step's key, so a start that is asked for
  // again after a crash finds the turn it already started.
  const idOf = Effect.fn("WorkflowAgentThreads.idOf")(function* (key: string) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(key))
      .pipe(Effect.mapError(failed("Could not derive the turn's id")));
    return `workflow:${Hex.encode(hash)}`;
  });

  const projectDefaults = Effect.fn("WorkflowAgentThreads.projectDefaults")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new WorkflowAgentError({ reason: `Project ${projectId} was not found.` });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings")),
    );
    return resolveProjectSettings(current, projectId, project.value).settings;
  });

  const projectIdOf = Effect.fn("WorkflowAgentThreads.projectIdOf")(function* (project: string) {
    if (!isProjectPath(project)) return ProjectId.make(project);
    const found = yield* projects
      .getByWorkspaceRoot(project)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(found)) {
      return yield* new WorkflowAgentError({
        reason: `No project is registered at ${project}.`,
      });
    }
    return found.value.id;
  });

  const agents = WorkflowAgents.of({
    start: Effect.fn("WorkflowAgentThreads.start")(function* (input) {
      const id = yield* idOf(input.key);
      const environment = elsewhere(input.environment);
      if (environment !== undefined) return yield* linked.start(input, environment, id, here);
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const outputSchema =
        input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };

      if (input.thread !== undefined) {
        if (input.launch !== undefined) return yield* launchOnContinue;
        const threadId = ThreadId.make(input.thread);
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread to continue")));
        if (shell === null || shell.deletedAt !== null) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${input.thread} no longer exists, so it cannot be continued.`,
          });
        }
        if (
          input.steward &&
          (shell.workflowRun?.runId !== input.origin.runId ||
            shell.modelSelection.instanceId !== input.model?.instanceId ||
            shell.modelSelection.model !== input.model.model)
        ) {
          return yield* new WorkflowAgentError({ reason: "Steward thread or model changed." });
        }
        const sent = yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            text: input.prompt,
            attachments: [],
            mode: "queue",
            ...outputSchema,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.mapError(failed("Could not send to the thread")));
        yield* showIssue(input.issue, threadId);
        return {
          threadId,
          turnId: sent.run.id,
          ...(input.steward && shell.worktreePath ? { worktreePath: shell.worktreePath } : {}),
        };
      }

      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
        });
      }
      const projectId = yield* projectIdOf(input.project);
      const defaults = yield* projectDefaults(projectId);
      const modelSelection: ModelSelection | undefined =
        input.model === undefined
          ? (resolveNewThreadModelSelection({
              defaultSelection: defaults.defaultModelSelection,
              fallbackSelection: defaults.fallbackModelSelection,
              providers: yield* providers.getProviders,
              settings: defaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection ?? undefined)
          : {
              instanceId: ProviderInstanceId.make(input.model.instanceId),
              model: input.model.model,
              ...(input.model.options === undefined ? {} : { options: input.model.options }),
            };
      if (modelSelection === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Project ${input.project} has no default model. Give the agent step a \`model\`.`,
        });
      }
      const launched = yield* launches
        .launch({
          commandId,
          threadId: ThreadId.make(id),
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode: input.launch?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: input.launch?.interactionMode ?? "default",
          workspaceStrategy: input.launch?.workspace ?? { type: "root" },
          initialMessage: { messageId, text: input.prompt, attachments: [], ...outputSchema },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId: here, ...input.origin },
        })
        .pipe(Effect.mapError(failed("Could not start the thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${launched.threadId} started without a turn for its first message.`,
        });
      }
      yield* showIssue(input.issue, launched.threadId);
      return {
        threadId: launched.threadId,
        turnId: run.id,
        ...(input.steward && launched.projection.thread.worktreePath
          ? { worktreePath: launched.projection.thread.worktreePath }
          : {}),
      };
    }),
    result: Effect.fn("WorkflowAgentThreads.result")(function* (turn, options) {
      const environment = elsewhere(turn.environment);
      if (environment !== undefined) return yield* linked.result(turn, environment, options);
      const threadId = ThreadId.make(turn.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${turn.threadId} no longer exists.`,
        });
      }
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let quietSince = -1;
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId,
            runId: turn.turnId as RunId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn")));
        let run = waited.run;
        if (waited.timedOut || run === null) continue;
        // The agent may have ended its turn to wait for something that will wake it.
        const quiet = options?.quiet;
        const owes = (candidate: NonNullable<typeof waited.run>) =>
          candidate.status === "completed" &&
          candidate.outputSchema !== undefined &&
          candidate.output === undefined;
        while (owes(run)) {
          if (quiet === undefined) break;
          const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: run.id,
              untilOutput: true,
              timeoutMs: Duration.toMillis(quiet),
            })
            .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
          if (owed.run === null) break;
          run = owed.run;
          if (!owed.timedOut) continue;
          // Quiet is counted from the thread's last turn, so one under way is waited out first.
          const latest = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
          if (latest.run === null || latest.run.id === run.id) break;
          if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
          quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
        }
        yield* noteLinked(threadId, turn.startedAt);
        if (run.status !== "completed") {
          // Interrupted or cancelled is someone stopping it; the rest is the turn dying.
          const ending = run.status === "failed" ? ("failed" as const) : ("stopped" as const);
          return { ending, detail: run.status, reply: "" };
        }
        const records = yield* threads
          .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [run.id],
            turnItemRunId: run.id,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
          })
          .pipe(Effect.mapError(failed("Could not read the turn's reply")));
        return {
          ending: "completed" as const,
          detail: "",
          reply: subagentResultForRun(records, run).text,
          ...(run.output === undefined ? {} : { output: run.output.value }),
        };
      }
    }),
    interrupt: Effect.fn("WorkflowAgentThreads.interrupt")(function* (target, options) {
      const environment = elsewhere(target.environment);
      if (environment !== undefined)
        return yield* linked.interrupt(target.threadId, environment, target.turnId, options);
      const deadline =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(INTERRUPT_CONFIRM_TIMEOUT);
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
      const scopedRunIds = (
        runs: ReadonlyArray<OrchestrationV2Run>,
        anchorIds: ReadonlyArray<RunId>,
      ) => {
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
      const stopAndConfirmThread = Effect.fn("WorkflowAgentThreads.stopAndConfirmThread")(
        function* (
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
          if (shell === null || shell.deletedAt !== null) return "ended" as const;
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
                  reason: INTERRUPT_REASON,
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
                reason: INTERRUPT_REASON,
                ...(requestedTurnId === undefined
                  ? {}
                  : { runId: requestedTurnId, followRestart: true }),
              })
              .pipe(
                Effect.catchTags({
                  ThreadManagementThreadNotFoundError: () =>
                    Effect.succeed({ type: "not_found" as const }),
                  ThreadManagementRunNotFoundError: () =>
                    Effect.succeed({ type: "not_found" as const }),
                }),
                Effect.mapError(failed("Could not stop the thread")),
              );
            if (stopped.type === "not_found") return "ended" as const;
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
              .getThreadRecords(targetThreadId, ["runs", "subagents", "providerThreads"])
              .pipe(Effect.mapError(failed("Could not read the thread")));
            if (records.thread.deletedAt !== null) {
              return didStop ? ("stopped" as const) : ("ended" as const);
            }
            const lineage =
              anchorIds.length > 0 ? scopedRunIds(records.runs, anchorIds) : undefined;
            const activeRuns =
              lineage !== undefined
                ? records.runs.filter(
                    (run) =>
                      lineage.has(run.id) && !ThreadManagement.isTerminalRunStatus(run.status),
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
              if (
                waited.run !== null &&
                lineage !== undefined &&
                !anchorIds.includes(waited.run.id)
              ) {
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
                if (
                  isOrchestrationV2WorkActive(task.status) ||
                  task.remoteChild.stoppedThere !== true
                ) {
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

            return didStop ? ("stopped" as const) : ("ended" as const);
          }
        },
      );

      return yield* stopAndConfirmThread(
        ThreadId.make(target.threadId),
        target.turnId === undefined ? undefined : (target.turnId as RunId),
        false,
        new Set(),
      );
    }),
  });
  // Thread launches and sends are user work, not engine bookkeeping, so they are never sampled.
  return WorkflowAgents.of({
    stewardContext: Effect.fn("WorkflowAgentThreads.stewardContext")(function* (project, thread) {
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
        ...(shell ? { threadModel: shell.modelSelection, threadPath: shell.worktreePath } : {}),
      };
    }),
    start: Effect.fnUntraced(function* (input) {
      return yield* withoutRoutineSpans(agents.start(input));
    }),
    result: Effect.fnUntraced(function* (turn, options) {
      return yield* withoutRoutineSpans(agents.result(turn, options));
    }),
    interrupt: Effect.fnUntraced(function* (target, options) {
      return yield* withoutRoutineSpans(agents.interrupt(target, options));
    }),
  });
});

export const layer = Layer.effect(WorkflowAgents, make);
