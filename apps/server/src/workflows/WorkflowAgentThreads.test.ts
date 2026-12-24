import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE } from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

interface SimulatedThread {
  readonly projectId: ProjectId;
  readonly workflowRunId?: string;
  deletedAt: DateTime.Utc | null;
  runs: Array<{
    readonly id: RunId;
    readonly ordinal?: number;
    readonly rootNodeId?: NodeId | null;
    status:
      | "preparing"
      | "starting"
      | "running"
      | "waiting"
      | "queued"
      | "completed"
      | "failed"
      | "cancelled"
      | "interrupted"
      | "rolled_back";
    readonly restartContinuationOfRunId?: RunId;
    readonly queueHeld?: boolean;
    readonly activeAttemptId?: string | null;
    readonly startedAt?: DateTime.Utc | null;
    completedAt?: DateTime.Utc | null;
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    output?: { readonly value: unknown; readonly submittedAt: string } | undefined;
    readonly modelSelection?: { readonly instanceId: string; readonly model: string };
  }>;
  readonly assistantTextByRun?: Record<string, string>;
  userMessages?: Array<{
    readonly id: string;
    readonly runId: RunId | null;
    readonly text?: string;
    readonly createdBy?: "user" | "agent" | "system";
    readonly notification?: {
      readonly source: {
        readonly kind: "command" | "monitor" | "background_task" | "system";
      };
      readonly sourceRunId?: RunId;
      readonly outcome: "completed" | "failed" | "cancelled" | "updated";
      readonly summary: string;
    };
    readonly delegatedCompletion?: {
      readonly parentRunId: RunId;
      readonly generation: number;
      readonly taskIds: ReadonlyArray<NodeId>;
    };
  }>;
  turnItems?: Array<Record<string, unknown>>;
  subagents: Array<{
    readonly id: NodeId;
    readonly runId: RunId | null;
    readonly origin: "provider_native" | "app_owned";
    readonly childThreadId: ThreadId | null;
    readonly remoteChild?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly label: string;
      readonly runId?: RunId;
      readonly stoppedThere?: boolean;
    };
    status:
      | "idle"
      | "pending"
      | "running"
      | "waiting"
      | "completed"
      | "failed"
      | "cancelled"
      | "interrupted";
    completedAt?: DateTime.Utc | null;
    completionDelivery?: {
      readonly state: "pending" | "claimed" | "delivered" | "disposed";
      readonly observedByRunId: RunId | null;
    };
  }>;
  pendingBackgroundTasks: Array<{
    readonly taskId: string;
    readonly kind?: "command" | "monitor" | "subagent" | "background_task";
    readonly runId?: RunId | null;
    readonly awaited?: true;
    readonly itemId?: TurnItemId;
    readonly nativeItemId?: string;
  }>;
}

interface SimulatedStoredEvent {
  readonly sequence: number;
  readonly event: {
    readonly threadId: ThreadId;
    readonly type: string;
    readonly payload?: unknown;
  };
}

