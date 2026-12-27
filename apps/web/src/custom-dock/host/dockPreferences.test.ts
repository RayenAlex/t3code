import { recordServerClock, subscribeServerClock } from "@t3tools/client-runtime/clock";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { createDockStore, resolveRunnerVisible, runnerProjectKey } from "./dockStore";

const KEY = "t3.custom-dock.v1";
const CUTOFF = Date.parse("2026-06-01T00:00:00.000Z");
const HOUR = 3_600_000;
const ENVIRONMENT = EnvironmentId.make("environment-render");
const OTHER_ENVIRONMENT = EnvironmentId.make("environment-other");
const iso = (ms: number) => new Date(ms).toISOString();
const project = {
  environmentId: ENVIRONMENT,
  id: ProjectId.make("project-render"),
  createdAt: iso(CUTOFF),
};

type RunnerPreferences = Parameters<typeof resolveRunnerVisible>[0];
const runnerPreferences = (overrides: Partial<RunnerPreferences> = {}): RunnerPreferences => ({
  runnerDefaultsSinceMs: CUTOFF,
  runnerDefaultsSinceMsByEnv: {},
  runnerVisibleByProjectKey: {},
  ...overrides,
});
const storedPayload = (storage: Storage) => JSON.parse(storage.getItem(KEY) ?? "{}");
const forgetServerClock = (environmentId: EnvironmentId) =>
  recordServerClock(environmentId, { serverTimeMs: undefined, requestedAtMs: 0, receivedAtMs: 0 });

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  const storage: Storage = {
    get length() {
      return values.size;
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      writes.push(value);
      values.set(key, value);
    },
    removeItem: (key) => void values.delete(key),
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => values.clear(),
  };
  return { storage, writes };
}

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

it("drops the removed agy-monitor panel and migrates prd-discussion active tab to chief-steward", () => {
  const values = new Map<string, string>([
    [
      "t3.custom-dock.v1",
      JSON.stringify({
        activePanelId: "agy-monitor",
        externalPanels: [
          { id: "agy-monitor", title: "AGY-Monitor", url: "http://127.0.0.1:8787/" },
          { id: "external-keep", title: "Metrics", url: "https://metrics.example/" },
        ],
        agyMonitorPort: 9876,
        agyMonitorPath: "/custom/standalone.mjs",
      }),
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
  const restored = createDockStore(storage);
  expect(restored.getState().activePanelId).toBeNull();
  expect(restored.getState().externalPanels).toEqual([
    { id: "external-keep", title: "Metrics", url: "https://metrics.example/" },
  ]);

  values.set("t3.custom-dock.v1", JSON.stringify({ activePanelId: "prd-discussion" }));
  expect(createDockStore(storage).getState().activePanelId).toBe("chief-steward");
});

it("stamps the runner cutoff as soon as a payload without one loads, and keeps that stamp on reload", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(CUTOFF);
  using _restoreClock = { [Symbol.dispose]: () => clock.mockRestore() };
  const { storage, writes } = memoryStorage({ [KEY]: JSON.stringify({ drawerOpen: true }) });

  expect(createDockStore(storage).getState().runnerDefaultsSinceMs).toBe(CUTOFF);
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!)).toMatchObject({
    drawerOpen: true,
    runnerDefaultsSinceMs: CUTOFF,
  });

  clock.mockReturnValue(CUTOFF + 24 * HOUR);
  expect(createDockStore(storage).getState().runnerDefaultsSinceMs).toBe(CUTOFF);
  expect(writes).toHaveLength(1);
});

it("re-stamps a stored cutoff that is not a non-negative finite number", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(CUTOFF);
  using _restoreClock = { [Symbol.dispose]: () => clock.mockRestore() };
  for (const invalid of [-1, "soon", null]) {
    const { storage, writes } = memoryStorage({
      [KEY]: JSON.stringify({ runnerDefaultsSinceMs: invalid }),
    });
    expect(createDockStore(storage).getState().runnerDefaultsSinceMs).toBe(CUTOFF);
    expect(writes).toHaveLength(1);
  }

  const zero = memoryStorage({ [KEY]: JSON.stringify({ runnerDefaultsSinceMs: 0 }) });
  expect(createDockStore(zero.storage).getState().runnerDefaultsSinceMs).toBe(0);
  expect(zero.writes).toHaveLength(0);
});

it("keeps working in memory when saved preferences are corrupt or storage throws", () => {
  const corrupt = memoryStorage({ [KEY]: "{not json" });
  const dock = createDockStore(corrupt.storage);
  expect(dock.getState().runnerVisibleByProjectKey).toEqual({});
  dock.getState().setRunnerVisible("local:project", true);
  expect(dock.getState().runnerVisibleByProjectKey).toEqual({ "local:project": true });

  const broken: Storage = {
    get length(): number {
      throw new Error("blocked");
    },
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
    key: () => {
      throw new Error("blocked");
    },
    clear: () => {
      throw new Error("blocked");
    },
  };
  const session = createDockStore(broken);
  expect(() => session.getState().setRunnerVisible("local:project", false)).not.toThrow();
  expect(session.getState().runnerVisibleByProjectKey).toEqual({ "local:project": false });
  expect(Number.isFinite(session.getState().runnerDefaultsSinceMs)).toBe(true);
});

