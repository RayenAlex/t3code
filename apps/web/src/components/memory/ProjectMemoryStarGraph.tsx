import type {
  ProjectMemoryCategoryCounts,
  ProjectMemoryEntry,
  ProjectMemoryEntryId,
  ProjectMemoryFrozenSnapshot,
  ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  BookMarkedIcon,
  FileCodeIcon,
  FileTextIcon,
  GitCompareIcon,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useRef } from "react";

import { PROJECT_MEMORY_MODE_LABELS } from "../../state/projectMemory";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  ProjectMemoryPinnedBadge,
  ProjectMemoryRestoreButton,
  ProjectMemoryRollbackLockedBadge,
} from "./ProjectMemoryEntryControls";
import {
  formatProjectMemoryEntryMarkdown,
  PROJECT_MEMORY_ARCHIVE_REASON_LABELS,
  PROJECT_MEMORY_CATEGORY_BADGE_VARIANT,
  PROJECT_MEMORY_CATEGORY_LABELS,
  PROJECT_MEMORY_PROVENANCE_LABELS,
} from "./projectMemoryPanel.logic";
import {
  applyStarGraphHighlight,
  buildProjectMemoryStarGraph,
  resolveInitialSelectedStarNodeId,
  resolveStarGraphNodeIdFromTarget,
  STAR_GRAPH_CENTER_X,
  STAR_GRAPH_CENTER_Y,
  STAR_GRAPH_HIT_AREA_PADDING,
  STAR_GRAPH_INNER_RX,
  STAR_GRAPH_INNER_RY,
  STAR_GRAPH_OUTER_RX,
  STAR_GRAPH_OUTER_RY,
} from "./projectMemoryStarGraph.logic";

export interface ProjectMemoryStarGraphProps {
  readonly projectName: string;
  readonly revision: number;
  readonly mode: ProjectMemoryMode;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly activeCount: number;
  readonly archivedCount: number;
  readonly categoryCounts: ProjectMemoryCategoryCounts;
  readonly currentThreadId?: ThreadId | null;
  readonly frozenSnapshot?: ProjectMemoryFrozenSnapshot | null;
  readonly selectedNodeId?: string | null;
  readonly canMutate: boolean;
  readonly busyEntryId?: ProjectMemoryEntryId | null;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onOpenInMarkdown: (entry: ProjectMemoryEntry) => void;
  readonly onOpenFile: (relativePath: string, revealLine?: number) => void;
  readonly onOpenDiff: (checkpointRef?: string | null) => void;
  readonly onArchiveEntry: (entry: ProjectMemoryEntry) => void;
  readonly onRestoreEntry: (entry: ProjectMemoryEntry) => void;
}

