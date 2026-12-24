import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  StewardStatus,
  WorkflowDefinitionFiles,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStep,
  WorkflowStoreEntry,
} from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useSyncExternalStore, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import enCopy from "../../copy/en.json";
import { useComposerDraftStore } from "../../../composerDraftStore";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { render } from "../../../../test/render";
import { chunkJsonForView, PRD_DISCUSSION_WORKFLOW_NAME } from "../schemas";
import {
  closeDiscussionShell,
  discussionShellStore,
  openDiscussionShell,
} from "../store/discussionShellStore";
import {
  CHIEF_STEWARD_TEAM_CONFIG_KEY,
  CHIEF_STEWARD_WORKFLOW_NAME,
  decodeStewardBuildViewOption,
  decodeStewardEscalationQuestionOption,
  decodeStewardRecoverQuestionOption,
  decodeStewardReportViewOption,
  decodeStewardRunResultOption,
  decodeStewardSignoffQuestionOption,
  type StewardAlignViewPayload,
  type StewardBuildStepEntry,
  type StewardBuildViewPayload,
  type StewardDecisionOption,
  type StewardDesignViewPayload,
  type StewardPrototypeViewPayload,
  type StewardReportViewPayload,
  type StewardViewStage,
} from "../steward/stewardSchemas";
import { formatViewChunkStep } from "../steward/stewardSteps";
import {
  CHIEF_STEWARD_BUNDLE,
  CHIEF_STEWARD_WORKFLOW_SOURCE,
  workflowSourceHash,
} from "../workflow/bundledWorkflow";
import { DiscussionShell } from "../views/DiscussionShell";

const ENVIRONMENT_ID = EnvironmentId.make("env-steward-e2e");
const PROJECT_ID = ProjectId.make("proj-steward-1");
const PROJECT_ROOT = "/srv/projects/t3code";
const STEWARD_RUN_ID = "run-steward-1";
const RUN_TITLE = "大总管：给会话加多维标签";
const REQUIREMENT = "给历史会话加上可以筛选的多维标签";
const STEWARD_THREAD = ThreadId.make("thread-steward-1");
const CODER_THREAD = ThreadId.make("thread-steward-coder");
const AUDITOR_THREAD = ThreadId.make("thread-steward-auditor");
const T0 = "2026-12-06T10:00:00.000Z";
const T1 = "2026-12-06T10:05:00.000Z";
const COMMIT_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

type WorkflowSummaryLite = {
  readonly name: string;
  readonly version: number;
  readonly triggers: ReadonlyArray<string>;
};

type CommandKind = "start" | "answer" | "signal" | "storeList" | "storeSet" | "saveDefinition";

function emptyDefinitions(): WorkflowDefinitionFiles {
  return {
    directory: "/srv/t3-steward-dev/workflows",
    single: false,
    files: [],
    problems: [],
    revision: 1,
    problem: null,
  };
}

const hoisted = vi.hoisted(() => ({
  liveRequest: { kind: "live" },
  workflowsEnabled: true,
  snapshot: {
    workflows: [] as ReadonlyArray<WorkflowSummaryLite>,
    runs: [] as ReadonlyArray<WorkflowRun>,
    questions: [] as ReadonlyArray<WorkflowQuestion>,
  },
  runDetails: {} as Record<string, WorkflowRunDetail>,
  definitionFiles: emptyDefinitions(),
  projects: [] as ReadonlyArray<EnvironmentProject>,
  storeEntries: [] as Array<WorkflowStoreEntry>,
  etagSequence: 0,
  commands: [] as Array<{ readonly kind: CommandKind; readonly input: Record<string, unknown> }>,
  failures: {} as Partial<Record<CommandKind, string>>,
  signalDelivery: "delivered" as "delivered" | "buffered" | "already_delivered",
  signalSteward: undefined as StewardStatus | undefined,
  allowSourceControlWrite: true,
  threadStates: {} as Record<string, EnvironmentThreadState>,
  threadReaders: new Map<string, number>(),
}));

const initialShellState = discussionShellStore.getState();

const canStartAtom = Atom.make(true);
const canAnswerAtom = Atom.make(true);
const canSignalAtom = Atom.make(true);
const canStoreReadAtom = Atom.make(true);
const canStoreWriteAtom = Atom.make(true);
const canSaveAtom = Atom.make(true);

const definitionTick = Atom.make(0);
const definitionAtom = Atom.make((get) => {
  get(definitionTick);
  return AsyncResult.success(hoisted.definitionFiles);
});

const serverSettingsAtom = Atom.make({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    "inst-1": { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
    "inst-2": { driver: ProviderDriverKind.make("antigravity"), enabled: true, config: {} },
  },
});

const mockProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("inst-1"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0,
    models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: ProviderInstanceId.make("inst-2"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0,
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

function commandKind(input: Record<string, unknown>): CommandKind {
  if ("source" in input) return "saveDefinition";
  if ("prefix" in input) return "storeList";
  if ("expectedEtag" in input) return "storeSet";
  if ("messageId" in input) return "signal";
  if ("choice" in input) return "answer";
  if ("workflow" in input) return "start";
  throw new Error(`Unexpected atom command input: ${Object.keys(input).join(", ")}`);
}

async function runCommand(
  kind: CommandKind,
  input: Record<string, unknown>,
): Promise<AsyncResult.AsyncResult<unknown, unknown>> {
  const problem = hoisted.failures[kind];
  if (problem !== undefined) {
    delete hoisted.failures[kind];
    return AsyncResult.failure(Cause.fail({ problem }));
  }
  switch (kind) {
    case "saveDefinition": {
      const { name, source } = input as { readonly name: string; readonly source: string };
      hoisted.definitionFiles = {
        ...hoisted.definitionFiles,
        revision: hoisted.definitionFiles.revision + 1,
        files: [
          {
            name,
            source,
            workflows:
              name === CHIEF_STEWARD_BUNDLE.filename
                ? [...CHIEF_STEWARD_BUNDLE.targetVersions]
                : [],
            problems: [],
          },
        ],
      };
      appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
      return AsyncResult.success({ changed: true, problems: [] });
    }
    case "storeList": {
      const { prefix } = input as { readonly prefix: string };
      return AsyncResult.success({
        entries: hoisted.storeEntries.filter((entry) => entry.key.startsWith(prefix)),
      });
    }
    case "storeSet": {
      const { key, value, expectedEtag } = input as {
        readonly key: string;
        readonly value: WorkflowStoreEntry["value"];
        readonly expectedEtag: string | null;
      };
      const at = hoisted.storeEntries.findIndex((entry) => entry.key === key);
      const current = at >= 0 ? hoisted.storeEntries[at] : undefined;
      const currentEtag = current?.etag ?? null;
      if (expectedEtag !== currentEtag) {
        return AsyncResult.success({
          status: "conflict",
          key,
          currentEtag,
          currentValue: current?.value ?? null,
        });
      }
      hoisted.etagSequence += 1;
      const entry: WorkflowStoreEntry = { key, value, etag: `etag-${hoisted.etagSequence}` };
      if (at >= 0) hoisted.storeEntries[at] = entry;
      else hoisted.storeEntries.push(entry);
      return AsyncResult.success({ status: "updated", key, value, etag: entry.etag });
    }
    case "signal":
      return AsyncResult.success({
        delivery: hoisted.signalDelivery,
        ...(hoisted.signalSteward !== undefined ? { steward: hoisted.signalSteward } : {}),
      });
    case "answer":
      return AsyncResult.success(undefined);
    case "start":
      return AsyncResult.success({ runId: "run-started-1" });
  }
}

const threadReaders = new Set<() => void>();

function threadKey(environmentId: EnvironmentId | null, threadId: ThreadId | null): string | null {
  return environmentId !== null && threadId !== null ? `${environmentId}\0${threadId}` : null;
}

const coderKey = threadKey(ENVIRONMENT_ID, CODER_THREAD)!;

function publishThreadState(threadId: ThreadId, state: EnvironmentThreadState): void {
  hoisted.threadStates[threadKey(ENVIRONMENT_ID, threadId)!] = state;
  for (const listener of threadReaders) listener();
}

function useThreadAtDataSource(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const key = threadKey(environmentId, threadId);
  const state = useSyncExternalStore(
    (listener: () => void) => {
      threadReaders.add(listener);
      return () => {
        threadReaders.delete(listener);
      };
    },
    () =>
      key === null
        ? EMPTY_ENVIRONMENT_THREAD_STATE
        : (hoisted.threadStates[key] ?? EMPTY_ENVIRONMENT_THREAD_STATE),
  );
  useEffect(() => {
    if (key === null) return;
    hoisted.threadReaders.set(key, (hoisted.threadReaders.get(key) ?? 0) + 1);
    return () => {
      const left = (hoisted.threadReaders.get(key) ?? 1) - 1;
      if (left <= 0) hoisted.threadReaders.delete(key);
      else hoisted.threadReaders.set(key, left);
    };
  }, [key]);
  return state;
}

vi.mock(import("../../../components/workflows/useWorkflowEnvironmentIds"), async (original) => ({
  ...(await original()),
  useWorkflowEnvironmentIds: (() => (hoisted.workflowsEnabled ? [ENVIRONMENT_ID] : [])) as never,
}));

vi.mock(import("../../../components/workflows/useWorkflowThreadOpen"), async (original) => ({
  ...(await original()),
  useWorkflowThreadOpen: (() => ({ open: "own" as const, label: "Dev Laptop" })) as never,
}));

vi.mock(import("../../../state/entities"), async (original) => ({
  ...(await original<typeof import("../../../state/entities")>()),
  useProjects: (() => hoisted.projects) as never,
  readProjects: (() => hoisted.projects) as never,
  useVisibleThreadShells: (() => []) as never,
}));

vi.mock(import("../../../state/environments"), async (original) => ({
  ...(await original<typeof import("../../../state/environments")>()),
  useEnvironments: (() => ({
    environments: [{ environmentId: ENVIRONMENT_ID, label: "Dev Laptop" }],
    connectedCount: 1,
    connectingCount: 0,
  })) as never,
  usePrimaryEnvironmentId: (() => ENVIRONMENT_ID) as never,
  useEnvironmentProviders: (() => new Map([[ENVIRONMENT_ID, mockProviders]])) as never,
}));

vi.mock(import("../../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_environmentId: unknown, scope: unknown) =>
    scope === AuthSourceControlWriteScope ? hoisted.allowSourceControlWrite : true) as never,
}));

vi.mock(import("../../../state/threads"), async (original) => ({
  ...(await original<typeof import("../../../state/threads")>()),
  useEnvironmentThread: ((environmentId: EnvironmentId | null, threadId: ThreadId | null) =>
    useThreadAtDataSource(environmentId, threadId)) as never,
}));

vi.mock(import("../../../state/server"), async (original) => {
  const actual = await original();
  const permitted = <Command extends { readonly permissionAtom: unknown }>(
    command: Command,
    permit: () => Atom.Atom<boolean>,
  ): Command => ({ ...command, permissionAtom: () => permit() }) as Command;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => hoisted.liveRequest) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) => ({
        kind: "run",
        runId: target.input.runId,
      })) as never,
      workflowDefinition: (() => definitionAtom) as never,
      settingsValueAtom: (() => serverSettingsAtom) as never,
      startWorkflowRun: permitted(actual.serverEnvironment.startWorkflowRun, () => canStartAtom),
      answerWorkflowQuestion: permitted(
        actual.serverEnvironment.answerWorkflowQuestion,
        () => canAnswerAtom,
      ),
      signalWorkflowRun: permitted(actual.serverEnvironment.signalWorkflowRun, () => canSignalAtom),
      workflowsStored: permitted(actual.serverEnvironment.workflowsStored, () => canStoreReadAtom),
      setWorkflowStoreEntry: permitted(
        actual.serverEnvironment.setWorkflowStoreEntry,
        () => canStoreWriteAtom,
      ),
      saveWorkflowDefinition: permitted(
        actual.serverEnvironment.saveWorkflowDefinition,
        () => canSaveAtom,
      ),
    },
  };
});

vi.mock(import("../../../state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((request: unknown) => {
      const real = actual.useEnvironmentQuery(
        request !== null && Atom.isAtom(request) ? (request as never) : null,
      );
      if (request === null || Atom.isAtom(request)) return real;
      const empty = {
        data: null,
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: false,
        refresh: vi.fn(),
      };
      if (request === hoisted.liveRequest) {
        return {
          data: hoisted.snapshot,
          dataUpdatedAt: 1,
          error: null,
          failure: null,
          isPending: false,
          isSuccess: true,
          refresh: vi.fn(),
        };
      }
      const req = request as { readonly kind?: string; readonly runId?: string };
      if (req.kind === "run" && req.runId !== undefined) {
        const detail = hoisted.runDetails[req.runId] ?? null;
        return {
          data: detail,
          dataUpdatedAt: 1,
          error: null,
          failure: null,
          isPending: detail === null,
          isSuccess: detail !== null,
          refresh: vi.fn(),
        };
      }
      return empty;
    }) as never,
  };
});

vi.mock(import("../../../state/use-atom-command"), () => ({
  useAtomCommand: ((_command: unknown) => async (arg: { readonly input: unknown }) => {
    const input = arg.input as Record<string, unknown>;
    const kind = commandKind(input);
    hoisted.commands.push({ kind, input });
    return runCommand(kind, input);
  }) as never,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: "about:blank",
    expiresAt: 1_800_000_000_000,
  }),
}));

function textOf(element: Element | null): string {
  return (element?.textContent ?? "").replaceAll(/\s+/g, " ").trim();
}

function must<T extends Element>(element: T | null): T extends HTMLElement ? T : HTMLElement {
  if (element === null) throw new Error("Expected element is missing.");
  return element as never;
}

function buttonWithText(root: Element, text: string): HTMLButtonElement | null {
  return (
    Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => textOf(button) === text,
    ) ?? null
  );
}

function inputsOf(kind: CommandKind): ReadonlyArray<Record<string, unknown>> {
  return hoisted.commands
    .filter((command) => command.kind === kind)
    .map((command) => command.input);
}

function makeRun(status: WorkflowRun["status"], overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    runId: STEWARD_RUN_ID,
    workflow: CHIEF_STEWARD_WORKFLOW_NAME,
    version: 1,
    title: RUN_TITLE,
    status,
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: T0,
    updatedAt: T0,
    endedAt: null,
    ...overrides,
  };
}

function resultStep(name: string, result: unknown): WorkflowStep {
  return {
    name,
    kind: "step",
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: result as WorkflowStep["result"],
    said: null,
    startedAt: T0,
    endedAt: T0,
  };
}

function agentStep(
  name: string,
  status: "completed" | "failed" | "running",
  threadId: string | null,
  overrides: Partial<WorkflowStep> = {},
): WorkflowStep {
  return {
    name,
    kind: "agent",
    status,
    attempts: 1,
    detail: null,
    threadId,
    environmentId: null,
    result: null,
    said: null,
    startedAt: T0,
    endedAt: status === "running" ? null : T0,
    ...overrides,
  };
}

function viewSteps(
  stage: StewardViewStage,
  rev: number,
  data: unknown,
  sourceThreadIds: ReadonlyArray<string>,
): ReadonlyArray<WorkflowStep> {
  return chunkJsonForView(stage, data, sourceThreadIds).map((chunk) =>
    resultStep(formatViewChunkStep(stage, rev, chunk.chunkIndex), { ...chunk, rev }),
  );
}

function question(
  name: string,
  kind: string,
  title: string,
  choices: ReadonlyArray<string>,
  data: unknown,
  choiceDetails?: ReadonlyArray<{
    readonly value: string;
    readonly description?: string;
    readonly requireReason?: boolean;
  }>,
): WorkflowQuestion {
  return {
    runId: STEWARD_RUN_ID,
    name,
    kind,
    askedAt: T0,
    thread: null,
    request: {
      title,
      choices,
      ...(choiceDetails !== undefined ? { choiceDetails } : {}),
      data,
    } as unknown as WorkflowQuestion["request"],
  };
}

function setScene(scene: {
  readonly run?: WorkflowRun | undefined;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly questions?: ReadonlyArray<WorkflowQuestion> | undefined;
  readonly steward?: StewardStatus | undefined;
}): void {
  const run = scene.run ?? makeRun("waiting");
  hoisted.snapshot = {
    ...hoisted.snapshot,
    runs: [run],
    questions: scene.questions ?? [],
  };
  hoisted.runDetails = {
    [run.runId]: {
      run,
      ...(scene.steward !== undefined ? { steward: scene.steward } : {}),
      steps: scene.steps,
      references: [],
    },
  };
}

function threadState(projection: OrchestrationV2ThreadProjection): EnvironmentThreadState {
  return {
    data: Option.some(projection),
    status: "live",
    error: Option.none(),
    history: {
      historyCursor: null,
      hasMoreHistory: false,
      loading: false,
      error: null,
      expanded: false,
      latestLocalTurnOrdinal: null,
    },
    sequence: 10,
  };
}

type TodoStep = {
  readonly id: string;
  readonly text: string;
  readonly status: "pending" | "running" | "completed";
};

function coderProjection(options: {
  readonly runStatus: "running" | "completed";
  readonly liveCommand?: string | undefined;
  readonly todoSteps?: ReadonlyArray<TodoStep> | undefined;
}): OrchestrationV2ThreadProjection {
  const runId = RunId.make("run-live-coder-1");
  const running = options.runStatus === "running";
  const item = (id: string, ordinal: number, fields: Record<string, unknown>) => ({
    id: TurnItemId.make(id),
    threadId: CODER_THREAD,
    runId,
    ordinal,
    ...fields,
  });
  return {
    runs: [
      {
        id: runId,
        threadId: CODER_THREAD,
        ordinal: 1,
        status: options.runStatus,
        requestedAt: T0,
        startedAt: T0,
        completedAt: running ? null : T0,
      },
    ],
    turnItems: [
      item("item-cmd-done", 0, {
        type: "command_execution",
        status: "completed",
        input: "git status --porcelain",
      }),
      ...(options.todoSteps === undefined
        ? []
        : [
            item("item-todo", 1, {
              type: "todo_list",
              status: "completed",
              planId: PlanId.make("plan-live"),
              steps: options.todoSteps,
            }),
          ]),
      ...(options.liveCommand === undefined
        ? []
        : [
            item("item-cmd-live", 2, {
              type: "command_execution",
              status: running ? "running" : "completed",
              input: options.liveCommand,
            }),
          ]),
    ],
  } as unknown as OrchestrationV2ThreadProjection;
}

type ShellRouter = ComponentProps<typeof DiscussionShell>["router"];

function shellElement(router: ShellRouter) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <DiscussionShell router={router} />
    </RegistryContext.Provider>
  );
}

function resetTestEnv(): Disposable {
  closeDiscussionShell();
  discussionShellStore.setState(initialShellState, true);
  hoisted.workflowsEnabled = true;
  hoisted.snapshot = {
    workflows: [
      { name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 1, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 2, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 3, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 4, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 5, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 6, triggers: [] },
      { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 7, triggers: [] },
    ],
    runs: [],
    questions: [],
  };
  hoisted.runDetails = {};
  hoisted.definitionFiles = emptyDefinitions();
  hoisted.projects = [];
  hoisted.storeEntries = [];
  hoisted.etagSequence = 0;
  hoisted.commands = [];
  hoisted.failures = {};
  hoisted.signalDelivery = "delivered";
  hoisted.signalSteward = undefined;
  hoisted.allowSourceControlWrite = true;
  hoisted.threadStates = {};
  hoisted.threadReaders.clear();
  threadReaders.clear();
  appAtomRegistry.set(canStartAtom, true);
  appAtomRegistry.set(canAnswerAtom, true);
  appAtomRegistry.set(canSignalAtom, true);
  appAtomRegistry.set(canStoreReadAtom, true);
  appAtomRegistry.set(canStoreWriteAtom, true);
  appAtomRegistry.set(canSaveAtom, true);
  appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
  return {
    [Symbol.dispose]: () => {
      closeDiscussionShell();
    },
  };
}

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(width, height) };
}

const shell = () => must(document.querySelector<HTMLElement>("[data-prd-discussion-shell]"));
const shellShows = (title: string) =>
  expect.element(page.getByRole("dialog", { name: title })).toBeVisible();
const statusPill = (container: HTMLElement) =>
  textOf(must(container.querySelector("[data-steward-status-pill]")));
const roster = (container: HTMLElement) =>
  must(container.querySelector<HTMLElement>("[data-steward-roster-section]"));
const rosterCards = (container: HTMLElement) =>
  Array.from(roster(container).querySelectorAll("[data-steward-roster-card]")).map((card) =>
    card.getAttribute("data-steward-roster-card"),
  );

function expectNoLeak(root: Element, secrets: ReadonlyArray<string>): void {
  const text = textOf(root);
  for (const secret of secrets) expect(text, `leaked in text: ${secret}`).not.toContain(secret);
  for (const element of root.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) {
      for (const secret of secrets) {
        expect(attribute.value, `leaked in ${attribute.name}: ${secret}`).not.toContain(secret);
      }
    }
  }
}

