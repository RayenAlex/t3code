import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";
import "~/index.css";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";

import {
  ENVIRONMENT_ID,
  answerRpc,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import en from "../copy/en.json";
import {
  EMPTY_MODULE_CONFIG,
  loadProjectJarRunnerConfigs,
  saveProjectJarRunnerConfigs,
  type RunnerModuleConfig,
} from "./jarRunnerModules";
import { RightRailJarRunnerCard, type RunnerModuleView } from "./RightRailJarRunnerCard";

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

const SINGLE_MODULE: ReadonlyArray<RunnerModuleView> = [
  {
    module: { kind: "jar", id: "", name: "zjfricp", relativeDir: "", debugPort: null },
    run: null,
    config: EMPTY_MODULE_CONFIG,
    availableProfiles: ["dev", "local2"],
  },
];

const MULTI_MODULES: ReadonlyArray<RunnerModuleView> = [
  {
    module: { kind: "jar", id: "gznqi", name: "gznqi", relativeDir: "gznqi", debugPort: 50055 },
    run: { command: "mvn-op", terminalId: "term-1", running: true },
    config: { profile: "local2", serverPort: "9021", debugPort: "50058", proxyTarget: "" },
    availableProfiles: ["dev", "local", "local2", "prod"],
  },
  {
    module: {
      kind: "jar",
      id: "gznqi-websocket",
      name: "gznqi-websocket",
      relativeDir: "gznqi-websocket",
      debugPort: 50056,
    },
    run: { command: "jar", terminalId: "term-2", running: false },
    config: EMPTY_MODULE_CONFIG,
    availableProfiles: ["dev", "local"],
  },
  {
    module: { kind: "jar", id: "sms", name: "sms", relativeDir: "sms", debugPort: 50057 },
    run: null,
    config: EMPTY_MODULE_CONFIG,
    availableProfiles: ["local", "prod"],
  },
];

const WEB_PROJECT = {
  kind: "npm",
  id: "npm:web",
  name: "web",
  relativeDir: "web",
  scripts: ["dev", "build:prod", "build:stage"],
} as const;

it("keeps a single JAR on one row, with native launch and packaging behind More", async () => {
  const onRun = vi.fn();
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={SINGLE_MODULE}
      error={null}
      onRun={onRun}
      onRunNpm={vi.fn()}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={vi.fn()}
    />,
  );

  const card = screen.getByRole("region", { name: "JAR runner" });
  const run = card.getByRole("button", { name: "Run", exact: true });
  const more = card.getByRole("button", { name: "More actions" });
  const native = card.getByRole("button", { name: "JAR run", exact: true });
  const configure = card.getByRole("button", { name: "Configure profile and ports" });

  await expect.element(configure).toHaveAttribute("aria-expanded", "false");
  await expect.element(more).toHaveAttribute("aria-expanded", "false");
  await expect.element(native).not.toBeInTheDocument();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(44);

  await run.click();
  await more.click();
  await native.click();
  await card.getByRole("button", { name: "Package" }).click();
  expect(onRun).toHaveBeenNthCalledWith(1, SINGLE_MODULE[0]!.module, "mvn-op");
  expect(onRun).toHaveBeenNthCalledWith(2, SINGLE_MODULE[0]!.module, "jar");
  expect(onRun).toHaveBeenNthCalledWith(3, SINGLE_MODULE[0]!.module, "mvn-p");

  await configure.click();
  await expect.element(native).not.toBeInTheDocument();
  await expect.element(card.getByLabelText("Profile")).toBeVisible();
  await more.click();
  await expect.element(card.getByLabelText("Profile")).not.toBeInTheDocument();
  await more.click();
  await expect.element(run).toBeVisible();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(44);
});

