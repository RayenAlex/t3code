import { createMemoryHistory } from "@tanstack/react-router";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { MessageId, NodeId, PlanId, RunId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { OrchestrationV2PlanArtifact } from "@t3tools/contracts/orchestrationV2";
import type {
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/components/ChatView";
import stylesheet from "~/index.css?inline";

import {
  answerRpc,
  CODEX_PROVIDER,
  emitEnvironmentSettings,
  emitThreadEvent,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";
import { AppRoot } from "../../AppRoot";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { getRouter } from "../../router";
import * as threadObserver from "../core/threadObserver";
import { CustomDockHost } from "./CustomDockHost";
import { createDockStore } from "./dockStore";
import { dockPreferences } from "./panelContext";
import { useSafeDatasetStore } from "~/safe-xlsx/store";

vi.mock("../core/threadObserver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/threadObserver")>();
  return { ...actual, deriveDockSnapshot: vi.fn(actual.deriveDockSnapshot) };
});

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

function installStyles(): Disposable {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

const RUNNER_PROJECT_KEY = `${ENVIRONMENT_ID}:project-render`;
const RUNNER_QUERIES = ["pom.xml", "package.json", "application-", "spring-boot-maven-plugin"];
const RUNNER_CUTOFF_BEFORE_FIXTURE_PROJECT = Date.parse("2026-01-01T00:00:00.000Z");

function preserveDockState(): Disposable {
  const {
    drawerOpen,
    runnerDefaultsSinceMs,
    runnerDefaultsSinceMsByEnv,
    runnerVisibleByProjectKey,
  } = dockPreferences.getState();
  return {
    [Symbol.dispose]: () =>
      dockPreferences.setState({
        drawerOpen,
        runnerDefaultsSinceMs,
        runnerDefaultsSinceMsByEnv,
        runnerVisibleByProjectKey,
      }),
  };
}

function installRunnerThread(name: string) {
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  return { thread, [Symbol.dispose]: () => environment[Symbol.dispose]() };
}

function installRunnerDiscovery(pomPaths: ReadonlyArray<string>) {
  const search = vi.fn((input: { readonly query: string }) =>
    Effect.succeed(
      input.query === "pom.xml"
        ? { entries: pomPaths.map((path) => ({ path, kind: "file" })), truncated: false }
        : input.query === "application-"
          ? {
              entries: [{ path: "src/main/resources/application.yml", kind: "file" }],
              truncated: false,
            }
          : { entries: [], truncated: false },
    ),
  );
  const contents = vi.fn((_input: { readonly query: string }) =>
    Effect.succeed({ matches: [], truncated: false }),
  );
  const readFile = vi.fn((input: { readonly relativePath: string }) =>
    input.relativePath === "package.json"
      ? Effect.succeed({
          relativePath: input.relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        })
      : Effect.never,
  );
  const rpcs = [
    answerRpc(WS_METHODS.projectsSearchEntries, search),
    answerRpc(WS_METHODS.projectsSearchContents, contents),
    answerRpc(WS_METHODS.projectsReadFile, readFile),
  ];
  return {
    runnerCalls: () => ({
      searches: search.mock.calls
        .map(([input]) => input.query)
        .filter((query) => RUNNER_QUERIES.includes(query)),
      contentSearches: contents.mock.calls.filter(
        ([input]) => input.query === "spring-boot-maven-plugin",
      ).length,
      packageJsonReads: readFile.mock.calls.filter(
        ([input]) => input.relativePath === "package.json",
      ).length,
    }),
    [Symbol.dispose]: () => rpcs.forEach((rpc) => rpc[Symbol.dispose]()),
  };
}

async function openQuickRunSwitch(screen: Screen) {
  await act(() => dockPreferences.getState().setDrawerOpen(true));
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  await drawer.getByText("Dock preferences", { exact: true }).click();
  return drawer.getByRole("checkbox", { name: "Show quick run for this project" });
}

interface RunningTerminal {
  readonly threadId: string;
  readonly terminalId: string;
}

let reportRunningTerminal: (terminal: RunningTerminal) => void = () => {};
const runningTerminalReported = new Promise<RunningTerminal>((resolve) => {
  reportRunningTerminal = resolve;
});

function installRunningTerminalMetadata(): Disposable {
  return answerRpc(WS_METHODS.subscribeTerminalMetadata, () =>
    Stream.concat(
      Stream.succeed<TerminalMetadataStreamEvent>({ type: "snapshot", terminals: [] }),
      Stream.concat(
        Stream.map(
          Stream.fromEffect(Effect.promise(() => runningTerminalReported)),
          (running): TerminalMetadataStreamEvent => ({
            type: "upsert",
            terminal: {
              threadId: running.threadId,
              terminalId: running.terminalId,
              cwd: "/workspace/render",
              worktreePath: null,
              status: "running",
              pid: 4242,
              exitCode: null,
              exitSignal: null,
              hasRunningSubprocess: true,
              label: "",
              updatedAt: "2026-03-17T19:12:28.000Z",
            },
          }),
        ),
        Stream.never,
      ),
    ),
  );
}

it("keeps the dock close action below the native window controls", async () => {
  using _style = installStyles();
  const container = document.createElement("div");
  const preferences = dockPreferences.getState();
  using _restore = {
    [Symbol.dispose]: () => preferences.setDrawerOpen(preferences.drawerOpen),
  };
  preferences.setDrawerOpen(false);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await using screen = await render(<CustomDockHost router={router} />, { container });

  await screen.getByRole("button", { name: "Open Custom Dock" }).click();
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  const close = drawer.getByRole("button", { name: "Close Custom Dock" });
  await expect.element(close).toBeVisible();
  expect(drawer.element().getBoundingClientRect().top).toBe(0);

  container.classList.add("wco");
  container.style.setProperty("--workspace-topbar-height", "52px");
  expect(drawer.element().getBoundingClientRect().top).toBe(52);
  expect(close.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(52);
  await close.click();
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Open Custom Dock" })).toBeVisible();
});

it("registers one dock shortcut through StrictMode and removes it on unmount", async () => {
  const preferences = dockPreferences.getState();
  using _restore = { [Symbol.dispose]: () => preferences.setDrawerOpen(preferences.drawerOpen) };
  preferences.setDrawerOpen(false);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await using screen = await render(
    <StrictMode>
      <CustomDockHost router={router} />
    </StrictMode>,
  );
  const toggle = () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyG",
        key: "G",
        ctrlKey: true,
        shiftKey: true,
        cancelable: true,
      }),
    );

  await act(toggle);
  expect(dockPreferences.getState().drawerOpen).toBe(true);
  await act(toggle);
  expect(dockPreferences.getState().drawerOpen).toBe(false);
  await screen.rerender(<StrictMode />);
  await act(toggle);
  expect(dockPreferences.getState().drawerOpen).toBe(false);
});

