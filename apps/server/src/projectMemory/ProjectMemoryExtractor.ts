import {
  CheckpointRef,
  CheckpointScopeId,
  type EnvironmentId,
  type IsoDateTime,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PROJECT_MEMORY_MAX_ACTIVE_ENTRIES,
  PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS,
  PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
  PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN,
  PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
  PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY,
  PROJECT_MEMORY_MAX_RELATED_PATH_CHARS,
  PROJECT_MEMORY_MAX_TAGS_PER_ENTRY,
  PROJECT_MEMORY_MAX_TAG_CHARS,
  type ProjectMemoryActiveEntry,
  ProjectMemoryEntryId,
  ProjectMemoryError,
  type ProjectMemoryFileAnchor,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import {
  getProjectMemoryHttpGrant,
  normalizeTextGeneratorBaseUrl,
  type ProjectMemoryExtractionRoute,
  projectMemoryHttpGrantMatches,
  type ServerSettings as ServerSettingsShape,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import type {
  ProjectMemoryExtractedCandidate,
  ProjectMemoryExtractionCheckpointFileInput,
  ProjectMemoryExtractionCheckpointSummary,
  ProjectMemoryExtractionConversationHighlight,
  ProjectMemoryExtractionExistingEntry,
  ProjectMemoryExtractionNoteInput,
} from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { projectMemoryExtractionRouteFor } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { isProjectMemoryExtractionRouteRefusal } from "../textGeneration/TextGenerators.ts";
import * as ProjectMemoryAccessPolicy from "./ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryMarkdown from "./ProjectMemoryMarkdown.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const PROJECT_MEMORY_MAX_CHECKPOINT_FILES_IN_PROMPT = 40;
export const PROJECT_MEMORY_MAX_CANDIDATES_PER_RUN = 3;
const PROJECT_MEMORY_MAX_CANDIDATES_WITH_NOTES_PER_RUN = 4;
const PROJECT_MEMORY_MAX_CONVERSATION_HIGHLIGHTS = 8;
const PROJECT_MEMORY_MAX_USER_HIGHLIGHT_CHARS = 1_200;
const PROJECT_MEMORY_MAX_USER_HIGHLIGHT_BYTES = 2_400;
const PROJECT_MEMORY_MAX_ASSISTANT_HIGHLIGHT_CHARS = 3_000;
const PROJECT_MEMORY_MAX_ASSISTANT_HIGHLIGHT_BYTES = 6_000;
const PROJECT_MEMORY_MAX_EXISTING_SUMMARY_CHARS = 240;

const isProjectMemoryError = Schema.is(ProjectMemoryError);

const ProjectMemoryExtractionFailureCategorySchema = Schema.Literals([
  "auth",
  "quota",
  "invalid_output",
  "unsupported",
  "transient",
]);

export class ProjectMemoryExtractionError extends Schema.TaggedError<ProjectMemoryExtractionError>()(
  "ProjectMemoryExtractionError",
  {
    projectId: ProjectId,
    runId: RunId,
    category: ProjectMemoryExtractionFailureCategorySchema,
    retryable: Schema.Boolean,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Project memory extraction failed (${this.category}): ${this.detail}`;
  }
}

export interface ProjectMemoryExtractionRouteAuthorization {
  /** Provider instances explicitly permitted to receive this run's extracted evidence. */
  readonly allowedProviderInstanceIds?: ReadonlyArray<ProviderInstanceId> | undefined;
  /** HTTP TextGenerators require explicit opt-in even when listed as a target instance. */
  readonly allowHttpTextGenerators?: boolean | undefined;
  /** Conversation summary highlights require explicit opt-in alongside an authorized route. */
  readonly allowConversationSummary?: boolean | undefined;
  /** Optional narrower instance allow-list when conversation summaries are enabled. */
  readonly allowedConversationSummaryInstanceIds?: ReadonlyArray<ProviderInstanceId> | undefined;
}

export interface ProjectMemoryRawTurnItemEvidence {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface ProjectMemoryRawMessageEvidence {
  readonly role: string;
  readonly text?: unknown;
  readonly streaming?: unknown;
  readonly workflowScript?: unknown;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly context?: Readonly<Record<string, unknown>> | undefined;
  readonly [key: string]: unknown;
}

export interface ProjectMemoryEvidenceDropCounts {
  readonly secretRequests: number;
  readonly commandExecutions: number;
  readonly mcpPayloads: number;
  readonly attachments: number;
  readonly signedUrls: number;
  readonly unknownItems: number;
}

export interface ProjectMemoryWhitelistedEvidence {
  readonly explicitNotes: ReadonlyArray<ProjectMemoryExtractionNoteInput>;
  readonly checkpointFiles: ReadonlyArray<ProjectMemoryExtractionCheckpointFileInput>;
  readonly checkpointSummary: ProjectMemoryExtractionCheckpointSummary | undefined;
  readonly existingEntries: ReadonlyArray<ProjectMemoryExtractionExistingEntry>;
  readonly conversationHighlights: ReadonlyArray<ProjectMemoryExtractionConversationHighlight>;
  readonly droppedCounts: ProjectMemoryEvidenceDropCounts;
  readonly hasEvidence: boolean;
}

export interface ExtractProjectMemoryForRunInput {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly modelSelection?: ModelSelection | undefined;
  readonly authorization?: ProjectMemoryExtractionRouteAuthorization | undefined;
  readonly includeConversationSummary?: boolean | undefined;
  /**
   * The route the capture was authorized for, as it was then. Without it the route is pinned from
   * this read. Routing only; it never reaches a prompt.
   */
  readonly expectedRoute?: ProjectMemoryExtractionRoute | undefined;
  /** Optional pre-collected checkpoint numstat entries (must still pass whitelist & rate-limit). */
  readonly checkpointFiles?: ReadonlyArray<ProjectMemoryExtractionCheckpointFileInput> | undefined;
  readonly checkpointScopeId?: string | null | undefined;
  readonly checkpointRef?: string | null | undefined;
  /** Optional raw turn items/messages to filter strictly through the whitelist boundary. */
  readonly rawTurnItems?: ReadonlyArray<ProjectMemoryRawTurnItemEvidence> | undefined;
  readonly rawMessages?: ReadonlyArray<ProjectMemoryRawMessageEvidence> | undefined;
}

export interface ProjectMemoryExtractionPlan {
  readonly status: "extracted" | "skipped";
  readonly skipReason?: "run_not_completed" | "no_evidence" | "empty_extraction" | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number | null;
  readonly baseRevision: number;
  readonly baseGeneration: number;
  readonly sourceProviderInstanceId: ProviderInstanceId | null;
  readonly targetModelSelection: ModelSelection | null;
  readonly drafts: ReadonlyArray<ProjectMemoryService.ProjectMemoryEntryDraft>;
  readonly consumedNoteIds: ReadonlyArray<string>;
  readonly candidateStats: {
    readonly generatedCount: number;
    readonly acceptedCount: number;
    readonly droppedCount: number;
    readonly duplicateCount: number;
  };
  readonly evidenceSummary: {
    readonly explicitNoteCount: number;
    readonly checkpointFileCount: number;
    readonly omittedCheckpointFileCount: number;
    readonly conversationHighlightCount: number;
    readonly droppedCounts: ProjectMemoryEvidenceDropCounts;
  };
}

interface RunDbRow {
  readonly runId: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly provider: string;
  readonly providerInstanceId: string | null;
  readonly status: string;
  readonly payloadJson: string;
}

interface ThreadDbRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly defaultProvider: string;
  readonly providerInstanceId: string | null;
  readonly payloadJson: string;
}

interface ProjectDbRow {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

interface CheckpointDbRow {
  readonly checkpointId: string;
  readonly scopeId: string;
  readonly status: string;
  readonly payloadJson: string;
}

interface MessageDbRow {
  readonly role: string;
  readonly streaming: number;
  readonly payloadJson: string;
}

const SIGNED_QUERY_PARAM_RE =
  /(?:^|[?&])(?:sig|signature|token|access_token|api_key|apikey|secret|credential|auth|expires|policy|key-pair-id|x-amz-[a-z0-9-]+|x-goog-[a-z0-9-]+)=/i;
const ABSOLUTE_URL_RE = /\bhttps?:\/\/[^\s<>"'`)]+/giu;
const RELATIVE_SIGNED_URL_RE = /(?:^|[\s("'`])(\/[^\s<>"'`)]*\?[^\s<>"'`)]+)/gu;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[^\s,;]+/giu;
const QUOTED_SECRET_FIELD_RE =
  /(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu;
const ASSIGNED_SECRET_FIELD_RE =
  /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu;
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/gu;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;
const CREDENTIALED_DSN_RE =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s<>"'`)]+/giu;
const EVIDENCE_RELATIVE_PATH_RE =
  /(?:^|[\s(`"'[\]])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,16})(?::\d+(?:-\d+)?)?(?=$|[\s`"',;:)\]}.!?])/gu;

function stripUnsafeControlChars(value: string): string {
  const result: string[] = [];
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      result.push(" ");
    } else {
      result.push(ch);
    }
  }
  return result.join("");
}

function redactSignedOrParameterizedUrl(rawUrl: string): {
  readonly value: string;
  readonly removedSigned: boolean;
} {
  const trailing = /[),.;!?]+$/u.exec(rawUrl)?.[0] ?? "";
  const candidate = trailing.length === 0 ? rawUrl : rawUrl.slice(0, -trailing.length);
  try {
    const parsed = new URL(candidate);
    const hasCredentials = parsed.username.length > 0 || parsed.password.length > 0;
    const hasQueryOrHash = parsed.search.length > 0 || parsed.hash.length > 0;
    if (!hasCredentials && !hasQueryOrHash) {
      return { value: rawUrl, removedSigned: false };
    }
    if (hasCredentials || SIGNED_QUERY_PARAM_RE.test(parsed.search)) {
      return { value: `[REDACTED_SIGNED_URL]${trailing}`, removedSigned: true };
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return { value: `${parsed.toString()}${trailing}`, removedSigned: true };
  } catch {
    return { value: `[REDACTED_SIGNED_URL]${trailing}`, removedSigned: true };
  }
}

function scrubProjectMemorySensitiveText(raw: string): {
  readonly text: string;
  readonly signedUrlCount: number;
} {
  let signedUrlCount = 0;
  let sanitized = stripUnsafeControlChars(raw);

  sanitized = sanitized.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");

  sanitized = sanitized.replace(CREDENTIALED_DSN_RE, (match) => {
    const redacted = redactSignedOrParameterizedUrl(match);
    if (redacted.removedSigned) signedUrlCount++;
    return redacted.value;
  });

  sanitized = sanitized.replace(ABSOLUTE_URL_RE, (match) => {
    const redacted = redactSignedOrParameterizedUrl(match);
    if (redacted.removedSigned) signedUrlCount++;
    return redacted.value;
  });

  sanitized = sanitized.replace(RELATIVE_SIGNED_URL_RE, (full, pathWithQuery: string) => {
    signedUrlCount++;
    return full.replace(pathWithQuery, "[REDACTED_SIGNED_URL]");
  });

  sanitized = sanitized
    .replace(AUTH_HEADER_RE, "$1 [REDACTED]")
    .replace(QUOTED_SECRET_FIELD_RE, "$1[REDACTED]$2")
    .replace(ASSIGNED_SECRET_FIELD_RE, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_RE, "[REDACTED]")
    .replace(JWT_TOKEN_RE, "[REDACTED]")
    .trim();

  return { text: sanitized, signedUrlCount };
}

function truncateUtf8Safe(value: string, maxChars: number, maxBytes: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars && utf8ByteLength(normalized) <= maxBytes) {
    return normalized;
  }
  const ellipsis = "…";
  const ellipsisBytes = utf8ByteLength(ellipsis);
  const targetChars = Math.max(0, maxChars - ellipsis.length);
  const targetBytes = Math.max(0, maxBytes - ellipsisBytes);

  let chars = 0;
  let bytes = 0;
  let prefix = "";
  for (const codePoint of normalized) {
    const cpBytes = utf8ByteLength(codePoint);
    if (chars + codePoint.length > targetChars || bytes + cpBytes > targetBytes) {
      break;
    }
    prefix += codePoint;
    chars += codePoint.length;
    bytes += cpBytes;
  }
  const trimmed = prefix.trimEnd();
  if (trimmed.length === 0) {
    let single = "";
    let singleChars = 0;
    let singleBytes = 0;
    for (const codePoint of normalized) {
      const cpBytes = utf8ByteLength(codePoint);
      if (singleChars + codePoint.length > maxChars || singleBytes + cpBytes > maxBytes) {
        break;
      }
      single += codePoint;
      singleChars += codePoint.length;
      singleBytes += cpBytes;
    }
    return single;
  }
  return `${trimmed}${ellipsis}`;
}

function sanitizeSafeRelativePath(rawPath: string): string | null {
  const cleaned = stripUnsafeControlChars(rawPath).trim().replaceAll("\\", "/");
  if (
    cleaned.length === 0 ||
    cleaned.length > PROJECT_MEMORY_MAX_RELATED_PATH_CHARS ||
    cleaned.startsWith("/") ||
    cleaned.startsWith("~") ||
    cleaned.includes("\0") ||
    cleaned.includes("://") ||
    cleaned.includes("?") ||
    cleaned.includes("#") ||
    /^[A-Za-z]:\//.test(cleaned) ||
    cleaned.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return null;
  }
  return cleaned;
}

function normalizeWhitelistedFiles(
  rawFiles: ReadonlyArray<{ readonly relativePath?: unknown; readonly line?: unknown }> | undefined,
  allowedPaths?: ReadonlySet<string>,
): ReadonlyArray<ProjectMemoryFileAnchor> {
  if (!rawFiles || rawFiles.length === 0) return [];
  const result: ProjectMemoryFileAnchor[] = [];
  const seen = new Set<string>();
  for (const item of rawFiles) {
    if (typeof item.relativePath !== "string") continue;
    const relativePath = sanitizeSafeRelativePath(item.relativePath);
    if (relativePath === null) continue;
    if (allowedPaths !== undefined && allowedPaths.size > 0 && !allowedPaths.has(relativePath)) {
      continue;
    }
    const line =
      typeof item.line === "number" && Number.isInteger(item.line) && item.line >= 1
        ? item.line
        : undefined;
    const key = `${relativePath}:${line ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      relativePath,
      ...(line === undefined ? {} : { line }),
    });
    if (result.length >= PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY) break;
  }
  return result;
}

function collectAllowedEvidencePaths(input: {
  readonly checkpointFiles: ReadonlyArray<ProjectMemoryExtractionCheckpointFileInput>;
  readonly explicitNotes: ReadonlyArray<ProjectMemoryExtractionNoteInput>;
  readonly existingEntries: ReadonlyArray<ProjectMemoryActiveEntry>;
  readonly conversationHighlights: ReadonlyArray<ProjectMemoryExtractionConversationHighlight>;
}): ReadonlySet<string> {
  const allowed = new Set<string>();
  const addSafe = (raw: string | undefined) => {
    if (raw === undefined) return;
    const safe = sanitizeSafeRelativePath(raw);
    if (safe !== null) allowed.add(safe);
  };
  for (const file of input.checkpointFiles) {
    addSafe(file.path);
    addSafe(file.previousPath);
  }
  for (const note of input.explicitNotes) {
    for (const file of note.files ?? []) {
      addSafe(file.relativePath);
    }
  }
  for (const entry of input.existingEntries) {
    for (const file of entry.files) {
      addSafe(file.relativePath);
    }
  }
  for (const highlight of input.conversationHighlights) {
    for (const match of highlight.summary.matchAll(EVIDENCE_RELATIVE_PATH_RE)) {
      addSafe(match[1]);
    }
  }
  return allowed;
}

function normalizeWhitelistedTags(
  rawTags: ReadonlyArray<unknown> | undefined,
): ReadonlyArray<string> {
  if (!rawTags || rawTags.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawTags) {
    if (typeof item !== "string") continue;
    const scrubbed = scrubProjectMemorySensitiveText(item).text.replace(/\s+/g, " ").trim();
    if (scrubbed.length === 0) continue;
    const bounded = truncateUtf8Safe(
      scrubbed,
      PROJECT_MEMORY_MAX_TAG_CHARS,
      PROJECT_MEMORY_MAX_TAG_CHARS * 4,
    );
    const dedupe = bounded.toLowerCase();
    if (bounded.length === 0 || seen.has(dedupe)) continue;
    seen.add(dedupe);
    result.push(bounded);
    if (result.length >= PROJECT_MEMORY_MAX_TAGS_PER_ENTRY) break;
  }
  return result;
}

const FORBIDDEN_TURN_ITEM_TYPES = new Set([
  "secret_request",
  "command_execution",
  "dynamic_tool",
  "file_change",
  "approval_request",
  "user_input_request",
  "link_request",
  "feedback_request",
  "handoff_request",
]);

function collectWhitelistedProjectMemoryEvidence(input: {
  readonly explicitNotes?: ReadonlyArray<ProjectMemoryExtractionNoteInput> | undefined;
  readonly checkpointFiles?: ReadonlyArray<ProjectMemoryExtractionCheckpointFileInput> | undefined;
  readonly existingEntries?: ReadonlyArray<ProjectMemoryActiveEntry> | undefined;
  readonly includeConversationSummary?: boolean | undefined;
  readonly allowConversationSummary?: boolean | undefined;
  readonly rawMessages?: ReadonlyArray<ProjectMemoryRawMessageEvidence> | undefined;
  readonly rawTurnItems?: ReadonlyArray<ProjectMemoryRawTurnItemEvidence> | undefined;
}): ProjectMemoryWhitelistedEvidence {
  let secretRequests = 0;
  let commandExecutions = 0;
  let mcpPayloads = 0;
  let attachments = 0;
  let signedUrls = 0;
  let unknownItems = 0;

  const explicitNotes: ProjectMemoryExtractionNoteInput[] = [];
  for (const note of (input.explicitNotes ?? []).slice(
    0,
    PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN,
  )) {
    const titleScrub = scrubProjectMemorySensitiveText(note.title);
    const bodyScrub = scrubProjectMemorySensitiveText(note.body);
    signedUrls += titleScrub.signedUrlCount + bodyScrub.signedUrlCount;
    const title = truncateUtf8Safe(
      titleScrub.text,
      PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
      PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS * 4,
    );
    const body = truncateUtf8Safe(
      bodyScrub.text,
      PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
      PROJECT_MEMORY_MAX_NOTE_BODY_BYTES,
    );
    if (title.length === 0 || body.length === 0) continue;
    explicitNotes.push({
      noteId: note.noteId,
      category: note.category,
      title,
      body,
      tags: normalizeWhitelistedTags(note.tags),
      files: normalizeWhitelistedFiles(note.files),
    });
  }

  const fileMap = new Map<string, ProjectMemoryExtractionCheckpointFileInput>();
  for (const rawFile of input.checkpointFiles ?? []) {
    const safePath = sanitizeSafeRelativePath(rawFile.path);
    if (safePath === null) continue;
    const safePrev =
      rawFile.previousPath !== undefined ? sanitizeSafeRelativePath(rawFile.previousPath) : null;
    const additions =
      typeof rawFile.additions === "number" &&
      Number.isFinite(rawFile.additions) &&
      rawFile.additions >= 0
        ? Math.trunc(rawFile.additions)
        : 0;
    const deletions =
      typeof rawFile.deletions === "number" &&
      Number.isFinite(rawFile.deletions) &&
      rawFile.deletions >= 0
        ? Math.trunc(rawFile.deletions)
        : 0;
    const kind =
      typeof rawFile.kind === "string" && rawFile.kind.trim().length > 0
        ? rawFile.kind.trim().slice(0, 32)
        : undefined;
    const existing = fileMap.get(safePath);
    if (existing) {
      fileMap.set(safePath, {
        path: safePath,
        ...((existing.previousPath ?? safePrev)
          ? { previousPath: (existing.previousPath ?? safePrev)! }
          : {}),
        additions: existing.additions + additions,
        deletions: existing.deletions + deletions,
        ...((existing.kind ?? kind) ? { kind: (existing.kind ?? kind)! } : {}),
      });
    } else {
      fileMap.set(safePath, {
        path: safePath,
        ...(safePrev ? { previousPath: safePrev } : {}),
        additions,
        deletions,
        ...(kind ? { kind } : {}),
      });
    }
  }

  const sortedFiles = [...fileMap.values()].toSorted((a, b) => {
    const churnDelta = b.additions + b.deletions - (a.additions + a.deletions);
    if (churnDelta !== 0) return churnDelta;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const checkpointFiles = sortedFiles.slice(0, PROJECT_MEMORY_MAX_CHECKPOINT_FILES_IN_PROMPT);
  const checkpointSummary: ProjectMemoryExtractionCheckpointSummary | undefined =
    sortedFiles.length === 0
      ? undefined
      : {
          totalFiles: sortedFiles.length,
          omittedFiles: Math.max(0, sortedFiles.length - checkpointFiles.length),
          totalAdditions: sortedFiles.reduce((sum, item) => sum + item.additions, 0),
          totalDeletions: sortedFiles.reduce((sum, item) => sum + item.deletions, 0),
        };

  const existingEntries: ProjectMemoryExtractionExistingEntry[] = (input.existingEntries ?? [])
    .slice(0, PROJECT_MEMORY_MAX_ACTIVE_ENTRIES)
    .map((entry) => {
      const titleScrub = scrubProjectMemorySensitiveText(entry.title);
      const bodyScrub = scrubProjectMemorySensitiveText(entry.body);
      signedUrls += titleScrub.signedUrlCount + bodyScrub.signedUrlCount;
      return {
        id: entry.id,
        category: entry.category,
        title: truncateUtf8Safe(
          titleScrub.text,
          PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
          PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS * 4,
        ),
        bodySummary: truncateUtf8Safe(
          bodyScrub.text,
          PROJECT_MEMORY_MAX_EXISTING_SUMMARY_CHARS,
          PROJECT_MEMORY_MAX_EXISTING_SUMMARY_CHARS * 3,
        ),
        tags: normalizeWhitelistedTags(entry.tags),
      };
    });

  // Never trust raw turn items; count & discard secrets, command args/outputs, MCP payloads, etc.
  for (const item of input.rawTurnItems ?? []) {
    if (item.type === "secret_request") {
      secretRequests++;
    } else if (item.type === "command_execution") {
      commandExecutions++;
    } else if (item.type === "dynamic_tool") {
      mcpPayloads++;
    } else if (!FORBIDDEN_TURN_ITEM_TYPES.has(item.type)) {
      unknownItems++;
    }
  }

  const conversationHighlights: ProjectMemoryExtractionConversationHighlight[] = [];
  const allowHighlights =
    input.includeConversationSummary === true && input.allowConversationSummary === true;
  for (const msg of input.rawMessages ?? []) {
    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      attachments += msg.attachments.length;
    }
    if (!allowHighlights) continue;
    if (msg.streaming === true || msg.workflowScript === true) continue;
    if (msg.context?.guest !== undefined && msg.context.guest !== null) continue;
    if (msg.role !== "user" && msg.role !== "assistant") {
      unknownItems++;
      continue;
    }
    if (typeof msg.text !== "string") continue;
    const scrubbed = scrubProjectMemorySensitiveText(msg.text);
    signedUrls += scrubbed.signedUrlCount;
    const maxChars =
      msg.role === "assistant"
        ? PROJECT_MEMORY_MAX_ASSISTANT_HIGHLIGHT_CHARS
        : PROJECT_MEMORY_MAX_USER_HIGHLIGHT_CHARS;
    const maxBytes =
      msg.role === "assistant"
        ? PROJECT_MEMORY_MAX_ASSISTANT_HIGHLIGHT_BYTES
        : PROJECT_MEMORY_MAX_USER_HIGHLIGHT_BYTES;
    const summary = truncateUtf8Safe(scrubbed.text, maxChars, maxBytes);
    if (summary.length === 0) continue;
    conversationHighlights.push({ role: msg.role, summary });
    if (conversationHighlights.length >= PROJECT_MEMORY_MAX_CONVERSATION_HIGHLIGHTS) break;
  }

  const droppedCounts: ProjectMemoryEvidenceDropCounts = {
    secretRequests,
    commandExecutions,
    mcpPayloads,
    attachments,
    signedUrls,
    unknownItems,
  };

  return {
    explicitNotes,
    checkpointFiles,
    checkpointSummary,
    existingEntries,
    conversationHighlights,
    droppedCounts,
    hasEvidence:
      explicitNotes.length > 0 || checkpointFiles.length > 0 || conversationHighlights.length > 0,
  };
}

function authorizeProjectMemoryExtractionRoute(input: {
  readonly projectId: ProjectId;
  readonly runId?: RunId | undefined;
  readonly settings: ServerSettingsShape;
  readonly sourceProviderInstanceId: ProviderInstanceId | null;
  readonly targetModelSelection: ModelSelection;
  /** The route as it was when it was chosen. The settings may have moved on since. */
  readonly expectedRoute: ProjectMemoryExtractionRoute;
  readonly authorization?: ProjectMemoryExtractionRouteAuthorization | undefined;
  readonly includeConversationSummary?: boolean | undefined;
  readonly providerSnapshot?: ServerProvider | undefined;
}): Effect.Effect<void, ProjectMemoryError | ProjectMemoryExtractionError> {
  const targetId = input.targetModelSelection.instanceId;
  const auth = input.authorization;
  const denyRoute = (message: string) =>
    Effect.fail(
      new ProjectMemoryError({
        code: "access_denied",
        message,
        projectId: input.projectId,
        denialReason: "unauthorized_route",
      }),
    );

  const httpGenerator = textGeneratorForSelection(input.settings, targetId);
  const pinned = input.expectedRoute;
  // The route is checked against what it was when it was chosen, so a generator removed or
  // replaced in between never sends, and never hands the request to an instance of the same id.
  if (pinned.kind === "http") {
    if (httpGenerator === undefined) {
      return denyRoute(
        `Project memory extraction refuses a route whose HTTP text generator '${targetId}' was removed.`,
      );
    }
    if (
      httpGenerator.kind !== pinned.generatorKind ||
      normalizeTextGeneratorBaseUrl(httpGenerator.baseUrl) !== pinned.baseUrl
    ) {
      return denyRoute(
        `Project memory extraction refuses an HTTP text generator '${targetId}' that is no longer the one that was authorized.`,
      );
    }
  } else if (httpGenerator !== undefined) {
    return denyRoute(
      `Project memory extraction refuses a provider route '${targetId}' that now names an HTTP text generator.`,
    );
  }
  if (httpGenerator !== undefined) {
    const grant = getProjectMemoryHttpGrant(input.settings.projectMemoryHttpGrants, targetId);
    const granted = grant !== undefined && projectMemoryHttpGrantMatches(grant, httpGenerator);
    const explicitlyListed = auth?.allowedProviderInstanceIds?.includes(targetId) === true;
    if (!granted || auth?.allowHttpTextGenerators !== true || !explicitlyListed) {
      return denyRoute(
        `Project memory extraction refuses routing to HTTP text generator '${targetId}' without a matching grant and explicit authorization.`,
      );
    }
    // The conversation goes only where the grant itself asks for it, whatever the caller allows.
    if (input.includeConversationSummary === true && grant?.includeConversationSummary !== true) {
      return denyRoute(
        `Project memory extraction refuses conversation summaries for HTTP text generator '${targetId}' without a grant that asks for them.`,
      );
    }
  }

  if (!resolveTextGenerationSelectionEnabled(input.settings, input.projectId, targetId)) {
    return denyRoute(
      `Provider instance '${targetId}' is disabled for project memory extraction on this project.`,
    );
  }

  if (auth?.allowedProviderInstanceIds !== undefined) {
    if (!auth.allowedProviderInstanceIds.includes(targetId)) {
      return denyRoute(
        `Provider instance '${targetId}' is not in the explicitly authorized project memory extraction routes.`,
      );
    }
  } else {
    if (input.sourceProviderInstanceId === null || input.sourceProviderInstanceId !== targetId) {
      return denyRoute(
        `Cross-account or unattributed routing to '${targetId}' from '${input.sourceProviderInstanceId ?? "unknown"}' is blocked without explicit providerInstanceId authorization.`,
      );
    }
  }

  if (input.includeConversationSummary === true) {
    if (auth?.allowConversationSummary !== true) {
      return denyRoute(
        "Conversation summary extraction requires explicit conversation summary authorization.",
      );
    }
    if (
      auth.allowedConversationSummaryInstanceIds !== undefined &&
      !auth.allowedConversationSummaryInstanceIds.includes(targetId)
    ) {
      return denyRoute(
        `Provider instance '${targetId}' is not authorized to receive conversation summary highlights.`,
      );
    }
  }

  const snapshot = input.providerSnapshot;
  if (snapshot !== undefined && httpGenerator === undefined) {
    if (!snapshot.enabled) {
      return denyRoute(`Provider instance '${targetId}' is disabled.`);
    }
    if (!isProviderTextGenerationCapable(snapshot)) {
      return Effect.fail(
        new ProjectMemoryExtractionError({
          projectId: input.projectId,
          runId: input.runId ?? RunId.make("route-check"),
          category: "unsupported",
          retryable: false,
          detail: `Provider instance '${targetId}' does not support application text generation.`,
        }),
      );
    }
    if (
      snapshot.models.find((model) => model.slug === input.targetModelSelection.model)
        ?.supportsTextGeneration === false
    ) {
      return Effect.fail(
        new ProjectMemoryExtractionError({
          projectId: input.projectId,
          runId: input.runId ?? RunId.make("route-check"),
          category: "unsupported",
          retryable: false,
          detail: `Model '${input.targetModelSelection.model}' on '${targetId}' does not support text generation.`,
        }),
      );
    }
    if (snapshot.auth.status === "unauthenticated") {
      return Effect.fail(
        new ProjectMemoryExtractionError({
          projectId: input.projectId,
          runId: input.runId ?? RunId.make("route-check"),
          category: "auth",
          retryable: false,
          detail: `Provider instance '${targetId}' requires authentication before extracting memory.`,
        }),
      );
    }
  }

  return Effect.void;
}

function matchExplicitNotesForCandidate(
  candidate: ProjectMemoryExtractedCandidate,
  notes: ReadonlyArray<ProjectMemoryExtractionNoteInput>,
): { readonly score: number; readonly matchedNoteIds: ReadonlyArray<string> } {
  if (notes.length === 0) return { score: 0, matchedNoteIds: [] };
  const candidateTitle = candidate.title.trim().toLowerCase();
  const candidateFiles = new Set(candidate.files.map((file) => file.relativePath));
  let bestScore = 0;
  const matchedNoteIds: string[] = [];
  for (const note of notes) {
    const noteTitle = note.title.trim().toLowerCase();
    if (noteTitle === candidateTitle) {
      bestScore = Math.max(bestScore, 2);
      matchedNoteIds.push(note.noteId);
      continue;
    }
    if (note.files?.some((file) => candidateFiles.has(file.relativePath))) {
      bestScore = Math.max(bestScore, 1);
      matchedNoteIds.push(note.noteId);
    }
  }
  return { score: bestScore, matchedNoteIds };
}

function toPreviewActiveEntry(input: {
  readonly index: number;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly draft: ProjectMemoryService.ProjectMemoryEntryDraft;
  readonly now: IsoDateTime;
}): ProjectMemoryActiveEntry {
  return {
    id: ProjectMemoryEntryId.make(`pm_preview_${input.index}`),
    projectId: input.projectId,
    category: input.draft.category,
    title: input.draft.title,
    body: input.draft.body,
    tags: input.draft.tags ?? [],
    files: input.draft.files ?? [],
    source: {
      ...input.draft.source,
      capturedAt: input.draft.source.capturedAt ?? input.now,
    },
    ...(input.draft.supersedesEntryId !== undefined && input.draft.supersedesEntryId !== null
      ? { supersedesEntryId: input.draft.supersedesEntryId }
      : {}),
    revision: input.revision,
    generation: input.generation,
    createdAt: input.now,
    updatedAt: input.now,
    status: "active",
  };
}

function fitsSnapshotWithoutCollapseOrEviction(input: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly entries: ReadonlyArray<ProjectMemoryActiveEntry>;
}): boolean {
  const layout = ProjectMemoryMarkdown.layoutProjectMemorySnapshot({
    projectId: input.projectId,
    revision: input.revision,
    generation: input.generation,
    entries: input.entries,
  });
  return (
    layout.collapsedCount === 0 &&
    layout.evictedActiveIds.length === 0 &&
    layout.outerByteLength <= PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES
  );
}

function fitDraftToSnapshotWrapperBudget(input: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly draft: ProjectMemoryService.ProjectMemoryEntryDraft;
  readonly now: IsoDateTime;
}): ProjectMemoryService.ProjectMemoryEntryDraft | null {
  let current: ProjectMemoryService.ProjectMemoryEntryDraft = input.draft;
  const fitsSingle = (candidate: ProjectMemoryService.ProjectMemoryEntryDraft) =>
    fitsSnapshotWithoutCollapseOrEviction({
      projectId: input.projectId,
      revision: input.revision,
      generation: input.generation,
      entries: [
        toPreviewActiveEntry({
          index: 0,
          projectId: input.projectId,
          revision: input.revision,
          generation: input.generation,
          draft: candidate,
          now: input.now,
        }),
      ],
    });

  if (fitsSingle(current)) return current;

  let files = [...(current.files ?? [])];
  while (files.length > 0 && !fitsSingle({ ...current, files })) {
    files.pop();
  }
  current = { ...current, files };
  if (fitsSingle(current)) return current;

  let tags = [...(current.tags ?? [])];
  while (tags.length > 0 && !fitsSingle({ ...current, tags })) {
    tags.pop();
  }
  current = { ...current, tags };
  if (fitsSingle(current)) return current;

  let maxBytes = Math.min(PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES, utf8ByteLength(current.body));
  while (maxBytes >= 64) {
    maxBytes = Math.floor(maxBytes * 0.75);
    const trimmedBody = truncateUtf8Safe(
      current.body,
      PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS,
      maxBytes,
    );
    if (trimmedBody.length === 0) break;
    const candidate = { ...current, body: trimmedBody };
    if (fitsSingle(candidate)) return candidate;
  }
  return null;
}

function trimProjectMemoryCandidatesToBudget(input: {
  readonly projectId: ProjectId;
  readonly baseRevision: number;
  readonly baseGeneration: number;
  readonly candidates: ReadonlyArray<ProjectMemoryExtractedCandidate>;
  readonly existingEntries: ReadonlyArray<ProjectMemoryActiveEntry>;
  readonly explicitNotes: ReadonlyArray<ProjectMemoryExtractionNoteInput>;
  readonly pinnedNoteIds: ReadonlySet<string>;
  readonly allowedEvidencePaths: ReadonlySet<string>;
  readonly hasCheckpointFiles: boolean;
  readonly source: Omit<ProjectMemoryService.ProjectMemoryEntryDraft["source"], "kind">;
  readonly now: IsoDateTime;
}): {
  readonly drafts: ReadonlyArray<ProjectMemoryService.ProjectMemoryEntryDraft>;
  readonly duplicateCount: number;
  readonly duplicateNoteIds: ReadonlySet<string>;
} {
  const existingSignatures = new Set(
    input.existingEntries.map(
      (entry) => `${entry.category}\0${entry.title.trim().toLowerCase()}\0${entry.body.trim()}`,
    ),
  );
  const duplicateNoteIds = new Set<string>();
  for (const note of input.explicitNotes) {
    const noteSignature = `${note.category}\0${note.title.trim().toLowerCase()}\0${note.body.trim()}`;
    if (existingSignatures.has(noteSignature)) {
      duplicateNoteIds.add(note.noteId);
    }
  }
  if (input.candidates.length === 0) {
    return { drafts: [], duplicateCount: 0, duplicateNoteIds };
  }

  const maxCandidates =
    input.explicitNotes.length > 0
      ? PROJECT_MEMORY_MAX_CANDIDATES_WITH_NOTES_PER_RUN
      : PROJECT_MEMORY_MAX_CANDIDATES_PER_RUN;
  const prioritized = input.candidates
    .map((candidate, index) => {
      const noteMatch = matchExplicitNotesForCandidate(candidate, input.explicitNotes);
      return {
        candidate,
        index,
        score: noteMatch.score,
        matchedNoteIds: noteMatch.matchedNoteIds,
      };
    })
    .toSorted((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .slice(0, maxCandidates);

  const activeById = new Map(input.existingEntries.map((entry) => [entry.id as string, entry]));
  const claimedSupersedes = new Set<string>();
  const batchSignatures = new Set<string>();
  const accepted: ProjectMemoryService.ProjectMemoryEntryDraft[] = [];
  const acceptedPreviews: ProjectMemoryActiveEntry[] = [];
  const nextRevision = input.baseRevision + 1;
  let duplicateCount = 0;

  for (const { candidate, score, matchedNoteIds } of prioritized) {
    const titleScrub = scrubProjectMemorySensitiveText(candidate.title);
    const bodyScrub = scrubProjectMemorySensitiveText(candidate.body);
    const title = truncateUtf8Safe(
      titleScrub.text,
      PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
      PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS * 4,
    );
    const body = truncateUtf8Safe(
      bodyScrub.text,
      PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS,
      PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
    );
    if (title.length === 0 || body.length === 0) continue;

    const tags = normalizeWhitelistedTags(candidate.tags);
    const files = normalizeWhitelistedFiles(candidate.files, input.allowedEvidencePaths);
    const candidateSupersedes = candidate.supersedesEntryId ?? null;
    const validSupersedes =
      candidateSupersedes !== null &&
      activeById.has(candidateSupersedes) &&
      !claimedSupersedes.has(candidateSupersedes)
        ? candidateSupersedes
        : null;

    const signature = `${candidate.category}\0${title.toLowerCase()}\0${body}`;
    if (batchSignatures.has(signature)) {
      duplicateCount++;
      continue;
    }
    if (validSupersedes === null && existingSignatures.has(signature)) {
      duplicateCount++;
      for (const noteId of matchedNoteIds) {
        duplicateNoteIds.add(noteId);
      }
      continue;
    }

    const entrySourceKind =
      score > 0 || (!input.hasCheckpointFiles && input.explicitNotes.length > 0)
        ? ("explicit_note" as const)
        : ("capture" as const);
    const shouldPin =
      matchedNoteIds.some((noteId) => input.pinnedNoteIds.has(noteId)) ||
      (entrySourceKind === "explicit_note" &&
        input.explicitNotes.length === 1 &&
        input.pinnedNoteIds.has(input.explicitNotes[0]!.noteId));
    const rawDraft: ProjectMemoryService.ProjectMemoryEntryDraft = {
      category: candidate.category,
      title,
      body,
      tags,
      files,
      ...(shouldPin ? { pinned: true } : {}),
      source: {
        kind: entrySourceKind,
        ...input.source,
        capturedAt: input.now,
      },
      ...(validSupersedes === null ? {} : { supersedesEntryId: validSupersedes }),
    };

    const fitted = fitDraftToSnapshotWrapperBudget({
      projectId: input.projectId,
      revision: nextRevision,
      generation: input.baseGeneration,
      draft: rawDraft,
      now: input.now,
    });
    if (fitted === null) continue;

    const preview = toPreviewActiveEntry({
      index: acceptedPreviews.length,
      projectId: input.projectId,
      revision: nextRevision,
      generation: input.baseGeneration,
      draft: fitted,
      now: input.now,
    });
    if (
      !fitsSnapshotWithoutCollapseOrEviction({
        projectId: input.projectId,
        revision: nextRevision,
        generation: input.baseGeneration,
        entries: [...acceptedPreviews, preview],
      })
    ) {
      break;
    }

    if (validSupersedes !== null) {
      claimedSupersedes.add(validSupersedes);
    }
    batchSignatures.add(`${fitted.category}\0${fitted.title.toLowerCase()}\0${fitted.body}`);
    accepted.push(fitted);
    acceptedPreviews.push(preview);
  }

  return { drafts: accepted, duplicateCount, duplicateNoteIds };
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupted payloads stay treated conservatively.
  }
  return {};
}

export class ProjectMemoryExtractor extends Context.Service<
  ProjectMemoryExtractor,
  {
    readonly extractForRun: (
      input: ExtractProjectMemoryForRunInput,
    ) => Effect.Effect<
      ProjectMemoryExtractionPlan,
      ProjectMemoryError | ProjectMemoryExtractionError
    >;
  }
>()("t3/projectMemory/ProjectMemoryExtractor") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const projectMemory = yield* ProjectMemoryService.ProjectMemoryService;
  const accessPolicy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry),
  );

  const mapStorageError =
    (projectId: ProjectId, message: string) =>
    (cause: unknown): ProjectMemoryError =>
      isProjectMemoryError(cause)
        ? cause
        : new ProjectMemoryError({
            code: "storage_error",
            message,
            projectId,
          });

  const extractForRun: ProjectMemoryExtractor["Service"]["extractForRun"] = Effect.fn(
    "ProjectMemoryExtractor.extractForRun",
  )(function* (input) {
    const access = yield* accessPolicy.assertAccess({
      operation: "write",
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId: input.threadId,
      route: "internal",
    });
    const environmentId = access.environmentId;
    const projectId = access.projectId ?? input.projectId;

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(mapStorageError(projectId, "Failed to read settings for memory extraction.")),
    );
    const resolvedSettings = resolveProjectSettings(settings, projectId).settings;
    const targetModelSelection =
      input.modelSelection ?? resolvedSettings.textGenerationModelSelection;

    // Phase 1: short read-only queries; SQLite locks never span the LLM request.
    const phase1 = yield* Effect.gen(function* () {
      const runRows = yield* sql<RunDbRow>`
        SELECT
          run_id AS "runId",
          thread_id AS "threadId",
          ordinal,
          provider,
          provider_instance_id AS "providerInstanceId",
          status,
          payload_json AS "payloadJson"
        FROM orchestration_v2_projection_runs
        WHERE run_id = ${input.runId} AND thread_id = ${input.threadId}
        LIMIT 1
      `;
      const runRow = runRows[0] ?? null;

      const threadRows = yield* sql<ThreadDbRow>`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          default_provider AS "defaultProvider",
          provider_instance_id AS "providerInstanceId",
          payload_json AS "payloadJson"
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${input.threadId}
        LIMIT 1
      `;
      const threadRow = threadRows[0] ?? null;

      const projectRows = yield* sql<ProjectDbRow>`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot"
        FROM projection_projects
        WHERE project_id = ${projectId}
        LIMIT 1
      `;
      const projectRow = projectRows[0] ?? null;

      const checkpointRows =
        input.checkpointFiles !== undefined
          ? []
          : yield* sql<CheckpointDbRow>`
              SELECT
                checkpoint_id AS "checkpointId",
                scope_id AS "scopeId",
                status,
                payload_json AS "payloadJson"
              FROM orchestration_v2_projection_checkpoints
              WHERE thread_id = ${input.threadId}
                AND run_id = ${input.runId}
                AND status = 'ready'
              ORDER BY ordinal_within_scope ASC
              LIMIT 32
            `;

      return { runRow, threadRow, projectRow, checkpointRows };
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError(projectId, "Failed to load whitelisted run evidence.")),
    );

    if (phase1.runRow === null || phase1.runRow.status !== "completed") {
      return {
        status: "skipped",
        skipReason: "run_not_completed",
        environmentId,
        projectId,
        threadId: input.threadId,
        runId: input.runId,
        runOrdinal: phase1.runRow === null ? null : Number(phase1.runRow.ordinal),
        baseRevision: 0,
        baseGeneration: 0,
        sourceProviderInstanceId: null,
        targetModelSelection: null,
        drafts: [],
        consumedNoteIds: [],
        candidateStats: {
          generatedCount: 0,
          acceptedCount: 0,
          droppedCount: 0,
          duplicateCount: 0,
        },
        evidenceSummary: {
          explicitNoteCount: 0,
          checkpointFileCount: 0,
          omittedCheckpointFileCount: 0,
          conversationHighlightCount: 0,
          droppedCounts: {
            secretRequests: 0,
            commandExecutions: 0,
            mcpPayloads: 0,
            attachments: 0,
            signedUrls: 0,
            unknownItems: 0,
          },
        },
      } satisfies ProjectMemoryExtractionPlan;
    }

    const sourceInstanceRaw =
      phase1.runRow.providerInstanceId ?? phase1.threadRow?.providerInstanceId ?? null;
    const sourceProviderInstanceId =
      sourceInstanceRaw === null ? null : ProviderInstanceId.make(sourceInstanceRaw);

    let targetSnapshot: ServerProvider | undefined;
    if (providerRegistry !== undefined) {
      const instance = yield* providerRegistry.getInstance(targetModelSelection.instanceId);
      if (instance !== undefined) {
        targetSnapshot = yield* instance.snapshot.getSnapshot;
      }
    }

    // Pinned from this read unless the caller already pinned it, so what is authorized here is
    // exactly what the send will check for.
    const expectedRoute =
      input.expectedRoute ??
      projectMemoryExtractionRouteFor(settings, targetModelSelection.instanceId);

    // Authorization comes first: no conversation text is read before the route and the grant
    // for excerpts have both been checked against the settings as they are now.
    yield* authorizeProjectMemoryExtractionRoute({
      projectId,
      runId: input.runId,
      settings,
      sourceProviderInstanceId,
      targetModelSelection,
      expectedRoute,
      authorization: input.authorization,
      includeConversationSummary: input.includeConversationSummary,
      providerSnapshot: targetSnapshot,
    });

    // Conversation text is read only once the route and the grant for excerpts have been checked.
    const runRow = phase1.runRow;
    const rawMessageRows: MessageDbRow[] = [];
    if (
      input.rawMessages === undefined &&
      input.includeConversationSummary === true &&
      input.authorization?.allowConversationSummary === true
    ) {
      yield* Effect.gen(function* () {
        const runPayload = parseJsonObject(runRow.payloadJson);
        const userMessageId =
          typeof runPayload.userMessageId === "string" && runPayload.userMessageId.length > 0
            ? runPayload.userMessageId
            : null;
        let triggerUserRow: MessageDbRow | undefined;
        if (userMessageId !== null) {
          const byId = yield* sql<MessageDbRow>`
            SELECT role, streaming, payload_json AS "payloadJson"
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ${input.threadId}
              AND message_id = ${userMessageId}
              AND streaming = 0
              AND role = 'user'
            LIMIT 1
          `;
          triggerUserRow = byId[0];
        }
        if (triggerUserRow === undefined) {
          const byRun = yield* sql<MessageDbRow>`
            SELECT role, streaming, payload_json AS "payloadJson"
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ${input.threadId}
              AND run_id = ${input.runId}
              AND streaming = 0
              AND role = 'user'
            ORDER BY created_at ASC, message_id ASC
            LIMIT 1
          `;
          triggerUserRow = byRun[0];
        }
        const finalAssistantRows = yield* sql<MessageDbRow>`
          SELECT role, streaming, payload_json AS "payloadJson"
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${input.threadId}
            AND run_id = ${input.runId}
            AND streaming = 0
            AND role = 'assistant'
          ORDER BY created_at DESC, message_id DESC
          LIMIT 1
        `;
        if (triggerUserRow !== undefined) rawMessageRows.push(triggerUserRow);
        if (finalAssistantRows[0] !== undefined) rawMessageRows.push(finalAssistantRows[0]);
      }).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(mapStorageError(projectId, "Failed to load conversation evidence.")),
      );
    }

    const [threadPendingNotes, firstActivePage] = yield* Effect.all([
      projectMemory.listNotes({
        environmentId,
        projectId,
        threadId: input.threadId,
        status: "pending",
        // Notes a refused route left pending belong to their own runs, and older ones would
        // fill the scan limit before this run's note is reached.
        unassignedOrRunId: input.runId,
      }),
      projectMemory.listEntries({
        environmentId,
        projectId,
        status: "active",
        limit: 50,
      }),
    ]);

    const secondActivePage =
      firstActivePage.nextCursor !== null
        ? yield* projectMemory.listEntries({
            environmentId,
            projectId,
            status: "active",
            limit: 50,
            cursor: firstActivePage.nextCursor,
          })
        : null;

    const sortedNotes = [...threadPendingNotes].toSorted((a, b) => {
      const aExact = a.runId === input.runId ? 0 : 1;
      const bExact = b.runId === input.runId ? 0 : 1;
      return aExact - bExact;
    });

    const candidateNotes: ProjectMemoryExtractionNoteInput[] = sortedNotes.map((note) => ({
      noteId: note.noteId,
      category: note.category,
      title: note.title,
      body: note.body,
      tags: note.tags,
      files: note.files.map((file) => ({
        relativePath: file.relativePath,
        ...(file.line === undefined ? {} : { line: file.line }),
      })),
    }));

    const checkpointFilesInput: ProjectMemoryExtractionCheckpointFileInput[] =
      input.checkpointFiles !== undefined
        ? [...input.checkpointFiles]
        : phase1.checkpointRows.flatMap((row) => {
            const payload = parseJsonObject(row.payloadJson);
            const files = Array.isArray(payload.files) ? payload.files : [];
            return files.flatMap((entry): ProjectMemoryExtractionCheckpointFileInput[] => {
              if (typeof entry !== "object" || entry === null) return [];
              const record = entry as Record<string, unknown>;
              if (typeof record.path !== "string") return [];
              return [
                {
                  path: record.path,
                  ...(typeof record.previousPath === "string"
                    ? { previousPath: record.previousPath }
                    : {}),
                  additions: typeof record.additions === "number" ? record.additions : 0,
                  deletions: typeof record.deletions === "number" ? record.deletions : 0,
                  ...(typeof record.kind === "string" ? { kind: record.kind } : {}),
                },
              ];
            });
          });

    const rawMessages: ReadonlyArray<ProjectMemoryRawMessageEvidence> =
      input.rawMessages !== undefined
        ? input.rawMessages
        : rawMessageRows.map((row) => {
            const payload = parseJsonObject(row.payloadJson);
            return {
              role: row.role,
              streaming: row.streaming !== 0,
              text: payload.text,
              workflowScript: payload.workflowScript,
              attachments: Array.isArray(payload.attachments) ? payload.attachments : undefined,
              context:
                typeof payload.context === "object" && payload.context !== null
                  ? (payload.context as Record<string, unknown>)
                  : undefined,
            };
          });

    const existingActiveEntries = [
      ...firstActivePage.entries,
      ...(secondActivePage?.entries ?? []),
    ].filter((entry): entry is ProjectMemoryActiveEntry => entry.status === "active");

    const evidence = collectWhitelistedProjectMemoryEvidence({
      explicitNotes: candidateNotes,
      checkpointFiles: checkpointFilesInput,
      existingEntries: existingActiveEntries,
      includeConversationSummary: input.includeConversationSummary,
      allowConversationSummary: input.authorization?.allowConversationSummary,
      rawMessages,
      rawTurnItems: input.rawTurnItems,
    });

    const baseRevision = firstActivePage.revision;
    const baseGeneration = firstActivePage.generation;
    const runOrdinal = Number(phase1.runRow.ordinal);

    if (!evidence.hasEvidence) {
      return {
        status: "skipped",
        skipReason: "no_evidence",
        environmentId,
        projectId,
        threadId: input.threadId,
        runId: input.runId,
        runOrdinal,
        baseRevision,
        baseGeneration,
        sourceProviderInstanceId,
        targetModelSelection,
        drafts: [],
        consumedNoteIds: [],
        candidateStats: {
          generatedCount: 0,
          acceptedCount: 0,
          droppedCount: 0,
          duplicateCount: 0,
        },
        evidenceSummary: {
          explicitNoteCount: 0,
          checkpointFileCount: 0,
          omittedCheckpointFileCount: 0,
          conversationHighlightCount: 0,
          droppedCounts: evidence.droppedCounts,
        },
      } satisfies ProjectMemoryExtractionPlan;
    }

    const threadPayload = phase1.threadRow ? parseJsonObject(phase1.threadRow.payloadJson) : {};
    const worktreePath =
      typeof threadPayload.worktreePath === "string" && threadPayload.worktreePath.length > 0
        ? threadPayload.worktreePath
        : null;
    const cwd = worktreePath ?? phase1.projectRow?.workspaceRoot ?? process.cwd();

    // Phase 2: transaction-free LLM extraction call.
    const generated = yield* textGeneration
      .extractProjectMemory({
        cwd,
        projectId,
        ...(phase1.projectRow?.title ? { projectTitle: phase1.projectRow.title } : {}),
        explicitNotes: evidence.explicitNotes,
        checkpointFiles: evidence.checkpointFiles,
        ...(evidence.checkpointSummary ? { checkpointSummary: evidence.checkpointSummary } : {}),
        existingEntries: evidence.existingEntries,
        ...(evidence.conversationHighlights.length > 0
          ? { conversationHighlights: evidence.conversationHighlights }
          : {}),
        modelSelection: targetModelSelection,
        // Routing only; the prompt builders never read it. The send checks the route again, and
        // checks the grant for excerpts whenever the request carries any.
        expectedRoute:
          expectedRoute.kind === "http"
            ? {
                ...expectedRoute,
                includesConversationSummary: evidence.conversationHighlights.length > 0,
              }
            : expectedRoute,
      })
      .pipe(
        Effect.mapError((error) => {
          if (isProjectMemoryExtractionRouteRefusal(error)) {
            return new ProjectMemoryError({
              code: "access_denied",
              message: truncateUtf8Safe(
                scrubProjectMemorySensitiveText(error.detail).text ||
                  "Project memory extraction route was refused.",
                240,
                480,
              ),
              projectId,
              denialReason: "unauthorized_route",
            });
          }
          const classified =
            TextGenerationOperations.classifyProjectMemoryTextGenerationFailure(error);
          const safeDetail = truncateUtf8Safe(
            scrubProjectMemorySensitiveText(error.detail).text ||
              "Project memory extraction failed.",
            240,
            480,
          );
          return new ProjectMemoryExtractionError({
            projectId,
            runId: input.runId,
            category: classified.category,
            retryable: classified.retryable,
            detail: safeDetail,
            cause: error,
          });
        }),
      );

    // Phase 3: deterministic budget trimming & wrapper check outside any DB transaction.
    const now = DateTime.formatIso(yield* DateTime.now);
    const firstCheckpoint = phase1.checkpointRows[0];
    const firstCheckpointPayload = firstCheckpoint
      ? parseJsonObject(firstCheckpoint.payloadJson)
      : {};
    const checkpointScopeId = input.checkpointScopeId ?? firstCheckpoint?.scopeId ?? null;
    const checkpointRef =
      input.checkpointRef ??
      (typeof firstCheckpointPayload.ref === "string" ? firstCheckpointPayload.ref : null);
    const trimmedScopeId = checkpointScopeId?.trim() ?? "";
    const trimmedCheckpointRef = checkpointRef?.trim() ?? "";
    const allowedEvidencePaths = collectAllowedEvidencePaths({
      checkpointFiles: evidence.checkpointFiles,
      explicitNotes: evidence.explicitNotes,
      existingEntries: existingActiveEntries,
      conversationHighlights: evidence.conversationHighlights,
    });

    const pinnedNoteIds = new Set(
      sortedNotes.filter((note) => note.pinned === true).map((note) => note.noteId),
    );
    const trimmed = trimProjectMemoryCandidatesToBudget({
      projectId,
      baseRevision,
      baseGeneration,
      candidates: generated.entries,
      existingEntries: existingActiveEntries,
      explicitNotes: evidence.explicitNotes,
      pinnedNoteIds,
      allowedEvidencePaths,
      hasCheckpointFiles: evidence.checkpointFiles.length > 0,
      source: {
        projectId,
        threadId: input.threadId,
        runId: input.runId,
        runOrdinal,
        ...(trimmedScopeId.length > 0
          ? { checkpointScopeId: CheckpointScopeId.make(trimmedScopeId) }
          : {}),
        ...(trimmedCheckpointRef.length > 0
          ? { checkpointRef: CheckpointRef.make(trimmedCheckpointRef) }
          : {}),
        providerDriver: phase1.runRow.provider,
        providerInstanceId: sourceProviderInstanceId,
        threadTitle: phase1.threadRow?.title ?? null,
      },
      now,
    });

    // Only mark explicit notes consumed when drafts commit or the note duplicates existing memory.
    const consumedNoteIds =
      trimmed.drafts.length > 0
        ? evidence.explicitNotes.map((note) => note.noteId)
        : evidence.explicitNotes
            .filter((note) => trimmed.duplicateNoteIds.has(note.noteId))
            .map((note) => note.noteId);

    return {
      status: trimmed.drafts.length === 0 ? "skipped" : "extracted",
      ...(trimmed.drafts.length === 0 ? { skipReason: "empty_extraction" as const } : {}),
      environmentId,
      projectId,
      threadId: input.threadId,
      runId: input.runId,
      runOrdinal,
      baseRevision,
      baseGeneration,
      sourceProviderInstanceId,
      targetModelSelection,
      drafts: trimmed.drafts,
      consumedNoteIds,
      candidateStats: {
        generatedCount: generated.entries.length,
        acceptedCount: trimmed.drafts.length,
        droppedCount: Math.max(0, generated.entries.length - trimmed.drafts.length),
        duplicateCount: trimmed.duplicateCount,
      },
      evidenceSummary: {
        explicitNoteCount: evidence.explicitNotes.length,
        checkpointFileCount: evidence.checkpointFiles.length,
        omittedCheckpointFileCount: evidence.checkpointSummary?.omittedFiles ?? 0,
        conversationHighlightCount: evidence.conversationHighlights.length,
        droppedCounts: evidence.droppedCounts,
      },
    } satisfies ProjectMemoryExtractionPlan;
  });

  return ProjectMemoryExtractor.of({ extractForRun });
});

export const layer = Layer.effect(ProjectMemoryExtractor, make);