it("touches neither storage nor the session when created without storage", () => {
  const webStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: webStorage,
  });
  try {
    const dock = createDockStore(null);
    expect(Number.isFinite(dock.getState().runnerDefaultsSinceMs)).toBe(true);
    dock.getState().setRunnerVisible("local:project", false);
    expect(dock.getState().runnerVisibleByProjectKey).toEqual({ "local:project": false });
    expect(webStorage.getItem).not.toHaveBeenCalled();
    expect(webStorage.setItem).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

it("keeps only explicit boolean runner choices and valid frozen cutoffs from saved preferences", () => {
  const { storage } = memoryStorage({
    [KEY]: JSON.stringify({
      runnerDefaultsSinceMs: CUTOFF,
      runnerVisibleByProjectKey: {
        shown: true,
        hidden: false,
        text: "yes",
        count: 1,
        none: null,
      },
      runnerDefaultsSinceMsByEnv: { early: 0, soon: "soon", negative: -1, none: null },
    }),
  });
  const state = createDockStore(storage).getState();
  expect(state.runnerVisibleByProjectKey).toEqual({ shown: true, hidden: false });
  expect(state.runnerDefaultsSinceMsByEnv).toEqual({ early: 0 });

  const invalid = memoryStorage({
    [KEY]: JSON.stringify({ runnerVisibleByProjectKey: "nope", runnerDefaultsSinceMsByEnv: 7 }),
  });
  const invalidState = createDockStore(invalid.storage).getState();
  expect(invalidState.runnerVisibleByProjectKey).toEqual({});
  expect(invalidState.runnerDefaultsSinceMsByEnv).toEqual({});
});

it("stores a runner choice as an own property, whatever the key is named", () => {
  const { storage } = memoryStorage();
  const dock = createDockStore(storage);
  dock.getState().setRunnerVisible("toString", true);
  dock.getState().setRunnerVisible("__proto__", false);
  const choices = dock.getState().runnerVisibleByProjectKey;
  expect(Object.getPrototypeOf(choices)).toBe(Object.prototype);
  expect(Object.hasOwn(choices, "toString")).toBe(true);
  expect(Object.hasOwn(choices, "__proto__")).toBe(true);
  expect(createDockStore(storage).getState().runnerVisibleByProjectKey).toMatchObject({
    toString: true,
  });
});

it("skips the write when a runner choice is set to the value it already has", () => {
  const { storage, writes } = memoryStorage({
    [KEY]: JSON.stringify({ runnerDefaultsSinceMs: CUTOFF }),
  });
  const dock = createDockStore(storage);
  dock.getState().setRunnerVisible("local:project", false);
  expect(writes).toHaveLength(1);

  const unchanged = dock.getState();
  dock.getState().setRunnerVisible("local:project", false);
  expect(dock.getState()).toBe(unchanged);
  expect(writes).toHaveLength(1);

  dock.getState().setRunnerVisible("local:project", true);
  expect(dock.getState().runnerVisibleByProjectKey).toEqual({ "local:project": true });
  expect(writes).toHaveLength(2);
});

it("shows the runner by default for projects created up to the cutoff and hides later ones", () => {
  const state = runnerPreferences();
  const created = (offsetMs: number) => ({ ...project, createdAt: iso(CUTOFF + offsetMs) });
  expect(resolveRunnerVisible(state, created(-1))).toBe(true);
  expect(resolveRunnerVisible(state, created(0))).toBe(true);
  expect(resolveRunnerVisible(state, created(1))).toBe(false);
  expect(resolveRunnerVisible(state, { ...project, createdAt: "not a date" })).toBe(true);
});

it("lets an explicit per-project choice override the cutoff in both directions", () => {
  const added = {
    ...project,
    id: ProjectId.make("project-added"),
    createdAt: iso(CUTOFF + HOUR),
  };
  const state = runnerPreferences({
    runnerVisibleByProjectKey: {
      [runnerProjectKey(project)]: false,
      [runnerProjectKey(added)]: true,
    },
  });
  expect(resolveRunnerVisible(state, project)).toBe(false);
  expect(resolveRunnerVisible(state, added)).toBe(true);
});

it("keys the runner choice by environment and project id", () => {
  const added = { ...project, createdAt: iso(CUTOFF + HOUR) };
  const state = runnerPreferences({
    runnerVisibleByProjectKey: { [runnerProjectKey(added)]: true },
  });
  expect(runnerProjectKey(added)).toBe("environment-render:project-render");
  expect(resolveRunnerVisible(state, { ...added, environmentId: OTHER_ENVIRONMENT })).toBe(false);

  const readded = {
    ...added,
    id: ProjectId.make("project-again"),
    workspaceRoot: "/workspace/render",
  };
  expect(resolveRunnerVisible(state, readded)).toBe(false);
});

it("compares a project's creation time on the environment's clock", () => {
  const state = runnerPreferences();
  const halfHourBefore = { ...project, createdAt: iso(CUTOFF - HOUR / 2) };
  expect(resolveRunnerVisible(state, halfHourBefore)).toBe(true);

  recordServerClock(ENVIRONMENT, {
    serverTimeMs: CUTOFF - HOUR,
    requestedAtMs: CUTOFF,
    receivedAtMs: CUTOFF,
  });
  using _reset = { [Symbol.dispose]: () => forgetServerClock(ENVIRONMENT) };
  expect(resolveRunnerVisible(state, halfHourBefore)).toBe(false);
  expect(resolveRunnerVisible(state, { ...project, createdAt: iso(CUTOFF - 2 * HOUR) })).toBe(true);
});

it("never overwrites saved preferences it could not read", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(CUTOFF);
  using _restoreClock = { [Symbol.dispose]: () => clock.mockRestore() };
  const saved = JSON.stringify({ drawerWidth: 500, runnerVisibleByProjectKey: { "env:p": false } });

  const unreadable = memoryStorage({ [KEY]: saved });
  const read = unreadable.storage.getItem.bind(unreadable.storage);
  unreadable.storage.getItem = () => {
    throw new Error("denied");
  };
  const dock = createDockStore(unreadable.storage);
  expect(dock.getState().drawerWidth).toBe(360);
  dock.getState().setDrawerOpen(true);
  expect(dock.getState().drawerOpen).toBe(true);
  expect(unreadable.writes).toEqual([]);
  expect(read(KEY)).toBe(saved);

  unreadable.storage.getItem = read;
  dock.getState().setDrawerOpen(false);
  expect(unreadable.writes).toHaveLength(1);
  expect(JSON.parse(unreadable.writes[0]!)).toMatchObject({
    drawerOpen: false,
    runnerVisibleByProjectKey: { "env:p": false },
  });

  const corrupt = memoryStorage({ [KEY]: "{not json" });
  createDockStore(corrupt.storage).getState().setDrawerOpen(true);
  expect(corrupt.writes).toEqual([]);
  expect(corrupt.storage.getItem(KEY)).toBe("{not json");
});