describe("quick run, rendered before the tests that leave its discovery queries pending", () => {
  it("keeps a project added after the cutoff off the rail, without discovery, until Dock preferences turn it on", async () => {
    using _style = installStyles();
    await page.viewport(1600, 960);
    using _dock = preserveDockState();
    using _metadata = installRunningTerminalMetadata();
    using runner = installRunnerThread("runner-later-project");
    using discovery = installRunnerDiscovery(["pom.xml"]);
    dockPreferences.setState({
      runnerDefaultsSinceMs: RUNNER_CUTOFF_BEFORE_FIXTURE_PROJECT,
    });
    dockPreferences.getState().setDrawerOpen(false);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${runner.thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect
      .element(screen.getByText("Answer 0 for runner-later-project.", { exact: false }))
      .toBeVisible();
    await expect
      .element(page.getByRole("region", { name: /JAR runner|Quick run/ }))
      .not.toBeInTheDocument();
    expect(discovery.runnerCalls()).toEqual({
      searches: [],
      contentSearches: 0,
      packageJsonReads: 0,
    });

    const toggle = await openQuickRunSwitch(screen);
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    await expect.element(page.getByRole("region", { name: "JAR runner" })).toBeVisible();
    expect(discovery.runnerCalls().searches).toEqual(
      expect.arrayContaining(["pom.xml", "application-", "package.json"]),
    );
    expect(dockPreferences.getState().runnerVisibleByProjectKey[RUNNER_PROJECT_KEY]).toBe(true);
  });

  it("shows the quick-run card by itself for a project that existed before the runner cutoff", async () => {
    using _style = installStyles();
    await page.viewport(1600, 960);
    using _dock = preserveDockState();
    using _metadata = installRunningTerminalMetadata();
    using runner = installRunnerThread("runner-legacy-project");
    using _discovery = installRunnerDiscovery(["pom.xml"]);
    dockPreferences.getState().setDrawerOpen(false);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${runner.thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect
      .element(screen.getByText("Answer 0 for runner-legacy-project.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("region", { name: "JAR runner" })).toBeVisible();
    expect(
      dockPreferences.getState().runnerVisibleByProjectKey[RUNNER_PROJECT_KEY],
    ).toBeUndefined();
  });

  it("hides the card from its own button, keeps it hidden after a reload and restores it from Dock preferences", async () => {
    using _style = installStyles();
    await page.viewport(1600, 960);
    using _dock = preserveDockState();
    using _metadata = installRunningTerminalMetadata();
    using runner = installRunnerThread("runner-hide-card");
    using _discovery = installRunnerDiscovery(["pom.xml"]);
    dockPreferences.getState().setDrawerOpen(false);
    const entry = `/${ENVIRONMENT_ID}/${runner.thread.id}`;
    const router = getRouter(createMemoryHistory({ initialEntries: [entry] }));
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    const card = page.getByRole("region", { name: "JAR runner" });
    await expect.element(card).toBeVisible();

    await card.getByRole("button", { name: "Hide quick run" }).click();
    await expect.element(card).not.toBeInTheDocument();
    expect(dockPreferences.getState().runnerVisibleByProjectKey[RUNNER_PROJECT_KEY]).toBe(false);
    expect(JSON.parse(globalThis.localStorage.getItem("t3.custom-dock.v1")!)).toMatchObject({
      runnerVisibleByProjectKey: { [RUNNER_PROJECT_KEY]: false },
    });
    expect(
      createDockStore(globalThis.localStorage).getState().runnerVisibleByProjectKey[
        RUNNER_PROJECT_KEY
      ],
    ).toBe(false);

    await screen.unmount();
    const reloadedRouter = getRouter(createMemoryHistory({ initialEntries: [entry] }));
    await reloadedRouter.load();
    await using reloaded = await render(<AppRoot router={reloadedRouter} />, { router: false });
    await expect
      .element(reloaded.getByText("Answer 0 for runner-hide-card.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("region", { name: "JAR runner" })).not.toBeInTheDocument();

    const toggle = await openQuickRunSwitch(reloaded);
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await expect.element(page.getByRole("region", { name: "JAR runner" })).toBeVisible();
  });

  it("shares one project's quick-run choice between its threads", async () => {
    using _style = installStyles();
    await page.viewport(1600, 960);
    using _dock = preserveDockState();
    using _metadata = installRunningTerminalMetadata();
    const first = threadWithHistory("runner-first-thread", 1);
    const second = threadWithHistory("runner-second-thread", 1);
    using _environment = installFakeEnvironment([first, second]);
    using _discovery = installRunnerDiscovery(["pom.xml"]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00Z",
    });
    dockPreferences.getState().setDrawerOpen(false);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    const card = page.getByRole("region", { name: "JAR runner" });
    await expect.element(card).toBeVisible();
    await card.getByRole("button", { name: "Hide quick run" }).click();
    await expect.element(card).not.toBeInTheDocument();

    await act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${second.id}` }));
    await expect
      .element(screen.getByText("Answer 0 for runner-second-thread.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("region", { name: "JAR runner" })).not.toBeInTheDocument();

    const toggle = await openQuickRunSwitch(screen);
    await toggle.click();
    await act(() => dockPreferences.getState().setDrawerOpen(false));
    await expect.element(page.getByRole("region", { name: "JAR runner" })).toBeVisible();

    await act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${first.id}` }));
    await expect
      .element(screen.getByText("Answer 0 for runner-first-thread.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("region", { name: "JAR runner" })).toBeVisible();
  });

  it("leaves a running runner terminal alone when the card is hidden and shows its run again on return", async () => {
    using _style = installStyles();
    await page.viewport(1600, 960);
    using _dock = preserveDockState();
    using _metadata = installRunningTerminalMetadata();
    using runner = installRunnerThread("runner-running-terminal");
    using _discovery = installRunnerDiscovery(["pom.xml"]);
    const opened: string[] = [];
    using _open = answerRpc(
      WS_METHODS.terminalOpen,
      (input: {
        readonly threadId: string;
        readonly terminalId: string;
        readonly cwd: string;
        readonly worktreePath: string | null | undefined;
      }) => {
        opened.push(input.terminalId);
        return Effect.succeed({
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: input.cwd,
          worktreePath: input.worktreePath ?? null,
          status: "running",
          pid: 4242,
          history: "",
          exitCode: null,
          exitSignal: null,
          label: "",
          updatedAt: "2026-03-17T19:12:28.000Z",
        });
      },
    );
    const writes = vi.fn((_input: { readonly data: string }) => Effect.void);
    using _write = answerRpc(WS_METHODS.terminalWrite, writes);
    const closes = vi.fn(() => Effect.void);
    using _close = answerRpc(WS_METHODS.terminalClose, closes);
    dockPreferences.getState().setDrawerOpen(false);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${runner.thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    const card = page.getByRole("region", { name: "JAR runner" });
    await expect.element(card).toBeVisible();

    await card.getByRole("button", { name: "Run", exact: true }).click();
    const terminal = card.getByRole("button", { name: "Open runner terminal" });
    await expect.element(terminal).toBeVisible();
    await act(() => reportRunningTerminal({ threadId: runner.thread.id, terminalId: opened[0]! }));
    const stop = card.getByRole("button", { name: "Stop running process (Ctrl+C)" });
    await expect.element(stop).toBeVisible();
    expect(opened).toEqual(["term-1"]);
    const writesBeforeHide = writes.mock.calls.length;
    expect(writesBeforeHide).toBeGreaterThan(0);
    expect(writes.mock.calls.some(([input]) => input.data.includes("\u0003"))).toBe(false);

    await card.getByRole("button", { name: "Hide quick run" }).click();
    await expect.element(card).not.toBeInTheDocument();
    expect(writes.mock.calls.length).toBe(writesBeforeHide);
    expect(closes).not.toHaveBeenCalled();

    const toggle = await openQuickRunSwitch(screen);
    await toggle.click();
    await expect.element(stop).toBeVisible();
    await expect.element(terminal).toBeVisible();
    expect(writes.mock.calls.length).toBe(writesBeforeHide);
    expect(closes).not.toHaveBeenCalled();
  });
});

it("animates task coordination while working and removes it after the turn ends", async () => {
  using _style = installStyles();
  await page.viewport(1600, 960);
  const thread = threadWithHistory("task-lifecycle", 1);
  const completed = thread.runs[0]!;
  const active = { ...completed, status: "running" as const, completedAt: null };
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(active.requestedAt));
  using _environment = installFakeEnvironment([{ ...thread, runs: [active] }]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const answer = screen.getByText("Answer 0 for task-lifecycle.", { exact: false });
  await expect.element(answer).toBeVisible();

  const plan: OrchestrationV2PlanArtifact = {
    id: PlanId.make("task-lifecycle-plan"),
    threadId: thread.id,
    runId: active.id,
    nodeId: NodeId.make("task-lifecycle-node"),
    kind: "todo_list",
    status: "active",
    steps: [
      { id: "prepared", text: "Read source", status: "completed" },
      { id: "old", text: "Previous turn step", status: "running" },
      { id: "verify", text: "Run tests", status: "pending" },
    ],
  };
  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  await expect.element(details).toHaveAttribute("aria-pressed", "true");
  await details.click();
  await act(() => emitThreadEvent(thread.id, { type: "plan.updated", payload: plan }));
  const taskTrigger = page.getByRole("button", { name: "Open task coordination" });
  await expect.element(taskTrigger, { timeout: 3000 }).toBeVisible();
  await taskTrigger.click();
  const oldStep = page.getByText(/Previous turn step/);
  await expect.element(oldStep, { timeout: 3000 }).toBeVisible();
  const popover = page.getByRole("dialog", { name: "Task coordination" });
  await expect.element(popover.getByText("1/3", { exact: true })).toBeVisible();
  const popoverProgress = popover.getByRole("progressbar", { name: "1/3" });
  const segments = popoverProgress.element().querySelectorAll<HTMLElement>("[data-plan-segment]");
  expect(segments).toHaveLength(3);
  await userEvent.hover(segments[0]!);
  await expect.element(page.getByRole("tooltip").getByText(/Read source · Done/)).toBeVisible();
  await popover.getByRole("button", { name: "Open Custom Dock" }).click();
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  const drawerProgress = drawer.getByRole("progressbar", { name: "1/3" });
  await expect.element(drawerProgress).toBeVisible();
  expect(drawerProgress.element().querySelectorAll("[data-plan-segment]")).toHaveLength(3);
  await expect.element(popover).not.toBeInTheDocument();
  await drawer.getByRole("button", { name: "Close Custom Dock" }).click();

  await details.click();
  const rightTask = page.getByRole("button", { name: "Collapse task coordination" });
  await expect.element(rightTask, { timeout: 3000 }).toBeVisible();
  const rightProgress = page.getByRole("progressbar", { name: "1/3" });
  await expect.element(rightProgress).toBeVisible();
  expect(rightProgress.element().querySelectorAll("[data-plan-segment]")).toHaveLength(3);
  const rightCard = rightProgress.element().closest("[data-custom-dock-right-tasks]")!;
  expect(rightCard.parentElement?.firstElementChild).toBe(rightCard);
  await expect.element(page.getByRole("heading", { name: "Thinking", exact: true })).toBeVisible();
  await vi.waitFor(() => {
    const runningAnimations = rightCard
      .getAnimations({ subtree: true })
      .filter((animation) => animation instanceof CSSAnimation)
      .filter((animation) => animation.playState === "running")
      .map((animation) => animation.animationName);
    expect(runningAnimations).toContain("spin");
  });
  await rightTask.click();
  await expect.element(rightProgress).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Open task coordination" }).click();
  await expect.element(rightProgress).toBeVisible();
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: completed }));
  await expect.element(rightTask, { timeout: 3000 }).not.toBeInTheDocument();
  await expect.element(oldStep).not.toBeInTheDocument();
  await expect.element(answer).toBeVisible();

  await details.click();
  const next = {
    ...completed,
    id: RunId.make("task-lifecycle-next"),
    ordinal: 2,
    userMessageId: MessageId.make("next-user"),
    status: "running" as const,
    completedAt: null,
  };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: next }));
  await expect.element(screen.getByText("Run 2", { exact: true })).toBeVisible();
  await expect.element(taskTrigger).not.toBeInTheDocument();
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "plan.updated",
      payload: {
        ...plan,
        id: PlanId.make("next-plan"),
        runId: next.id,
        nodeId: NodeId.make("next-task-node"),
        steps: [{ id: "new", text: "Current turn step", status: "running" }],
      },
    }),
  );
  await taskTrigger.click();
  await expect.element(page.getByText(/Current turn step/)).toBeVisible();
  await expect.element(oldStep).not.toBeInTheDocument();
});