const makeHarness = (input: {
  readonly threads: Record<string, SimulatedThread>;
  readonly onInterruptThread?: (
    req: ThreadManagement.ThreadManagementInterruptInput,
  ) => Effect.Effect<ThreadManagement.ThreadManagementInterruptResult>;
  readonly onWaitForThread?: (
    req: ThreadManagement.ThreadManagementWaitInput,
  ) => Effect.Effect<ThreadManagement.ThreadManagementWaitResult>;
  readonly onDispatch?: (command: unknown) => Effect.Effect<unknown>;
  readonly onStreamEvents?: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: string;
  }) => Stream.Stream<unknown>;
  readonly peerAnswers?: Record<string, Array<unknown>>;
}) => {
  const state = new Map(Object.entries(input.threads));
  const dispatches: Array<unknown> = [];
  const storedEvents: Array<SimulatedStoredEvent> = [];
  const eventListeners = new Set<(stored: SimulatedStoredEvent) => void>();
  const emitEvent = (
    threadId: ThreadId,
    event: { readonly type: string; readonly payload?: unknown },
  ) => {
    const stored: SimulatedStoredEvent = {
      sequence: storedEvents.length + 1,
      event: { threadId, ...event },
    };
    storedEvents.push(stored);
    for (const listener of eventListeners) {
      listener(stored);
    }
    return stored.sequence;
  };
  const peerCalls: Array<{
    readonly environmentId: string;
    readonly tool: string;
    readonly args: Record<string, unknown>;
  }> = [];
  const peerQueue = new Map(
    Object.entries(input.peerAnswers ?? {}).map(([tool, list]) => [tool, [...list]]),
  );

  const threadManagementStub: Partial<ThreadManagement.ThreadManagementService["Service"]> = {
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        const entry = state.get(threadId);
        if (entry === undefined) return null;
        return {
          id: threadId,
          projectId: entry.projectId,
          deletedAt: entry.deletedAt,
        } as never;
      }),
    getThreadEventSequence: (threadId) =>
      Effect.sync(() => {
        let latest = 0;
        for (const stored of storedEvents) {
          if (stored.event.threadId === threadId) latest = stored.sequence;
        }
        return latest;
      }),
    getThreadRecords: (threadId, _fields, filter) =>
      Effect.sync(() => {
        const entry = state.get(threadId);
        if (entry === undefined) {
          return {
            thread: { id: threadId, deletedAt: DateTime.makeUnsafe(0) },
            runs: [],
            messages: [],
            turnItems: [],
            providerTurns: [],
            subagents: [],
            providerThreads: [],
          } as never;
        }
        const assistantMessages = Object.entries(entry.assistantTextByRun ?? {}).map(
          ([runId, text]) => ({
            id: `msg-${runId}`,
            runId,
            role: "assistant" as const,
            text,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          }),
        );
        const userMessages = (entry.userMessages ?? []).map((message) => ({
          id: message.id,
          runId: message.runId,
          role: "user" as const,
          text: message.text ?? "",
          createdBy: message.createdBy ?? "user",
          createdAt: DateTime.makeUnsafe(0),
          updatedAt: DateTime.makeUnsafe(0),
          ...(message.notification === undefined ? {} : { notification: message.notification }),
          ...(message.delegatedCompletion === undefined
            ? {}
            : { delegatedCompletion: message.delegatedCompletion }),
        }));
        const allMessages = [...userMessages, ...assistantMessages].filter((message) => {
          if (filter?.messageRoles !== undefined && !filter.messageRoles.includes(message.role)) {
            return false;
          }
          if (
            filter?.messageRunIds !== undefined &&
            (message.runId === null || !filter.messageRunIds.includes(message.runId as RunId))
          ) {
            return false;
          }
          return true;
        });
        const turnItems = (entry.turnItems ?? []).filter((item) => {
          if (filter?.turnItemRunId !== undefined && item.runId !== filter.turnItemRunId) {
            return false;
          }
          if (
            filter?.turnItemRunIds !== undefined &&
            !filter.turnItemRunIds.includes((item.runId ?? null) as RunId | null)
          ) {
            return false;
          }
          if (
            filter?.turnItemTypes !== undefined &&
            !filter.turnItemTypes.includes(item.type as never)
          ) {
            return false;
          }
          if (
            filter?.turnItemStatuses !== undefined &&
            !filter.turnItemStatuses.includes(item.status as never)
          ) {
            return false;
          }
          return true;
        });
        return {
          thread: {
            id: threadId,
            projectId: entry.projectId,
            deletedAt: entry.deletedAt,
            ...(entry.workflowRunId
              ? {
                  workflowRun: {
                    environmentId: "env-local",
                    workflow: "chief-steward",
                    runId: entry.workflowRunId,
                  },
                }
              : {}),
          },
          runs: entry.runs,
          messages: allMessages,
          turnItems,
          providerTurns: [],
          subagents: entry.subagents,
          providerThreads: [
            {
              id: "pt-1",
              pendingBackgroundTasks: entry.pendingBackgroundTasks,
            },
          ],
        } as never;
      }),
    interruptThread: (req) =>
      input.onInterruptThread !== undefined
        ? (input.onInterruptThread(req) as never)
        : Effect.sync(() => {
            const entry = state.get(req.threadId);
            const run =
              req.runId !== undefined
                ? entry?.runs.find((candidate) => candidate.id === req.runId)
                : entry?.runs.find((candidate) =>
                    ["preparing", "starting", "running", "waiting"].includes(candidate.status),
                  );
            if (run === undefined) return { type: "no_active_run" } as const;
            if (ThreadManagement.isTerminalRunStatus(run.status)) {
              return { type: "already_terminal", run } as never;
            }
            return { type: "interrupt_requested", run, dispatch: { sequence: 1 } } as never;
          }),
    waitForThread: (req) =>
      input.onWaitForThread !== undefined
        ? (input.onWaitForThread(req) as never)
        : Effect.sync(() => {
            const entry = state.get(req.threadId);
            const run =
              req.runId !== undefined
                ? (entry?.runs.find((candidate) => candidate.id === req.runId) ?? null)
                : (entry?.runs.at(-1) ?? null);
            const settled = run === null || ThreadManagement.isTerminalRunStatus(run.status);
            return { threadId: req.threadId, run: run as never, timedOut: !settled };
          }),
    dispatch: (command) =>
      Effect.suspend(() => {
        dispatches.push(command);
        return input.onDispatch !== undefined
          ? (input.onDispatch(command) as never)
          : Effect.succeed({ sequence: 1, storedEvents: [] } as never);
      }),
    streamStoredEventsFrom: (req) =>
      (input.onStreamEvents !== undefined
        ? input.onStreamEvents(req)
        : Stream.callback<SimulatedStoredEvent>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const matches = (stored: SimulatedStoredEvent) =>
                  (req?.threadId === undefined || stored.event.threadId === req.threadId) &&
                  (req?.afterSequence === undefined || stored.sequence > req.afterSequence) &&
                  (req?.eventType === undefined || stored.event.type === req.eventType);
                for (const stored of storedEvents) {
                  if (matches(stored)) Queue.offerUnsafe(queue, stored);
                }
                const listener = (stored: SimulatedStoredEvent) => {
                  if (matches(stored)) Queue.offerUnsafe(queue, stored);
                };
                eventListeners.add(listener);
                return listener;
              }),
              (listener) => Effect.sync(() => void eventListeners.delete(listener)),
            ),
          )) as never,
  };
  const threadManagementLayer = Layer.succeed(
    ThreadManagement.ThreadManagementService,
    threadManagementStub as ThreadManagement.ThreadManagementService["Service"],
  );

  const peerClientLayer = Layer.succeed(
    PeerMcpClient.PeerMcpClient,
    PeerMcpClient.PeerMcpClient.of({
      call: (req) =>
        Effect.suspend(() => {
          peerCalls.push({
            environmentId: req.environmentId,
            tool: req.tool,
            args: req.arguments,
          });
          const next = peerQueue.get(req.tool)?.shift();
          return Effect.succeed(next as never);
        }),
    }),
  );

  const layer = WorkflowAgentThreads.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        threadManagementLayer,
        Layer.succeed(
          ThreadLaunch.ThreadLaunchService,
          {} as unknown as ThreadLaunch.ThreadLaunchService["Service"],
        ),
        Layer.succeed(
          ProjectService.ProjectService,
          {} as unknown as ProjectService.ProjectService["Service"],
        ),
        ProviderRegistry.layerEmpty,
        Layer.orDie(ServerSettings.layerTest()),
        NodeCrypto.layer,
        peerClientLayer,
        Layer.succeed(PeerLinks.PeerLinks, {
          disabled: undefined,
        } as unknown as PeerLinks.PeerLinks["Service"]),
        Layer.succeed(WorkflowForge, unavailable),
        Layer.succeed(
          ThreadIssueService.ThreadIssueService,
          {} as unknown as ThreadIssueService.ThreadIssueService["Service"],
        ),
        Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local")),
          } as never),
        ),
      ),
    ),
  );

  return { state, dispatches, peerCalls, emitEvent, layer };
};

const projectId = ProjectId.make("proj-1");
const parentThread = ThreadId.make("thread-parent");
const childThread = ThreadId.make("thread-child");
const runParent = RunId.make("run-parent");
const runChild = RunId.make("run-child");

it.effect(
  "development reviews count fresh work only from the owned turn and stop at a human request",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(900_000);
      const thread: SimulatedThread = {
        projectId,
        workflowRunId: "steward",
        deletedAt: null,
        runs: [
          { id: runParent, ordinal: 1, status: "running" },
          { id: runChild, ordinal: 2, status: "completed" },
        ],
        subagents: [],
        pendingBackgroundTasks: [],
        turnItems: [
          {
            type: "file_change",
            runId: runChild,
            status: "completed",
            completedAt: DateTime.makeUnsafe(880_000),
          },
          {
            type: "command_execution",
            runId: runParent,
            status: "completed",
            completedAt: DateTime.makeUnsafe(20_000),
          },
          {
            type: "command_execution",
            runId: runParent,
            monitor: true,
            status: "running",
            updatedAt: DateTime.makeUnsafe(899_999),
          },
        ],
      };
      const harness = makeHarness({ threads: { [parentThread]: thread } });
      yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents;
        const review = (runId = "steward") =>
          agents.stewardProgress!({ threadId: parentThread, turnId: runParent }, runId, 300_000);
        assert.isUndefined(yield* review());
        thread.pendingBackgroundTasks.push({
          taskId: "build",
          kind: "command",
          runId: runParent,
          awaited: true,
        });
        assert.strictEqual(yield* review(), "background");
        thread.turnItems!.push({
          type: "file_change",
          runId: runParent,
          status: "completed",
          completedAt: DateTime.makeUnsafe(840_000),
        });
        assert.strictEqual(yield* review(), "progress");
        assert.isUndefined(yield* review("another-run"));
        thread.turnItems!.push({ type: "approval_request", runId: runParent, status: "waiting" });
        assert.isUndefined(yield* review());
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("local interrupt_requested waits for terminal receipt before returning stopped", () =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const harness = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "running" }],
          subagents: [],
          pendingBackgroundTasks: [],
        },
      },
      onWaitForThread: (req) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(waiting, undefined);
          yield* Deferred.await(release);
          const run = harness.state.get(req.threadId)!.runs[0]!;
          return { threadId: req.threadId, run: run as never, timedOut: false };
        }),
    });

    const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(harness.layer), Effect.forkChild);

    yield* Deferred.await(waiting);
    assert.isUndefined(fiber.pollUnsafe());

    harness.state.get(parentThread)!.runs[0]!.status = "interrupted";
    yield* Deferred.succeed(release, undefined);

    assert.strictEqual(yield* Fiber.join(fiber), "stopped");
  }),
);

