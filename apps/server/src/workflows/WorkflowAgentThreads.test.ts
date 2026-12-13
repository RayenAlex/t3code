import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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
  deletedAt: DateTime.Utc | null;
  runs: Array<{
    readonly id: RunId;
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
  }>;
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
  }>;
  pendingBackgroundTasks: Array<{ readonly taskId: string; readonly runId: RunId | null }>;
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
    getThreadEventSequence: () => Effect.succeed(0),
    getThreadRecords: (threadId) =>
      Effect.sync(() => {
        const entry = state.get(threadId);
        if (entry === undefined) {
          return {
            thread: { id: threadId, deletedAt: DateTime.makeUnsafe(0) },
            runs: [],
            subagents: [],
            providerThreads: [],
          } as never;
        }
        return {
          thread: { id: threadId, projectId: entry.projectId, deletedAt: entry.deletedAt },
          runs: entry.runs,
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
      (input.onStreamEvents !== undefined ? input.onStreamEvents(req) : Stream.never) as never,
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

  return { state, dispatches, peerCalls, layer };
};

const projectId = ProjectId.make("proj-1");
const parentThread = ThreadId.make("thread-parent");
const childThread = ThreadId.make("thread-child");
const runParent = RunId.make("run-parent");
const runChild = RunId.make("run-child");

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
    }),
);
