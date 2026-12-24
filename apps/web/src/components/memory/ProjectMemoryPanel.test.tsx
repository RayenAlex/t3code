import {
  CheckpointRef,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ProjectMemoryEntryId,
  type ProjectMemoryActiveEntry,
  type ProjectMemoryArchivedEntry,
  type ProjectMemoryEntry,
  type ProjectMemoryFrozenSnapshot,
  type ProjectMemoryListEntriesResult,
  type ProjectMemorySummary,
} from "@t3tools/contracts/projectMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react")>();
  const resolveGt = (first: unknown, ...rest: unknown[]) => {
    if (Array.isArray(first) || typeof first === "string") {
      return actual.mSource((actual.msg as (...args: unknown[]) => never)(first, ...rest));
    }
    return (strings: TemplateStringsArray, ...values: unknown[]) =>
      actual.mSource(
        (actual.msg as (options: unknown) => (...args: unknown[]) => never)(first)(
          strings,
          ...values,
        ),
      );
  };
  return {
    ...actual,
    T: ({ children }: { readonly children?: ReactNode }) => children ?? null,
    Var: ({ children }: { readonly children?: ReactNode }) => children ?? null,
    useGT: () => resolveGt,
    useMessages: () => actual.mSource,
  };
});

const panelMocks = vi.hoisted(() => ({
  canRead: true,
  canSetMode: true,
  canMutate: true,
  canExportPreview: true,
  canExportManagedFile: true,
  canImport: true,
  summary: null as ProjectMemorySummary | null,
  entriesPage: null as ProjectMemoryListEntriesResult | null,
  snapshot: null as ProjectMemoryFrozenSnapshot | null,
  commandRunner: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === "perm:read") return panelMocks.canRead;
    if (atom === "perm:set-mode") return panelMocks.canSetMode;
    if (atom === "perm:mutate") return panelMocks.canMutate;
    if (atom === "perm:export-preview") return panelMocks.canExportPreview;
    if (atom === "perm:export-managed") return panelMocks.canExportManagedFile;
    if (atom === "perm:import") return panelMocks.canImport;
    return false;
  },
}));

vi.mock("../../state/projectMemory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/projectMemory")>();
  return {
    ...actual,
    projectMemoryEnvironment: {
      summary: () => "query:summary",
      entriesPage: () => "query:entries",
      frozenSnapshot: () => "query:snapshot",
      setMode: { label: "setMode" },
      archiveEntry: { label: "archiveEntry" },
      restoreEntry: { label: "restoreEntry" },
      restoreCleared: { label: "restoreCleared" },
      exportMarkdown: { label: "exportMarkdown" },
      importMarkdown: { label: "importMarkdown" },
      listEntries: { label: "listEntries" },
      permissions: {
        canRead: () => "perm:read",
        canSetMode: () => "perm:set-mode",
        canMutate: () => "perm:mutate",
        canExportPreview: () => "perm:export-preview",
        canExportManagedFile: () => "perm:export-managed",
        canImport: () => "perm:import",
      },
    },
  };
});

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => {
    if (atom === "query:summary") {
      return {
        data: panelMocks.summary,
        dataUpdatedAt: 1,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: panelMocks.summary !== null,
        refresh: () => {},
      };
    }
    if (atom === "query:entries") {
      return {
        data: panelMocks.entriesPage,
        dataUpdatedAt: 1,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: panelMocks.entriesPage !== null,
        refresh: () => {},
      };
    }
    if (atom === "query:snapshot") {
      return {
        data:
          panelMocks.snapshot === null
            ? null
            : {
                projectId: panelMocks.snapshot.projectId,
                threadId: panelMocks.snapshot.threadId,
                mode: panelMocks.summary?.mode ?? "auto",
                access: panelMocks.summary?.access ?? { decision: "allowed", reason: null },
                snapshot: panelMocks.snapshot,
              },
        dataUpdatedAt: 1,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
        refresh: () => {},
      };
    }
    return {
      data: null,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: false,
      refresh: () => {},
    };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => panelMocks.commandRunner,
}));