it("lists multiple modules with independent controls, custom config chips, and batch actions", async () => {
  const onRun = vi.fn();
  const onRunAll = vi.fn();
  const onOpenTerminal = vi.fn();
  const onStop = vi.fn();
  const onStopAll = vi.fn();

  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={MULTI_MODULES}
      error="sms failed"
      onRun={onRun}
      onRunNpm={vi.fn()}
      onRunAll={onRunAll}
      onOpenTerminal={onOpenTerminal}
      onStop={onStop}
      onStopAll={onStopAll}
      onChangeConfig={vi.fn()}
      onHide={vi.fn()}
    />,
  );

  await expect.element(screen.getByText("1/3", { exact: true })).toBeVisible();
  const expand = screen.getByRole("button", { name: "Expand JAR runner" });
  const gznqiRun = screen.getByRole("button", { name: "gznqi Run", exact: true });
  await expect.element(expand).toHaveAttribute("aria-expanded", "false");
  await expect.element(expand).toHaveAccessibleDescription("1/3 running");
  await expect.element(gznqiRun).not.toBeInTheDocument();
  await expect.element(screen.getByText("sms failed")).toBeVisible();

  await screen.getByRole("button", { name: "Start all (mvn-op, unique debug ports)" }).click();
  await screen.getByRole("button", { name: "Native start all (java-op -jar)" }).click();
  await screen.getByRole("button", { name: "Stop all running modules (Ctrl+C)" }).click();
  expect(onRunAll).toHaveBeenNthCalledWith(1, "mvn-op");
  expect(onRunAll).toHaveBeenNthCalledWith(2, "jar");
  expect(onStopAll).toHaveBeenCalledTimes(1);
  await expect.element(expand).toHaveAttribute("aria-expanded", "false");

  await expand.click();
  await expect.element(gznqiRun).toBeVisible();
  await expect.element(screen.getByText("local2:9021", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "More actions for sms" }).click();
  await screen.getByRole("button", { name: "sms JAR run" }).click();
  expect(onRun).toHaveBeenCalledWith(MULTI_MODULES[2]!.module, "jar");

  await screen.getByRole("button", { name: "Stop gznqi (Ctrl+C)" }).click();
  expect(onStop).toHaveBeenCalledWith("gznqi", "term-1");

  await screen.getByRole("button", { name: "Open gznqi-websocket terminal" }).click();
  expect(onOpenTerminal).toHaveBeenCalledWith("term-2");

  await screen.getByRole("button", { name: "Collapse JAR runner" }).click();
  await expand.click();
  await expect.element(screen.getByRole("button", { name: "sms JAR run" })).not.toBeInTheDocument();
});

it("edits module profile and ports inline and previews the resulting mvn-op command", async () => {
  function StatefulHarness() {
    const [config, setConfig] = useState<RunnerModuleConfig>(EMPTY_MODULE_CONFIG);
    return (
      <RightRailJarRunnerCard
        canRun
        busyKey={null}
        modules={[
          {
            module: {
              kind: "jar",
              id: "gznqi",
              name: "gznqi",
              relativeDir: "gznqi",
              debugPort: 50055,
            },
            run: null,
            config,
            availableProfiles: ["dev", "local2"],
          },
          {
            module: { kind: "jar", id: "sms", name: "sms", relativeDir: "sms", debugPort: 50056 },
            run: null,
            config: EMPTY_MODULE_CONFIG,
            availableProfiles: ["local"],
          },
        ]}
        error={null}
        onRun={vi.fn()}
        onRunNpm={vi.fn()}
        onRunAll={vi.fn()}
        onOpenTerminal={vi.fn()}
        onStop={vi.fn()}
        onStopAll={vi.fn()}
        onChangeConfig={(_moduleId, next) => setConfig(next)}
        onHide={vi.fn()}
      />
    );
  }

  await using screen = await render(<StatefulHarness />);

  await screen.getByRole("button", { name: "Expand JAR runner" }).click();
  await screen.getByRole("button", { name: "Configure gznqi profile and ports" }).click();
  await screen.getByRole("button", { name: "local2" }).click();
  await screen.getByLabelText("Server port").fill("9021");
  await screen.getByLabelText("Debug port").fill("50058");

  await expect
    .element(
      screen.getByText(
        "mvn-op --debug-port=50058 --server.port=9021 --spring.profiles.active=local2",
      ),
    )
    .toBeVisible();

  await screen.getByLabelText("Server port").fill("65536");
  await expect
    .element(screen.getByRole("button", { name: "gznqi Run", exact: true }))
    .toBeDisabled();
  await screen.getByRole("button", { name: "Reset defaults" }).click();
  await expect.element(screen.getByText("mvn-op --debug-port=50055")).toBeVisible();
});

