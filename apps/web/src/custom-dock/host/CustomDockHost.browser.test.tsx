import { createMemoryHistory } from "@tanstack/react-router";
import { MessageId, NodeId, PlanId, RunId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { OrchestrationV2PlanArtifact } from "@t3tools/contracts/orchestrationV2";
import type {
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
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
import { act, render } from "../../../test/render";
import { AppRoot } from "../../AppRoot";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { getRouter } from "../../router";
import * as threadObserver from "../core/threadObserver";
import { CustomDockHost } from "./CustomDockHost";
import { dockPreferences } from "./panelContext";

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
  await expect.element(page.getByRole("button", { name: "Restore compact bar" })).toBeVisible();
  expect(document.querySelector('[data-custom-dock-right-rail="inline"]')).toBe(rightRailNode);
  expect(document.querySelector('[data-custom-dock-right-tasks="inline"]')).toBe(rightTaskNode);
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