export function ProjectMemoryStarGraph(props: ProjectMemoryStarGraphProps) {
  const gt = useGT();
  const messages = useMessages();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const hoveredNodeIdRef = useRef<string | null>(null);

  const graph = buildProjectMemoryStarGraph({
    projectName: props.projectName,
    revision: props.revision,
    entries: props.entries,
    currentThreadId: props.currentThreadId ?? null,
    frozenSnapshot: props.frozenSnapshot ?? null,
  });

  const activeSelectedId = resolveInitialSelectedStarNodeId(graph, props.selectedNodeId);
  const selectedNeighborhood = graph.adjacency.get(activeSelectedId) ?? null;
  const selectedNode = graph.nodeById.get(activeSelectedId) ?? graph.nodes[0]!;

  const entryById = new Map<ProjectMemoryEntryId, ProjectMemoryEntry>();
  for (const entry of props.entries) {
    entryById.set(entry.id, entry);
  }
  const selectedEntry = selectedNode.entryId ? (entryById.get(selectedNode.entryId) ?? null) : null;

  const handleSvgMouseOver = (event: MouseEvent<SVGSVGElement>) => {
    const nextHoveredId = resolveStarGraphNodeIdFromTarget(event.target);
    if (nextHoveredId === hoveredNodeIdRef.current) return;
    hoveredNodeIdRef.current = nextHoveredId;
    applyStarGraphHighlight(svgRef.current, nextHoveredId, activeSelectedId, graph.adjacency);
  };

  const handleSvgMouseLeave = () => {
    if (hoveredNodeIdRef.current === null) return;
    hoveredNodeIdRef.current = null;
    applyStarGraphHighlight(svgRef.current, null, activeSelectedId, graph.adjacency);
  };

  const handleSvgClick = (event: MouseEvent<SVGSVGElement>) => {
    const clickedNodeId = resolveStarGraphNodeIdFromTarget(event.target);
    if (!clickedNodeId) return;
    event.stopPropagation();
    hoveredNodeIdRef.current = null;
    props.onSelectNode(clickedNodeId);
  };

  const handleSvgKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const focusedNodeId = resolveStarGraphNodeIdFromTarget(event.target);
    if (!focusedNodeId) return;
    event.preventDefault();
    hoveredNodeIdRef.current = null;
    props.onSelectNode(focusedNodeId);
  };

  const nodeCount = graph.nodes.length;
  const edgeCount = graph.edges.length;
  const coreSummarySnippet = [
    `# ${props.projectName} (v${props.revision})`,
    `- Mode: ${props.mode}`,
    `- Active: ${props.activeCount} (DECISIONS ${props.categoryCounts.DECISIONS}, LESSONS ${props.categoryCounts.LESSONS}, INDEX ${props.categoryCounts.INDEX})`,
    `- Archived: ${props.archivedCount}`,
  ].join("\n");

  const authoredEntries =
    selectedNode.kind === "thread"
      ? (selectedNode.authoredEntryIds ?? [])
          .map((id) => entryById.get(id))
          .filter((entry): entry is ProjectMemoryEntry => entry !== undefined)
      : [];
  const reusedEntries =
    selectedNode.kind === "thread"
      ? (selectedNode.reusedEntryIds ?? [])
          .map((id) => entryById.get(id))
          .filter((entry): entry is ProjectMemoryEntry => entry !== undefined)
      : [];

  return (
    <div className="flex flex-col gap-3" data-project-memory-star-graph>
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-success" aria-hidden />
            <T>Decisions / Authored</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-warning" aria-hidden />
            <T>Lessons / Supersedes</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-info" aria-hidden />
            <T>Index / Reused</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-muted-foreground" aria-hidden />
            <T>Archived</T>
          </span>
        </div>
        <span className="font-mono tabular-nums">
          {gt`${plural(
            { nodes: nodeCount },
            {
              one: part`${{ nodes: nodeCount }} node`,
              other: part`${{ nodes: nodeCount }} nodes`,
            },
          )} · ${plural(
            { links: edgeCount },
            {
              one: part`${{ links: edgeCount }} link`,
              other: part`${{ links: edgeCount }} links`,
            },
          )}`}
        </span>
      </div>

      <div className="overflow-hidden rounded-lg border border-border/70 bg-card/50">
        <svg
          ref={svgRef}
          viewBox={graph.viewBox}
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={gt`Project memory star-link topology`}
          data-star-graph-svg
          className="block h-auto w-full select-none"
          onMouseOver={handleSvgMouseOver}
          onMouseLeave={handleSvgMouseLeave}
          onClick={handleSvgClick}
          onKeyDown={handleSvgKeyDown}
        >
          <ellipse
            cx={STAR_GRAPH_CENTER_X}
            cy={STAR_GRAPH_CENTER_Y}
            rx={STAR_GRAPH_INNER_RX}
            ry={STAR_GRAPH_INNER_RY}
            fill="none"
            stroke="var(--border)"
            strokeOpacity="0.65"
            strokeDasharray="2 5"
            pointerEvents="none"
          />
          <ellipse
            cx={STAR_GRAPH_CENTER_X}
            cy={STAR_GRAPH_CENTER_Y}
            rx={STAR_GRAPH_OUTER_RX}
            ry={STAR_GRAPH_OUTER_RY}
            fill="none"
            stroke="var(--border)"
            strokeOpacity="0.4"
            strokeDasharray="2 6"
            pointerEvents="none"
          />

          {graph.edges.map((edge) => {
            const fromNode = graph.nodeById.get(edge.from);
            const toNode = graph.nodeById.get(edge.to);
            if (!fromNode || !toNode) return null;
            const inFocus = !selectedNeighborhood || selectedNeighborhood.edgeIds.has(edge.id);
            return (
              <line
                key={edge.id}
                data-graph-edge-id={edge.id}
                data-edge-kind={edge.kind}
                data-highlighted={inFocus ? "true" : "false"}
                x1={fromNode.x}
                y1={fromNode.y}
                x2={toNode.x}
                y2={toNode.y}
                stroke={edge.strokeVar}
                strokeWidth={inFocus ? 1.8 : 1.1}
                strokeDasharray={edge.dashArray}
                opacity={inFocus ? 0.92 : 0.22}
                pointerEvents="none"
              />
            );
          })}

          {graph.nodes.map((node) => {
            const inFocus = !selectedNeighborhood || selectedNeighborhood.nodeIds.has(node.id);
            const isSelected = node.id === activeSelectedId;
            const hitRadius = node.r + STAR_GRAPH_HIT_AREA_PADDING;
            return (
              <g
                key={node.id}
                data-graph-node-id={node.id}
                data-node-kind={node.kind}
                data-highlighted={inFocus ? "true" : "false"}
                opacity={inFocus ? 1 : 0.38}
                role="button"
                tabIndex={0}
                aria-label={node.title}
                aria-pressed={isSelected}
                className="cursor-pointer outline-none"
              >
                <circle
                  cx={node.x}
                  cy={node.y}
                  r={hitRadius}
                  fill="transparent"
                  pointerEvents="all"
                  data-graph-hit-area="true"
                />
                <circle
                  data-graph-halo="true"
                  cx={node.x}
                  cy={node.y}
                  r={node.r + 5}
                  fill="none"
                  stroke="var(--ring)"
                  strokeWidth={1.8}
                  opacity={isSelected ? 1 : 0}
                  pointerEvents="none"
                />
                {node.kind === "thread" ? (
                  <rect
                    x={node.x - node.r}
                    y={node.y - node.r}
                    width={node.r * 2}
                    height={node.r * 2}
                    rx={5}
                    fill="var(--card)"
                    stroke={node.colorVar}
                    strokeWidth={isSelected ? 2.4 : 1.7}
                    pointerEvents="none"
                  />
                ) : (
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={node.r}
                    fill={`color-mix(in srgb, ${node.colorVar} 16%, var(--card))`}
                    stroke={node.colorVar}
                    strokeWidth={isSelected ? 2.4 : 1.7}
                    strokeDasharray={node.archived ? "3 3" : undefined}
                    pointerEvents="none"
                  />
                )}
                <text
                  x={node.x}
                  y={node.y + node.r + 13}
                  textAnchor="middle"
                  fill="var(--foreground)"
                  fontSize="10.5"
                  fontWeight={isSelected ? "600" : "500"}
                  pointerEvents="none"
                >
                  {node.shortLabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {graph.truncatedNodes || graph.truncatedEdges ? (
        <p className="text-2xs text-muted-foreground">
          <T>
            Showing the most recent bounded topology slice to keep rendering fast and deterministic.
          </T>
        </p>
      ) : null}

      <div
        className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-card/60 p-3 text-xs"
        data-star-graph-inspector
        data-selected-node-id={selectedNode.id}
      >
        {selectedEntry ? (
          <>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <Badge
                  size="sm"
                  variant={
                    selectedEntry.status === "archived"
                      ? "secondary"
                      : PROJECT_MEMORY_CATEGORY_BADGE_VARIANT[selectedEntry.category]
                  }
                >
                  {messages(PROJECT_MEMORY_CATEGORY_LABELS[selectedEntry.category])}
                </Badge>
                {selectedEntry.pinned === true ? (
                  <ProjectMemoryPinnedBadge entryId={selectedEntry.id} />
                ) : null}
                {selectedEntry.status === "archived" ? (
                  <>
                    <Badge size="sm" variant="outline">
                      {messages(PROJECT_MEMORY_ARCHIVE_REASON_LABELS[selectedEntry.archiveReason])}
                    </Badge>
                    {selectedEntry.archiveReason === "rollback_reverted" ? (
                      <ProjectMemoryRollbackLockedBadge entryId={selectedEntry.id} />
                    ) : null}
                  </>
                ) : null}
                <span className="font-mono text-2xs text-muted-foreground">{selectedEntry.id}</span>
                <strong className="min-w-0 break-words text-foreground">
                  {selectedEntry.title}
                </strong>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  size="xs"
                  variant="default"
                  onClick={() => props.onOpenInMarkdown(selectedEntry)}
                >
                  <FileTextIcon aria-hidden />
                  <T>Open in Markdown</T>
                </Button>
                {selectedEntry.status === "archived" ? (
                  <ProjectMemoryRestoreButton
                    entry={selectedEntry}
                    canMutate={props.canMutate}
                    isBusy={props.busyEntryId === selectedEntry.id}
                    onRestore={props.onRestoreEntry}
                  />
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!props.canMutate || props.busyEntryId === selectedEntry.id}
                    onClick={() => props.onArchiveEntry(selectedEntry)}
                  >
                    <ArchiveIcon aria-hidden />
                    <T>Archive</T>
                  </Button>
                )}
              </div>
            </div>

            <p className="whitespace-pre-wrap text-muted-foreground">{selectedEntry.body}</p>

            <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              <span>{messages(PROJECT_MEMORY_PROVENANCE_LABELS[selectedEntry.source.kind])}</span>
              {selectedEntry.source.providerDriver ? (
                <span className="font-mono">· {selectedEntry.source.providerDriver}</span>
              ) : null}
              {selectedEntry.files.map((file) => (
                <Button
                  key={`${file.relativePath}:${file.line ?? ""}`}
                  size="xs"
                  variant="ghost"
                  onClick={() => props.onOpenFile(file.relativePath, file.line)}
                >
                  <FileCodeIcon aria-hidden />
                  <Var>
                    {file.line === undefined
                      ? file.relativePath
                      : `${file.relativePath}:${file.line}`}
                  </Var>
                </Button>
              ))}
              {selectedEntry.source.checkpointRef ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => props.onOpenDiff(selectedEntry.source.checkpointRef)}
                >
                  <GitCompareIcon aria-hidden />
                  <T>Diff</T>
                </Button>
              ) : null}
            </div>

            <pre className="overflow-x-auto rounded-md border border-border/60 bg-background/80 p-2.5 font-mono text-2xs leading-relaxed text-foreground">
              {formatProjectMemoryEntryMarkdown(selectedEntry)}
            </pre>
          </>
        ) : selectedNode.kind === "thread" ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Badge size="sm" variant="info">
                  {selectedNode.providerDriver ?? gt`Thread`}
                </Badge>
                {selectedNode.isCurrentThread ? (
                  <Badge size="sm" variant="success">
                    <T>Current thread</T>
                  </Badge>
                ) : null}
                <strong className="truncate text-foreground">{selectedNode.title}</strong>
              </div>
              {selectedNode.threadId ? (
                <span className="font-mono text-2xs text-muted-foreground">
                  {selectedNode.threadId}
                </span>
              ) : null}
            </div>

            {authoredEntries.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-2xs font-medium text-muted-foreground">
                  <T>Authored memory entries</T>
                </span>
                <div className="flex flex-wrap gap-1">
                  {authoredEntries.map((entry) => (
                    <Button
                      key={entry.id}
                      size="xs"
                      variant="outline"
                      onClick={() => props.onSelectNode(entry.id)}
                    >
                      <Var>{entry.title}</Var>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            {reusedEntries.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-2xs font-medium text-muted-foreground">
                  <T>Reused via frozen snapshot</T>
                </span>
                <div className="flex flex-wrap gap-1">
                  {reusedEntries.map((entry) => (
                    <Button
                      key={entry.id}
                      size="xs"
                      variant="ghost"
                      onClick={() => props.onOpenInMarkdown(entry)}
                    >
                      <Var>{entry.title}</Var>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            {authoredEntries.length === 0 && reusedEntries.length === 0 ? (
              <p className="text-muted-foreground">
                <T>No linked memory entries recorded for this thread yet.</T>
              </p>
            ) : null}
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <BookMarkedIcon className="size-3.5 text-success" aria-hidden />
                <strong className="text-foreground">
                  <T>
                    <Var>{props.projectName}</Var> project core
                  </T>
                </strong>
                <Badge size="sm" variant="secondary">
                  {gt`v${{ revision: props.revision }}`}
                </Badge>
                <Badge size="sm" variant="outline">
                  {messages(PROJECT_MEMORY_MODE_LABELS[props.mode])}
                </Badge>
              </div>
            </div>
            <p className="text-muted-foreground">
              <T>
                Central project memory store shared across authorized local threads and providers.
              </T>
            </p>
            <pre className="overflow-x-auto rounded-md border border-border/60 bg-background/80 p-2.5 font-mono text-2xs leading-relaxed text-foreground">
              {coreSummarySnippet}
            </pre>
          </>
        )}
      </div>
    </div>
  );
}