it("runs npm dev and build scripts for a lone front-end project", async () => {
  const onRun = vi.fn();
  const onRunNpm = vi.fn();
  const onStop = vi.fn();
  const onOpenTerminal = vi.fn();

  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[
        {
          module: WEB_PROJECT,
          run: { command: "npm:dev", terminalId: "term-1", running: true },
          config: EMPTY_MODULE_CONFIG,
          availableProfiles: [],
        },
      ]}
      error={null}
      onRun={onRun}
      onRunNpm={onRunNpm}
      onRunAll={vi.fn()}
      onOpenTerminal={onOpenTerminal}
      onStop={onStop}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={vi.fn()}
    />,
  );

  const card = screen.getByRole("region", { name: "Quick run" });
  const builds = card.getByRole("button", { name: "Build scripts" });
  await expect.element(card).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Run" })).not.toBeInTheDocument();
  await expect.element(builds).toHaveAttribute("aria-expanded", "false");
  await expect.element(card.getByRole("button", { name: "build:prod" })).not.toBeInTheDocument();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(44);

  await screen.getByRole("button", { name: "dev" }).click();
  await builds.click();
  await screen.getByRole("button", { name: "build:prod" }).click();
  await screen.getByRole("button", { name: "build:stage" }).click();
  expect(onRunNpm).toHaveBeenNthCalledWith(1, WEB_PROJECT, "dev");
  expect(onRunNpm).toHaveBeenNthCalledWith(2, WEB_PROJECT, "build:prod");
  expect(onRunNpm).toHaveBeenNthCalledWith(3, WEB_PROJECT, "build:stage");
  expect(onRun).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Stop running process (Ctrl+C)" }).click();
  expect(onStop).toHaveBeenCalledWith("npm:web", "term-1");
  await screen.getByRole("button", { name: "Open runner terminal" }).click();
  expect(onOpenTerminal).toHaveBeenCalledWith("term-1");

  await builds.click();
  await expect.element(screen.getByRole("button", { name: "dev" })).toBeVisible();
});

it("edits the npm proxy target inline and previews the dev command that carries it", async () => {
  function StatefulHarness() {
    const [config, setConfig] = useState<RunnerModuleConfig>(EMPTY_MODULE_CONFIG);
    return (
      <RightRailJarRunnerCard
        canRun
        busyKey={null}
        modules={[{ module: WEB_PROJECT, run: null, config, availableProfiles: [] }]}
        error={null}
        onRun={vi.fn()}
        onRunNpm={vi.fn()}
        onRunAll={vi.fn()}
        onOpenTerminal={vi.fn()}
        onStop={vi.fn()}
        onStopAll={vi.fn()}
        onChangeConfig={(_moduleId, next) => setConfig(next)}
        onHide={vi.fn()}
      />
    );
  }

  await using screen = await render(<StatefulHarness />);
  const proxyInput = screen.getByLabelText("Backend URL / port (PROXY_TARGET)");

  await screen.getByRole("button", { name: "Configure backend target" }).click();
  await expect.element(screen.getByText("npm run dev")).toBeVisible();

  await proxyInput.fill("9021");
  await expect
    .element(screen.getByText('PROXY_TARGET="http://localhost:9021" npm run dev'))
    .toBeVisible();
  await expect.element(screen.getByText(":9021")).toBeVisible();

  await proxyInput.fill("192.168.1.50:9021");
  await expect
    .element(screen.getByText('PROXY_TARGET="http://192.168.1.50:9021" npm run dev'))
    .toBeVisible();
  await expect.element(screen.getByText("192.168.1.50:9021")).toBeVisible();

  await proxyInput.fill("http://10.0.0.1:9021");
  await expect
    .element(screen.getByText('PROXY_TARGET="http://10.0.0.1:9021" npm run dev'))
    .toBeVisible();
  await expect.element(screen.getByText("10.0.0.1:9021")).toBeVisible();

  await proxyInput.fill("http://10.0.0.1:9021; npm run build");
  await expect.element(screen.getByText("Enter a port, host:port, or http(s) URL")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "dev" })).toBeDisabled();

  await screen.getByRole("button", { name: "Reset defaults" }).click();
  await expect.element(screen.getByText("npm run dev")).toBeVisible();

  await proxyInput.fill("invalid target");
  await screen.getByRole("button", { name: "Build scripts" }).click();
  await expect.element(proxyInput).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "build:prod" })).toBeEnabled();
});

