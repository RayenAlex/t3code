import { subscribeServerClock, toServerClock } from "@t3tools/client-runtime/clock";
import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { createStore } from "zustand/vanilla";

import {
  getLocalStorageRawItem,
  hasWebLocalStorage,
  setLocalStorageItem,
} from "../../hooks/useLocalStorage";
import { parseExternalPanelUrl } from "./externalUrl";
import type { ExternalWebPanelConfig } from "./types";

export const composerMetricKeys = ["tokens", "cache"] as const;
type MetricKey = (typeof composerMetricKeys)[number];

const KEY = ["t3", "custom-dock", "v1"].join(".");
const REMOVED_EXTERNAL_PANEL_IDS = new Set(["agy-monitor"]);
const MIN_WIDTH = 280;
const MAX_WIDTH = 560;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function panelConfig(value: unknown): ExternalWebPanelConfig | null {
  const entry = record(value);
  if (
    !entry ||
    typeof entry.id !== "string" ||
    !entry.id.trim() ||
    typeof entry.title !== "string" ||
    !entry.title.trim() ||
    typeof entry.url !== "string"
  )
    return null;
  const url = parseExternalPanelUrl(entry.url);
  return url
    ? {
        id: entry.id,
        title: entry.title.trim(),
        url: url.href,
      }
    : null;
}

function metrics(values: readonly unknown[]): MetricKey[] {
  return composerMetricKeys.filter((key) => values.includes(key));
}

function width(value: number): number {
  return Number.isFinite(value) ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value))) : 360;
}

function storedRunnerDefaultsSinceMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

type StoredPreferences =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly value: unknown }
  | { readonly kind: "error" };

function readStoredPreferencesRaw(storage: Storage | null | undefined): StoredPreferences {
  try {
    if (storage === null) return { kind: "missing" };
    const item =
      storage !== undefined
        ? storage.getItem(KEY)
        : hasWebLocalStorage()
          ? getLocalStorageRawItem(KEY)
          : null;
    return item === null ? { kind: "missing" } : { kind: "ok", value: JSON.parse(item) };
  } catch {
    return { kind: "error" };
  }
}

function writeStoredPreferencesRaw(storage: Storage | null | undefined, state: unknown): void {
  try {
    if (storage === null) return;
    if (storage !== undefined) {
      storage.setItem(KEY, JSON.stringify(state));
      return;
    }
    if (!hasWebLocalStorage()) return;
    setLocalStorageItem(KEY, state, Schema.Unknown);
  } catch {
    return;
  }
}

function runnerCutoffsByEnv(value: unknown): Record<string, number> {
  return Object.fromEntries(
    Object.entries(record(value) ?? {}).filter(
      (entry): entry is [string, number] => storedRunnerDefaultsSinceMs(entry[1]) !== null,
    ),
  ) as Record<string, number>;
}

function runnerVisibleChoices(value: unknown): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(record(value) ?? {}).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  ) as Record<string, boolean>;
}

function withEntry<A>(entries: Record<string, A>, key: string, value: A): Record<string, A> {
  const next = { ...entries };
  Object.defineProperty(next, key, { value, enumerable: true, configurable: true });
  return next;
}

function readPreferences(raw: unknown) {
  const state = record(raw);
  const collapsed = Object.fromEntries(
    Object.entries(record(state?.collapsedByThreadKey) ?? {}).filter(
      (entry): entry is [string, true] => entry[1] === true,
    ),
  );
  const panels = Array.isArray(state?.externalPanels)
    ? state.externalPanels.flatMap((entry: unknown) => {
        const parsed = panelConfig(entry);
        return parsed && !REMOVED_EXTERNAL_PANEL_IDS.has(parsed.id) ? [parsed] : [];
      })
    : [];
  const activePanelId =
    typeof state?.activePanelId === "string" && !REMOVED_EXTERNAL_PANEL_IDS.has(state.activePanelId)
      ? state.activePanelId === "prd-discussion"
        ? "chief-steward"
        : state.activePanelId
      : null;
  return {
    drawerOpen: state?.drawerOpen === true,
    drawerWidth: typeof state?.drawerWidth === "number" ? width(state.drawerWidth) : 360,
    activePanelId,
    composerBarEnabled: state?.composerBarEnabled !== false,
    composerModelPickerEnabled: state?.composerModelPickerEnabled !== false,
    collapsedByThreadKey: collapsed as Record<string, boolean>,
    visibleMetrics: Array.isArray(state?.visibleMetrics)
      ? metrics(state.visibleMetrics)
      : [...composerMetricKeys],
    externalPanels: [...new Map(panels.map((panel) => [panel.id, panel])).values()],
    runnerDefaultsSinceMs: storedRunnerDefaultsSinceMs(state?.runnerDefaultsSinceMs) ?? Date.now(),
    runnerDefaultsSinceMsByEnv: runnerCutoffsByEnv(state?.runnerDefaultsSinceMsByEnv),
    runnerVisibleByProjectKey: runnerVisibleChoices(state?.runnerVisibleByProjectKey),
  };
}

