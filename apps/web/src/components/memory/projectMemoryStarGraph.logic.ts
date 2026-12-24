import {
  PROJECT_MEMORY_MAX_GRAPH_EDGES,
  PROJECT_MEMORY_MAX_GRAPH_NODES,
  type ProjectMemoryCategory,
  type ProjectMemoryEntry,
  type ProjectMemoryEntryId,
  type ProjectMemoryFrozenSnapshot,
} from "@t3tools/contracts/projectMemory";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

const STAR_GRAPH_VIEWBOX_WIDTH = 640;
const STAR_GRAPH_VIEWBOX_HEIGHT = 296;
export const STAR_GRAPH_CENTER_X = 320;
export const STAR_GRAPH_CENTER_Y = 148;
export const STAR_GRAPH_INNER_RX = 144;
export const STAR_GRAPH_INNER_RY = 76;
export const STAR_GRAPH_OUTER_RX = 256;
export const STAR_GRAPH_OUTER_RY = 114;
export const STAR_GRAPH_HIT_AREA_PADDING = 14;
export const STAR_GRAPH_CORE_NODE_ID = "core";

export type StarGraphNodeKind = "core" | "entry" | "archived" | "thread";
export type StarGraphEdgeKind = "owns" | "authored" | "reused" | "supersedes";

export interface StarGraphNode {
  readonly id: string;
  readonly kind: StarGraphNodeKind;
  readonly shortLabel: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly colorVar: string;
  readonly entryId?: ProjectMemoryEntryId;
  readonly category?: ProjectMemoryCategory;
  readonly archived?: boolean;
  readonly threadId?: ThreadId;
  readonly providerDriver?: string | null;
  readonly isCurrentThread?: boolean;
  readonly authoredEntryIds?: ReadonlyArray<ProjectMemoryEntryId>;
  readonly reusedEntryIds?: ReadonlyArray<ProjectMemoryEntryId>;
}

export interface StarGraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: StarGraphEdgeKind;
  readonly strokeVar: string;
  readonly dashArray?: string;
}

export interface StarGraphNeighborhood {
  readonly nodeIds: ReadonlySet<string>;
  readonly edgeIds: ReadonlySet<string>;
}

export interface StarGraphModel {
  readonly viewBox: string;
  readonly nodes: ReadonlyArray<StarGraphNode>;
  readonly edges: ReadonlyArray<StarGraphEdge>;
  readonly nodeById: ReadonlyMap<string, StarGraphNode>;
  readonly adjacency: ReadonlyMap<string, StarGraphNeighborhood>;
  readonly truncatedNodes: boolean;
  readonly truncatedEdges: boolean;
}

export interface BuildStarGraphInput {
  readonly projectName: string;
  readonly revision: number;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly currentThreadId?: ThreadId | null;
  readonly frozenSnapshot?: ProjectMemoryFrozenSnapshot | null;
  readonly maxNodes?: number;
  readonly maxEdges?: number;
}

const CATEGORY_SORT_ORDER: Readonly<Record<ProjectMemoryCategory, number>> = {
  DECISIONS: 0,
  LESSONS: 1,
  INDEX: 2,
};

const CATEGORY_COLOR_VAR: Readonly<Record<ProjectMemoryCategory, string>> = {
  DECISIONS: "var(--success)",
  LESSONS: "var(--warning)",
  INDEX: "var(--info)",
};

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10;
}