it("lists an npm project beside JAR modules with its own controls and backend port picks", async () => {
  const onRunAll = vi.fn();
  const onRunNpm = vi.fn();
  const onStop = vi.fn();
  const onChangeConfig = vi.fn();

  function StatefulHarness() {
    const jar = MULTI_MODULES[0]!;
    const [jarConfig, setJarConfig] = useState(jar.config);
    return (
      <RightRailJarRunnerCard
        canRun
        busyKey={null}
        modules={[
          { ...jar, config: jarConfig },
          {
            module: WEB_PROJECT,
            run: { command: "npm:dev", terminalId: "term-3", running: true },
            config: { ...EMPTY_MODULE_CONFIG, proxyTarget: "http://10.0.0.1:9021" },
            availableProfiles: [],
          },
        ]}
        error={null}
        onRun={vi.fn()}
        onRunNpm={onRunNpm}
        onRunAll={onRunAll}
        onOpenTerminal={vi.fn()}
        onStop={onStop}
        onStopAll={vi.fn()}
        onChangeConfig={(moduleId, next) => {
          if (moduleId === jar.module.id) setJarConfig(next);
          onChangeConfig(moduleId, next);
        }}
        onHide={vi.fn()}
      />
    );
  }

  const container = document.createElement("div");
  container.style.width = "260px";
  await using screen = await render(<StatefulHarness />, { container });

  const card = screen.getByRole("region", { name: "Quick run" });
  await expect.element(screen.getByText("2/2", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Configure web backend target" }))
    .not.toBeInTheDocument();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(36);

  await screen.getByText("Quick run", { exact: true }).click();
  await expect
    .element(screen.getByRole("button", { name: "Collapse quick run" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("10.0.0.1:9021")).toBeVisible();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(122);
  await expect
    .element(screen.getByRole("button", { name: "Start all (mvn-op, unique debug ports)" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Configure gznqi profile and ports" }).click();
  const serverPort = screen.getByLabelText("Server port");
  await serverPort.fill("9032");
  await screen.getByRole("button", { name: "Configure web backend target" }).click();
  await expect.element(serverPort).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "gznqi :9032" }).click();
  expect(onChangeConfig).toHaveBeenCalledWith("npm:web", {
    ...EMPTY_MODULE_CONFIG,
    proxyTarget: "9032",
  });

  await screen.getByRole("button", { name: "Build scripts for web" }).click();
  await expect
    .element(screen.getByLabelText("Backend URL / port (PROXY_TARGET)"))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "web npm run build:stage" }).click();
  expect(onRunNpm).toHaveBeenCalledWith(WEB_PROJECT, "build:stage");
  expect(onRunAll).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Stop web (Ctrl+C)" }).click();
  expect(onStop).toHaveBeenCalledWith("npm:web", "term-3");
});

it("offers builds on demand without proxy settings for an npm project without dev", async () => {
  const onRunNpm = vi.fn();
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[
        {
          module: { ...WEB_PROJECT, scripts: ["build"] },
          run: null,
          config: EMPTY_MODULE_CONFIG,
          availableProfiles: [],
        },
      ]}
      error={null}
      onRun={vi.fn()}
      onRunNpm={onRunNpm}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={vi.fn()}
    />,
  );

  await expect
    .element(screen.getByRole("button", { name: "Configure backend target" }))
    .not.toBeInTheDocument();
  const build = screen.getByRole("button", { name: "build", exact: true });
  await expect.element(build).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Build scripts" }).click();
  await build.click();
  expect(onRunNpm).toHaveBeenCalledWith({ ...WEB_PROJECT, scripts: ["build"] }, "build");
});

it("stores npm proxy targets next to JAR module settings", () => {
  const projectKey = "jar-runner-card-test:storage";
  const configs = {
    gznqi: { ...EMPTY_MODULE_CONFIG, profile: "local2" },
    "npm:web": { ...EMPTY_MODULE_CONFIG, proxyTarget: "http://10.0.0.1:9021" },
  };
  try {
    saveProjectJarRunnerConfigs(projectKey, configs);
    expect(loadProjectJarRunnerConfigs(projectKey)).toEqual(configs);
  } finally {
    globalThis.localStorage.removeItem("t3code:jar-runner-config:v1");
  }
});

it("renders nothing when no modules are detected", async () => {
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[]}
      error={null}
      onRun={vi.fn()}
      onRunNpm={vi.fn()}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={vi.fn()}
    />,
  );

  await expect.element(screen.getByRole("region", { name: "JAR runner" })).not.toBeInTheDocument();
});

