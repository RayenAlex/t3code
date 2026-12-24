import {
  PROJECT_MEMORY_CATEGORIES,
  type ProjectMemoryArchiveReason,
  type ProjectMemoryCategory,
  type ProjectMemoryCategoryCounts,
  type ProjectMemoryDeliveryState,
  type ProjectMemoryEntry,
  type ProjectMemoryMode,
  type ProjectMemoryProvenanceKind,
} from "@t3tools/contracts/projectMemory";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { msg, type Msg } from "gt-react";

export type ProjectMemoryFilterTab = ProjectMemoryCategory | "ARCHIVE";

export const PROJECT_MEMORY_FILTER_TABS: readonly ProjectMemoryFilterTab[] = [
  "DECISIONS",
  "LESSONS",
  "INDEX",
  "ARCHIVE",
];

export const PROJECT_MEMORY_FILTER_LABELS: Readonly<Record<ProjectMemoryFilterTab, string | Msg>> =
  {
    DECISIONS: msg({ context: "project memory category" })`Decisions`,
    LESSONS: msg({ context: "project memory category" })`Lessons`,
    INDEX: msg({ context: "project memory category" })`Index`,
    ARCHIVE: msg({ context: "project memory category" })`Archived`,
  };

export const PROJECT_MEMORY_CATEGORY_LABELS: Readonly<Record<ProjectMemoryCategory, string | Msg>> =
  {
    DECISIONS: PROJECT_MEMORY_FILTER_LABELS.DECISIONS,
    LESSONS: PROJECT_MEMORY_FILTER_LABELS.LESSONS,
    INDEX: PROJECT_MEMORY_FILTER_LABELS.INDEX,
  };

export const PROJECT_MEMORY_CATEGORY_BADGE_VARIANT: Readonly<
  Record<ProjectMemoryFilterTab, "success" | "warning" | "info" | "secondary">
> = {
  DECISIONS: "success",
  LESSONS: "warning",
  INDEX: "info",
  ARCHIVE: "secondary",
};

export const PROJECT_MEMORY_DELIVERY_STATE_LABELS: Readonly<
  Record<ProjectMemoryDeliveryState, string | Msg>
> = {
  pending: msg({ context: "project memory delivery state" })`Pending delivery`,
  accepted: msg({ context: "project memory delivery state" })`Delivered`,
  dropped: msg({ context: "project memory delivery state" })`Dropped`,
  "redeliverable-after-compaction": msg({
    context: "project memory delivery state",
  })`Re-deliverable after compaction`,
};

export const PROJECT_MEMORY_ARCHIVE_REASON_LABELS: Readonly<
  Record<ProjectMemoryArchiveReason, string | Msg>
> = {
  manual: msg({ context: "project memory archive reason" })`Manually archived`,
  superseded: msg({ context: "project memory archive reason" })`Superseded`,
  cleared: msg({ context: "project memory archive reason" })`Cleared`,
  budget_evicted: msg({ context: "project memory archive reason" })`Evicted by budget`,
  rollback_reverted: msg({ context: "project memory archive reason" })`Reverted on rollback`,
  import_replaced: msg({ context: "project memory archive reason" })`Replaced by import`,
};

export const PROJECT_MEMORY_PROVENANCE_LABELS: Readonly<
  Record<ProjectMemoryProvenanceKind, string | Msg>
> = {
  capture: msg({ context: "project memory provenance" })`Captured`,
  explicit_note: msg({ context: "project memory provenance" })`Explicit note`,
  agent_replace: msg({ context: "project memory provenance" })`Agent replaced`,
  manual: msg({ context: "project memory provenance" })`Manual`,
  import: msg({ context: "project memory provenance" })`Imported`,
};

export function resolveFilterTabForEntry(entry: ProjectMemoryEntry): ProjectMemoryFilterTab {
  return entry.status === "archived" ? "ARCHIVE" : entry.category;
}