it.effect("local interrupt_requested fails closed when confirmation times out", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "running" }],
          subagents: [],
          pendingBackgroundTasks: [],
        },
      },
      onWaitForThread: (req) =>
        Effect.succeed({
          threadId: req.threadId,
          run: harness.state.get(req.threadId)!.runs[0] as never,
          timedOut: true,
        }),
    });

    const error = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(harness.layer), Effect.flip);

    assert.match(error.reason, /Timed out confirming termination/);
  }),
);

it.effect("local interrupt stops and confirms active app-owned child threads", () =>
  Effect.gen(function* () {
    const childWaiting = yield* Deferred.make<void>();
    const releaseChild = yield* Deferred.make<void>();
    const harness = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "completed" }],
          subagents: [
            {
              id: NodeId.make("sub-1"),
              runId: runParent,
              origin: "app_owned",
              childThreadId: childThread,
              status: "running",
            },
          ],
          pendingBackgroundTasks: [],
        },
        [childThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runChild, status: "running" }],
          subagents: [],
          pendingBackgroundTasks: [],
        },
      },
      onWaitForThread: (req) =>
        Effect.gen(function* () {
          if (req.threadId === childThread) {
            yield* Deferred.succeed(childWaiting, undefined);
            yield* Deferred.await(releaseChild);
          }
          const run = harness.state.get(req.threadId)!.runs[0]!;
          return { threadId: req.threadId, run: run as never, timedOut: false };
        }),
    });

    const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(harness.layer), Effect.forkChild);

    yield* Deferred.await(childWaiting);
    assert.isUndefined(fiber.pollUnsafe());
    assert.isTrue(
      harness.dispatches.some(
        (cmd) =>
          typeof cmd === "object" &&
          cmd !== null &&
          (cmd as { type?: string; threadId?: string }).type === "thread.stop" &&
          (cmd as { type?: string; threadId?: string }).threadId === childThread,
      ),
    );

    harness.state.get(childThread)!.runs[0]!.status = "interrupted";
    harness.state.get(parentThread)!.subagents[0]!.status = "interrupted";
    yield* Deferred.succeed(releaseChild, undefined);

    assert.strictEqual(yield* Fiber.join(fiber), "stopped");
  }),
);

it.effect("local interrupt fails closed if an app-owned child thread does not terminate", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "interrupted" }],
          subagents: [
            {
              id: NodeId.make("sub-1"),
              runId: runParent,
              origin: "app_owned",
              childThreadId: childThread,
              status: "running",
            },
          ],
          pendingBackgroundTasks: [],
        },
        [childThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runChild, status: "running" }],
          subagents: [],
          pendingBackgroundTasks: [],
        },
      },
      onWaitForThread: (req) =>
        Effect.succeed({
          threadId: req.threadId,
          run: harness.state.get(req.threadId)!.runs[0] as never,
          timedOut: req.threadId === childThread,
        }),
    });

    const error = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(harness.layer), Effect.flip);

    assert.match(error.reason, /Timed out confirming termination/);
  }),
);

it.effect("local interrupt waits for provider-native subagents and fails closed on timeout", () =>
  Effect.gen(function* () {
    const settled = yield* Deferred.make<void>();
    const harness = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "running" }],
          subagents: [
            {
              id: NodeId.make("native-1"),
              runId: runParent,
              origin: "provider_native",
              childThreadId: null,
              status: "running",
            },
          ],
          pendingBackgroundTasks: [],
        },
      },
      onWaitForThread: (req) =>
        Effect.sync(() => {
          const run = harness.state.get(req.threadId)!.runs[0]!;
          run.status = "interrupted";
          return { threadId: req.threadId, run: run as never, timedOut: false };
        }),
      onStreamEvents: (req) =>
        req?.eventType === "subagent.updated"
          ? Stream.fromEffect(
              Deferred.await(settled).pipe(
                Effect.map(() => ({ event: { type: "subagent.updated" } })),
              ),
            )
          : Stream.never,
    });

    const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(harness.layer), Effect.forkChild);

    yield* TestClock.adjust("5 seconds");
    assert.isUndefined(fiber.pollUnsafe());

    harness.state.get(parentThread)!.subagents[0]!.status = "interrupted";
    yield* Deferred.succeed(settled, undefined);

    assert.strictEqual(yield* Fiber.join(fiber), "stopped");

    const hanging = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "interrupted" }],
          subagents: [],
          pendingBackgroundTasks: [{ taskId: "bg-1", runId: runParent }],
        },
      },
      onStreamEvents: () => Stream.never,
    });

    const hungFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(hanging.layer), Effect.flip, Effect.forkChild);

    yield* TestClock.adjust("25 seconds");
    const error = yield* Fiber.join(hungFiber);
    assert.match(error.reason, /Timed out confirming descendant termination/);
  }),
);

it.effect("local interrupt confirms remote delegated descendants via linked peer", () =>
  Effect.gen(function* () {
    const remoteThreadId = ThreadId.make("remote-child-thread");
    const remoteRunId = RunId.make("remote-child-run");
    const harness = makeHarness({
      threads: {
        [parentThread]: {
          projectId,
          deletedAt: null,
          runs: [{ id: runParent, status: "interrupted" }],
          subagents: [
            {
              id: NodeId.make("remote-1"),
              runId: runParent,
              origin: "app_owned",
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: remoteThreadId,
                label: "Remote worker",
                runId: remoteRunId,
                stoppedThere: false,
              },
              status: "running",
            },
          ],
          pendingBackgroundTasks: [],
        },
      },
      peerAnswers: {
        t3_thread_interrupt: [
          { threadId: remoteThreadId, runId: remoteRunId, status: "interrupt_requested" },
        ],
        t3_thread_wait: [
          {
            threadId: remoteThreadId,
            runId: remoteRunId,
            status: "interrupted",
            timedOut: false,
            resultRun: { runId: remoteRunId, status: "interrupted" },
          },
        ],
      },
    });

    const outcome = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.interrupt({ threadId: parentThread, turnId: runParent }),
    ).pipe(Effect.provide(harness.layer));

    assert.strictEqual(outcome, "stopped");
    assert.deepStrictEqual(
      harness.peerCalls.map((call) => [call.environmentId, call.tool]),
      [
        ["env-remote", "t3_thread_interrupt"],
        ["env-remote", "t3_thread_wait"],
      ],
    );
  }),
);

it.effect(
  "local interrupt returns ended for missing, deleted, or clean already-terminal threads",
  () =>
    Effect.gen(function* () {
      const deletedThread = ThreadId.make("thread-deleted");
      const harness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [{ id: runParent, status: "completed" }],
            subagents: [],
            pendingBackgroundTasks: [],
          },
          [deletedThread]: {
            projectId,
            deletedAt: DateTime.makeUnsafe(1),
            runs: [{ id: runParent, status: "running" }],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });

      const results = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        Effect.all([
          agents.interrupt({ threadId: "missing-thread", turnId: runParent }),
          agents.interrupt({ threadId: deletedThread, turnId: runParent }),
          agents.interrupt({ threadId: parentThread, turnId: runParent }),
        ]),
      ).pipe(Effect.provide(harness.layer));

      assert.deepStrictEqual(results, ["ended", "ended", "ended"]);
      harness.state.get(parentThread)!.runs.push({ id: runChild, status: "running" });
      const idle = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        Effect.forEach(["missing-thread", deletedThread, parentThread], (threadId) =>
          Effect.isSuccess(
            agents.interrupt({ threadId, turnId: runParent }, { requireThreadIdle: true }),
          ),
        ),
      ).pipe(Effect.provide(harness.layer));
      assert.deepStrictEqual(idle, [false, false, false]);
      assert.strictEqual(harness.state.get(parentThread)!.runs.at(-1)?.status, "running");
      const parent = harness.state.get(parentThread)!;
      parent.runs[1]!.status = "completed";
      const command = { type: "command_execution", status: "running", runId: runChild };
      parent.turnItems = [command];
      const confirmed = Effect.flatMap(WorkflowAgents, (agents) =>
        Effect.isSuccess(
          agents.interrupt(
            { threadId: parentThread, turnId: runParent },
            { requireThreadIdle: true },
          ),
        ),
      ).pipe(Effect.provide(harness.layer));
      assert.isFalse(yield* confirmed);
      command.status = "completed";
      assert.isTrue(yield* confirmed);
    }),
);