type Preferences = ReturnType<typeof readPreferences>;

export function runnerProjectKey(project: {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}): string {
  return scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
}

export function resolveRunnerVisible(
  state: Pick<
    Preferences,
    "runnerDefaultsSinceMs" | "runnerDefaultsSinceMsByEnv" | "runnerVisibleByProjectKey"
  >,
  project: {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly createdAt: string;
  },
): boolean {
  const key = runnerProjectKey(project);
  if (Object.hasOwn(state.runnerVisibleByProjectKey, key)) {
    const chosen = state.runnerVisibleByProjectKey[key];
    if (typeof chosen === "boolean") return chosen;
  }
  const createdAtMs = Date.parse(project.createdAt);
  if (!Number.isFinite(createdAtMs)) return true;
  if (Object.hasOwn(state.runnerDefaultsSinceMsByEnv, project.environmentId)) {
    const frozen = storedRunnerDefaultsSinceMs(
      state.runnerDefaultsSinceMsByEnv[project.environmentId],
    );
    if (frozen !== null) return createdAtMs <= frozen;
  }
  return createdAtMs <= toServerClock(project.environmentId, state.runnerDefaultsSinceMs);
}

interface DockState extends Preferences {
  setDrawerOpen(open: boolean): void;
  setDrawerWidth(width: number): void;
  setActivePanelId(id: string | null): void;
  setComposerBarEnabled(enabled: boolean): void;
  setComposerModelPickerEnabled(enabled: boolean): void;
  setThreadCollapsed(key: string, collapsed: boolean): void;
  setRunnerVisible(projectKey: string, visible: boolean): void;
  freezeRunnerDefaultCutoff(environmentId: EnvironmentId, serverOffsetMs: number): void;
  setVisibleMetrics(values: readonly string[]): void;
  upsertExternalPanel(panel: ExternalWebPanelConfig): void;
  removeExternalPanel(id: string): void;
}

interface RunnerPatch {
  readonly runnerVisibleEntry?: { readonly key: string; readonly visible: boolean };
  readonly frozenEnvEntry?: { readonly envId: string; readonly cutoffMs: number };
}

function persist(
  storage: Storage | null | undefined,
  nextState: DockState,
  runnerPatch?: RunnerPatch,
): void {
  const latest = readStoredPreferencesRaw(storage);
  if (latest.kind === "error") return;
  if (latest.kind === "missing") {
    writeStoredPreferencesRaw(storage, nextState);
    return;
  }
  const stored = record(latest.value);
  const cutoffsByEnv = runnerCutoffsByEnv(stored?.runnerDefaultsSinceMsByEnv);
  const frozen = runnerPatch?.frozenEnvEntry;
  if (frozen && !Object.hasOwn(cutoffsByEnv, frozen.envId)) {
    Object.defineProperty(cutoffsByEnv, frozen.envId, {
      value: frozen.cutoffMs,
      enumerable: true,
      configurable: true,
    });
  }
  const choices = runnerVisibleChoices(stored?.runnerVisibleByProjectKey);
  const choice = runnerPatch?.runnerVisibleEntry;
  if (choice) {
    Object.defineProperty(choices, choice.key, {
      value: choice.visible,
      enumerable: true,
      configurable: true,
    });
  }
  writeStoredPreferencesRaw(storage, {
    ...nextState,
    runnerDefaultsSinceMs:
      storedRunnerDefaultsSinceMs(stored?.runnerDefaultsSinceMs) ?? nextState.runnerDefaultsSinceMs,
    runnerDefaultsSinceMsByEnv: cutoffsByEnv,
    runnerVisibleByProjectKey: choices,
  });
}