it("loads project JAR runner configs once after workspaceRoot resolves instead of thrashing localStorage on every render", async () => {
  await page.viewport(1600, 960);
  const thread = threadWithHistory("jar-runner-slot-storage", 1);
  const projectKey = `${ENVIRONMENT_ID}:/workspace/render`;
  saveProjectJarRunnerConfigs(projectKey, {
    "": { ...EMPTY_MODULE_CONFIG, profile: "local2", serverPort: "9021" },
  });
  using _cleanupStorage = {
    [Symbol.dispose]: () => globalThis.localStorage.removeItem("t3code:jar-runner-config:v1"),
  };

  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00Z",
  });
  using _searchEntries = answerRpc(
    WS_METHODS.projectsSearchEntries,
    (input: { readonly query: string }) =>
      Effect.succeed(
        input.query === "pom.xml"
          ? { entries: [{ path: "pom.xml", kind: "file" as const }], truncated: false }
          : { entries: [], truncated: false },
      ),
  );

  const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
  using _restoreSpy = { [Symbol.dispose]: () => getItemSpy.mockRestore() };

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByRole("region", { name: "JAR runner" })).toBeVisible();
  await expect.element(page.getByText("local2:9021", { exact: true })).toBeVisible();

  const readsForJarKey = () =>
    getItemSpy.mock.calls.filter(([key]) => key === "t3code:jar-runner-config:v1").length;
  expect(readsForJarKey()).toBe(1);

  getItemSpy.mockClear();
  const baseRun = thread.runs[0]!;
  for (let i = 1; i <= 5; i++) {
    await act(() =>
      emitThreadEvent(thread.id, {
        type: "run.updated",
        payload: { ...baseRun, status: i % 2 === 0 ? "completed" : "running" },
      }),
    );
  }
  await expect.element(page.getByText("local2:9021", { exact: true })).toBeVisible();
  expect(readsForJarKey()).toBe(0);
});