it.effect(
  "local result waits past quiet while run-scoped background work is active and preserves original run output",
  () =>
    Effect.gen(function* () {
      const delegatedWaiting = yield* Deferred.make<void>();
      const releaseDelegated = yield* Deferred.make<void>();
      const waitCalls: Array<ThreadManagement.ThreadManagementWaitInput> = [];
      const followUpRun = RunId.make("run-followup");
      const harness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "waiting for background tests" },
            subagents: [],
            pendingBackgroundTasks: [{ taskId: "bg-test", runId: runParent }],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            waitCalls.push(req);
            const runs = harness.state.get(req.threadId)!.runs;
            const original = runs[0]!;
            if (req.untilDelegatedWorkSettled) {
              yield* Deferred.succeed(delegatedWaiting, undefined);
              yield* Deferred.await(releaseDelegated);
              const followUp = runs[1]!;
              return {
                threadId: req.threadId,
                run: original as never,
                resultRun: followUp as never,
                timedOut: false,
              };
            }
            return { threadId: req.threadId, run: original as never, timedOut: false };
          }),
      });

      const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.seconds(30), untilDelegatedWorkSettled: true },
        ),
      ).pipe(Effect.provide(harness.layer), Effect.forkChild);

      yield* Deferred.await(delegatedWaiting);
      yield* TestClock.adjust("60 seconds");
      assert.isUndefined(fiber.pollUnsafe());

      const threadState = harness.state.get(parentThread)!;
      threadState.runs[0]!.output = {
        value: { commitSha: "abc1234" },
        submittedAt: "2026-12-14T10:00:48.000Z",
      };
      threadState.runs.push({
        id: followUpRun,
        ordinal: 2,
        status: "completed",
        activeAttemptId: null,
        modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      });
      threadState.pendingBackgroundTasks = [];
      yield* Deferred.succeed(releaseDelegated, undefined);

      const outcome = yield* Fiber.join(fiber);
      assert.deepStrictEqual(outcome, {
        ending: "completed",
        detail: "",
        reply: "waiting for background tests",
        output: { commitSha: "abc1234" },
      });
      assert.isTrue(
        waitCalls.some(
          (call) => call.runId === runParent && call.untilDelegatedWorkSettled === true,
        ),
      );
    }),
);

it.effect(
  "local result accepts delayed cross-turn output within quiet and settles the follow-up turn before returning",
  () =>
    Effect.gen(function* () {
      const waitingOutput = yield* Deferred.make<void>();
      const releaseOutput = yield* Deferred.make<void>();
      const postOutputWaiting = yield* Deferred.make<void>();
      const releasePostOutput = yield* Deferred.make<void>();
      let delegatedCalls = 0;
      const followUpRun = RunId.make("run-followup-2");
      const harness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "first turn ended" },
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            const runs = harness.state.get(req.threadId)!.runs;
            const original = runs[0]!;
            if (req.untilDelegatedWorkSettled) {
              delegatedCalls += 1;
              if (delegatedCalls === 1) {
                return {
                  threadId: req.threadId,
                  run: original as never,
                  resultRun: original as never,
                  timedOut: false,
                };
              }
              yield* Deferred.succeed(postOutputWaiting, undefined);
              yield* Deferred.await(releasePostOutput);
              return {
                threadId: req.threadId,
                run: original as never,
                resultRun: runs[1] as never,
                timedOut: false,
              };
            }
            if (req.untilOutput) {
              yield* Deferred.succeed(waitingOutput, undefined);
              yield* Deferred.await(releaseOutput);
              return { threadId: req.threadId, run: original as never, timedOut: false };
            }
            return { threadId: req.threadId, run: original as never, timedOut: false };
          }),
      });

      const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.seconds(30), untilDelegatedWorkSettled: true },
        ),
      ).pipe(Effect.provide(harness.layer), Effect.forkChild);

      yield* Deferred.await(waitingOutput);
      const threadState = harness.state.get(parentThread)!;
      threadState.runs[0]!.output = {
        value: { commitSha: "def5678" },
        submittedAt: "2026-12-14T10:00:48.000Z",
      };
      threadState.runs.push({
        id: followUpRun,
        ordinal: 2,
        status: "running",
        activeAttemptId: null,
        modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      });
      yield* Deferred.succeed(releaseOutput, undefined);

      yield* Deferred.await(postOutputWaiting);
      assert.isUndefined(fiber.pollUnsafe());

      threadState.runs[1]!.status = "completed";
      yield* Deferred.succeed(releasePostOutput, undefined);

      const outcome = yield* Fiber.join(fiber);
      assert.deepStrictEqual(outcome, {
        ending: "completed",
        detail: "",
        reply: "first turn ended",
        output: { commitSha: "def5678" },
      });
      assert.strictEqual(delegatedCalls, 2);
    }),
);

it.effect(
  "local result waits via untilDelegatedWorkSettled if a wake turn is still active when quiet expires",
  () =>
    Effect.gen(function* () {
      const afterQuietWaiting = yield* Deferred.make<void>();
      const releaseAfterQuiet = yield* Deferred.make<void>();
      let delegatedCalls = 0;
      const followUpRun = RunId.make("run-followup-3");
      const harness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "waiting" },
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            const runs = harness.state.get(req.threadId)!.runs;
            const original = runs[0]!;
            if (req.untilDelegatedWorkSettled) {
              delegatedCalls += 1;
              if (delegatedCalls === 1) {
                return {
                  threadId: req.threadId,
                  run: original as never,
                  resultRun: original as never,
                  timedOut: false,
                };
              }
              yield* Deferred.succeed(afterQuietWaiting, undefined);
              yield* Deferred.await(releaseAfterQuiet);
              return {
                threadId: req.threadId,
                run: original as never,
                resultRun: runs[1] as never,
                timedOut: false,
              };
            }
            if (req.untilOutput) {
              yield* Effect.sleep(Duration.millis(req.timeoutMs));
              return { threadId: req.threadId, run: original as never, timedOut: true };
            }
            return { threadId: req.threadId, run: original as never, timedOut: false };
          }),
      });

      const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.seconds(30), untilDelegatedWorkSettled: true },
        ),
      ).pipe(Effect.provide(harness.layer), Effect.forkChild);

      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(afterQuietWaiting);
      assert.isUndefined(fiber.pollUnsafe());

      const threadState = harness.state.get(parentThread)!;
      threadState.runs[0]!.output = {
        value: { commitSha: "999aaaa" },
        submittedAt: "2026-12-14T10:01:05.000Z",
      };
      threadState.runs.push({
        id: followUpRun,
        ordinal: 2,
        status: "completed",
        activeAttemptId: null,
        modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      });
      yield* Deferred.succeed(releaseAfterQuiet, undefined);

      const outcome = yield* Fiber.join(fiber);
      assert.deepStrictEqual(outcome, {
        ending: "completed",
        detail: "",
        reply: "waiting",
        output: { commitSha: "999aaaa" },
      });
      assert.strictEqual(delegatedCalls, 2);
    }),
);

