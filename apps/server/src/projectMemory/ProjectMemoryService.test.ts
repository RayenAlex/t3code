import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  PROJECT_MEMORY_MAX_ACTIVE_ENTRIES,
  PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_ARCHIVED_ENTRIES,
  PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN,
  ProjectId,
  ProjectMemoryEntryId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectMemoryMarkdown from "./ProjectMemoryMarkdown.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const makeLayer = (options?: { readonly defaultMode?: "off" | "read-only" | "auto" }) => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-project-memory-test-",
  }).pipe(Layer.provideMerge(layerPlatform));
  const layerPersistence = SqlitePersistence.layerMemory.pipe(
    Layer.provideMerge(layerServerConfig),
  );
  const layerSettings = ServerSettings.layerTest({
    projectMemoryMode: options?.defaultMode ?? "auto",
  }).pipe(Layer.provideMerge(layerServerConfig), Layer.provideMerge(layerPersistence));
  const layerProjectDeps = Layer.mergeAll(
    Layer.succeed(WorkspacePaths.WorkspacePaths, {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
        Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
    }),
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(layerSettings));

  return Layer.mergeAll(
    ProjectMemoryService.layer,
    RuntimeLayer.layerProjectService,
    RuntimeLayer.layerEventSink,
  ).pipe(Layer.provideMerge(layerProjectDeps));
};

