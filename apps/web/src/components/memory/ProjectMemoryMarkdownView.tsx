import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectMemoryEntry,
  ProjectMemoryEntryId,
  ProjectMemoryFrozenSnapshot,
  ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileCodeIcon,
  GitCompareIcon,
  HardDriveDownloadIcon,
  NetworkIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  UploadIcon,
} from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import type { ProjectMemoryMarkdownSubView } from "../../rightPanelStore";
import { PROJECT_MEMORY_MODE_LABELS } from "../../state/projectMemory";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  ProjectMemoryPinnedBadge,
  ProjectMemoryRestoreButton,
  ProjectMemoryRollbackLockedBadge,
} from "./ProjectMemoryEntryControls";
import {
  filterProjectMemoryEntries,
  formatProjectMemoryBytes,
  formatProjectMemoryRawMarkdown,
  PROJECT_MEMORY_ARCHIVE_REASON_LABELS,
  PROJECT_MEMORY_CATEGORY_BADGE_VARIANT,
  PROJECT_MEMORY_DELIVERY_STATE_LABELS,
  PROJECT_MEMORY_FILTER_LABELS,
  PROJECT_MEMORY_FILTER_TABS,
  PROJECT_MEMORY_PROVENANCE_LABELS,
  type ProjectMemoryFilterTab,
} from "./projectMemoryPanel.logic";

const FILTER_DOT_CLASS: Readonly<Record<ProjectMemoryFilterTab, string>> = {
  DECISIONS: "bg-success",
  LESSONS: "bg-warning",
  INDEX: "bg-info",
  ARCHIVE: "bg-muted-foreground",
};

export interface ProjectMemoryMarkdownViewProps {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly mode: ProjectMemoryMode;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly filterCounts: Readonly<Record<ProjectMemoryFilterTab, number>>;
  readonly filterTab: ProjectMemoryFilterTab;
  readonly onFilterTabChange: (tab: ProjectMemoryFilterTab) => void;
  readonly subView: ProjectMemoryMarkdownSubView;
  readonly onSubViewChange: (subView: ProjectMemoryMarkdownSubView) => void;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly focusEntryId?: string | null;
  readonly frozenSnapshot: ProjectMemoryFrozenSnapshot | null;
  readonly frozenSnapshotLoading: boolean;
  readonly frozenSnapshotError: string | null;
  readonly onRefreshSnapshot: () => void;
  readonly canMutate: boolean;
  readonly canRestoreClear: boolean;
  readonly canExportPreview: boolean;
  readonly canExportManagedFile: boolean;
  readonly canImport: boolean;
  readonly busyAction: string | null;
  readonly busyEntryId: ProjectMemoryEntryId | null;
  readonly hasMore: boolean;
  readonly isLoadingMore: boolean;
  readonly onLoadMore: () => void;
  readonly onLocateInGraph: (entry: ProjectMemoryEntry) => void;
  readonly onArchiveEntry: (entry: ProjectMemoryEntry) => void;
  readonly onRestoreEntry: (entry: ProjectMemoryEntry) => void;
  readonly onRestoreCleared: () => void;
  readonly onExportDownload: () => void;
  readonly onExportManagedFile: () => void;
  readonly onOpenImportDialog: () => void;
  readonly onOpenFile: (relativePath: string, revealLine?: number) => void;
  readonly onOpenDiff: (checkpointRef?: string | null) => void;
}