it.effect(
  "local result ends bounded without output after quiet and leaves non-quiet waits unchanged",
  () =>
    Effect.gen(function* () {
      const calls: Array<ThreadManagement.ThreadManagementWaitInput> = [];
      const harness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "forgot output" },
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            calls.push(req);
            const original = harness.state.get(req.threadId)!.runs[0]!;
            if (req.untilOutput) {
              yield* Effect.sleep(Duration.millis(req.timeoutMs));
              return { threadId: req.threadId, run: original as never, timedOut: true };
            }
            return {
              threadId: req.threadId,
              run: original as never,
              ...(req.untilDelegatedWorkSettled ? { resultRun: original as never } : {}),
              timedOut: false,
            };
          }),
      });

      const boundedFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.seconds(30), untilDelegatedWorkSettled: true },
        ),
      ).pipe(Effect.provide(harness.layer), Effect.forkChild);

      yield* TestClock.adjust("30 seconds");
      const bounded = yield* Fiber.join(boundedFiber);
      assert.deepStrictEqual(bounded, {
        ending: "completed",
        detail: "",
        reply: "forgot output",
      });
      assert.strictEqual(calls.filter((call) => call.untilOutput === true).length, 1);

      calls.length = 0;
      const immediate = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        Effect.all([
          agents.result({ threadId: parentThread, turnId: runParent }),
          agents.result({ threadId: parentThread, turnId: runParent }, { quiet: Duration.zero }),
        ]),
      ).pipe(Effect.provide(harness.layer));
      assert.deepStrictEqual(immediate, [
        { ending: "completed", detail: "", reply: "forgot output" },
        { ending: "completed", detail: "", reply: "forgot output" },
      ]);
      assert.isFalse(
        calls.some((call) => call.untilOutput === true || call.untilDelegatedWorkSettled === true),
      );
    }),
);

it.effect(
  "dynamicQuiet graces a 4-minute run-attributed unawaited command and accepts output from the wake inside the 30s tail window",
  () =>
    Effect.gen(function* () {
      const t0 = 1_000_000;
      yield* TestClock.setTime(t0);
      const commandItemId = TurnItemId.make("ti-cmd-4m");
      const wakeRunId = RunId.make("run-wake-4m");
      const rootNodeId = NodeId.make("node-parent");
      const wakeReady = yield* Deferred.make<void>();
      const releaseWake = yield* Deferred.make<void>();
      let delegatedCalls = 0;

      const harness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                rootNodeId,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "started test suite" },
            userMessages: [],
            turnItems: [
              {
                id: commandItemId,
                type: "command_execution",
                runId: runParent,
                nodeId: rootNodeId,
                status: "running",
                input: "vp test run",
                startedAt: DateTime.makeUnsafe(t0 - 5_000),
                completedAt: null,
                updatedAt: DateTime.makeUnsafe(t0),
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [
              { taskId: "cmd-4m", kind: "command", runId: runParent, itemId: commandItemId },
            ],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            const runs = harness.state.get(req.threadId)!.runs;
            const original = runs[0]!;
            if (req.untilDelegatedWorkSettled) {
              delegatedCalls += 1;
              const wake = runs[1];
              if (wake !== undefined && wake.status === "running") {
                yield* Deferred.succeed(wakeReady, undefined);
                yield* Deferred.await(releaseWake);
                return {
                  threadId: req.threadId,
                  run: original as never,
                  resultRun: wake as never,
                  timedOut: false,
                };
              }
              return {
                threadId: req.threadId,
                run: original as never,
                resultRun: (wake ?? original) as never,
                timedOut: false,
              };
            }
            return { threadId: req.threadId, run: original as never, timedOut: false };
          }),
      });

      const fiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          {
            quiet: Duration.minutes(3),
            untilDelegatedWorkSettled: true,
            dynamicQuiet: true,
          },
        ),
      ).pipe(Effect.provide(harness.layer), Effect.forkChild);

      // Past the 3-minute default quiet while the 4-minute command is still running.
      yield* TestClock.adjust("210 seconds");
      assert.isUndefined(fiber.pollUnsafe());

      // In-flight log refreshes must neither settle early nor break waiting.
      const threadState = harness.state.get(parentThread)!;
      threadState.turnItems![0]!.updatedAt = DateTime.makeUnsafe(t0 + 210_000);
      harness.emitEvent(parentThread, {
        type: "turn-item.updated",
        payload: threadState.turnItems![0],
      });
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("30 seconds");
      assert.isUndefined(fiber.pollUnsafe());

      // Command exits at exactly 4 minutes; 30s notification tail window begins.
      const exitAt = DateTime.makeUnsafe(t0 + 240_000);
      threadState.turnItems![0]!.status = "completed";
      threadState.turnItems![0]!.completedAt = exitAt;
      threadState.turnItems![0]!.updatedAt = exitAt;
      threadState.pendingBackgroundTasks = [];
      harness.emitEvent(parentThread, {
        type: "turn-item.updated",
        payload: threadState.turnItems![0],
      });
      harness.emitEvent(parentThread, { type: "provider-thread.updated" });
      yield* TestClock.adjust(0);

      yield* TestClock.adjust("15 seconds");
      assert.isUndefined(fiber.pollUnsafe());

      // Wake run arrives inside the 30s tail window and submits the receipt.
      threadState.runs.push({
        id: wakeRunId,
        ordinal: 2,
        rootNodeId: NodeId.make("node-wake"),
        status: "running",
        activeAttemptId: null,
        startedAt: DateTime.makeUnsafe(t0 + 255_000),
        completedAt: null,
        modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      });
      threadState.userMessages!.push({
        id: "msg-wake-4m",
        runId: wakeRunId,
        createdBy: "agent",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "vp test run finished",
        },
      });
      harness.emitEvent(parentThread, { type: "run.created" });

      yield* Deferred.await(wakeReady);
      threadState.runs[0]!.output = {
        value: { commitSha: "4m-ok" },
        submittedAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 260_000)),
      };
      threadState.runs[1]!.status = "completed";
      threadState.runs[1]!.completedAt = DateTime.makeUnsafe(t0 + 260_000);
      yield* Deferred.succeed(releaseWake, undefined);

      const outcome = yield* Fiber.join(fiber);
      assert.deepStrictEqual(outcome, {
        ending: "completed",
        detail: "",
        reply: "started test suite",
        output: { commitSha: "4m-ok" },
      });
      assert.strictEqual(delegatedCalls, 2);
    }),
);

