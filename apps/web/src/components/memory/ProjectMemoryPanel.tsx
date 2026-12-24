import { useAtomValue } from "@effect/atom-react";
import {
  formatProjectMemoryErrorMessage,
  isProjectMemoryAccessIsolated,
  isProjectMemoryUnsupportedServerError,
  mergeProjectMemoryEntriesPage,
  PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE,
  canManageProjectMemory,
} from "@t3tools/client-runtime/project-memory";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_PROJECT_MEMORY_MODE,
  PROJECT_MEMORY_MODES,
  type ProjectMemoryEntry,
  type ProjectMemoryEntryId,
  type ProjectMemoryImportStrategy,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { BookMarkedIcon, LockIcon, NetworkIcon } from "lucide-react";
import { useState } from "react";

import {
  type ProjectMemoryMarkdownSubView,
  type ProjectMemoryPanelTab,
  type ProjectMemorySurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  PROJECT_MEMORY_MODE_LABELS,
  projectMemoryEnvironment,
  projectMemoryIsolationReasonLabel,
} from "../../state/projectMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { ScrollArea } from "../ui/scroll-area";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ProjectMemoryImportDialog } from "./ProjectMemoryImportDialog";
import { ProjectMemoryMarkdownView } from "./ProjectMemoryMarkdownView";
import {
  resolveFilterCounts,
  resolveFilterTabForEntry,
  type ProjectMemoryFilterTab,
} from "./projectMemoryPanel.logic";
import { ProjectMemoryStarGraph } from "./ProjectMemoryStarGraph";

const FALSE_PERMISSION_ATOM = Atom.make(false);

export interface ProjectMemoryPanelProps {
  readonly surface: ProjectMemorySurface;
  readonly threadRef: ScopedThreadRef;
  readonly isServerThread?: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
  readonly visible: boolean;
  readonly onOpenFile: (relativePath: string, revealLine?: number) => void;
  readonly onOpenDiff: (checkpointRef?: string | null) => void;
}

interface ExtraEntriesPageState {
  readonly seed: string;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly nextCursor: string | null;
}

function downloadMarkdownFile(fileName: string, markdown: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
  return true;
}