it("keeps right-rail surfaces mounted across bar collapse and drawer toggles while staying idle when no consumer is active", async () => {
  using _style = installStyles();
  await page.viewport(1600, 960);
  const preferences = dockPreferences.getState();
  const prevDrawer = preferences.drawerOpen;
  const prevComposer = preferences.composerBarEnabled;
  using _restore = {
    [Symbol.dispose]: () => {
      preferences.setDrawerOpen(prevDrawer);
      preferences.setComposerBarEnabled(prevComposer);
    },
  };
  preferences.setDrawerOpen(false);
  preferences.setComposerBarEnabled(true);

  const thread = threadWithHistory("stable-dock-tree", 1);
  const active = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(active.requestedAt));
  using _environment = installFakeEnvironment([{ ...thread, runs: [active] }]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(screen.getByText("Answer 0 for stable-dock-tree.", { exact: false }))
    .toBeVisible();

  const plan: OrchestrationV2PlanArtifact = {
    id: PlanId.make("stable-dock-plan"),
    threadId: thread.id,
    runId: active.id,
    nodeId: NodeId.make("stable-dock-node"),
    kind: "todo_list",
    status: "active",
    steps: [
      { id: "s1", text: "Inspect host", status: "completed" },
      { id: "s2", text: "Keep tree stable", status: "running" },
    ],
  };
  await act(() => emitThreadEvent(thread.id, { type: "plan.updated", payload: plan }));
  const collapseTask = page.getByRole("button", { name: "Collapse task coordination" });
  await expect.element(collapseTask, { timeout: 3000 }).toBeVisible();

  const rightRailNode = document.querySelector('[data-custom-dock-right-rail="inline"]');
  const rightTaskNode = document.querySelector('[data-custom-dock-right-tasks="inline"]');
  expect(rightRailNode).not.toBeNull();
  expect(rightTaskNode).not.toBeNull();

  await collapseTask.click();
  await expect.element(page.getByRole("button", { name: "Open task coordination" })).toBeVisible();

  await page.getByRole("button", { name: "Collapse compact bar" }).click();
  await expect
    .element(page.getByRole("button", { name: "Collapse compact bar" }))
    .not.toBeInTheDocument();
  expect(document.querySelector('[data-custom-dock-right-rail="inline"]')).toBe(rightRailNode);
  expect(document.querySelector('[data-custom-dock-right-tasks="inline"]')).toBe(rightTaskNode);
  await page.getByRole("button", { name: "More composer controls" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Restore compact bar" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("menuitem", { name: "Restore compact bar" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Open task coordination" })).toBeVisible();

  await act(() => dockPreferences.getState().setDrawerOpen(true));
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  await expect.element(drawer).toBeVisible();
  expect(document.querySelector('[data-custom-dock-right-rail="inline"]')).toBe(rightRailNode);
  await drawer.getByRole("button", { name: "Close Custom Dock" }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  expect(document.querySelector('[data-custom-dock-right-rail="inline"]')).toBe(rightRailNode);

  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  await details.click();
  await expect.element(details).toHaveAttribute("aria-pressed", "false");

  const deriveSpy = vi.mocked(threadObserver.deriveDockSnapshot);
  deriveSpy.mockClear();
  for (let tick = 1; tick <= 5; tick++) {
    await act(() =>
      emitThreadEvent(thread.id, {
        type: "plan.updated",
        payload: {
          ...plan,
          steps: [
            { id: "s1", text: "Inspect host", status: "completed" },
            { id: "s2", text: `Idle update ${tick}`, status: "running" },
          ],
        },
      }),
    );
  }
  expect(deriveSpy).not.toHaveBeenCalled();

  await act(() => dockPreferences.getState().setDrawerOpen(true));
  await expect.element(drawer.getByText(/Idle update 5/)).toBeVisible();
  expect(deriveSpy).toHaveBeenCalled();
});