describe("Chief Steward Workbench", () => {
  it("opens in Chief Steward mode, switches to the PRD Debate Room and back, and installs its workflow", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();
    hoisted.snapshot = {
      ...hoisted.snapshot,
      workflows: [{ name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] }],
    };
    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    expect(document.querySelector("[data-prd-discussion-shell]")).toBeNull();

    openDiscussionShell({ environmentId: ENVIRONMENT_ID });
    await shellShows(enCopy.stewardTitle);
    expect(shell().getAttribute("data-shell-mode")).toBe("steward");

    const header = must(shell().querySelector(":scope > header"));
    expect(textOf(header.querySelector("h1"))).toBe(enCopy.stewardTitle);
    expect(textOf(header)).toContain(enCopy.stewardHeaderBadgeNotInstalled);
    expect(shell().parentElement?.className).toContain("no-drag");
    for (const [tab, label] of [
      ["steward", enCopy.stewardModeLabel],
      ["debate", enCopy.debateModeLabel],
    ] as const) {
      const button = must(
        header.querySelector<HTMLButtonElement>(`[data-shell-mode-tab="${tab}"]`),
      );
      expect(textOf(button)).toBe(label);
      expect(button.disabled).toBe(false);
      expect(button.closest('[class*="no-drag"]')).not.toBeNull();
    }

    await expect
      .element(must(screen.container.querySelector("[data-steward-workbench]")))
      .toBeVisible();
    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusIdle);
    expect(textOf(screen.container.querySelector("[data-steward-align-composer]"))).toContain(
      enCopy.stewardAlignInstallHint.replace("{file}", CHIEF_STEWARD_BUNDLE.filename),
    );

    await userEvent.click(must(header.querySelector('[data-shell-mode-tab="debate"]')));
    await shellShows(enCopy.prdDiscussionTitle);
    expect(shell().getAttribute("data-shell-mode")).toBe("debate");
    await expect.element(screen.getByText(enCopy.prdDebateEmptyTitle)).toBeVisible();
    expect(screen.container.querySelector("[data-steward-workbench]")).toBeNull();
    expect(screen.container.querySelector("[data-steward-align-composer]")).toBeNull();
    expect(screen.container.querySelector("[data-prd-open-new-discussion]")).not.toBeNull();

    await userEvent.click(must(header.querySelector('[data-shell-mode-tab="steward"]')));
    await shellShows(enCopy.stewardTitle);
    expect(shell().getAttribute("data-shell-mode")).toBe("steward");
    expect(screen.container.querySelector("[data-steward-workbench]")).not.toBeNull();
    expect(screen.container.querySelector("[data-prd-open-new-discussion]")).toBeNull();
    expect(screen.container.querySelectorAll('[role="tab"]')).toHaveLength(0);

    const installButton = () =>
      must(
        screen.container.querySelector<HTMLButtonElement>(
          "[data-steward-align-composer] [data-prd-install-workflow]",
        ),
      );
    expect(textOf(installButton())).toBe(enCopy.prdInstallButton);
    await userEvent.click(installButton());
    await expect
      .element(must(screen.container.querySelector('[data-prd-install-status="installed"]')))
      .toBeVisible();
    expect(inputsOf("saveDefinition")).toEqual([
      {
        name: CHIEF_STEWARD_BUNDLE.filename,
        source: CHIEF_STEWARD_WORKFLOW_SOURCE,
        expectedSourceSha256: null,
      },
    ]);
    expect(textOf(screen.container.querySelector('[data-prd-install-status="installed"]'))).toBe(
      enCopy.prdInstallSuccess
        .replace("{file}", CHIEF_STEWARD_BUNDLE.filename)
        .replace(
          "{versions}",
          "chief-steward@1, chief-steward@2, chief-steward@3, chief-steward@4, chief-steward@5, chief-steward@6, chief-steward@7",
        ),
    );

    hoisted.snapshot = {
      ...hoisted.snapshot,
      workflows: [
        { name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 2, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 3, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 4, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 5, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 6, triggers: [] },
      ],
    };
    await refresh();
    await expect
      .element(must(screen.container.querySelector("[data-steward-upgrade-badge]")))
      .toBeVisible();
    expect(textOf(header)).toContain(enCopy.stewardHeaderBadgeUpgrade);
    expect(screen.container.querySelector("[data-prd-workflow-installer]")).not.toBeNull();

    hoisted.snapshot = {
      ...hoisted.snapshot,
      workflows: [
        ...hoisted.snapshot.workflows,
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 7, triggers: [] },
      ],
    };
    await refresh();
    await expect.element(screen.getByText(enCopy.stewardHeaderBadgeReady)).toBeVisible();
    expect(screen.container.querySelector("[data-steward-installer-banner]")).toBeNull();
    expect(screen.container.querySelector("[data-steward-upgrade-badge]")).toBeNull();
    await expect
      .element(must(screen.container.querySelector("[data-steward-installer-compact]")))
      .toBeVisible();
    expect(screen.container.querySelector("[data-prd-workflow-installer]")).not.toBeNull();
    expect(screen.container.querySelector('[data-prd-install-status="installed"]')).not.toBeNull();
    expect(screen.container.querySelector("[data-steward-align-input]")).not.toBeNull();
  });

  it("takes a plain-language goal, adds a third reviewer seat, and saves the team by compare-and-swap", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();
    hoisted.projects = [
      {
        id: PROJECT_ID,
        environmentId: ENVIRONMENT_ID,
        title: "t3code",
        workspaceRoot: PROJECT_ROOT,
      },
    ] as unknown as ReadonlyArray<EnvironmentProject>;
    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    openDiscussionShell({ mode: "steward", environmentId: ENVIRONMENT_ID });
    await shellShows(enCopy.stewardTitle);

    const composer = () => must(screen.container.querySelector("[data-steward-align-composer]"));
    await expect.element(composer()).toBeVisible();
    expect(textOf(composer())).toContain(enCopy.stewardAlignHeading);
    const goalInput = must(
      composer().querySelector<HTMLTextAreaElement>("[data-steward-align-input]"),
    );
    expect(goalInput.placeholder).toBe(enCopy.stewardAlignPlaceholder);
    const submit = () =>
      must(composer().querySelector<HTMLButtonElement>("[data-steward-align-submit]"));
    expect(submit().disabled).toBe(true);

    const projectTrigger = must(composer().querySelector("[data-steward-project-select]"));
    expect(textOf(projectTrigger)).toBe(`${enCopy.stewardAlignProjectLabel}: t3code`);
    expect(textOf(projectTrigger)).not.toContain(PROJECT_ROOT);
    expect(textOf(projectTrigger)).not.toContain(PROJECT_ID);

    const teamChip = () => must(composer().querySelector("[data-steward-align-team-chip]"));
    expect(screen.container.querySelector("[data-steward-roster-section]")).toBeNull();
    await userEvent.click(must(composer().querySelector('[data-steward-tier-option="small"]')));
    expect(screen.container.querySelector('[data-steward-journey-step="design"]')).toBeNull();
    expect(textOf(teamChip())).toBe(enCopy.stewardAlignTeamChip.replace("{count}", "3"));

    await userEvent.click(must(composer().querySelector('[data-steward-tier-option="large"]')));
    expect(screen.container.querySelector('[data-steward-journey-step="design"]')).not.toBeNull();
    expect(textOf(teamChip())).toBe(enCopy.stewardAlignTeamChip.replace("{count}", "5"));

    await userEvent.click(must(screen.container.querySelector("[data-steward-team-drawer-btn]")));
    expect(rosterCards(screen.container)).toEqual([
      "steward",
      "reviewer:arch-a",
      "reviewer:arch-b",
      "coder",
      "auditor",
    ]);
    expect(textOf(roster(screen.container))).toContain(
      enCopy.stewardRosterSummary.replace("{total}", "5").replace("{active}", "0"),
    );

    await userEvent.click(
      must(roster(screen.container).querySelector("[data-steward-toggle-team-config]")),
    );
    const panel = () =>
      must(roster(screen.container).querySelector("[data-steward-team-config-panel]"));
    await expect.element(panel()).toBeVisible();
    await expect
      .element(must(panel().querySelector("[data-steward-both-default-hint]")))
      .toBeVisible();
    expect(textOf(panel().querySelector("[data-steward-both-default-hint]"))).toBe(
      enCopy.stewardConfigBothDefaultHint,
    );
    expect(panel().querySelector("[data-steward-same-auditor-warning]")).toBeNull();
    await userEvent.click(must(panel().querySelector("[data-steward-add-reviewer]")));

    const seatC = () => must(panel().querySelector('[data-steward-reviewer-slot="arch-c"]'));
    await expect.element(seatC()).toBeVisible();
    expect(textOf(seatC())).toContain(enCopy.stewardRosterRoleReviewer.replace("{letter}", "C"));
    expect(rosterCards(screen.container)).not.toContain("reviewer:arch-c");

    const seatTrigger = must(seatC().querySelector<HTMLElement>("[data-prd-seat-model-trigger]"));
    expect(textOf(seatTrigger)).toBe(enCopy.stewardConfigModelPlaceholder);
    await userEvent.click(seatTrigger);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /Gemini 4 Neon/ }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await vi.waitFor(() => expect(textOf(seatTrigger)).toContain("Neon"));

    await userEvent.click(must(panel().querySelector("[data-steward-save-team-config]")));
    await expect.element(screen.getByText(enCopy.stewardConfigSavedToast)).toBeVisible();
    const gemini = { instanceId: "inst-2", model: "gemini-4-neon" };
    expect(inputsOf("storeSet")).toEqual([
      {
        key: CHIEF_STEWARD_TEAM_CONFIG_KEY,
        value: {
          version: 1,
          reviewers: [{ id: "arch-a" }, { id: "arch-b" }, { id: "arch-c", model: gemini }],
        },
        expectedEtag: null,
      },
    ]);
    await vi.waitFor(() => expect(rosterCards(screen.container)).toContain("reviewer:arch-c"));
    const seatCCard = () =>
      must(roster(screen.container).querySelector('[data-steward-roster-card="reviewer:arch-c"]'));
    expect(textOf(seatCCard())).toContain(
      enCopy.stewardRosterRoleReviewer.replace("{letter}", "C"),
    );
    expect(textOf(seatCCard())).toContain("gemini-4-neon");
    expect(rosterCards(screen.container)).toEqual([
      "steward",
      "reviewer:arch-a",
      "reviewer:arch-b",
      "reviewer:arch-c",
      "coder",
      "auditor",
    ]);
    expect(textOf(roster(screen.container))).toContain(
      enCopy.stewardRosterSummary.replace("{total}", "6").replace("{active}", "0"),
    );
    expect(textOf(teamChip())).toBe(enCopy.stewardAlignTeamChip.replace("{count}", "6"));

    const elsewhere = {
      version: 1,
      coder: { instanceId: "inst-1", model: "gpt-6.2-sol" },
      reviewers: [{ id: "arch-a" }, { id: "arch-b" }, { id: "arch-c", model: gemini }],
    };
    hoisted.storeEntries[0] = {
      key: CHIEF_STEWARD_TEAM_CONFIG_KEY,
      value: elsewhere,
      etag: "etag-elsewhere",
    };
    await userEvent.click(must(panel().querySelector("[data-steward-add-reviewer]")));
    await expect
      .element(must(panel().querySelector('[data-steward-reviewer-slot="arch-d"]')))
      .toBeVisible();
    await userEvent.click(must(panel().querySelector("[data-steward-save-team-config]")));
    await expect.element(screen.getByText(enCopy.stewardConfigConflictNotice)).toBeVisible();
    expect(inputsOf("storeSet")[1]).toEqual({
      key: CHIEF_STEWARD_TEAM_CONFIG_KEY,
      value: {
        version: 1,
        reviewers: [
          { id: "arch-a" },
          { id: "arch-b" },
          { id: "arch-c", model: gemini },
          { id: "arch-d" },
        ],
      },
      expectedEtag: "etag-1",
    });
    expect(hoisted.storeEntries).toEqual([
      { key: CHIEF_STEWARD_TEAM_CONFIG_KEY, value: elsewhere, etag: "etag-elsewhere" },
    ]);
    await vi.waitFor(() =>
      expect(
        textOf(roster(screen.container).querySelector('[data-steward-roster-card="coder"]')),
      ).toContain("gpt-6.2-sol"),
    );
    expect(panel().querySelector('[data-steward-reviewer-slot="arch-d"]')).toBeNull();
    expect(panel().querySelector("[data-steward-both-default-hint]")).toBeNull();
    expect(rosterCards(screen.container)).not.toContain("reviewer:arch-d");

    await userEvent.fill(goalInput, REQUIREMENT);
    expect(submit().disabled).toBe(false);
    await userEvent.click(submit());
    await expect.element(goalInput).toHaveValue("");
    expect(inputsOf("start")).toEqual([
      {
        workflow: CHIEF_STEWARD_WORKFLOW_NAME,
        version: 7,
        idempotencyKey: expect.any(String),
        input: {
          requirement: REQUIREMENT,
          project: PROJECT_ROOT,
          requestedTier: "large",
          prototypePolicy: "auto",
          fastMode: false,
          candidates: [gemini],
          team: {
            coder: { instanceId: "inst-1", model: "gpt-6.2-sol" },
            reviewers: elsewhere.reviewers,
          },
        },
      },
    ]);
  });

  it("confirms the goal restatement, then takes the business decision with the recommended option marked", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const alignView = (confirmed: boolean): StewardAlignViewPayload => ({
      round: 1,
      requirement: REQUIREMENT,
      project: PROJECT_ROOT,
      confirmed,
      summary: "为历史会话加上可筛选的多维标签，让你在百余条记录里快速找回上下文。",
      goalPoints: ["每个会话可以打多个标签", "侧栏可以按标签筛选", "远程手机端同样可用"],
      assumptions: ["标签只存在本机", "不改变现有置顶与归档"],
      outOfScope: ["不做标签自动推荐", "不做文件夹"],
      plan: {
        crossReview: true,
        formalVerify: false,
        verifyPlan: ["vp test run", "vp run check:changed"],
        rationale: "两位架构模型并行设计并交叉挑刺，写码后再由另一位模型独立终审。",
      },
      threadId: STEWARD_THREAD,
    });
    const pendingAlign = alignView(false);
    const initSteps: ReadonlyArray<WorkflowStep> = [
      resultStep("run/init", {
        startedAtMs: Date.parse(T0),
        startedAtIso: T0,
        worktreeBranch: "chief-steward/runsteward1",
        reviewerIds: ["arch-a", "arch-b"],
      }),
      agentStep("align/brief/1", "completed", STEWARD_THREAD),
      ...viewSteps("plan", 1, pendingAlign.plan, [STEWARD_THREAD]),
      ...viewSteps("align", 1, pendingAlign, [STEWARD_THREAD]),
    ];
    const designThreads = [STEWARD_THREAD, "thread-arch-a", "thread-arch-b"];
    const options: ReadonlyArray<StewardDecisionOption> = [
      {
        id: "opt-manual",
        title: "只做手动标签",
        badge: "最省",
        recommended: false,
        description: "标签全靠你自己打，最稳妥。",
      },
      {
        id: "opt-ai",
        title: "手动加智能建议",
        recommended: true,
        description: "你打标签，模型顺带给出建议。",
      },
      {
        id: "opt-folders",
        title: "改用文件夹",
        recommended: false,
        description: "把会话分进文件夹，不做标签。",
      },
    ];
    const designView = (approved: boolean): StewardDesignViewPayload => ({
      revision: 1,
      crossReviewDone: true,
      formalVerifyDone: false,
      interceptedRisksCount: 3,
      zeroCodeTouched: true,
      headline: "两位架构模型都认为可以直接在现有会话信息上做标签，不必动数据库结构。",
      highlights: [
        { title: "架构交叉把关", detail: "两套独立设计在存储位置上不谋而合。" },
        { title: "提前拦下的风险", detail: "远程手机端的筛选入口原来被漏掉了，已在设计里补上。" },
      ],
      decisionQuestion: {
        prompt: "标签要不要带智能建议？",
        rationale: "智能建议更省事，但会多调用一次模型。",
        options,
      },
      selectedOptionId: approved ? "opt-folders" : null,
      approved,
      threadIds: [STEWARD_THREAD, "thread-arch-a", "thread-arch-b"],
    });
    const pendingDesign = designView(false);
    const alignConfirmedSteps: ReadonlyArray<WorkflowStep> = [
      ...initSteps,
      ...viewSteps("align", 2, alignView(true), [STEWARD_THREAD]),
    ];

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    setScene({
      steps: initSteps,
      questions: [
        question(
          "align/confirm/1",
          "align",
          "大总管复述确认（第 1 轮）",
          ["confirm", "revise", "cancel"],
          {
            round: 1,
            maxRounds: 2,
            summary: pendingAlign.summary,
            goalPoints: pendingAlign.goalPoints,
            assumptions: pendingAlign.assumptions,
            outOfScope: pendingAlign.outOfScope,
            planRationale: pendingAlign.plan.rationale,
          },
        ),
      ],
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const alignPane = () => must(screen.container.querySelector("[data-steward-align-pane]"));
    await expect.element(alignPane()).toBeVisible();
    expect(screen.container.querySelector("[data-steward-align-composer]")).toBeNull();
    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusAlign);
    await expect
      .element(must(screen.container.querySelector('[data-steward-journey-step="align"]')))
      .toHaveAttribute("data-active", "true");
    const restatement = textOf(alignPane());
    expect(restatement).toContain(enCopy.stewardAlignRestateKicker.replace("{round}", "1"));
    expect(restatement).toContain(pendingAlign.summary);
    for (const goal of pendingAlign.goalPoints) expect(restatement).toContain(goal);
    expect(restatement).toContain(
      `${enCopy.stewardAlignAssumptionsLabel}: ${pendingAlign.assumptions.join("；")}`,
    );
    expect(restatement).toContain(
      `${enCopy.stewardAlignOutOfScopeLabel}: ${pendingAlign.outOfScope.join("；")}`,
    );
    expect(restatement).toContain(pendingAlign.plan.rationale);
    expectNoLeak(must(screen.container.querySelector("[data-steward-workbench]")), [
      "vp test run",
      "check:changed",
      "run/init",
      "view/plan/r1",
    ]);

    const runTrigger = must(screen.container.querySelector("[data-steward-run-select]"));
    expect(textOf(runTrigger)).toBe(RUN_TITLE);
    expect(textOf(runTrigger)).not.toContain(STEWARD_RUN_ID);

    await userEvent.click(must(alignPane().querySelector("[data-steward-align-confirm]")));
    expect(inputsOf("answer")).toEqual([
      { runId: STEWARD_RUN_ID, name: "align/confirm/1", choice: "confirm" },
    ]);

    setScene({
      steps: [
        ...alignConfirmedSteps,
        agentStep("design/proposal/1/arch-a", "completed", "thread-arch-a"),
        agentStep("design/proposal/1/arch-b", "completed", "thread-arch-b"),
        agentStep("design/cross-review/1/arch-a", "completed", "thread-arch-a"),
        agentStep("design/cross-review/1/arch-b", "completed", "thread-arch-b"),
        agentStep("design/synthesis/1", "completed", STEWARD_THREAD),
        ...viewSteps("design", 1, pendingDesign, designThreads),
      ],
      questions: [
        question(
          "decision/1",
          "decision",
          pendingDesign.decisionQuestion.prompt,
          ["approve", "revise_design", "cancel"],
          {
            revision: 1,
            maxRevisions: 2,
            prompt: pendingDesign.decisionQuestion.prompt,
            rationale: pendingDesign.decisionQuestion.rationale,
            options,
          },
        ),
      ],
    });
    await refresh();

    const designPane = () => must(screen.container.querySelector("[data-steward-design-pane]"));
    await expect.element(designPane()).toBeVisible();
    expect(screen.container.querySelector("[data-steward-align-pane]")).toBeNull();
    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusDesign);
    await expect
      .element(must(screen.container.querySelector('[data-steward-journey-step="design"]')))
      .toHaveAttribute("data-active", "true");
    const broadcast = textOf(designPane());
    expect(broadcast).toContain(enCopy.stewardDesignKicker);
    expect(broadcast).toContain(enCopy.stewardDesignInterceptedPill.replace("{count}", "3"));
    for (const highlight of pendingDesign.highlights) {
      expect(broadcast).toContain(highlight.title);
      expect(broadcast).toContain(highlight.detail);
    }

    const decisionCard = () => must(designPane().querySelector("[data-steward-decision-card]"));
    const decisionOption = (id: string) =>
      must(decisionCard().querySelector(`[data-steward-decision-option="${id}"]`));
    expect(textOf(must(decisionCard().querySelector("h3")))).toBe(
      pendingDesign.decisionQuestion.prompt,
    );
    expect(textOf(decisionCard())).toContain(pendingDesign.decisionQuestion.rationale);
    for (const option of options) {
      const label = textOf(decisionOption(option.id));
      expect(label.startsWith(option.title), option.id).toBe(true);
      const badge = label.slice(option.title.length).replace(option.description, "").trim();
      const expected =
        option.badge !== undefined
          ? option.badge
          : option.recommended
            ? enCopy.stewardDecisionRecommended
            : "";
      expect(badge, option.id).toBe(expected);
      expect(decisionOption(option.id).className.includes("ring-primary"), option.id).toBe(
        option.recommended,
      );
    }

    await userEvent.click(decisionOption("opt-folders"));
    expect(decisionOption("opt-folders").className).toContain("ring-primary");
    expect(decisionOption("opt-ai").className.includes("ring-primary")).toBe(false);
    await userEvent.fill(
      must(decisionCard().querySelector<HTMLTextAreaElement>("textarea")),
      "先做最小版",
    );
    await userEvent.click(must(designPane().querySelector("[data-steward-design-approve]")));
    expect(inputsOf("answer")[1]).toEqual({
      runId: STEWARD_RUN_ID,
      name: "decision/1",
      choice: "approve",
      reason: "opt-folders: 先做最小版",
    });

    setScene({
      steps: [
        ...alignConfirmedSteps,
        ...viewSteps("design", 1, pendingDesign, designThreads),
        ...viewSteps("design", 2, designView(true), designThreads),
      ],
    });
    await refresh();
    await expect.element(screen.getByText(enCopy.stewardDesignApprovedBadge)).toBeVisible();
    expect(designPane().querySelector("[data-steward-design-approve]")).toBeNull();
    expect(decisionCard().querySelector("textarea")).toBeNull();
    expect(decisionOption("opt-folders").className).toContain("ring-primary");
    expect(decisionOption("opt-ai").className.includes("ring-primary")).toBe(false);
  });

  it("shows build progress in plain language, lets go of the thread when collapsed, and opens the live conversation", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const secretCommand =
      "curl -sS --data @/tmp/secret-payload-9f3a.json 'https://internal.example/hook?token=RAW_TOKEN_LEAK_77'";
    const testCommand =
      "vp test run apps/web/src/custom-dock/prd-discussion/__tests__/ChiefSteward.browser.test.tsx";
    const jsonLabel = '{"cmd":"pnpm vitest run src/**","cwd":"/srv/app","reporter":"json"}';
    const stepNameLabel = "build/runtime-verify/1/0";
    const humanLabel = "通读定稿方案与隔离分支现状";
    const secrets = [
      "curl",
      "secret-payload-9f3a",
      "RAW_TOKEN_LEAK_77",
      "internal.example",
      "vp test",
      "node_modules",
      "ChiefSteward.browser.test",
      '"cmd"',
      "/srv/app",
      "pnpm",
      "vitest",
      "reporter",
      "CHK_TOKEN_5",
      '"status"',
      "build/runtime-verify/1/0",
    ];
    const coderModel = "gemini-4-neon (inst-2)";
    const cleanGit = (step: string) =>
      resultStep(`git-check/${step}`, { ok: true, headSha: COMMIT_SHA, clean: true, error: null });
    const base = {
      worktreePath: "/srv/worktrees/chief-steward-runsteward1",
      branch: "chief-steward/runsteward1",
      commitSha: COMMIT_SHA,
      workingTreeClean: true,
      hasCounterexamples: true,
      actualWriters: ["inst-2\0gemini-4-neon"],
    };
    const buildSteps = (
      implement: StewardBuildStepEntry,
      ce: StewardBuildStepEntry,
      verify: StewardBuildStepEntry,
      audit: StewardBuildStepEntry,
    ): ReadonlyArray<StewardBuildStepEntry> => [implement, ce, verify, audit];
    const audit: StewardBuildStepEntry = {
      key: "spec_audit",
      status: "pending",
      summary: "等实测绿灯后，由未参与写代码的异构模型做独立终审。",
      threadId: null,
    };
    const reworkView: StewardBuildViewPayload = {
      ...base,
      cycle: 1,
      fixRound: 1,
      ceTestsPassedSha: COMMIT_SHA,
      runtimePassedSha: COMMIT_SHA,
      auditPassedSha: null,
      steps: buildSteps(
        {
          key: "implement",
          status: "completed",
          summary: "已在隔离分支完成标签数据与筛选入口的开发。",
          threadId: CODER_THREAD,
          modelLabel: coderModel,
          subSteps: [],
        },
        {
          key: "ce_tests",
          status: "completed",
          summary: "已将 2 个并发反例固化为永久自动防线并通过。",
          threadId: CODER_THREAD,
          modelLabel: coderModel,
        },
        {
          key: "runtime_verify",
          status: "completed",
          summary: "全部自动化检验、场景实测与质量体检已通过。",
          threadId: CODER_THREAD,
          modelLabel: coderModel,
          subSteps: [{ id: "chk-0", label: "✓ 标签筛选场景", status: "done" }],
        },
        {
          key: "spec_audit",
          status: "rework",
          summary: "异构终审提出 2 项改进意见，正在进入第 2 轮返工修复。",
          threadId: AUDITOR_THREAD,
          modelLabel: "gpt-6.2-sol (inst-1)",
        },
      ),
    };
    const firstCycleSteps: ReadonlyArray<WorkflowStep> = [
      resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
      agentStep("build/implement/1", "completed", CODER_THREAD),
      cleanGit("build/implement/1"),
      agentStep("build/ce-tests/1", "completed", CODER_THREAD),
      agentStep("build/runtime-verify/1/0", "completed", CODER_THREAD),
      agentStep("build/runtime-verify/1/1", "completed", CODER_THREAD),
      agentStep("build/spec-audit/1", "completed", AUDITOR_THREAD),
      cleanGit("build/spec-audit/1"),
      ...viewSteps("build", 1, reworkView, [CODER_THREAD, AUDITOR_THREAD]),
    ];
    const cycleTwo: StewardBuildViewPayload = {
      ...base,
      cycle: 2,
      fixRound: 0,
      ceTestsPassedSha: null,
      runtimePassedSha: null,
      auditPassedSha: null,
      steps: buildSteps(
        {
          key: "implement",
          status: "running",
          summary: "正在根据终审意见在隔离分支上完成返工修复。",
          threadId: CODER_THREAD,
          modelLabel: coderModel,
          subSteps: [],
        },
        {
          key: "ce_tests",
          status: "pending",
          summary: "等待编码完成后，把前面查出的 2 个隐患固化为永久单测。",
          threadId: null,
        },
        {
          key: "runtime_verify",
          status: "pending",
          summary: "等待前序步骤完成后执行全套实测与项目体检。",
          threadId: null,
        },
        audit,
      ),
    };
    const secondCycleSteps: ReadonlyArray<WorkflowStep> = [
      ...firstCycleSteps,
      agentStep("build/implement/2", "running", CODER_THREAD),
      ...viewSteps("build", 2, cycleTwo, [CODER_THREAD]),
    ];
    const verifyDone: StewardBuildViewPayload = {
      ...cycleTwo,
      fixRound: 1,
      runtimePassedSha: COMMIT_SHA,
      steps: buildSteps(
        {
          key: "implement",
          status: "completed",
          summary: "返工修复已完成并提交到隔离分支。",
          threadId: CODER_THREAD,
          modelLabel: coderModel,
          subSteps: [],
        },
        cycleTwo.steps[1]!,
        {
          key: "runtime_verify",
          status: "completed",
          summary: "全部自动化检验、场景实测与质量体检已通过。",
          threadId: CODER_THREAD,
          modelLabel: coderModel,
          subSteps: [
            { id: "chk-0", label: "✓ 标签筛选场景", status: "done" },
            { id: "chk-1", label: secretCommand, status: "done" },
            { id: "chk-2", label: jsonLabel, status: "done" },
            { id: "chk-3", label: stepNameLabel, status: "running" },
            {
              id: "chk-4",
              label: `健康检查返回 {"status":"ok","token":"CHK_TOKEN_5"}`,
              status: "pending",
            },
            { id: "chk-5", label: testCommand, status: "pending" },
          ],
        },
        audit,
      ),
    };
    const thirdViewSteps: ReadonlyArray<WorkflowStep> = [
      ...secondCycleSteps,
      agentStep("build/runtime-verify/2/0", "completed", CODER_THREAD),
      ...viewSteps("build", 3, verifyDone, [CODER_THREAD]),
    ];

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    const buildPane = () => must(screen.container.querySelector("[data-steward-build-pane]"));
    const buildCard = (key: string) =>
      must(buildPane().querySelector<HTMLElement>(`[data-steward-build-card="${key}"]`));
    const cardHeader = (key: string) => must(buildCard(key).querySelector(":scope > button"));
    const cardTitle = (key: string) =>
      textOf(must(cardHeader(key).querySelector(":scope > div > div")));
    const cardBadge = (key: string) =>
      textOf(must(cardHeader(key).querySelector(':scope > [data-slot="badge"]')));
    const livePanel = () => must(buildPane().querySelector("[data-steward-live-panel]"));
    const liveAction = () =>
      textOf(must(livePanel().querySelector(":scope > div:first-child span.truncate")));
    const liveStepLabels = () =>
      Array.from(
        livePanel().querySelectorAll("[data-steward-live-substeps] > div > svg + span"),
      ).map(textOf);

    setScene({
      run: makeRun("running"),
      steps: firstCycleSteps,
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);
    await expect.element(buildPane()).toBeVisible();

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusBuild);
    expect(
      Array.from(buildPane().querySelectorAll("[data-steward-build-card]")).map((card) =>
        card.getAttribute("data-steward-build-card"),
      ),
    ).toEqual(["implement", "ce_tests", "runtime_verify", "spec_audit"]);
    expect(["implement", "ce_tests", "runtime_verify", "spec_audit"].map(cardTitle)).toEqual([
      enCopy.stewardBuildStepImplementTitle,
      enCopy.stewardBuildStepCeTitle,
      enCopy.stewardBuildStepVerifyTitle,
      enCopy.stewardBuildStepAuditTitle,
    ]);
    expect(cardBadge("spec_audit")).toBe(enCopy.stewardBuildStateRework);
    expect(cardBadge("implement")).toBe(enCopy.stewardBuildStateDone);
    expect(cardBadge("ce_tests")).toBe(enCopy.stewardBuildStateDone);
    expect(cardBadge("runtime_verify")).toBe(enCopy.stewardBuildStateDone);
    expect(buildPane().querySelector("[data-steward-live-panel]")).toBeNull();

    setScene({ run: makeRun("running"), steps: secondCycleSteps });
    await refresh();
    await expect.element(buildCard("implement")).toHaveAttribute("data-status", "running");
    expect(cardBadge("ce_tests")).toBe(enCopy.stewardBuildStatePending);
    await expect.element(livePanel()).toHaveAttribute("data-steward-live-panel", CODER_THREAD);
    expect(cardBadge("implement")).toBe(enCopy.stewardBuildStateRunningCollapse);
    expect(hoisted.threadReaders.get(coderKey)).toBe(1);
    expect(liveAction()).toBe("正在根据终审意见在隔离分支上完成返工修复。");
    expect(textOf(livePanel())).toContain(
      enCopy.stewardLiveModelPrefix.replace("{model}", coderModel),
    );

    publishThreadState(
      CODER_THREAD,
      threadState(
        coderProjection({
          runStatus: "running",
          liveCommand: secretCommand,
          todoSteps: [
            { id: "s-read", text: humanLabel, status: "completed" },
            { id: "s-json", text: jsonLabel, status: "running" },
            { id: "s-step", text: stepNameLabel, status: "pending" },
          ],
        }),
      ),
    );
    await vi.waitFor(() => expect(liveAction()).toBe(enCopy.stewardLiveCmdGeneric));
    expect(liveStepLabels()).toEqual([
      humanLabel,
      enCopy.stewardLiveCmdGeneric,
      enCopy.stewardLiveActionWorking,
    ]);
    expect(textOf(livePanel())).toContain(enCopy.stewardLiveToolCount.replace("{count}", "2"));
    expectNoLeak(must(screen.container.querySelector("[data-steward-workbench]")), secrets);

    publishThreadState(
      CODER_THREAD,
      threadState(coderProjection({ runStatus: "running", liveCommand: testCommand })),
    );
    await vi.waitFor(() => expect(liveAction()).toBe(enCopy.stewardLiveCmdTests));
    expect(liveStepLabels()).toEqual([]);
    expectNoLeak(must(screen.container.querySelector("[data-steward-workbench]")), secrets);

    await userEvent.click(cardHeader("implement"));
    expect(buildPane().querySelector("[data-steward-live-panel]")).toBeNull();
    expect(cardBadge("implement")).toBe(enCopy.stewardBuildStateRunningExpand);
    await vi.waitFor(() => expect(hoisted.threadReaders.has(coderKey)).toBe(false));

    publishThreadState(CODER_THREAD, threadState(coderProjection({ runStatus: "completed" })));
    setScene({ run: makeRun("running"), steps: thirdViewSteps });
    await refresh();
    await expect.element(buildCard("runtime_verify")).toHaveAttribute("data-status", "completed");
    await userEvent.click(cardHeader("runtime_verify"));
    await expect.element(livePanel()).toHaveAttribute("data-steward-live-panel", CODER_THREAD);
    expect(liveStepLabels()).toEqual([
      "✓ 标签筛选场景",
      enCopy.stewardLiveCmdGeneric,
      enCopy.stewardLiveCmdGeneric,
      enCopy.stewardLiveActionWorking,
      enCopy.stewardLiveCmdGeneric,
      enCopy.stewardLiveCmdTests,
    ]);
    expectNoLeak(must(screen.container.querySelector("[data-steward-workbench]")), secrets);

    await userEvent.click(cardHeader("runtime_verify"));
    await vi.waitFor(() => expect(hoisted.threadReaders.has(coderKey)).toBe(false));
    await userEvent.click(cardHeader("implement"));
    await expect.element(livePanel()).toHaveAttribute("data-steward-live-panel", CODER_THREAD);
    await userEvent.click(
      must(
        livePanel().querySelector<HTMLButtonElement>(
          `[data-steward-open-live-thread="${CODER_THREAD}"]`,
        ),
      ),
    );
    expect(vi.mocked(router.navigate).mock.calls).toEqual([
      [
        {
          to: "/workflows",
          search: { env: ENVIRONMENT_ID, run: STEWARD_RUN_ID, pane: [{ thread: CODER_THREAD }] },
        },
      ],
    ]);
    await vi.waitFor(() => expect(discussionShellStore.getState().open).toBe(false));
  });

  it("shows the four green checks and sends the sign-off, including the one for a late message", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const branch = "chief-steward/runsteward1";
    const trustCards: StewardReportViewPayload["trustCards"] = [
      {
        key: "logic",
        label: "逻辑与并发",
        statusLabel: "全部通过",
        detail: "已拦截并设防 2 个并发边界",
        passed: true,
      },
      {
        key: "behavior",
        label: "真实 AI 行为",
        statusLabel: "全部达标",
        detail: "✓ 标签筛选场景",
        passed: true,
      },
      {
        key: "hygiene",
        label: "隐私与体检",
        statusLabel: "全部绿灯",
        detail: "类型检查、代码规范、多语言及工作区均已通过",
        passed: true,
      },
      {
        key: "audit",
        label: "异构模型终审",
        statusLabel: "一致通过",
        detail: "实现与定稿方案逐条对齐",
        passed: true,
      },
    ];
    const changedFiles = ["apps/web/src/tags/TagStore.ts", "apps/web/src/tags/TagFilter.tsx"];
    const reportView = (delivered: boolean): StewardReportViewPayload => ({
      cycle: 1,
      allPassed: true,
      delivered,
      deliveredSha: delivered ? COMMIT_SHA : null,
      commitSha: COMMIT_SHA,
      worktreePath: "/srv/worktrees/chief-steward-runsteward1",
      branch,
      filesChangedCount: 2,
      interceptedCount: 2,
      trustCards,
      highlights: [
        "已在隔离分支完成标签数据与筛选入口的开发。",
        "独立终审确认与定稿方案完全对齐。",
      ],
      changedFiles,
      residualRisks: [],
      signoffChoice: delivered ? "accept_pr" : null,
      ...(delivered ? { deliveredAtIso: T1 } : {}),
    });
    const reportSteps = (view: StewardReportViewPayload, rev: number) =>
      viewSteps("report", rev, view, [CODER_THREAD, AUDITOR_THREAD]);
    const assembled: ReadonlyArray<WorkflowStep> = [
      resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
      agentStep("build/spec-audit/1", "completed", AUDITOR_THREAD),
      resultStep("report/assemble/1", {
        cycle: 1,
        allPassed: true,
        filesChangedCount: 2,
        interceptedCount: 2,
      }),
    ];
    const signoffData = {
      cycle: 1,
      branch,
      commitSha: COMMIT_SHA,
      filesChangedCount: 2,
      interceptedCount: 2,
    };
    const reportPane = () => must(screen.container.querySelector("[data-steward-report-pane]"));

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    setScene({
      steps: [...assembled, ...reportSteps(reportView(false), 1)],
      questions: [
        question(
          "signoff/1",
          "signoff",
          "全部验收已绿灯，请确认签收交付",
          ["accept_pr", "accept_local", "cancel"],
          signoffData,
        ),
      ],
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    await expect.element(reportPane()).toBeVisible();
    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusReport);
    await expect
      .element(must(screen.container.querySelector('[data-steward-journey-step="report"]')))
      .toHaveAttribute("data-active", "true");
    const report = textOf(reportPane());
    expect(report).toContain(enCopy.stewardReportKicker);
    expect(report).toContain(enCopy.stewardReportGreenPill);
    expect(report).toContain(branch);
    for (const highlight of reportView(false).highlights) expect(report).toContain(highlight);
    const cards = Array.from(reportPane().querySelectorAll("[data-steward-trust-card]"));
    expect(cards.map((card) => card.getAttribute("data-steward-trust-card"))).toEqual([
      "logic",
      "behavior",
      "hygiene",
      "audit",
    ]);
    for (const [index, card] of cards.entries()) {
      const expected = trustCards[index]!;
      expect(Array.from(card.children).map(textOf)).toEqual([
        expected.label,
        expected.statusLabel,
        expected.detail,
      ]);
    }

    await userEvent.click(
      must(
        buttonWithText(reportPane(), enCopy.stewardReportChangedFilesBtn.replace("{count}", "2")),
      ),
    );
    expect(Array.from(reportPane().querySelectorAll("li")).map(textOf)).toEqual(changedFiles);

    await userEvent.click(must(reportPane().querySelector("[data-steward-signoff-local]")));
    await userEvent.click(must(reportPane().querySelector("[data-steward-signoff-accept]")));
    expect(inputsOf("answer")).toEqual([
      { runId: STEWARD_RUN_ID, name: "signoff/1", choice: "accept_local" },
      { runId: STEWARD_RUN_ID, name: "signoff/1", choice: "accept_pr" },
    ]);

    const late = "能不能顺手把筛选也加上？";
    setScene({
      steps: [...assembled, ...reportSteps(reportView(false), 1)],
      questions: [
        question(
          "signoff/1/late-check",
          "signoff",
          "收到 1 条补充插话，是否仍按当前状态签收？",
          ["confirm_deliver", "abort"],
          { cycle: 1, lateInterjections: [late] },
        ),
      ],
    });
    await refresh();
    await expect.element(screen.getByText(late)).toBeVisible();
    expect(textOf(reportPane())).toContain(enCopy.stewardReportLateNotice.replace("{count}", "1"));
    expect(reportPane().querySelector("[data-steward-signoff-accept]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-local]")).toBeNull();
    await userEvent.click(must(buttonWithText(reportPane(), enCopy.stewardReportConfirmLateBtn)));
    expect(inputsOf("answer")[2]).toEqual({
      runId: STEWARD_RUN_ID,
      name: "signoff/1/late-check",
      choice: "confirm_deliver",
    });

    setScene({
      run: makeRun("waiting", { version: 5 }),
      steps: [...assembled, ...reportSteps(reportView(false), 1)],
      questions: [
        question(
          "signoff/2",
          "signoff",
          "请签收",
          ["accept_local", "request_rework", "cancel"],
          {
            cycle: 2,
            branch,
            worktreePath: "/tmp/steward-v5",
            commitSha: COMMIT_SHA,
            baseRef: "main",
            baseCommitSha: COMMIT_SHA,
            coderThreadId: null,
            auditorThreadId: null,
            completedSlices: [{ sliceId: "S1", title: "Core", commitSha: COMMIT_SHA }],
          },
          [{ value: "request_rework", requireReason: true }],
        ),
      ],
    });
    await refresh();
    expect(reportPane().querySelector("[data-steward-signoff-confirm-late]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-cancel]")).not.toBeNull();
    expect(buttonWithText(reportPane(), enCopy.stewardReportRequestReworkBtn)).toBeTruthy();
    await userEvent.click(must(reportPane().querySelector("[data-steward-signoff-local]")));
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "signoff/2",
      choice: "accept_local",
    });

    setScene({
      run: makeRun("completed", { endedAt: T1, updatedAt: T1 }),
      steps: [
        ...assembled,
        ...reportSteps(reportView(false), 1),
        ...reportSteps(reportView(true), 2),
      ],
    });
    await refresh();
    await expect.element(screen.getByText(enCopy.stewardReportDeliveredPill)).toBeVisible();
    const delivered = textOf(reportPane());
    expect(delivered).toContain(enCopy.stewardReportDeliveredKicker);
    expect(delivered).not.toContain(enCopy.stewardReportAcceptPrBtn);
    expect(delivered).not.toContain(late);
  });

  it("offers only the recovery choices that can work when the failed seat may not be reused", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const gemini = { instanceId: "inst-2", model: "gemini-4-neon" };
    const recoveries = [
      "recover/build/implement/1/1",
      "recover/build/ce-tests/1/1",
      "recover/build/runtime-verify/1/0/1",
    ] as const;
    const recoverData = (name: string, overrides: Record<string, unknown>) => ({
      recoverStep: name,
      failedStepPath: name.replace(/^recover\//, "").replace(/\/\d+$/, ""),
      attemptCount: 1,
      maxRecover: 6,
      stage: "隔离分支编码",
      seatRole: "coder",
      failureReason: "Agent turn failed: the provider timed out",
      failedThreadId: CODER_THREAD,
      failedEnvironment: null,
      currentModel: gemini,
      forbidModelKeys: ["inst-3\0claude-opus-5-5"],
      canSkip: false,
      canRollback: false,
      ...overrides,
    });
    const failedBuild: StewardBuildViewPayload = {
      cycle: 1,
      fixRound: 0,
      worktreePath: null,
      branch: "chief-steward/runsteward1",
      commitSha: null,
      workingTreeClean: false,
      hasCounterexamples: false,
      actualWriters: [],
      ceTestsPassedSha: null,
      runtimePassedSha: null,
      auditPassedSha: null,
      steps: [
        { key: "implement", status: "failed", summary: "", threadId: CODER_THREAD },
        { key: "ce_tests", status: "pending", summary: "", threadId: null },
        { key: "runtime_verify", status: "pending", summary: "", threadId: null },
        { key: "spec_audit", status: "pending", summary: "", threadId: null },
      ],
    };
    const choiceCopy = new Set([
      enCopy.stewardRecoverSwitchBtn,
      enCopy.stewardRecoverRetryBtn,
      enCopy.stewardLiveOpenThread,
      enCopy.stewardRecoverTakeoverBtn,
      enCopy.stewardRecoverAbortBtn,
    ]);
    const recoverCard = () => must(screen.container.querySelector("[data-steward-recover-card]"));
    const recoverChoices = () =>
      Array.from(recoverCard().querySelectorAll<HTMLButtonElement>("button"))
        .map((button) => ({ text: textOf(button), disabled: button.disabled }))
        .filter((button) => choiceCopy.has(button.text));
    const scene = (name: string, data: Record<string, unknown>) => ({
      run: makeRun("waiting"),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
        agentStep("build/implement/1", "failed", CODER_THREAD),
        ...viewSteps("build", 1, failedBuild, [CODER_THREAD]),
      ],
      questions: [
        question(
          name,
          "recover",
          "需要你协助处理：隔离分支编码 遇到阻塞",
          ["retry_same", "switch_model", "human_takeover", "abort"],
          data,
        ),
      ],
    });
    const recoverPicker = () =>
      must(recoverCard().querySelector<HTMLElement>("[data-prd-seat-model-trigger]"));

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    setScene(scene(recoveries[0], recoverData(recoveries[0], {})));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    await expect
      .element(recoverCard())
      .toHaveAttribute(
        "data-steward-recover-card",
        `${STEWARD_RUN_ID}:recover/build/implement/1/1`,
      );
    expect(textOf(recoverCard())).toContain(
      enCopy.stewardRecoverHeading.replace("{stage}", "隔离分支编码"),
    );
    expect(textOf(recoverCard())).toContain(
      enCopy.stewardRecoverAttemptBadge.replace("{attempt}", "1").replace("{max}", "6"),
    );
    expect(recoverChoices()).toEqual([
      { text: enCopy.stewardRecoverSwitchBtn, disabled: false },
      { text: enCopy.stewardRecoverRetryBtn, disabled: false },
      { text: enCopy.stewardLiveOpenThread, disabled: false },
      { text: enCopy.stewardRecoverTakeoverBtn, disabled: false },
      { text: enCopy.stewardRecoverAbortBtn, disabled: false },
    ]);

    await userEvent.click(must(buttonWithText(recoverCard(), enCopy.stewardRecoverRetryBtn)));
    await userEvent.click(must(buttonWithText(recoverCard(), enCopy.stewardRecoverTakeoverBtn)));
    expect(inputsOf("answer")).toEqual([
      { runId: STEWARD_RUN_ID, name: recoveries[0], choice: "retry_same" },
      { runId: STEWARD_RUN_ID, name: recoveries[0], choice: "human_takeover" },
    ]);

    await userEvent.click(recoverPicker());
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /GPT-6\.2-Sol/ }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await userEvent.click(must(buttonWithText(recoverCard(), enCopy.stewardRecoverSwitchBtn)));
    expect(inputsOf("answer")[2]).toEqual({
      runId: STEWARD_RUN_ID,
      name: recoveries[0],
      choice: "switch_model",
      reason: '{"instanceId":"inst-1","model":"gpt-6.2-sol"}',
    });

    setScene(
      scene(
        recoveries[1],
        recoverData(recoveries[1], { currentModel: null, forbidModelKeys: ["__default__"] }),
      ),
    );
    await refresh();
    await vi.waitFor(() =>
      expect(textOf(recoverCard())).toContain(enCopy.stewardRecoverPickerLabel),
    );
    expect(recoverChoices()).toEqual([
      { text: enCopy.stewardRecoverSwitchBtn, disabled: true },
      { text: enCopy.stewardLiveOpenThread, disabled: false },
      { text: enCopy.stewardRecoverAbortBtn, disabled: false },
    ]);
    expect(textOf(recoverCard())).not.toContain(enCopy.stewardRecoverRetryBtn);
    expect(textOf(recoverCard())).not.toContain(enCopy.stewardRecoverTakeoverBtn);

    setScene(
      scene(
        recoveries[2],
        recoverData(recoveries[2], { forbidModelKeys: ["inst-2\0gemini-4-neon"] }),
      ),
    );
    await refresh();
    await vi.waitFor(() =>
      expect(textOf(recoverCard())).toContain(enCopy.stewardRecoverCollisionError),
    );
    expect(recoverChoices()).toEqual([
      { text: enCopy.stewardRecoverSwitchBtn, disabled: true },
      { text: enCopy.stewardLiveOpenThread, disabled: false },
      { text: enCopy.stewardRecoverAbortBtn, disabled: false },
    ]);

    await userEvent.click(recoverPicker());
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /Gemini 4 Neon/ }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    expect(must(buttonWithText(recoverCard(), enCopy.stewardRecoverSwitchBtn)).disabled).toBe(true);
    expect(inputsOf("answer")).toHaveLength(3);

    await userEvent.click(must(buttonWithText(recoverCard(), enCopy.stewardRecoverAbortBtn)));
    expect(inputsOf("answer")[3]).toEqual({
      runId: STEWARD_RUN_ID,
      name: recoveries[2],
      choice: "abort",
    });
  });

  it("carries notes to the steward while the task runs, and closes the bar once the task has ended", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const buildView: StewardBuildViewPayload = {
      cycle: 1,
      fixRound: 0,
      worktreePath: null,
      branch: "chief-steward/runsteward1",
      commitSha: null,
      workingTreeClean: false,
      hasCounterexamples: false,
      actualWriters: [],
      ceTestsPassedSha: null,
      runtimePassedSha: null,
      auditPassedSha: null,
      steps: [
        {
          key: "implement",
          status: "running",
          summary: "正在隔离分支上按定稿方案编码，不触碰你当前工作区。",
          threadId: null,
        },
        {
          key: "ce_tests",
          status: "skipped",
          summary: "前面数学验真未产生额外反例，此项已自动免除。",
          threadId: null,
        },
        { key: "runtime_verify", status: "pending", summary: "", threadId: null },
        { key: "spec_audit", status: "pending", summary: "", threadId: null },
      ],
    };
    const buildSteps: ReadonlyArray<WorkflowStep> = [
      resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
      ...viewSteps("build", 1, buildView, []),
    ];
    const talkInput = () =>
      must(screen.container.querySelector<HTMLInputElement>("[data-steward-talk-input]"));
    const talkSend = () =>
      must(screen.container.querySelector<HTMLButtonElement>("[data-steward-talk-send]"));
    type Signal = {
      readonly runId: string;
      readonly messageId: string;
      readonly value: { readonly text: string; readonly messageId: string };
    };
    const signals = () => inputsOf("signal") as ReadonlyArray<Signal>;

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    openDiscussionShell({ mode: "steward", environmentId: ENVIRONMENT_ID });
    await shellShows(enCopy.stewardTitle);
    expect(screen.container.querySelector("[data-steward-align-composer]")).not.toBeNull();
    expect(talkInput().disabled).toBe(true);

    setScene({ run: makeRun("running"), steps: buildSteps });
    await refresh();
    await expect.element(talkInput()).toBeEnabled();
    expect(talkInput().placeholder).toBe(enCopy.stewardTalkPlaceholder);
    expect(talkSend().disabled).toBe(true);

    await userEvent.fill(talkInput(), "顺手把筛选也加上");
    expect(talkSend().disabled).toBe(false);
    await userEvent.click(talkSend());
    await expect
      .element(must(screen.container.querySelector('[data-steward-talk-feedback="delivered"]')))
      .toHaveTextContent(enCopy.stewardTalkToastDelivered);
    expect(signals()).toHaveLength(1);
    expect(signals()[0]!.runId).toBe(STEWARD_RUN_ID);
    expect(signals()[0]!.messageId.length).toBeGreaterThan(10);
    expect(signals()[0]!.value).toEqual({
      text: "顺手把筛选也加上",
      messageId: signals()[0]!.messageId,
    });
    await expect.element(talkInput()).toHaveValue("");

    hoisted.signalDelivery = "buffered";
    await userEvent.fill(talkInput(), "另外请补一份使用说明");
    await userEvent.click(talkSend());
    await expect
      .element(must(screen.container.querySelector('[data-steward-talk-feedback="buffered"]')))
      .toHaveTextContent(enCopy.stewardTalkToastBuffered);
    expect(signals()).toHaveLength(2);
    expect(signals()[1]!.messageId).not.toBe(signals()[0]!.messageId);
    expect(signals()[1]!.value.text).toBe("另外请补一份使用说明");

    hoisted.signalDelivery = "delivered";
    hoisted.failures.signal = "The run is not active";
    await userEvent.fill(talkInput(), "这条要重发");
    await userEvent.click(talkSend());
    await expect
      .element(must(screen.container.querySelector('[data-steward-talk-feedback="error"]')))
      .toHaveTextContent(`${enCopy.stewardTalkToastError}: The run is not active`);
    expect(talkInput().value).toBe("这条要重发");
    await userEvent.click(talkSend());
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[data-steward-talk-feedback="delivered"]'),
      ).not.toBeNull(),
    );
    expect(signals().map((signal) => signal.messageId)).toEqual([
      signals()[0]!.messageId,
      signals()[1]!.messageId,
      signals()[2]!.messageId,
      signals()[2]!.messageId,
    ]);
    expect(
      new Set([signals()[0]!.messageId, signals()[1]!.messageId, signals()[2]!.messageId]).size,
    ).toBe(3);
    expect(signals()[3]!.value).toEqual({
      text: "这条要重发",
      messageId: signals()[2]!.messageId,
    });

    for (const status of ["completed", "cancelled"] as const) {
      setScene({ run: makeRun(status, { endedAt: T1 }), steps: buildSteps });
      await refresh();
      await expect.element(talkInput()).toBeDisabled();
      expect(talkInput().placeholder).toBe(enCopy.stewardTalkEndedPlaceholder);
      expect(talkSend().disabled).toBe(true);
    }
    expect(signals()).toHaveLength(4);
  });

  it("renders rework-limit recovery actions (add cycle, switch auditor, accept risks) and stopped run banner with thread jump", async () => {
    const buildPayload = {
      cycle: 3,
      fixRound: 0,
      worktreePath: "/tmp/wt-d3f082a0c",
      branch: "chief-steward/d3f082a0cdda",
      commitSha: "a0771ffe705695ef7b898a79401af7b104c7de46",
      workingTreeClean: true,
      hasCounterexamples: false,
      actualWriters: ["inst-1\0gemini-4-hydrogen"],
      ceTestsPassedSha: null,
      runtimePassedSha: "a0771ffe705695ef7b898a79401af7b104c7de46",
      auditPassedSha: null,
      steps: [
        {
          key: "implement",
          status: "completed",
          summary: "done",
          threadId: CODER_THREAD,
        },
        {
          key: "spec_audit",
          status: "rework",
          summary: "7 open findings",
          threadId: AUDITOR_THREAD,
        },
      ],
    };

    const reworkStep = "recover/build/rework-limit/3/1";
    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    setScene({
      run: makeRun("waiting"),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a"] }),
        agentStep("build/implement/3", "completed", CODER_THREAD),
        agentStep("build/spec-audit/3", "completed", AUDITOR_THREAD),
        ...viewSteps("build", 1, buildPayload, [CODER_THREAD, AUDITOR_THREAD]),
      ],
      questions: [
        question(
          reworkStep,
          "recover",
          "返工轮次已达上限（第 3/3 轮），请选择补救方式",
          ["retry_same", "switch_model", "switch_auditor", "human_takeover", "abort"],
          {
            recoverStep: reworkStep,
            failedStepPath: "build/rework-limit/3",
            attemptCount: 1,
            maxRecover: 6,
            stage: "返工轮次已达上限（第 3/3 轮）",
            seatRole: "coder",
            failureReason: "已连续 3 轮返工，异构终审仍未放行",
            failedThreadId: AUDITOR_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: { instanceId: "inst-1", model: "gemini-4-hydrogen" },
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
            recoverMode: "rework_exhausted",
            blockingFindings: ["Finding A", "Finding B"],
            canAddCycle: true,
            canSwitchAuditor: true,
            canApproveWithRisks: true,
            auditorModel: { instanceId: "inst-1", model: "gpt-6.2-sol" },
            forbidAuditorModelKeys: ["inst-1\0gemini-4-hydrogen"],
            branch: "chief-steward/d3f082a0cdda",
            worktreePath: "/tmp/wt-d3f082a0c",
            commitSha: "a0771ffe705695ef7b898a79401af7b104c7de46",
          },
        ),
      ],
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const recoverCard = () => must(screen.container.querySelector("[data-steward-recover-card]"));
    await expect
      .element(recoverCard())
      .toHaveAttribute("data-steward-recover-mode", "rework_exhausted");
    expect(textOf(recoverCard())).toContain("Finding A");
    expect(textOf(recoverCard())).toContain("chief-steward/d3f082a0cdda");

    const switchAuditorBtn = () =>
      must(
        recoverCard().querySelector<HTMLButtonElement>(
          '[data-steward-recover-choice="switch_auditor"]',
        ),
      );
    expect(switchAuditorBtn().disabled).toBe(true);

    const picker = must(recoverCard().querySelector<HTMLElement>("[data-prd-seat-model-trigger]"));
    await userEvent.click(picker);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /GPT-6\.2-Sol/ }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    expect(switchAuditorBtn().disabled).toBe(false);

    await userEvent.click(switchAuditorBtn());
    await userEvent.click(
      must(
        recoverCard().querySelector<HTMLButtonElement>(
          '[data-steward-recover-choice="human_takeover"]',
        ),
      ),
    );
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: reworkStep,
        choice: "switch_auditor",
        reason: '{"instanceId":"inst-1","model":"gpt-6.2-sol"}',
      },
      {
        runId: STEWARD_RUN_ID,
        name: reworkStep,
        choice: "human_takeover",
      },
    ]);

    setScene({
      run: makeRun("stopped", {
        endedAt: T1,
        detail: "已达返工轮次上限（3 轮），用户确认中止",
      }),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a"] }),
        agentStep("build/implement/3", "completed", CODER_THREAD),
        agentStep("build/spec-audit/3", "completed", AUDITOR_THREAD),
        ...viewSteps(
          "build",
          2,
          {
            ...buildPayload,
            steps: [
              {
                key: "implement",
                status: "completed",
                summary: "done",
                threadId: CODER_THREAD,
              },
              {
                key: "spec_audit",
                status: "running",
                summary: "正在由未参与写代码的异构模型在只读模式下逐条独立验收。",
                threadId: AUDITOR_THREAD,
              },
            ],
          },
          [CODER_THREAD, AUDITOR_THREAD],
        ),
      ],
      questions: [],
    });
    await refresh();

    const stoppedBanner = must(screen.container.querySelector("[data-steward-stopped-banner]"));
    expect(textOf(stoppedBanner)).toContain("已达返工轮次上限（3 轮），用户确认中止");
    expect(textOf(stoppedBanner)).toContain("chief-steward/d3f082a0cdda");
    expect(textOf(stoppedBanner)).toContain("a0771ffe");

    const auditCard = must(
      screen.container.querySelector<HTMLElement>('[data-steward-build-card="spec_audit"]'),
    );
    expect(auditCard.getAttribute("data-status")).toBe("stopped");
    expect(textOf(auditCard)).toContain(enCopy.stewardBuildStateStopped);
    expect(textOf(auditCard)).not.toContain(enCopy.stewardBuildStateRunningCollapse);
    expect(textOf(auditCard)).not.toContain(enCopy.stewardBuildStateRunningExpand);
    expect(auditCard.querySelector("[data-steward-live-panel]")).toBeNull();

    await userEvent.click(must(auditCard.querySelector<HTMLButtonElement>("button")));
    const stoppedLivePanel = must(
      auditCard.querySelector<HTMLElement>("[data-steward-live-panel]"),
    );
    expect(stoppedLivePanel.getAttribute("data-steward-live-active")).toBe("false");
    expect(textOf(stoppedLivePanel)).toContain(enCopy.stewardLiveEndedPrefix);
    expect(textOf(stoppedLivePanel)).not.toContain(enCopy.stewardLiveNowPrefix);

    const openThreadBtn = must(
      stoppedBanner.querySelector<HTMLButtonElement>("[data-steward-stopped-open-thread]"),
    );
    await userEvent.click(openThreadBtn);
    expect((router.navigate as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
  });

  it("renders built-in browser screenshot gallery, missing-screenshot rework flow, and hands off workflow ID to a new chat", async () => {
    using _env = resetTestEnv();
    hoisted.projects = [
      {
        id: PROJECT_ID,
        environmentId: ENVIRONMENT_ID,
        title: "t3code",
        workspaceRoot: PROJECT_ROOT,
      },
    ] as unknown as ReadonlyArray<EnvironmentProject>;
    const tinyPngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8e8AAAAASUVORK5CYII=";
    const baseReport = {
      cycle: 1,
      allPassed: false,
      delivered: false,
      deliveredSha: null,
      commitSha: "3fba48f100000000000000000000000000000000",
      worktreePath: "/home/rayen/.t3/worktrees/zjsf/chief-steward-9a27e00a2",
      branch: "chief-steward/9a27e00a25b4",
      filesChangedCount: 2,
      interceptedCount: 0,
      trustCards: [
        { key: "logic", label: "Logic", statusLabel: "Passed", detail: "ok", passed: true },
        {
          key: "behavior",
          label: "Visual verify",
          statusLabel: "Missing screenshots",
          detail: "No built-in browser screenshot captured",
          passed: false,
        },
        { key: "hygiene", label: "Hygiene", statusLabel: "Clean", detail: "ok", passed: true },
        { key: "audit", label: "Audit", statusLabel: "Passed", detail: "ok", passed: true },
      ],
      highlights: ["Added watermark component"],
      changedFiles: ["src/components/LicenseWatermark.vue"],
      residualRisks: ["Missing built-in browser screenshot for LicenseWatermark.vue"],
      signoffChoice: null,
      baseRef: "zchsp",
      uiPageFiles: ["src/components/LicenseWatermark.vue"],
      uiScreenshots: [],
      uiVisualCheckStatus: "missing_screenshots" as const,
      uiScreenshotUnavailableReason: "preview server was offline",
      coderThreadId: CODER_THREAD,
      auditorThreadId: AUDITOR_THREAD,
    };

    const router = {
      navigate: vi.fn().mockResolvedValue(undefined),
      state: { matches: [] },
    } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    setScene({
      run: makeRun("waiting"),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a"] }),
        agentStep("build/implement/1", "completed", CODER_THREAD),
        agentStep("build/spec-audit/1", "completed", AUDITOR_THREAD),
        ...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD]),
      ],
      questions: [
        question(
          "signoff/1",
          "signoff",
          "改动涉及前端页面但缺少内置浏览器截图",
          ["accept_pr", "accept_local", "request_rework", "cancel"],
          {
            cycle: 1,
            branch: baseReport.branch,
            worktreePath: baseReport.worktreePath,
            commitSha: baseReport.commitSha,
            baseRef: "zchsp",
            uiPageFiles: baseReport.uiPageFiles,
            uiVisualCheckStatus: "missing_screenshots",
            uiScreenshotUnavailableReason: "preview server was offline",
            coderThreadId: CODER_THREAD,
            auditorThreadId: AUDITOR_THREAD,
          },
        ),
      ],
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const missingBox = must(screen.container.querySelector("[data-steward-visual-missing]"));
    expect(textOf(missingBox)).toContain("src/components/LicenseWatermark.vue");
    expect(textOf(missingBox)).toContain("preview server was offline");
    const behaviorCard = must(
      screen.container.querySelector<HTMLElement>('[data-steward-trust-card="behavior"]'),
    );
    expect(behaviorCard.getAttribute("data-passed")).toBe("false");

    await userEvent.click(
      must(screen.container.querySelector<HTMLButtonElement>("[data-steward-signoff-rework]")),
    );
    const reworkInput = must(
      screen.container.querySelector<HTMLTextAreaElement>("[data-steward-rework-input]"),
    );
    await userEvent.fill(reworkInput, "Please capture the license preview modal in browser");
    await userEvent.click(
      must(screen.container.querySelector<HTMLButtonElement>("[data-steward-rework-submit]")),
    );
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "signoff/1",
      choice: "request_rework",
      reason: "Please capture the license preview modal in browser",
    });

    setScene({
      run: makeRun("waiting"),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a"] }),
        agentStep("build/implement/2", "completed", CODER_THREAD),
        agentStep("build/spec-audit/2", "completed", AUDITOR_THREAD),
        ...viewSteps(
          "report",
          2,
          {
            ...baseReport,
            cycle: 2,
            allPassed: true,
            residualRisks: [],
            uiVisualCheckStatus: "verified_browser" as const,
            uiScreenshots: [
              {
                path: tinyPngDataUrl,
                label: "Business License Modal",
                caption: "Diagonal watermark covers full license area",
                url: "/enterprise/detail?id=1",
                viewport: "1440x900",
                source: "builtin_browser" as const,
                threadId: CODER_THREAD,
              },
            ],
          },
          [CODER_THREAD, AUDITOR_THREAD],
        ),
      ],
      questions: [],
    });
    await refresh();

    const gallery = must(screen.container.querySelector("[data-steward-visual-gallery]"));
    expect(textOf(gallery)).toContain("Business License Modal");
    const shotBtn = must(gallery.querySelector<HTMLButtonElement>("[data-steward-visual-shot]"));
    await userEvent.click(shotBtn);
    const lightbox = must(screen.container.querySelector("[data-steward-visual-lightbox]"));
    expect(textOf(lightbox)).toContain("Business License Modal");
    await userEvent.click(
      must(lightbox.querySelector<HTMLButtonElement>("[data-steward-lightbox-close]")),
    );
    expect(screen.container.querySelector("[data-steward-visual-lightbox]")).toBeNull();

    const handoffBtn = must(
      screen.container.querySelector<HTMLButtonElement>("[data-steward-handoff-chat]"),
    );
    await userEvent.click(handoffBtn);
    await vi.waitFor(() => {
      const navCalls = (router.navigate as ReturnType<typeof vi.fn>).mock.calls;
      expect(navCalls.some((call) => call[0]?.to === "/draft/$draftId")).toBe(true);
    });
    const navCall = (router.navigate as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0]?.to === "/draft/$draftId",
    );
    const createdDraftId = navCall?.[0]?.params?.draftId as string;
    const draftState = useComposerDraftStore.getState().getComposerDraft(createdDraftId as never);
    expect(draftState?.prompt).toContain(`Workflow ID: ${STEWARD_RUN_ID}`);
    expect(draftState?.prompt).toContain("chief-steward/9a27e00a25b4");
  });

  it("launches chief-steward@7 with explicit fastMode and optional heterogeneous backup candidates", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();
    hoisted.projects = [
      {
        id: PROJECT_ID,
        environmentId: ENVIRONMENT_ID,
        title: "t3code",
        workspaceRoot: PROJECT_ROOT,
      },
    ] as unknown as ReadonlyArray<EnvironmentProject>;
    hoisted.storeEntries = [
      {
        key: CHIEF_STEWARD_TEAM_CONFIG_KEY,
        value: {
          version: 1,
          coder: { instanceId: "inst-1", model: "gpt-6.2-sol" },
          reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
        },
        etag: "etag-init",
      },
    ];
    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    openDiscussionShell({ mode: "steward", environmentId: ENVIRONMENT_ID });
    await shellShows(enCopy.stewardTitle);

    const composer = () => must(screen.container.querySelector("[data-steward-align-composer]"));
    await vi.waitFor(() =>
      expect(
        composer().querySelector('[data-steward-candidate-chip="inst-2::gemini-4-neon"]'),
      ).not.toBeNull(),
    );
    expect(
      composer().querySelector('[data-steward-candidate-chip="inst-1::gpt-6.2-sol"]'),
    ).toBeNull();
    expect(
      composer()
        .querySelector("[data-steward-candidates-mode]")
        ?.getAttribute("data-steward-candidates-mode"),
    ).toBe("auto_heterogeneous");

    const fastSwitch = () =>
      must(composer().querySelector<HTMLElement>("[data-steward-fast-mode-switch]"));
    await userEvent.click(fastSwitch());

    const goalInput = () =>
      must(composer().querySelector<HTMLTextAreaElement>("[data-steward-align-input]"));
    const submit = () =>
      must(composer().querySelector<HTMLButtonElement>("[data-steward-align-submit]"));

    await userEvent.fill(goalInput(), "Fast mode with heterogeneous backup");
    await userEvent.click(submit());
    await expect.element(goalInput()).toHaveValue("");
    expect(inputsOf("start")[0]).toEqual({
      workflow: CHIEF_STEWARD_WORKFLOW_NAME,
      version: 7,
      idempotencyKey: expect.any(String),
      input: {
        requirement: "Fast mode with heterogeneous backup",
        project: PROJECT_ROOT,
        requestedTier: "auto",
        prototypePolicy: "auto",
        fastMode: true,
        candidates: [{ instanceId: "inst-2", model: "gemini-4-neon" }],
        team: {
          coder: { instanceId: "inst-1", model: "gpt-6.2-sol" },
          reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
        },
      },
    });

    await userEvent.click(must(composer().querySelector("[data-steward-candidates-clear]")));
    expect(composer().querySelector("[data-steward-candidates-empty]")).not.toBeNull();
    await userEvent.click(fastSwitch());
    await userEvent.fill(goalInput(), "Standard mode without backup pool");
    await userEvent.click(submit());
    await expect.element(goalInput()).toHaveValue("");
    expect(inputsOf("start")[1]).toEqual({
      workflow: CHIEF_STEWARD_WORKFLOW_NAME,
      version: 7,
      idempotencyKey: expect.any(String),
      input: {
        requirement: "Standard mode without backup pool",
        project: PROJECT_ROOT,
        requestedTier: "auto",
        prototypePolicy: "auto",
        fastMode: false,
        team: {
          coder: { instanceId: "inst-1", model: "gpt-6.2-sol" },
          reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
        },
      },
    });
    expect("candidates" in (inputsOf("start")[1]!.input as Record<string, unknown>)).toBe(false);

    await userEvent.click(must(composer().querySelector("[data-steward-candidates-reset]")));
    expect(
      composer().querySelector('[data-steward-candidate-chip="inst-2::gemini-4-neon"]'),
    ).not.toBeNull();
  });

  it("handles v3 pause, takeover, cyclic return_verify/return_continue, consent, receipts, and hides controls on v1/v2 runs", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const buildSteps: ReadonlyArray<WorkflowStep> = [
      resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
      ...viewSteps(
        "build",
        1,
        {
          cycle: 1,
          fixRound: 0,
          worktreePath: "/tmp/wt-v3",
          branch: "chief-steward/v3",
          commitSha: null,
          workingTreeClean: true,
          hasCounterexamples: false,
          actualWriters: [],
          ceTestsPassedSha: null,
          runtimePassedSha: null,
          auditPassedSha: null,
          steps: [],
        },
        [],
      ),
    ];

    const statusOf = (
      phase: StewardStatus["phase"],
      epoch: number,
      overrides: Partial<StewardStatus> = {},
    ): StewardStatus => ({
      phase,
      epoch,
      spent: 2,
      limit: 10,
      lastConsumedSeq: 1,
      maxReceivedSeq: 2,
      degraded: false,
      worktreePath: "/tmp/wt-v3",
      ...overrides,
    });

    type SignalPayload = {
      readonly runId: string;
      readonly messageId: string;
      readonly value: unknown;
      readonly control?: { readonly action: string; readonly epoch: number };
    };
    const signals = () => inputsOf("signal") as ReadonlyArray<SignalPayload>;

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    openDiscussionShell({ mode: "steward", environmentId: ENVIRONMENT_ID });
    await shellShows(enCopy.stewardTitle);

    for (const legacyVersion of [1, 2] as const) {
      setScene({
        run: makeRun("running", { version: legacyVersion }),
        steps: buildSteps,
        steward: statusOf("running", 1),
      });
      await refresh();
      expect(screen.container.querySelector("[data-steward-control-bar]")).toBeNull();
      expect(screen.container.querySelector("[data-steward-control-action]")).toBeNull();
    }

    const talkInput = () =>
      must(screen.container.querySelector<HTMLInputElement>("[data-steward-talk-input]"));
    const talkSend = () =>
      must(screen.container.querySelector<HTMLButtonElement>("[data-steward-talk-send]"));
    await userEvent.fill(talkInput(), "Legacy v2 note");
    await userEvent.click(talkSend());
    await expect
      .element(must(screen.container.querySelector('[data-steward-talk-feedback="delivered"]')))
      .toBeVisible();
    expect(signals()[0]!.control).toBeUndefined();

    setScene({
      run: makeRun("running", { version: 3 }),
      steps: buildSteps,
      steward: statusOf("running", 1, { lastConsumedSeq: 1, maxReceivedSeq: 2 }),
    });
    await refresh();

    const controlBar = () => must(screen.container.querySelector("[data-steward-control-bar]"));
    expect(textOf(controlBar().querySelector('[data-steward-control-phase="running"]'))).toBe(
      enCopy.stewardControlPhaseRunning,
    );
    expect(textOf(controlBar().querySelector("[data-steward-receipt-status]"))).toBe(
      enCopy.stewardControlReceiptPending
        .replace("{consumed}", "1")
        .replace("{received}", "2")
        .replace("{pending}", "1"),
    );
    expect(textOf(controlBar().querySelector("[data-steward-budget]"))).toBe(
      enCopy.stewardControlBudget.replace("{spent}", "2").replace("{limit}", "10"),
    );

    hoisted.failures.signal = "Temporary timeout";
    await userEvent.click(
      must(controlBar().querySelector<HTMLButtonElement>('[data-steward-control-action="pause"]')),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-feedback="error"]')))
      .toHaveTextContent(`${enCopy.stewardControlToastError}: Temporary timeout`);
    const failedPauseId = signals().at(-1)!.messageId;

    hoisted.signalSteward = statusOf("stopping", 1, { lastConsumedSeq: 2, maxReceivedSeq: 2 });
    await userEvent.click(
      must(controlBar().querySelector<HTMLButtonElement>('[data-steward-control-action="pause"]')),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-phase="stopping"]')))
      .toBeVisible();
    const retryPause = signals().at(-1)!;
    expect(retryPause.messageId).toBe(failedPauseId);
    expect(retryPause.value).toBeNull();
    expect(retryPause.control).toEqual({ action: "pause", epoch: 1 });
    expect(controlBar().querySelector("[data-steward-control-action]")).toBeNull();
    expect(textOf(controlBar().querySelector("[data-steward-receipt-status]"))).toBe(
      enCopy.stewardControlReceiptDone.replace("{consumed}", "2").replace("{received}", "2"),
    );

    setScene({
      run: makeRun("waiting", { version: 3 }),
      steps: buildSteps,
      steward: statusOf("paused", 2, {
        lastConsumedSeq: 2,
        maxReceivedSeq: 2,
        worktreePath: undefined,
      }),
    });
    await refresh();
    expect(controlBar().querySelector('[data-steward-control-phase="paused"]')).not.toBeNull();
    expect(controlBar().querySelector('[data-steward-control-action="return_verify"]')).toBeNull();
    expect(
      controlBar().querySelector('[data-steward-control-action="return_continue"]'),
    ).not.toBeNull();

    setScene({
      run: makeRun("waiting", { version: 3 }),
      steps: buildSteps,
      steward: statusOf("paused", 2, { lastConsumedSeq: 2, maxReceivedSeq: 2 }),
    });
    await refresh();
    expect(
      controlBar().querySelector('[data-steward-control-action="return_verify"]'),
    ).not.toBeNull();

    hoisted.signalSteward = statusOf("takeover", 3, {
      lastConsumedSeq: 3,
      maxReceivedSeq: 3,
      worktreePath: "/tmp/wt-v3",
    });
    await userEvent.click(
      must(
        controlBar().querySelector<HTMLButtonElement>('[data-steward-control-action="takeover"]'),
      ),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-phase="takeover"]')))
      .toBeVisible();
    expect(signals().at(-1)!.control).toEqual({ action: "takeover", epoch: 2 });
    expect(textOf(controlBar().querySelector("[data-steward-control-worktree]"))).toBe(
      "/tmp/wt-v3",
    );

    hoisted.signalSteward = statusOf("running", 4, { lastConsumedSeq: 4, maxReceivedSeq: 4 });
    await userEvent.click(
      must(
        controlBar().querySelector<HTMLButtonElement>(
          '[data-steward-control-action="return_verify"]',
        ),
      ),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-phase="running"]')))
      .toBeVisible();
    expect(signals().at(-1)!.value).toBeNull();
    expect(signals().at(-1)!.control).toEqual({ action: "return_verify", epoch: 3 });

    hoisted.signalSteward = statusOf("takeover", 5, { lastConsumedSeq: 5, maxReceivedSeq: 5 });
    await userEvent.click(
      must(
        controlBar().querySelector<HTMLButtonElement>('[data-steward-control-action="takeover"]'),
      ),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-phase="takeover"]')))
      .toBeVisible();
    expect(signals().at(-1)!.control).toEqual({ action: "takeover", epoch: 4 });

    hoisted.signalDelivery = "already_delivered";
    hoisted.signalSteward = statusOf("running", 6, { lastConsumedSeq: 6, maxReceivedSeq: 6 });
    await userEvent.click(
      must(
        controlBar().querySelector<HTMLButtonElement>(
          '[data-steward-control-action="return_continue"]',
        ),
      ),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-phase="running"]')))
      .toBeVisible();
    expect(signals().at(-1)!.value).toBeNull();
    expect(signals().at(-1)!.control).toEqual({ action: "return_continue", epoch: 5 });
    expect(
      textOf(controlBar().querySelector('[data-steward-control-feedback="already_delivered"]')),
    ).toBe(enCopy.stewardControlToastAlreadyDelivered);

    hoisted.signalDelivery = "delivered";
    setScene({
      run: makeRun("waiting", { version: 3 }),
      steps: buildSteps,
      steward: statusOf("consent", 6, {
        degraded: true,
        reason: "Primary coder hit rate limit; continue with degraded fallback?",
        lastConsumedSeq: 6,
        maxReceivedSeq: 6,
      }),
    });
    await refresh();
    expect(controlBar().querySelector("[data-steward-degraded-badge]")).not.toBeNull();
    expect(textOf(controlBar().querySelector("[data-steward-control-reason]"))).toContain(
      "Primary coder hit rate limit",
    );

    hoisted.signalSteward = statusOf("running", 7, {
      degraded: true,
      lastConsumedSeq: 7,
      maxReceivedSeq: 7,
    });
    await userEvent.click(
      must(
        controlBar().querySelector<HTMLButtonElement>('[data-steward-control-action="consent"]'),
      ),
    );
    await expect
      .element(must(controlBar().querySelector('[data-steward-control-phase="running"]')))
      .toBeVisible();
    expect(signals().at(-1)!.value).toBeNull();
    expect(signals().at(-1)!.control).toEqual({ action: "consent", epoch: 6 });

    hoisted.allowSourceControlWrite = false;
    await refresh();
    expect(
      must(controlBar().querySelector<HTMLButtonElement>('[data-steward-control-action="pause"]'))
        .disabled,
    ).toBe(true);
    expect(textOf(controlBar().querySelector("[data-steward-control-no-perm]"))).toBe(
      enCopy.stewardControlNoPerm,
    );
    hoisted.signalSteward = statusOf("running", 7, {
      degraded: true,
      lastConsumedSeq: 7,
      maxReceivedSeq: 8,
    });
    await userEvent.fill(talkInput(), "v3 regular talk still works");
    await userEvent.click(talkSend());
    await expect
      .element(must(controlBar().querySelector("[data-steward-receipt-status]")))
      .toHaveTextContent(
        enCopy.stewardControlReceiptPending
          .replace("{consumed}", "7")
          .replace("{received}", "8")
          .replace("{pending}", "1"),
      );
    expect(signals().at(-1)!.control).toBeUndefined();

    setScene({
      run: makeRun("cancelled", { version: 3, endedAt: T1 }),
      steps: buildSteps,
      steward: statusOf("paused", 7, { lastConsumedSeq: 7, maxReceivedSeq: 8 }),
    });
    await refresh();
    expect(controlBar().querySelector('[data-steward-control-phase="paused"]')).toBeNull();
    expect(textOf(controlBar().querySelector('[data-steward-control-phase="cancelled"]'))).toBe(
      enCopy.stewardStatusCancelled,
    );
    expect(controlBar().querySelector("[data-steward-control-action]")).toBeNull();
    expect(controlBar().querySelector("[data-steward-control-worktree]")).toBeNull();
  });

  it("surfaces unverified-workspace diagnostics on paused/cancelled v3 runs, preserves started coder threads for handoff without binding unstarted retries, and respects v3 trusted worktree", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();
    hoisted.projects = [
      {
        id: PROJECT_ID,
        environmentId: ENVIRONMENT_ID,
        title: "t3code",
        workspaceRoot: PROJECT_ROOT,
      },
    ] as unknown as ReadonlyArray<EnvironmentProject>;
    hoisted.storeEntries = [
      {
        key: CHIEF_STEWARD_TEAM_CONFIG_KEY,
        value: {
          version: 1,
          coder: { instanceId: "inst-2", model: "gemini-4-neon" },
          reviewers: [{ id: "arch-a" }, { id: "arch-b" }],
        },
        etag: "etag-incident",
      },
    ];

    const untrustedViewWorktree = "/tmp/untrusted-view-wt-must-not-bypass";
    const incidentBuildView: StewardBuildViewPayload = {
      cycle: 1,
      fixRound: 0,
      worktreePath: untrustedViewWorktree,
      branch: "chief-steward/incident-v3",
      commitSha: null,
      workingTreeClean: false,
      hasCounterexamples: false,
      actualWriters: ["inst-2\0gemini-4-neon"],
      ceTestsPassedSha: null,
      runtimePassedSha: null,
      auditPassedSha: null,
      steps: [
        {
          key: "implement",
          status: "running",
          summary: "Implementing on isolated branch.",
          threadId: CODER_THREAD,
          modelLabel: "gemini-4-neon (inst-2)",
        },
        { key: "ce_tests", status: "pending", summary: "", threadId: null },
        { key: "runtime_verify", status: "pending", summary: "", threadId: null },
        { key: "spec_audit", status: "pending", summary: "", threadId: null },
      ],
    };

    const incidentSteps: ReadonlyArray<WorkflowStep> = [
      resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
      agentStep("align/brief/1", "completed", STEWARD_THREAD),
      ...viewSteps("build", 1, incidentBuildView, [CODER_THREAD]),
      resultStep("steward/checkpoint/build/implement/1/pre/1", { mode: "continue" }),
      agentStep("build/implement/1", "failed", CODER_THREAD, {
        attempts: 1,
        detail: "the agent did not return a result: its turn ended with none accepted",
      }),
      resultStep("steward/checkpoint/build/implement/1/post-fail/2", { mode: "continue" }),
      {
        name: "recover/build/implement/1/1",
        kind: "ask",
        status: "completed",
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: {
          choice: "switch_model",
          reason: '{"instanceId":"inst-1","model":"gpt-6.2-sol"}',
        } as WorkflowStep["result"],
        said: null,
        startedAt: T0,
        endedAt: T0,
      },
      resultStep("steward/checkpoint/build/implement/1/retry/1/pre/3", { mode: "continue" }),
      agentStep("build/implement/1/retry/1", "failed", null, {
        attempts: 3,
        detail: "Refusing an unverified workspace",
      }),
    ];

    const v3UnverifiedSteward: StewardStatus = {
      phase: "running",
      epoch: 1,
      spent: 1,
      limit: 10,
      lastConsumedSeq: 0,
      maxReceivedSeq: 0,
      degraded: false,
    };

    const router = {
      navigate: vi.fn().mockResolvedValue(undefined),
      state: { matches: [] },
    } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    setScene({
      run: makeRun("paused", {
        version: 3,
        detail: "Refusing an unverified workspace",
        pauses: 1,
      }),
      steps: incidentSteps,
      steward: v3UnverifiedSteward,
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusPaused);
    const pausedBanner = must(screen.container.querySelector("[data-steward-paused-banner]"));
    expect(textOf(pausedBanner)).toContain(enCopy.stewardPausedBannerTitle);
    const pausedDiag = must(pausedBanner.querySelector("[data-steward-failure-diagnostic]"));
    expect(pausedDiag.getAttribute("data-steward-failure-kind")).toBe("unverified_workspace");
    expect(textOf(pausedDiag.querySelector("[data-steward-failure-kind-badge]"))).toBe(
      enCopy.stewardFailureKindUnverifiedWorkspace,
    );
    expect(textOf(pausedDiag.querySelector("[data-steward-failure-step]"))).toContain(
      "build/implement/1/retry/1",
    );
    expect(textOf(pausedDiag.querySelector("[data-steward-failure-attempts]"))).toBe(
      enCopy.stewardFailureAttemptsBadge.replace("{count}", "3"),
    );
    expect(textOf(pausedDiag.querySelector("[data-steward-failure-unstarted]"))).toBe(
      enCopy.stewardFailureNoThreadStarted,
    );
    expect(textOf(pausedDiag.querySelector("[data-steward-failure-detail]"))).toContain(
      "Refusing an unverified workspace",
    );
    expect(pausedBanner.querySelector("[data-steward-stopped-copy-worktree]")).toBeNull();
    expect(textOf(pausedBanner)).not.toContain(untrustedViewWorktree);

    const implementCard = must(
      screen.container.querySelector<HTMLElement>('[data-steward-build-card="implement"]'),
    );
    expect(implementCard.getAttribute("data-status")).toBe("failed");
    expect(must(implementCard.querySelector<HTMLButtonElement>(":scope > button")).disabled).toBe(
      true,
    );
    expect(implementCard.querySelector("[data-steward-live-panel]")).toBeNull();

    await userEvent.click(must(screen.container.querySelector("[data-steward-team-drawer-btn]")));
    const coderRosterCard = must(
      roster(screen.container).querySelector<HTMLElement>('[data-steward-roster-card="coder"]'),
    );
    expect(textOf(coderRosterCard)).toContain("gpt-6.2-sol");
    expect(textOf(coderRosterCard)).toContain(enCopy.stewardRosterStatusFailed);
    expect(must(coderRosterCard.querySelector<HTMLButtonElement>("button")).disabled).toBe(true);
    expect(coderRosterCard.querySelector("[data-steward-live-panel]")).toBeNull();

    setScene({
      run: makeRun("cancelled", {
        version: 3,
        detail: null,
        endedAt: T1,
        updatedAt: T1,
      }),
      steps: [...incidentSteps, resultStep("onEnd", null)],
      steward: v3UnverifiedSteward,
    });
    await refresh();

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusCancelled);
    const stoppedBanner = must(screen.container.querySelector("[data-steward-stopped-banner]"));
    expect(textOf(stoppedBanner.querySelector("[data-steward-stopped-reason]"))).toBe(
      enCopy.stewardStoppedBannerDefaultReason,
    );
    const stoppedDiag = must(stoppedBanner.querySelector("[data-steward-failure-diagnostic]"));
    expect(stoppedDiag.getAttribute("data-steward-failure-kind")).toBe("unverified_workspace");
    expect(textOf(stoppedDiag.querySelector("[data-steward-failure-kind-badge]"))).toBe(
      enCopy.stewardFailureKindUnverifiedWorkspace,
    );
    expect(textOf(stoppedDiag.querySelector("[data-steward-failure-step]"))).toContain(
      "build/implement/1/retry/1",
    );
    expect(textOf(stoppedDiag.querySelector("[data-steward-failure-attempts]"))).toBe(
      enCopy.stewardFailureAttemptsBadge.replace("{count}", "3"),
    );
    expect(textOf(stoppedDiag.querySelector("[data-steward-failure-unstarted]"))).toBe(
      enCopy.stewardFailureNoThreadStarted,
    );
    expect(textOf(stoppedDiag.querySelector("[data-steward-failure-detail]"))).toContain(
      "Refusing an unverified workspace",
    );
    expect(stoppedBanner.querySelector("[data-steward-stopped-copy-worktree]")).toBeNull();
    expect(textOf(stoppedBanner)).not.toContain(untrustedViewWorktree);

    await userEvent.click(
      must(stoppedBanner.querySelector<HTMLButtonElement>("[data-steward-stopped-open-thread]")),
    );
    expect(vi.mocked(router.navigate).mock.calls[0]).toEqual([
      {
        to: "/workflows",
        search: { env: ENVIRONMENT_ID, run: STEWARD_RUN_ID, pane: [{ thread: CODER_THREAD }] },
      },
    ]);

    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const handoffBtn = must(
      screen.container.querySelector<HTMLButtonElement>("[data-steward-stopped-handoff-chat]"),
    );
    await userEvent.click(handoffBtn);
    await vi.waitFor(() => {
      const navCalls = (router.navigate as ReturnType<typeof vi.fn>).mock.calls;
      expect(navCalls.some((call) => call[0]?.to === "/draft/$draftId")).toBe(true);
    });
    const draftNavCall = (router.navigate as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0]?.to === "/draft/$draftId",
    );
    const createdDraftId = draftNavCall?.[0]?.params?.draftId as string;
    const draftThread = useComposerDraftStore.getState().getDraftThread(createdDraftId as never);
    const draftState = useComposerDraftStore.getState().getComposerDraft(createdDraftId as never);
    expect(draftThread?.envMode).toBe("local");
    expect(draftThread?.worktreePath).toBeNull();
    expect(draftState?.prompt).toContain(`Workflow ID: ${STEWARD_RUN_ID}`);
    expect(draftState?.prompt).toContain("Status: cancelled");
    expect(draftState?.prompt).not.toContain("Stop reason:");
    expect(draftState?.prompt).not.toContain(untrustedViewWorktree);
    expect(draftState?.prompt).toContain(
      "Last step failure: [Unverified workspace] build/implement/1/retry/1 (attempts: 3, no thread started): Refusing an unverified workspace",
    );
    expect(draftState?.prompt).toContain(
      `Related threads: ${STEWARD_THREAD} (align/brief/1), ${CODER_THREAD} (build/implement/1)`,
    );
    expect(draftState?.prompt).not.toContain("gpt-6.2-sol");
  });

  it("distinguishes timeout, missing result, unverified workspace, and dispatch-not-started across stopped/recover/control prompts and ignores resolved old failures", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    const stoppedCases: ReadonlyArray<{
      readonly step: WorkflowStep;
      readonly expectedKind: string;
      readonly expectedBadge: string;
      readonly expectUnstarted: boolean;
    }> = [
      {
        step: agentStep("build/implement/1", "failed", CODER_THREAD, {
          attempts: 1,
          detail: "the agent's turn was stopped: it was not done after 20m",
        }),
        expectedKind: "timeout",
        expectedBadge: enCopy.stewardFailureKindTimeout,
        expectUnstarted: false,
      },
      {
        step: agentStep("build/implement/1", "failed", CODER_THREAD, {
          attempts: 1,
          detail: "the agent did not return a result: its turn ended with none accepted",
        }),
        expectedKind: "missing_result",
        expectedBadge: enCopy.stewardFailureKindMissingResult,
        expectUnstarted: false,
      },
      {
        step: agentStep("build/implement/1/retry/1", "failed", null, {
          attempts: 2,
          detail: "the agent could not be started: Provider offline",
        }),
        expectedKind: "dispatch_not_started",
        expectedBadge: enCopy.stewardFailureKindDispatchNotStarted,
        expectUnstarted: true,
      },
      {
        step: agentStep("build/implement/1/retry/1", "failed", null, {
          attempts: 3,
          detail: "Refusing an unverified workspace",
        }),
        expectedKind: "unverified_workspace",
        expectedBadge: enCopy.stewardFailureKindUnverifiedWorkspace,
        expectUnstarted: true,
      },
    ];

    setScene({
      run: makeRun("cancelled", { version: 3, detail: null, endedAt: T1 }),
      steps: [resultStep("run/init", { reviewerIds: ["arch-a"] }), stoppedCases[0]!.step],
    });
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    for (const testCase of stoppedCases) {
      setScene({
        run: makeRun("cancelled", { version: 3, detail: null, endedAt: T1 }),
        steps: [resultStep("run/init", { reviewerIds: ["arch-a"] }), testCase.step],
      });
      await refresh();
      const diag = must(screen.container.querySelector("[data-steward-failure-diagnostic]"));
      expect(diag.getAttribute("data-steward-failure-kind")).toBe(testCase.expectedKind);
      expect(textOf(diag.querySelector("[data-steward-failure-kind-badge]"))).toBe(
        testCase.expectedBadge,
      );
      expect(diag.querySelector("[data-steward-failure-unstarted]") !== null).toBe(
        testCase.expectUnstarted,
      );
    }

    const recoverCases: ReadonlyArray<{
      readonly name: string;
      readonly failureReason: string;
      readonly failedThreadId: string | null;
      readonly expectedKind: string;
      readonly expectedBadge: string;
      readonly choices?: ReadonlyArray<string>;
    }> = [
      {
        name: "recover/build/implement/1/1",
        failureReason:
          "自动续做一次后仍未通过。the agent did not return a result: its turn ended with none accepted",
        failedThreadId: CODER_THREAD,
        expectedKind: "missing_result",
        expectedBadge: enCopy.stewardFailureKindMissingResult,
      },
      {
        name: "recover/build/implement/1/2",
        failureReason: "the agent could not be started: Provider offline",
        failedThreadId: null,
        expectedKind: "dispatch_not_started",
        expectedBadge: enCopy.stewardFailureKindDispatchNotStarted,
      },
      {
        name: "recover/build/implement/1/3",
        failureReason: "Refusing an unverified workspace",
        failedThreadId: null,
        expectedKind: "unverified_workspace",
        expectedBadge: enCopy.stewardFailureKindUnverifiedWorkspace,
      },
      {
        name: "recover/build/implement/1/4",
        choices: ["human_takeover", "abort"],
        failureReason: "the agent's turn was stopped: it was not done after 15m",
        failedThreadId: CODER_THREAD,
        expectedKind: "timeout",
        expectedBadge: enCopy.stewardFailureKindTimeout,
      },
    ];

    for (const testCase of recoverCases) {
      setScene({
        run: makeRun("waiting", { version: 3 }),
        steps: [
          resultStep("run/init", { reviewerIds: ["arch-a"] }),
          agentStep("build/implement/1", "failed", testCase.failedThreadId, {
            attempts: 2,
            detail: testCase.failureReason,
          }),
        ],
        questions: [
          question(
            testCase.name,
            "recover",
            "Needs your help",
            testCase.choices ?? ["retry_same", "switch_model", "human_takeover", "abort"],
            {
              recoverStep: testCase.name,
              failedStepPath: "build/implement/1",
              attemptCount: 1,
              maxRecover: 6,
              stage: "隔离分支编码",
              seatRole: "coder",
              failureReason: testCase.failureReason,
              failedThreadId: testCase.failedThreadId,
              failedEnvironment: null,
              currentModel: null,
              forbidModelKeys: [],
              canSkip: false,
              canRollback: false,
            },
          ),
        ],
        steward: {
          phase: "awaiting_human",
          epoch: 2,
          spent: 1,
          limit: 10,
          lastConsumedSeq: 0,
          maxReceivedSeq: 0,
          degraded: false,
          reason:
            testCase.expectedKind === "unverified_workspace"
              ? "Termination unconfirmed. Workspace quarantined."
              : "Launch outcome unknown: Timeout",
        },
      });
      await refresh();
      const card = must(screen.container.querySelector("[data-steward-recover-card]"));
      if (testCase.choices) {
        expect(
          Array.from(card.querySelectorAll("[data-steward-recover-choice]"), (button) =>
            button.getAttribute("data-steward-recover-choice"),
          ),
        ).toEqual(testCase.choices);
      }
      expect(card.getAttribute("data-steward-recover-failure-kind")).toBe(testCase.expectedKind);
      expect(textOf(card.querySelector("[data-steward-failure-kind-badge]"))).toBe(
        testCase.expectedBadge,
      );
      const expectedControlKind =
        testCase.expectedKind === "unverified_workspace"
          ? "unverified_workspace"
          : "launch_unknown";
      expect(
        screen.container
          .querySelector(`[data-steward-control-failure-kind="${expectedControlKind}"]`)
          ?.textContent?.trim(),
      ).toBe(
        expectedControlKind === "unverified_workspace"
          ? enCopy.stewardFailureKindUnverifiedWorkspace
          : enCopy.stewardFailureKindLaunchUnknown,
      );
    }

    setScene({
      run: makeRun("cancelled", { version: 3, detail: null, endedAt: T1 }),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a"] }),
        agentStep("align/brief/1", "failed", "thread-steward-old", {
          attempts: 1,
          detail: "the agent's turn was stopped: it was not done after 10m",
        }),
        agentStep("align/brief/1/retry/1", "completed", STEWARD_THREAD),
        agentStep("build/implement/1", "completed", CODER_THREAD),
        agentStep("build/spec-audit/1", "failed", AUDITOR_THREAD, {
          attempts: 1,
          detail: "cancelled",
        }),
      ],
    });
    await refresh();
    expect(screen.container.querySelector("[data-steward-stopped-banner]")).not.toBeNull();
    expect(screen.container.querySelector("[data-steward-failure-diagnostic]")).toBeNull();

    setScene({
      run: makeRun("cancelled", { version: 3, detail: null, endedAt: T1 }),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a"] }),
        agentStep("build/implement/1", "failed", CODER_THREAD, {
          attempts: 1,
          detail: "the agent did not return a result: its turn ended with none accepted",
        }),
        agentStep("build/implement/1/retry/1", "failed", "thread-steward-coder-2", {
          attempts: 1,
          detail: "cancelled",
        }),
      ],
    });
    await refresh();
    expect(screen.container.querySelector("[data-steward-stopped-banner]")).not.toBeNull();
    expect(screen.container.querySelector("[data-steward-failure-diagnostic]")).toBeNull();
  });

  it("keeps compact update entry when installed, hits diff confirm inside fullscreen shell for v6 same-version updates, and rejects v7 downgrades", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();
    const oldV6Source = `${CHIEF_STEWARD_WORKFLOW_SOURCE}\n// older-v6-template-marker\n`;
    hoisted.projects = [
      {
        id: PROJECT_ID,
        environmentId: ENVIRONMENT_ID,
        title: "t3code",
        workspaceRoot: PROJECT_ROOT,
      },
    ] as unknown as ReadonlyArray<EnvironmentProject>;
    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 3,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: oldV6Source,
          workflows: [...CHIEF_STEWARD_BUNDLE.targetVersions],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    openDiscussionShell({ mode: "steward", environmentId: ENVIRONMENT_ID });
    await shellShows(enCopy.stewardTitle);

    const header = () => must(shell().querySelector(":scope > header"));
    const updateBtn = () =>
      must(
        screen.container.querySelector<HTMLButtonElement>(
          "[data-steward-align-composer] [data-prd-install-workflow]",
        ),
      );

    expect(textOf(header())).toContain(enCopy.stewardHeaderBadgeReady);
    expect(screen.container.querySelector("[data-steward-installer-banner]")).toBeNull();
    expect(screen.container.querySelector("[data-steward-upgrade-badge]")).toBeNull();
    await expect
      .element(must(screen.container.querySelector("[data-steward-installer-compact]")))
      .toBeVisible();
    expect(textOf(screen.container.querySelector("[data-prd-installed-version]"))).toBe(
      enCopy.prdInstallVersionInstalled.replace("{version}", "v7"),
    );
    expect(textOf(screen.container.querySelector("[data-prd-bundled-version]"))).toBe(
      enCopy.prdInstallVersionBundled.replace("{version}", "v7"),
    );
    await expect
      .element(must(screen.container.querySelector("[data-prd-same-version-update]")))
      .toBeVisible();
    expect(textOf(screen.container.querySelector("[data-prd-same-version-update]"))).toBe(
      enCopy.prdInstallSameVersionUpdate,
    );
    expect(textOf(updateBtn())).toBe(enCopy.prdUpdateButton);
    expect(updateBtn().disabled).toBe(false);

    await userEvent.click(updateBtn());
    const diffDialog = () => must(document.querySelector<HTMLElement>("[data-prd-diff-dialog]"));
    await expect.element(diffDialog()).toBeVisible();
    const portalHost = must(
      document.querySelector<HTMLElement>("[data-prd-discussion-portal-host]"),
    );
    expect(portalHost.contains(diffDialog())).toBe(true);
    expect(textOf(diffDialog())).toContain(
      enCopy.prdDiffSubtitle
        .replace("{file}", CHIEF_STEWARD_BUNDLE.filename)
        .replace("{version}", "v7"),
    );
    expect(textOf(diffDialog())).toContain("older-v6-template-marker");

    const confirmBtn = must(
      diffDialog().querySelector<HTMLButtonElement>("[data-prd-diff-confirm]"),
    );
    const rect = confirmBtn.getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    const hitTarget = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    expect(hitTarget !== null && confirmBtn.contains(hitTarget)).toBe(true);

    await userEvent.click(confirmBtn);
    await expect
      .element(must(screen.container.querySelector('[data-prd-install-status="installed"]')))
      .toBeVisible();
    expect(inputsOf("saveDefinition")).toEqual([
      {
        name: CHIEF_STEWARD_BUNDLE.filename,
        source: CHIEF_STEWARD_WORKFLOW_SOURCE,
        expectedSourceSha256: workflowSourceHash(oldV6Source),
      },
    ]);
    expect(screen.container.querySelector("[data-prd-same-version-update]")).toBeNull();
    await expect
      .element(must(screen.container.querySelector("[data-prd-workflow-current-badge]")))
      .toBeVisible();
    await expect
      .element(must(screen.container.querySelector("[data-steward-installer-compact]")))
      .toBeVisible();
    expect(updateBtn().disabled).toBe(false);

    await userEvent.click(updateBtn());
    await expect
      .element(must(screen.container.querySelector('[data-prd-install-status="idempotent"]')))
      .toBeVisible();
    expect(inputsOf("saveDefinition")).toHaveLength(1);
    await expect
      .element(must(screen.container.querySelector("[data-steward-installer-compact]")))
      .toBeVisible();
    expect(screen.container.querySelector("[data-prd-install-workflow]")).not.toBeNull();

    hoisted.snapshot = {
      ...hoisted.snapshot,
      workflows: [
        { name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 8, triggers: [] },
      ],
    };
    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 7,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: "// future chief-steward@8 definition\n",
          workflows: ["chief-steward@8"],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await refresh();

    expect(textOf(header())).toContain(enCopy.stewardHeaderBadgeClientOutdated);
    expect(textOf(header())).not.toContain(enCopy.stewardHeaderBadgeUpgrade);
    expect(textOf(header())).not.toContain(enCopy.stewardHeaderBadgeReady);
    expect(screen.container.querySelector("[data-steward-upgrade-badge]")).toBeNull();
    await expect
      .element(must(screen.container.querySelector("[data-steward-client-outdated-badge]")))
      .toBeVisible();
    expect(textOf(screen.container.querySelector("[data-prd-installed-version]"))).toBe(
      enCopy.prdInstallVersionInstalled.replace("{version}", "v8"),
    );
    expect(textOf(screen.container.querySelector("[data-prd-bundled-version]"))).toBe(
      enCopy.prdInstallVersionBundled.replace("{version}", "v7"),
    );
    await expect
      .element(must(screen.container.querySelector("[data-prd-newer-version-badge]")))
      .toBeVisible();
    await expect
      .element(must(screen.container.querySelector("[data-prd-install-newer-notice]")))
      .toBeVisible();
    expect(updateBtn().disabled).toBe(true);

    const goalInput = must(
      screen.container.querySelector<HTMLTextAreaElement>("[data-steward-align-input]"),
    );
    await userEvent.fill(goalInput, REQUIREMENT);
    const submitBtn = must(
      screen.container.querySelector<HTMLButtonElement>("[data-steward-align-submit]"),
    );
    expect(submitBtn.disabled).toBe(true);
    expect(inputsOf("saveDefinition")).toHaveLength(1);

    hoisted.snapshot = {
      ...hoisted.snapshot,
      workflows: [
        { name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 2, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 3, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 4, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 5, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 6, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 7, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 8, triggers: [] },
      ],
    };
    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 8,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: "// future chief-steward@8 alongside v7\n",
          workflows: [
            "chief-steward@1",
            "chief-steward@2",
            "chief-steward@3",
            "chief-steward@4",
            "chief-steward@5",
            "chief-steward@6",
            "chief-steward@7",
            "chief-steward@8",
          ],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await refresh();

    expect(textOf(header())).toContain(enCopy.stewardHeaderBadgeReady);
    expect(textOf(header())).not.toContain(enCopy.stewardHeaderBadgeUpgrade);
    expect(screen.container.querySelector("[data-steward-upgrade-badge]")).toBeNull();
    await expect
      .element(must(screen.container.querySelector("[data-steward-installer-compact]")))
      .toBeVisible();
    expect(updateBtn().disabled).toBe(true);
    await expect
      .element(must(screen.container.querySelector("[data-prd-install-newer-notice]")))
      .toBeVisible();

    hoisted.snapshot = {
      ...hoisted.snapshot,
      workflows: [
        { name: PRD_DISCUSSION_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 1, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 2, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 3, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 4, triggers: [] },
        { name: CHIEF_STEWARD_WORKFLOW_NAME, version: 5, triggers: [] },
      ],
    };
    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 8,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: oldV6Source,
          workflows: [...CHIEF_STEWARD_BUNDLE.targetVersions],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await refresh();

    await userEvent.click(updateBtn());
    await expect.element(diffDialog()).toBeVisible();

    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 9,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: "// upgraded concurrently to v8\n",
          workflows: ["chief-steward@8"],
          problems: [],
        },
      ],
    };
    await userEvent.click(
      must(diffDialog().querySelector<HTMLButtonElement>("[data-prd-diff-confirm]")),
    );
    await expect
      .element(must(screen.container.querySelector('[data-prd-install-error="newer_version"]')))
      .toBeVisible();
    expect(textOf(screen.container.querySelector('[data-prd-install-error="newer_version"]'))).toBe(
      enCopy.prdInstallNewerVersionError.replace("{file}", CHIEF_STEWARD_BUNDLE.filename),
    );
    expect(inputsOf("saveDefinition")).toHaveLength(1);
  });

  it("flags same-version template revision drift during active runs and shows bypassed prototype state", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const legacyV3Source = CHIEF_STEWARD_WORKFLOW_SOURCE.replace(
      /const CHIEF_STEWARD_TEMPLATE_REVISION = \d+;\n?/,
      "",
    );
    const alignView: StewardAlignViewPayload = {
      round: 1,
      requirement: REQUIREMENT,
      project: PROJECT_ROOT,
      confirmed: true,
      summary: "接口留痕管理页面",
      goalPoints: ["统一留底页面"],
      assumptions: [],
      outOfScope: [],
      plan: {
        crossReview: true,
        formalVerify: false,
        verifyPlan: [],
        rationale: "大需求先对齐设计图",
        executionPlan: {
          requestedTier: "large",
          effectiveTier: "large",
          floorTier: "large",
          skipAlignConfirm: false,
          prototypePolicy: "required",
          prototypeRequired: true,
          prototypeSkipped: false,
          designSkipped: false,
          decisionGateRequired: true,
          activeReviewerIds: ["arch-a", "arch-b"],
          crossReview: true,
          formalVerify: false,
          maxAuditCycles: 3,
          escalated: false,
        },
      },
      threadId: STEWARD_THREAD,
    };
    const run = makeRun("waiting", { detail: "decision/1" });
    setScene({
      run,
      steps: [
        ...viewSteps("align", 1, alignView, [STEWARD_THREAD]),
        agentStep("prototype/draft/1", "running", STEWARD_THREAD),
        agentStep("design/proposal/1/arch-a", "completed", STEWARD_THREAD),
      ],
      questions: [
        question("decision/1", "decision", "架构拍板", ["opt-a"], {
          kind: "decision",
          summary: "架构拍板",
          options: [],
        }),
      ],
    });
    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 4,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: legacyV3Source,
          workflows: [...CHIEF_STEWARD_BUNDLE.targetVersions],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: run.runId,
    });
    await shellShows(enCopy.stewardTitle);

    const header = () => must(shell().querySelector(":scope > header"));
    expect(textOf(header())).toContain(enCopy.stewardHeaderBadgeUpgrade);
    expect(textOf(header())).not.toContain(enCopy.stewardHeaderBadgeReady);
    await expect
      .element(must(screen.container.querySelector("[data-steward-active-run-installer-banner]")))
      .toBeVisible();

    await userEvent.click(
      must(
        screen.container.querySelector<HTMLButtonElement>(
          '[data-steward-journey-step="prototype"]',
        ),
      ),
    );
    await expect
      .element(must(screen.container.querySelector("[data-steward-prototype-bypassed]")))
      .toBeVisible();
    expect(textOf(screen.container.querySelector("[data-steward-prototype-pane]"))).not.toContain(
      enCopy.stewardProtoInProgressKicker,
    );

    const newerRevSource = CHIEF_STEWARD_WORKFLOW_SOURCE.replace(
      /const CHIEF_STEWARD_TEMPLATE_REVISION = \d+;/,
      "const CHIEF_STEWARD_TEMPLATE_REVISION = 99;",
    );
    hoisted.definitionFiles = {
      ...emptyDefinitions(),
      revision: 5,
      files: [
        {
          name: CHIEF_STEWARD_BUNDLE.filename,
          source: newerRevSource,
          workflows: [...CHIEF_STEWARD_BUNDLE.targetVersions],
          problems: [],
        },
      ],
    };
    appAtomRegistry.set(definitionTick, appAtomRegistry.get(definitionTick) + 1);
    await refresh();

    expect(textOf(header())).toContain(enCopy.stewardHeaderBadgeClientOutdated);
    expect(
      must(
        screen.container.querySelector<HTMLButtonElement>(
          "[data-steward-active-run-installer-banner] [data-prd-install-workflow]",
        ),
      ).disabled,
    ).toBe(true);
  });

  it("gates coding behind the 5-step interactive prototype alignment stage with per-screen locking and annotations", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const screens = [
      {
        id: "list",
        title: "留痕列表页",
        summary: "按渠道、方向、状态筛选接口收发记录，失败推送支持人工补推。",
        attachmentId: "att-proto-list-r1",
        renderTitle: "[Prototype:list] 接口留痕: 留痕列表页",
        height: 480,
      },
      {
        id: "detail",
        title: "报文详情抽屉",
        summary: "展示脱敏后的请求/响应报文与历次补推轨迹。",
        attachmentId: "att-proto-detail-r1",
        renderTitle: "[Prototype:detail] 接口留痕: 报文详情抽屉",
        height: 440,
      },
    ] as const;

    const protoView: StewardPrototypeViewPayload = {
      revision: 1,
      maxRevisions: 4,
      summary: "已生成 2 个核心页面原型，请逐页批注并锁定后再进入架构评审。",
      screens: [...screens],
      revisions: [
        {
          revision: 1,
          summary: "R1 初稿",
          screens: [...screens],
        },
      ],
      lockedScreenIds: [],
      approved: false,
      threadId: STEWARD_THREAD,
    };

    const alignPayload: StewardAlignViewPayload = {
      round: 1,
      requirement: REQUIREMENT,
      project: PROJECT_ROOT,
      confirmed: true,
      summary: "新建统一接口收发留痕管理界面",
      goalPoints: ["留痕列表页", "报文详情抽屉"],
      assumptions: [],
      outOfScope: [],
      plan: {
        crossReview: true,
        formalVerify: false,
        verifyPlan: [],
        rationale: "大需求先对齐设计图",
        executionPlan: {
          requestedTier: "large",
          effectiveTier: "large",
          floorTier: "large",
          skipAlignConfirm: false,
          prototypePolicy: "required",
          prototypeRequired: true,
          prototypeSkipped: false,
          designSkipped: false,
          decisionGateRequired: true,
          activeReviewerIds: ["arch-a", "arch-b"],
          crossReview: true,
          formalVerify: false,
          maxAuditCycles: 3,
          escalated: false,
        },
      },
      threadId: STEWARD_THREAD,
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      steps: [
        ...viewSteps("align", 1, alignPayload, [STEWARD_THREAD]),
        ...viewSteps("prototype", 1, protoView, [STEWARD_THREAD]),
      ],
      questions: [
        question(
          "prototype/confirm/1",
          "prototype",
          "交互设计图对齐确认（R1，共 2 页）",
          ["approve", "revise_prototype", "cancel"],
          {
            revision: 1,
            maxRevisions: 4,
            summary: protoView.summary,
            screens: [...screens],
            lockedScreenIds: [],
            threadId: STEWARD_THREAD,
          },
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);
    const wb = () => must(screen.container.querySelector("[data-steward-workbench]"));

    const journeySteps = Array.from(wb().querySelectorAll("[data-steward-journey-step]")).map(
      (el) => el.getAttribute("data-steward-journey-step"),
    );
    expect(journeySteps).toEqual(["align", "prototype", "design", "build", "report"]);
    await expect.element(must(wb().querySelector("[data-steward-prototype-pane]"))).toBeVisible();

    const approveBtn = () =>
      must(wb().querySelector<HTMLButtonElement>("[data-steward-proto-approve]"));
    const reviseBtn = () =>
      must(wb().querySelector<HTMLButtonElement>("[data-steward-proto-revise]"));
    const lockPageBtn = () =>
      must(wb().querySelector<HTMLButtonElement>("[data-steward-proto-lock-page]"));
    const lockAllBtn = () =>
      must(wb().querySelector<HTMLButtonElement>("[data-steward-proto-lock-all]"));

    expect(approveBtn().disabled).toBe(true);
    expect(reviseBtn().disabled).toBe(true);

    await userEvent.click(lockPageBtn());
    expect(lockPageBtn().getAttribute("data-locked")).toBe("true");
    await expect
      .element(must(wb().querySelector("[data-steward-proto-locked-banner]")))
      .toBeVisible();

    const quickInput = must(
      wb().querySelector<HTMLInputElement>("[data-steward-proto-quick-note-input]"),
    );
    await userEvent.fill(quickInput, "补推按钮需要二次确认弹窗");
    await userEvent.click(
      must(wb().querySelector<HTMLButtonElement>("[data-steward-proto-quick-note-submit]")),
    );
    expect(lockPageBtn().getAttribute("data-locked")).toBe("false");
    expect(reviseBtn().disabled).toBe(false);
    expect(approveBtn().disabled).toBe(true);

    await userEvent.click(reviseBtn());
    expect(inputsOf("answer")).toHaveLength(1);
    expect(inputsOf("answer")[0]?.choice).toBe("revise_prototype");
    expect(String(inputsOf("answer")[0]?.reason ?? "")).toContain("补推按钮需要二次确认弹窗");

    const deleteNoteBtn = must(
      wb().querySelector<HTMLButtonElement>(`button[aria-label="${enCopy.protoDeleteAnnotation}"]`),
    );
    await userEvent.click(deleteNoteBtn);
    await userEvent.click(lockAllBtn());
    expect(approveBtn().disabled).toBe(false);

    await userEvent.click(approveBtn());
    expect(inputsOf("answer")).toHaveLength(2);
    expect(inputsOf("answer")[1]?.choice).toBe("approve");
    expect(JSON.parse(String(inputsOf("answer")[1]?.reason))).toEqual({
      lockedScreenIds: ["list", "detail"],
    });
  });

  it("renders v4 design slices/contracts, build slice chain checkpoints, auditPhase badge, evidence-verify step, and structured findings", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const v4Contracts = [
      {
        id: "C1",
        goalIndex: 0,
        behavior: "Tenant isolation enforces workspace boundary before writes",
        verifyMethod: "ce_test" as const,
        evidenceSpec: "Counterexample test passes with cross-tenant probe denied",
        criticality: "safety_data" as const,
      },
      {
        id: "C2",
        goalIndex: 1,
        behavior: "Multi-tag sidebar filter updates thread list deterministically",
        verifyMethod: "runtime_e2e" as const,
        evidenceSpec: "Browser test asserts filtered rows match active tags",
        criticality: "core_behavior" as const,
      },
    ];

    const designView: StewardDesignViewPayload = {
      revision: 1,
      crossReviewDone: true,
      formalVerifyDone: true,
      interceptedRisksCount: 2,
      zeroCodeTouched: true,
      headline: "Compiled into 2 vertical slices with locked contracts",
      highlights: [{ title: "Slice isolation", detail: "Sequential checkpoints on one branch" }],
      decisionQuestion: {
        prompt: "Approve the 2-slice delivery plan?",
        rationale: "Each slice closes independently with verified checkpoints.",
        options: [
          {
            id: "opt-slices",
            title: "Incremental slice chain (S1 -> S2)",
            recommended: true,
            description: "Deliver safety boundary first, then UI filter slice.",
          },
        ],
      },
      selectedOptionId: null,
      approved: false,
      threadIds: [STEWARD_THREAD],
      contracts: v4Contracts,
      slices: [
        {
          id: "S1",
          title: "Tag storage & tenant guard",
          goal: "Persist multi-tags with strict workspace boundary enforcement.",
          contractIds: ["C1"],
          dependsOn: [],
          requiresTlaCe: true,
          requiresHeteroAudit: true,
          exitCriteria: ["C1 counterexample test green"],
        },
        {
          id: "S2",
          title: "Sidebar multi-tag filter UI",
          goal: "Render tag pills and filter active conversation rows.",
          contractIds: ["C2"],
          dependsOn: ["S1"],
          requiresTlaCe: false,
          requiresHeteroAudit: true,
        },
      ],
      globalInvariants: ["No cross-tenant tag leakage across environments"],
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "decision/1" }),
      steps: [...viewSteps("design", 1, designView, [STEWARD_THREAD])],
      questions: [
        question("decision/1", "decision", "Approve slice plan", ["approve", "cancel"], {
          revision: 1,
          maxRevisions: 2,
          prompt: designView.decisionQuestion.prompt,
          rationale: designView.decisionQuestion.rationale,
          options: designView.decisionQuestion.options,
        }),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const wb = () => must(screen.container.querySelector("[data-steward-workbench]"));
    const planToggle = must(
      wb().querySelector<HTMLButtonElement>("[data-steward-design-plan-toggle]"),
    );
    expect(textOf(planToggle)).toContain(enCopy.stewardDesignV4SliceCount.replace("{count}", "2"));
    expect(textOf(planToggle)).toContain(
      enCopy.stewardDesignV4ContractCount.replace("{count}", "2"),
    );
    await userEvent.click(planToggle);

    expect(textOf(must(wb().querySelector('[data-steward-design-slice="S1"]')))).toContain(
      "Tag storage & tenant guard",
    );
    expect(textOf(must(wb().querySelector('[data-steward-design-slice="S2"]')))).toContain("S1");
    expect(textOf(must(wb().querySelector('[data-steward-design-contract="C1"]')))).toContain(
      enCopy.stewardContractCriticalitySafety,
    );
    expect(textOf(must(wb().querySelector("[data-steward-design-v4-plan]")))).toContain(
      "No cross-tenant tag leakage across environments",
    );

    const v4BuildView: StewardBuildViewPayload = {
      cycle: 1,
      fixRound: 1,
      worktreePath: "/tmp/wt-v4",
      branch: "chief-steward/v4-slices",
      commitSha: "abcdef1234567890",
      workingTreeClean: true,
      hasCounterexamples: true,
      actualWriters: ["inst-1\0gpt-6.2-sol"],
      ceTestsPassedSha: "1122334455667788",
      runtimePassedSha: "abcdef1234567890",
      auditPassedSha: null,
      activeSliceId: "S2",
      auditPhase: "recheck",
      contracts: v4Contracts,
      slices: [
        {
          id: "S1",
          title: "Tag storage & tenant guard",
          goal: "Persist multi-tags safely",
          contractIds: ["C1"],
          dependsOn: [],
          status: "completed",
          commitSha: "1122334455667788",
          checkpointSha: "1122334455667788",
          auditRounds: 1,
          openFindingsCount: 0,
        },
        {
          id: "S2",
          title: "Sidebar multi-tag filter UI",
          goal: "Filter threads by tags",
          contractIds: ["C2"],
          dependsOn: ["S1"],
          status: "running",
          commitSha: "abcdef1234567890",
          checkpointSha: null,
          auditRounds: 2,
          openFindingsCount: 2,
        },
      ],
      findings: [
        {
          id: "F-S2-01",
          sliceId: "S2",
          contractId: "C1",
          category: "safety_data",
          severity: "blocker",
          summary: "Filter query misses workspaceId scope guard",
          evidence: "TagFilter.tsx:42 queries global thread index without environment check",
          closeCondition: "Scope query by environmentId and add regression test",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
        },
        {
          id: "F-S2-02",
          sliceId: "S2",
          contractId: "C2",
          category: "missing_evidence",
          severity: "blocker",
          summary: "Missing browser test output for multi-tag clear action",
          evidence: "No test execution log attached for clear-all button",
          closeCondition: "Attach passing browser test log for clearing active tags",
          status: "open",
          openedInRound: 2,
          origin: "regression",
        },
        {
          id: "F-S1-01",
          sliceId: "S1",
          contractId: "C1",
          category: "contract_violation",
          severity: "blocker",
          summary: "Duplicate tag insert threw unhandled constraint error",
          evidence: "TagStore.test.ts:18",
          closeCondition: "Deduplicate tag ids before insert",
          status: "closed",
          openedInRound: 1,
          closedInRound: 2,
          origin: "initial_audit",
        },
      ],
      steps: [
        {
          key: "implement",
          status: "completed",
          summary: "Implemented S2 filter bar",
          threadId: CODER_THREAD,
        },
        {
          key: "evidence_verify",
          status: "running",
          summary: "Collecting missing browser test evidence without modifying code",
          threadId: STEWARD_THREAD,
        },
        {
          key: "spec_audit",
          status: "rework",
          summary: "Rechecking F-S2-01 and F-S2-02",
          threadId: AUDITOR_THREAD,
        },
      ],
    };

    setScene({
      run: makeRun("running", { version: 4 }),
      steps: [
        ...viewSteps("design", 1, { ...designView, approved: true }, [STEWARD_THREAD]),
        agentStep("build/slice/S2/implement/1", "completed", CODER_THREAD),
        agentStep("build/slice/S2/evidence-verify/1", "running", STEWARD_THREAD),
        agentStep("build/slice/S2/spec-audit/2", "completed", AUDITOR_THREAD),
        ...viewSteps("build", 1, v4BuildView, [CODER_THREAD, AUDITOR_THREAD]),
      ],
    });
    await refresh();

    await expect
      .element(must(wb().querySelector('[data-steward-build-audit-phase="recheck"]')))
      .toBeVisible();
    expect(textOf(must(wb().querySelector('[data-steward-build-audit-phase="recheck"]')))).toBe(
      enCopy.stewardBuildAuditPhaseRecheck,
    );
    expect(textOf(must(wb().querySelector('[data-steward-slice-checkpoint="S1"]')))).toContain(
      "1122334",
    );
    expect(textOf(must(wb().querySelector('[data-steward-slice-open-findings="S2"]')))).toContain(
      enCopy.stewardBuildSliceOpenFindings.replace("{count}", "2"),
    );
    expect(wb().querySelector('[data-steward-build-card="evidence_verify"]')).not.toBeNull();

    const safetyFinding = must(wb().querySelector('[data-steward-finding-id="F-S2-01"]'));
    expect(safetyFinding.getAttribute("data-finding-category")).toBe("safety_data");
    expect(textOf(safetyFinding)).toContain(enCopy.stewardFindingCategorySafetyData);
    expect(
      textOf(must(wb().querySelector('[data-steward-finding-close-condition="F-S2-01"]'))),
    ).toContain("Scope query by environmentId");
    expect(
      must(wb().querySelector('[data-steward-finding-id="F-S1-01"]')).getAttribute(
        "data-finding-status",
      ),
    ).toBe("closed");
  });

  it("handles v4 preflight recovery, slice recovery exits (deliver_completed_slices & waive_non_safety), and blocks waiving safety_data findings", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "recover/preflight/1" }),
      steps: [
        {
          name: "preflight/workspace",
          kind: "step",
          status: "failed",
          attempts: 1,
          threadId: null,
          environmentId: null,
          result: null,
          said: null,
          startedAt: T0,
          endedAt: T1,
          detail: "Target project directory is not a Git repository",
        },
      ],
      questions: [
        question(
          "recover/preflight/1",
          "recover",
          "Workspace preflight failed",
          ["retry_preflight", "abort"],
          {
            recoverStep: "recover/preflight/1",
            failedStepPath: "preflight/workspace",
            attemptCount: 1,
            maxRecover: 6,
            stage: "preflight",
            seatRole: null,
            failureReason: "Target project directory is not a Git repository",
            failedThreadId: null,
            failedEnvironment: null,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
            recoverMode: "preflight_failed",
          },
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const wb = () => must(screen.container.querySelector("[data-steward-workbench]"));
    const preflightCard = must(wb().querySelector('[data-steward-recover-mode="preflight"]'));
    expect(textOf(preflightCard)).toContain(enCopy.stewardStepPreflightWorkspace);
    expect(preflightCard.querySelector('[data-steward-recover-choice="switch_model"]')).toBeNull();
    expect(preflightCard.querySelector('[data-steward-recover-choice="retry_same"]')).toBeNull();
    expect(
      preflightCard.querySelector('[data-steward-recover-choice="deliver_completed_slices"]'),
    ).toBeNull();

    await userEvent.click(
      must(
        preflightCard.querySelector<HTMLButtonElement>(
          '[data-steward-recover-choice="retry_preflight"]',
        ),
      ),
    );
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: "recover/preflight/1",
        choice: "retry_preflight",
      },
    ]);

    const nonSafetyFinding = {
      id: "F-S3-01",
      sliceId: "S3",
      contractId: "C3",
      category: "contract_violation" as const,
      severity: "blocker" as const,
      summary: "Empty-state animation spacing deviates by 4px",
      evidence: "EmptyState.tsx:22",
      closeCondition: "Align vertical gap to 12px",
      status: "open" as const,
      openedInRound: 1,
      origin: "initial_audit" as const,
    };

    setScene({
      run: makeRun("waiting", { version: 4, detail: "recover/build/slice/S3/rework-limit/1" }),
      steps: [agentStep("build/slice/S3/spec-audit/2", "completed", AUDITOR_THREAD)],
      questions: [
        question(
          "recover/build/slice/S3/rework-limit/1",
          "recover",
          "Slice S3 exhausted local audit budget",
          ["retry_same", "deliver_completed_slices", "waive_non_safety", "abort"],
          {
            recoverStep: "recover/build/slice/S3/rework-limit/1",
            failedStepPath: "build/slice/S3/spec-audit/2",
            attemptCount: 1,
            maxRecover: 6,
            stage: "build",
            seatRole: "coder",
            failureReason: "Slice S3 still has 1 open non-safety finding after 2 recheck rounds",
            failedThreadId: AUDITOR_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: { instanceId: "inst-1", model: "gpt-6.2-sol" },
            forbidModelKeys: [],
            canSkip: false,
            canRollback: true,
            recoverMode: "rework_exhausted",
            completedSlices: [
              { id: "S1", title: "Storage guard", checkpointSha: "112233445566" },
              { sliceId: "S2", commitSha: "778899aabbcc", verifiedContracts: ["C2"] },
            ],
            openFindings: [nonSafetyFinding],
            canDeliverCompletedSlices: true,
            canWaiveNonSafety: true,
            activeSliceId: "S3",
          },
        ),
      ],
    });
    await refresh();

    const completedBox = must(wb().querySelector("[data-steward-recover-completed-slices]"));
    expect(textOf(completedBox)).toContain("S1");
    expect(textOf(completedBox)).toContain("1122334");
    expect(textOf(completedBox)).toContain("S2");
    expect(textOf(completedBox)).toContain("778899a");
    expect(textOf(must(wb().querySelector('[data-steward-recover-finding="F-S3-01"]')))).toContain(
      "Align vertical gap to 12px",
    );

    await userEvent.click(
      must(
        wb().querySelector<HTMLButtonElement>('[data-steward-recover-choice="waive_non_safety"]'),
      ),
    );
    await expect
      .element(must(wb().querySelector("[data-steward-recover-waive-composer]")))
      .toBeVisible();
    await userEvent.click(
      must(wb().querySelector<HTMLButtonElement>("[data-steward-recover-waive-submit]")),
    );
    expect(textOf(wb())).toContain(enCopy.stewardRecoverWaiveReasonRequired);
    expect(inputsOf("answer")).toHaveLength(1);

    await userEvent.fill(
      must(wb().querySelector<HTMLTextAreaElement>("[data-steward-recover-waive-input]")),
      "Cosmetic 4px spacing tracked in follow-up polish PR",
    );
    await userEvent.click(
      must(wb().querySelector<HTMLButtonElement>("[data-steward-recover-waive-submit]")),
    );
    expect(inputsOf("answer")[1]).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/build/slice/S3/rework-limit/1",
      choice: "waive_non_safety",
      reason: "Cosmetic 4px spacing tracked in follow-up polish PR",
    });

    await userEvent.click(
      must(
        wb().querySelector<HTMLButtonElement>(
          '[data-steward-recover-choice="deliver_completed_slices"]',
        ),
      ),
    );
    expect(inputsOf("answer")[2]).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/build/slice/S3/rework-limit/1",
      choice: "deliver_completed_slices",
    });

    setScene({
      run: makeRun("waiting", { version: 4, detail: "recover/build/slice/S3/rework-limit/2" }),
      steps: [agentStep("build/slice/S3/spec-audit/2", "completed", AUDITOR_THREAD)],
      questions: [
        question(
          "recover/build/slice/S3/rework-limit/2",
          "recover",
          "Safety finding blocks waiver",
          ["deliver_completed_slices", "waive_non_safety", "abort"],
          {
            recoverStep: "recover/build/slice/S3/rework-limit/2",
            failedStepPath: "build/slice/S3/spec-audit/2",
            attemptCount: 2,
            maxRecover: 6,
            stage: "build",
            seatRole: "coder",
            failureReason: "Open safety_data finding cannot be waived",
            failedThreadId: AUDITOR_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: true,
            recoverMode: "rework_exhausted",
            openFindings: [
              {
                ...nonSafetyFinding,
                id: "F-S3-99",
                category: "safety_data",
                summary: "Missing authorization check on bulk delete",
              },
            ],
            canDeliverCompletedSlices: true,
            canWaiveNonSafety: true,
          },
        ),
      ],
    });
    await refresh();

    expect(wb().querySelector('[data-steward-recover-choice="waive_non_safety"]')).toBeNull();
    await expect
      .element(must(wb().querySelector("[data-steward-recover-waive-safety-blocked]")))
      .toBeVisible();
  });

  it("renders v4 partial slice delivery banner and manually waived findings in report pane", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const partialReport: StewardReportViewPayload = {
      cycle: 1,
      allPassed: true,
      delivered: false,
      deliveredSha: "778899aabbccddeeff00112233445566778899aa",
      commitSha: "778899aabbccddeeff00112233445566778899aa",
      worktreePath: "/tmp/wt-v4-partial",
      branch: "chief-steward/v4-partial",
      filesChangedCount: 5,
      interceptedCount: 2,
      trustCards: [
        {
          key: "slices",
          label: "Accepted slices",
          statusLabel: "2/3 accepted",
          detail: "S1 and S2 verified and sealed; S3 rolled back.",
          passed: true,
        },
      ],
      highlights: ["Delivered S1 storage guard and S2 multi-tag sidebar filter"],
      changedFiles: ["apps/web/src/tags/TagStore.ts"],
      residualRisks: ["Slice S3 export button deferred to a follow-up task"],
      signoffChoice: null,
      partialDelivery: true,
      slices: [
        {
          id: "S1",
          title: "Storage guard",
          goal: "Persist multi-tags",
          contractIds: ["C1"],
          dependsOn: [],
          status: "completed",
          commitSha: "112233445566",
          checkpointSha: "112233445566",
          auditRounds: 1,
          openFindingsCount: 0,
        },
        {
          id: "S2",
          title: "Tag filter UI",
          goal: "Filter threads",
          contractIds: ["C2"],
          dependsOn: ["S1"],
          status: "completed",
          commitSha: "778899aabbcc",
          checkpointSha: "778899aabbcc",
          auditRounds: 2,
          openFindingsCount: 0,
        },
        {
          id: "S3",
          title: "CSV export",
          goal: "Export tagged sessions",
          contractIds: ["C3"],
          dependsOn: ["S2"],
          status: "rolled_back",
          commitSha: null,
          checkpointSha: null,
          auditRounds: 2,
          openFindingsCount: 1,
        },
      ],
      waivedFindings: [
        {
          finding: {
            id: "F-S2-04",
            sliceId: "S2",
            contractId: "C2",
            category: "contract_violation",
            severity: "non_blocking",
            summary: "Tooltip text clips at 320px narrow viewport",
            evidence: "TagBar.tsx:88",
            closeCondition: "Allow tooltip wrapping below 360px",
            status: "waived",
            openedInRound: 1,
            origin: "initial_audit",
          },
          waiverReason: "Desktop-first release; responsive polish tracked separately",
          waivedInSliceId: "S2",
        },
      ],
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/1" }),
      steps: [...viewSteps("report", 1, partialReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question("signoff/1", "signoff", "Partial delivery sign-off", ["accept_pr", "cancel"], {
          cycle: 1,
          branch: partialReport.branch,
          commitSha: partialReport.commitSha,
          partialDelivery: true,
        }),
      ],
    });

    await using screen = await render(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const wb = () => must(screen.container.querySelector("[data-steward-workbench]"));
    await expect
      .element(must(wb().querySelector("[data-steward-partial-delivery-badge]")))
      .toBeVisible();
    const banner = must(wb().querySelector("[data-steward-partial-delivery-banner]"));
    expect(textOf(banner)).toContain(enCopy.stewardReportPartialTitle);
    expect(textOf(must(banner.querySelector('[data-steward-report-slice="S1"]')))).toContain(
      "1122334",
    );
    expect(textOf(must(banner.querySelector('[data-steward-report-slice="S2"]')))).toContain(
      "778899a",
    );
    expect(
      must(banner.querySelector('[data-steward-report-slice="S3"]')).getAttribute(
        "data-slice-status",
      ),
    ).toBe("rolled_back");

    const waivedSection = must(wb().querySelector("[data-steward-waived-findings]"));
    const waivedItem = must(waivedSection.querySelector('[data-steward-waived-finding="F-S2-04"]'));
    expect(textOf(waivedItem)).toContain("Tooltip text clips at 320px narrow viewport");
    expect(textOf(waivedItem)).toContain(
      "Desktop-first release; responsive polish tracked separately",
    );
    expect(textOf(wb())).toContain(enCopy.stewardReportPartialKicker);
    expect(textOf(wb())).not.toContain(enCopy.stewardReportGreenPill);
    expect(wb().querySelectorAll("[data-steward-partial-delivery-badge]")).toHaveLength(1);

    const blockedReport: StewardReportViewPayload = {
      ...partialReport,
      partialDelivery: false,
      deliveryOutcome: "blocked",
      summary: "Critical safety invariant remains open.",
      advisoryNotes: ["Resolve F-SAFE-1 before merging"],
    };
    setScene({
      run: makeRun("completed", { version: 7, endedAt: T1, updatedAt: T1 }),
      steps: [...viewSteps("report", 2, blockedReport, [CODER_THREAD, AUDITOR_THREAD])],
    });
    await screen.rerender(shellElement(router));
    await expect.element(must(wb().querySelector("[data-steward-blocked-banner]"))).toBeVisible();
    expect(statusPill(screen.container)).toBe(enCopy.stewardReportBlockedPill);
    expect(textOf(must(wb().querySelector("[data-steward-blocked-badge]")))).toBe(
      enCopy.stewardReportBlockedPill,
    );
    expect(textOf(must(wb().querySelector("[data-steward-blocked-banner]")))).toContain(
      enCopy.stewardReportBlockedTitle,
    );
    expect(textOf(must(wb().querySelector("[data-steward-blocked-banner]")))).toContain(
      "Critical safety invariant remains open.",
    );
    expect(textOf(must(wb().querySelector("[data-steward-blocked-banner]")))).toContain(
      "Resolve F-SAFE-1 before merging",
    );
    expect(textOf(wb())).not.toContain(enCopy.stewardReportGreenPill);

    const v7PreservedReport: StewardReportViewPayload = {
      ...partialReport,
      partialDelivery: false,
      deliveryOutcome: "partial",
      slices: [],
      waivedFindings: [],
      summary: "Candidate commit 5317f7fc preserved (not sealed): 3 open blockers.",
      residualRisks: ["[ISS-09] packages/shared/src/redaction.ts — x-api-key leak"],
    };
    setScene({
      run: makeRun("waiting", { version: 7, detail: "signoff/1" }),
      steps: [...viewSteps("report", 3, v7PreservedReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/1",
          "signoff",
          "Candidate commit preserved; choose how to proceed",
          ["continue_autonomy", "request_rework", "finish_partial", "abort"],
          {
            cycle: 3,
            branch: v7PreservedReport.branch,
            commitSha: v7PreservedReport.commitSha,
            partialDelivery: false,
          },
          [
            { value: "continue_autonomy", requireReason: false },
            { value: "request_rework", requireReason: true },
          ],
        ),
      ],
    });
    await screen.rerender(shellElement(router));
    expect(statusPill(screen.container)).toBe(enCopy.stewardReportCandidatePreservedBadge);
    const preservedBanner = must(wb().querySelector("[data-steward-partial-delivery-banner]"));
    expect(textOf(preservedBanner)).toContain(enCopy.stewardReportCandidatePreservedTitle);
    expect(textOf(preservedBanner)).not.toContain(enCopy.stewardReportPartialTitle);
    const continueBtn = must(wb().querySelector("[data-steward-signoff-continue-autonomy]"));
    await expect.element(continueBtn).toBeVisible();
    await expect
      .element(must(wb().querySelector("[data-steward-signoff-finish-partial]")))
      .toBeVisible();

    await userEvent.click(must(wb().querySelector("[data-steward-signoff-rework]")));
    await userEvent.fill(
      must(wb().querySelector("[data-steward-rework-input]")),
      "stale cancelled draft",
    );
    const cancelDraftBtn = Array.from(
      must(wb().querySelector("[data-steward-rework-composer]")).querySelectorAll("button"),
    ).find((btn) => textOf(btn) === enCopy.cancel);
    await userEvent.click(must(cancelDraftBtn ?? null));
    hoisted.commands.length = 0;
    await userEvent.click(continueBtn);
    expect(hoisted.commands).toContainEqual({
      kind: "answer",
      input: {
        runId: STEWARD_RUN_ID,
        name: "signoff/1",
        choice: "continue_autonomy",
      },
    });

    setScene({
      run: makeRun("running", { version: 7 }),
      steps: [...viewSteps("report", 3, v7PreservedReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [],
    });
    await screen.rerender(shellElement(router));
    expect(textOf(must(wb().querySelector("[data-steward-partial-delivery-banner]")))).toContain(
      enCopy.stewardReportCandidatePreservedContinuingDesc,
    );
    expect(
      textOf(must(wb().querySelector("[data-steward-partial-delivery-banner]"))),
    ).not.toContain(enCopy.stewardReportCandidatePreservedCompletedDesc);

    setScene({
      run: makeRun("waiting", { version: 7, detail: "signoff/2" }),
      steps: [...viewSteps("report", 4, v7PreservedReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/2",
          "signoff",
          "Candidate commit preserved; choose how to proceed",
          ["continue_autonomy", "request_rework", "finish_partial", "abort"],
          {
            cycle: 4,
            branch: v7PreservedReport.branch,
            commitSha: v7PreservedReport.commitSha,
            partialDelivery: false,
          },
        ),
      ],
    });
    await screen.rerender(shellElement(router));
    hoisted.commands.length = 0;
    await userEvent.click(must(wb().querySelector("[data-steward-signoff-finish-partial]")));
    expect(hoisted.commands).toContainEqual({
      kind: "answer",
      input: {
        runId: STEWARD_RUN_ID,
        name: "signoff/2",
        choice: "finish_partial",
      },
    });

    setScene({
      run: makeRun("running", { version: 7 }),
      steps: [
        ...viewSteps("report", 4, v7PreservedReport, [CODER_THREAD, AUDITOR_THREAD]),
        ...viewSteps(
          "build",
          5,
          {
            cycle: 5,
            fixRound: 1,
            worktreePath: v7PreservedReport.worktreePath,
            branch: v7PreservedReport.branch,
            commitSha: v7PreservedReport.commitSha,
            workingTreeClean: true,
            hasCounterexamples: true,
            actualWriters: ["codex:gpt-6.3-astra"],
            ceTestsPassedSha: null,
            runtimePassedSha: v7PreservedReport.commitSha,
            auditPassedSha: null,
            steps: [
              {
                key: "implement",
                status: "running",
                summary: "Lead resumed for queued user directive",
                threadId: CODER_THREAD,
              },
            ],
          },
          [CODER_THREAD],
        ),
      ],
      questions: [],
      steward: {
        phase: "running",
        epoch: 1,
        spent: 0,
        limit: 10,
        worktreePath: v7PreservedReport.worktreePath ?? "/worktrees/v7",
        degraded: false,
        lastConsumedSeq: 1,
        maxReceivedSeq: 1,
      },
    });
    await screen.rerender(shellElement(router));
    const resumedTalkInput = must(
      wb().querySelector<HTMLInputElement>("[data-steward-talk-input]"),
    );
    expect(resumedTalkInput.disabled).toBe(false);
    expect(resumedTalkInput.placeholder).not.toBe(enCopy.stewardTalkLockedSubmitting);

    setScene({
      run: makeRun("completed", { version: 7, endedAt: T1, updatedAt: T1 }),
      steps: [
        ...viewSteps("report", 6, { ...v7PreservedReport, signoffChoice: "finish_partial" }, [
          CODER_THREAD,
          AUDITOR_THREAD,
        ]),
      ],
      steward: {
        phase: "running",
        epoch: 1,
        spent: 0,
        limit: 10,
        worktreePath: v7PreservedReport.worktreePath ?? "/worktrees/v7",
        degraded: false,
        lastConsumedSeq: 0,
        maxReceivedSeq: 0,
      },
    });
    await screen.rerender(shellElement(router));
    expect(textOf(must(wb().querySelector("[data-steward-partial-delivery-banner]")))).toContain(
      enCopy.stewardReportCandidatePreservedCompletedDesc,
    );
    expect(textOf(must(wb().querySelector("[data-steward-control-bar]")))).toContain(
      enCopy.stewardReportCandidatePreservedBadge,
    );
    expect(textOf(must(wb().querySelector("[data-steward-control-bar]")))).not.toContain(
      enCopy.stewardStatusDone,
    );
  });

  it("gates signoff and late-check action buttons strictly by question.choices", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const baseReport: StewardReportViewPayload = {
      cycle: 1,
      allPassed: false,
      delivered: false,
      deliveredSha: null,
      commitSha: COMMIT_SHA,
      worktreePath: "/tmp/wt-signoff-choices",
      branch: "chief-steward/v4-choices",
      filesChangedCount: 2,
      interceptedCount: 1,
      trustCards: [
        { key: "audit", label: "Audit", statusLabel: "Passed", detail: "ok", passed: true },
      ],
      highlights: ["Completed slice delivery"],
      changedFiles: ["apps/web/src/components/Panel.tsx"],
      residualRisks: [],
      signoffChoice: null,
      uiPageFiles: ["apps/web/src/components/Panel.tsx"],
      uiScreenshots: [],
      uiVisualCheckStatus: "missing_screenshots",
      uiScreenshotUnavailableReason: "headless preview unavailable",
      coderThreadId: CODER_THREAD,
      auditorThreadId: AUDITOR_THREAD,
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/1" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/1",
          "signoff",
          "v4 signoff without request_rework",
          ["accept_pr", "accept_local", "cancel"],
          {
            cycle: 1,
            branch: baseReport.branch,
            commitSha: COMMIT_SHA,
            uiPageFiles: baseReport.uiPageFiles,
            uiVisualCheckStatus: "missing_screenshots",
          },
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const reportPane = () => must(screen.container.querySelector("[data-steward-report-pane]"));
    expect(reportPane().querySelector("[data-steward-signoff-rework]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-visual-recapture]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-accept]")).not.toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-local]")).not.toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-cancel]")).not.toBeNull();

    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/2" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question("signoff/2", "signoff", "Restricted choices signoff", ["accept_pr", "cancel"], {
          cycle: 1,
          branch: baseReport.branch,
          commitSha: COMMIT_SHA,
        }),
      ],
    });
    await refresh();
    expect(reportPane().querySelector("[data-steward-signoff-local]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-rework]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-accept]")).not.toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-cancel]")).not.toBeNull();

    setScene({
      run: makeRun("waiting", { version: 3, detail: "signoff/3" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/3",
          "signoff",
          "v3 signoff with request_rework",
          ["accept_pr", "accept_local", "request_rework", "cancel"],
          {
            cycle: 1,
            branch: baseReport.branch,
            commitSha: COMMIT_SHA,
            uiPageFiles: baseReport.uiPageFiles,
            uiVisualCheckStatus: "missing_screenshots",
          },
        ),
      ],
    });
    await refresh();
    expect(reportPane().querySelector("[data-steward-signoff-rework]")).not.toBeNull();
    expect(reportPane().querySelector("[data-steward-visual-recapture]")).not.toBeNull();

    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/1/late-check" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/1/late-check",
          "signoff",
          "v4 late check without rework",
          ["confirm_deliver", "abort"],
          { cycle: 1, lateInterjections: ["Follow-up note before delivery"] },
        ),
      ],
    });
    await refresh();
    expect(reportPane().querySelector("[data-steward-signoff-rework-late]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-confirm-late]")).not.toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-abort]")).not.toBeNull();

    setScene({
      run: makeRun("waiting", { version: 3, detail: "signoff/3/late-check" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/3/late-check",
          "signoff",
          "v3 late check with rework",
          ["confirm_deliver", "request_rework", "abort"],
          { cycle: 1, lateInterjections: ["Please also tweak padding"] },
        ),
      ],
    });
    await refresh();
    const lateReworkBtn = must(
      reportPane().querySelector<HTMLButtonElement>("[data-steward-signoff-rework-late]"),
    );
    await userEvent.click(lateReworkBtn);
    expect(inputsOf("answer")).toEqual([]);
    const lateReworkInput = must(
      reportPane().querySelector<HTMLTextAreaElement>("[data-steward-rework-input]"),
    );
    expect(lateReworkInput.value).toBe("Please also tweak padding");
    await userEvent.click(
      must(reportPane().querySelector<HTMLButtonElement>("[data-steward-rework-submit]")),
    );
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: "signoff/3/late-check",
        choice: "request_rework",
        reason: "Please also tweak padding",
      },
    ]);
  });

  it("supports retry_evidence_verify recovery gate, respects choice gating, and hard-blocks waiving safetyProtected findings", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const missingEvidenceFinding = {
      id: "F-S2-EV1",
      sliceId: "S2",
      contractId: "C2",
      category: "missing_evidence" as const,
      severity: "blocker" as const,
      summary: "Missing passing browser assertion output for tag filter",
      evidence: "No screenshot or browser log attached",
      closeCondition: "Provide passing browser test log for C2",
      status: "open" as const,
      openedInRound: 1,
      origin: "initial_audit" as const,
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "recover/build/slice/S2/evidence-limit/1" }),
      steps: [agentStep("build/slice/S2/evidence-verify/2", "completed", CODER_THREAD)],
      questions: [
        question(
          "recover/build/slice/S2/evidence-limit/1",
          "recover",
          "Read-only evidence verification budget exhausted",
          ["retry_evidence_verify", "switch_auditor", "abort"],
          {
            recoverStep: "recover/build/slice/S2/evidence-limit/1",
            failedStepPath: "build/slice/S2/evidence-verify/2",
            attemptCount: 1,
            maxRecover: 6,
            stage: "Slice S2 evidence verification",
            seatRole: "coder",
            failureReason: "Read-only evidence verification budget exhausted for C2",
            failedThreadId: CODER_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: { instanceId: "inst-1", model: "gpt-6.2-sol" },
            auditorModel: { instanceId: "inst-2", model: "gemini-4-neon" },
            forbidModelKeys: [],
            forbidAuditorModelKeys: ["inst-1\0gpt-6.2-sol"],
            canSkip: false,
            canRollback: false,
            recoverMode: "evidence_exhausted",
            openFindings: [missingEvidenceFinding],
            canDeliverCompletedSlices: true,
            canWaiveNonSafety: true,
            activeSliceId: "S2",
            branch: "chief-steward/v4-ev",
            commitSha: COMMIT_SHA,
          },
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const card = () => must(screen.container.querySelector("[data-steward-recover-card]"));
    expect(card().getAttribute("data-steward-recover-mode")).toBe("evidence_exhausted");
    const retryEvidenceBtn = must(
      card().querySelector<HTMLButtonElement>(
        '[data-steward-recover-choice="retry_evidence_verify"]',
      ),
    );
    expect(textOf(retryEvidenceBtn)).toBe(enCopy.stewardRecoverRetryEvidenceBtn);
    expect(card().querySelector('[data-steward-recover-choice="switch_auditor"]')).not.toBeNull();
    expect(card().querySelector('[data-steward-recover-choice="switch_model"]')).toBeNull();
    expect(card().querySelector('[data-steward-recover-choice="waive_non_safety"]')).toBeNull();
    expect(
      card().querySelector('[data-steward-recover-choice="deliver_completed_slices"]'),
    ).toBeNull();

    await userEvent.click(retryEvidenceBtn);
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: "recover/build/slice/S2/evidence-limit/1",
        choice: "retry_evidence_verify",
      },
    ]);

    setScene({
      run: makeRun("waiting", { version: 4, detail: "recover/build/slice/S2/evidence-limit/2" }),
      steps: [agentStep("build/slice/S2/evidence-verify/3", "completed", CODER_THREAD)],
      questions: [
        question(
          "recover/build/slice/S2/evidence-limit/2",
          "recover",
          "Safety-protected contract blocks waiver",
          ["retry_evidence_verify", "waive_non_safety", "deliver_completed_slices", "abort"],
          {
            recoverStep: "recover/build/slice/S2/evidence-limit/2",
            failedStepPath: "build/slice/S2/evidence-verify/3",
            attemptCount: 2,
            maxRecover: 6,
            stage: "Slice S2 evidence verification",
            seatRole: "coder",
            failureReason: "Safety-protected contract violation remains open",
            failedThreadId: CODER_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: true,
            recoverMode: "evidence_exhausted",
            openFindings: [
              {
                ...missingEvidenceFinding,
                id: "F-S2-SAFE-PROT",
                category: "contract_violation" as const,
                safetyProtected: true,
                summary: "Contract C1 boundary check lacks proof under safety protection",
              },
            ],
            canDeliverCompletedSlices: true,
            canWaiveNonSafety: true,
            activeSliceId: "S2",
          },
        ),
      ],
    });
    await refresh();

    expect(card().querySelector('[data-steward-recover-choice="waive_non_safety"]')).toBeNull();
    await expect
      .element(must(card().querySelector("[data-steward-recover-waive-safety-blocked]")))
      .toBeVisible();
    expect(
      card().querySelector('[data-steward-recover-choice="deliver_completed_slices"]'),
    ).not.toBeNull();
    expect(
      card().querySelector('[data-steward-recover-choice="retry_evidence_verify"]'),
    ).not.toBeNull();
  });

  it("scopes live build step threads by activeSliceId/integration and marks build_evidence_verify active in roster and build pane", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const s1CoderThread = ThreadId.make("thread-s1-coder");
    const s1VerifyThread = ThreadId.make("thread-s1-verify");
    const s1AuditThread = ThreadId.make("thread-s1-audit");
    const s2CoderThread = ThreadId.make("thread-s2-coder");
    const s2EvidenceThread = ThreadId.make("thread-s2-evidence");
    const intEvidenceThread = ThreadId.make("thread-int-evidence");

    const s2StartingBuild: StewardBuildViewPayload = {
      cycle: 2,
      fixRound: 0,
      worktreePath: "/tmp/wt-v4-scope",
      branch: "chief-steward/v4-scope",
      commitSha: COMMIT_SHA,
      workingTreeClean: false,
      hasCounterexamples: false,
      actualWriters: ["inst-1\0gpt-6.2-sol"],
      ceTestsPassedSha: null,
      runtimePassedSha: null,
      auditPassedSha: null,
      activeSliceId: "S2",
      auditPhase: "initial",
      slices: [
        {
          id: "S1",
          title: "Storage guard",
          goal: "Persist safely",
          contractIds: ["C1"],
          dependsOn: [],
          status: "completed",
          commitSha: "112233445566",
          checkpointSha: "112233445566",
        },
        {
          id: "S2",
          title: "Filter UI",
          goal: "Render filter pills",
          contractIds: ["C2"],
          dependsOn: ["S1"],
          status: "running",
          commitSha: null,
          checkpointSha: null,
        },
      ],
      steps: [
        {
          key: "implement",
          status: "running",
          summary: "Implementing S2 filter UI",
          threadId: s2CoderThread,
        },
        {
          key: "runtime_verify",
          status: "pending",
          summary: "Waiting for S2 implementation",
          threadId: null,
        },
        {
          key: "spec_audit",
          status: "pending",
          summary: "Waiting for S2 verification",
          threadId: null,
        },
      ],
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("running", { version: 4 }),
      steps: [
        agentStep("build/slice/S1/implement/1", "completed", s1CoderThread),
        agentStep("build/slice/S1/runtime-verify/1/0", "completed", s1VerifyThread),
        agentStep("build/slice/S1/spec-audit/1", "completed", s1AuditThread),
        agentStep("build/slice/S2/implement/1", "running", s2CoderThread),
        ...viewSteps("build", 1, s2StartingBuild, [s2CoderThread]),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const buildPane = () => must(screen.container.querySelector("[data-steward-build-pane]"));
    const buildCardBtn = (key: string) =>
      must(
        buildPane().querySelector<HTMLButtonElement>(`[data-steward-build-card="${key}"] > button`),
      );

    expect(
      must(buildPane().querySelector("[data-steward-live-panel]")).getAttribute(
        "data-steward-live-panel",
      ),
    ).toBe(s2CoderThread);
    expect(buildCardBtn("runtime_verify").disabled).toBe(true);
    expect(buildCardBtn("spec_audit").disabled).toBe(true);

    await userEvent.click(
      must(screen.container.querySelector<HTMLButtonElement>("[data-steward-team-drawer-btn]")),
    );
    const auditorRosterCard = () =>
      must(
        roster(screen.container).querySelector<HTMLElement>('[data-steward-roster-card="auditor"]'),
      );
    expect(textOf(auditorRosterCard())).toContain(enCopy.stewardRosterStatusQueued);
    expect(
      must(auditorRosterCard().querySelector<HTMLButtonElement>(":scope > button")).disabled,
    ).toBe(true);

    const s2EvidenceBuild: StewardBuildViewPayload = {
      ...s2StartingBuild,
      auditPhase: "recheck",
      steps: [
        {
          key: "implement",
          status: "completed",
          summary: "Implemented S2 filter UI",
          threadId: s2CoderThread,
        },
        {
          key: "runtime_verify",
          status: "completed",
          summary: "S2 runtime checks passed",
          threadId: s2CoderThread,
        },
        {
          key: "spec_audit",
          status: "rework",
          summary: "Waiting for read-only evidence verification",
          threadId: AUDITOR_THREAD,
        },
      ],
    };
    setScene({
      run: makeRun("running", { version: 4 }),
      steps: [
        agentStep("build/slice/S1/implement/1", "completed", s1CoderThread),
        agentStep("build/slice/S1/runtime-verify/1/0", "completed", s1VerifyThread),
        agentStep("build/slice/S1/spec-audit/1", "completed", s1AuditThread),
        agentStep("build/slice/S2/implement/1", "completed", s2CoderThread),
        agentStep("build/slice/S2/spec-audit/1", "completed", AUDITOR_THREAD),
        agentStep("build/slice/S2/evidence-verify/1", "running", s2EvidenceThread),
        ...viewSteps("build", 2, s2EvidenceBuild, [s2CoderThread, AUDITOR_THREAD]),
      ],
    });
    await refresh();

    const evidenceCard = must(
      buildPane().querySelector<HTMLElement>('[data-steward-build-card="evidence_verify"]'),
    );
    expect(evidenceCard.getAttribute("data-status")).toBe("running");
    expect(
      must(evidenceCard.querySelector("[data-steward-live-panel]")).getAttribute(
        "data-steward-live-panel",
      ),
    ).toBe(s2EvidenceThread);

    const coderRosterCard = must(
      roster(screen.container).querySelector<HTMLElement>('[data-steward-roster-card="coder"]'),
    );
    expect(textOf(coderRosterCard)).toContain(enCopy.stewardRosterStatusRunning);
    await userEvent.click(
      must(coderRosterCard.querySelector<HTMLButtonElement>(":scope > button")),
    );
    expect(
      must(coderRosterCard.querySelector("[data-steward-live-panel]")).getAttribute(
        "data-steward-live-panel",
      ),
    ).toBe(s2EvidenceThread);

    const integrationBuild: StewardBuildViewPayload = {
      ...s2EvidenceBuild,
      activeSliceId: "integration",
      auditPhase: "integration",
      steps: [
        {
          key: "evidence_verify",
          status: "running",
          summary: "Running integration read-only evidence alignment",
          threadId: intEvidenceThread,
        },
        {
          key: "spec_audit",
          status: "pending",
          summary: "Waiting for integration evidence alignment",
          threadId: null,
        },
      ],
    };
    setScene({
      run: makeRun("running", { version: 4 }),
      steps: [
        agentStep("build/slice/S1/spec-audit/1", "completed", s1AuditThread),
        agentStep("build/slice/S2/spec-audit/1", "completed", AUDITOR_THREAD),
        agentStep("build/integration/evidence-verify/1", "running", intEvidenceThread),
        ...viewSteps("build", 3, integrationBuild, [intEvidenceThread]),
      ],
    });
    await refresh();

    expect(buildCardBtn("spec_audit").disabled).toBe(true);
    expect(
      must(
        buildPane().querySelector(
          '[data-steward-build-card="evidence_verify"] [data-steward-live-panel]',
        ),
      ).getAttribute("data-steward-live-panel"),
    ).toBe(intEvidenceThread);
  });

  it("preserves all v4 optional fields in stewardSchemas decoders while keeping legacy payloads compatible", () => {
    const buildDecoded = decodeStewardBuildViewOption({
      cycle: 1,
      fixRound: 0,
      worktreePath: "/tmp/wt-v4-schema",
      branch: "chief-steward/v4-schema",
      commitSha: COMMIT_SHA,
      workingTreeClean: true,
      hasCounterexamples: false,
      actualWriters: ["inst-1\0gpt-6.2-sol"],
      ceTestsPassedSha: null,
      runtimePassedSha: COMMIT_SHA,
      auditPassedSha: null,
      steps: [],
      slices: [
        {
          id: "S1",
          title: "Slice 1",
          goal: "Core slice",
          contractIds: ["C1", "C2"],
          dependsOn: [],
          status: "waived",
          commitSha: COMMIT_SHA,
          verifiedContracts: ["C1"],
          waivedContracts: ["C2"],
        },
      ],
      findings: [
        {
          id: "F-1",
          sliceId: "S1",
          contractId: "C1",
          category: "contract_violation",
          severity: "blocker",
          summary: "Safety protected violation",
          evidence: "src/auth.ts:10",
          closeCondition: "Add guard",
          status: "open",
          openedInRound: 1,
          origin: "initial_audit",
          safetyProtected: true,
        },
      ],
      checkpoints: [
        {
          sliceId: "S1",
          title: "Slice 1",
          commitSha: COMMIT_SHA,
          verifiedContracts: ["C1"],
          waivedContracts: ["C2"],
          waivedFindingIds: ["F-2"],
        },
      ],
      evidenceRecords: [
        {
          contractId: "C1",
          sliceId: "S1",
          sha: COMMIT_SHA,
          method: "runtime_e2e",
          passed: true,
          summary: "Browser check passed",
          artifactRefs: ["/tmp/shot.png"],
          touchedPrefixes: ["apps/web/"],
        },
      ],
    });
    expect(Option.isSome(buildDecoded)).toBe(true);
    if (Option.isSome(buildDecoded)) {
      expect(buildDecoded.value.slices?.[0]?.waivedContracts).toEqual(["C2"]);
      expect(buildDecoded.value.findings?.[0]?.safetyProtected).toBe(true);
      expect(buildDecoded.value.checkpoints).toEqual([
        {
          sliceId: "S1",
          title: "Slice 1",
          commitSha: COMMIT_SHA,
          verifiedContracts: ["C1"],
          waivedContracts: ["C2"],
          waivedFindingIds: ["F-2"],
        },
      ]);
      expect(buildDecoded.value.evidenceRecords?.[0]).toEqual({
        contractId: "C1",
        sliceId: "S1",
        sha: COMMIT_SHA,
        method: "runtime_e2e",
        passed: true,
        summary: "Browser check passed",
        artifactRefs: ["/tmp/shot.png"],
        touchedPrefixes: ["apps/web/"],
      });
    }

    const reportDecoded = decodeStewardReportViewOption({
      cycle: 1,
      allPassed: true,
      delivered: false,
      deliveredSha: null,
      worktreePath: "/tmp/wt-v4-schema",
      branch: "chief-steward/v4-schema",
      filesChangedCount: 3,
      interceptedCount: 1,
      trustCards: [],
      highlights: [],
      changedFiles: [],
      residualRisks: [],
      signoffChoice: null,
      completedSlices: [
        {
          sliceId: "S1",
          title: "Slice 1",
          commitSha: COMMIT_SHA,
          verifiedContracts: ["C1"],
          waivedContracts: [],
        },
      ],
      undeliveredSlices: [{ id: "S2", title: "Slice 2", goal: "Follow-up slice" }],
      contracts: [
        {
          id: "C1",
          goalIndex: 0,
          behavior: "Boundary guard",
          verifyMethod: "unit",
          evidenceSpec: "Unit test passes",
          criticality: "safety_data",
        },
      ],
      evidenceRecords: [
        {
          contractId: "C1",
          sliceId: "S1",
          sha: COMMIT_SHA,
          method: "unit",
          passed: true,
          summary: "Unit guard verified",
          artifactRefs: ["/tmp/unit.log"],
          touchedPrefixes: ["apps/web/"],
        },
      ],
      waivedContracts: ["C2"],
    });
    expect(Option.isSome(reportDecoded)).toBe(true);
    if (Option.isSome(reportDecoded)) {
      expect(reportDecoded.value.completedSlices).toHaveLength(1);
      expect(reportDecoded.value.undeliveredSlices).toEqual([
        { id: "S2", title: "Slice 2", goal: "Follow-up slice" },
      ]);
      expect(reportDecoded.value.contracts?.[0]?.id).toBe("C1");
      expect(reportDecoded.value.evidenceRecords?.[0]?.contractId).toBe("C1");
      expect(reportDecoded.value.waivedContracts).toEqual(["C2"]);
    }

    const escalationDecoded = decodeStewardEscalationQuestionOption({
      reason: "Touched auth middleware",
      triggerKind: "sensitive_path",
      fromTier: "small",
      toTier: "medium",
      filesChangedCount: 4,
      prodLinesChanged: 120,
      sensitivePaths: ["apps/server/src/auth.ts"],
      hasDependencyChange: false,
      baseCommitSha: COMMIT_SHA,
      currentCommitSha: COMMIT_SHA,
      canShrink: false,
      shrinkAttempts: 2,
      maxShrinkAttempts: 2,
      shrinkRetriesUsed: 2,
      maxShrinkRetries: 2,
      body: "Escalation body",
    });
    expect(Option.isSome(escalationDecoded)).toBe(true);
    if (Option.isSome(escalationDecoded)) {
      expect(escalationDecoded.value.canShrink).toBe(false);
      expect(escalationDecoded.value.shrinkAttempts).toBe(2);
      expect(escalationDecoded.value.maxShrinkAttempts).toBe(2);
      expect(escalationDecoded.value.shrinkRetriesUsed).toBe(2);
      expect(escalationDecoded.value.maxShrinkRetries).toBe(2);
      expect(escalationDecoded.value.body).toBe("Escalation body");
    }

    const legacyEscalation = decodeStewardEscalationQuestionOption({
      reason: "Legacy size check",
      triggerKind: "size",
      fromTier: "small",
      toTier: "medium",
      filesChangedCount: 7,
      prodLinesChanged: 210,
      sensitivePaths: [],
      hasDependencyChange: false,
      baseCommitSha: null,
      currentCommitSha: null,
    });
    expect(Option.isSome(legacyEscalation)).toBe(true);

    const signoffDecoded = decodeStewardSignoffQuestionOption({
      cycle: 1,
      completedSlices: [
        { sliceId: "S1", commitSha: COMMIT_SHA, verifiedContracts: ["C1"], title: "Slice 1" },
      ],
      waivedContracts: ["C2"],
      waivedFindingIds: ["F-2"],
      body: "Sign-off markdown summary",
    });
    expect(Option.isSome(signoffDecoded)).toBe(true);
    if (Option.isSome(signoffDecoded)) {
      expect(signoffDecoded.value.completedSlices).toHaveLength(1);
      expect(signoffDecoded.value.waivedContracts).toEqual(["C2"]);
      expect(signoffDecoded.value.waivedFindingIds).toEqual(["F-2"]);
      expect(signoffDecoded.value.body).toBe("Sign-off markdown summary");
    }

    const recoverDecoded = decodeStewardRecoverQuestionOption({
      recoverStep: "recover/build/slice/S1/reset-blocked/rollback/1",
      failedStepPath: "build/slice/S1/reset-blocked/rollback",
      attemptCount: 1,
      maxRecover: 6,
      stage: "Slice S1 · reset blocked",
      seatRole: "coder",
      failureReason: "Worktree has uncommitted local edits",
      failedThreadId: null,
      failedEnvironment: null,
      currentModel: null,
      forbidModelKeys: [],
      canSkip: false,
      canRollback: false,
      bestSafeSha: COMMIT_SHA,
      targetSha: "fedcba98765432100123456789abcdef01234567",
      preflightCode: "not_git_repo",
      remediation: "Initialize git repository first",
      project: PROJECT_ROOT,
      baseRef: "main",
      body: "Preflight details",
    });
    expect(Option.isSome(recoverDecoded)).toBe(true);
    if (Option.isSome(recoverDecoded)) {
      expect(recoverDecoded.value.bestSafeSha).toBe(COMMIT_SHA);
      expect(recoverDecoded.value.targetSha).toBe("fedcba98765432100123456789abcdef01234567");
      expect(recoverDecoded.value.preflightCode).toBe("not_git_repo");
      expect(recoverDecoded.value.remediation).toBe("Initialize git repository first");
      expect(recoverDecoded.value.project).toBe(PROJECT_ROOT);
      expect(recoverDecoded.value.baseRef).toBe("main");
      expect(recoverDecoded.value.body).toBe("Preflight details");
    }

    const runResultDecoded = decodeStewardRunResultOption({
      version: 4,
      runId: STEWARD_RUN_ID,
      project: PROJECT_ROOT,
      requirement: REQUIREMENT,
      worktreePath: "/tmp/wt-v4-result",
      branch: "chief-steward/v4-result",
      deliveredSha: COMMIT_SHA,
      signoffChoice: "accept_pr",
      actualWriters: ["inst-1\0gpt-6.2-sol"],
      auditorModelKey: "inst-2\0gemini-4-neon",
      cycle: 2,
      waivedContracts: ["C2"],
      waivedFindingIds: ["F-2"],
    });
    expect(Option.isSome(runResultDecoded)).toBe(true);
    if (Option.isSome(runResultDecoded)) {
      expect(runResultDecoded.value.waivedContracts).toEqual(["C2"]);
    }

    const legacySignoff = decodeStewardSignoffQuestionOption({ cycle: 1 });
    expect(Option.isSome(legacySignoff)).toBe(true);
  });

  it("supports reset-blocked recovery choices (retry_reset / continue_without_reset) and displays targetSha", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const targetSha = "fedcba98765432100123456789abcdef01234567";
    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", {
        version: 4,
        detail: "recover/build/slice/S2/reset-blocked/rollback/1",
      }),
      steps: [agentStep("build/slice/S2/implement/1", "completed", CODER_THREAD)],
      questions: [
        question(
          "recover/build/slice/S2/reset-blocked/rollback/1",
          "recover",
          "Safe rollback blocked by dirty worktree",
          ["retry_reset", "continue_without_reset", "abort"],
          {
            recoverStep: "recover/build/slice/S2/reset-blocked/rollback/1",
            failedStepPath: "build/slice/S2/reset-blocked/rollback",
            attemptCount: 1,
            maxRecover: 6,
            stage: "Slice S2 · reset blocked",
            seatRole: "coder",
            failureReason: "Detected untracked or modified user edits in worktree",
            failedThreadId: CODER_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: { instanceId: "inst-1", model: "gpt-6.2-sol" },
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
            recoverMode: "reset_blocked",
            activeSliceId: "S2",
            targetSha,
            branch: "chief-steward/v4-reset",
            worktreePath: "/tmp/wt-reset",
            commitSha: COMMIT_SHA,
          },
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const card = () => must(screen.container.querySelector("[data-steward-recover-card]"));
    expect(card().getAttribute("data-steward-recover-mode")).toBe("reset_blocked");
    const targetBadge = must(card().querySelector("[data-steward-recover-target-sha]"));
    expect(targetBadge.getAttribute("data-steward-recover-target-sha")).toBe(targetSha);
    expect(textOf(targetBadge)).toContain(targetSha.slice(0, 8));

    const retryResetBtn = must(
      card().querySelector<HTMLButtonElement>('[data-steward-recover-choice="retry_reset"]'),
    );
    const continueBtn = must(
      card().querySelector<HTMLButtonElement>(
        '[data-steward-recover-choice="continue_without_reset"]',
      ),
    );
    expect(textOf(retryResetBtn)).toBe(enCopy.stewardRecoverRetryResetBtn);
    expect(textOf(continueBtn)).toBe(enCopy.stewardRecoverContinueWithoutResetBtn);

    await userEvent.click(retryResetBtn);
    await userEvent.click(continueBtn);
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: "recover/build/slice/S2/reset-blocked/rollback/1",
        choice: "retry_reset",
      },
      {
        runId: STEWARD_RUN_ID,
        name: "recover/build/slice/S2/reset-blocked/rollback/1",
        choice: "continue_without_reset",
      },
    ]);

    setScene({
      run: makeRun("waiting", {
        version: 4,
        detail: "recover/build/slice/S2/reset-blocked/rollback/2",
      }),
      steps: [agentStep("build/slice/S2/implement/1", "completed", CODER_THREAD)],
      questions: [
        question(
          "recover/build/slice/S2/reset-blocked/rollback/2",
          "recover",
          "Safe rollback blocked (continue disallowed)",
          ["retry_reset", "abort"],
          {
            recoverStep: "recover/build/slice/S2/reset-blocked/rollback/2",
            failedStepPath: "build/slice/S2/reset-blocked/rollback",
            attemptCount: 2,
            maxRecover: 6,
            stage: "Slice S2 · reset blocked",
            seatRole: "coder",
            failureReason: "Must clean worktree before rolling back",
            failedThreadId: null,
            failedEnvironment: null,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
            recoverMode: "reset_blocked",
            targetSha,
          },
        ),
      ],
    });
    await refresh();
    expect(card().querySelector('[data-steward-recover-choice="retry_reset"]')).not.toBeNull();
    expect(
      card().querySelector('[data-steward-recover-choice="continue_without_reset"]'),
    ).toBeNull();
  });

  it("enforces requireReason on signoff & late-check rework, prefills visual recapture reason, and fails closed on empty choices", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const baseReport: StewardReportViewPayload = {
      cycle: 1,
      allPassed: false,
      delivered: false,
      deliveredSha: null,
      commitSha: COMMIT_SHA,
      worktreePath: "/tmp/wt-v4-signoff-reason",
      branch: "chief-steward/v4-reason",
      filesChangedCount: 1,
      interceptedCount: 1,
      trustCards: [
        { key: "audit", label: "Audit", statusLabel: "Passed", detail: "ok", passed: true },
      ],
      highlights: ["Ready for sign-off"],
      changedFiles: ["apps/web/src/components/Panel.tsx"],
      residualRisks: [],
      signoffChoice: null,
      uiPageFiles: ["apps/web/src/components/Panel.tsx"],
      uiScreenshots: [],
      uiVisualCheckStatus: "missing_screenshots",
      uiScreenshotUnavailableReason: "browser not run",
      coderThreadId: CODER_THREAD,
      auditorThreadId: AUDITOR_THREAD,
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/1" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question("signoff/1", "signoff", "Empty choices fail closed", [], {
          cycle: 1,
          branch: baseReport.branch,
          commitSha: COMMIT_SHA,
          uiVisualCheckStatus: "missing_screenshots",
        }),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const reportPane = () => must(screen.container.querySelector("[data-steward-report-pane]"));
    expect(reportPane().querySelector("[data-steward-signoff-accept]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-local]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-rework]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-signoff-cancel]")).toBeNull();
    expect(reportPane().querySelector("[data-steward-visual-recapture]")).toBeNull();

    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/2" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/2",
          "signoff",
          "v4 signoff with required rework reason",
          ["accept_pr", "accept_local", "request_rework", "cancel"],
          {
            cycle: 1,
            branch: baseReport.branch,
            commitSha: COMMIT_SHA,
            uiPageFiles: baseReport.uiPageFiles,
            uiVisualCheckStatus: "missing_screenshots",
          },
          [{ value: "request_rework", description: "Request rework", requireReason: true }],
        ),
      ],
    });
    await refresh();

    await userEvent.click(
      must(reportPane().querySelector<HTMLButtonElement>("[data-steward-visual-recapture]")),
    );
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: "signoff/2",
        choice: "request_rework",
        reason: enCopy.stewardReportVisualRecaptureReason,
      },
    ]);

    await userEvent.click(
      must(reportPane().querySelector<HTMLButtonElement>("[data-steward-signoff-rework]")),
    );
    const submitReworkBtn = () =>
      must(reportPane().querySelector<HTMLButtonElement>("[data-steward-rework-submit]"));
    expect(submitReworkBtn().disabled).toBe(true);
    await expect
      .element(must(reportPane().querySelector("[data-steward-rework-reason-required]")))
      .toBeVisible();

    const reworkInput = must(
      reportPane().querySelector<HTMLTextAreaElement>("[data-steward-rework-input]"),
    );
    await userEvent.fill(reworkInput, "   ");
    expect(submitReworkBtn().disabled).toBe(true);
    await userEvent.fill(reworkInput, "Fix table header alignment on mobile");
    expect(submitReworkBtn().disabled).toBe(false);
    await userEvent.click(submitReworkBtn());
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "signoff/2",
      choice: "request_rework",
      reason: "Fix table header alignment on mobile",
    });

    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/2/late-check" }),
      steps: [...viewSteps("report", 1, baseReport, [CODER_THREAD, AUDITOR_THREAD])],
      questions: [
        question(
          "signoff/2/late-check",
          "signoff",
          "v4 late check requiring reason",
          ["confirm_deliver", "request_rework", "abort"],
          {
            cycle: 1,
            lateInterjections: ["Update empty state copy", "Verify dark theme contrast"],
          },
          [{ value: "request_rework", description: "Rework with notes", requireReason: true }],
        ),
      ],
    });
    await refresh();

    const countBeforeLate = inputsOf("answer").length;
    await userEvent.click(
      must(reportPane().querySelector<HTMLButtonElement>("[data-steward-signoff-rework-late]")),
    );
    expect(inputsOf("answer")).toHaveLength(countBeforeLate);

    const lateInput = must(
      reportPane().querySelector<HTMLTextAreaElement>("[data-steward-rework-input]"),
    );
    expect(lateInput.value).toBe("Update empty state copy\nVerify dark theme contrast");
    expect(submitReworkBtn().disabled).toBe(false);

    await userEvent.clear(lateInput);
    expect(submitReworkBtn().disabled).toBe(true);
    await expect
      .element(must(reportPane().querySelector("[data-steward-rework-reason-required]")))
      .toBeVisible();

    await userEvent.fill(lateInput, "Address both late interjections before sealing");
    expect(submitReworkBtn().disabled).toBe(false);
    await userEvent.click(submitReworkBtn());
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "signoff/2/late-check",
      choice: "request_rework",
      reason: "Address both late interjections before sealing",
    });
  });

  it("gates StewardEscalationCard shrink button strictly by question choices and data.canShrink", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const baseEscData = {
      reason: "Changed 9 files across multiple modules",
      triggerKind: "size" as const,
      fromTier: "small" as const,
      toTier: "medium" as const,
      filesChangedCount: 9,
      prodLinesChanged: 240,
      sensitivePaths: ["apps/server/src/auth.ts"],
      hasDependencyChange: false,
      baseCommitSha: COMMIT_SHA,
      currentCommitSha: COMMIT_SHA,
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "escalation/confirm/c1" }),
      steps: [agentStep("build/slice/S1/implement/1", "completed", CODER_THREAD)],
      questions: [
        question(
          "escalation/confirm/c1",
          "escalation",
          "Escalation with shrink available",
          ["proceed", "shrink", "abort"],
          { ...baseEscData, canShrink: true, shrinkAttempts: 0, maxShrinkAttempts: 2 },
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    const escCard = () => must(screen.container.querySelector("[data-steward-escalation-card]"));
    const shrinkBtn = must(
      escCard().querySelector<HTMLButtonElement>("[data-steward-escalation-shrink]"),
    );
    await userEvent.click(shrinkBtn);
    expect(inputsOf("answer")).toEqual([
      {
        runId: STEWARD_RUN_ID,
        name: "escalation/confirm/c1",
        choice: "shrink",
      },
    ]);

    setScene({
      run: makeRun("waiting", { version: 4, detail: "escalation/confirm/c3" }),
      steps: [agentStep("build/slice/S1/implement/3", "completed", CODER_THREAD)],
      questions: [
        question(
          "escalation/confirm/c3",
          "escalation",
          "Escalation after max shrink attempts",
          ["proceed", "abort"],
          { ...baseEscData, canShrink: false, shrinkAttempts: 2, maxShrinkAttempts: 2 },
        ),
      ],
    });
    await refresh();

    expect(escCard().querySelector("[data-steward-escalation-shrink]")).toBeNull();
    expect(escCard().querySelector("[data-steward-escalation-proceed]")).not.toBeNull();
    expect(escCard().querySelector("[data-steward-escalation-abort]")).not.toBeNull();

    setScene({
      run: makeRun("waiting", { version: 4, detail: "escalation/confirm/c4" }),
      steps: [agentStep("build/slice/S1/implement/4", "completed", CODER_THREAD)],
      questions: [
        question(
          "escalation/confirm/c4",
          "escalation",
          "Escalation with data.canShrink=false guard",
          ["proceed", "shrink", "abort"],
          { ...baseEscData, canShrink: false, shrinkAttempts: 2, maxShrinkAttempts: 2 },
        ),
      ],
    });
    await refresh();
    expect(escCard().querySelector("[data-steward-escalation-shrink]")).toBeNull();
  });

  it("switches workbench back from stale report to build phase when signoff rework resumes integration build", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const oldBuild: StewardBuildViewPayload = {
      cycle: 1,
      fixRound: 0,
      worktreePath: "/tmp/wt-rework-phase",
      branch: "chief-steward/v4-rework-phase",
      commitSha: COMMIT_SHA,
      workingTreeClean: true,
      hasCounterexamples: false,
      actualWriters: ["inst-1\0gpt-6.2-sol"],
      ceTestsPassedSha: null,
      runtimePassedSha: COMMIT_SHA,
      auditPassedSha: COMMIT_SHA,
      activeSliceId: "S1",
      auditPhase: "initial",
      steps: [
        {
          key: "implement",
          status: "completed",
          summary: "Initial implementation done",
          threadId: CODER_THREAD,
        },
        {
          key: "spec_audit",
          status: "completed",
          summary: "Initial audit approved",
          threadId: AUDITOR_THREAD,
        },
      ],
    };
    const oldReport: StewardReportViewPayload = {
      cycle: 1,
      allPassed: true,
      delivered: false,
      deliveredSha: null,
      commitSha: COMMIT_SHA,
      worktreePath: "/tmp/wt-rework-phase",
      branch: "chief-steward/v4-rework-phase",
      filesChangedCount: 2,
      interceptedCount: 1,
      trustCards: [
        { key: "audit", label: "Audit", statusLabel: "Passed", detail: "ok", passed: true },
      ],
      highlights: ["Initial delivery report"],
      changedFiles: ["apps/web/src/App.tsx"],
      residualRisks: [],
      signoffChoice: null,
      coderThreadId: CODER_THREAD,
      auditorThreadId: AUDITOR_THREAD,
    };

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/1" }),
      steps: [
        agentStep("build/slice/S1/implement/1", "completed", CODER_THREAD),
        agentStep("build/slice/S1/spec-audit/1", "completed", AUDITOR_THREAD),
        ...viewSteps("build", 1, oldBuild, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("report/assemble/1", { cycle: 1 }),
        ...viewSteps("report", 1, oldReport, [CODER_THREAD, AUDITOR_THREAD]),
      ],
      questions: [
        question(
          "signoff/1",
          "signoff",
          "Initial sign-off",
          ["accept_pr", "request_rework", "cancel"],
          { cycle: 1, branch: oldReport.branch, commitSha: COMMIT_SHA },
          [{ value: "request_rework", requireReason: true }],
        ),
      ],
    });

    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));
    openDiscussionShell({
      mode: "steward",
      environmentId: ENVIRONMENT_ID,
      stewardRunId: STEWARD_RUN_ID,
    });
    await shellShows(enCopy.stewardTitle);

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusReport);
    expect(screen.container.querySelector("[data-steward-report-pane]")).not.toBeNull();

    setScene({
      run: makeRun("running", { version: 4, detail: "agent build/integration/implement/1" }),
      steps: [
        agentStep("build/slice/S1/implement/1", "completed", CODER_THREAD),
        agentStep("build/slice/S1/spec-audit/1", "completed", AUDITOR_THREAD),
        ...viewSteps("build", 1, oldBuild, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("report/assemble/1", { cycle: 1 }),
        ...viewSteps("report", 1, oldReport, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("signoff/1", { choice: "request_rework", reason: "Polish mobile layout" }),
        agentStep("build/integration/implement/1", "running", CODER_THREAD),
      ],
      questions: [],
    });
    await refresh();

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusBuild);
    expect(screen.container.querySelector("[data-steward-build-pane]")).not.toBeNull();
    expect(screen.container.querySelector("[data-steward-report-pane]")).toBeNull();

    const reworkBuild: StewardBuildViewPayload = {
      ...oldBuild,
      cycle: 2,
      activeSliceId: "integration",
      auditPhase: "integration",
      auditPassedSha: null,
      steps: [
        {
          key: "implement",
          status: "completed",
          summary: "Applied sign-off rework changes",
          threadId: CODER_THREAD,
        },
        {
          key: "spec_audit",
          status: "pending",
          summary: "Waiting for integration re-audit",
          threadId: null,
        },
      ],
    };
    setScene({
      run: makeRun("running", { version: 4 }),
      steps: [
        agentStep("build/slice/S1/implement/1", "completed", CODER_THREAD),
        ...viewSteps("build", 1, oldBuild, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("report/assemble/1", { cycle: 1 }),
        ...viewSteps("report", 1, oldReport, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("signoff/1", { choice: "request_rework", reason: "Polish mobile layout" }),
        agentStep("build/integration/implement/1", "completed", CODER_THREAD),
        ...viewSteps("build", 2, reworkBuild, [CODER_THREAD]),
      ],
      questions: [],
    });
    await refresh();

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusBuild);
    expect(screen.container.querySelector("[data-steward-build-pane]")).not.toBeNull();

    setScene({
      run: makeRun("waiting", {
        version: 4,
        detail: "recover/build/integration/reset-blocked/rollback/1",
      }),
      steps: [
        ...viewSteps("report", 1, oldReport, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("signoff/1", { choice: "request_rework", reason: "Polish mobile layout" }),
        agentStep("build/integration/implement/1", "completed", CODER_THREAD),
        ...viewSteps("build", 2, reworkBuild, [CODER_THREAD]),
      ],
      questions: [
        question(
          "recover/build/integration/reset-blocked/rollback/1",
          "recover",
          "Integration rollback blocked",
          ["retry_reset", "abort"],
          {
            recoverStep: "recover/build/integration/reset-blocked/rollback/1",
            failedStepPath: "build/integration/reset-blocked/rollback",
            attemptCount: 1,
            maxRecover: 6,
            stage: "Integration · reset blocked",
            seatRole: "coder",
            failureReason: "Worktree has local edits",
            failedThreadId: CODER_THREAD,
            failedEnvironment: ENVIRONMENT_ID,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
            recoverMode: "reset_blocked",
            targetSha: COMMIT_SHA,
          },
        ),
      ],
    });
    await refresh();

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusBuild);
    expect(screen.container.querySelector("[data-steward-build-pane]")).not.toBeNull();
    expect(
      screen.container.querySelector('[data-steward-recover-choice="retry_reset"]'),
    ).not.toBeNull();

    const updatedReport: StewardReportViewPayload = {
      ...oldReport,
      cycle: 2,
      highlights: ["Updated delivery report after rework"],
    };
    setScene({
      run: makeRun("waiting", { version: 4, detail: "signoff/2" }),
      steps: [
        ...viewSteps("report", 1, oldReport, [CODER_THREAD, AUDITOR_THREAD]),
        resultStep("signoff/1", { choice: "request_rework", reason: "Polish mobile layout" }),
        agentStep("build/integration/implement/1", "completed", CODER_THREAD),
        ...viewSteps("build", 2, reworkBuild, [CODER_THREAD]),
        agentStep("build/integration/spec-audit/1", "completed", AUDITOR_THREAD),
        resultStep("report/assemble/2", { cycle: 2 }),
        ...viewSteps("report", 2, updatedReport, [CODER_THREAD, AUDITOR_THREAD]),
      ],
      questions: [
        question(
          "signoff/2",
          "signoff",
          "Updated sign-off",
          ["accept_pr", "request_rework", "cancel"],
          { cycle: 2, branch: updatedReport.branch, commitSha: COMMIT_SHA },
          [{ value: "request_rework", requireReason: true }],
        ),
      ],
    });
    await refresh();

    expect(statusPill(screen.container)).toBe(enCopy.stewardStatusReport);
    expect(screen.container.querySelector("[data-steward-report-pane]")).not.toBeNull();
    expect(textOf(screen.container.querySelector("[data-steward-report-pane]"))).toContain(
      "Updated delivery report after rework",
    );

    setScene({
      run: makeRun("waiting", { version: 4, detail: "recover/build/escalation-check/1" }),
      steps: [...viewSteps("build", 3, reworkBuild, [CODER_THREAD])],
      questions: [
        question(
          "recover/build/escalation-check/1",
          "recover",
          "Git diff scope inspection failed",
          ["retry_check", "reimplement", "abort"],
          {
            recoverStep: "recover/build/escalation-check/1",
            failedStepPath: "build/escalation-check/1",
            attemptCount: 1,
            maxRecover: 6,
            stage: "Git scope inspection",
            seatRole: "coder",
            failureReason: "Failed to read git diff numstat",
            failedThreadId: null,
            failedEnvironment: null,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
          },
        ),
      ],
    });
    await refresh();

    const retryCheckBtn = screen.container.querySelector(
      '[data-steward-recover-choice="retry_check"]',
    ) as HTMLButtonElement | null;
    const reimplementBtn = screen.container.querySelector(
      '[data-steward-recover-choice="reimplement"]',
    ) as HTMLButtonElement | null;
    expect(retryCheckBtn).not.toBeNull();
    expect(reimplementBtn).not.toBeNull();
    await userEvent.click(must(retryCheckBtn));
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/build/escalation-check/1",
      choice: "retry_check",
    });
    await userEvent.click(must(reimplementBtn));
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/build/escalation-check/1",
      choice: "reimplement",
    });
  });

  it("renders v5 7-state verification obligations with SHA binding and gates recover actions by FailureClass", async () => {
    using _env = resetTestEnv();
    await using _viewport = await desktop();

    const v5Build: StewardBuildViewPayload = {
      cycle: 1,
      fixRound: 0,
      worktreePath: `${PROJECT_ROOT}/.wt-v5`,
      branch: "chief-steward/v5-obligations",
      commitSha: COMMIT_SHA,
      workingTreeClean: true,
      hasCounterexamples: true,
      actualWriters: ["gpt-6.2-sol"],
      ceTestsPassedSha: null,
      runtimePassedSha: null,
      auditPassedSha: null,
      activeSliceId: "S1",
      failureClass: "ENVIRONMENT_FAILURE",
      steps: [
        {
          key: "implement",
          status: "completed",
          summary: "Implemented S1 changes",
          threadId: CODER_THREAD,
        },
        {
          key: "host_verify",
          status: "failed",
          summary: "Host worktree disappeared during verification",
          threadId: null,
        },
      ],
      obligations: [
        {
          obligationId: "OBL-PASS",
          source: "contract",
          safetyProtected: true,
          ownerSliceId: "S1",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "host_command",
          status: "passed",
          description: "Passed safety invariant",
          latestCommitSha: COMMIT_SHA,
          latestWorktreeClean: true,
        },
        {
          obligationId: "OBL-PEND",
          source: "contract",
          safetyProtected: false,
          ownerSliceId: "S1",
          earliestStage: "slice",
          mustReverifyAtIntegration: false,
          method: "reproducible_test",
          status: "pending",
          description: "Pending S1 check",
        },
        {
          obligationId: "OBL-DEF",
          source: "tla_ce",
          safetyProtected: true,
          ownerSliceId: "S3",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "reproducible_test",
          status: "deferred",
          description: "Deferred S3 counterexample",
        },
        {
          obligationId: "OBL-FAIL",
          source: "audit_counterexample",
          safetyProtected: true,
          ownerSliceId: "S1",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "reproducible_test",
          status: "failed_product",
          description: "Failed product check",
          latestCommitSha: COMMIT_SHA,
          latestWorktreeClean: true,
        },
        {
          obligationId: "OBL-MISS",
          source: "contract",
          safetyProtected: true,
          ownerSliceId: "S1",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "independent_audit",
          status: "missing_evidence",
          description: "Missing audit proof",
        },
        {
          obligationId: "OBL-ENV",
          source: "baseline_regression",
          safetyProtected: false,
          ownerSliceId: "S1",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "host_command",
          status: "env_unavailable",
          description: "Host preflight unavailable",
        },
        {
          obligationId: "OBL-STALE",
          source: "contract",
          safetyProtected: false,
          ownerSliceId: "S1",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "host_command",
          status: "stale",
          description: "Stale previous SHA evidence",
          latestCommitSha: "deadbeef1234567890abcdef1234567890abcdef",
          latestWorktreeClean: false,
        },
      ],
    };

    setScene({
      run: makeRun("waiting", { version: 5, detail: "recover/preflight/workspace/1" }),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
        ...viewSteps("build", 1, v5Build, [CODER_THREAD]),
      ],
      questions: [
        question(
          "recover/preflight/workspace/1",
          "recover",
          "Workspace preflight failed",
          ["retry_preflight", "switch_model", "reimplement", "retry_same", "abort"],
          {
            recoverStep: "recover/preflight/workspace/1",
            failedStepPath: "preflight/workspace/1",
            attemptCount: 1,
            maxRecover: 6,
            stage: "preflight",
            seatRole: "coder",
            failureReason: "Project path is not a Git repository",
            failureClass: "ENVIRONMENT_FAILURE",
            failedThreadId: null,
            failedEnvironment: null,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
          },
        ),
      ],
    });

    const router = { navigate: vi.fn() } as unknown as ShellRouter;
    await using screen = await render(shellElement(router));
    const refresh = () => screen.rerender(shellElement(router));

    openDiscussionShell({ mode: "steward", environmentId: ENVIRONMENT_ID, runId: STEWARD_RUN_ID });
    await shellShows(enCopy.stewardTitle);

    expect(
      screen.container.querySelector('[data-steward-build-failure-code="ENVIRONMENT_FAILURE"]'),
    ).not.toBeNull();
    const obligationsRoot = must(
      screen.container.querySelector("[data-steward-build-obligations]"),
    );
    for (const status of [
      "passed",
      "pending",
      "deferred",
      "failed_product",
      "missing_evidence",
      "env_unavailable",
      "stale",
    ] as const) {
      expect(
        obligationsRoot.querySelector(`[data-obligation-status="${status}"]`),
        `missing obligation status ${status}`,
      ).not.toBeNull();
    }
    expect(
      textOf(obligationsRoot.querySelector(`[data-obligation-sha="${COMMIT_SHA}"]`)),
    ).toContain(COMMIT_SHA.slice(0, 8));

    expect(
      screen.container.querySelector('[data-steward-failure-class-badge="ENVIRONMENT_FAILURE"]'),
    ).not.toBeNull();
    expect(
      screen.container.querySelector('[data-steward-recover-choice="switch_model"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-steward-recover-choice="reimplement"]'),
    ).toBeNull();
    expect(screen.container.querySelector('[data-steward-recover-choice="retry_same"]')).toBeNull();

    const retryPreflightBtn = must(
      screen.container.querySelector<HTMLButtonElement>(
        '[data-steward-recover-choice="retry_preflight"]',
      ),
    );
    const abortBtn = must(
      screen.container.querySelector<HTMLButtonElement>('[data-steward-recover-choice="abort"]'),
    );
    await userEvent.click(retryPreflightBtn);
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/preflight/workspace/1",
      choice: "retry_preflight",
    });
    await userEvent.click(abortBtn);
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/preflight/workspace/1",
      choice: "abort",
    });

    setScene({
      run: makeRun("waiting", { version: 5, detail: "recover/build/evidence/1" }),
      steps: [
        resultStep("run/init", { reviewerIds: ["arch-a", "arch-b"] }),
        ...viewSteps("build", 2, { ...v5Build, failureClass: "MISSING_OR_INVALID_EVIDENCE" }, [
          CODER_THREAD,
        ]),
      ],
      questions: [
        question(
          "recover/build/evidence/1",
          "recover",
          "Audit omitted required proof for 3 obligations",
          ["retry_evidence_verify", "switch_model", "reimplement", "retry_same", "abort"],
          {
            recoverStep: "recover/build/evidence/1",
            failedStepPath: "build/slice/S1/spec-audit/1",
            attemptCount: 1,
            maxRecover: 6,
            stage: "Evidence verification",
            seatRole: "auditor",
            failureReason: "Missing read-only proof for 3 safety obligations",
            failureClass: "MISSING_OR_INVALID_EVIDENCE",
            failedThreadId: AUDITOR_THREAD,
            failedEnvironment: null,
            currentModel: null,
            forbidModelKeys: [],
            canSkip: false,
            canRollback: false,
          },
        ),
      ],
    });
    await refresh();

    expect(
      screen.container.querySelector(
        '[data-steward-failure-class-badge="MISSING_OR_INVALID_EVIDENCE"]',
      ),
    ).not.toBeNull();
    expect(
      screen.container.querySelector('[data-steward-recover-choice="switch_model"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-steward-recover-choice="reimplement"]'),
    ).toBeNull();
    expect(screen.container.querySelector('[data-steward-recover-choice="retry_same"]')).toBeNull();

    const retryEvidenceBtn = must(
      screen.container.querySelector<HTMLButtonElement>(
        '[data-steward-recover-choice="retry_evidence_verify"]',
      ),
    );
    await userEvent.click(retryEvidenceBtn);
    expect(inputsOf("answer").at(-1)).toEqual({
      runId: STEWARD_RUN_ID,
      name: "recover/build/evidence/1",
      choice: "retry_evidence_verify",
    });
  });
});
