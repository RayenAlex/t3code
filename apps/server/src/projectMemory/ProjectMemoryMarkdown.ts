import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

import type { EnvironmentId, IsoDateTime, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_MEMORY_CATEGORIES,
  PROJECT_MEMORY_MAX_ACTIVE_ENTRIES,
  PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS,
  PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
  PROJECT_MEMORY_MAX_IMPORT_BYTES,
  PROJECT_MEMORY_MAX_PINNED_ENTRIES,
  PROJECT_MEMORY_MAX_PINNED_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY,
  PROJECT_MEMORY_MAX_RELATED_PATH_CHARS,
  PROJECT_MEMORY_MAX_TAGS_PER_ENTRY,
  PROJECT_MEMORY_MAX_TAG_CHARS,
  type ProjectMemoryActiveEntry,
  ProjectMemoryArchiveReason,
  type ProjectMemoryCategory,
  type ProjectMemoryEntry,
  ProjectMemoryError,
  type ProjectMemoryFileAnchor,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { containsHighConfidenceSecret } from "../memory/MemorySanitization.ts";
import {
  estimateOuterWrapperOverheadBytes,
  layoutSnapshot,
  type SnapshotLayoutResult,
} from "../memory/MemorySnapshot.ts";

const MANAGED_PROJECT_MEMORY_DIR = "project-memory";

const VALID_MANAGED_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;
const HEADER_LINE_RE = /^<!--\s*t3-project-memory:(v\d+)\s+(.*?)\s*-->$/;
const ENTRY_META_COMMENT_RE = /^<!--\s*entry:(v\d+)\s+(\{.*\})\s*-->$/;
const ATTR_PAIR_RE = /([a-zA-Z0-9_]+)="((?:[^"\\]|\\.)*)"/g;

const EntryMetaCommentPayload = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.Literals(PROJECT_MEMORY_CATEGORIES)),
  status: Schema.optionalKey(Schema.Literals(["active", "archived"])),
  pinned: Schema.optionalKey(Schema.Boolean),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        relativePath: Schema.String,
        line: Schema.optionalKey(Schema.Number),
        visibleInWorktree: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  archiveReason: Schema.optionalKey(ProjectMemoryArchiveReason),
});

type EntryMetaCommentDto = typeof EntryMetaCommentPayload.Type;

const decodeEntryMetaPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(EntryMetaCommentPayload),
);

function escapeAttrValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("--", "\\u002d\\u002d");
}

function unescapeAttrValue(value: string): string {
  return value.replaceAll("\\u002d\\u002d", "--").replaceAll('\\"', '"').replaceAll("\\\\", "\\");
}

function sanitizeCommentClose(value: string): string {
  return value.replaceAll("-->", "\\u002d\\u002d>");
}

function isInsideRealRoot(path: Path.Path, realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function platformErrnoCode(error: PlatformError.PlatformError): string | undefined {
  const cause = error.reason.cause;
  return cause !== null && typeof cause === "object" && "code" in cause
    ? String((cause as { code?: unknown }).code)
    : undefined;
}

function isNotFoundError(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound" || platformErrnoCode(error) === "ENOENT";
}

function isSymlinkTraversalError(error: PlatformError.PlatformError): boolean {
  const code = platformErrnoCode(error);
  return code === "ELOOP" || code === "ENOTDIR";
}

function openNoFollow(
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
  options: {
    readonly flag: "r" | "w";
    readonly mode?: number | undefined;
  },
) {
  return fileSystem.open(targetPath, { ...options, noFollow: true }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "BadArgument",
      () => fileSystem.open(targetPath, options),
    ),
  );
}

export function managedProjectMemoryFileName(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  const hash = bytesToHex(sha256(new TextEncoder().encode(`${environmentId}\0${projectId}`))).slice(
    0,
    24,
  );
  return `memory-${hash}.md`;
}

function managedProjectMemoryRelativePath(fileName: string): string {
  return `${MANAGED_PROJECT_MEMORY_DIR}/${fileName}`;
}