it.effect(
  "dynamicQuiet closes 30s after command exit, caps daemons at 5m, ignores unattributed commands, and never delays submitted receipts or non-dynamicQuiet waits",
  () =>
    Effect.gen(function* () {
      const t0 = 2_000_000;
      yield* TestClock.setTime(t0);

      // 1) 4-minute attributed command exits without wake -> closes at 4m30s, not 5m.
      const tailHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 1_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "command exited without wake" },
            subagents: [],
            pendingBackgroundTasks: [{ taskId: "cmd-tail", kind: "command", runId: runParent }],
          },
        },
      });
      const tailFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(tailHarness.layer), Effect.forkChild);

      yield* TestClock.adjust("4 minutes");
      assert.isUndefined(tailFiber.pollUnsafe());
      tailHarness.state.get(parentThread)!.pendingBackgroundTasks = [];
      tailHarness.emitEvent(parentThread, { type: "provider-thread.updated" });
      yield* TestClock.adjust(0);

      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(tailFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(tailFiber), {
        ending: "completed",
        detail: "",
        reply: "command exited without wake",
      });

      // 2) Early exit at 1m does not shorten the normal 3m base quiet.
      const t1 = 3_000_000;
      yield* TestClock.setTime(t1);
      const earlyExitHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t1 - 1_000),
                completedAt: DateTime.makeUnsafe(t1),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "short command" },
            subagents: [],
            pendingBackgroundTasks: [{ taskId: "cmd-short", kind: "command", runId: runParent }],
          },
        },
      });
      const earlyFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(earlyExitHarness.layer), Effect.forkChild);

      yield* TestClock.adjust("1 minute");
      earlyExitHarness.state.get(parentThread)!.pendingBackgroundTasks = [];
      earlyExitHarness.emitEvent(parentThread, { type: "provider-thread.updated" });
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("35 seconds");
      assert.isUndefined(earlyFiber.pollUnsafe());
      yield* TestClock.adjust("85 seconds");
      assert.deepStrictEqual(yield* Fiber.join(earlyFiber), {
        ending: "completed",
        detail: "",
        reply: "short command",
      });

      // 3) Persistent dev server + repeated log/provider refreshes are strictly capped at 5m.
      const t2 = 4_000_000;
      yield* TestClock.setTime(t2);
      const daemonItemId = TurnItemId.make("ti-dev-server");
      const daemonHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t2 - 1_000),
                completedAt: DateTime.makeUnsafe(t2),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "dev server left running" },
            turnItems: [
              {
                id: daemonItemId,
                type: "command_execution",
                runId: runParent,
                status: "running",
                input: "vp run dev",
                startedAt: DateTime.makeUnsafe(t2 - 500),
                completedAt: null,
                updatedAt: DateTime.makeUnsafe(t2),
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [
              { taskId: "dev-server", kind: "command", runId: runParent, itemId: daemonItemId },
            ],
          },
        },
      });
      const daemonFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(daemonHarness.layer), Effect.forkChild);

      for (const offsetSec of [60, 120, 180, 240, 285]) {
        yield* TestClock.adjust(offsetSec === 285 ? "45 seconds" : "60 seconds");
        assert.isUndefined(daemonFiber.pollUnsafe());
        daemonHarness.emitEvent(parentThread, {
          type: "turn-item.updated",
          payload: daemonHarness.state.get(parentThread)!.turnItems![0],
        });
        daemonHarness.emitEvent(parentThread, { type: "provider-thread.updated" });
        yield* TestClock.adjust(0);
      }
      yield* TestClock.adjust("14 seconds");
      assert.isUndefined(daemonFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(daemonFiber), {
        ending: "completed",
        detail: "",
        reply: "dev server left running",
      });

      // 4) Unattributed or foreign-run commands do not extend past 3m.
      const t3 = 5_000_000;
      yield* TestClock.setTime(t3);
      const foreignRunId = RunId.make("run-earlier");
      const unattributedHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: foreignRunId,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t3 - 60_000),
                completedAt: DateTime.makeUnsafe(t3 - 30_000),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
              {
                id: runParent,
                ordinal: 2,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t3 - 10_000),
                completedAt: DateTime.makeUnsafe(t3),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "no own commands" },
            subagents: [],
            pendingBackgroundTasks: [
              { taskId: "cmd-no-run", kind: "command" },
              { taskId: "cmd-foreign", kind: "command", runId: foreignRunId },
            ],
          },
        },
      });
      const unattributedFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(unattributedHarness.layer), Effect.forkChild);

      yield* TestClock.adjust("179 seconds");
      assert.isUndefined(unattributedFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(unattributedFiber), {
        ending: "completed",
        detail: "",
        reply: "no own commands",
      });

      // 5) Already-submitted receipt returns immediately even with an active attributed command.
      const submittedHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                completedAt: DateTime.makeUnsafe(t3),
                outputSchema: { type: "object" },
                output: {
                  value: { commitSha: "instant" },
                  submittedAt: "2026-12-14T10:00:00.000Z",
                },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "done with dev server" },
            subagents: [],
            pendingBackgroundTasks: [{ taskId: "cmd-dev", kind: "command", runId: runParent }],
          },
        },
      });
      const immediateReceipt = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(submittedHarness.layer));
      assert.deepStrictEqual(immediateReceipt, {
        ending: "completed",
        detail: "",
        reply: "done with dev server",
        output: { commitSha: "instant" },
      });

      // 6) Without dynamicQuiet===true, active unawaited commands do NOT extend quiet past 3m.
      const nonDynamicHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                completedAt: DateTime.makeUnsafe(t3),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "legacy fixed quiet" },
            subagents: [],
            pendingBackgroundTasks: [{ taskId: "cmd-legacy", kind: "command", runId: runParent }],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            const original = nonDynamicHarness.state.get(req.threadId)!.runs[0]!;
            if (req.untilOutput) {
              yield* Effect.sleep(Duration.millis(req.timeoutMs));
              return { threadId: req.threadId, run: original as never, timedOut: true };
            }
            return {
              threadId: req.threadId,
              run: original as never,
              ...(req.untilDelegatedWorkSettled ? { resultRun: original as never } : {}),
              timedOut: false,
            };
          }),
      });
      const nonDynamicFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true },
        ),
      ).pipe(Effect.provide(nonDynamicHarness.layer), Effect.forkChild);

      yield* TestClock.adjust("3 minutes");
      assert.deepStrictEqual(yield* Fiber.join(nonDynamicFiber), {
        ending: "completed",
        detail: "",
        reply: "legacy fixed quiet",
      });
    }),
);