it("keeps another window's runner settings when a window holding older state saves its own", () => {
  const { storage } = memoryStorage({
    [KEY]: JSON.stringify({ runnerDefaultsSinceMs: CUTOFF }),
  });
  const windowA = createDockStore(storage);
  const windowB = createDockStore(storage);

  windowA.getState().setRunnerVisible("env:p", false);
  windowB.getState().setDrawerOpen(true);
  expect(storedPayload(storage).drawerOpen).toBe(true);
  expect(storedPayload(storage).runnerVisibleByProjectKey).toEqual({ "env:p": false });

  windowB.getState().setRunnerVisible("env:q", true);
  expect(storedPayload(storage).runnerVisibleByProjectKey).toEqual({
    "env:p": false,
    "env:q": true,
  });
  expect(windowA.getState().runnerVisibleByProjectKey).toEqual({ "env:p": false });
});

it("adopts another window's runner settings when storage changes underneath it", () => {
  const { storage } = memoryStorage({
    [KEY]: JSON.stringify({ runnerDefaultsSinceMs: CUTOFF }),
  });
  const storageListeners: Array<(event: { readonly key: string | null }) => void> = [];
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: storage,
      addEventListener: (
        type: string,
        listener: (event: { readonly key: string | null }) => void,
      ) => {
        if (type === "storage") storageListeners.push(listener);
      },
      dispatchEvent: () => true,
    },
  });
  try {
    const dock = createDockStore();
    expect(storageListeners).toHaveLength(1);
    expect(dock.getState().runnerVisibleByProjectKey).toEqual({});

    storage.setItem(
      KEY,
      JSON.stringify({
        runnerDefaultsSinceMs: CUTOFF,
        runnerDefaultsSinceMsByEnv: { [ENVIRONMENT]: CUTOFF - HOUR },
        runnerVisibleByProjectKey: { "env:p": false },
      }),
    );
    const writtenByTheOtherWindow = storage.getItem(KEY);
    for (const listener of storageListeners) listener({ key: KEY });
    expect(dock.getState().runnerVisibleByProjectKey).toEqual({ "env:p": false });
    expect(dock.getState().runnerDefaultsSinceMsByEnv).toEqual({ [ENVIRONMENT]: CUTOFF - HOUR });
    expect(storage.getItem(KEY)).toBe(writtenByTheOtherWindow);

    for (const listener of storageListeners) listener({ key: "another.key" });
    expect(dock.getState().runnerVisibleByProjectKey).toEqual({ "env:p": false });
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

it("freezes each environment's cutoff at the first server clock offset it is given", () => {
  const { storage, writes } = memoryStorage({
    [KEY]: JSON.stringify({ runnerDefaultsSinceMs: CUTOFF }),
  });
  const dock = createDockStore(storage);
  const addedAfterTheFrozenCutoff = { ...project, createdAt: iso(CUTOFF - HOUR / 2) };
  expect(resolveRunnerVisible(dock.getState(), addedAfterTheFrozenCutoff)).toBe(true);

  dock.getState().freezeRunnerDefaultCutoff(ENVIRONMENT, -HOUR);
  expect(dock.getState().runnerDefaultsSinceMsByEnv).toEqual({ [ENVIRONMENT]: CUTOFF - HOUR });
  expect(resolveRunnerVisible(dock.getState(), addedAfterTheFrozenCutoff)).toBe(false);
  expect(storedPayload(storage).runnerDefaultsSinceMsByEnv).toEqual({
    [ENVIRONMENT]: CUTOFF - HOUR,
  });

  recordServerClock(ENVIRONMENT, {
    serverTimeMs: CUTOFF,
    requestedAtMs: CUTOFF,
    receivedAtMs: CUTOFF,
  });
  using _reset = { [Symbol.dispose]: () => forgetServerClock(ENVIRONMENT) };
  expect(resolveRunnerVisible(dock.getState(), addedAfterTheFrozenCutoff)).toBe(false);

  const frozen = dock.getState();
  dock.getState().freezeRunnerDefaultCutoff(ENVIRONMENT, 0);
  expect(dock.getState()).toBe(frozen);
  expect(writes).toHaveLength(1);
});

it("freezes the cutoff as soon as a store on web storage learns the environment's clock", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(CUTOFF);
  using _restoreClock = { [Symbol.dispose]: () => clock.mockRestore() };
  const dock = createDockStore();
  expect(dock.getState().runnerDefaultsSinceMsByEnv).toEqual({});

  recordServerClock(OTHER_ENVIRONMENT, {
    serverTimeMs: CUTOFF - HOUR,
    requestedAtMs: CUTOFF,
    receivedAtMs: CUTOFF,
  });
  using _reset = { [Symbol.dispose]: () => forgetServerClock(OTHER_ENVIRONMENT) };
  expect(dock.getState().runnerDefaultsSinceMsByEnv).toEqual({
    [OTHER_ENVIRONMENT]: CUTOFF - HOUR,
  });
});