function validateManagedFileName(
  relativePathOrFileName: string,
  projectId?: ProjectId,
): Effect.Effect<string, ProjectMemoryError> {
  const normalized = relativePathOrFileName.trim();
  if (normalized.length === 0 || normalized.includes("\0") || normalized.includes("\\")) {
    return Effect.fail(
      new ProjectMemoryError({
        code: "invalid_path",
        message: "Invalid managed project memory file path.",
        ...(projectId === undefined ? {} : { projectId }),
      }),
    );
  }
  const stripped = normalized.startsWith(`${MANAGED_PROJECT_MEMORY_DIR}/`)
    ? normalized.slice(MANAGED_PROJECT_MEMORY_DIR.length + 1)
    : normalized;
  if (
    stripped.includes("/") ||
    stripped.includes("..") ||
    !VALID_MANAGED_FILENAME_RE.test(stripped)
  ) {
    return Effect.fail(
      new ProjectMemoryError({
        code: "invalid_path",
        message: "Managed project memory file path escapes the managed directory.",
        ...(projectId === undefined ? {} : { projectId }),
      }),
    );
  }
  return Effect.succeed(stripped);
}

const resolveSafeManagedTarget = Effect.fn("ProjectMemoryMarkdown.resolveSafeManagedTarget")(
  function* (input: {
    readonly stateDir: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly relativePathOrFileName: string;
    readonly createDir: boolean;
    readonly projectId?: ProjectId;
  }) {
    const fileName = yield* validateManagedFileName(input.relativePathOrFileName, input.projectId);
    const invalidPath = (message: string) =>
      new ProjectMemoryError({
        code: "invalid_path",
        message,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });
    const storageError = (message: string) =>
      new ProjectMemoryError({
        code: "storage_error",
        message,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      });

    const resolvedStateDir = input.path.resolve(input.stateDir);
    const realStateDir = yield* input.fileSystem
      .realPath(resolvedStateDir)
      .pipe(Effect.mapError(() => storageError("Failed to resolve server state directory.")));

    const managedRoot = input.path.join(realStateDir, MANAGED_PROJECT_MEMORY_DIR);
    const rootLstat = yield* input.fileSystem.lstat(managedRoot).pipe(
      Effect.catchIf(isNotFoundError, () => Effect.succeed(null)),
      Effect.mapError(() => storageError("Failed to inspect managed project memory directory.")),
    );

    if (rootLstat !== null) {
      if (rootLstat.type === "SymbolicLink") {
        return yield* invalidPath("Managed project memory directory must not be a symlink.");
      }
      if (rootLstat.type !== "Directory") {
        return yield* invalidPath("Managed project memory root is not a directory.");
      }
    } else if (input.createDir) {
      yield* input.fileSystem
        .makeDirectory(managedRoot, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError(() => storageError("Failed to create managed project memory directory.")),
        );
    } else {
      return {
        exists: false as const,
        fileName,
        managedRelativePath: managedProjectMemoryRelativePath(fileName),
        targetPath: input.path.join(managedRoot, fileName),
      };
    }

    const realManagedRoot = yield* input.fileSystem
      .realPath(managedRoot)
      .pipe(
        Effect.mapError(() => invalidPath("Failed to resolve managed project memory directory.")),
      );
    if (
      !isInsideRealRoot(input.path, realStateDir, realManagedRoot) ||
      realManagedRoot !== managedRoot
    ) {
      return yield* invalidPath("Managed project memory directory resolved outside state root.");
    }

    const targetPath = input.path.join(realManagedRoot, fileName);
    const targetLstat = yield* input.fileSystem.lstat(targetPath).pipe(
      Effect.catchIf(isNotFoundError, () => Effect.succeed(null)),
      Effect.mapError(() => storageError("Failed to inspect managed project memory file.")),
    );

    if (targetLstat !== null) {
      if (targetLstat.type === "SymbolicLink") {
        return yield* invalidPath("Managed project memory file must not be a symlink.");
      }
      if (targetLstat.type !== "File") {
        return yield* invalidPath("Managed project memory path is not a regular file.");
      }
      const realTarget = yield* input.fileSystem
        .realPath(targetPath)
        .pipe(Effect.mapError(() => invalidPath("Failed to resolve managed project memory file.")));
      if (!isInsideRealRoot(input.path, realManagedRoot, realTarget)) {
        return yield* invalidPath("Managed project memory file resolved outside managed root.");
      }
    }

    return {
      exists: targetLstat !== null,
      fileName,
      managedRelativePath: managedProjectMemoryRelativePath(fileName),
      targetPath,
    };
  },
);