it("hides a lone build-only row without opening its scripts or adding a header", async () => {
  const onHide = vi.fn();
  const onRunNpm = vi.fn();
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[
        {
          module: { ...WEB_PROJECT, scripts: ["build"] },
          run: null,
          config: EMPTY_MODULE_CONFIG,
          availableProfiles: [],
        },
      ]}
      error={null}
      onRun={vi.fn()}
      onRunNpm={onRunNpm}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
  );

  const card = screen.getByRole("region", { name: "Quick run" });
  const hide = card.getByRole("button", { name: en.runnerHide });
  expect(card.element().querySelector("header")).toBeNull();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(44);

  await userEvent.hover(hide.element());
  const tooltip = page.getByText(en.runnerHideTooltip, { exact: true });
  await expect.element(tooltip).toBeVisible();
  expect(tooltip.element().closest('[data-slot="tooltip-popup"]')).not.toBeNull();
  await hide.click();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(onRunNpm).not.toHaveBeenCalled();
  await expect
    .element(card.getByRole("button", { name: "Build scripts" }))
    .toHaveAttribute("aria-expanded", "false");
});

it("hides a running single module from its row without touching the run", async () => {
  const onHide = vi.fn();
  const onRunNpm = vi.fn();
  const onStop = vi.fn();
  const onOpenTerminal = vi.fn();
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[
        {
          module: WEB_PROJECT,
          run: { command: "npm:dev", terminalId: "term-1", running: true },
          config: EMPTY_MODULE_CONFIG,
          availableProfiles: [],
        },
      ]}
      error={null}
      onRun={vi.fn()}
      onRunNpm={onRunNpm}
      onRunAll={vi.fn()}
      onOpenTerminal={onOpenTerminal}
      onStop={onStop}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
  );

  const card = screen.getByRole("region", { name: "Quick run" });
  expect(card.element().querySelector("header")).toBeNull();
  expect(card.element().getBoundingClientRect().height).toBeLessThanOrEqual(44);
  await card.getByRole("button", { name: en.runnerHide }).click();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(onRunNpm).not.toHaveBeenCalled();
  expect(onStop).not.toHaveBeenCalled();
  expect(onOpenTerminal).not.toHaveBeenCalled();
  await expect.element(card.getByRole("button", { name: "Open runner terminal" })).toBeVisible();
});

it("hides from the keyboard as well as the pointer", async () => {
  const onHide = vi.fn();
  await using _screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={SINGLE_MODULE}
      error={null}
      onRun={vi.fn()}
      onRunNpm={vi.fn()}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
  );
  const hide = page.getByRole("region", { name: "JAR runner" }).getByRole("button", {
    name: en.runnerHide,
  });
  hide.element().focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard(" ");
  expect(onHide).toHaveBeenCalledTimes(2);
});

it("hides a collapsed module list from its header without expanding or running anything", async () => {
  const onHide = vi.fn();
  const onRun = vi.fn();
  const onRunAll = vi.fn();
  const onStopAll = vi.fn();
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={MULTI_MODULES}
      error={null}
      onRun={onRun}
      onRunNpm={vi.fn()}
      onRunAll={onRunAll}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={onStopAll}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
  );

  const card = screen.getByRole("region", { name: "JAR runner" });
  const hide = card.getByRole("button", { name: en.runnerHide });
  expect(hide.element().closest("header")).not.toBeNull();
  await hide.click();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(onRun).not.toHaveBeenCalled();
  expect(onRunAll).not.toHaveBeenCalled();
  expect(onStopAll).not.toHaveBeenCalled();
  await expect
    .element(card.getByRole("button", { name: "Expand JAR runner" }))
    .toHaveAttribute("aria-expanded", "false");
});

