import { expect, it } from "vite-plus/test";

import { createDockStore } from "./dockStore";

it("clamps saved width and restores composer, drawer, and external panel preferences", () => {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return values.size;
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => values.clear(),
  };
  const dock = createDockStore(storage);
  expect(dock.getState().composerModelPickerEnabled).toBe(true);
  dock.getState().setComposerModelPickerEnabled(false);
  dock.getState().setDrawerWidth(900);
  dock.getState().setDrawerOpen(true);
  dock.getState().setThreadCollapsed("local:thread", true);
  dock.getState().upsertExternalPanel({
    id: "external",
    title: "Tools",
    url: "http://127.0.0.1:4321/",
    sendReadonlySnapshot: false,
  });
  const restored = createDockStore(storage);
  expect(restored.getState()).toMatchObject({
    drawerOpen: true,
    drawerWidth: 560,
    composerModelPickerEnabled: false,
    collapsedByThreadKey: { "local:thread": true },
    externalPanels: [{ id: "external" }],
  });
  restored.getState().setThreadCollapsed("local:thread", false);
  restored.getState().removeExternalPanel("external");
  restored.getState().setDrawerOpen(false);
  expect(createDockStore(storage).getState()).toMatchObject({
    drawerOpen: false,
    collapsedByThreadKey: {},
    externalPanels: [],
  });
});

it("drops duplicated composer metrics from saved preferences while keeping the other selections", () => {
  const values = new Map<string, string>([
    [
      "t3.custom-dock.v1",
      JSON.stringify({ metricsVersion: 2, visibleMetrics: ["context", "output-rate", "tokens"] }),
    ],
  ]);
  const storage: Storage = {
    get length() {
      return values.size;
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => values.clear(),
  };
  const upgraded = createDockStore(storage);
  expect(upgraded.getState().visibleMetrics).toEqual(["tokens"]);

  upgraded.getState().setVisibleMetrics(["output-rate", "cache"]);
  expect(createDockStore(storage).getState().visibleMetrics).toEqual(["cache"]);
  upgraded.getState().setVisibleMetrics(["context", "output-rate"]);
  expect(createDockStore(storage).getState().visibleMetrics).toEqual([]);
});