export const writeManagedProjectMemoryFile = Effect.fn(
  "ProjectMemoryMarkdown.writeManagedProjectMemoryFile",
)(function* (input: {
  readonly stateDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly markdown: string;
  readonly relativePath?: string;
}) {
  const fileName =
    input.relativePath ?? managedProjectMemoryFileName(input.environmentId, input.projectId);
  const resolved = yield* resolveSafeManagedTarget({
    stateDir: input.stateDir,
    fileSystem: input.fileSystem,
    path: input.path,
    relativePathOrFileName: fileName,
    createDir: true,
    projectId: input.projectId,
  });

  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* openNoFollow(input.fileSystem, resolved.targetPath, {
        flag: "w",
        mode: 0o600,
      });
      yield* handle.writeAll(new TextEncoder().encode(input.markdown));
      yield* handle.sync;
    }),
  ).pipe(
    Effect.mapError((error) => {
      if (isSymlinkTraversalError(error)) {
        return new ProjectMemoryError({
          code: "invalid_path",
          message: "Managed project memory file refused symlink traversal.",
          projectId: input.projectId,
        });
      }
      return new ProjectMemoryError({
        code: "storage_error",
        message: "Failed to write managed project memory file.",
        projectId: input.projectId,
      });
    }),
  );

  return {
    managedFileName: resolved.fileName,
    managedRelativePath: resolved.managedRelativePath,
    absolutePath: resolved.targetPath,
    byteLength: utf8ByteLength(input.markdown),
  };
});

export const readManagedProjectMemoryFile = Effect.fn(
  "ProjectMemoryMarkdown.readManagedProjectMemoryFile",
)(function* (input: {
  readonly stateDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly relativePath?: string;
}) {
  const fileName =
    input.relativePath ?? managedProjectMemoryFileName(input.environmentId, input.projectId);
  const resolved = yield* resolveSafeManagedTarget({
    stateDir: input.stateDir,
    fileSystem: input.fileSystem,
    path: input.path,
    relativePathOrFileName: fileName,
    createDir: false,
    projectId: input.projectId,
  });

  if (!resolved.exists) {
    return yield* new ProjectMemoryError({
      code: "not_found",
      message: "Managed project memory file was not found.",
      projectId: input.projectId,
    });
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* openNoFollow(input.fileSystem, resolved.targetPath, {
        flag: "r",
      }).pipe(
        Effect.mapError((error) => {
          if (isSymlinkTraversalError(error)) {
            return new ProjectMemoryError({
              code: "invalid_path",
              message: "Managed project memory file refused symlink traversal.",
              projectId: input.projectId,
            });
          }
          if (isNotFoundError(error)) {
            return new ProjectMemoryError({
              code: "not_found",
              message: "Managed project memory file was not found.",
              projectId: input.projectId,
            });
          }
          return new ProjectMemoryError({
            code: "storage_error",
            message: "Failed to read managed project memory file.",
            projectId: input.projectId,
          });
        }),
      );

      const stat = yield* handle.stat.pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Failed to stat managed project memory file.", {
            projectId: input.projectId,
            cause,
          }),
        ),
        Effect.mapError(
          () =>
            new ProjectMemoryError({
              code: "storage_error",
              message: "Failed to read managed project memory file.",
              projectId: input.projectId,
            }),
        ),
      );
      if (stat.type !== "File") {
        return yield* new ProjectMemoryError({
          code: "invalid_path",
          message: "Managed project memory file refused symlink traversal.",
          projectId: input.projectId,
        });
      }
      if (Number(stat.size) > PROJECT_MEMORY_MAX_IMPORT_BYTES) {
        return yield* new ProjectMemoryError({
          code: "budget_exceeded",
          message: `Managed project memory file exceeds ${PROJECT_MEMORY_MAX_IMPORT_BYTES} bytes.`,
          projectId: input.projectId,
        });
      }

      const chunks: Array<Uint8Array> = [];
      let totalBytes = 0;
      const readChunkSize = Math.min(65_536, PROJECT_MEMORY_MAX_IMPORT_BYTES + 1);
      while (true) {
        const nextChunk = yield* handle.readAlloc(readChunkSize).pipe(
          Effect.tapError((cause) =>
            Effect.logDebug("Failed to read chunk from managed project memory file.", {
              projectId: input.projectId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new ProjectMemoryError({
                code: "storage_error",
                message: "Failed to read managed project memory file.",
                projectId: input.projectId,
              }),
          ),
        );
        if (Option.isNone(nextChunk)) break;
        const bytes = nextChunk.value;
        totalBytes += bytes.byteLength;
        if (totalBytes > PROJECT_MEMORY_MAX_IMPORT_BYTES) {
          return yield* new ProjectMemoryError({
            code: "budget_exceeded",
            message: `Managed project memory file exceeds ${PROJECT_MEMORY_MAX_IMPORT_BYTES} bytes.`,
            projectId: input.projectId,
          });
        }
        chunks.push(bytes);
      }

      const buffer = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (buffer.includes(0)) {
        return yield* new ProjectMemoryError({
          code: "invalid_markdown",
          message: "Managed project memory file is not valid UTF-8 Markdown.",
          projectId: input.projectId,
        });
      }

      return yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(buffer),
        catch: () =>
          new ProjectMemoryError({
            code: "invalid_markdown",
            message: "Managed project memory file is not valid UTF-8 Markdown.",
            projectId: input.projectId,
          }),
      });
    }),
  );
});