it.effect(
  "a reminder accepts the original receipt promptly and keeps its remaining quiet on restart",
  () =>
    Effect.gen(function* () {
      const reminderId = RunId.make("remind-once");
      const turn = { threadId: parentThread, turnId: reminderId, receiptFor: runParent };
      const options = {
        quiet: Duration.minutes(2),
        untilDelegatedWorkSettled: true,
        dynamicQuiet: true,
      };
      const thread: SimulatedThread = {
        projectId,
        deletedAt: null,
        runs: [runParent, reminderId].map((id, index) => ({
          id,
          ordinal: index + 1,
          status: "completed",
          activeAttemptId: null,
          completedAt: DateTime.makeUnsafe(index * 200_000),
          outputSchema: { type: "object" },
        })),
        subagents: [],
        pendingBackgroundTasks: [{ taskId: "daemon", kind: "command", runId: reminderId }],
      };
      const harness = makeHarness({ threads: { [parentThread]: thread } });
      const watch = Effect.flatMap(WorkflowAgents, (agents) => agents.result(turn, options)).pipe(
        Effect.provide(harness.layer),
      );
      yield* TestClock.setTime(310_000);
      const first = yield* Effect.forkChild(watch);
      yield* TestClock.adjust("9 seconds");
      assert.isUndefined(first.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.isDefined(first.pollUnsafe());
      assert.isUndefined((yield* Fiber.join(first)).output);

      yield* TestClock.setTime(310_000);
      const replay = yield* Effect.forkChild(watch);
      yield* TestClock.adjust("1 second");
      thread.runs[0]!.output = {
        value: { late: true },
        submittedAt: DateTime.formatIso(DateTime.makeUnsafe(311_000)),
      };
      harness.emitEvent(parentThread, {
        type: "run.output-submitted",
        payload: { runId: runParent },
      });
      assert.deepStrictEqual((yield* Fiber.join(replay)).output, { late: true });
    }),
);

it.effect(
  "dynamicQuiet deducts elapsed restart time from owned turn completion, tracked background settlement, and persisted post-exit command tail",
  () =>
    Effect.gen(function* () {
      const t0 = 10_000_000;

      // 1) Restart 2m after turn completed -> waits only the remaining 1m.
      yield* TestClock.setTime(t0 + 120_000);
      const restartPlain = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "restarted after 2m" },
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const plainFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(restartPlain.layer), Effect.forkChild);

      yield* TestClock.adjust("59 seconds");
      assert.isUndefined(plainFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(plainFiber), {
        ending: "completed",
        detail: "",
        reply: "restarted after 2m",
      });

      // 2) Restart 3m30s after turn completed with no active commands -> returns immediately.
      yield* TestClock.setTime(t0 + 210_000);
      const expiredOutcome = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(restartPlain.layer));
      assert.deepStrictEqual(expiredOutcome, {
        ending: "completed",
        detail: "",
        reply: "restarted after 2m",
      });

      // 3) Tracked subagent finished at T0+10m; restart at T0+11m -> waits remaining 2m from settlement.
      yield* TestClock.setTime(t0 + 660_000);
      const restartTracked = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "tracked work settled at 10m" },
            subagents: [
              {
                id: NodeId.make("sub-tracked"),
                runId: runParent,
                origin: "app_owned",
                childThreadId: childThread,
                status: "completed",
                completedAt: DateTime.makeUnsafe(t0 + 600_000),
                completionDelivery: { state: "delivered", observedByRunId: null },
              },
            ],
            pendingBackgroundTasks: [],
          },
        },
      });
      const trackedFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(restartTracked.layer), Effect.forkChild);

      yield* TestClock.adjust("119 seconds");
      assert.isUndefined(trackedFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(trackedFiber), {
        ending: "completed",
        detail: "",
        reply: "tracked work settled at 10m",
      });

      // 4) Attributed 4-minute command exited at T0+4m; restart at T0+4m10s -> waits remaining 20s tail.
      yield* TestClock.setTime(t0 + 250_000);
      const restartTail = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 5_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "restarted in tail" },
            turnItems: [
              {
                id: TurnItemId.make("ti-cmd-restarted"),
                type: "command_execution",
                runId: runParent,
                status: "completed",
                input: "vp test run",
                startedAt: DateTime.makeUnsafe(t0 - 1_000),
                completedAt: DateTime.makeUnsafe(t0 + 240_000),
                updatedAt: DateTime.makeUnsafe(t0 + 240_000),
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const tailRestartFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(restartTail.layer), Effect.forkChild);

      yield* TestClock.adjust("19 seconds");
      assert.isUndefined(tailRestartFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(tailRestartFiber), {
        ending: "completed",
        detail: "",
        reply: "restarted in tail",
      });

      // 5) Tracked background work running live until T0+10m anchors quiet to settlement (10m..13m).
      yield* TestClock.setTime(t0);
      const settledWaiting = yield* Deferred.make<void>();
      const releaseSettled = yield* Deferred.make<void>();
      const liveTracked = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "live tracked bg settled at 10m" },
            subagents: [],
            pendingBackgroundTasks: [
              { taskId: "bg-tracked", kind: "background_task", runId: runParent },
            ],
          },
        },
        onWaitForThread: (req) =>
          Effect.gen(function* () {
            const original = liveTracked.state.get(req.threadId)!.runs[0]!;
            if (req.untilDelegatedWorkSettled) {
              yield* Deferred.succeed(settledWaiting, undefined);
              yield* Deferred.await(releaseSettled);
              return {
                threadId: req.threadId,
                run: original as never,
                resultRun: original as never,
                timedOut: false,
              };
            }
            return { threadId: req.threadId, run: original as never, timedOut: false };
          }),
      });
      const liveTrackedFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(liveTracked.layer), Effect.forkChild);

      yield* Deferred.await(settledWaiting);
      yield* TestClock.adjust("10 minutes");
      assert.isUndefined(liveTrackedFiber.pollUnsafe());
      liveTracked.state.get(parentThread)!.pendingBackgroundTasks = [];
      yield* Deferred.succeed(releaseSettled, undefined);
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("179 seconds");
      assert.isUndefined(liveTrackedFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(liveTrackedFiber), {
        ending: "completed",
        detail: "",
        reply: "live tracked bg settled at 10m",
      });
    }),
);

