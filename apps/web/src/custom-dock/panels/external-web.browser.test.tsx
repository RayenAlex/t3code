import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";

import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import fixtureUrl from "../../../test/fixtures/external-panel.html?url";
import { render } from "../../../test/render";
import { externalPanelDocument } from "../host/externalUrl";
import { dockPreferences } from "../host/panelContext";
import { ExternalPanelFrame } from "./external-web";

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
  dock.setDrawerOpen(false);
  dock.setActivePanelId(null);
  for (const panel of prevPanels) dock.removeExternalPanel(panel.id);
  return {
    [Symbol.dispose]: () => {
      const state = dockPreferences.getState();
      for (const panel of state.externalPanels) state.removeExternalPanel(panel.id);
      for (const panel of prevPanels) state.upsertExternalPanel(panel);
      state.setActivePanelId(prevPanel);
      state.setDrawerOpen(prevOpen);
    },
  };
}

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