it("hides an expanded module list from the one header button, leaving it expanded and idle", async () => {
  const onHide = vi.fn();
  const onRun = vi.fn();
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={MULTI_MODULES}
      error={null}
      onRun={onRun}
      onRunNpm={vi.fn()}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={vi.fn()}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
  );

  const card = screen.getByRole("region", { name: "JAR runner" });
  await card.getByRole("button", { name: "Expand JAR runner" }).click();
  const hide = card.getByRole("button", { name: en.runnerHide });
  expect(card.element().querySelectorAll(`button[aria-label="${en.runnerHide}"]`)).toHaveLength(1);
  await hide.click();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(onRun).not.toHaveBeenCalled();
  await expect
    .element(card.getByRole("button", { name: "Collapse JAR runner" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(card.getByRole("button", { name: "gznqi Run", exact: true })).toBeVisible();
});

async function expectControlsInside(
  container: HTMLElement,
  card: Locator,
  names: ReadonlyArray<string>,
) {
  const rail = container.getBoundingClientRect();
  for (const name of names) {
    const control = card.getByRole("button", { name, exact: true });
    await expect.element(control).toBeVisible();
    const bounds = control.element().getBoundingClientRect();
    expect(bounds.left, `${name} starts inside the rail`).toBeGreaterThanOrEqual(rail.left - 0.5);
    expect(bounds.right, `${name} ends inside the rail`).toBeLessThanOrEqual(rail.right + 0.5);
  }
}

it.each([180, 220])("keeps a running single-module row inside a %ipx rail", async (railWidth) => {
  const onHide = vi.fn();
  const onRunNpm = vi.fn();
  const onStop = vi.fn();
  const onOpenTerminal = vi.fn();
  const container = document.createElement("div");
  container.style.width = `${railWidth}px`;
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[
        {
          module: WEB_PROJECT,
          run: { command: "npm:dev", terminalId: "term-1", running: true },
          config: EMPTY_MODULE_CONFIG,
          availableProfiles: [],
        },
      ]}
      error={null}
      onRun={vi.fn()}
      onRunNpm={onRunNpm}
      onRunAll={vi.fn()}
      onOpenTerminal={onOpenTerminal}
      onStop={onStop}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
    { container },
  );
  const card = screen.getByRole("region", { name: "Quick run" });
  await expectControlsInside(container, card, [
    "dev",
    en.npmConfigure,
    en.jarStopRun,
    en.jarOpenTerminal,
    en.runnerBuildScripts,
    en.runnerHide,
  ]);

  await card.getByRole("button", { name: en.runnerHide }).click();
  await card.getByRole("button", { name: en.jarStopRun }).click();
  await card.getByRole("button", { name: en.jarOpenTerminal }).click();
  await card.getByRole("button", { name: "dev", exact: true }).click();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(onStop).toHaveBeenCalledWith("npm:web", "term-1");
  expect(onOpenTerminal).toHaveBeenCalledWith("term-1");
  expect(onRunNpm).toHaveBeenCalledWith(WEB_PROJECT, "dev");
});

it.each([180, 220])("keeps a running build-only row inside a %ipx rail", async (railWidth) => {
  const buildOnly = { ...WEB_PROJECT, scripts: ["build"] };
  const onHide = vi.fn();
  const onRunNpm = vi.fn();
  const onStop = vi.fn();
  const container = document.createElement("div");
  container.style.width = `${railWidth}px`;
  await using screen = await render(
    <RightRailJarRunnerCard
      canRun
      busyKey={null}
      modules={[
        {
          module: buildOnly,
          run: { command: "npm:build", terminalId: "term-2", running: true },
          config: EMPTY_MODULE_CONFIG,
          availableProfiles: [],
        },
      ]}
      error={null}
      onRun={vi.fn()}
      onRunNpm={onRunNpm}
      onRunAll={vi.fn()}
      onOpenTerminal={vi.fn()}
      onStop={onStop}
      onStopAll={vi.fn()}
      onChangeConfig={vi.fn()}
      onHide={onHide}
    />,
    { container },
  );
  const card = screen.getByRole("region", { name: "Quick run" });
  await expectControlsInside(container, card, [
    en.runnerBuildScripts,
    en.jarStopRun,
    en.jarOpenTerminal,
    en.runnerHide,
  ]);

  await card.getByRole("button", { name: en.runnerHide }).click();
  await card.getByRole("button", { name: en.jarStopRun }).click();
  await card.getByRole("button", { name: en.runnerBuildScripts }).click();
  await card.getByRole("button", { name: "build", exact: true }).click();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(onStop).toHaveBeenCalledWith("npm:web", "term-2");
  expect(onRunNpm).toHaveBeenCalledWith(buildOnly, "build");
});
