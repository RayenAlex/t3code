import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectMemoryEntryId, ProjectMemoryMode } from "@t3tools/contracts/projectMemory";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useRightPanelStore } from "~/rightPanelStore";
import { useThreadMemoryEntriesByRunId } from "~/components/chat/ThreadMemoryCaptureChip";
import { useThreadMemoryDeliveredByRunId } from "~/components/chat/ThreadMemoryReadPill";

type MemoryAnchorRuns = Parameters<typeof useThreadMemoryDeliveredByRunId>[0]["runs"];

const EMPTY_MEMORY_RUNS: MemoryAnchorRuns = [];

export interface UseChatViewProjectMemoryInput {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly mode: ProjectMemoryMode;
  readonly runs: MemoryAnchorRuns | undefined;
  readonly activeThreadRef: ScopedThreadRef | null;
}

export function useChatViewProjectMemory(input: UseChatViewProjectMemoryInput) {
  const projectMemoryEntriesByRunId = useThreadMemoryEntriesByRunId({
    enabled: input.enabled,
    environmentId: input.environmentId,
    projectId: input.projectId,
    threadId: input.threadId,
    mode: input.mode,
  });
  const projectMemoryDeliveredByRunId = useThreadMemoryDeliveredByRunId({
    enabled: input.enabled,
    environmentId: input.environmentId,
    projectId: input.projectId,
    threadId: input.threadId,
    mode: input.mode,
    runs: input.runs ?? EMPTY_MEMORY_RUNS,
  });
  const openProjectMemoryEntry = (entryId: ProjectMemoryEntryId) => {
    if (!input.activeThreadRef || input.projectId === null) return;
    useRightPanelStore.getState().openProjectMemory(input.activeThreadRef, {
      environmentId: input.activeThreadRef.environmentId,
      projectId: input.projectId,
      activeTab: "markdown",
      markdownSubView: "rendered",
      focusEntryId: entryId,
    });
  };
  const openProjectMemoryEntryStable = useStableCallback(openProjectMemoryEntry);

  return {
    projectMemoryEntriesByRunId,
    projectMemoryDeliveredByRunId,
    openProjectMemoryEntryStable,
  };
}