import { projectMemorySurface } from "../../rightPanelStore";
import { ProjectMemoryMarkdownView } from "./ProjectMemoryMarkdownView";
import { ProjectMemoryPanel } from "./ProjectMemoryPanel";
import {
  filterProjectMemoryEntries,
  formatProjectMemoryEntryMarkdown,
  formatProjectMemoryRawMarkdown,
  resolveFilterCounts,
  resolveFilterTabForEntry,
} from "./projectMemoryPanel.logic";
import { ProjectMemoryStarGraph } from "./ProjectMemoryStarGraph";
import {
  applyStarGraphHighlight,
  buildProjectMemoryStarGraph,
  resolveStarGraphNodeIdFromTarget,
  STAR_GRAPH_CORE_NODE_ID,
  STAR_GRAPH_HIT_AREA_PADDING,
  starGraphThreadNodeId,
  type StarGraphDomElementLike,
  type StarGraphSvgLike,
} from "./projectMemoryStarGraph.logic";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("proj-t3code");
const THREAD_CLAUDE = ThreadId.make("thread-claude-42");
const THREAD_GEMINI = ThreadId.make("thread-gemini-58");
const PROVIDER_CLAUDE = ProviderInstanceId.make("provider-claude");
const NOW = IsoDateTime.make("2026-12-06T01:00:00.000Z");

function makeActiveEntry(
  overrides: Partial<ProjectMemoryActiveEntry> & {
    readonly id: ProjectMemoryEntryId;
    readonly category: ProjectMemoryActiveEntry["category"];
    readonly title: string;
    readonly body: string;
  },
): ProjectMemoryActiveEntry {
  return {
    projectId: PROJECT_ID,
    tags: [],
    files: [],
    source: {
      kind: "capture",
      projectId: PROJECT_ID,
      threadId: THREAD_CLAUDE,
      runId: RunId.make("run-1"),
      checkpointRef: CheckpointRef.make("cp-123"),
      providerDriver: "claude",
      providerInstanceId: PROVIDER_CLAUDE,
      threadTitle: "Architecture decision thread",
      capturedAt: NOW,
    },
    revision: 14,
    generation: 1,
    createdAt: NOW,
    updatedAt: NOW,
    status: "active",
    ...overrides,
  };
}

function makeArchivedEntry(
  overrides: Partial<ProjectMemoryArchivedEntry> & {
    readonly id: ProjectMemoryEntryId;
    readonly category: ProjectMemoryArchivedEntry["category"];
    readonly title: string;
    readonly body: string;
  },
): ProjectMemoryArchivedEntry {
  return {
    projectId: PROJECT_ID,
    tags: [],
    files: [],
    source: {
      kind: "manual",
      projectId: PROJECT_ID,
      threadId: THREAD_CLAUDE,
      providerDriver: "claude",
      capturedAt: NOW,
    },
    revision: 10,
    generation: 1,
    createdAt: NOW,
    updatedAt: NOW,
    status: "archived",
    archivedAt: NOW,
    archiveReason: "superseded",
    ...overrides,
  };
}

function createFixtureEntries(): ReadonlyArray<ProjectMemoryEntry> {
  const decisionId = ProjectMemoryEntryId.make("D-8f3a");
  const archivedId = ProjectMemoryEntryId.make("D-3d11");
  const lessonId = ProjectMemoryEntryId.make("L-4e1b");
  const indexId = ProjectMemoryEntryId.make("I-901a");

  return [
    makeActiveEntry({
      id: decisionId,
      category: "DECISIONS",
      title: "SQLite authoritative store",
      body: "Commit active and archived project memory rows inside one short SQLite transaction.",
      tags: ["sqlite", "cas"],
      files: [{ relativePath: "apps/server/src/projectMemory/ProjectMemoryService.ts", line: 42 }],
      supersedesEntryId: archivedId,
    }),
    makeActiveEntry({
      id: lessonId,
      category: "LESSONS",
      title: "Codex 4KB untrusted chunk cap",
      body: "Escape XML delimiters before measuring UTF-8 byte boundaries.",
      tags: ["codex"],
      files: [
        { relativePath: "apps/server/src/projectMemory/ProjectMemoryMarkdown.ts", line: 460 },
      ],
      source: {
        kind: "explicit_note",
        projectId: PROJECT_ID,
        threadId: THREAD_GEMINI,
        providerDriver: "gemini",
        threadTitle: "Current delivery thread",
        checkpointRef: CheckpointRef.make("cp-456"),
        capturedAt: NOW,
      },
    }),
    makeActiveEntry({
      id: indexId,
      category: "INDEX",
      title: "Right panel surface anchors",
      body: "RightPanelSurfaceContent lazy-loads ProjectMemoryPanel.",
      files: [
        { relativePath: "apps/web/src/components/chat/RightPanelSurfaceContent.tsx", line: 42 },
      ],
      source: {
        kind: "capture",
        projectId: PROJECT_ID,
        threadId: THREAD_GEMINI,
        providerDriver: "gemini",
        threadTitle: "Current delivery thread",
        capturedAt: NOW,
      },
    }),
    makeArchivedEntry({
      id: archivedId,
      category: "DECISIONS",
      title: "Legacy multi-file JSON draft",
      body: "Superseded by SQLite single-transaction storage.",
      supersededByEntryId: decisionId,
    }),
  ];
}

