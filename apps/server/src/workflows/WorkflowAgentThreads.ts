// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  monitorUpdateRunIds,
  subagentHoldsCompletion,
} from "@t3tools/provider-core/server/subagentProjection";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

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
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Stream from "effect/Stream";
import {
  cancelledBeforeStart,
  latestRestartContinuation,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import { classifyStewardProviderFailure } from "./StewardModels.ts";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
const ISSUE_LINK_TIMEOUT = Duration.seconds(30);
const INTERRUPT_CONFIRM_TIMEOUT = Duration.seconds(20);
const STEWARD_WORKTREE_BIND_TIMEOUT = Duration.seconds(15);
const STEWARD_DYNAMIC_DEFAULT_QUIET_MS = Duration.toMillis(Duration.minutes(3));
const STEWARD_DYNAMIC_COMMAND_GRACE_MS = Duration.toMillis(Duration.minutes(5));
const STEWARD_DYNAMIC_COMMAND_EXIT_TAIL_MS = Duration.toMillis(Duration.seconds(30));
const MAX_FAILURE_DIAGNOSTIC_CHARS = 300;
const INTERRUPT_REASON = "Its workflow run was cancelled";

const DYNAMIC_QUIET_EVENT_TYPES = [
  "run.output-submitted",
  "run.created",
  "run.updated",
  "provider-thread.updated",
  "turn-item.updated",
  "subagent.updated",
  "thread.deleted",
] as const;

function compactDiagnosticText(
  value: string,
  maxChars = MAX_FAILURE_DIAGNOSTIC_CHARS,
): string | undefined {
  const normalized = value.replaceAll(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  if (normalized.length <= maxChars) return normalized;
  const last = normalized.charCodeAt(maxChars - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 2 : maxChars - 1;
  return `${normalized.slice(0, end)}…`;
}

function formatProviderFailureDiagnostic(
  failure: OrchestrationV2ProviderFailure,
): string | undefined {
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
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  return Reflect.get(input, "persistent") === true;
}

function isAttributedWakeRun(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ownedRunIds: ReadonlySet<RunId>,
): boolean {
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
    // Plain user/system messages are independent thread turns, never wakes of an earlier run.
    return false;
  }
  return hasWakeProvenance;
}

function resolveOwnedRunLineage(
  runs: ReadonlyArray<OrchestrationV2Run>,
  anchorRun: OrchestrationV2Run,
  requestedRunId: RunId,
  laterUserMessages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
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
}

function isRelevantDynamicQuietEvent(
  stored: OrchestrationV2StoredEvent,
  targetRunId: RunId,
  receiptFor: string | undefined,
  ownedRunIds: ReadonlySet<RunId>,
  hasActiveCommandGrace: boolean,
): boolean {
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
      // Ignore in-flight log refreshes while an attributed command is already being graced.
      if (hasActiveCommandGrace && isOrchestrationV2WorkActive(item.status)) return false;
      return true;
    }
    default:
      return false;
  }
}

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

  const awaitStewardWorktreePath = Effect.fn("WorkflowAgentThreads.awaitStewardWorktreePath")(
    function* (threadId: ThreadId, runId: RunId, requestedBranch: string | undefined) {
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
          (shell.workflowRun?.environmentId !== here ||
            shell.workflowRun.workflow !== "chief-steward" ||
            shell.workflowRun.runId !== input.origin.runId ||
            shell.modelSelection.instanceId !== input.model?.instanceId ||
            shell.modelSelection.model !== input.model.model)
        ) {
          return yield* new WorkflowAgentError({ reason: "Steward thread or model changed." });
        }
        if (input.stewardReminderFor !== undefined) {
          const { runs } = yield* threads
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.mapError(failed("Could not check the pending steward receipt")));
          const sent = runs.find((candidate) => candidate.userMessageId === messageId);
          if (sent) return { threadId, turnId: sent.id };
          const original = runs.find((candidate) => candidate.id === input.stewardReminderFor);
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
            return { threadId, turnId: input.stewardReminderFor };
          }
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
      const worktreePath =
        input.steward &&
        launched.projection.thread.worktreePath === null &&
        input.launch?.workspace?.type === "worktree"
          ? yield* awaitStewardWorktreePath(
              launched.threadId,
              run.id,
              input.launch.workspace.branch,
            ).pipe(Effect.orElseSucceed(() => undefined))
          : (launched.projection.thread.worktreePath ?? undefined);
      return {
        threadId: launched.threadId,
        turnId: run.id,
        ...(input.steward && worktreePath ? { worktreePath } : {}),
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
      const waitDelegatedSettled = Effect.fnUntraced(function* (runId: RunId) {
        while (true) {
          const settled = yield* threads
            .waitForThread({
              projectId: shell.projectId,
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
              ): item is Extract<
                OrchestrationV2TurnItem,
                { readonly type: "run_interrupt_result" }
              > =>
                item.runId === targetRun.id &&
                item.type === "run_interrupt_result" &&
                item.status !== "cancelled",
            )
            .toSorted((left, right) => right.ordinal - left.ordinal)[0];
          const interruptRequest = interruptRecords.turnItems
            .filter(
              (
                item,
              ): item is Extract<
                OrchestrationV2TurnItem,
                { readonly type: "run_interrupt_request" }
              > =>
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
                .pipe(Effect.mapError(failed("Could not read the thread's wake messages"))))
                .messages;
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
        if (waited.timedOut || waited.run === null) continue;
        let run: OrchestrationV2Run = waited.run;
        // The agent may have ended its turn to wait for something that will wake it.
        const dynamicQuiet = options?.dynamicQuiet === true;
        const quietMs =
          options?.quiet !== undefined
            ? Duration.isFinite(options.quiet)
              ? Duration.toMillis(options.quiet)
              : 0
            : dynamicQuiet
              ? STEWARD_DYNAMIC_DEFAULT_QUIET_MS
              : 0;
        const owes = (candidate: NonNullable<typeof waited.run>) =>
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
                    projectId: shell.projectId,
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
              yield* noteLinked(threadId, turn.startedAt);
              return yield* nonCompletedResult(state.latestOwnedTerminalRun);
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
                  yield* noteLinked(threadId, turn.startedAt);
                  return yield* nonCompletedResult(ownedState.latestOwnedTerminalRun);
                }
              }
              const ordinal = settled.resultRun?.ordinal ?? run.ordinal;
              if (quietExpired && ordinal <= quietSince) break;
              quietSince = ordinal;
            }
            if (!owes(run)) break;
            const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
              .waitForThread({
                projectId: shell.projectId,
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
                projectId: shell.projectId,
                threadId,
                timeoutMs: Duration.toMillis(WAIT_SLICE),
              })
              .pipe(Effect.mapError(failed("Could not wait for the thread")));
            if (latest.run === null || latest.run.id === run.id) break;
            if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
            quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
          }
        }
        yield* noteLinked(threadId, turn.startedAt);
        if (run.status !== "completed") {
          if (dynamicQuiet || options?.untilDelegatedWorkSettled) {
            return yield* nonCompletedResult(run);
          }
          const ending = run.status === "failed" ? ("failed" as const) : ("stopped" as const);
          const records = yield* threads
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemRunId: run.id,
              turnItemTypes: ["error"],
            })
            .pipe(Effect.mapError(failed("Could not read the turn's failure")), Effect.result);
          if (Result.isFailure(records)) {
            // A stopped turn only needs the detail for display. A failed turn needs it to decide
            // whether to start another turn.
            if (ending === "stopped") return { ending, detail: run.status, reply: "" };
            return { ending: "unreadable" as const, detail: records.failure.reason, reply: "" };
          }
          const items = records.success.turnItems;
          const error = items.findLast((item) => item.type === "error")?.failure.message;
          const limited = latestRootProviderFailure(run, items)?.class === "usage_limit";
          return {
            ending,
            detail: error ? `${run.status}: ${error}` : run.status,
            reply: "",
            ...(limited ? { usageLimited: true } : {}),
          };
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
    stewardProgress: Effect.fn("WorkflowAgentThreads.stewardProgress")(
      function* (turn, runId, since) {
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
          time != null &&
          DateTime.toEpochMillis(time) > since &&
          DateTime.toEpochMillis(time) <= now;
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
      },
    ),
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
    }),
    start: Effect.fnUntraced(function* (input) {
      return yield* withoutRoutineSpans(agents.start(input));
    }),
    result: Effect.fnUntraced(function* (turn, options) {
      const result = yield* withoutRoutineSpans(agents.result(turn, options));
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
    }),
    interrupt: Effect.fnUntraced(function* (target, options) {
      return yield* withoutRoutineSpans(agents.interrupt(target, options));
    }),
  });
});

export const layer = Layer.effect(WorkflowAgents, make);