export function ProjectMemoryPanel(props: ProjectMemoryPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const resolvedEnvironmentId =
    (props.surface.environmentId as EnvironmentId | undefined) ?? props.environmentId;
  const resolvedProjectId = (props.surface.projectId as ProjectId | undefined) ?? props.projectId;
  const isServerThread = props.isServerThread ?? true;
  const threadIdInput = isServerThread ? { threadId: props.threadRef.threadId } : {};

  const canRead = useAtomValue(projectMemoryEnvironment.permissions.canRead(resolvedEnvironmentId));
  const canSetModePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canSetMode(resolvedEnvironmentId),
  );
  const canMutatePerm = useAtomValue(
    projectMemoryEnvironment.permissions.canMutate(resolvedEnvironmentId),
  );
  const canExportPreviewPerm = useAtomValue(
    resolvedProjectId
      ? projectMemoryEnvironment.permissions.canExportPreview(
          resolvedEnvironmentId,
          resolvedProjectId,
        )
      : FALSE_PERMISSION_ATOM,
  );
  const canExportManagedFilePerm = useAtomValue(
    resolvedProjectId
      ? projectMemoryEnvironment.permissions.canExportManagedFile(
          resolvedEnvironmentId,
          resolvedProjectId,
        )
      : FALSE_PERMISSION_ATOM,
  );
  const canImportPerm = useAtomValue(
    projectMemoryEnvironment.permissions.canImport(resolvedEnvironmentId),
  );

  const summaryQuery = useEnvironmentQuery(
    props.visible && canRead && resolvedProjectId
      ? projectMemoryEnvironment.summary({
          environmentId: resolvedEnvironmentId,
          input: { projectId: resolvedProjectId, ...threadIdInput },
        })
      : null,
  );
  const entriesQuery = useEnvironmentQuery(
    props.visible && canRead && resolvedProjectId
      ? projectMemoryEnvironment.entriesPage({
          environmentId: resolvedEnvironmentId,
          input: {
            projectId: resolvedProjectId,
            ...threadIdInput,
            status: "all",
            limit: 50,
          },
        })
      : null,
  );

  const shouldLoadSnapshot =
    props.visible &&
    canRead &&
    resolvedProjectId !== null &&
    isServerThread &&
    (props.surface.activeTab === "graph" || props.surface.markdownSubView === "snapshot");

  const snapshotQuery = useEnvironmentQuery(
    shouldLoadSnapshot
      ? projectMemoryEnvironment.frozenSnapshot({
          environmentId: resolvedEnvironmentId,
          input: { projectId: resolvedProjectId, threadId: props.threadRef.threadId },
        })
      : null,
  );

  const setModeCommand = useAtomCommand(projectMemoryEnvironment.setMode, { reportFailure: false });
  const archiveEntryCommand = useAtomCommand(projectMemoryEnvironment.archiveEntry, {
    reportFailure: false,
  });
  const restoreEntryCommand = useAtomCommand(projectMemoryEnvironment.restoreEntry, {
    reportFailure: false,
  });
  const restoreClearedCommand = useAtomCommand(projectMemoryEnvironment.restoreCleared, {
    reportFailure: false,
  });
  const exportMarkdownCommand = useAtomCommand(projectMemoryEnvironment.exportMarkdown, {
    reportFailure: false,
  });
  const importMarkdownCommand = useAtomCommand(projectMemoryEnvironment.importMarkdown, {
    reportFailure: false,
  });
  const listEntriesCommand = useAtomCommand(projectMemoryEnvironment.listEntries, {
    reportFailure: false,
  });

  const [filterChoice, setFilterChoice] = useState<{
    readonly focusKey: string | null;
    readonly tab: ProjectMemoryFilterTab;
  }>({ focusKey: null, tab: "DECISIONS" });
  const [searchQuery, setSearchQuery] = useState("");
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyEntryId, setBusyEntryId] = useState<ProjectMemoryEntryId | null>(null);
  const [extraPages, setExtraPages] = useState<ExtraEntriesPageState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const summary = summaryQuery.data;
  const firstPage = entriesQuery.data;
  const firstPageSeed = firstPage
    ? `${firstPage.revision}:${firstPage.generation}:${firstPage.nextCursor ?? ""}`
    : null;
  const activeExtraPages =
    firstPageSeed !== null && extraPages?.seed === firstPageSeed ? extraPages : null;

  const entries: ReadonlyArray<ProjectMemoryEntry> =
    firstPage === null
      ? []
      : activeExtraPages === null
        ? firstPage.entries
        : mergeProjectMemoryEntriesPage(firstPage.entries, activeExtraPages.entries);
  const nextCursor =
    activeExtraPages !== null ? activeExtraPages.nextCursor : (firstPage?.nextCursor ?? null);

  const access = summary?.access ?? firstPage?.access ?? snapshotQuery.data?.access ?? null;
  const serverUnsupported =
    isProjectMemoryUnsupportedServerError(summaryQuery.error) ||
    isProjectMemoryUnsupportedServerError(entriesQuery.error);
  const isolated = isProjectMemoryAccessIsolated(access) || access?.reason === "remote_environment";
  const effectiveMode: ProjectMemoryMode =
    summary?.mode ?? firstPage?.mode ?? DEFAULT_PROJECT_MEMORY_MODE;
  const revision = summary?.revision ?? firstPage?.revision ?? 0;
  const generation = summary?.generation ?? firstPage?.generation ?? 0;
  const activeCount =
    summary?.activeCount ??
    firstPage?.activeCount ??
    entries.filter((entry) => entry.status === "active").length;
  const archivedCount =
    summary?.archivedCount ??
    firstPage?.archivedCount ??
    entries.filter((entry) => entry.status === "archived").length;
  const filterCounts = resolveFilterCounts({
    entries,
    categoryCounts: summary?.categoryCounts ?? firstPage?.categoryCounts ?? null,
    archivedCount: summary?.archivedCount ?? firstPage?.archivedCount ?? null,
  });
  const categoryCounts = {
    DECISIONS: filterCounts.DECISIONS,
    LESSONS: filterCounts.LESSONS,
    INDEX: filterCounts.INDEX,
  };

  const canEditMode =
    !serverUnsupported && !isolated && canManageProjectMemory(canSetModePerm, access);
  const canMutate =
    !serverUnsupported && !isolated && canManageProjectMemory(canMutatePerm, access);
  const canExportPreview = !serverUnsupported && !isolated && canExportPreviewPerm;
  const canExportManagedFile = !serverUnsupported && !isolated && canExportManagedFilePerm;
  const canImport =
    !serverUnsupported && !isolated && canManageProjectMemory(canImportPerm, access);

  const focusEntryId = props.surface.focusEntryId ?? null;
  const focusedEntry =
    focusEntryId !== null ? (entries.find((entry) => entry.id === focusEntryId) ?? null) : null;
  const activeFilterTab: ProjectMemoryFilterTab =
    focusedEntry !== null && filterChoice.focusKey !== focusEntryId
      ? resolveFilterTabForEntry(focusedEntry)
      : filterChoice.tab;

  const updateSurface = (
    patch: Partial<{
      activeTab: ProjectMemoryPanelTab;
      markdownSubView: ProjectMemoryMarkdownSubView;
      focusEntryId: string | null;
      selectedNodeId: string | null;
    }>,
  ) => {
    useRightPanelStore.getState().updateProjectMemorySurface(props.threadRef, patch);
  };

  const reportError = (
    title: string,
    result: { readonly _tag: "Failure"; readonly cause: unknown },
  ) => {
    const error = squashAtomCommandFailure(result as never);
    toastManager.add({
      type: "error",
      title,
      description: formatProjectMemoryErrorMessage(error, messages, gt`An error occurred.`),
    });
  };

  const handleModeChange = async (nextMode: ProjectMemoryMode) => {
    if (!resolvedProjectId || !canEditMode || busyAction !== null || nextMode === effectiveMode) {
      return;
    }
    setBusyAction("mode");
    const result = await setModeCommand({
      environmentId: resolvedEnvironmentId,
      input: { projectId: resolvedProjectId, mode: nextMode },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not update project memory mode`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Project memory set to ${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[nextMode]) }}`,
    });
  };

  const handleArchiveEntry = async (entry: ProjectMemoryEntry) => {
    if (!resolvedProjectId || !canMutate || busyEntryId !== null) return;
    setBusyEntryId(entry.id);
    const result = await archiveEntryCommand({
      environmentId: resolvedEnvironmentId,
      input: {
        projectId: resolvedProjectId,
        entryId: entry.id,
        expectedRevision: revision,
        reason: "manual",
      },
    });
    setBusyEntryId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not archive memory entry`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Archived memory entry (v${{ revision: result.value.revision }})`,
    });
  };

  const handleRestoreEntry = async (entry: ProjectMemoryEntry) => {
    if (!resolvedProjectId || !canMutate || busyEntryId !== null) return;
    setBusyEntryId(entry.id);
    const result = await restoreEntryCommand({
      environmentId: resolvedEnvironmentId,
      input: {
        projectId: resolvedProjectId,
        entryId: entry.id,
        expectedRevision: revision,
      },
    });
    setBusyEntryId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not restore memory entry`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Restored memory entry (v${{ revision: result.value.revision }})`,
    });
  };

  const handleRestoreCleared = async () => {
    if (!resolvedProjectId || !canMutate || busyAction !== null) return;
    setBusyAction("restore-cleared");
    const result = await restoreClearedCommand({
      environmentId: resolvedEnvironmentId,
      input: {
        projectId: resolvedProjectId,
        expectedRevision: revision,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not restore cleared project memory`, result);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: result.value.restoredCount },
        {
          one: part`Restored ${{ count: result.value.restoredCount }} memory entry`,
          other: part`Restored ${{ count: result.value.restoredCount }} memory entries`,
        },
      )}`,
    });
  };

  const handleExport = async (writeManagedFile: boolean) => {
    if (!resolvedProjectId || busyAction !== null) return;
    setBusyAction(writeManagedFile ? "export-managed" : "export-download");
    const result = await exportMarkdownCommand({
      environmentId: resolvedEnvironmentId,
      input: {
        projectId: resolvedProjectId,
        includeArchived: true,
        writeManagedFile,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not export project memory`, result);
      }
      return;
    }
    if (writeManagedFile) {
      toastManager.add({
        type: "success",
        title: gt`Saved managed project memory Markdown`,
        description: result.value.managedRelativePath ?? result.value.managedFileName,
      });
      return;
    }
    const downloaded = downloadMarkdownFile(result.value.managedFileName, result.value.markdown);
    toastManager.add({
      type: "success",
      title: downloaded
        ? gt`Exported ${{ fileName: result.value.managedFileName }}`
        : gt`Prepared project memory Markdown export`,
    });
  };

  const handleImport = async (input: {
    readonly markdown: string;
    readonly strategy: ProjectMemoryImportStrategy;
  }): Promise<boolean> => {
    if (!resolvedProjectId || !canImport || busyAction !== null) return false;
    setBusyAction("import");
    const result = await importMarkdownCommand({
      environmentId: resolvedEnvironmentId,
      input: {
        projectId: resolvedProjectId,
        expectedRevision: revision,
        markdown: input.markdown,
        strategy: input.strategy,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not import project memory Markdown`, result);
      }
      return false;
    }
    const warningSummary =
      result.value.warnings.length > 0
        ? result.value.warnings[0]
        : gt`Added ${{ added: result.value.addedCount }}, archived ${{ archived: result.value.archivedCount }}, skipped ${{ skipped: result.value.skippedCount }}.`;
    toastManager.add({
      type: "success",
      title: gt`Imported project memory (v${{ revision: result.value.revision }})`,
      description: warningSummary,
    });
    return true;
  };

  const handleLoadMore = async () => {
    if (!resolvedProjectId || !firstPageSeed || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    const result = await listEntriesCommand({
      environmentId: resolvedEnvironmentId,
      input: {
        projectId: resolvedProjectId,
        ...threadIdInput,
        status: "all",
        cursor: nextCursor,
        limit: 50,
      },
    });
    setLoadingMore(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportError(gt`Could not load more memory entries`, result);
      }
      return;
    }
    setExtraPages((current) => {
      const priorEntries = current && current.seed === firstPageSeed ? current.entries : [];
      return {
        seed: firstPageSeed,
        entries: mergeProjectMemoryEntriesPage(priorEntries, result.value.entries),
        nextCursor: result.value.nextCursor,
      };
    });
  };

  if (!resolvedProjectId) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        <T>Open a project thread to browse project memory.</T>
      </div>
    );
  }

  const displayProjectName = props.projectName ?? gt`Project memory`;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background" data-project-memory-panel>
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <BookMarkedIcon className="size-4 shrink-0 text-success" aria-hidden />
            <span className="truncate text-sm font-medium text-foreground">
              {displayProjectName}
            </span>
            <Badge size="sm" variant="secondary">
              {gt`v${{ revision }}`}
            </Badge>
            <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
              {gt`${plural(
                { count: activeCount },
                {
                  one: part`${{ count: activeCount }} active`,
                  other: part`${{ count: activeCount }} active`,
                },
              )}`}
            </span>
          </div>

          <ToggleGroup
            variant="segmented"
            aria-label={gt`Project memory mode`}
            value={[effectiveMode]}
            disabled={!canEditMode || busyAction !== null}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "off" || next === "read-only" || next === "auto") {
                void handleModeChange(next);
              }
            }}
          >
            {PROJECT_MEMORY_MODES.map((mode) => (
              <Toggle key={mode} value={mode} data-memory-mode={mode}>
                {messages(PROJECT_MEMORY_MODE_LABELS[mode])}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToggleGroup
            variant="segmented"
            aria-label={gt`Project memory view`}
            value={[props.surface.activeTab]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "markdown" || next === "graph") {
                updateSurface({ activeTab: next });
              }
            }}
          >
            <Toggle value="markdown" data-memory-tab="markdown">
              <T>Markdown assets</T>
            </Toggle>
            <Toggle value="graph" data-memory-tab="graph">
              <NetworkIcon aria-hidden />
              <T>Star graph</T>
            </Toggle>
          </ToggleGroup>

          {entriesQuery.error && !serverUnsupported ? (
            <span className="truncate text-2xs text-destructive-foreground">
              {entriesQuery.error}
            </span>
          ) : null}
        </div>
      </div>

      {serverUnsupported ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
          data-memory-server-unsupported
        >
          <LockIcon className="size-5 text-warning" aria-hidden />
          <p className="font-medium text-foreground">
            <T>Server update required</T>
          </p>
          <p className="max-w-sm text-xs">{messages(PROJECT_MEMORY_UNSUPPORTED_SERVER_MESSAGE)}</p>
        </div>
      ) : !canRead ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
          data-memory-permission-denied
        >
          <LockIcon className="size-5 text-warning" aria-hidden />
          <p className="font-medium text-foreground">
            <T>Project memory unavailable</T>
          </p>
          <p className="max-w-sm text-xs">
            {messages(projectMemoryIsolationReasonLabel("insufficient_scope"))}
          </p>
        </div>
      ) : isolated ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
          data-memory-isolated
        >
          <LockIcon className="size-5 text-warning" aria-hidden />
          <p className="font-medium text-foreground">
            <T>Project memory isolated</T>
          </p>
          <p className="max-w-sm text-xs">
            {messages(projectMemoryIsolationReasonLabel(access?.reason))}
          </p>
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="p-3">
            {props.surface.activeTab === "graph" ? (
              <ProjectMemoryStarGraph
                projectName={displayProjectName}
                revision={revision}
                mode={effectiveMode}
                entries={entries}
                activeCount={activeCount}
                archivedCount={archivedCount}
                categoryCounts={categoryCounts}
                currentThreadId={isServerThread ? props.threadRef.threadId : null}
                frozenSnapshot={snapshotQuery.data?.snapshot ?? null}
                selectedNodeId={props.surface.selectedNodeId ?? props.surface.focusEntryId ?? null}
                canMutate={canMutate}
                busyEntryId={busyEntryId}
                onSelectNode={(nodeId) => updateSurface({ selectedNodeId: nodeId })}
                onOpenInMarkdown={(entry) => {
                  setFilterChoice({
                    focusKey: entry.id,
                    tab: resolveFilterTabForEntry(entry),
                  });
                  updateSurface({
                    activeTab: "markdown",
                    markdownSubView: "rendered",
                    focusEntryId: entry.id,
                    selectedNodeId: entry.id,
                  });
                }}
                onOpenFile={props.onOpenFile}
                onOpenDiff={props.onOpenDiff}
                onArchiveEntry={(entry) => void handleArchiveEntry(entry)}
                onRestoreEntry={(entry) => void handleRestoreEntry(entry)}
              />
            ) : (
              <ProjectMemoryMarkdownView
                projectId={resolvedProjectId}
                revision={revision}
                generation={generation}
                mode={effectiveMode}
                entries={entries}
                filterCounts={filterCounts}
                filterTab={activeFilterTab}
                onFilterTabChange={(tab) => setFilterChoice({ focusKey: focusEntryId, tab })}
                subView={props.surface.markdownSubView}
                onSubViewChange={(markdownSubView) => updateSurface({ markdownSubView })}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                focusEntryId={focusEntryId}
                frozenSnapshot={snapshotQuery.data?.snapshot ?? null}
                frozenSnapshotLoading={snapshotQuery.isPending}
                frozenSnapshotError={snapshotQuery.error}
                onRefreshSnapshot={snapshotQuery.refresh}
                canMutate={canMutate}
                canRestoreClear={summary?.canRestoreClear === true}
                canExportPreview={canExportPreview}
                canExportManagedFile={canExportManagedFile}
                canImport={canImport}
                busyAction={busyAction}
                busyEntryId={busyEntryId}
                hasMore={nextCursor !== null}
                isLoadingMore={loadingMore}
                onLoadMore={() => void handleLoadMore()}
                onLocateInGraph={(entry) =>
                  updateSurface({
                    activeTab: "graph",
                    focusEntryId: entry.id,
                    selectedNodeId: entry.id,
                  })
                }
                onArchiveEntry={(entry) => void handleArchiveEntry(entry)}
                onRestoreEntry={(entry) => void handleRestoreEntry(entry)}
                onRestoreCleared={() => void handleRestoreCleared()}
                onExportDownload={() => void handleExport(false)}
                onExportManagedFile={() => void handleExport(true)}
                onOpenImportDialog={() => setImportDialogOpen(true)}
                onOpenFile={props.onOpenFile}
                onOpenDiff={props.onOpenDiff}
              />
            )}
          </div>
        </ScrollArea>
      )}

      <ProjectMemoryImportDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        expectedRevision={revision}
        busy={busyAction === "import"}
        onSubmit={handleImport}
      />
    </div>
  );
}
