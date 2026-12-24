import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createStore } from "zustand/vanilla";

export type DiscussionShellMode = "steward" | "debate";
export type DiscussionShellTab = "debate" | "verdict" | "execution" | "roles" | "history";

export interface DiscussionShellState {
  readonly open: boolean;
  readonly mode: DiscussionShellMode;
  readonly activeTab: DiscussionShellTab;
  readonly environmentId: EnvironmentId | null;
  readonly selectedRunId: string | null;
  readonly selectedStewardRunId: string | null;
  readonly focusMessageDomId: string | null;
  readonly newDiscussionOpen: boolean;
  openShell: (options?: {
    readonly mode?: DiscussionShellMode;
    readonly tab?: DiscussionShellTab;
    readonly environmentId?: EnvironmentId | null;
    readonly runId?: string | null;
    readonly stewardRunId?: string | null;
    readonly focusMessageDomId?: string | null;
    readonly openNewDiscussion?: boolean;
  }) => void;
  closeShell: () => void;
  setMode: (mode: DiscussionShellMode) => void;
  setActiveTab: (tab: DiscussionShellTab) => void;
  setEnvironmentId: (environmentId: EnvironmentId | null) => void;
  setSelectedRunId: (runId: string | null) => void;
  setSelectedStewardRunId: (runId: string | null) => void;
  clearFocusMessageDomId: () => void;
  setNewDiscussionOpen: (open: boolean) => void;
}

export const discussionShellStore = createStore<DiscussionShellState>()((set) => ({
  open: false,
  mode: "steward",
  activeTab: "debate",
  environmentId: null,
  selectedRunId: null,
  selectedStewardRunId: null,
  focusMessageDomId: null,
  newDiscussionOpen: false,
  openShell: (options) =>
    set((state) => {
      const nextMode: DiscussionShellMode =
        options?.mode !== undefined
          ? options.mode
          : options?.tab !== undefined ||
              options?.runId !== undefined ||
              options?.openNewDiscussion === true
            ? "debate"
            : state.mode;
      const envChanged =
        options?.environmentId !== undefined && options.environmentId !== state.environmentId;
      return {
        open: true,
        mode: nextMode,
        activeTab: options?.tab ?? state.activeTab,
        environmentId:
          options?.environmentId !== undefined ? options.environmentId : state.environmentId,
        selectedRunId:
          options?.runId !== undefined ? options.runId : envChanged ? null : state.selectedRunId,
        selectedStewardRunId:
          options?.stewardRunId !== undefined
            ? options.stewardRunId
            : envChanged
              ? null
              : state.selectedStewardRunId,
        focusMessageDomId: options?.focusMessageDomId ?? null,
        newDiscussionOpen: options?.openNewDiscussion ?? false,
      };
    }),
  closeShell: () => set({ open: false, focusMessageDomId: null, newDiscussionOpen: false }),
  setMode: (mode) => set({ mode }),
  setActiveTab: (activeTab) => set({ activeTab }),
  setEnvironmentId: (environmentId) =>
    set({
      environmentId,
      selectedRunId: null,
      selectedStewardRunId: null,
      focusMessageDomId: null,
    }),
  setSelectedRunId: (selectedRunId) => set({ selectedRunId, focusMessageDomId: null }),
  setSelectedStewardRunId: (selectedStewardRunId) => set({ selectedStewardRunId }),
  clearFocusMessageDomId: () => set({ focusMessageDomId: null }),
  setNewDiscussionOpen: (newDiscussionOpen) => set({ newDiscussionOpen }),
}));

export function openDiscussionShell(options?: {
  readonly mode?: DiscussionShellMode;
  readonly tab?: DiscussionShellTab;
  readonly environmentId?: EnvironmentId | null;
  readonly runId?: string | null;
  readonly stewardRunId?: string | null;
  readonly focusMessageDomId?: string | null;
  readonly openNewDiscussion?: boolean;
}): void {
  discussionShellStore.getState().openShell(options);
}

export function closeDiscussionShell(): void {
  discussionShellStore.getState().closeShell();
}