export const deleteManagedProjectMemoryFile = Effect.fn(
  "ProjectMemoryMarkdown.deleteManagedProjectMemoryFile",
)(function* (input: {
  readonly stateDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const fileName = managedProjectMemoryFileName(input.environmentId, input.projectId);
  const resolved = yield* resolveSafeManagedTarget({
    stateDir: input.stateDir,
    fileSystem: input.fileSystem,
    path: input.path,
    relativePathOrFileName: fileName,
    createDir: false,
    projectId: input.projectId,
  });
  if (!resolved.exists) return;

  const stat = yield* input.fileSystem.lstat(resolved.targetPath).pipe(
    Effect.catchIf(isNotFoundError, () => Effect.succeed(null)),
    Effect.tapError((cause) =>
      Effect.logDebug("Failed to lstat managed project memory file for removal.", {
        projectId: input.projectId,
        cause,
      }),
    ),
    Effect.mapError(
      () =>
        new ProjectMemoryError({
          code: "storage_error",
          message: "Failed to remove managed project memory file.",
          projectId: input.projectId,
        }),
    ),
  );
  if (stat === null) return;
  if (stat.type === "SymbolicLink") {
    return yield* new ProjectMemoryError({
      code: "invalid_path",
      message: "Failed to remove managed project memory file.",
      projectId: input.projectId,
    });
  }

  yield* input.fileSystem.remove(resolved.targetPath).pipe(
    Effect.catchIf(isNotFoundError, () => Effect.void),
    Effect.mapError(
      (error) =>
        new ProjectMemoryError({
          code: isSymlinkTraversalError(error) ? "invalid_path" : "storage_error",
          message: "Failed to remove managed project memory file.",
          projectId: input.projectId,
        }),
    ),
  );
});

const PROJECT_MEMORY_OUTER_WRAPPER_BYTES = estimateOuterWrapperOverheadBytes("project_memory");

export function layoutProjectMemorySnapshot(input: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly entries: ReadonlyArray<ProjectMemoryActiveEntry>;
  readonly archivedCount?: number | undefined;
  readonly protectedIds?: ReadonlySet<string> | undefined;
}): SnapshotLayoutResult {
  return layoutSnapshot({
    domain: "project",
    projectId: input.projectId,
    revision: input.revision,
    generation: input.generation,
    archivedCount: input.archivedCount ?? 0,
    protectedIds: input.protectedIds,
    entries: input.entries.map((entry) => ({
      id: entry.id,
      category: entry.category,
      title: entry.title,
      body: entry.body,
      tags: entry.tags,
      files: entry.files,
      pinned: entry.pinned === true,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      lastRecalledAt: entry.lastRecalledAt ?? null,
    })),
    budget: {
      maxActiveEntries: PROJECT_MEMORY_MAX_ACTIVE_ENTRIES,
      maxPinnedEntries: PROJECT_MEMORY_MAX_PINNED_ENTRIES,
      maxPinnedBytes: PROJECT_MEMORY_MAX_PINNED_SNAPSHOT_BYTES,
      maxOuterBytes: PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
      outerWrapperBytes: PROJECT_MEMORY_OUTER_WRAPPER_BYTES,
    },
  });
}