it.effect(
  "managed V3 propagates attributed wake failures and interrupts while ignoring independent thread messages and pre-start cancellations",
  () =>
    Effect.gen(function* () {
      const t0 = 20_000_000;
      yield* TestClock.setTime(t0);
      const wakeFailedRun = RunId.make("run-wake-failed");
      const wakeFailedNode = NodeId.make("node-wake-failed");

      // 1) Attributed wake fails with real root provider failure -> propagates detail + providerFailure immediately.
      const wakeFailHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                rootNodeId: NodeId.make("node-parent"),
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
              {
                id: wakeFailedRun,
                ordinal: 2,
                rootNodeId: wakeFailedNode,
                status: "failed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 + 5_000),
                completedAt: DateTime.makeUnsafe(t0 + 6_000),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "submitted earlier" },
            userMessages: [
              {
                id: "msg-wake-failed",
                runId: wakeFailedRun,
                createdBy: "agent",
                delegatedCompletion: {
                  parentRunId: runParent,
                  generation: 1,
                  taskIds: [NodeId.make("sub-1")],
                },
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti-wake-error"),
                type: "error",
                status: "failed",
                runId: wakeFailedRun,
                nodeId: wakeFailedNode,
                ordinal: 1,
                updatedAt: DateTime.makeUnsafe(t0 + 6_000),
                failure: {
                  class: "usage_limit",
                  code: "429",
                  message: "Quota exceeded",
                  retryable: true,
                },
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const wakeFailOutcome = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(wakeFailHarness.layer));
      assert.deepStrictEqual(wakeFailOutcome, {
        ending: "failed",
        detail: "usage_limit / 429: Quota exceeded",
        providerFailure: "quota",
        reply: "",
      });

      // 2) Attributed wake interrupted -> propagates stopped + interrupt reason with NO providerFailure.
      const wakeStoppedRun = RunId.make("run-wake-stopped");
      const wakeStoppedHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
              {
                id: wakeStoppedRun,
                ordinal: 2,
                status: "interrupted",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 + 5_000),
                completedAt: DateTime.makeUnsafe(t0 + 6_000),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            userMessages: [
              {
                id: "msg-wake-stopped",
                runId: wakeStoppedRun,
                createdBy: "agent",
                notification: {
                  source: { kind: "command" },
                  outcome: "completed",
                  summary: "command exited",
                },
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti-wake-interrupt"),
                type: "run_interrupt_result",
                status: "interrupted",
                runId: wakeStoppedRun,
                ordinal: 2,
                message: "Stopped by user",
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const wakeStoppedOutcome = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(wakeStoppedHarness.layer));
      assert.deepStrictEqual(wakeStoppedOutcome, {
        ending: "stopped",
        detail: "Stopped by user",
        reply: "",
      });
      assert.isUndefined(wakeStoppedOutcome.providerFailure);

      // 3) Independent user message failing + cancelled-before-start wake are NOT propagated or counted as wakes.
      const independentRun = RunId.make("run-independent-user");
      const independentNode = NodeId.make("node-independent");
      const unstartedWake = RunId.make("run-unstarted-wake");
      const independentHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                status: "completed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 - 10_000),
                completedAt: DateTime.makeUnsafe(t0),
                outputSchema: { type: "object" },
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
              {
                id: unstartedWake,
                ordinal: 2,
                status: "cancelled",
                activeAttemptId: null,
                startedAt: null,
                completedAt: DateTime.makeUnsafe(t0 + 1_000),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
              {
                id: independentRun,
                ordinal: 3,
                rootNodeId: independentNode,
                status: "failed",
                activeAttemptId: null,
                startedAt: DateTime.makeUnsafe(t0 + 2_000),
                completedAt: DateTime.makeUnsafe(t0 + 3_000),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "still waiting own quiet" },
            userMessages: [
              {
                id: "msg-unstarted-wake",
                runId: unstartedWake,
                createdBy: "agent",
                notification: {
                  source: { kind: "command" },
                  sourceRunId: runParent,
                  outcome: "completed",
                  summary: "already read in-turn",
                },
              },
              {
                id: "msg-independent",
                runId: independentRun,
                createdBy: "user",
                text: "unrelated user prompt",
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti-independent-error"),
                type: "error",
                status: "failed",
                runId: independentRun,
                nodeId: independentNode,
                ordinal: 1,
                updatedAt: DateTime.makeUnsafe(t0 + 3_000),
                failure: {
                  class: "provider_error",
                  code: "503",
                  message: "Service unavailable (503)",
                  retryable: true,
                },
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [
              { taskId: "cmd-independent", kind: "command", runId: independentRun },
            ],
          },
        },
      });
      const independentFiber = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(independentHarness.layer), Effect.forkChild);

      yield* TestClock.adjust("179 seconds");
      assert.isUndefined(independentFiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(independentFiber), {
        ending: "completed",
        detail: "",
        reply: "still waiting own quiet",
      });

      // 4) Managed explicit quiet (untilDelegatedWorkSettled without dynamicQuiet) also propagates wake failure,
      // while an already-accepted receipt takes precedence over a later failed wake.
      const explicitQuietFail = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.seconds(30), untilDelegatedWorkSettled: true },
        ),
      ).pipe(Effect.provide(wakeFailHarness.layer));
      assert.deepStrictEqual(explicitQuietFail, {
        ending: "failed",
        detail: "usage_limit / 429: Quota exceeded",
        providerFailure: "quota",
        reply: "",
      });

      wakeFailHarness.state.get(parentThread)!.runs[0]!.output = {
        value: { commitSha: "accepted-first" },
        submittedAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 1_000)),
      };
      const receiptWins = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result(
          { threadId: parentThread, turnId: runParent },
          { quiet: Duration.minutes(3), untilDelegatedWorkSettled: true, dynamicQuiet: true },
        ),
      ).pipe(Effect.provide(wakeFailHarness.layer));
      assert.deepStrictEqual(receiptWins, {
        ending: "completed",
        detail: "",
        reply: "submitted earlier",
        output: { commitSha: "accepted-first" },
      });
    }),
);

it.effect(
  "original failed runs attach providerFailure only for real root model failures, never for assistant text, command errors, subagent errors, or workspace setup failures",
  () =>
    Effect.gen(function* () {
      const t0 = 30_000_000;
      const rootNodeId = NodeId.make("node-root");
      const subNodeId = NodeId.make("node-sub");

      const realFailHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                rootNodeId,
                status: "failed",
                activeAttemptId: null,
                completedAt: DateTime.makeUnsafe(t0),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti-root-503"),
                type: "error",
                status: "failed",
                runId: runParent,
                nodeId: rootNodeId,
                ordinal: 1,
                updatedAt: DateTime.makeUnsafe(t0),
                failure: {
                  class: "provider_error",
                  code: "503",
                  message: "Service unavailable (503)",
                  retryable: true,
                },
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const realFail = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result({ threadId: parentThread, turnId: runParent }, { dynamicQuiet: true }),
      ).pipe(Effect.provide(realFailHarness.layer));
      assert.deepStrictEqual(realFail, {
        ending: "failed",
        detail: "Service unavailable (503)",
        providerFailure: "unavailable",
        reply: "",
      });
      const ordinaryFailure = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result({ threadId: parentThread, turnId: runParent }),
      ).pipe(Effect.provide(realFailHarness.layer));
      assert.deepStrictEqual(ordinaryFailure, {
        ending: "failed",
        detail: "failed: Service unavailable (503)",
        reply: "",
      });

      // 2) No root error item: assistant text, failed command, and child subagent error must NOT populate providerFailure.
      const nonRootHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                rootNodeId,
                status: "failed",
                activeAttemptId: null,
                completedAt: DateTime.makeUnsafe(t0),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            assistantTextByRun: { [runParent]: "Service unavailable (503)" },
            turnItems: [
              {
                id: TurnItemId.make("ti-cmd-err"),
                type: "command_execution",
                status: "failed",
                runId: runParent,
                nodeId: rootNodeId,
                ordinal: 1,
                input: "curl api",
                output: "503 Service unavailable",
                exitCode: 1,
                updatedAt: DateTime.makeUnsafe(t0),
              },
              {
                id: TurnItemId.make("ti-sub-err"),
                type: "error",
                status: "failed",
                runId: runParent,
                nodeId: subNodeId,
                ordinal: 2,
                updatedAt: DateTime.makeUnsafe(t0),
                failure: {
                  class: "provider_error",
                  code: "503",
                  message: "Child service unavailable (503)",
                  retryable: true,
                },
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const nonRootFail = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result({ threadId: parentThread, turnId: runParent }, { dynamicQuiet: true }),
      ).pipe(Effect.provide(nonRootHarness.layer));
      assert.deepStrictEqual(nonRootFail, {
        ending: "failed",
        detail: "failed",
        reply: "",
      });
      assert.isUndefined(nonRootFail.providerFailure);

      // 3) Workspace preparation failure -> propagates real error in detail, but omits providerFailure.
      const workspaceFailHarness = makeHarness({
        threads: {
          [parentThread]: {
            projectId,
            deletedAt: null,
            runs: [
              {
                id: runParent,
                ordinal: 1,
                rootNodeId,
                status: "failed",
                activeAttemptId: null,
                completedAt: DateTime.makeUnsafe(t0),
                modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti-ws-err"),
                type: "error",
                status: "failed",
                runId: runParent,
                nodeId: rootNodeId,
                ordinal: 1,
                updatedAt: DateTime.makeUnsafe(t0),
                failure: {
                  class: "provider_error",
                  code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
                  message: "git worktree add failed",
                  retryable: false,
                },
              },
            ],
            subagents: [],
            pendingBackgroundTasks: [],
          },
        },
      });
      const workspaceFail = yield* Effect.flatMap(WorkflowAgents, (agents) =>
        agents.result({ threadId: parentThread, turnId: runParent }, { dynamicQuiet: true }),
      ).pipe(Effect.provide(workspaceFailHarness.layer));
      assert.deepStrictEqual(workspaceFail, {
        ending: "failed",
        detail: `${ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE}: git worktree add failed`,
        reply: "",
      });
      assert.isUndefined(workspaceFail.providerFailure);
    }),
);
