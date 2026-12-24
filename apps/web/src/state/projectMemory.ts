import { createProjectMemoryEnvironmentAtoms } from "@t3tools/client-runtime/project-memory";
import type {
  ProjectMemoryAccessDenialReason,
  ProjectMemoryCategory,
  ProjectMemoryMode,
} from "@t3tools/contracts/projectMemory";
import { msg, type Msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";

export const projectMemoryEnvironment = createProjectMemoryEnvironmentAtoms(connectionAtomRuntime);

export const PROJECT_MEMORY_CATEGORY_SHORT_LABELS: Readonly<
  Record<ProjectMemoryCategory, string | Msg>
> = {
  DECISIONS: msg({ context: "short project memory category badge" })`Decision`,
  LESSONS: msg({ context: "short project memory category badge" })`Lesson`,
  INDEX: msg({ context: "short project memory category badge" })`Index`,
};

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