export function renderProjectMemorySnapshot(input: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly entries: ReadonlyArray<ProjectMemoryActiveEntry>;
  readonly archivedCount?: number | undefined;
}): string {
  return layoutProjectMemorySnapshot(input).renderedContent;
}

export function renderProjectMemoryMarkdown(input: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly generation: number;
  readonly entries: ReadonlyArray<ProjectMemoryEntry>;
  readonly includeArchived: boolean;
  readonly canonicalKeyHint: string | null;
  readonly exportedAt: IsoDateTime;
}): string {
  const headerAttrs = [
    `projectId="${escapeAttrValue(input.projectId)}"`,
    `revision="${input.revision}"`,
    `generation="${input.generation}"`,
    ...(input.canonicalKeyHint === null
      ? []
      : [`canonicalKey="${escapeAttrValue(input.canonicalKeyHint)}"`]),
    `exportedAt="${escapeAttrValue(input.exportedAt)}"`,
  ];

  const blocks: Array<string> = [
    `<!-- t3-project-memory:v1 ${headerAttrs.join(" ")} -->`,
    "# Project Memory",
  ];

  const active = input.entries.filter(
    (entry): entry is ProjectMemoryActiveEntry => entry.status === "active",
  );
  const archived = input.includeArchived
    ? input.entries.filter((entry) => entry.status === "archived")
    : [];

  const formatEntry = (entry: ProjectMemoryEntry): string => {
    const metaDto = {
      id: entry.id,
      category: entry.category,
      status: entry.status,
      pinned: entry.pinned === true,
      ...(entry.tags.length > 0 ? { tags: entry.tags } : {}),
      ...(entry.files.length > 0 ? { files: entry.files } : {}),
      ...(entry.status === "archived" ? { archiveReason: entry.archiveReason } : {}),
    } satisfies EntryMetaCommentDto;
    const metaJson = sanitizeCommentClose(JSON.stringify(metaDto));
    return [`### [${entry.id}] ${entry.title}`, `<!-- entry:v1 ${metaJson} -->`, entry.body].join(
      "\n",
    );
  };

  for (const category of PROJECT_MEMORY_CATEGORIES) {
    const group = active.filter((entry) => entry.category === category);
    blocks.push(`## ${category}`);
    if (group.length === 0) {
      blocks.push("_None_");
      continue;
    }
    for (const entry of group) {
      blocks.push(formatEntry(entry));
    }
  }

  if (input.includeArchived && archived.length > 0) {
    blocks.push("## ARCHIVED");
    for (const entry of archived) {
      blocks.push(formatEntry(entry));
    }
  }

  return `${blocks.join("\n\n")}\n`;
}

export interface ParsedProjectMemoryEntry {
  readonly id: string | null;
  readonly category: ProjectMemoryCategory;
  readonly status: "active" | "archived";
  readonly pinned?: boolean;
  readonly title: string;
  readonly body: string;
  readonly tags: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ProjectMemoryFileAnchor>;
}