it("shows workflow tasks before and after a plan, publishes GPT quota and clears both on back", async () => {
  using _style = installStyles();
  await page.viewport(1920, 960);
  const preferences = dockPreferences.getState();
  const prevDrawer = preferences.drawerOpen;
  const prevComposer = preferences.composerBarEnabled;
  using _restore = {
    [Symbol.dispose]: () => {
      preferences.setDrawerOpen(prevDrawer);
      preferences.setComposerBarEnabled(prevComposer);
    },
  };
  preferences.setDrawerOpen(false);
  preferences.setComposerBarEnabled(true);

  const thread = threadWithHistory("workflow-task-rail", 1);
  const active = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(active.requestedAt));
  const workflowRun: WorkflowRun = {
    runId: "wf-run-1",
    workflow: "chief-steward",
    version: 2,
    title: "Audit counterexamples",
    status: "running",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:01:00.000Z",
    endedAt: null,
  };
  const liveSnapshot: WorkflowRunsSnapshot = {
    workflows: [{ name: "chief-steward", version: 2, triggers: [] }],
    runs: [workflowRun],
    questions: [],
  };
  const runDetail: WorkflowRunDetail = {
    run: workflowRun,
    steps: [
      {
        name: "build/ce tests/5",
        kind: "agent",
        status: "running",
        attempts: 1,
        detail: null,
        threadId: thread.id,
        environmentId: null,
        result: null,
        said: null,
        startedAt: "2026-12-16T00:00:00.000Z",
        endedAt: null,
      },
    ],
    references: [],
  };
  using _liveRpc = answerRpc(WS_METHODS.workflowsSubscribe, () => Stream.succeed(liveSnapshot));
  using _runRpc = answerRpc(WS_METHODS.workflowsGet, () => Effect.succeed(runDetail));
  const origin = "https://magpie.example.com";
  using _environment = installFakeEnvironment([{ ...thread, runs: [active] }], {
    providers: [{ ...CODEX_PROVIDER, auth: { ...CODEX_PROVIDER.auth, endpoint: origin } }],
  });
  using _quota = answerRpc(WS_METHODS.serverReadMagpieGlmQuota, () =>
    Effect.succeed({
      status: "ready",
      checkedAt: "2026-03-17T19:12:28Z",
      expiresAt: "2099-01-01T00:00:00Z",
      windows: [
        {
          id: "gpt-5h",
          kind: "session",
          label: "5 hours",
          usedPercent: 23,
          resetsAt: "2099-01-01T00:00:00Z",
        },
      ],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await act(() =>
    emitEnvironmentSettings({
      ...DEFAULT_SERVER_SETTINGS,
      workflowsEnabled: true,
      magpieGlmQuota: {
        enabled: false,
        url: origin,
        provider: "zhipu",
        user: "",
        kind: "plan",
        modelAliases: [],
        gatewayKey: "",
        revision: "workflow",
        gpt: { enabled: true, provider: "cpa", user: "", modelAliases: [] },
      },
    }),
  );

  const paneParam = encodeURIComponent(JSON.stringify([{ thread: thread.id }]));
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/workflows?env=${ENVIRONMENT_ID}&run=wf-run-1&pane=${paneParam}`],
    }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(screen.getByText("Answer 0 for workflow-task-rail.", { exact: false }))
    .toBeVisible();
  const quota = page.getByRole("region", { name: "GPT quota" });
  await expect.element(quota.getByText("77% left")).toBeVisible();
  const emptyPlan = page.getByText(/Todo not provided|Waiting for this run's plan/);
  await expect.element(emptyPlan).toBeVisible();

  const plan: OrchestrationV2PlanArtifact = {
    id: PlanId.make("workflow-task-plan"),
    threadId: thread.id,
    runId: active.id,
    nodeId: NodeId.make("workflow-task-node"),
    kind: "todo_list",
    status: "active",
    steps: [
      { id: "ce-1", text: "Audit counterexample coverage", status: "completed" },
      { id: "ce-2", text: "Harden zero-sleep assertions", status: "running" },
    ],
  };
  await act(() => emitThreadEvent(thread.id, { type: "plan.updated", payload: plan }));

  const rightCollapse = page.getByRole("button", { name: "Collapse task coordination" });
  await expect.element(rightCollapse, { timeout: 3000 }).toBeVisible();
  const rightCard = document.querySelector('[data-custom-dock-right-tasks="inline"]');
  expect(rightCard).not.toBeNull();
  await expect.element(page.getByRole("progressbar", { name: "1/2" })).toBeVisible();
  await expect.element(emptyPlan).not.toBeInTheDocument();
  await expect.element(page.getByText(/Harden zero-sleep assertions/).first()).toBeVisible();

  await page.viewport(1280, 960);
  const taskTrigger = page.getByRole("button", { name: "Open task coordination" });
  await expect.element(taskTrigger, { timeout: 3000 }).toBeVisible();
  await taskTrigger.click();
  const popover = page.getByRole("dialog", { name: "Task coordination" });
  await expect.element(popover.getByText("1/2", { exact: true })).toBeVisible();
  await expect.element(popover.getByText(/Harden zero-sleep assertions/)).toBeVisible();

  await page.viewport(1920, 960);
  await expect.element(quota).toBeVisible();
  await page.getByRole("button", { name: /Back to run/ }).click();
  await expect.element(quota).not.toBeInTheDocument();
  await expect.element(rightCollapse).not.toBeInTheDocument();
  expect(document.querySelector('[data-custom-dock-right-tasks="inline"]')).toBeNull();
});

it("offers no quick-run switch and runs no discovery away from a thread", async () => {
  using discovery = installRunnerDiscovery(["pom.xml"]);
  const preferences = dockPreferences.getState();
  using _restore = { [Symbol.dispose]: () => preferences.setDrawerOpen(preferences.drawerOpen) };
  preferences.setDrawerOpen(false);
  const container = document.createElement("div");
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await using screen = await render(<CustomDockHost router={router} />, { container });
  await screen.getByRole("button", { name: "Open Custom Dock" }).click();
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  await drawer.getByText("Dock preferences", { exact: true }).click();
  await expect.element(drawer.getByText("Compact bar", { exact: true })).toBeVisible();
  await expect
    .element(drawer.getByRole("checkbox", { name: "Show quick run for this project" }))
    .not.toBeInTheDocument();
  expect(discovery.runnerCalls()).toEqual({
    searches: [],
    contentSearches: 0,
    packageJsonReads: 0,
  });
});

it("nests the status tray under the input card and offers the way back from the composer after ×", async () => {
  using _style = installStyles();
  await page.viewport(1600, 960);
  const thread = threadWithHistory("tray-restore", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const key = threadKey({ environmentId: ENVIRONMENT_ID, threadId: thread.id });
  dockPreferences.getState().setThreadCollapsed(key, false);
  using _restore = {
    [Symbol.dispose]: () => dockPreferences.getState().setThreadCollapsed(key, false),
  };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(screen.getByText("Answer 0 for tray-restore.", { exact: false }))
    .toBeVisible();

  const surface = () =>
    document.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]');
  const tray = () => document.querySelector<HTMLElement>('[data-chat-composer-tray="true"]');
  const meter = (placement: string) =>
    document.querySelector(`[data-composer-context-meter="${placement}"]`);
  await vi.waitFor(() => expect(meter("tray")).not.toBeNull());
  const card = surface()!.getBoundingClientRect();
  const trayBox = tray()!.getBoundingClientRect();
  expect(Math.abs(trayBox.top - card.bottom)).toBeLessThan(0.5);
  expect(Math.abs(trayBox.left - card.left)).toBeLessThan(0.5);
  expect(Math.abs(trayBox.width - card.width)).toBeLessThan(0.5);
  const cardStyle = getComputedStyle(surface()!);
  expect(parseFloat(cardStyle.borderBottomLeftRadius)).toBeLessThan(
    parseFloat(cardStyle.borderTopLeftRadius),
  );
  expect(cardStyle.boxShadow).not.toBe("none");
  expect(getComputedStyle(tray()!, "::after").pointerEvents).toBe("none");
  expect(surface()!.querySelector("[data-dock-placement]")).toBeNull();
  expect(meter("tray")!.closest('[data-dock-tray-slot="context"]')).not.toBeNull();
  expect(meter("tray")!.closest('[data-chat-composer-main-surface="true"]')).toBeNull();
  expect(document.querySelectorAll("[data-composer-context-meter]")).toHaveLength(1);

  await page.getByRole("button", { name: "Collapse compact bar" }).click();
  await vi.waitFor(() => expect(meter("tray")).toBeNull());
  await vi.waitFor(() => expect(meter("inline")).not.toBeNull());
  expect(meter("inline")!.closest('[data-chat-composer-main-surface="true"]')).not.toBeNull();
  expect(document.querySelectorAll("[data-composer-context-meter]")).toHaveLength(1);
  await vi.waitFor(() => expect(tray()!.getBoundingClientRect().height).toBe(0));
  await expect
    .element(page.getByRole("button", { name: "Restore compact bar" }))
    .not.toBeInTheDocument();
  const collapsedCard = getComputedStyle(surface()!);
  expect(collapsedCard.boxShadow).toBe("none");
  expect(collapsedCard.borderBottomLeftRadius).toBe(collapsedCard.borderTopLeftRadius);

  await page.getByRole("button", { name: "More composer controls" }).click();
  await page.getByRole("menuitem", { name: "Restore compact bar" }).click();
  await expect.element(page.getByRole("button", { name: "Collapse compact bar" })).toBeVisible();
  await vi.waitFor(() => expect(meter("tray")).not.toBeNull());
  expect(meter("inline")).toBeNull();
  expect(dockPreferences.getState().collapsedByThreadKey[key]).toBeUndefined();
  expect(document.querySelectorAll("[data-composer-context-meter]")).toHaveLength(1);
});

it("keeps masking records on the composer while the tray is collapsed, and hands them back to the tray", async () => {
  using _style = installStyles();
  await page.viewport(1600, 960);
  const thread = threadWithHistory("safe-records-fallback", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { safeData: { enabled: true } },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const key = threadKey({ environmentId: ENVIRONMENT_ID, threadId: thread.id });
  dockPreferences.getState().setThreadCollapsed(key, false);
  using _restore = {
    [Symbol.dispose]: () => dockPreferences.getState().setThreadCollapsed(key, false),
  };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(screen.getByText("Answer 0 for safe-records-fallback.", { exact: false }))
    .toBeVisible();

  const inTray = () => document.querySelector('[data-safe-records-trigger="tray"]');
  const inline = () => document.querySelector('[data-safe-records-trigger="true"]');
  const surface = () =>
    document.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]');
  await vi.waitFor(() => expect(inTray()).not.toBeNull());
  expect(inline()).toBeNull();
  expect(document.querySelector('[data-chat-composer-safe-indicator="true"]')).not.toBeNull();
  await expect
    .element(screen.getByRole("button", { name: /^Add (attachments or )?safe data$/ }))
    .toBeVisible();

  await page.getByRole("button", { name: "Collapse compact bar" }).click();
  await vi.waitFor(() => expect(inline()).not.toBeNull());
  expect(inTray()).toBeNull();
  expect(surface()!.contains(inline())).toBe(true);

  await page.getByRole("button", { name: "More composer controls" }).click();
  await page.getByRole("menuitem", { name: "Restore compact bar" }).click();
  await vi.waitFor(() => expect(inTray()).not.toBeNull());
  expect(inline()).toBeNull();
});

it("keeps a 390px composer footer usable with safe data on and the tray collapsed", async () => {
  using _style = installStyles();
  await page.viewport(390, 844);
  const thread = threadWithHistory("narrow-safe-footer", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { safeData: { enabled: true } },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useSafeDatasetStore.getState().setRecordCount(ENVIRONMENT_ID, 3);
  using _records = {
    [Symbol.dispose]: () => useSafeDatasetStore.getState().setRecordCount(ENVIRONMENT_ID, 0),
  };
  const key = threadKey({ environmentId: ENVIRONMENT_ID, threadId: thread.id });
  dockPreferences.getState().setThreadCollapsed(key, false);
  using _restore = {
    [Symbol.dispose]: () => dockPreferences.getState().setThreadCollapsed(key, false),
  };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(screen.getByText("Answer 0 for narrow-safe-footer.", { exact: false }))
    .toBeVisible();

  await page.getByRole("button", { name: "Collapse compact bar" }).click();
  await expect
    .element(page.getByRole("button", { name: "Collapse compact bar" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Expand composer" }).click();
  const footer = () => document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]');
  await vi.waitFor(() => expect(footer()).not.toBeNull());

  const inline = () =>
    footer()!.querySelector<HTMLButtonElement>('[data-safe-records-trigger="true"]');
  const picker = () => footer()!.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  await vi.waitFor(() => expect(inline()).not.toBeNull());
  expect(inline()!.getAttribute("aria-label")).toBe("Masking records (3)");
  expect(footer()!.querySelector('[data-safe-records-trigger="tray"]')).toBeNull();
  expect(inline()!.querySelector("span")!.getClientRects().length).toBe(0);
  expect(footer()!.querySelector('[data-chat-composer-safe-indicator="true"]')).not.toBeNull();

  const expectFooterFits = () => {
    const box = footer()!.getBoundingClientRect();
    expect(footer()!.scrollWidth).toBeLessThanOrEqual(footer()!.clientWidth + 1);
    const boxes = [
      ...Array.from(footer()!.querySelectorAll<HTMLElement>("button")),
      ...Array.from(footer()!.querySelectorAll<HTMLElement>("[data-composer-output-rate]")),
    ]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => element.getBoundingClientRect())
      .toSorted((a, b) => a.left - b.left);
    for (let index = 1; index < boxes.length; index++) {
      expect(boxes[index]!.left).toBeGreaterThanOrEqual(boxes[index - 1]!.right - 0.5);
    }
    expect(boxes[0]!.left).toBeGreaterThanOrEqual(box.left - 0.5);
    expect(boxes.at(-1)!.right).toBeLessThanOrEqual(box.right + 0.5);
    const label = picker()!.querySelector<HTMLElement>(
      '[data-chat-provider-model-picker-label="true"]',
    );
    expect(label!.scrollWidth).toBeLessThanOrEqual(label!.clientWidth + 1);
  };
  expectFooterFits();

  await page.getByRole("button", { name: "Add attachments or safe data" }).click();
  const menu = page.getByRole("menu");
  await expect
    .element(menu.getByRole("menuitem", { name: /Safe spreadsheet \(.xlsx\)/ }))
    .toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Masking records (3)" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();

  await page.getByRole("button", { name: "More composer controls" }).click();
  await page.getByRole("menuitem", { name: "Restore compact bar" }).click();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-safe-records-trigger="tray"]')).not.toBeNull(),
  );
  expect(inline()).toBeNull();
  expect(dockPreferences.getState().collapsedByThreadKey[key]).toBeUndefined();

  await act(() => dockPreferences.getState().setThreadCollapsed(key, true));
  await vi.waitFor(() => expect(inline()).not.toBeNull());
  await userEvent.click(inline()!);
  expect(useSafeDatasetStore.getState().panelOpen).toBe(true);
  expect(useSafeDatasetStore.getState().panelEnvironmentId).toBe(ENVIRONMENT_ID);
});

it("keeps the way back to a collapsed tray where no provider is available", async () => {
  using _style = installStyles();
  await page.viewport(1600, 960);
  const thread = threadWithHistory("restore-without-provider", 1);
  using _environment = installFakeEnvironment([thread], { providers: [] });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const key = threadKey({ environmentId: ENVIRONMENT_ID, threadId: thread.id });
  dockPreferences.getState().setThreadCollapsed(key, false);
  using _restore = {
    [Symbol.dispose]: () => dockPreferences.getState().setThreadCollapsed(key, false),
  };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(screen.getByText("Answer 0 for restore-without-provider.", { exact: false }))
    .toBeVisible();
  const unavailable = page.elementLocator(
    document.querySelector('[data-chat-provider-unavailable="true"]')!,
  );
  await expect.element(unavailable).toBeVisible();
  await expect.element(unavailable).toHaveTextContent("Open provider settings");
  expect(document.querySelector('button[aria-label="More composer controls"]')).toBeNull();

  await act(() => dockPreferences.getState().setThreadCollapsed(key, true));
  await page.getByRole("button", { name: "More composer controls" }).click();
  await page.getByRole("menuitem", { name: "Restore compact bar" }).click();
  await expect.element(page.getByRole("button", { name: "Collapse compact bar" })).toBeVisible();
  expect(dockPreferences.getState().collapsedByThreadKey[key]).toBeUndefined();
});