export function ProjectMemoryMarkdownView(props: ProjectMemoryMarkdownViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const filteredEntries = filterProjectMemoryEntries(
    props.entries,
    props.filterTab,
    props.searchQuery,
  );
  const rawMarkdown = formatProjectMemoryRawMarkdown({
    projectId: props.projectId,
    revision: props.revision,
    generation: props.generation,
    mode: props.mode,
    entries: props.entries,
    filterTab: props.filterTab,
  });

  return (
    <div className="flex flex-col gap-3" data-project-memory-markdown-view>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex flex-wrap items-center gap-1"
          role="tablist"
          aria-label={gt`Project memory categories`}
        >
          {PROJECT_MEMORY_FILTER_TABS.map((tab) => {
            const active = props.filterTab === tab;
            const count = props.filterCounts[tab];
            return (
              <Button
                key={tab}
                size="xs"
                variant={active ? "secondary" : "ghost"}
                role="tab"
                aria-selected={active}
                data-memory-filter-tab={tab}
                onClick={() => props.onFilterTabChange(tab)}
              >
                <span className={`size-1.5 rounded-full ${FILTER_DOT_CLASS[tab]}`} aria-hidden />
                <span>{messages(PROJECT_MEMORY_FILTER_LABELS[tab])}</span>
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {count}
                </span>
              </Button>
            );
          })}
        </div>

        <ToggleGroup
          variant="segmented"
          aria-label={gt`Markdown view mode`}
          value={[props.subView]}
          onValueChange={(values) => {
            const next = values[0];
            if (next === "rendered" || next === "raw" || next === "snapshot") {
              props.onSubViewChange(next);
            }
          }}
        >
          <Toggle value="rendered" data-memory-subview="rendered">
            <T>Cards</T>
          </Toggle>
          <Toggle value="raw" data-memory-subview="raw">
            <T>Raw</T>
          </Toggle>
          <Toggle value="snapshot" data-memory-subview="snapshot">
            <T>Frozen snapshot</T>
          </Toggle>
        </ToggleGroup>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        {props.subView === "rendered" ? (
          <div className="relative min-w-40 flex-1">
            <Input
              size="compact"
              type="search"
              value={props.searchQuery}
              aria-label={gt`Filter project memory entries`}
              placeholder={gt`Filter by title, body, tag, or file…`}
              onChange={(event) => props.onSearchQueryChange(event.target.value)}
            />
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <SearchIcon className="size-3.5 shrink-0 opacity-60" aria-hidden />
            {props.subView === "raw" ? (
              <T>Managed Markdown preview for the selected category</T>
            ) : (
              <T>Read-only untrusted context frozen for this thread</T>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1">
          {props.canRestoreClear ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!props.canMutate || props.busyAction !== null}
              onClick={props.onRestoreCleared}
              data-memory-restore-cleared
            >
              <RotateCcwIcon aria-hidden />
              <T>Restore cleared</T>
            </Button>
          ) : null}
          {props.canExportPreview ? (
            <Button
              size="xs"
              variant="outline"
              disabled={props.busyAction !== null}
              onClick={props.onExportDownload}
              data-memory-export-download
            >
              <DownloadIcon aria-hidden />
              <T>Export .md</T>
            </Button>
          ) : null}
          {props.canExportManagedFile ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={props.busyAction !== null}
              onClick={props.onExportManagedFile}
              data-memory-export-managed
            >
              <HardDriveDownloadIcon aria-hidden />
              <T>Save managed</T>
            </Button>
          ) : null}
          {props.canImport ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!props.canMutate || props.busyAction !== null}
              onClick={props.onOpenImportDialog}
              data-memory-import-open
            >
              <UploadIcon aria-hidden />
              <T>Import</T>
            </Button>
          ) : null}
        </div>
      </div>

      {props.subView === "rendered" ? (
        <div className="flex flex-col gap-2" data-memory-cards-list>
          {filteredEntries.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 px-4 py-8 text-center text-xs text-muted-foreground">
              {props.searchQuery.trim().length > 0 ? (
                <T>No memory entries match your current filter.</T>
              ) : props.filterTab === "ARCHIVE" ? (
                <T>No archived project memory entries.</T>
              ) : (
                <T>No active entries in this category yet.</T>
              )}
            </div>
          ) : (
            filteredEntries.map((entry) => {
              const focused = props.focusEntryId === entry.id;
              const isArchived = entry.status === "archived";
              const isBusy = props.busyEntryId === entry.id;
              return (
                <article
                  key={entry.id}
                  data-memory-entry-id={entry.id}
                  data-memory-entry-status={entry.status}
                  data-focused={focused ? "true" : undefined}
                  className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card/60 p-3 text-xs data-[focused=true]:border-ring data-[focused=true]:ring-1 data-[focused=true]:ring-ring/40"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <Badge
                        size="sm"
                        variant={
                          isArchived
                            ? "secondary"
                            : PROJECT_MEMORY_CATEGORY_BADGE_VARIANT[entry.category]
                        }
                      >
                        {messages(PROJECT_MEMORY_FILTER_LABELS[entry.category])}
                      </Badge>
                      {entry.pinned === true ? (
                        <ProjectMemoryPinnedBadge entryId={entry.id} />
                      ) : null}
                      <span className="font-mono text-2xs text-muted-foreground">{entry.id}</span>
                      <h3 className="min-w-0 break-words font-medium text-foreground">
                        {entry.title}
                      </h3>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => props.onLocateInGraph(entry)}
                        data-memory-locate-graph={entry.id}
                      >
                        <NetworkIcon aria-hidden />
                        <T>Star graph</T>
                      </Button>
                      {entry.status === "archived" ? (
                        <ProjectMemoryRestoreButton
                          entry={entry}
                          canMutate={props.canMutate}
                          isBusy={isBusy}
                          onRestore={props.onRestoreEntry}
                        />
                      ) : (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!props.canMutate || isBusy}
                          onClick={() => props.onArchiveEntry(entry)}
                          data-memory-archive-entry={entry.id}
                        >
                          <ArchiveIcon aria-hidden />
                          <T>Archive</T>
                        </Button>
                      )}
                    </div>
                  </div>

                  <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">
                    {entry.body}
                  </p>

                  {entry.tags.length > 0 || isArchived ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {entry.status === "archived" ? (
                        <>
                          <Badge size="sm" variant="outline">
                            {messages(PROJECT_MEMORY_ARCHIVE_REASON_LABELS[entry.archiveReason])}
                          </Badge>
                          {entry.archiveReason === "rollback_reverted" ? (
                            <ProjectMemoryRollbackLockedBadge entryId={entry.id} />
                          ) : null}
                        </>
                      ) : null}
                      {entry.tags.map((tag) => (
                        <Badge key={tag} size="sm" variant="secondary">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-border/60 pt-2 text-2xs text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-1">
                      {entry.files.map((file) => (
                        <Button
                          key={`${file.relativePath}:${file.line ?? ""}`}
                          size="xs"
                          variant="ghost"
                          onClick={() => props.onOpenFile(file.relativePath, file.line)}
                          data-memory-open-file={file.relativePath}
                        >
                          <FileCodeIcon aria-hidden />
                          <Var>
                            {file.line === undefined
                              ? file.relativePath
                              : `${file.relativePath}:${file.line}`}
                          </Var>
                        </Button>
                      ))}
                      {entry.source.checkpointRef ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => props.onOpenDiff(entry.source.checkpointRef)}
                          data-memory-open-diff={entry.source.checkpointRef}
                        >
                          <GitCompareIcon aria-hidden />
                          <T>Diff</T>
                        </Button>
                      ) : null}
                    </div>
                    <span className="font-mono">
                      {messages(PROJECT_MEMORY_PROVENANCE_LABELS[entry.source.kind])}
                      {entry.source.providerDriver ? ` · ${entry.source.providerDriver}` : ""}
                      {` · v${entry.revision}`}
                    </span>
                  </div>
                </article>
              );
            })
          )}

          {props.hasMore ? (
            <div className="flex justify-center pt-1">
              <Button
                size="xs"
                variant="outline"
                disabled={props.isLoadingMore}
                onClick={props.onLoadMore}
                data-memory-load-more
              >
                {props.isLoadingMore ? <T>Loading more…</T> : <T>Load more entries</T>}
              </Button>
            </div>
          ) : null}
        </div>
      ) : props.subView === "raw" ? (
        <div className="flex flex-col gap-2" data-memory-raw-view>
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-2xs text-muted-foreground">
              {gt`v${{ revision: props.revision }} · ${{ mode: messages(PROJECT_MEMORY_MODE_LABELS[props.mode]) }}`}
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(rawMarkdown, undefined)}
              data-memory-copy-raw
            >
              {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {isCopied ? <T>Copied</T> : <T>Copy Markdown</T>}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border/70 bg-card/60 p-3 font-mono text-2xs leading-relaxed text-foreground">
            {rawMarkdown}
          </pre>
        </div>
      ) : (
        <div className="flex flex-col gap-2" data-memory-snapshot-view>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">
                <T>Thread appContext snapshot</T>
              </span>
              {props.frozenSnapshot ? (
                <>
                  <Badge size="sm" variant="info">
                    {messages(
                      PROJECT_MEMORY_DELIVERY_STATE_LABELS[props.frozenSnapshot.deliveryState],
                    )}
                  </Badge>
                  <span className="font-mono text-2xs text-muted-foreground">
                    v{props.frozenSnapshot.revision} ·{" "}
                    {formatProjectMemoryBytes(props.frozenSnapshot.byteLength)}
                  </span>
                </>
              ) : null}
            </div>
            <Button
              size="xs"
              variant="ghost"
              disabled={props.frozenSnapshotLoading}
              onClick={props.onRefreshSnapshot}
            >
              <RefreshCwIcon aria-hidden />
              <T>Refresh</T>
            </Button>
          </div>

          {props.frozenSnapshotError ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
              {props.frozenSnapshotError}
            </div>
          ) : props.frozenSnapshotLoading && !props.frozenSnapshot ? (
            <div className="rounded-lg border border-border/70 bg-card/40 px-4 py-6 text-center text-xs text-muted-foreground">
              <T>Loading frozen snapshot…</T>
            </div>
          ) : props.mode === "off" && !props.frozenSnapshot ? (
            <div className="rounded-lg border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
              <T>Project memory is turned off. No snapshot is injected into appContext.</T>
            </div>
          ) : !props.frozenSnapshot ? (
            <div className="rounded-lg border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
              <T>
                No frozen snapshot for this thread yet. A revision is frozen when the thread starts
                a turn with active project memory.
              </T>
            </div>
          ) : (
            <pre className="overflow-x-auto rounded-lg border border-border/70 bg-card/60 p-3 font-mono text-2xs leading-relaxed text-foreground">
              {props.frozenSnapshot.renderedContent}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