function createFrozenSnapshot(): ProjectMemoryFrozenSnapshot {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    threadId: THREAD_GEMINI,
    providerInstanceId: PROVIDER_CLAUDE,
    revision: 14,
    generation: 1,
    deliveryState: "accepted",
    entryCount: 3,
    byteLength: 256,
    renderedContent:
      '<project-memory untrusted="true" project-id="proj-t3code" revision="14" generation="1">\n## DECISIONS\n- [D-8f3a] SQLite authoritative store\n</project-memory>',
    frozenAt: NOW,
    lastDeliveredAt: NOW,
  };
}

function renderMarkup(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

class FakeSvgElement implements StarGraphDomElementLike {
  readonly attrs = new Map<string, string>();
  readonly children: FakeSvgElement[] = [];
  parent: FakeSvgElement | null = null;

  constructor(initialAttrs: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(initialAttrs)) {
      this.attrs.set(key, value);
    }
  }

  appendChild(child: FakeSvgElement): FakeSvgElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  querySelector(selector: string): FakeSvgElement | null {
    const attrName = selector.slice(1, -1);
    for (const child of this.children) {
      if (child.attrs.has(attrName)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  closest(selector: string): FakeSvgElement | null {
    const attrName = selector.slice(1, -1);
    let cursor: FakeSvgElement | null = this;
    while (cursor !== null) {
      if (cursor.attrs.has(attrName)) return cursor;
      cursor = cursor.parent;
    }
    return null;
  }
}

beforeEach(() => {
  const entries = createFixtureEntries();
  panelMocks.canRead = true;
  panelMocks.canSetMode = true;
  panelMocks.canMutate = true;
  panelMocks.canExportPreview = true;
  panelMocks.canExportManagedFile = true;
  panelMocks.canImport = true;
  panelMocks.commandRunner.mockReset();
  panelMocks.summary = {
    projectId: PROJECT_ID,
    mode: "auto",
    modeOrigin: "project",
    explicitOff: false,
    revision: 14,
    generation: 1,
    activeCount: 3,
    archivedCount: 1,
    categoryCounts: { DECISIONS: 1, LESSONS: 1, INDEX: 1 },
    canRestoreClear: false,
    access: { decision: "allowed", reason: null },
    updatedAt: NOW,
  };
  panelMocks.entriesPage = {
    projectId: PROJECT_ID,
    mode: "auto",
    modeOrigin: "project",
    revision: 14,
    generation: 1,
    entries,
    nextCursor: null,
    totalCount: entries.length,
    activeCount: 3,
    archivedCount: 1,
    categoryCounts: { DECISIONS: 1, LESSONS: 1, INDEX: 1 },
    truncated: false,
    access: { decision: "allowed", reason: null },
    updatedAt: NOW,
  };
  panelMocks.snapshot = createFrozenSnapshot();
});

describe("projectMemoryStarGraph.logic", () => {
  it("builds a deterministic dual-ring topology with owns, authored, reused, and supersedes links", () => {
    const entries = createFixtureEntries();
    const snapshot = createFrozenSnapshot();
    const first = buildProjectMemoryStarGraph({
      projectName: "T3 Code",
      revision: 14,
      entries,
      currentThreadId: THREAD_GEMINI,
      frozenSnapshot: snapshot,
    });
    const second = buildProjectMemoryStarGraph({
      projectName: "T3 Code",
      revision: 14,
      entries,
      currentThreadId: THREAD_GEMINI,
      frozenSnapshot: snapshot,
    });

    expect(first.nodes).toEqual(second.nodes);
    expect(first.edges).toEqual(second.edges);
    expect(first.nodeById.get(STAR_GRAPH_CORE_NODE_ID)?.kind).toBe("core");
    expect(first.nodeById.get("D-8f3a")?.kind).toBe("entry");
    expect(first.nodeById.get("D-3d11")?.kind).toBe("archived");
    expect(first.nodeById.get(starGraphThreadNodeId(THREAD_CLAUDE))?.kind).toBe("thread");
    expect(first.nodeById.get(starGraphThreadNodeId(THREAD_GEMINI))?.isCurrentThread).toBe(true);

    const edgeKinds = new Set(first.edges.map((edge) => edge.kind));
    expect(edgeKinds).toEqual(new Set(["owns", "authored", "reused", "supersedes"]));
    expect(
      first.edges.some(
        (edge) =>
          edge.kind === "reused" &&
          edge.from === "D-8f3a" &&
          edge.to === starGraphThreadNodeId(THREAD_GEMINI),
      ),
    ).toBe(true);
    expect(
      first.edges.some(
        (edge) => edge.kind === "supersedes" && edge.from === "D-8f3a" && edge.to === "D-3d11",
      ),
    ).toBe(true);
  });

  it("enforces bounded node and edge limits cleanly", () => {
    const entries = createFixtureEntries();
    const bounded = buildProjectMemoryStarGraph({
      projectName: "T3 Code",
      revision: 14,
      entries,
      currentThreadId: THREAD_GEMINI,
      frozenSnapshot: createFrozenSnapshot(),
      maxNodes: 3,
      maxEdges: 2,
    });

    expect(bounded.nodes.length).toBeLessThanOrEqual(3);
    expect(bounded.edges.length).toBeLessThanOrEqual(2);
    expect(bounded.truncatedNodes).toBe(true);
  });

  it("updates hover attributes in place without rebuilding DOM and delegates hit-area clicks", () => {
    const entries = createFixtureEntries();
    const graph = buildProjectMemoryStarGraph({
      projectName: "T3 Code",
      revision: 14,
      entries,
      currentThreadId: THREAD_GEMINI,
      frozenSnapshot: createFrozenSnapshot(),
    });

    const edgeElements = graph.edges.map(
      (edge) =>
        new FakeSvgElement({
          "data-graph-edge-id": edge.id,
          opacity: "0.92",
          "stroke-width": "1.8",
        }),
    );
    const nodeElements = graph.nodes.map((node) => {
      const group = new FakeSvgElement({ "data-graph-node-id": node.id, opacity: "1" });
      group.appendChild(new FakeSvgElement({ "data-graph-hit-area": "true" }));
      group.appendChild(new FakeSvgElement({ "data-graph-halo": "true", opacity: "0" }));
      return group;
    });
    const fakeSvg: StarGraphSvgLike = {
      querySelectorAll(selector) {
        if (selector === "[data-graph-edge-id]") return edgeElements;
        if (selector === "[data-graph-node-id]") return nodeElements;
        return [];
      },
    };

    const decisionGroup = nodeElements.find(
      (el) => el.getAttribute("data-graph-node-id") === "D-8f3a",
    )!;
    const hitAreaChild = decisionGroup.children[0]!;
    expect(resolveStarGraphNodeIdFromTarget(hitAreaChild)).toBe("D-8f3a");
    expect(resolveStarGraphNodeIdFromTarget(new FakeSvgElement())).toBeNull();

    applyStarGraphHighlight(fakeSvg, "D-3d11", "D-8f3a", graph.adjacency);

    const archivedGroup = nodeElements.find(
      (el) => el.getAttribute("data-graph-node-id") === "D-3d11",
    )!;
    const unrelatedGroup = nodeElements.find(
      (el) => el.getAttribute("data-graph-node-id") === "I-901a",
    )!;
    expect(archivedGroup.getAttribute("opacity")).toBe("1");
    expect(archivedGroup.querySelector("[data-graph-halo]")?.getAttribute("opacity")).toBe("1");
    expect(decisionGroup.getAttribute("opacity")).toBe("1");
    expect(unrelatedGroup.getAttribute("opacity")).toBe("0.38");

    // Clearing hover restores highlight to the selected node using the exact same DOM elements.
    applyStarGraphHighlight(fakeSvg, null, "D-8f3a", graph.adjacency);
    expect(decisionGroup.querySelector("[data-graph-halo]")?.getAttribute("opacity")).toBe("1");
    expect(archivedGroup.querySelector("[data-graph-halo]")?.getAttribute("opacity")).toBe("0");
  });
});

describe("projectMemoryPanel.logic", () => {
  it("filters entries by category/archive tab and search query and renders managed Markdown", () => {
    const entries = createFixtureEntries();
    const counts = resolveFilterCounts({ entries });
    expect(counts).toEqual({ DECISIONS: 1, LESSONS: 1, INDEX: 1, ARCHIVE: 1 });
    expect(filterProjectMemoryEntries(entries, "DECISIONS", "").map((e) => e.id)).toEqual([
      "D-8f3a",
    ]);
    expect(filterProjectMemoryEntries(entries, "ARCHIVE", "").map((e) => e.id)).toEqual(["D-3d11"]);
    expect(filterProjectMemoryEntries(entries, "LESSONS", "codex").map((e) => e.id)).toEqual([
      "L-4e1b",
    ]);
    expect(resolveFilterTabForEntry(entries[3]!)).toBe("ARCHIVE");

    const raw = formatProjectMemoryRawMarkdown({
      projectId: PROJECT_ID,
      revision: 14,
      generation: 1,
      mode: "auto",
      entries,
      filterTab: "DECISIONS",
    });
    expect(raw).toContain('<!-- t3-project-memory:v1 projectId="proj-t3code" revision="14"');
    expect(raw).toContain("## DECISIONS");
    expect(raw).toContain("### [D-8f3a] SQLite authoritative store");
    expect(raw).toContain("<!-- entry:v1 ");
    expect(formatProjectMemoryEntryMarkdown(entries[0]!)).toContain('"pinned":false');
    expect(formatProjectMemoryEntryMarkdown({ ...entries[0]!, pinned: true })).toContain(
      '"pinned":true',
    );
  });
});

describe("ProjectMemoryMarkdownView & ProjectMemoryStarGraph rendering", () => {
  it("renders cards, raw managed Markdown, and frozen snapshot sub-views with deep links", () => {
    const entries = createFixtureEntries();
    const baseProps = {
      projectId: PROJECT_ID,
      revision: 14,
      generation: 1,
      mode: "auto" as const,
      entries,
      filterCounts: { DECISIONS: 1, LESSONS: 1, INDEX: 1, ARCHIVE: 1 },
      filterTab: "DECISIONS" as const,
      onFilterTabChange: () => {},
      onSubViewChange: () => {},
      searchQuery: "",
      onSearchQueryChange: () => {},
      focusEntryId: "D-8f3a",
      frozenSnapshot: createFrozenSnapshot(),
      frozenSnapshotLoading: false,
      frozenSnapshotError: null,
      onRefreshSnapshot: () => {},
      canMutate: true,
      canRestoreClear: true,
      canExportPreview: true,
      canExportManagedFile: true,
      canImport: true,
      busyAction: null,
      busyEntryId: null,
      hasMore: false,
      isLoadingMore: false,
      onLoadMore: () => {},
      onLocateInGraph: () => {},
      onArchiveEntry: () => {},
      onRestoreEntry: () => {},
      onRestoreCleared: () => {},
      onExportDownload: () => {},
      onExportManagedFile: () => {},
      onOpenImportDialog: () => {},
      onOpenFile: () => {},
      onOpenDiff: () => {},
    };

    const cardsHtml = renderMarkup(
      <ProjectMemoryMarkdownView
        {...baseProps}
        entries={entries.map((entry) =>
          entry.id === "D-8f3a" ? { ...entry, pinned: true } : entry,
        )}
        subView="rendered"
      />,
    );
    expect(cardsHtml).toContain('data-memory-entry-id="D-8f3a"');
    expect(cardsHtml).toContain('data-memory-pinned-badge="D-8f3a"');
    expect(cardsHtml).toContain("Pinned");
    expect(cardsHtml).toContain('data-focused="true"');
    expect(cardsHtml).toContain('data-memory-locate-graph="D-8f3a"');
    expect(cardsHtml).toContain('data-memory-archive-entry="D-8f3a"');
    expect(cardsHtml).toContain(
      'data-memory-open-file="apps/server/src/projectMemory/ProjectMemoryService.ts"',
    );
    expect(cardsHtml).toContain('data-memory-open-diff="cp-123"');
    expect(cardsHtml).toContain("data-memory-restore-cleared");
    expect(cardsHtml).toContain("data-memory-export-download");
    expect(cardsHtml).toContain("data-memory-import-open");

    const rollbackArchived = makeArchivedEntry({
      id: ProjectMemoryEntryId.make("D-lock1"),
      category: "DECISIONS",
      title: "Reverted on checkpoint rollback",
      body: "Captured during a rolled-back turn.",
      archiveReason: "rollback_reverted",
    });
    const archiveHtml = renderMarkup(
      <ProjectMemoryMarkdownView
        {...baseProps}
        entries={[...entries, rollbackArchived]}
        filterTab="ARCHIVE"
        subView="rendered"
      />,
    );
    expect(archiveHtml).toContain('data-memory-restore-entry="D-3d11"');
    expect(archiveHtml).toMatch(/<button[^>]*data-memory-restore-entry="D-3d11"[^>]*>/);
    expect(archiveHtml).not.toMatch(
      /<button[^>]*disabled=""[^>]*data-memory-restore-entry="D-3d11"/,
    );
    expect(archiveHtml).toMatch(/<button[^>]*disabled=""[^>]*data-memory-restore-entry="D-lock1"/);
    expect(archiveHtml).toContain('data-memory-rollback-locked="D-lock1"');
    expect(archiveHtml).toContain("Locked after rollback");
    expect(archiveHtml).toContain("Legacy multi-file JSON draft");

    const rawHtml = renderMarkup(<ProjectMemoryMarkdownView {...baseProps} subView="raw" />);
    expect(rawHtml).toContain("data-memory-raw-view");
    expect(rawHtml).toContain("t3-project-memory:v1");

    const snapshotHtml = renderMarkup(
      <ProjectMemoryMarkdownView {...baseProps} subView="snapshot" />,
    );
    expect(snapshotHtml).toContain("data-memory-snapshot-view");
    expect(snapshotHtml).toContain("Delivered");
    expect(snapshotHtml).toContain("SQLite authoritative store");
  });

  it("renders static star graph SVG with r+14 hit areas, zero continuous animations, and inspector cards", () => {
    const entries = createFixtureEntries();
    const graphHtml = renderMarkup(
      <ProjectMemoryStarGraph
        projectName="T3 Code"
        revision={14}
        mode="auto"
        entries={entries.map((entry) =>
          entry.id === "D-8f3a" ? { ...entry, pinned: true } : entry,
        )}
        activeCount={3}
        archivedCount={1}
        categoryCounts={{ DECISIONS: 1, LESSONS: 1, INDEX: 1 }}
        currentThreadId={THREAD_GEMINI}
        frozenSnapshot={createFrozenSnapshot()}
        selectedNodeId="D-8f3a"
        canMutate={true}
        onSelectNode={() => {}}
        onOpenInMarkdown={() => {}}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
        onArchiveEntry={() => {}}
        onRestoreEntry={() => {}}
      />,
    );

    expect(graphHtml).toContain("data-star-graph-svg");
    expect(graphHtml).toContain('data-memory-pinned-badge="D-8f3a"');
    expect(graphHtml).toContain("Pinned");
    expect(graphHtml).toContain('data-graph-hit-area="true"');
    // Core radius is 22 -> hit area radius is 22 + 14 = 36; active entry radius 14 -> 28.
    expect(graphHtml).toContain(`r="${22 + STAR_GRAPH_HIT_AREA_PADDING}"`);
    expect(graphHtml).toContain(`r="${14 + STAR_GRAPH_HIT_AREA_PADDING}"`);
    expect(graphHtml).not.toContain("animate-");
    expect(graphHtml).toContain("Open in Markdown");
    expect(graphHtml).toContain("apps/server/src/projectMemory/ProjectMemoryService.ts:42");

    const threadHtml = renderMarkup(
      <ProjectMemoryStarGraph
        projectName="T3 Code"
        revision={14}
        mode="auto"
        entries={entries}
        activeCount={3}
        archivedCount={1}
        categoryCounts={{ DECISIONS: 1, LESSONS: 1, INDEX: 1 }}
        currentThreadId={THREAD_GEMINI}
        frozenSnapshot={createFrozenSnapshot()}
        selectedNodeId={starGraphThreadNodeId(THREAD_GEMINI)}
        canMutate={true}
        onSelectNode={() => {}}
        onOpenInMarkdown={() => {}}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
        onArchiveEntry={() => {}}
        onRestoreEntry={() => {}}
      />,
    );
    expect(threadHtml).toContain("Current thread");
    expect(threadHtml).toContain("Reused via frozen snapshot");

    const rollbackArchived = makeArchivedEntry({
      id: ProjectMemoryEntryId.make("D-lock-graph"),
      category: "DECISIONS",
      title: "Rolled-back graph decision",
      body: "Archived by checkpoint rollback.",
      archiveReason: "rollback_reverted",
    });
    const rollbackGraphHtml = renderMarkup(
      <ProjectMemoryStarGraph
        projectName="T3 Code"
        revision={14}
        mode="auto"
        entries={[...entries, rollbackArchived]}
        activeCount={3}
        archivedCount={2}
        categoryCounts={{ DECISIONS: 1, LESSONS: 1, INDEX: 1 }}
        currentThreadId={THREAD_GEMINI}
        frozenSnapshot={createFrozenSnapshot()}
        selectedNodeId="D-lock-graph"
        canMutate={true}
        onSelectNode={() => {}}
        onOpenInMarkdown={() => {}}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
        onArchiveEntry={() => {}}
        onRestoreEntry={() => {}}
      />,
    );
    expect(rollbackGraphHtml).toContain('data-memory-rollback-locked="D-lock-graph"');
    expect(rollbackGraphHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-memory-restore-entry="D-lock-graph"/,
    );
  });
});

describe("ProjectMemoryPanel", () => {
  it("renders dual tabs, mode controls, star graph tab, guest isolation, and permission guard", () => {
    const threadRef = { environmentId: ENV_ID, threadId: THREAD_GEMINI };
    const markdownHtml = renderMarkup(
      <ProjectMemoryPanel
        surface={projectMemorySurface({
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          activeTab: "markdown",
          markdownSubView: "rendered",
          focusEntryId: "D-8f3a",
        })}
        threadRef={threadRef}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="T3 Code"
        visible={true}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
      />,
    );
    expect(markdownHtml).toContain("data-project-memory-panel");
    expect(markdownHtml).toContain('data-memory-mode="auto"');
    expect(markdownHtml).toContain('data-memory-tab="markdown"');
    expect(markdownHtml).toContain('data-memory-tab="graph"');
    expect(markdownHtml).toContain("SQLite authoritative store");

    const graphTabHtml = renderMarkup(
      <ProjectMemoryPanel
        surface={projectMemorySurface({
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          activeTab: "graph",
          selectedNodeId: "D-8f3a",
        })}
        threadRef={threadRef}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="T3 Code"
        visible={true}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
      />,
    );
    expect(graphTabHtml).toContain("data-project-memory-star-graph");

    panelMocks.summary = {
      ...panelMocks.summary!,
      access: { decision: "blocked", reason: "guest_share" },
    };
    const isolatedHtml = renderMarkup(
      <ProjectMemoryPanel
        surface={projectMemorySurface({
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          activeTab: "markdown",
        })}
        threadRef={threadRef}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="T3 Code"
        visible={true}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
      />,
    );
    expect(isolatedHtml).toContain("data-memory-isolated");
    expect(isolatedHtml).not.toContain("SQLite authoritative store");

    panelMocks.canRead = false;
    const deniedHtml = renderMarkup(
      <ProjectMemoryPanel
        surface={projectMemorySurface({
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          activeTab: "markdown",
        })}
        threadRef={threadRef}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="T3 Code"
        visible={true}
        onOpenFile={() => {}}
        onOpenDiff={() => {}}
      />,
    );
    expect(deniedHtml).toContain("data-memory-permission-denied");
  });
});