it.effect(
  "isolates memory by (environment, projectId), lazy-initializes reads, and enforces mode",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const envA = EnvironmentId.make("env:alpha");
      const envB = EnvironmentId.make("env:beta");
      const proj1 = ProjectId.make("project:one");
      const proj2 = ProjectId.make("project:two");

      const initial = yield* memory.getSummary({ environmentId: envA, projectId: proj1 });
      assert.equal(initial.revision, 0);
      assert.equal(initial.generation, 0);
      assert.equal(initial.activeCount, 0);
      assert.equal(initial.mode, "auto");
      assert.isNull(initial.updatedAt);

      // Read-only summary must not eagerly materialize state rows.
      const stateRowsBefore = yield* sql`SELECT * FROM project_memory_state`;
      assert.lengthOf(stateRowsBefore, 0);

      yield* memory.add({
        environmentId: envA,
        projectId: proj1,
        category: "DECISIONS",
        title: "Env A decision",
        body: "Use WAL mode.",
        source: { kind: "manual", projectId: proj1 },
      });
      yield* memory.add({
        environmentId: envB,
        projectId: proj1,
        category: "LESSONS",
        title: "Env B lesson",
        body: "Different environment.",
        source: { kind: "manual", projectId: proj1 },
      });
      yield* memory.add({
        environmentId: envA,
        projectId: proj2,
        category: "INDEX",
        title: "Project 2 index",
        body: "Different project.",
        source: { kind: "manual", projectId: proj2 },
      });

      const listEnvA1 = yield* memory.listEntries({ environmentId: envA, projectId: proj1 });
      const listEnvB1 = yield* memory.listEntries({ environmentId: envB, projectId: proj1 });
      const listEnvA2 = yield* memory.listEntries({ environmentId: envA, projectId: proj2 });
      assert.deepEqual(
        listEnvA1.entries.map((entry) => entry.title),
        ["Env A decision"],
      );
      assert.deepEqual(
        listEnvB1.entries.map((entry) => entry.title),
        ["Env B lesson"],
      );
      assert.deepEqual(
        listEnvA2.entries.map((entry) => entry.title),
        ["Project 2 index"],
      );

      // Three-state mode enforcement for capture / explicit notes.
      const readOnly = yield* memory.setMode({ projectId: proj1, mode: "read-only" });
      assert.equal(readOnly.mode, "read-only");
      assert.equal(readOnly.modeOrigin, "project");
      assert.isFalse(readOnly.explicitOff);

      const captureBlocked = yield* memory
        .add({
          environmentId: envA,
          projectId: proj1,
          category: "LESSONS",
          title: "Auto capture",
          body: "Should be blocked in read-only mode.",
          source: { kind: "capture", projectId: proj1 },
        })
        .pipe(Effect.flip);
      assert.equal(captureBlocked.code, "mode_disabled");
      assert.equal(captureBlocked.denialReason, "mode_read_only");

      const explicitOff = yield* memory.setMode({ projectId: proj1, mode: "off" });
      assert.equal(explicitOff.mode, "off");
      assert.isTrue(explicitOff.explicitOff);

      const noteBlocked = yield* memory
        .recordNote({
          environmentId: envA,
          projectId: proj1,
          threadId: ThreadId.make("thread:1"),
          title: "Blocked note",
          body: "Should fail when mode is off.",
        })
        .pipe(Effect.flip);
      assert.equal(noteBlocked.code, "mode_disabled");
      assert.equal(noteBlocked.denialReason, "mode_off");

      const inherited = yield* memory.setMode({ projectId: proj1, mode: null });
      assert.equal(inherited.mode, "auto");
      assert.equal(inherited.modeOrigin, "default");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "commits add, supersede, archive, restore, clear, restoreCleared, and purge atomically with CAS and receipts",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:tx-cas");
      const threadId = ThreadId.make("thread:tx-1");
      const runId1 = RunId.make("run:1");
      const runId2 = RunId.make("run:2");

      yield* TestClock.setTime(Date.parse("2026-12-01T10:00:00.000Z"));
      const note = yield* memory.recordNote({
        projectId,
        threadId,
        runId: runId1,
        category: "DECISIONS",
        title: "Explicit note",
        body: "Keep SQLite transactions short.",
        tags: ["sqlite"],
        files: [{ relativePath: "apps/server/src/projectMemory/ProjectMemoryService.ts", line: 1 }],
      });
      assert.equal(note.status, "pending");

      const added = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Keep SQLite transactions short",
        body: "Never hold transactions across LLM calls.",
        tags: ["sqlite"],
        files: [{ relativePath: "apps/server/src/projectMemory/ProjectMemoryService.ts", line: 1 }],
        source: { kind: "capture", projectId, threadId, runId: runId1, runOrdinal: 1 },
        expectedRevision: 0,
        expectedGeneration: 0,
        receipt: { runId: runId1, operation: "capture", threadId },
        consumedNoteIds: [note.noteId],
      });
      assert.equal(added.revision, 1);
      assert.equal(added.generation, 0);
      assert.isFalse(added.deduplicated);

      const consumedNotes = yield* memory.listNotes({ projectId, status: "consumed" });
      assert.lengthOf(consumedNotes, 1);
      assert.equal(consumedNotes[0]?.consumedByRunId, runId1);

      // Replaying the same (projectId, runId, operation) receipt deduplicates cleanly.
      const replay = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Keep SQLite transactions short",
        body: "Never hold transactions across LLM calls.",
        source: { kind: "capture", projectId, threadId, runId: runId1, runOrdinal: 1 },
        expectedRevision: 0,
        expectedGeneration: 0,
        receipt: { runId: runId1, operation: "capture", threadId },
      });
      assert.isTrue(replay.deduplicated);
      assert.equal(replay.revision, 1);
      assert.equal(replay.entry?.id, added.entry?.id);

      const receiptOpt = yield* memory.getReceipt({
        projectId,
        runId: runId1,
        operation: "capture",
      });
      assert.isTrue(Option.isSome(receiptOpt));

      // Stale expectedRevision fails with revision_conflict and leaves state untouched.
      const revConflict = yield* memory
        .add({
          projectId,
          category: "LESSONS",
          title: "Stale write",
          body: "Should fail CAS.",
          source: { kind: "manual", projectId },
          expectedRevision: 0,
        })
        .pipe(Effect.flip);
      assert.equal(revConflict.code, "revision_conflict");
      assert.equal(revConflict.expectedRevision, 0);
      assert.equal(revConflict.actualRevision, 1);

      // Supersede atomically adds replacement and archives old entry.
      yield* TestClock.setTime(Date.parse("2026-12-01T10:01:00.000Z"));
      const superseded = yield* memory.supersede({
        projectId,
        targetEntryId: added.entry!.id,
        expectedRevision: 1,
        expectedGeneration: 0,
        replacement: {
          category: "DECISIONS",
          title: "Keep SQLite transactions short v2",
          body: "Use NodeSqliteClient.readOnly for queries and sql.withTransaction for mutations.",
          source: { kind: "capture", projectId, threadId, runId: runId2, runOrdinal: 2 },
        },
        receipt: { runId: runId2, operation: "capture", threadId },
      });
      assert.equal(superseded.revision, 2);
      assert.equal(superseded.supersededEntry?.status, "archived");
      assert.equal(
        superseded.supersededEntry?.status === "archived"
          ? superseded.supersededEntry.archiveReason
          : null,
        "superseded",
      );
      assert.equal(
        superseded.supersededEntry?.status === "archived"
          ? superseded.supersededEntry.supersededByEntryId
          : null,
        superseded.entry!.id,
      );
      assert.equal(superseded.entry!.supersedesEntryId, added.entry!.id);

      // Archive and restore single entry.
      const archived = yield* memory.archive({
        projectId,
        entryId: superseded.entry!.id,
        expectedRevision: 2,
      });
      assert.equal(archived.revision, 3);
      assert.equal(archived.entry.archiveReason, "manual");

      const restored = yield* memory.restore({
        projectId,
        entryId: superseded.entry!.id,
        expectedRevision: 3,
      });
      assert.equal(restored.revision, 4);
      assert.equal(restored.entry.status, "active");

      // Clear increments both revision and generation, and enables restoreCleared.
      const cleared = yield* memory.clear({ projectId, expectedRevision: 4 });
      assert.equal(cleared.clearedCount, 1);
      assert.equal(cleared.revision, 5);
      assert.equal(cleared.generation, 1);

      const summaryAfterClear = yield* memory.getSummary({ projectId });
      assert.equal(summaryAfterClear.activeCount, 0);
      assert.isTrue(summaryAfterClear.canRestoreClear);

      // Old generation fails CAS with generation_conflict.
      const genConflict = yield* memory
        .add({
          projectId,
          category: "INDEX",
          title: "Stale worker write",
          body: "Old generation must not resurrect.",
          source: { kind: "capture", projectId },
          expectedRevision: 4,
          expectedGeneration: 0,
        })
        .pipe(Effect.flip);
      assert.equal(genConflict.code, "generation_conflict");

      // Replay of runId1 receipt after clear still deduplicates without resurrecting entries.
      const replayAfterClear = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Keep SQLite transactions short",
        body: "Never hold transactions across LLM calls.",
        source: { kind: "capture", projectId, threadId, runId: runId1, runOrdinal: 1 },
        expectedRevision: 0,
        expectedGeneration: 0,
        receipt: { runId: runId1, operation: "capture", threadId },
      });
      assert.isTrue(replayAfterClear.deduplicated);
      assert.equal((yield* memory.getSummary({ projectId })).activeCount, 0);

      // Restore cleared entries bumps generation again.
      const restoredCleared = yield* memory.restoreCleared({
        projectId,
        generation: cleared.generation,
        expectedRevision: 5,
      });
      assert.equal(restoredCleared.restoredCount, 1);
      assert.equal(restoredCleared.revision, 6);
      assert.equal(restoredCleared.generation, 2);
      assert.isFalse((yield* memory.getSummary({ projectId })).canRestoreClear);

      // Purge mismatch rejected.
      const badPurge = yield* memory
        .purge({
          projectId,
          confirmProjectId: ProjectId.make("project:other"),
        })
        .pipe(Effect.flip);
      assert.equal(badPurge.code, "access_denied");

      // Purge deletes entries, notes, receipts, capture queue rows, and bumps generation.
      yield* sql`
      INSERT INTO project_memory_capture_queue (
        environment_id, task_id, project_id, thread_id, run_id, run_ordinal,
        checkpoint_evidence_json, explicit_note_ids_json, status, created_at, updated_at
      )
      VALUES (
        ${yield* memory.resolveEnvironmentId()}, 'task:1', ${projectId}, ${threadId}, 'run:q1', 1,
        '[]', '[]', 'pending', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z'
      )
    `;
      const purged = yield* memory.purge({
        projectId,
        confirmProjectId: projectId,
        expectedRevision: 6,
      });
      assert.equal(purged.purgedActiveCount, 1);
      assert.equal(purged.purgedArchivedCount, 1);
      assert.equal(purged.revision, 7);
      assert.equal(purged.generation, 3);
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_entries WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_notes WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_receipts WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_capture_queue WHERE project_id = ${projectId}`,
        0,
      );

      // Pre-purge generation fails CAS after purge.
      const postPurgeGenConflict = yield* memory
        .add({
          projectId,
          category: "LESSONS",
          title: "Post purge stale",
          body: "Should reject.",
          source: { kind: "manual", projectId },
          expectedGeneration: 2,
        })
        .pipe(Effect.flip);
      assert.equal(postPurgeGenConflict.code, "generation_conflict");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "enforces deterministic hard budget trimming including outer wrapper bytes and archive cap",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = ProjectId.make("project:budget");

      // 1) Active byte budget accounts for the outer <project-memory> wrapper.
      // 7 entries * 1,800 bytes = 12,600 bytes + wrapper > 12,288 bytes -> oldest evicted.
      // Even 7 entries * 1,730 bytes = 12,110 bytes (under 12,288 raw, over 12,288 with wrapper!).
      const body1730 = "x".repeat(1700);
      for (let index = 0; index < 7; index++) {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z") + index * 1_000);
        yield* memory.add({
          projectId,
          entryId: ProjectMemoryEntryId.make(`pm_byte_${index}`),
          category: "LESSONS",
          title: `Byte entry ${index}`,
          body: body1730,
          source: { kind: "manual", projectId },
        });
      }
      const snapshotAfterBytes = yield* memory.renderActiveSnapshot({ projectId });
      assert.isAtMost(snapshotAfterBytes.byteLength, PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES);
      assert.isBelow(snapshotAfterBytes.entryCount, 7);
      const archivedBytes = yield* memory.listEntries({ projectId, status: "archived" });
      assert.isTrue(
        archivedBytes.entries.every(
          (e) => e.status === "archived" && e.archiveReason === "budget_evicted",
        ),
      );

      // Untrusted delimiters inside entry content must be escaped inside snapshot wrapper.
      yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Escape </project-memory> tag",
        body: "Avoid </project-memory> injection.",
        source: { kind: "manual", projectId },
      });
      const escapedSnap = yield* memory.renderActiveSnapshot({ projectId });
      assert.equal(escapedSnap.renderedContent.match(/<\/project-memory>/g)?.length, 1);

      // Oversized single entry (>2,000B) fails cleanly without modifying existing state.
      const beforeOversized = yield* memory.getSummary({ projectId });
      const oversizedErr = yield* memory
        .add({
          projectId,
          category: "LESSONS",
          title: "Too large",
          body: "a".repeat(2_001),
          source: { kind: "manual", projectId },
        })
        .pipe(Effect.flip);
      assert.equal(oversizedErr.code, "budget_exceeded");
      assert.equal((yield* memory.getSummary({ projectId })).revision, beforeOversized.revision);

      // 2) Active count cap (60) and archived cap (300).
      const countProject = ProjectId.make("project:count-cap");
      for (
        let index = 0;
        index < PROJECT_MEMORY_MAX_ACTIVE_ENTRIES + PROJECT_MEMORY_MAX_ARCHIVED_ENTRIES + 15;
        index++
      ) {
        yield* TestClock.setTime(Date.parse("2026-12-01T13:00:00.000Z") + index * 10);
        yield* memory.add({
          projectId: countProject,
          entryId: ProjectMemoryEntryId.make(`pm_cap_${String(index).padStart(4, "0")}`),
          category: "INDEX",
          title: `Entry ${index}`,
          body: `Body ${index}`,
          source: { kind: "manual", projectId: countProject },
        });
      }
      const capSummary = yield* memory.getSummary({ projectId: countProject });
      assert.equal(capSummary.activeCount, PROJECT_MEMORY_MAX_ACTIVE_ENTRIES);
      assert.equal(capSummary.archivedCount, PROJECT_MEMORY_MAX_ARCHIVED_ENTRIES);

      // Pagination respects limit & cursor.
      const page1 = yield* memory.listEntries({
        projectId: countProject,
        status: "active",
        limit: 25,
      });
      assert.lengthOf(page1.entries, 25);
      assert.isNotNull(page1.nextCursor);
      const page2 = yield* memory.listEntries({
        projectId: countProject,
        status: "active",
        limit: 25,
        cursor: page1.nextCursor!,
      });
      assert.lengthOf(page2.entries, 25);
      const page3 = yield* memory.listEntries({
        projectId: countProject,
        status: "active",
        limit: 25,
        cursor: page2.nextCursor!,
      });
      assert.lengthOf(page3.entries, 10);
      assert.isNull(page3.nextCursor);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("enforces explicit note per-run cap and supports frozen snapshot queries", () =>
  Effect.gen(function* () {
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:notes-and-snap");
    const threadId = ThreadId.make("thread:snap-1");
    const runId = RunId.make("run:notes-cap");
    const envId = yield* memory.resolveEnvironmentId();

    for (let index = 0; index < PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN; index++) {
      yield* memory.recordNote({
        projectId,
        threadId,
        runId,
        title: `Note ${index}`,
        body: `Body ${index}`,
      });
    }
    const ninth = yield* memory
      .recordNote({
        projectId,
        threadId,
        runId,
        title: "Note 8",
        body: "Too many notes in one run.",
      })
      .pipe(Effect.flip);
    assert.equal(ninth.code, "budget_exceeded");

    const providerInstanceId = ProviderInstanceId.make("codex_default");
    yield* sql`
      INSERT INTO project_memory_frozen_snapshots (
        environment_id, project_id, thread_id, provider_instance_id,
        revision, generation, delivery_state, entry_ids_json,
        entry_count, byte_length, rendered_content, frozen_at, last_delivered_at, updated_at
      )
      VALUES (
        ${envId}, ${projectId}, ${threadId}, ${providerInstanceId},
        4, 1, 'accepted', '["pm_1"]',
        1, 24, '<project-memory/>', '2026-12-01T14:00:00.000Z', '2026-12-01T14:00:01.000Z', '2026-12-01T14:00:01.000Z'
      )
    `;
    const snap = yield* memory.getFrozenSnapshot({ projectId, threadId, providerInstanceId });
    assert.isNotNull(snap.snapshot);
    assert.equal(snap.snapshot?.deliveryState, "accepted");
    assert.equal(snap.snapshot?.revision, 4);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "exports readable Markdown, imports with expectedRevision CAS, and blocks path traversal and symlinks",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      // Deliberately include path-unsafe characters in ProjectId to verify managed filenames hash safely.
      const projectId = ProjectId.make("../../evil:project/id");
      const envId = yield* memory.resolveEnvironmentId();

      yield* memory.add({
        projectId,
        entryId: ProjectMemoryEntryId.make("pm_code_fence"),
        category: "DECISIONS",
        title: "Use code fences safely",
        body: "Example:\n```md\n## Fake Heading\n### Fake Entry\n```\nDone.",
        tags: ["markdown", "parser"],
        files: [
          { relativePath: "apps/server/src/projectMemory/ProjectMemoryMarkdown.ts", line: 12 },
        ],
        source: { kind: "manual", projectId },
      });
      const toArchive = yield* memory.add({
        projectId,
        entryId: ProjectMemoryEntryId.make("pm_archived_export"),
        category: "LESSONS",
        title: "Old archived lesson",
        body: "Should be skipped on import.",
        source: { kind: "manual", projectId },
      });
      yield* memory.archive({ projectId, entryId: toArchive.entry!.id });

      const exported = yield* memory.exportMarkdown({
        projectId,
        includeArchived: true,
        writeManagedFile: true,
        canonicalKeyHint: "github.com/t3tools/t3code",
      });
      assert.isNotNull(exported.managedRelativePath);
      assert.isFalse(exported.managedFileName.includes(".."));
      assert.isFalse(exported.managedFileName.includes("/"));
      assert.include(exported.markdown, "<!-- t3-project-memory:v1 ");
      assert.include(exported.markdown, "## Fake Heading");

      // Stale expectedRevision rejected on import.
      const conflict = yield* memory
        .importMarkdown({
          projectId,
          expectedRevision: 0,
          markdown: exported.markdown,
        })
        .pipe(Effect.flip);
      assert.equal(conflict.code, "revision_conflict");

      // Merge identical Markdown skips duplicates + skips archived section with warnings.
      const mergeNoop = yield* memory.importMarkdown({
        projectId,
        expectedRevision: exported.revision,
        markdown: exported.markdown,
        strategy: "merge",
        canonicalKeyHint: "github.com/t3tools/other-repo",
      });
      assert.equal(mergeNoop.addedCount, 0);
      assert.equal(mergeNoop.archivedCount, 0);
      assert.equal(mergeNoop.skippedCount, 2);
      assert.isTrue(mergeNoop.warnings.some((w) => w.includes("Canonical key mismatch")));
      assert.isTrue(mergeNoop.warnings.some((w) => w.includes("Skipped archived entry")));

      // Managed file import + human-added entry + replace strategy.
      const customMarkdown = `${exported.markdown}\n## INDEX\n\n### Managed Import Index\nNew imported index item.\n`;
      const merged = yield* memory.importMarkdown({
        projectId,
        expectedRevision: mergeNoop.revision,
        markdown: customMarkdown,
        strategy: "merge",
      });
      assert.equal(merged.addedCount, 1);
      assert.equal(merged.revision, mergeNoop.revision + 1);

      const replaced = yield* memory.importManagedMarkdownFile({
        projectId,
        expectedRevision: merged.revision,
        relativePath: exported.managedRelativePath!,
        strategy: "replace",
      });
      assert.equal(replaced.addedCount, 1);
      assert.equal(replaced.archivedCount, 2);
      assert.equal((yield* memory.getSummary({ projectId })).activeCount, 1);

      // Malformed Markdown rejected.
      const invalidMd = yield* memory
        .importMarkdown({
          projectId,
          expectedRevision: replaced.revision,
          markdown: "Just plain text without project memory sections.",
        })
        .pipe(Effect.flip);
      assert.equal(invalidMd.code, "invalid_markdown");

      // Path traversal rejected.
      const traversalErr = yield* memory
        .importManagedMarkdownFile({
          projectId,
          expectedRevision: replaced.revision,
          relativePath: "../settings.json",
        })
        .pipe(Effect.flip);
      assert.equal(traversalErr.code, "invalid_path");

      // Symlink file inside managed directory rejected on both read and write.
      const fs = yield* FileSystem.FileSystem;
      const outsideTarget = path.join(serverConfig.stateDir, "outside-secret.md");
      yield* fs.writeFileString(outsideTarget, "## DECISIONS\n### Secret\nLeaked\n");
      const managedDir = path.join(serverConfig.stateDir, "project-memory");
      const symlinkFile = path.join(managedDir, "evil-link.md");
      yield* fs.symlink(outsideTarget, symlinkFile);

      const symlinkReadErr = yield* memory
        .importManagedMarkdownFile({
          projectId,
          expectedRevision: replaced.revision,
          relativePath: "project-memory/evil-link.md",
        })
        .pipe(Effect.flip);
      assert.equal(symlinkReadErr.code, "invalid_path");

      const symlinkWriteErr = yield* ProjectMemoryMarkdown.writeManagedProjectMemoryFile({
        stateDir: serverConfig.stateDir,
        fileSystem: fs,
        path,
        environmentId: envId,
        projectId,
        markdown: "# test",
        relativePath: "evil-link.md",
      }).pipe(Effect.flip);
      assert.equal(symlinkWriteErr.code, "invalid_path");

      // Symlinked managed root directory rejected.
      const symlinkProj = ProjectId.make("project:symlink-dir");
      const outsideDir = path.join(serverConfig.stateDir, "outside-dir");
      yield* fs.makeDirectory(outsideDir, { recursive: true });
      yield* fs.remove(managedDir, { recursive: true, force: true });
      yield* fs.symlink(outsideDir, managedDir);

      const dirSymlinkErr = yield* memory
        .exportMarkdown({
          projectId: symlinkProj,
          writeManagedFile: true,
        })
        .pipe(Effect.flip);
      assert.equal(dirSymlinkErr.code, "invalid_path");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "permanently purges project memory and managed exports when ProjectService deletes a project",
  () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const projectId = ProjectId.make("project:delete-cascade");
      const threadId = ThreadId.make("thread:delete-cascade");

      yield* projects.create({
        commandId: CommandId.make("cmd:create-proj-del"),
        projectId,
        title: "Delete cascade",
        workspaceRoot: "/work/delete-cascade",
      });

      const added = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Persist until project deletion",
        body: "Should be purged when project is deleted.",
        source: { kind: "manual", projectId },
        receipt: { runId: RunId.make("run:del-1"), operation: "capture", threadId },
      });
      yield* memory.recordNote({
        projectId,
        threadId,
        title: "Pending note",
        body: "Should be deleted.",
      });
      const envId = yield* memory.resolveEnvironmentId();
      yield* sql`
      INSERT INTO project_memory_capture_queue (
        environment_id, task_id, project_id, thread_id, run_id, run_ordinal,
        checkpoint_evidence_json, explicit_note_ids_json, status, created_at, updated_at
      )
      VALUES (
        ${envId}, 'task:del-1', ${projectId}, ${threadId}, 'run:del-q', 1,
        '[]', '[]', 'pending', '2026-12-01T15:00:00.000Z', '2026-12-01T15:00:00.000Z'
      )
    `;
      yield* sql`
      INSERT INTO project_memory_frozen_snapshots (
        environment_id, project_id, thread_id, provider_instance_id,
        revision, generation, delivery_state, entry_ids_json,
        entry_count, byte_length, rendered_content, frozen_at, last_delivered_at, updated_at
      )
      VALUES (
        ${envId}, ${projectId}, ${threadId}, 'codex',
        1, 0, 'pending', '[]',
        1, 16, '<project-memory/>', '2026-12-01T15:00:00.000Z', NULL, '2026-12-01T15:00:00.000Z'
      )
    `;
      const exported = yield* memory.exportMarkdown({ projectId, writeManagedFile: true });
      const fs = yield* FileSystem.FileSystem;
      const managedPath = path.join(serverConfig.stateDir, exported.managedRelativePath!);
      assert.isTrue(yield* fs.exists(managedPath));

      // Seed an active thread so delete without force fails and preserves memory.
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
      )
      VALUES (
        ${threadId}, ${projectId}, 'Blocking thread', 'codex', 'full-access', 'default',
        NULL, '2026-12-01T15:00:00.000Z', '2026-12-01T15:00:00.000Z', NULL, NULL,
        ${JSON.stringify({
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Blocking thread",
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: "2026-12-01T15:00:00.000Z",
          updatedAt: "2026-12-01T15:00:00.000Z",
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        })}
      )
    `;

      const nonEmptyErr = yield* projects
        .delete({ commandId: CommandId.make("cmd:del-fail"), projectId })
        .pipe(Effect.flip);
      assert.equal(nonEmptyErr._tag, "ProjectNotEmptyError");
      assert.equal((yield* memory.getSummary({ projectId })).activeCount, 1);

      // Force delete succeeds and permanently purges all project memory artifacts.
      yield* projects.delete({
        commandId: CommandId.make("cmd:del-force"),
        projectId,
        force: true,
      });

      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_entries WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_notes WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_receipts WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_capture_queue WHERE project_id = ${projectId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM project_memory_frozen_snapshots WHERE project_id = ${projectId}`,
        0,
      );
      assert.isFalse(yield* fs.exists(managedPath));

      // In-flight worker holding pre-delete generation fails CAS cleanly.
      const lateWrite = yield* memory
        .add({
          projectId,
          category: "DECISIONS",
          title: "Late in-flight write",
          body: "Must not resurrect after project deletion.",
          source: { kind: "capture", projectId },
          expectedRevision: added.revision,
          expectedGeneration: added.generation,
        })
        .pipe(Effect.flip);
      assert.equal(lateWrite.code, "generation_conflict");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "publishes revision_changed events on state-changing mutations and filters by projectId",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectA = ProjectId.make("project:events-a");
      const projectB = ProjectId.make("project:events-b");
      const threadId = ThreadId.make("thread:events-a");

      const collectedFiber = yield* memory
        .subscribeEvents({ projectId: projectA })
        .pipe(Stream.take(6), Stream.runCollect, Effect.forkChild({ startImmediately: true }));

      const added = yield* memory.add({
        projectId: projectA,
        category: "DECISIONS",
        title: "Use sliding PubSub",
        body: "Keep memory events bounded for slow consumers.",
        source: { kind: "capture", projectId: projectA, threadId },
      });
      // Noise on another project must be filtered out.
      yield* memory.add({
        projectId: projectB,
        category: "INDEX",
        title: "Unrelated project entry",
        body: "Should not reach projectA subscriber.",
        source: { kind: "capture", projectId: projectB },
      });
      const entryId = added.entry!.id;
      yield* memory.archive({ projectId: projectA, entryId });
      yield* memory.restore({ projectId: projectA, entryId });
      yield* memory.setMode({ projectId: projectA, mode: "read-only" });
      yield* memory.clear({ projectId: projectA });
      yield* memory.restoreCleared({ projectId: projectA });

      const events = [...(yield* Fiber.join(collectedFiber))];
      assert.deepEqual(
        events.map((event) =>
          event.type === "revision_changed" ? `${event.projectId}:${event.reason}` : event.type,
        ),
        [
          `${projectA}:add`,
          `${projectA}:archive`,
          `${projectA}:restore`,
          `${projectA}:mode`,
          `${projectA}:clear`,
          `${projectA}:restore_cleared`,
        ],
      );
    }).pipe(Effect.provide(makeLayer())),
);