it("lets a frozen cutoff already in storage win over a window that learns the clock later", () => {
  const { storage } = memoryStorage({
    [KEY]: JSON.stringify({ runnerDefaultsSinceMs: CUTOFF }),
  });
  const first = createDockStore(storage);
  const stale = createDockStore(storage);

  first.getState().freezeRunnerDefaultCutoff(ENVIRONMENT, -HOUR);
  stale.getState().freezeRunnerDefaultCutoff(ENVIRONMENT, HOUR);
  expect(storedPayload(storage).runnerDefaultsSinceMsByEnv).toEqual({
    [ENVIRONMENT]: CUTOFF - HOUR,
  });
  expect(stale.getState().runnerDefaultsSinceMsByEnv).toEqual({ [ENVIRONMENT]: CUTOFF - HOUR });
});

it("reports server clock offsets, replaying the ones already on record", () => {
  const environmentId = EnvironmentId.make("clock-listener");
  recordServerClock(environmentId, {
    serverTimeMs: CUTOFF + HOUR,
    requestedAtMs: CUTOFF,
    receivedAtMs: CUTOFF,
  });
  using _reset = { [Symbol.dispose]: () => forgetServerClock(environmentId) };
  const listener = vi.fn();
  const unsubscribe = subscribeServerClock(listener);
  using _unsubscribe = { [Symbol.dispose]: unsubscribe };
  expect(listener).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenLastCalledWith(environmentId, HOUR);

  recordServerClock(environmentId, {
    serverTimeMs: CUTOFF,
    requestedAtMs: CUTOFF,
    receivedAtMs: CUTOFF,
  });
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenLastCalledWith(environmentId, 0);

  forgetServerClock(environmentId);
  expect(listener).toHaveBeenCalledTimes(2);

  unsubscribe();
  recordServerClock(environmentId, {
    serverTimeMs: CUTOFF,
    requestedAtMs: CUTOFF,
    receivedAtMs: CUTOFF,
  });
  expect(listener).toHaveBeenCalledTimes(2);
});