export interface ParsedProjectMemoryMarkdown {
  readonly headerProjectId: string | null;
  readonly headerRevision: number | null;
  readonly headerCanonicalKey: string | null;
  readonly entries: ReadonlyArray<ParsedProjectMemoryEntry>;
  readonly archivedEntries: ReadonlyArray<ParsedProjectMemoryEntry>;
  readonly warnings: ReadonlyArray<string>;
}

function sanitizeImportedFileAnchor(
  raw: { readonly relativePath: string; readonly line?: number },
  warnings: string[],
): ProjectMemoryFileAnchor | null {
  const trimmed = raw.relativePath.trim().replaceAll("\\", "/");
  if (
    trimmed.length === 0 ||
    trimmed.length > PROJECT_MEMORY_MAX_RELATED_PATH_CHARS ||
    trimmed.startsWith("/") ||
    trimmed.includes("\0") ||
    trimmed.split("/").some((segment) => segment === "..")
  ) {
    warnings.push(`Skipped unsafe file anchor '${raw.relativePath}' during Markdown import.`);
    return null;
  }
  const line =
    raw.line !== undefined && Number.isInteger(raw.line) && raw.line >= 1 ? raw.line : undefined;
  return line === undefined ? { relativePath: trimmed } : { relativePath: trimmed, line };
}

