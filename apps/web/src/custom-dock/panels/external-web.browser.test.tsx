import { createMemoryHistory } from "@tanstack/react-router";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  WS_METHODS,
  type AgyMonitorStatus,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { environmentSession } from "~/state/session";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import fixtureUrl from "../../../test/fixtures/external-panel.html?url";
import { render } from "../../../test/render";
import { externalPanelDocument } from "../host/externalUrl";
import { DockRuntime, dockPreferences } from "../host/panelContext";
import { AGY_MONITOR_PANEL_ID, ExternalPanelFrame } from "./external-web";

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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return { [Symbol.dispose]: () => style.remove() };
}

function resetDockState(): Disposable {
  const dock = dockPreferences.getState();
  const prevOpen = dock.drawerOpen;
  const prevPanel = dock.activePanelId;
  const prevPanels = dock.externalPanels;
  const prevPort = dock.agyMonitorPort;
  const prevPath = dock.agyMonitorPath;
  dock.setDrawerOpen(false);
  dock.setActivePanelId(null);
  dock.setAgyMonitorConfig({ port: 8787, path: "" });
  for (const panel of prevPanels) dock.removeExternalPanel(panel.id);
  return {
    [Symbol.dispose]: () => {
      const state = dockPreferences.getState();
      for (const panel of state.externalPanels) state.removeExternalPanel(panel.id);
      for (const panel of prevPanels) state.upsertExternalPanel(panel);
      state.setAgyMonitorConfig({ port: prevPort, path: prevPath });
      state.setActivePanelId(prevPanel);
      state.setDrawerOpen(prevOpen);
    },
  };
}