export function createDockStore(storage?: Storage | null) {
  const raw = readStoredPreferencesRaw(storage);
  const initial = readPreferences(raw.kind === "ok" ? raw.value : null);
  const store = createStore<DockState>()((set, get) => {
    const commit = (
      update: Partial<DockState> | ((state: DockState) => Partial<DockState> | DockState),
      runnerPatch?: RunnerPatch,
    ) => {
      const before = get();
      set(update);
      if (get() !== before) persist(storage, get(), runnerPatch);
    };
    return {
      ...initial,
      setDrawerOpen: (drawerOpen: boolean) => commit({ drawerOpen }),
      setDrawerWidth: (input) =>
        commit((state) => {
          const drawerWidth = width(input);
          return drawerWidth === state.drawerWidth ? state : { drawerWidth };
        }),
      setActivePanelId: (activePanelId: string | null) => commit({ activePanelId }),
      setComposerBarEnabled: (composerBarEnabled: boolean) => commit({ composerBarEnabled }),
      setComposerModelPickerEnabled: (composerModelPickerEnabled: boolean) =>
        commit({ composerModelPickerEnabled }),
      setThreadCollapsed: (key: string, collapsed: boolean) =>
        commit((state) => {
          const collapsedByThreadKey = { ...state.collapsedByThreadKey };
          if (collapsed)
            Object.defineProperty(collapsedByThreadKey, key, {
              value: true,
              enumerable: true,
              configurable: true,
            });
          else delete collapsedByThreadKey[key];
          return { collapsedByThreadKey };
        }),
      setRunnerVisible: (projectKey, visible) =>
        commit(
          (state) => {
            if (
              Object.hasOwn(state.runnerVisibleByProjectKey, projectKey) &&
              state.runnerVisibleByProjectKey[projectKey] === visible
            )
              return state;
            return {
              runnerVisibleByProjectKey: withEntry(
                state.runnerVisibleByProjectKey,
                projectKey,
                visible,
              ),
            };
          },
          { runnerVisibleEntry: { key: projectKey, visible } },
        ),
      freezeRunnerDefaultCutoff: (environmentId, serverOffsetMs) => {
        const state = get();
        if (storedRunnerDefaultsSinceMs(state.runnerDefaultsSinceMsByEnv[environmentId]) !== null)
          return;
        const latest = readStoredPreferencesRaw(storage);
        const stored = latest.kind === "ok" ? record(latest.value) : null;
        const frozen = storedRunnerDefaultsSinceMs(
          runnerCutoffsByEnv(stored?.runnerDefaultsSinceMsByEnv)[environmentId],
        );
        if (frozen !== null) {
          set((current) => ({
            runnerDefaultsSinceMsByEnv: withEntry(
              current.runnerDefaultsSinceMsByEnv,
              environmentId,
              frozen,
            ),
          }));
          return;
        }
        const cutoffMs =
          (storedRunnerDefaultsSinceMs(stored?.runnerDefaultsSinceMs) ??
            state.runnerDefaultsSinceMs) + serverOffsetMs;
        if (!Number.isFinite(cutoffMs) || cutoffMs < 0) return;
        commit(
          (current) => ({
            runnerDefaultsSinceMsByEnv: withEntry(
              current.runnerDefaultsSinceMsByEnv,
              environmentId,
              cutoffMs,
            ),
          }),
          { frozenEnvEntry: { envId: environmentId, cutoffMs } },
        );
      },
      setVisibleMetrics: (values: readonly string[]) => commit({ visibleMetrics: metrics(values) }),
      upsertExternalPanel: (input: ExternalWebPanelConfig) => {
        const panel = panelConfig(input);
        if (panel)
          commit((state) => {
            const entries = new Map(state.externalPanels.map((entry) => [entry.id, entry]));
            entries.set(panel.id, panel);
            return { externalPanels: [...entries.values()] };
          });
      },
      removeExternalPanel: (id: string) =>
        commit((state) => ({
          externalPanels: state.externalPanels.filter((entry) => entry.id !== id),
          activePanelId: state.activePanelId === id ? null : state.activePanelId,
        })),
    };
  });
  const storedCutoff =
    raw.kind === "ok"
      ? storedRunnerDefaultsSinceMs(record(raw.value)?.runnerDefaultsSinceMs)
      : null;
  if (storage !== null && raw.kind !== "error" && storedCutoff === null) {
    persist(storage, store.getState());
  }
  if (storage === undefined) {
    subscribeServerClock((environmentId, offsetMs) =>
      store.getState().freezeRunnerDefaultCutoff(environmentId, offsetMs),
    );
  }
  if (storage === undefined && typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== KEY && event.key !== null) return;
      const latest = readStoredPreferencesRaw(storage);
      if (latest.kind !== "ok") return;
      const stored = record(latest.value);
      const cutoff = storedRunnerDefaultsSinceMs(stored?.runnerDefaultsSinceMs);
      store.setState({
        ...(cutoff === null ? {} : { runnerDefaultsSinceMs: cutoff }),
        runnerDefaultsSinceMsByEnv: runnerCutoffsByEnv(stored?.runnerDefaultsSinceMsByEnv),
        runnerVisibleByProjectKey: runnerVisibleChoices(stored?.runnerVisibleByProjectKey),
      });
    });
  }
  return store;
}