function truncateLabel(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function starGraphThreadNodeId(threadId: ThreadId): string {
  return `thread:${threadId}`;
}

function formatThreadShortLabel(
  providerDriver: string | null | undefined,
  threadTitle: string | null | undefined,
  threadId: ThreadId,
  isCurrentThread: boolean,
): string {
  const driverLabel =
    providerDriver && providerDriver.trim().length > 0
      ? providerDriver.trim().slice(0, 1).toUpperCase() + providerDriver.trim().slice(1, 9)
      : null;
  if (isCurrentThread && driverLabel) {
    return truncateLabel(`${driverLabel} · now`, 14);
  }
  if (driverLabel) {
    return truncateLabel(driverLabel, 12);
  }
  if (threadTitle && threadTitle.trim().length > 0) {
    return truncateLabel(threadTitle, 12);
  }
  return truncateLabel(threadId, 10);
}

function compareEntriesForGraph(left: ProjectMemoryEntry, right: ProjectMemoryEntry): number {
  if (left.status !== right.status) {
    return left.status === "active" ? -1 : 1;
  }
  const categoryDiff = CATEGORY_SORT_ORDER[left.category] - CATEGORY_SORT_ORDER[right.category];
  if (categoryDiff !== 0) return categoryDiff;
  if (left.updatedAt !== right.updatedAt) {
    return left.updatedAt > right.updatedAt ? -1 : 1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function buildProjectMemoryStarGraph(input: BuildStarGraphInput): StarGraphModel {
  const maxNodes = Math.max(
    1,
    Math.min(input.maxNodes ?? PROJECT_MEMORY_MAX_GRAPH_NODES, PROJECT_MEMORY_MAX_GRAPH_NODES),
  );
  const maxEdges = Math.max(
    0,
    Math.min(input.maxEdges ?? PROJECT_MEMORY_MAX_GRAPH_EDGES, PROJECT_MEMORY_MAX_GRAPH_EDGES),
  );

  const sortedEntries = [...input.entries].toSorted(compareEntriesForGraph);

  interface ThreadAccumulator {
    readonly threadId: ThreadId;
    providerDriver: string | null;
    threadTitle: string | null;
    readonly authoredEntryIds: ProjectMemoryEntryId[];
    readonly reusedEntryIds: ProjectMemoryEntryId[];
    readonly isCurrentThread: boolean;
  }

  const threadMap = new Map<ThreadId, ThreadAccumulator>();
  const ensureThread = (
    threadId: ThreadId,
    providerDriver: string | null,
    threadTitle: string | null,
  ): ThreadAccumulator => {
    const existing = threadMap.get(threadId);
    if (existing) {
      if (!existing.providerDriver && providerDriver) existing.providerDriver = providerDriver;
      if (!existing.threadTitle && threadTitle) existing.threadTitle = threadTitle;
      return existing;
    }
    const created: ThreadAccumulator = {
      threadId,
      providerDriver,
      threadTitle,
      authoredEntryIds: [],
      reusedEntryIds: [],
      isCurrentThread: input.currentThreadId === threadId,
    };
    threadMap.set(threadId, created);
    return created;
  };

  for (const entry of sortedEntries) {
    if (entry.source.threadId) {
      const bucket = ensureThread(
        entry.source.threadId,
        entry.source.providerDriver ?? null,
        entry.source.threadTitle ?? null,
      );
      bucket.authoredEntryIds.push(entry.id);
    }
  }

  const hasDeliveredSnapshot =
    input.currentThreadId != null &&
    input.frozenSnapshot != null &&
    input.frozenSnapshot.entryCount > 0;
  if (hasDeliveredSnapshot && input.currentThreadId) {
    const currentBucket = ensureThread(input.currentThreadId, null, null);
    for (const entry of sortedEntries) {
      if (entry.status === "active" && entry.source.threadId !== input.currentThreadId) {
        currentBucket.reusedEntryIds.push(entry.id);
      }
    }
  }

  const sortedThreads = [...threadMap.values()].toSorted((left, right) => {
    if (left.isCurrentThread !== right.isCurrentThread) {
      return left.isCurrentThread ? -1 : 1;
    }
    const weightDiff =
      right.authoredEntryIds.length +
      right.reusedEntryIds.length -
      (left.authoredEntryIds.length + left.reusedEntryIds.length);
    if (weightDiff !== 0) return weightDiff;
    return left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0;
  });

  // Allocate bounded node budget: 1 core + inner entries + outer threads.
  const remainingAfterCore = Math.max(0, maxNodes - 1);
  const desiredThreads = Math.min(
    sortedThreads.length,
    Math.max(1, Math.floor(remainingAfterCore / 3)),
  );
  const entryBudget = Math.min(
    sortedEntries.length,
    Math.max(0, remainingAfterCore - desiredThreads),
  );
  const threadBudget = Math.min(
    sortedThreads.length,
    Math.max(0, remainingAfterCore - entryBudget),
  );

  const keptEntries = sortedEntries.slice(0, entryBudget);
  const keptEntryIds = new Set(keptEntries.map((entry) => entry.id));
  const keptThreads = sortedThreads.slice(0, threadBudget);
  const truncatedNodes =
    keptEntries.length < sortedEntries.length || keptThreads.length < sortedThreads.length;

  const nodes: StarGraphNode[] = [
    {
      id: STAR_GRAPH_CORE_NODE_ID,
      kind: "core",
      shortLabel: truncateLabel(input.projectName, 12),
      title: input.projectName,
      x: STAR_GRAPH_CENTER_X,
      y: STAR_GRAPH_CENTER_Y,
      r: 22,
      colorVar: "var(--primary)",
    },
  ];

  const entryAngles = new Map<ProjectMemoryEntryId, number>();
  const entryCount = keptEntries.length;
  for (let index = 0; index < entryCount; index++) {
    const entry = keptEntries[index]!;
    // Start at -135deg so the first entries fan nicely across the upper-left and upper-right quadrants.
    const angle = -Math.PI * 0.75 + (2 * Math.PI * index) / Math.max(1, entryCount);
    entryAngles.set(entry.id, angle);
    const archived = entry.status === "archived";
    const radiusScale = archived ? 1.08 : 1;
    const x = roundCoord(STAR_GRAPH_CENTER_X + STAR_GRAPH_INNER_RX * radiusScale * Math.cos(angle));
    const y = roundCoord(STAR_GRAPH_CENTER_Y + STAR_GRAPH_INNER_RY * radiusScale * Math.sin(angle));
    nodes.push({
      id: entry.id,
      kind: archived ? "archived" : "entry",
      shortLabel: truncateLabel(entry.title, 12),
      title: entry.title,
      x,
      y,
      r: archived ? 11 : 14,
      colorVar: archived ? "var(--muted-foreground)" : CATEGORY_COLOR_VAR[entry.category],
      entryId: entry.id,
      category: entry.category,
      archived,
    });
  }

  const threadCount = keptThreads.length;
  for (let index = 0; index < threadCount; index++) {
    const thread = keptThreads[index]!;
    const angle = -Math.PI * 0.5 + (2 * Math.PI * index) / Math.max(1, threadCount);
    const x = roundCoord(STAR_GRAPH_CENTER_X + STAR_GRAPH_OUTER_RX * Math.cos(angle));
    const y = roundCoord(STAR_GRAPH_CENTER_Y + STAR_GRAPH_OUTER_RY * Math.sin(angle));
    const authored = thread.authoredEntryIds.filter((id) => keptEntryIds.has(id));
    const reused = thread.reusedEntryIds.filter((id) => keptEntryIds.has(id));
    const title =
      thread.threadTitle && thread.threadTitle.trim().length > 0
        ? thread.threadTitle
        : thread.providerDriver
          ? `${thread.providerDriver} · ${thread.threadId}`
          : thread.threadId;
    nodes.push({
      id: starGraphThreadNodeId(thread.threadId),
      kind: "thread",
      shortLabel: formatThreadShortLabel(
        thread.providerDriver,
        thread.threadTitle,
        thread.threadId,
        thread.isCurrentThread,
      ),
      title,
      x,
      y,
      r: 13,
      colorVar: "var(--info)",
      threadId: thread.threadId,
      providerDriver: thread.providerDriver,
      isCurrentThread: thread.isCurrentThread,
      authoredEntryIds: authored,
      reusedEntryIds: reused,
    });
  }

  const nodeById = new Map<string, StarGraphNode>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  const edges: StarGraphEdge[] = [];
  const edgeKeys = new Set<string>();
  let truncatedEdges = false;

  const pushEdge = (
    from: string,
    to: string,
    kind: StarGraphEdgeKind,
    strokeVar: string,
    dashArray?: string,
  ) => {
    if (!nodeById.has(from) || !nodeById.has(to) || from === to) return;
    const key = `${kind}:${from}->${to}`;
    if (edgeKeys.has(key)) return;
    if (edges.length >= maxEdges) {
      truncatedEdges = true;
      return;
    }
    edgeKeys.add(key);
    edges.push({
      id: key,
      from,
      to,
      kind,
      strokeVar,
      ...(dashArray === undefined ? {} : { dashArray }),
    });
  };

  for (const entry of keptEntries) {
    if (entry.status === "active") {
      pushEdge(STAR_GRAPH_CORE_NODE_ID, entry.id, "owns", "var(--border)");
    }
  }

  for (const entry of keptEntries) {
    if (entry.supersedesEntryId && keptEntryIds.has(entry.supersedesEntryId)) {
      pushEdge(entry.id, entry.supersedesEntryId, "supersedes", "var(--warning)", "5 3");
    }
    if (
      entry.status === "archived" &&
      entry.supersededByEntryId &&
      keptEntryIds.has(entry.supersededByEntryId)
    ) {
      pushEdge(entry.supersededByEntryId, entry.id, "supersedes", "var(--warning)", "5 3");
    }
  }

  for (const thread of keptThreads) {
    const threadNodeId = starGraphThreadNodeId(thread.threadId);
    for (const entryId of thread.authoredEntryIds) {
      if (keptEntryIds.has(entryId)) {
        pushEdge(threadNodeId, entryId, "authored", "var(--success)");
      }
    }
    for (const entryId of thread.reusedEntryIds) {
      if (keptEntryIds.has(entryId)) {
        pushEdge(entryId, threadNodeId, "reused", "var(--info)", "3 3");
      }
    }
  }

  const adjacency = new Map<string, StarGraphNeighborhood>();
  for (const node of nodes) {
    const nodeIds = new Set<string>([node.id]);
    const edgeIds = new Set<string>();
    for (const edge of edges) {
      if (edge.from === node.id || edge.to === node.id) {
        nodeIds.add(edge.from);
        nodeIds.add(edge.to);
        edgeIds.add(edge.id);
      }
    }
    adjacency.set(node.id, { nodeIds, edgeIds });
  }

  return {
    viewBox: `0 0 ${STAR_GRAPH_VIEWBOX_WIDTH} ${STAR_GRAPH_VIEWBOX_HEIGHT}`,
    nodes,
    edges,
    nodeById,
    adjacency,
    truncatedNodes,
    truncatedEdges,
  };
}

export function resolveInitialSelectedStarNodeId(
  graph: StarGraphModel,
  preferredNodeId: string | null | undefined,
): string {
  if (preferredNodeId && graph.nodeById.has(preferredNodeId)) {
    return preferredNodeId;
  }
  const firstActiveEntry = graph.nodes.find((node) => node.kind === "entry");
  if (firstActiveEntry) return firstActiveEntry.id;
  const firstEntry = graph.nodes.find((node) => node.kind === "archived");
  if (firstEntry) return firstEntry.id;
  return STAR_GRAPH_CORE_NODE_ID;
}

export interface StarGraphDomElementLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  querySelector?(selector: string): StarGraphDomElementLike | null;
  closest?(selector: string): StarGraphDomElementLike | null;
}

export interface StarGraphSvgLike {
  querySelectorAll(selector: string): Iterable<StarGraphDomElementLike>;
}

export function resolveStarGraphNodeIdFromTarget(target: unknown): string | null {
  if (target === null || typeof target !== "object") return null;
  const candidate = target as Partial<StarGraphDomElementLike>;
  const nodeGroup =
    typeof candidate.closest === "function"
      ? candidate.closest("[data-graph-node-id]")
      : typeof candidate.getAttribute === "function" &&
          candidate.getAttribute("data-graph-node-id") !== null
        ? (candidate as StarGraphDomElementLike)
        : null;
  if (!nodeGroup) return null;
  const nodeId = nodeGroup.getAttribute("data-graph-node-id");
  return nodeId && nodeId.length > 0 ? nodeId : null;
}

/**
 * Updates hover/selection attributes directly on existing SVG elements without rebuilding DOM
 * or triggering React re-renders during pointer hover.
 */
export function applyStarGraphHighlight(
  svg: StarGraphSvgLike | null,
  hoveredNodeId: string | null,
  selectedNodeId: string | null,
  adjacency: ReadonlyMap<string, StarGraphNeighborhood>,
): void {
  if (!svg) return;
  const focusId = hoveredNodeId ?? selectedNodeId;
  const neighborhood = focusId ? (adjacency.get(focusId) ?? null) : null;

  for (const edgeElement of svg.querySelectorAll("[data-graph-edge-id]")) {
    const edgeId = edgeElement.getAttribute("data-graph-edge-id");
    const inFocus = !neighborhood || (edgeId !== null && neighborhood.edgeIds.has(edgeId));
    edgeElement.setAttribute("opacity", inFocus ? "0.92" : "0.22");
    edgeElement.setAttribute("stroke-width", inFocus ? "1.8" : "1.1");
    edgeElement.setAttribute("data-highlighted", inFocus ? "true" : "false");
  }

  for (const nodeElement of svg.querySelectorAll("[data-graph-node-id]")) {
    const nodeId = nodeElement.getAttribute("data-graph-node-id");
    const inFocus = !neighborhood || (nodeId !== null && neighborhood.nodeIds.has(nodeId));
    const showHalo = nodeId !== null && (nodeId === selectedNodeId || nodeId === hoveredNodeId);
    nodeElement.setAttribute("opacity", inFocus ? "1" : "0.38");
    nodeElement.setAttribute("data-highlighted", inFocus ? "true" : "false");
    const haloElement = nodeElement.querySelector?.("[data-graph-halo]");
    if (haloElement) {
      haloElement.setAttribute("opacity", showHalo ? "1" : "0");
    }
  }
}