export function filterProjectMemoryEntries(
  entries: ReadonlyArray<ProjectMemoryEntry>,
  filterTab: ProjectMemoryFilterTab,
  searchQuery: string,
): ReadonlyArray<ProjectMemoryEntry> {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  return entries.filter((entry) => {
    const matchesTab =
      filterTab === "ARCHIVE"
        ? entry.status === "archived"
        : entry.status === "active" && entry.category === filterTab;
    if (!matchesTab) return false;
    if (normalizedQuery.length === 0) return true;
    if (entry.id.toLowerCase().includes(normalizedQuery)) return true;
    if (entry.title.toLowerCase().includes(normalizedQuery)) return true;
    if (entry.body.toLowerCase().includes(normalizedQuery)) return true;
    if (entry.tags.some((tag) => tag.toLowerCase().includes(normalizedQuery))) return true;
    if (entry.files.some((file) => file.relativePath.toLowerCase().includes(normalizedQuery))) {
      return true;
    }
    return false;
  });
}

export function resolveFilterCounts(input: {
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly categoryCounts?: ProjectMemoryCategoryCounts | null;
  readonly archivedCount?: number | null;
}): Readonly<Record<ProjectMemoryFilterTab, number>> {
  if (input.categoryCounts != null && typeof input.archivedCount === "number") {
    return {
      DECISIONS: input.categoryCounts.DECISIONS,
      LESSONS: input.categoryCounts.LESSONS,
      INDEX: input.categoryCounts.INDEX,
      ARCHIVE: input.archivedCount,
    };
  }
  const counts: Record<ProjectMemoryFilterTab, number> = {
    DECISIONS: 0,
    LESSONS: 0,
    INDEX: 0,
    ARCHIVE: 0,
  };
  for (const entry of input.entries) {
    if (entry.status === "archived") {
      counts.ARCHIVE += 1;
    } else {
      counts[entry.category] += 1;
    }
  }
  return counts;
}

function escapeAttrValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("--", "\\u002d\\u002d");
}

function sanitizeCommentClose(value: string): string {
  return value.replaceAll("-->", "\\u002d\\u002d>");
}

export function formatProjectMemoryEntryMarkdown(entry: ProjectMemoryEntry): string {
  const metaJson = sanitizeCommentClose(
    JSON.stringify({
      id: entry.id,
      category: entry.category,
      status: entry.status,
      pinned: entry.pinned === true,
      ...(entry.tags.length > 0 ? { tags: entry.tags } : {}),
      ...(entry.files.length > 0 ? { files: entry.files } : {}),
      ...(entry.status === "archived" ? { archiveReason: entry.archiveReason } : {}),
    }),
  );
  return [`### [${entry.id}] ${entry.title}`, `<!-- entry:v1 ${metaJson} -->`, entry.body].join(
    "\n",
  );
}

export function formatProjectMemoryRawMarkdown(input: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly mode: ProjectMemoryMode;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly filterTab?: ProjectMemoryFilterTab | "ALL";
}): string {
  const headerAttrs = [
    `projectId="${escapeAttrValue(input.projectId)}"`,
    `revision="${input.revision}"`,
    `generation="${input.generation}"`,
    `mode="${escapeAttrValue(input.mode)}"`,
  ];
  const blocks: string[] = [
    `<!-- t3-project-memory:v1 ${headerAttrs.join(" ")} -->`,
    "# Project Memory",
  ];

  const filter = input.filterTab ?? "ALL";
  const active = input.entries.filter((entry) => entry.status === "active");
  const archived = input.entries.filter((entry) => entry.status === "archived");

  const categories =
    filter === "ALL" ? PROJECT_MEMORY_CATEGORIES : filter === "ARCHIVE" ? [] : [filter];

  for (const category of categories) {
    const group = active.filter((entry) => entry.category === category);
    blocks.push(`## ${category}`);
    if (group.length === 0) {
      blocks.push("_None_");
      continue;
    }
    for (const entry of group) {
      blocks.push(formatProjectMemoryEntryMarkdown(entry));
    }
  }

  if (filter === "ALL" || filter === "ARCHIVE") {
    if (filter === "ARCHIVE" || archived.length > 0) {
      blocks.push("## ARCHIVED");
      if (archived.length === 0) {
        blocks.push("_None_");
      } else {
        for (const entry of archived) {
          blocks.push(formatProjectMemoryEntryMarkdown(entry));
        }
      }
    }
  }

  return `${blocks.join("\n\n")}\n`;
}

export function formatProjectMemoryBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  return `${(byteLength / 1024).toFixed(1)} KB`;
}
