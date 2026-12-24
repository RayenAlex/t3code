import { createProjectMemoryEnvironmentAtoms } from "@t3tools/client-runtime/project-memory";
import {
  PROJECT_MEMORY_DEFAULT_PAGE_LIMIT,
  type ProjectMemoryAccessDenialReason,
  type ProjectMemoryCategory,
  type ProjectMemoryListEntriesInput,
  type ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, type Msg } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";

export const projectMemoryEnvironment = createProjectMemoryEnvironmentAtoms(connectionAtomRuntime);

export type ProjectMemoryFilterTab = "ALL" | ProjectMemoryCategory | "ARCHIVED";

export const PROJECT_MEMORY_FILTER_TABS: readonly ProjectMemoryFilterTab[] = [
  "ALL",
  "DECISIONS",
  "LESSONS",
  "INDEX",
  "ARCHIVED",
];

export const PROJECT_MEMORY_MODE_LABELS: Readonly<Record<ProjectMemoryMode, string | Msg>> = {
  off: msg({ context: "project memory mode" })`Off`,
  "read-only": msg({ context: "project memory mode" })`Read-only`,
  auto: msg({ context: "project memory mode" })`Auto`,
};

export const PROJECT_MEMORY_MODE_DESCRIPTIONS: Readonly<Record<ProjectMemoryMode, string | Msg>> = {
  off: msg("Do not inject or capture project memory."),
  "read-only": msg("Inject existing project memory into new turns without capturing new items."),
  auto: msg(
    "Inject project memory and asynchronously capture decisions, lessons, and index items.",
  ),
};

export const PROJECT_MEMORY_CATEGORY_LABELS: Readonly<Record<ProjectMemoryCategory, string | Msg>> =
  {
    DECISIONS: msg({ context: "project memory category" })`Decisions`,
    LESSONS: msg({ context: "project memory category" })`Lessons`,
    INDEX: msg({ context: "project memory category" })`Index`,
  };

export const PROJECT_MEMORY_FILTER_LABELS: Readonly<Record<ProjectMemoryFilterTab, string | Msg>> =
  {
    ALL: msg({ context: "project memory filter" })`All`,
    DECISIONS: msg({ context: "project memory category" })`Decisions`,
    LESSONS: msg({ context: "project memory category" })`Lessons`,
    INDEX: msg({ context: "project memory category" })`Index`,
    ARCHIVED: msg({ context: "project memory filter" })`Archived`,
  };

export function projectMemoryListInputForFilter(params: {
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId;
  readonly filter: ProjectMemoryFilterTab;
  readonly cursor?: string;
}): ProjectMemoryListEntriesInput {
  return {
    projectId: params.projectId,
    ...(params.threadId === undefined ? {} : { threadId: params.threadId }),
    status: params.filter === "ARCHIVED" ? "archived" : "active",
    ...(params.filter === "DECISIONS" || params.filter === "LESSONS" || params.filter === "INDEX"
      ? { category: params.filter }
      : {}),
    ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    limit: PROJECT_MEMORY_DEFAULT_PAGE_LIMIT,
  };
}

export function projectMemoryIsolationReasonLabel(
  reason: ProjectMemoryAccessDenialReason | null | undefined,
): string | Msg {
  switch (reason) {
    case "guest_share":
      return msg("Guest share threads cannot read, inject, or capture project memory.");
    case "external_webhook":
      return msg("Webhook-triggered threads are isolated from project memory.");
    case "link_origin":
      return msg("Linked-environment tasks are isolated from project memory.");
    case "scratch_project":
      return msg("Scratch threads without a project do not use project memory.");
    case "remote_environment":
      return msg("Project memory is only enabled on local environments.");
    case "insufficient_scope":
      return msg("This connection lacks permission to access project memory.");
    default:
      return msg("This thread is isolated from project memory.");
  }
}
