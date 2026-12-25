import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createStore } from "zustand/vanilla";

export interface DiscussionShellState {
  readonly open: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly selectedStewardRunId: string | null;
  openShell: (options?: {
    readonly environmentId?: EnvironmentId | null;
    readonly stewardRunId?: string | null;
  }) => void;
  closeShell: () => void;
  setEnvironmentId: (environmentId: EnvironmentId | null) => void;
  setSelectedStewardRunId: (runId: string | null) => void;
}

export const discussionShellStore = createStore<DiscussionShellState>()((set) => ({
  open: false,
  environmentId: null,
  selectedStewardRunId: null,
  openShell: (options) =>
    set((state) => {
      const envChanged =
        options?.environmentId !== undefined && options.environmentId !== state.environmentId;
      return {
        open: true,
        environmentId:
          options?.environmentId !== undefined ? options.environmentId : state.environmentId,
        selectedStewardRunId:
          options?.stewardRunId !== undefined
            ? options.stewardRunId
            : envChanged
              ? null
              : state.selectedStewardRunId,
      };
    }),
  closeShell: () => set({ open: false }),
  setEnvironmentId: (environmentId) => set({ environmentId, selectedStewardRunId: null }),
  setSelectedStewardRunId: (selectedStewardRunId) => set({ selectedStewardRunId }),
}));

export function openDiscussionShell(options?: {
  readonly environmentId?: EnvironmentId | null;
  readonly stewardRunId?: string | null;
}): void {
  discussionShellStore.getState().openShell(options);
}

export function closeDiscussionShell(): void {
  discussionShellStore.getState().closeShell();
}