export const parseProjectMemoryMarkdown = Effect.fn(
  "ProjectMemoryMarkdown.parseProjectMemoryMarkdown",
)(function* (input: {
  readonly projectId: ProjectId;
  readonly markdown: string;
  readonly canonicalKeyHint?: string | null;
}) {
  if (utf8ByteLength(input.markdown) > PROJECT_MEMORY_MAX_IMPORT_BYTES) {
    return yield* new ProjectMemoryError({
      code: "budget_exceeded",
      message: `Imported Markdown exceeds ${PROJECT_MEMORY_MAX_IMPORT_BYTES} bytes.`,
      projectId: input.projectId,
    });
  }
  const normalized = input.markdown.replaceAll("\r\n", "\n");
  if (normalized.trim().length === 0) {
    return yield* new ProjectMemoryError({
      code: "invalid_markdown",
      message: "Imported Markdown is empty.",
      projectId: input.projectId,
    });
  }

  const lines = normalized.split("\n");
  const warnings: string[] = [];
  let headerProjectId: string | null = null;
  let headerRevision: number | null = null;
  let headerCanonicalKey: string | null = null;

  let currentSection: ProjectMemoryCategory | "ARCHIVED" | null = null;
  let sawKnownSection = false;
  let inCodeFence: string | null = null;

  interface PendingEntry {
    section: ProjectMemoryCategory | "ARCHIVED";
    headingId: string | null;
    title: string;
    metaComment: string | null;
    bodyLines: string[];
  }
  const pendingEntries: PendingEntry[] = [];
  let currentEntry: PendingEntry | null = null;

  const flushCurrentEntry = () => {
    if (currentEntry !== null) {
      pendingEntries.push(currentEntry);
      currentEntry = null;
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const trimmed = line.trim();

    if (inCodeFence === null) {
      const headerMatch = HEADER_LINE_RE.exec(trimmed);
      if (headerMatch !== null) {
        const version = headerMatch[1];
        if (version !== "v1") {
          return yield* new ProjectMemoryError({
            code: "invalid_markdown",
            message: `Unsupported Project Memory Markdown version '${version}'.`,
            projectId: input.projectId,
          });
        }
        const attrText = headerMatch[2] ?? "";
        const attrs = new Map<string, string>();
        ATTR_PAIR_RE.lastIndex = 0;
        for (
          let match = ATTR_PAIR_RE.exec(attrText);
          match !== null;
          match = ATTR_PAIR_RE.exec(attrText)
        ) {
          attrs.set(match[1]!, unescapeAttrValue(match[2]!));
        }
        headerProjectId = attrs.get("projectId") ?? null;
        const rawRev = attrs.get("revision");
        if (rawRev !== undefined) {
          const parsedRev = Number(rawRev);
          if (!Number.isInteger(parsedRev) || parsedRev < 0) {
            return yield* new ProjectMemoryError({
              code: "invalid_markdown",
              message: "Invalid revision in Project Memory Markdown header.",
              projectId: input.projectId,
            });
          }
          headerRevision = parsedRev;
        }
        headerCanonicalKey = attrs.get("canonicalKey") ?? null;
        continue;
      }
    }

    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]![0]!;
      if (inCodeFence === null) {
        inCodeFence = marker;
      } else if (inCodeFence === marker) {
        inCodeFence = null;
      }
      if (currentEntry !== null) {
        currentEntry.bodyLines.push(line);
      }
      continue;
    }

    if (inCodeFence === null) {
      if (trimmed.startsWith("## ")) {
        flushCurrentEntry();
        const sectionName = trimmed.slice(3).trim().toUpperCase();
        if (
          sectionName === "DECISIONS" ||
          sectionName === "LESSONS" ||
          sectionName === "INDEX" ||
          sectionName === "ARCHIVED"
        ) {
          currentSection = sectionName;
          sawKnownSection = true;
        } else {
          currentSection = null;
          warnings.push(`Ignored unrecognized section '## ${trimmed.slice(3).trim()}'.`);
        }
        continue;
      }

      if (trimmed.startsWith("### ") && currentSection !== null) {
        flushCurrentEntry();
        const rawHeading = trimmed.slice(4).trim();
        const idTitleMatch = /^\[([A-Za-z0-9:._-]+)\]\s+(.+)$/.exec(rawHeading);
        const headingId = idTitleMatch ? idTitleMatch[1]! : null;
        const title = (idTitleMatch ? idTitleMatch[2]! : rawHeading).trim();
        if (title.length === 0) {
          return yield* new ProjectMemoryError({
            code: "invalid_markdown",
            message: "Markdown entry heading cannot be empty.",
            projectId: input.projectId,
          });
        }
        currentEntry = {
          section: currentSection,
          headingId,
          title,
          metaComment: null,
          bodyLines: [],
        };
        continue;
      }

      if (
        currentEntry !== null &&
        currentEntry.bodyLines.length === 0 &&
        currentEntry.metaComment === null
      ) {
        const metaMatch = ENTRY_META_COMMENT_RE.exec(trimmed);
        if (metaMatch !== null) {
          if (metaMatch[1] !== "v1") {
            return yield* new ProjectMemoryError({
              code: "invalid_markdown",
              message: `Unsupported entry metadata version '${metaMatch[1]}'.`,
              projectId: input.projectId,
            });
          }
          currentEntry.metaComment = metaMatch[2]!;
          continue;
        }
      }
    }

    if (currentEntry !== null) {
      currentEntry.bodyLines.push(line);
    }
  }

  flushCurrentEntry();

  if (inCodeFence !== null) {
    return yield* new ProjectMemoryError({
      code: "invalid_markdown",
      message: "Unclosed code block in Project Memory Markdown.",
      projectId: input.projectId,
    });
  }

  if (!sawKnownSection) {
    return yield* new ProjectMemoryError({
      code: "invalid_markdown",
      message:
        "Imported Markdown must contain at least one Project Memory section (DECISIONS, LESSONS, INDEX, or ARCHIVED).",
      projectId: input.projectId,
    });
  }

  if (headerProjectId !== null && headerProjectId !== input.projectId) {
    warnings.push(
      `Markdown header projectId '${headerProjectId}' differs from target project '${input.projectId}'.`,
    );
  }
  if (
    headerCanonicalKey !== null &&
    input.canonicalKeyHint !== undefined &&
    input.canonicalKeyHint !== null &&
    headerCanonicalKey !== input.canonicalKeyHint
  ) {
    warnings.push(
      `Canonical key mismatch: file has '${headerCanonicalKey}', project has '${input.canonicalKeyHint}'.`,
    );
  }

  const activeEntries: ParsedProjectMemoryEntry[] = [];
  const archivedEntries: ParsedProjectMemoryEntry[] = [];

  for (const pending of pendingEntries) {
    let parsedMeta: typeof EntryMetaCommentPayload.Type | undefined;
    if (pending.metaComment !== null) {
      const metaResult = yield* Effect.try({
        try: () => decodeEntryMetaPayload(pending.metaComment!),
        catch: () =>
          new ProjectMemoryError({
            code: "invalid_markdown",
            message: `Malformed entry metadata comment for '${pending.title}'.`,
            projectId: input.projectId,
          }),
      });
      parsedMeta = metaResult;
    }

    if (pending.title.length > PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Entry title '${pending.title.slice(0, 32)}...' exceeds ${PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS} characters.`,
        projectId: input.projectId,
      });
    }

    const body = pending.bodyLines.join("\n").trim();
    if (body.length === 0) {
      return yield* new ProjectMemoryError({
        code: "invalid_markdown",
        message: `Entry '${pending.title}' cannot have an empty body.`,
        projectId: input.projectId,
      });
    }
    if (
      body.length > PROJECT_MEMORY_MAX_ENTRY_BODY_CHARS ||
      utf8ByteLength(body) > PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES
    ) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Entry '${pending.title}' exceeds the ${PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES}-byte body limit.`,
        projectId: input.projectId,
      });
    }

    const rawTags = parsedMeta?.tags ?? [];
    if (rawTags.length > PROJECT_MEMORY_MAX_TAGS_PER_ENTRY) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Entry '${pending.title}' exceeds ${PROJECT_MEMORY_MAX_TAGS_PER_ENTRY} tags.`,
        projectId: input.projectId,
      });
    }
    const tags: string[] = [];
    for (const rawTag of rawTags) {
      if (containsHighConfidenceSecret(rawTag)) {
        return yield* new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Project memory tag appears to contain a high-confidence secret or credential and was rejected.",
          projectId: input.projectId,
        });
      }
      const tag = rawTag.trim();
      if (tag.length === 0) continue;
      if (containsHighConfidenceSecret(tag)) {
        return yield* new ProjectMemoryError({
          code: "secret_rejected",
          message:
            "Project memory tag appears to contain a high-confidence secret or credential and was rejected.",
          projectId: input.projectId,
        });
      }
      if (tag.length > PROJECT_MEMORY_MAX_TAG_CHARS) {
        return yield* new ProjectMemoryError({
          code: "budget_exceeded",
          message: `Tag '${tag.slice(0, 24)}...' exceeds ${PROJECT_MEMORY_MAX_TAG_CHARS} characters.`,
          projectId: input.projectId,
        });
      }
      tags.push(tag);
    }

    const rawFiles = parsedMeta?.files ?? [];
    if (rawFiles.length > PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY) {
      return yield* new ProjectMemoryError({
        code: "budget_exceeded",
        message: `Entry '${pending.title}' exceeds ${PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY} file anchors.`,
        projectId: input.projectId,
      });
    }
    const files: ProjectMemoryFileAnchor[] = [];
    for (const rawFile of rawFiles) {
      const anchor = sanitizeImportedFileAnchor(rawFile, warnings);
      if (anchor !== null) files.push(anchor);
    }

    const category: ProjectMemoryCategory =
      pending.section === "ARCHIVED" ? (parsedMeta?.category ?? "LESSONS") : pending.section;
    const status: "active" | "archived" =
      pending.section === "ARCHIVED" || parsedMeta?.status === "archived" ? "archived" : "active";
    const id = (parsedMeta?.id ?? pending.headingId)?.trim() || null;

    const entry: ParsedProjectMemoryEntry = {
      id,
      category,
      status,
      ...(parsedMeta?.pinned === undefined ? {} : { pinned: parsedMeta.pinned }),
      title: pending.title,
      body,
      tags,
      files,
    };
    if (status === "archived") {
      archivedEntries.push(entry);
    } else {
      activeEntries.push(entry);
    }
  }

  return {
    headerProjectId,
    headerRevision,
    headerCanonicalKey,
    entries: activeEntries,
    archivedEntries,
    warnings,
  };
});