it("quick-starts AGY-Monitor from External Web, opens its tab, and stops it inline", async () => {
  using _style = installStyles();
  using _dock = resetDockState();
  await page.viewport(1400, 900);

  let currentState: AgyMonitorStatus = {
    status: "stopped",
    managed: false,
    port: 8787,
    discoveredPath: "/Volumes/MAC/Project/ts/AGY-Monitor/sidecars/panel/standalone.mjs",
    pid: null,
    errorReason: null,
  };
  const starts: Array<{ readonly port?: number; readonly standalonePath?: string }> = [];
  const stops: Array<{ readonly port?: number }> = [];

  using _status = answerRpc(WS_METHODS.serverGetAgyMonitorStatus, (input: { port?: number }) =>
    Effect.succeed({ ...currentState, port: input.port ?? currentState.port }),
  );
  using _start = answerRpc(
    WS_METHODS.serverStartAgyMonitor,
    (input: { readonly port?: number; readonly standalonePath?: string }) => {
      starts.push(input);
      currentState = {
        status: "running",
        managed: true,
        port: input.port ?? 8787,
        discoveredPath:
          input.standalonePath ??
          "/Volumes/MAC/Project/ts/AGY-Monitor/sidecars/panel/standalone.mjs",
        pid: 4242,
        errorReason: null,
      };
      return Effect.succeed(currentState);
    },
  );
  using _stop = answerRpc(WS_METHODS.serverStopAgyMonitor, (input: { readonly port?: number }) => {
    stops.push(input);
    currentState = {
      status: "stopped",
      managed: false,
      port: input.port ?? 8787,
      discoveredPath: currentState.discoveredPath,
      pid: null,
      errorReason: null,
    };
    return Effect.succeed(currentState);
  });

  const sample = threadWithHistory("external-web-agy", 1);
  using _environment = installFakeEnvironment([sample]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await screen.getByRole("button", { name: "Open Custom Dock" }).click();
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  await drawer.getByRole("tab", { name: "External Web" }).click();

  await expect.element(drawer.getByText("Stopped", { exact: true })).toBeVisible();
  const quickStart = drawer.getByRole("button", { name: "Start & open" });
  await expect.element(quickStart).toBeEnabled();
  await quickStart.click();

  expect(starts).toEqual([{ port: 8787 }]);
  expect(dockPreferences.getState().activePanelId).toBe(AGY_MONITOR_PANEL_ID);
  expect(
    dockPreferences.getState().externalPanels.find((panel) => panel.id === AGY_MONITOR_PANEL_ID),
  ).toBeDefined();

  const expectedOrigin =
    window.location.hostname === "localhost" ? "http://localhost:8787/" : "http://127.0.0.1:8787/";
  const openExternal = drawer.getByRole("link", { name: "Open AGY-Monitor" });
  await expect.element(openExternal).toBeVisible();
  await expect.element(openExternal).toHaveAttribute("href", expectedOrigin);
  const openOutside = drawer.getByRole("link", { name: "Open in browser" });
  await expect.element(openOutside).toHaveAttribute("href", expectedOrigin);
  expect(document.querySelector('iframe[src*="/api/agy-monitor/"]')).toBeNull();
  expect(document.querySelector('a[href*="/api/agy-monitor/"]')).toBeNull();
  const inlineStop = drawer.getByRole("button", { name: "Stop" }).first();
  await expect.element(inlineStop).toBeVisible();
  await inlineStop.click();

  expect(stops).toEqual([{ port: 8787 }]);
  await expect
    .element(drawer.getByText("AGY-Monitor is not running on :8787.", { exact: true }))
    .toBeVisible();
  const inlineStart = drawer.getByRole("button", { name: "Start" }).last();
  await inlineStart.click();
  expect(starts).toHaveLength(2);
  await expect.element(drawer.getByRole("link", { name: "Open AGY-Monitor" })).toBeVisible();
});

it("retains the external origin inside a frame restricted by CSP", async () => {
  using _style = installStyles();
  using _dock = resetDockState();
  await page.viewport(1400, 900);

  const dock = dockPreferences.getState();
  dock.upsertExternalPanel({
    id: "external-metrics",
    title: "External Metrics",
    url: "https://example.invalid/dashboard",
  });
  dock.setActivePanelId("external-metrics");
  dock.setDrawerOpen(true);

  const sample = threadWithHistory("external-web-sandbox", 1);
  using _environment = installFakeEnvironment([sample]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sample.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  const frame = drawer.getByTitle("External Metrics");
  await expect.element(frame).toBeVisible();
  await expect
    .poll(() => {
      const wrapper = frame.element();
      if (!(wrapper instanceof HTMLIFrameElement)) return null;
      const content = wrapper.contentDocument;
      return {
        sandbox: content?.querySelector("iframe")?.getAttribute("sandbox"),
        policy: content?.querySelector("meta[http-equiv]")?.getAttribute("content"),
      };
    })
    .toEqual({
      sandbox: "allow-scripts allow-same-origin allow-forms",
      policy:
        "default-src 'none'; frame-src https://example.invalid; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
    });
  await expect.element(frame).toHaveAttribute("referrerpolicy", "no-referrer");
});

it("gives an external document access to its storage and blocks app-origin navigation", async () => {
  const url = new URL(fixtureUrl, window.location.href);
  url.hostname = url.hostname === "localhost" ? "127.0.0.1" : "localhost";
  url.searchParams.set("parentOrigin", window.location.origin);

  const ready = Promise.withResolvers<boolean>();
  const onMessage = (event: MessageEvent) => {
    if (event.origin === url.origin && event.data?.kind === "external-panel-fixture") {
      ready.resolve(event.data.stored === true);
    }
  };
  window.addEventListener("message", onMessage);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };

  const srcDoc = externalPanelDocument(url.href, "Cross-Origin Fixture", window.location.origin);
  expect(srcDoc).not.toBeNull();
  await using screen = await render(
    <ExternalPanelFrame config={{ id: "test-fixture", title: "Fixture wrapper", url: url.href }} />,
  );
  expect(await ready.promise).toBe(true);

  const wrapper = screen.getByTitle("Fixture wrapper").element() as HTMLIFrameElement;
  const child = wrapper.contentDocument?.querySelector("iframe");
  expect(child?.contentWindow).toBeDefined();
  const navigated = Promise.withResolvers<void>();
  child?.addEventListener("load", () => navigated.resolve(), { once: true });
  child?.contentWindow?.postMessage("navigate-to-fixture", url.origin);
  await navigated.promise;
  expect(child?.contentDocument).toBeNull();
});

it("disables AGY-Monitor loopback links before a remote thread snapshot is loaded", async () => {
  using _environment = installFakeEnvironment([]);
  await using screen = await render(
    <DockRuntime
      value={{
        environmentId: EnvironmentId.make("remote-without-snapshot"),
        snapshot: null,
        runOrdinal: null,
        runStartedAtMs: null,
        cwd: undefined,
      }}
    >
      <ExternalPanelFrame
        config={{
          id: AGY_MONITOR_PANEL_ID,
          title: "AGY-Monitor",
          url: "http://127.0.0.1:8787/",
        }}
      />
    </DockRuntime>,
  );

  await expect.element(screen.getByRole("button", { name: "Open in browser" })).toBeDisabled();
  await expect
    .element(
      screen.getByText(
        "AGY-Monitor can only be opened on the computer hosting this T3 environment.",
      ),
    )
    .toBeVisible();
});
it("disables AGY-Monitor quick start without terminal permission and persists custom port/path", async () => {
  using _style = installStyles();
  using _dock = resetDockState();
  await page.viewport(1400, 900);

  using _status = answerRpc(WS_METHODS.serverGetAgyMonitorStatus, () =>
    Effect.succeed({
      status: "stopped",
      managed: false,
      port: 8787,
      discoveredPath: null,
      pid: null,
      errorReason: null,
    }),
  );

  const sample = threadWithHistory("external-web-perm", 1);
  using _environment = installFakeEnvironment([sample]);
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === "/api/auth/session") {
      return new Response(
        JSON.stringify({
          authenticated: true,
          auth: { policy: "local-only", bootstrapMethods: ["desktop-ipc"] },
          scopes: [AuthOrchestrationReadScope],
          sessionMethod: "browser-session-cookie",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return baseFetch(input, init);
  };
  using _restoreFetch = {
    [Symbol.dispose]: () => {
      globalThis.fetch = baseFetch;
    },
  };
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await screen.getByRole("button", { name: "Open Custom Dock" }).click();
  const drawer = screen.getByRole("complementary", { name: "Custom Dock" });
  await drawer.getByRole("tab", { name: "External Web" }).click();

  await expect.element(drawer.getByRole("button", { name: "Start & open" })).toBeDisabled();
  await expect
    .element(drawer.getByText("Terminal permission is required to start or stop AGY-Monitor."))
    .toBeVisible();

  await drawer.getByRole("button", { name: "Path & port" }).click();
  await drawer.getByLabelText("Port").fill("9876");
  await drawer
    .getByLabelText("standalone.mjs path (optional)")
    .fill("/custom/agy-monitor/sidecars/panel/standalone.mjs");
  await drawer.getByRole("button", { name: "Save" }).click();

  expect(dockPreferences.getState().agyMonitorPort).toBe(9876);
  expect(dockPreferences.getState().agyMonitorPath).toBe(
    "/custom/agy-monitor/sidecars/panel/standalone.mjs",
  );
  expect(AuthTerminalOperateScope).toBe("terminal:operate");
});
