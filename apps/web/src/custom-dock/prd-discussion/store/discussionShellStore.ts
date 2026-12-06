import type { EnvironmentId } from "@t3tools/contracts";
import { createStore } from "zustand/vanilla";

export type DiscussionShellTab = "debate" | "verdict" | "execution" | "roles" | "history";

export interface DiscussionShellState {
  readonly open: boolean;
  readonly activeTab: DiscussionShellTab;
  readonly environmentId: EnvironmentId | null;
  readonly selectedRunId: string | null;
  readonly focusMessageDomId: string | null;
  readonly newDiscussionOpen: boolean;
  openShell: (options?: {
    readonly tab?: DiscussionShellTab;
    readonly environmentId?: EnvironmentId | null;
    readonly runId?: string | null;
    readonly focusMessageDomId?: string | null;
    readonly openNewDiscussion?: boolean;
  }) => void;
  closeShell: () => void;
  setActiveTab: (tab: DiscussionShellTab) => void;
  setEnvironmentId: (environmentId: EnvironmentId | null) => void;
  setSelectedRunId: (runId: string | null) => void;
  clearFocusMessageDomId: () => void;
  setNewDiscussionOpen: (open: boolean) => void;
}

export const discussionShellStore = createStore<DiscussionShellState>()((set) => ({
  open: false,
  activeTab: "debate",
  environmentId: null,
  selectedRunId: null,
  focusMessageDomId: null,
  newDiscussionOpen: false,
  openShell: (options) =>
    set((state) => ({
      open: true,
      activeTab: options?.tab ?? state.activeTab,
      environmentId:
        options?.environmentId !== undefined ? options.environmentId : state.environmentId,
      selectedRunId: options?.runId !== undefined ? options.runId : state.selectedRunId,
      focusMessageDomId: options?.focusMessageDomId ?? null,
      newDiscussionOpen: options?.openNewDiscussion ?? false,
    })),
  closeShell: () => set({ open: false, focusMessageDomId: null, newDiscussionOpen: false }),
  setActiveTab: (activeTab) => set({ activeTab }),
  setEnvironmentId: (environmentId) =>
    set({ environmentId, selectedRunId: null, focusMessageDomId: null }),
  setSelectedRunId: (selectedRunId) => set({ selectedRunId, focusMessageDomId: null }),
  clearFocusMessageDomId: () => set({ focusMessageDomId: null }),
  setNewDiscussionOpen: (newDiscussionOpen) => set({ newDiscussionOpen }),
}));

export function openDiscussionShell(options?: {
  readonly tab?: DiscussionShellTab;
  readonly environmentId?: EnvironmentId | null;
  readonly runId?: string | null;
  readonly focusMessageDomId?: string | null;
  readonly openNewDiscussion?: boolean;
}): void {
  discussionShellStore.getState().openShell(options);
}

export function closeDiscussionShell(): void {
  discussionShellStore.getState().closeShell();
}
