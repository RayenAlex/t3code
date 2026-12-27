import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_MEMORY_MAX_ACTIVE_ENTRIES,
  PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_ARCHIVED_ENTRIES,
  PROJECT_MEMORY_MAX_DELETES_PER_RUN,
  PROJECT_MEMORY_MAX_EXPLICIT_NOTES_PER_RUN,
  PROJECT_MEMORY_MAX_PINNED_ENTRIES,
  ProjectMemoryEntryId,
  ProjectMemorySummary,
  parseProjectMemorySnapshotEntryPreviews,
} from "@t3tools/contracts/projectMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { hasMemoryExposureInAncestryInTx } from "../memory/MemoryIsolation.ts";
import * as MemorySnapshot from "../memory/MemorySnapshot.ts";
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

const encodeSummary = Schema.encodeUnknownSync(ProjectMemorySummary);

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

  return RuntimeLayer.layerEventSink.pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(ProjectMemoryService.layer),
    Layer.provideMerge(layerProjectDeps),
  );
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
      assert.equal(snapshotAfterBytes.entryCount, 7);
      assert.include(snapshotAfterBytes.renderedContent, "[collapsed]");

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

      // 2) Active count cap (60) and permanent archive retention (no 300-entry auto hard-delete).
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
      assert.equal(capSummary.archivedCount, PROJECT_MEMORY_MAX_ARCHIVED_ENTRIES + 15);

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
        pinned: true,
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
      assert.include(exported.markdown, '"pinned":true');
      assert.include(exported.markdown, '"pinned":false');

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

      // Managed file import + human-added entry (with pinned=true) + replace strategy preserves pinned & pinnedAt.
      const customMarkdown = `${exported.markdown}\n## INDEX\n\n### Managed Import Index\n<!-- entry:v1 ${JSON.stringify({ category: "INDEX", pinned: true })} -->\nNew imported index item.\n`;
      const merged = yield* memory.importMarkdown({
        projectId,
        expectedRevision: mergeNoop.revision,
        markdown: customMarkdown,
        strategy: "merge",
      });
      assert.equal(merged.addedCount, 1);
      assert.equal(merged.revision, mergeNoop.revision + 1);
      const afterMerge = yield* memory.listEntries({ projectId, status: "active" });
      const mergedIndexEntry = afterMerge.entries.find((e) => e.title === "Managed Import Index");
      assert.isTrue(mergedIndexEntry?.pinned);
      assert.isDefined(mergedIndexEntry?.pinnedAt);

      // Flipping pinned in Markdown triggers merge update.
      const unpinMarkdown = exported.markdown.replace('"pinned":true', '"pinned":false');
      const mergeUnpin = yield* memory.importMarkdown({
        projectId,
        expectedRevision: merged.revision,
        markdown: unpinMarkdown,
        strategy: "merge",
      });
      assert.equal(mergeUnpin.addedCount, 1);
      assert.equal(mergeUnpin.archivedCount, 1);
      const afterUnpinMerge = yield* memory.listEntries({ projectId, status: "active" });
      const unpinnedEntry = afterUnpinMerge.entries.find(
        (e) => e.title === "Use code fences safely",
      );
      assert.isFalse(unpinnedEntry?.pinned);

      // P1-10: Merging legacy Markdown without `pinned` field preserves existing pinned status and entry ID.
      const keepPinned = yield* memory.add({
        projectId,
        entryId: ProjectMemoryEntryId.make("pm_legacy_keep_pinned"),
        category: "DECISIONS",
        title: "Keep legacy pin intact",
        body: "Pinned before legacy merge.",
        pinned: true,
        source: { kind: "manual", projectId },
      });
      const legacyMergeRes = yield* memory.importMarkdown({
        projectId,
        expectedRevision: keepPinned.revision,
        strategy: "merge",
        markdown: [
          "## DECISIONS",
          "### Keep legacy pin intact",
          `<!-- entry:v1 ${JSON.stringify({ id: "pm_legacy_keep_pinned", category: "DECISIONS" })} -->`,
          "Pinned before legacy merge.",
        ].join("\n"),
      });
      assert.equal(legacyMergeRes.addedCount, 0);
      assert.equal(legacyMergeRes.archivedCount, 0);
      assert.equal(legacyMergeRes.skippedCount, 1);
      const afterLegacyMerge = yield* memory.listEntries({ projectId, status: "active" });
      const keptEntry = afterLegacyMerge.entries.find(
        (e) => e.id === ProjectMemoryEntryId.make("pm_legacy_keep_pinned"),
      );
      assert.isDefined(keptEntry);
      assert.isTrue(keptEntry?.pinned);
      assert.equal(keptEntry?.pinnedAt, keepPinned.entry?.pinnedAt);

      const replaced = yield* memory.importManagedMarkdownFile({
        projectId,
        expectedRevision: legacyMergeRes.revision,
        relativePath: exported.managedRelativePath!,
        strategy: "replace",
      });
      assert.equal(replaced.addedCount, 1);
      assert.equal(replaced.archivedCount, 3);
      const afterReplace = yield* memory.listEntries({ projectId, status: "active" });
      assert.lengthOf(afterReplace.entries, 1);
      assert.isTrue(afterReplace.entries[0]?.pinned);
      assert.isDefined(afterReplace.entries[0]?.pinnedAt);

      // Legacy Markdown without pinned metadata defaults to pinned: false; >15 pinned auto-demotes via budget enforcement.
      const legacyImported = yield* memory.importMarkdown({
        projectId,
        expectedRevision: replaced.revision,
        strategy: "replace",
        markdown: [
          "## DECISIONS",
          "### Legacy entry without meta",
          "Legacy body defaults to unpinned.",
          ...Array.from({ length: PROJECT_MEMORY_MAX_PINNED_ENTRIES + 1 }, (_, idx) =>
            [
              `### Pinned budget ${idx}`,
              `<!-- entry:v1 ${JSON.stringify({ category: "DECISIONS", pinned: true })} -->`,
              `Rule ${idx}`,
            ].join("\n"),
          ),
        ].join("\n\n"),
      });
      const budgetList = yield* memory.listEntries({ projectId, status: "active" });
      const legacyRow = budgetList.entries.find((e) => e.title === "Legacy entry without meta");
      assert.isFalse(legacyRow?.pinned);
      assert.equal(
        budgetList.entries.filter((e) => e.pinned === true).length,
        PROJECT_MEMORY_MAX_PINNED_ENTRIES,
      );
      const replacedFinalRev = legacyImported.revision;

      // Malformed Markdown rejected.
      const invalidMd = yield* memory
        .importMarkdown({
          projectId,
          expectedRevision: replacedFinalRev,
          markdown: "Just plain text without project memory sections.",
        })
        .pipe(Effect.flip);
      assert.equal(invalidMd.code, "invalid_markdown");

      // Path traversal rejected.
      const traversalErr = yield* memory
        .importManagedMarkdownFile({
          projectId,
          expectedRevision: replacedFinalRev,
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
          expectedRevision: replacedFinalRev,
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

it.effect(
  "blocks CE-1 paraphrase zombies, enforces rollback_pending, and allows disjoint cross-thread captures",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:ce1-anti-zombie");
      const threadA = ThreadId.make("thread:ce1-a");
      const threadB = ThreadId.make("thread:ce1-b");
      const runSameThread = RunId.make("run:ce1-same-thread");
      const runOverlapCross = RunId.make("run:ce1-overlap-cross");
      const runDisjointCross = RunId.make("run:ce1-disjoint-cross");
      const runPendingRollback = RunId.make("run:ce1-rollback-pending");
      const runDeleter = RunId.make("run:ce1-deleter");
      const now = "2026-12-06T12:00:00.000Z";

      let nextOrdinal = 1;
      const seedRunAndTask = (threadId: ThreadId, runId: RunId, taskId: string) =>
        Effect.gen(function* () {
          const ordinal = nextOrdinal++;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
            ) VALUES (
              ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'completed', ${now}, ${now}, 'codex', '{}'
            )
          `;
          yield* sql`
            INSERT INTO project_memory_capture_queue (
              environment_id, task_id, project_id, thread_id, run_id, attempt_id, run_ordinal,
              provider_driver, provider_instance_id, checkpoint_evidence_json, explicit_note_ids_json,
              status, attempts, last_error, next_attempt_at, claimed_at, completed_at, created_at, updated_at
            ) VALUES (
              'environment:local', ${taskId}, ${projectId}, ${threadId}, ${runId}, NULL, ${ordinal},
              'codex', 'codex', '{}', '[]',
              'running', 1, NULL, NULL, ${now}, NULL, ${now}, ${now}
            )
          `;
        });

      for (const tid of [threadA, threadB]) {
        yield* sql`
          INSERT OR IGNORE INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
          ) VALUES (
            ${tid}, ${projectId}, ${tid}, 'codex', 'auto', 'default',
            NULL, ${now}, ${now}, NULL, NULL, 'codex', '{}'
          )
        `;
      }

      const initial = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Avoid raw SQL interpolation",
        body: "Use parameterized queries in apps/server/src/auth/token.ts.",
        files: [{ relativePath: "apps/server/src/auth/token.ts" }],
        source: { kind: "capture", projectId, threadId: threadA },
      });

      // Record immutable capture origins at start_revision = initial.revision BEFORE the delete.
      yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
        projectId,
        runId: runSameThread,
        threadId: threadA,
        now,
      });
      yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
        projectId,
        runId: runOverlapCross,
        threadId: threadB,
        now,
      });
      yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
        projectId,
        runId: runDisjointCross,
        threadId: threadB,
        now,
      });
      yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
        projectId,
        runId: runPendingRollback,
        threadId: threadB,
        now,
      });

      // Thread A deletes the entry at revision = initial.revision + 1.
      const deleted = yield* memory.deleteEntryByAgent({
        projectId,
        threadId: threadA,
        runId: runDeleter,
        entryId: initial.entry!.id,
        reason: "Verified obsolete in current codebase.",
      });
      assert.equal(deleted.deletedEntryId, initial.entry!.id);

      // 1) Same-thread later-delete hard barrier blocks paraphrased draft even with brand-new wording.
      yield* seedRunAndTask(threadA, runSameThread, "task:ce1-same");
      const sameRes = yield* memory.commitCapture({
        taskId: "task:ce1-same",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadA,
        runId: runSameThread,
        expectedRevision: deleted.revision,
        expectedGeneration: initial.generation,
        entries: [
          {
            category: "DECISIONS",
            title: "Completely paraphrased fact",
            body: "Different words from same thread started before delete.",
            source: { kind: "capture", projectId, threadId: threadA, runId: runSameThread },
          },
        ],
      });
      assert.equal(sameRes.outcome, "skipped");
      assert.lengthOf(sameRes.entries, 0);

      // 2) Cross-thread overlapping-scope barrier blocks paraphrased draft in same category/file.
      yield* seedRunAndTask(threadB, runOverlapCross, "task:ce1-overlap");
      const overlapRes = yield* memory.commitCapture({
        taskId: "task:ce1-overlap",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runOverlapCross,
        expectedRevision: deleted.revision,
        expectedGeneration: initial.generation,
        entries: [
          {
            category: "LESSONS",
            title: "Paraphrased auth lesson",
            body: "Reworded SQL warning.",
            files: [{ relativePath: "apps/server/src/auth/token.ts" }],
            source: { kind: "capture", projectId, threadId: threadB, runId: runOverlapCross },
          },
        ],
      });
      assert.equal(overlapRes.outcome, "skipped");
      assert.lengthOf(overlapRes.entries, 0);

      // 3) Cross-thread disjoint-scope witness SUCCEEDS (no false drop!).
      yield* seedRunAndTask(threadB, runDisjointCross, "task:ce1-disjoint");
      const disjointRes = yield* memory.commitCapture({
        taskId: "task:ce1-disjoint",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runDisjointCross,
        expectedRevision: deleted.revision,
        expectedGeneration: initial.generation,
        entries: [
          {
            category: "DECISIONS",
            title: "UI drawer uses CSS grid",
            body: "Verified layout choice in apps/web/src/components/Drawer.tsx.",
            files: [{ relativePath: "apps/web/src/components/Drawer.tsx" }],
            source: { kind: "capture", projectId, threadId: threadB, runId: runDisjointCross },
          },
        ],
      });
      assert.equal(disjointRes.outcome, "applied");
      assert.lengthOf(disjointRes.entries, 1);

      // 4) rollback_pending = 1 defers capture back to pending without burning attempts even if
      //    a concurrent write bumped revision (stale expectedRevision); once cleared, retry succeeds.
      yield* ProjectMemoryService.markRunsRollbackPendingInTx(sql, {
        threadId: threadB,
        runIds: [runPendingRollback],
      });
      yield* seedRunAndTask(threadB, runPendingRollback, "task:ce1-pending-rb");
      const rbPendingRes = yield* memory.commitCapture({
        taskId: "task:ce1-pending-rb",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runPendingRollback,
        expectedRevision: Math.max(0, disjointRes.revision - 1),
        expectedGeneration: initial.generation,
        entries: [
          {
            category: "INDEX",
            title: "Deferred while rollback_pending is set",
            body: "Racing capture.",
            files: [{ relativePath: "apps/web/src/components/Other.tsx" }],
            source: { kind: "capture", projectId, threadId: threadB, runId: runPendingRollback },
          },
        ],
      });
      assert.equal(rbPendingRes.outcome, "rollback_pending");
      assert.lengthOf(rbPendingRes.entries, 0);
      const deferredTaskRows = yield* sql<{ readonly status: string; readonly attempts: number }>`
        SELECT status, attempts FROM project_memory_capture_queue WHERE task_id = 'task:ce1-pending-rb'
      `;
      assert.equal(deferredTaskRows[0]?.status, "pending");
      assert.equal(deferredTaskRows[0]?.attempts, 0);

      // Simulate worker reclaiming after rollback aborts and clears rollback_pending.
      yield* ProjectMemoryService.clearRunsRollbackPendingInTx(sql, {
        threadId: threadB,
        runIds: [runPendingRollback],
      });
      yield* sql`
        UPDATE project_memory_capture_queue
        SET status = 'running', attempts = 1
        WHERE task_id = 'task:ce1-pending-rb'
      `;
      const retryAfterAbort = yield* memory.commitCapture({
        taskId: "task:ce1-pending-rb",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runPendingRollback,
        expectedRevision: disjointRes.revision,
        expectedGeneration: initial.generation,
        entries: [
          {
            category: "INDEX",
            title: "Deferred while rollback_pending is set",
            body: "Racing capture succeeds once rollback aborts.",
            files: [{ relativePath: "apps/web/src/components/Other.tsx" }],
            source: { kind: "capture", projectId, threadId: threadB, runId: runPendingRollback },
          },
        ],
      });
      assert.equal(retryAfterAbort.outcome, "applied");
      assert.lengthOf(retryAfterAbort.entries, 1);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("blocks CE-2 stale settle nonce ABA and CE-3 pinning of rollback_reverted entries", () =>
  Effect.gen(function* () {
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:ce2-ce3");
    const threadId = ThreadId.make("thread:ce2-ce3");
    const runId = RunId.make("run:ce2-ce3-replace");
    const appProviderThreadId = ProviderThreadId.make("pt:ce2-ce3");
    const providerInstanceId = ProviderInstanceId.make("codex");

    const first = yield* memory.add({
      projectId,
      category: "LESSONS",
      title: "Old fact to replace",
      body: "Will be deleted and replaced.",
      source: { kind: "capture", projectId, threadId },
    });

    // CE-2: Freeze snapshot with nonce N1, then invalidate via delete + replacement, prepare N2,
    // and verify stale settle with N1 is rejected.
    const prep1 = yield* memory.prepareDeliverySnapshot({
      projectId,
      threadId,
      appProviderThreadId,
      providerInstanceId,
    });
    assert.isTrue(prep1.shouldDeliver);
    const nonce1 = prep1.snapshot!.deliveryNonce;
    assert.isNotNull(nonce1);

    const deleted = yield* memory.deleteEntryByAgent({
      projectId,
      threadId,
      runId,
      entryId: first.entry!.id,
      reason: "Contradicted by updated implementation.",
      replacement: {
        category: "LESSONS",
        title: "New verified replacement",
        body: "Pinned agent_replace entry in LESSONS category.",
        pinned: true,
      },
    });
    assert.isNotNull(deleted.replacementEntry);
    assert.isTrue(deleted.replacementEntry!.pinned);

    const prep2 = yield* memory.prepareDeliverySnapshot({
      projectId,
      threadId,
      appProviderThreadId,
      providerInstanceId,
    });
    assert.isTrue(prep2.shouldDeliver);
    const nonce2 = prep2.snapshot!.deliveryNonce;
    assert.isNotNull(nonce2);
    assert.notEqual(nonce2, nonce1);

    const staleSettle = yield* memory.markFrozenSnapshotDeliveryState({
      projectId,
      threadId,
      appProviderThreadId,
      providerInstanceId,
      deliveryState: "accepted",
      expectedDeliveryNonce: nonce1,
      onlyIfCurrentStateIn: ["pending"],
    });
    assert.isFalse(staleSettle);

    const currentSnap = yield* memory.getFrozenSnapshot({
      projectId,
      threadId,
      appProviderThreadId,
      providerInstanceId,
    });
    assert.equal(currentSnap.snapshot?.deliveryState, "pending");
    assert.equal(currentSnap.snapshot?.deliveryNonce, nonce2);

    // CE-3: Rollback reverts the LESSONS agent_replace entry, clears pinned, and locks setPinned.
    const revertRes = yield* ProjectMemoryService.revertRolledBackRunsInTx(sql, {
      threadId,
      runIds: [runId],
      now: "2026-12-06T12:10:00.000Z",
    });
    assert.equal(revertRes.revertedEntryCount, 1);

    const pinErr = yield* memory
      .setPinned({
        projectId,
        threadId,
        entryId: deleted.replacementEntry!.id,
        pinned: true,
      })
      .pipe(Effect.flip);
    assert.equal(pinErr.code, "rollback_reverted_locked");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "enforces pinned cap auto-demotion, delete guards/idempotency, secret rejection, and FTS5 vs scan isomorphism",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:autonomy-guards");
      const threadId = ThreadId.make("thread:autonomy-guards");
      const runId = RunId.make("run:autonomy-guards");

      // Secret hard-reject on recordNote and deleteEntryByAgent replacement.
      const noteSecretErr = yield* memory
        .recordNote({
          projectId,
          threadId,
          runId,
          title: "API Key",
          body: "Use token sk-1234567890abcdef1234567890abcdef for auth.",
        })
        .pipe(Effect.flip);
      assert.equal(noteSecretErr.code, "secret_rejected");

      // Pinned cap (15): pinning 16th entry auto-demotes the oldest pinned entry.
      const entryIds: ProjectMemoryEntryId[] = [];
      for (let i = 0; i < PROJECT_MEMORY_MAX_PINNED_ENTRIES + 1; i++) {
        yield* TestClock.setTime(Date.parse("2026-12-06T10:00:00.000Z") + i * 1_000);
        const created = yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: `Invariant ${i}`,
          body: `Core rule number ${i}.`,
          pinned: false,
          source: { kind: "manual", projectId, threadId },
        });
        entryIds.push(created.entry!.id);
      }
      let lastPinRes: ProjectMemoryService.ProjectMemorySetPinnedResult | undefined;
      for (let i = 0; i < entryIds.length; i++) {
        yield* TestClock.setTime(Date.parse("2026-12-06T11:00:00.000Z") + i * 1_000);
        lastPinRes = yield* memory.setPinned({
          projectId,
          threadId,
          entryId: entryIds[i]!,
          pinned: true,
        });
      }
      assert.deepEqual(lastPinRes?.demotedPinnedIds, [entryIds[0]!]);

      // Pinned delete guard: fails without confirmPinned=true, succeeds with confirmPinned=true.
      const pinnedTarget = entryIds[1]!;
      const unconfirmedErr = yield* memory
        .deleteEntryByAgent({
          projectId,
          threadId,
          runId,
          entryId: pinnedTarget,
          reason: "Verified outdated invariant in source.",
        })
        .pipe(Effect.flip);
      assert.equal(unconfirmedErr.code, "pinned_confirmation_required");

      const firstDelete = yield* memory.deleteEntryByAgent({
        projectId,
        threadId,
        runId,
        entryId: pinnedTarget,
        confirmPinned: true,
        reason: "Verified outdated invariant in source.",
      });
      assert.isFalse(firstDelete.idempotentReplay);

      // Idempotent replay with same (runId, requestHash) does not double-charge quota.
      const replayDelete = yield* memory.deleteEntryByAgent({
        projectId,
        threadId,
        runId,
        entryId: pinnedTarget,
        confirmPinned: true,
        reason: "Verified outdated invariant in source.",
      });
      assert.isTrue(replayDelete.idempotentReplay);
      assert.equal(replayDelete.tombstoneId, firstDelete.tombstoneId);

      // Per-run delete cap (<= 5): 4 more deletes succeed, 6th fails with rate_limit_exceeded.
      for (let i = 2; i < 2 + PROJECT_MEMORY_MAX_DELETES_PER_RUN - 1; i++) {
        yield* memory.deleteEntryByAgent({
          projectId,
          threadId,
          runId,
          entryId: entryIds[i]!,
          confirmPinned: true,
          reason: `Removing obsolete invariant ${i}.`,
        });
      }
      const capErr = yield* memory
        .deleteEntryByAgent({
          projectId,
          threadId,
          runId,
          entryId: entryIds[7]!,
          confirmPinned: true,
          reason: "Should exceed per-run delete cap.",
        })
        .pipe(Effect.flip);
      assert.equal(capErr.code, "rate_limit_exceeded");

      // FTS5 trigram vs fallback scan 100% isomorphism (Chinese, 1-2 char terms, curly quotes, pathPrefix boundary, VACUUM).
      const searchProject = ProjectId.make("project:fts-iso");
      const e1 = yield* memory.add({
        projectId: searchProject,
        category: "LESSONS",
        title: "数据库连接池配置",
        body: "Don’t exceed max pool size in Go db driver.",
        files: [{ relativePath: "apps/server/src/auth/token.ts" }],
        tags: ["sqlite", "pool"],
        source: { kind: "manual", projectId: searchProject },
      });
      yield* memory.add({
        projectId: searchProject,
        category: "INDEX",
        title: "Auth v2 token helper",
        body: "Separate module outside apps/server/src/auth/.",
        files: [{ relativePath: "apps/server/src/auth-v2/token.ts" }],
        tags: ["auth"],
        source: { kind: "manual", projectId: searchProject },
      });
      yield* memory.archive({ projectId: searchProject, entryId: e1.entry!.id });

      // Run VACUUM to verify doc_id INTEGER PRIMARY KEY AUTOINCREMENT stability.
      yield* sql`VACUUM`;

      const queries = [
        { query: "连接池" },
        { query: "Go db" },
        { query: "don't pool" },
        { pathPrefix: "apps/server/src/auth" },
        { query: "token", pathPrefix: "apps/server/src/auth" },
      ] as const;

      const ftsResults = yield* Effect.forEach(queries, (q) =>
        memory.searchEntries({ projectId: searchProject, ...q }),
      );
      // Verify directory-boundary pathPrefix matched auth/token.ts but NOT auth-v2/token.ts.
      assert.deepEqual(
        ftsResults[3]!.results.map((r) => r.entryId),
        [e1.entry!.id],
      );

      // Drop FTS5 virtual table to force deterministic table scan and assert 100% identical results.
      yield* sql`DROP TRIGGER IF EXISTS pm_search_docs_ai`;
      yield* sql`DROP TRIGGER IF EXISTS pm_search_docs_au`;
      yield* sql`DROP TRIGGER IF EXISTS pm_search_docs_ad`;
      yield* sql`DROP TABLE IF EXISTS project_memory_search_fts`;

      for (let i = 0; i < queries.length; i++) {
        const scanRes = yield* memory.searchEntries({ projectId: searchProject, ...queries[i]! });
        assert.deepEqual(
          scanRes.results.map((r) => r.entryId),
          ftsResults[i]!.results.map((r) => r.entryId),
        );
        assert.equal(scanRes.totalMatched, ftsResults[i]!.totalMatched);
      }
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "enforces tombstoned ID non-reuse, CE-1 cross-category/disjoint scope rules, archived rollback lock, nonce guard, exposure latches, XML pin budget, and path normalization",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:spec-hardening");
      const threadA = ThreadId.make("thread:spec-a");
      const threadB = ThreadId.make("thread:spec-b");
      const threadGuest = ThreadId.make("thread:spec-guest");
      const threadPinNoop = ThreadId.make("thread:spec-pin-noop");
      const threadNotes = ThreadId.make("thread:spec-notes");
      const runDeleter = RunId.make("run:spec-deleter");
      const runCrossCat = RunId.make("run:spec-cross-cat");
      const runUnanchored = RunId.make("run:spec-unanchored");
      const runDisjointSameCat = RunId.make("run:spec-disjoint-same-cat");
      const runRollbackArchived = RunId.make("run:spec-rb-archived");
      const now = "2026-12-06T12:30:00.000Z";

      for (const [tid, payload] of [
        [threadA, {}],
        [threadB, {}],
        [threadGuest, { guestShare: { id: "gs:spec", status: "open" } }],
        [threadPinNoop, {}],
        [threadNotes, {}],
      ] as const) {
        yield* sql`
          INSERT OR IGNORE INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
          ) VALUES (
            ${tid}, ${projectId}, ${tid}, 'codex', 'auto', 'default',
            NULL, ${now}, ${now}, NULL, NULL, 'codex', ${JSON.stringify(payload)}
          )
        `;
      }

      let ord = 1;
      const seedRunAndTask = (threadId: ThreadId, runId: RunId, taskId: string) =>
        Effect.gen(function* () {
          const ordinal = ord++;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
            ) VALUES (
              ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'completed', ${now}, ${now}, 'codex', '{}'
            )
          `;
          yield* sql`
            INSERT INTO project_memory_capture_queue (
              environment_id, task_id, project_id, thread_id, run_id, attempt_id, run_ordinal,
              provider_driver, provider_instance_id, checkpoint_evidence_json, explicit_note_ids_json,
              status, attempts, last_error, next_attempt_at, claimed_at, completed_at, created_at, updated_at
            ) VALUES (
              'environment:local', ${taskId}, ${projectId}, ${threadId}, ${runId}, NULL, ${ordinal},
              'codex', 'codex', '{}', '[]',
              'running', 1, NULL, NULL, ${now}, NULL, ${now}, ${now}
            )
          `;
        });

      // P1-4 & P0-2: ./, internal /./, and // path normalization matches directory-boundary pathPrefix,
      //              trailing '/' excludes same-named file, and legacy stored './' paths still match.
      const base = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Auth token invariant",
        body: "Always verify signature before decoding payload.",
        files: [{ relativePath: "./apps/server/src/./auth//token.ts" }],
        source: { kind: "capture", projectId, threadId: threadA },
      });
      const sameNamedFile = yield* memory.add({
        projectId,
        category: "INDEX",
        title: "Same-named auth file",
        body: "A file literally named apps/server/src/auth (not a directory).",
        files: [{ relativePath: "apps/server/src/auth" }],
        source: { kind: "manual", projectId, threadId: threadA },
      });
      const dirOnlySearch = yield* memory.searchEntries({
        projectId,
        pathPrefix: "apps/server/src/auth/",
      });
      assert.deepEqual(
        dirOnlySearch.results.map((r) => r.entryId),
        [base.entry!.id],
      );
      const exactOrDirSearch = yield* memory.searchEntries({
        projectId,
        pathPrefix: "apps/server/src/auth",
      });
      assert.sameMembers(
        exactOrDirSearch.results.map((r) => r.entryId),
        [base.entry!.id, sameNamedFile.entry!.id],
      );
      // Simulate pre-upgrade stored './' path in files_json and verify normalized pathPrefix still matches.
      yield* sql`
        UPDATE project_memory_entries
        SET files_json = ${JSON.stringify([{ relativePath: "apps/server/src/./legacy/old.ts" }])}
        WHERE entry_id = ${sameNamedFile.entry!.id}
      `;
      const legacySearch = yield* memory.searchEntries({
        projectId,
        pathPrefix: "apps/server/src/legacy",
      });
      assert.deepEqual(
        legacySearch.results.map((r) => r.entryId),
        [sameNamedFile.entry!.id],
      );

      // P1-3: shared draft validation rejects secrets in raw file paths (including :// URLs) AND body text.
      const addSecretPathErr = yield* memory
        .add({
          projectId,
          category: "INDEX",
          title: "Secret path entry",
          body: "Must be rejected by shared draft validator.",
          files: [{ relativePath: "postgres://admin:supersecret@db.internal:5432/app" }],
          source: { kind: "manual", projectId, threadId: threadA },
        })
        .pipe(Effect.flip);
      assert.equal(addSecretPathErr.code, "secret_rejected");

      const addSecretBodyErr = yield* memory
        .add({
          projectId,
          category: "INDEX",
          title: "Secret body entry",
          body: "Token ghp_abcdefghijklmnopqrstuvwxyz123456 must never persist.",
          source: { kind: "manual", projectId, threadId: threadA },
        })
        .pipe(Effect.flip);
      assert.equal(addSecretBodyErr.code, "secret_rejected");

      // Record cross-thread capture origins BEFORE delete.
      for (const rid of [runCrossCat, runUnanchored, runDisjointSameCat]) {
        yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
          projectId,
          runId: rid,
          threadId: threadB,
          now,
        });
      }

      // P1-3: secret in delete reason & file relativePath are hard-rejected.
      const secretReasonErr = yield* memory
        .deleteEntryByAgent({
          projectId,
          threadId: threadA,
          runId: runDeleter,
          entryId: base.entry!.id,
          reason: "Replaced ghp_abcdefghijklmnopqrstuvwxyz123456 with OAuth.",
        })
        .pipe(Effect.flip);
      assert.equal(secretReasonErr.code, "secret_rejected");

      const secretPathErr = yield* memory
        .recordNote({
          projectId,
          threadId: threadA,
          runId: runDeleter,
          title: "Config note",
          body: "Tracks config path.",
          files: [{ relativePath: "keys/sk-1234567890abcdef1234567890abcdef.txt" }],
        })
        .pipe(Effect.flip);
      assert.equal(secretPathErr.code, "secret_rejected");

      // Delete base entry with atomic replacement created by runRollbackArchived.
      const deleted = yield* memory.deleteEntryByAgent({
        projectId,
        threadId: threadA,
        runId: runRollbackArchived,
        entryId: base.entry!.id,
        reason: "Verified outdated auth rule.",
        replacement: {
          category: "LESSONS",
          title: "Updated auth rule",
          body: "Use Ed25519 verification.",
          pinned: true,
        },
      });
      const replacementId = deleted.replacementEntry!.id;

      // P0-2: Cross-category same-file overlap is blocked; same-category unanchored paraphrase is blocked;
      //       same-category disjoint-file draft is allowed.
      yield* seedRunAndTask(threadB, runCrossCat, "task:spec-cross-cat");
      const crossCatRes = yield* memory.commitCapture({
        taskId: "task:spec-cross-cat",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runCrossCat,
        expectedRevision: deleted.revision,
        expectedGeneration: base.generation,
        entries: [
          {
            category: "DECISIONS",
            title: "Cross-category token note",
            body: "Touches the same deleted file under DECISIONS via internal dot segment.",
            files: [{ relativePath: "apps/server/src/./auth/token.ts" }],
            source: { kind: "explicit_note", projectId, threadId: threadB, runId: runCrossCat },
          },
        ],
      });
      assert.equal(crossCatRes.outcome, "skipped");

      yield* seedRunAndTask(threadB, runUnanchored, "task:spec-unanchored");
      const unanchoredRes = yield* memory.commitCapture({
        taskId: "task:spec-unanchored",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runUnanchored,
        expectedRevision: deleted.revision,
        expectedGeneration: base.generation,
        entries: [
          {
            category: "LESSONS",
            title: "Unanchored paraphrase",
            body: "Reworded lesson without file anchor.",
            source: { kind: "capture", projectId, threadId: threadB, runId: runUnanchored },
          },
        ],
      });
      assert.equal(unanchoredRes.outcome, "skipped");

      yield* seedRunAndTask(threadB, runDisjointSameCat, "task:spec-disjoint-same-cat");
      const disjointSameCatRes = yield* memory.commitCapture({
        taskId: "task:spec-disjoint-same-cat",
        expectedTaskAttempts: 1,
        projectId,
        threadId: threadB,
        runId: runDisjointSameCat,
        expectedRevision: deleted.revision,
        expectedGeneration: base.generation,
        entries: [
          {
            category: "LESSONS",
            title: "Button layout lesson",
            body: "Unrelated UI lesson.",
            files: [{ relativePath: "apps/web/src/ui/Button.tsx" }],
            source: { kind: "capture", projectId, threadId: threadB, runId: runDisjointSameCat },
          },
        ],
      });
      assert.equal(disjointSameCatRes.outcome, "applied");
      assert.lengthOf(disjointSameCatRes.entries, 1);

      // P0-6: setPinned no-op branch and listNotes with callerThreadId record exposure latch; guest thread denied.
      yield* memory.setPinned({
        projectId,
        threadId: threadPinNoop,
        entryId: replacementId,
        pinned: true,
      });
      const localEnvId = yield* memory.resolveEnvironmentId();
      assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, threadPinNoop));

      yield* memory.recordNote({
        projectId,
        threadId: threadA,
        runId: runDeleter,
        title: "Build command note",
        body: "Use vp run typecheck.",
      });
      const notesRes = yield* memory.listNotes({ projectId, callerThreadId: threadNotes });
      assert.isAtLeast(notesRes.length, 1);
      assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, threadNotes));

      const guestNotesErr = yield* memory
        .listNotes({ projectId, callerThreadId: threadGuest })
        .pipe(Effect.flip);
      assert.equal(guestNotesErr.code, "access_denied");

      // P0-7: Archiving clears pinned=false; single XML-escaped entry exceeding 6,144B cannot be pinned.
      const archivedRep = yield* memory.archive({ projectId, entryId: replacementId });
      assert.isFalse(archivedRep.entry.pinned);

      const xmlHeavy = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "XML heavy entry",
        body: "<".repeat(1_600),
        pinned: false,
        source: { kind: "manual", projectId, threadId: threadA },
      });
      const xmlPinErr = yield* memory
        .setPinned({ projectId, threadId: threadA, entryId: xmlHeavy.entry!.id, pinned: true })
        .pipe(Effect.flip);
      assert.equal(xmlPinErr.code, "budget_exceeded");

      // P0-3: Already-archived DECISIONS & agent_replace entries from a rolled-back run are locked against
      //       BOTH restore and setPinned AND invalidate frozen snapshots that captured them.
      const decisionFromRbRun = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Archived decision from rolled-back run",
        body: "Archived before rollback, must still lock and invalidate frozen snapshots.",
        source: { kind: "capture", projectId, threadId: threadA, runId: runRollbackArchived },
      });
      const ptRbSnap = ProviderThreadId.make("pt:spec-rb-archived-snap");
      const piRbSnap = ProviderInstanceId.make("codex");
      const prepBeforeArchive = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId: threadA,
        appProviderThreadId: ptRbSnap,
        providerInstanceId: piRbSnap,
      });
      assert.isTrue(prepBeforeArchive.shouldDeliver);
      yield* memory.archive({ projectId, entryId: decisionFromRbRun.entry!.id });

      yield* ProjectMemoryService.revertRolledBackRunsInTx(sql, {
        threadId: threadA,
        runIds: [runRollbackArchived],
        now: "2026-12-06T12:35:00.000Z",
      });
      const restoreLockedErr = yield* memory
        .restore({ projectId, entryId: replacementId })
        .pipe(Effect.flip);
      assert.equal(restoreLockedErr.code, "rollback_reverted_locked");
      const restoreDecisionLockedErr = yield* memory
        .restore({ projectId, entryId: decisionFromRbRun.entry!.id })
        .pipe(Effect.flip);
      assert.equal(restoreDecisionLockedErr.code, "rollback_reverted_locked");
      const pinLockedErr = yield* memory
        .setPinned({ projectId, threadId: threadA, entryId: replacementId, pinned: true })
        .pipe(Effect.flip);
      assert.equal(pinLockedErr.code, "rollback_reverted_locked");
      const invalidatedSnap = yield* memory.getFrozenSnapshot({
        projectId,
        threadId: threadA,
        appProviderThreadId: ptRbSnap,
        providerInstanceId: piRbSnap,
      });
      assert.isTrue(invalidatedSnap.snapshot?.contentInvalidated);

      // P1-5: deleteEntryByAgent rejects completed runs inside the SQLite write transaction.
      const completedRun = RunId.make("run:spec-completed");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
        ) VALUES (
          ${completedRun}, ${threadA}, 99, 'codex', NULL, 'completed', ${now}, ${now}, 'codex', '{}'
        )
      `;
      const completedDeleteErr = yield* memory
        .deleteEntryByAgent({
          projectId,
          threadId: threadA,
          runId: completedRun,
          entryId: xmlHeavy.entry!.id,
          reason: "Should fail because run is already completed.",
        })
        .pipe(Effect.flip);
      assert.equal(completedDeleteErr.code, "access_denied");

      // P0-4: Accepting a snapshot without a matching non-empty expectedDeliveryNonce is strictly refused.
      const pt = ProviderThreadId.make("pt:spec-nonce");
      const pi = ProviderInstanceId.make("codex");
      const prep = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId: threadA,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(prep.shouldDeliver);
      assert.isFalse(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId: threadA,
          appProviderThreadId: pt,
          providerInstanceId: pi,
          deliveryState: "accepted",
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      assert.isFalse(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId: threadA,
          appProviderThreadId: pt,
          providerInstanceId: pi,
          deliveryState: "accepted",
          expectedDeliveryNonce: "",
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      assert.isTrue(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId: threadA,
          appProviderThreadId: pt,
          providerInstanceId: pi,
          deliveryState: "accepted",
          expectedDeliveryNonce: prep.snapshot!.deliveryNonce,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );

      // P0-1: Tombstoned entry ID cannot be reused even after clear() bumps generation.
      const cleared = yield* memory.clear({ projectId });
      const reuseAddErr = yield* memory
        .add({
          projectId,
          entryId: base.entry!.id,
          category: "LESSONS",
          title: "Reused tombstoned ID via add",
          body: "Must be rejected across generations.",
          source: { kind: "manual", projectId, threadId: threadA },
        })
        .pipe(Effect.flip);
      assert.equal(reuseAddErr.code, "revision_conflict");

      const reuseMarkdown = [
        "# Project Memory",
        "",
        "## LESSONS",
        `### [${base.entry!.id}] Reused tombstoned ID`,
        `<!-- entry:v1 ${JSON.stringify({ id: base.entry!.id, category: "LESSONS" })} -->`,
        "Import must mint a fresh ID instead of reusing the tombstoned ID.",
        "",
      ].join("\n");
      const importRes = yield* memory.importMarkdown({
        projectId,
        expectedRevision: cleared.revision,
        markdown: reuseMarkdown,
        strategy: "replace",
      });
      assert.equal(importRes.addedCount, 1);
      const afterImport = yield* memory.searchEntries({ projectId, status: "active" });
      assert.lengthOf(afterImport.results, 1);
      assert.notEqual(afterImport.results[0]!.entryId, base.entry!.id);

      // P0-1: Even after purge(), tombstoned entry IDs remain non-reusable for the same project.
      yield* memory.purge({ projectId, confirmProjectId: projectId });
      const reuseAfterPurgeErr = yield* memory
        .add({
          projectId,
          entryId: base.entry!.id,
          category: "LESSONS",
          title: "Reused tombstoned ID after purge",
          body: "Must still be rejected after purge.",
          source: { kind: "manual", projectId, threadId: threadA },
        })
        .pipe(Effect.flip);
      assert.equal(reuseAfterPurgeErr.code, "revision_conflict");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "delivers archived-only discovery footer when active entries are empty and escapes XML attribute/content entities",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const localEnvId = yield* memory.resolveEnvironmentId();
      const projectId = ProjectId.make('proj" active-count="0" & <tag>');
      const threadId = ThreadId.make("thread:p2-12-archived-only");
      const pt = ProviderThreadId.make("pt:p2-12");
      const pi = ProviderInstanceId.make("codex");
      const now = "2026-12-07T00:00:00.000Z";

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${threadId}, ${projectId}, 'P2-12 Thread', 'codex', 'auto', 'default',
          ${pt}, ${now}, ${now}, NULL, NULL, ${pi}, '{}'
        )
      `;

      // OBS-05: Literal `&`, `&lt;`, quotes in projectId and titles round-trip without attribute breakout or unescape corruption.
      const added = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Use &lt;literal&gt; & <xml> tags",
        body: "Keep &amp; entities intact with <angle> brackets.",
        source: { kind: "manual", projectId },
      });
      const activeSnap = yield* memory.renderActiveSnapshot({ projectId });
      assert.include(
        activeSnap.renderedContent,
        'project-id="proj&quot; active-count=&quot;0&quot; &amp; &lt;tag&gt;"',
      );
      assert.include(
        activeSnap.renderedContent,
        "Use &amp;lt;literal&amp;gt; &amp; &lt;xml&gt; tags",
      );
      assert.deepStrictEqual(parseProjectMemorySnapshotEntryPreviews(activeSnap.renderedContent), [
        {
          id: added.entry!.id,
          category: "DECISIONS",
          title: "Use &lt;literal&gt; & <xml> tags",
        },
      ]);

      // P2-12: Archiving all entries renders archived-only wrapper + footer, compacts, and latches exposure.
      yield* memory.archive({ projectId, entryId: added.entry!.id });

      const peek = yield* memory.peekDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(peek.shouldDeliver);
      assert.equal(peek.snapshot?.entryCount, 0);
      assert.equal(peek.snapshot?.archivedCount, 1);
      assert.include(peek.snapshot?.renderedContent ?? "", 'active-count="0"');
      assert.include(peek.snapshot?.renderedContent ?? "", 'archived-count="1"');
      assert.include(peek.snapshot?.renderedContent ?? "", "[Memory tools]");

      const prep = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: pt,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(prep.shouldDeliver);
      assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, threadId));
      assert.isTrue(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId,
          appProviderThreadId: pt,
          providerInstanceId: pi,
          deliveryState: "accepted",
          expectedDeliveryNonce: prep.snapshot!.deliveryNonce,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      assert.isTrue(
        yield* memory.markFrozenSnapshotsCompacted({
          projectId,
          threadId,
          appProviderThreadId: pt,
          providerInstanceId: pi,
        }),
      );

      // P1-07/P2-12: Pre-warmed archived-only snapshot survives compaction without poisoning Guest Share;
      // once an active entry arrives, the same session rebuilds and receives it.
      const ptPrewarmArchived = ProviderThreadId.make("pt:p2-12-prewarm-archived");
      const prewarmArch = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptPrewarmArchived,
        providerInstanceId: pi,
        markInFlight: false,
      });
      assert.isTrue(prewarmArch.shouldDeliver);
      assert.equal(prewarmArch.snapshot?.entryCount, 0);
      assert.isAbove(prewarmArch.snapshot?.byteLength ?? 0, 0);
      assert.isFalse(
        yield* memory.markFrozenSnapshotsCompacted({
          projectId,
          threadId,
          appProviderThreadId: ptPrewarmArchived,
          providerInstanceId: pi,
        }),
      );
      const prewarmThread = ThreadId.make("thread:p2-12-prewarm-guest");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${prewarmThread}, ${projectId}, 'P2-12 Prewarm', 'codex', 'auto', 'default',
          ${ptPrewarmArchived}, ${now}, ${now}, NULL, NULL, ${pi}, '{}'
        )
      `;
      yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId: prewarmThread,
        appProviderThreadId: ptPrewarmArchived,
        providerInstanceId: pi,
        markInFlight: false,
      });
      assert.isFalse(
        yield* memory.markFrozenSnapshotsCompacted({
          projectId,
          threadId: prewarmThread,
          appProviderThreadId: ptPrewarmArchived,
          providerInstanceId: pi,
        }),
      );
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, prewarmThread));

      const ptSameSession = ProviderThreadId.make("pt:p2-12-same-session");
      const archivedTurn1 = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptSameSession,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(archivedTurn1.shouldDeliver);
      assert.equal(archivedTurn1.snapshot?.entryCount, 0);
      assert.isTrue(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId,
          appProviderThreadId: ptSameSession,
          providerInstanceId: pi,
          deliveryState: "accepted",
          expectedDeliveryNonce: archivedTurn1.snapshot!.deliveryNonce,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      // With active count still 0, duplicate footer delivery is skipped.
      const archivedTurn2 = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptSameSession,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isFalse(archivedTurn2.shouldDeliver);

      // Once the first active entry is added, the same session rebuilds and receives it.
      const firstActive = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "First active entry after archived-only footer",
        body: "Must be delivered to the previously footer-only session.",
        source: { kind: "manual", projectId },
      });
      const activePeek = yield* memory.peekDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptSameSession,
        providerInstanceId: pi,
      });
      assert.isTrue(activePeek.shouldDeliver);
      assert.equal(activePeek.snapshot?.entryCount, 1);
      const activeTurn3 = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptSameSession,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(activeTurn3.shouldDeliver);
      assert.equal(activeTurn3.snapshot?.entryCount, 1);
      assert.isNull(activeTurn3.previousDeliveryState);
      assert.include(activeTurn3.snapshot?.renderedContent ?? "", firstActive.entry!.id);

      // Failed send rollback on rebuilt active snapshot transitions to dropped (not accepted) so next turn delivers.
      assert.isTrue(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId,
          appProviderThreadId: ptSameSession,
          providerInstanceId: pi,
          deliveryState:
            activeTurn3.previousDeliveryState === "pending"
              ? "dropped"
              : (activeTurn3.previousDeliveryState ?? "dropped"),
          expectedRevision: activeTurn3.snapshot!.revision,
          expectedGeneration: activeTurn3.snapshot!.generation,
          expectedDeliveryNonce: activeTurn3.snapshot!.deliveryNonce,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      const activeTurn4Retry = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptSameSession,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(activeTurn4Retry.shouldDeliver);
      assert.equal(activeTurn4Retry.snapshot?.entryCount, 1);

      // Format v2 lossless round-trip for adversarial titles & file paths containing "(tags: ...)"
      const adversarialTitle = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Parser note (tags: example) ends here)",
        body: "Title itself ends with paren and contains tags marker.",
        source: { kind: "manual", projectId },
      });
      const adversarialFile = yield* memory.add({
        projectId,
        category: "INDEX",
        title: "File path with label",
        body: "Path embeds a tags marker.",
        files: [{ relativePath: "src/document (tags: draft).ts" }],
        source: { kind: "manual", projectId },
      });
      const literalCollapsedTitle = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Review steps [collapsed]",
        body: "Expanded entry whose title literally ends with [collapsed].",
        tags: ["draft"],
        source: { kind: "manual", projectId },
      });
      const v2Snap = yield* memory.renderActiveSnapshot({ projectId });
      const v2Previews = parseProjectMemorySnapshotEntryPreviews(v2Snap.renderedContent);
      assert.deepStrictEqual(
        v2Previews.find((p) => p.id === adversarialTitle.entry!.id),
        {
          id: adversarialTitle.entry!.id,
          category: "LESSONS",
          title: "Parser note (tags: example) ends here)",
        },
      );
      assert.deepStrictEqual(
        v2Previews.find((p) => p.id === adversarialFile.entry!.id),
        {
          id: adversarialFile.entry!.id,
          category: "INDEX",
          title: "File path with label",
        },
      );
      assert.deepStrictEqual(
        v2Previews.find((p) => p.id === literalCollapsedTitle.entry!.id),
        {
          id: literalCollapsedTitle.entry!.id,
          category: "LESSONS",
          title: "Review steps [collapsed]",
        },
      );

      // Single entry with heavy UTF-8 file paths that exceeds 12,288 B expanded collapses cleanly under outer wire cap.
      const heavyFiles = Array.from({ length: 9 }, (_, index) => ({
        relativePath: `apps/server/src/路径_${index}/${"目录".repeat(160)}/file_${index}.ts`,
      }));
      const heavyLayout = MemorySnapshot.layoutSnapshot({
        domain: "project",
        projectId: "proj-heavy-v2",
        revision: 1,
        generation: 0,
        archivedCount: 0,
        entries: [
          {
            id: "pm_heavy_single",
            category: "INDEX",
            title: "Heavy legacy single entry",
            body: "A".repeat(3_500),
            tags: ["legacy"],
            files: heavyFiles,
            pinned: false,
            createdAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
            lastRecalledAt: null,
          },
        ],
        budget: {
          maxActiveEntries: 50,
          maxPinnedEntries: 15,
          maxPinnedBytes: 6144,
          maxOuterBytes: 12288,
          outerWrapperBytes: 80,
        },
      });
      assert.isAtMost(heavyLayout.outerByteLength, 12288);
      assert.equal(heavyLayout.collapsedCount, 1);
      assert.include(heavyLayout.renderedContent, "\n  [collapsed]");

      // User Memory archived-only discovery footer renders cleanly while 0+0 stays empty.
      const umArchivedOnly = MemorySnapshot.layoutSnapshot({
        domain: "user",
        revision: 1,
        generation: 0,
        archivedCount: 2,
        entries: [],
        budget: {
          maxActiveEntries: 30,
          maxPinnedEntries: 8,
          maxPinnedBytes: 2048,
          maxOuterBytes: 4096,
          outerWrapperBytes: 80,
        },
      });
      assert.include(umArchivedOnly.renderedContent, "<user-memory ");
      assert.include(umArchivedOnly.renderedContent, 'active-count="0"');
      assert.include(umArchivedOnly.renderedContent, 'archived-count="2"');
      assert.include(umArchivedOnly.renderedContent, "[User memory tools]");
      assert.notInclude(umArchivedOnly.renderedContent, "\n\n\n");

      const umEmpty = MemorySnapshot.layoutSnapshot({
        domain: "user",
        revision: 1,
        generation: 0,
        archivedCount: 0,
        entries: [],
        budget: {
          maxActiveEntries: 30,
          maxPinnedEntries: 8,
          maxPinnedBytes: 2048,
          maxOuterBytes: 4096,
          outerWrapperBytes: 80,
        },
      });
      assert.equal(umEmpty.renderedContent, "");
      assert.equal(umEmpty.outerByteLength, 0);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "P1-01/P2-03: executes FTS5 search without correlated subquery over FTS and normalizes curly quotes in files across FTS and scan",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const envId = yield* memory.resolveEnvironmentId();
      const projectId = ProjectId.make("project:wave2a-fts-plan");

      const plan = yield* sql<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${ProjectMemoryService.searchEntriesQuery(sql, {
        environmentId: envId,
        projectId,
        statusFilter: "all",
        category: undefined,
        useFts: true,
        ftsMatch: '"needle"',
        allTerms: ["needle"],
        termsJson: '["needle"]',
        limit: 10,
      })}`;
      const planText = plan.map((row) => `${row.id}:${row.parent}:${row.detail}`).join("\n");
      const ftsIndex = plan.findIndex((row) => row.detail.includes("project_memory_search_fts"));
      const ftsParentId = plan[ftsIndex]?.parent;
      const docsLookupIndex = plan.findIndex(
        (row) =>
          row.parent === ftsParentId &&
          (row.detail.includes("SEARCH d ") || row.detail.includes("project_memory_search_docs")),
      );
      assert.isAtLeast(ftsIndex, 0, planText);
      assert.isBelow(ftsIndex, docsLookupIndex, planText);

      const byId = new Map(plan.map((row) => [row.id, row]));
      let cursorRow = plan[ftsIndex];
      while (cursorRow !== undefined) {
        assert.notInclude(cursorRow.detail, "CORRELATED", planText);
        cursorRow = cursorRow.parent === 0 ? undefined : byId.get(cursorRow.parent);
      }

      // 1,050 entries with unique match near the middle + curly-quoted file anchor.
      const totalRows = 1_050;
      const now = "2026-12-07T01:00:00.000Z";
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO project_memory_state (
              environment_id, project_id, revision, generation, last_cleared_generation, updated_at
            ) VALUES (${envId}, ${projectId}, ${totalRows}, 0, NULL, ${now})
          `;
          for (let i = 0; i < totalRows; i++) {
            const entryId = `pm_bulk_${String(i).padStart(4, "0")}`;
            const isTarget = i === 612;
            const title = isTarget ? "Needle target invariant" : `Routine index note ${i}`;
            const body = isTarget
              ? "Unique needle payload for FTS scaling verification."
              : `Unrelated filler body ${i}`;
            const filesJson = isTarget
              ? JSON.stringify([{ relativePath: "src/user\u2019s/auth.ts", line: 9 }])
              : "[]";
            yield* sql`
              INSERT INTO project_memory_entries (
                environment_id, project_id, entry_id, category, status, title, body,
                tags_json, files_json, source_json, source_kind, revision, generation,
                created_at, updated_at
              ) VALUES (
                ${envId}, ${projectId}, ${entryId}, 'LESSONS', 'active', ${title}, ${body},
                '[]', ${filesJson}, ${JSON.stringify({ kind: "manual", projectId, capturedAt: now })},
                'manual', ${i + 1}, 0, ${now}, ${now}
              )
            `;
          }
        }),
      );

      const ftsTextRes = yield* memory.searchEntries({ projectId, query: "needle" });
      assert.equal(ftsTextRes.totalMatched, 1);
      assert.equal(ftsTextRes.results[0]?.entryId, ProjectMemoryEntryId.make("pm_bulk_0612"));

      const ftsCurlyFileRes = yield* memory.searchEntries({ projectId, query: "user's/auth" });
      assert.equal(ftsCurlyFileRes.totalMatched, 1);
      assert.equal(ftsCurlyFileRes.results[0]?.entryId, ProjectMemoryEntryId.make("pm_bulk_0612"));

      // Drop FTS virtual table and verify curly-quoted file anchor still matches via fallback table scan.
      yield* sql`DROP TRIGGER IF EXISTS pm_search_docs_ai`;
      yield* sql`DROP TRIGGER IF EXISTS pm_search_docs_au`;
      yield* sql`DROP TRIGGER IF EXISTS pm_search_docs_ad`;
      yield* sql`DROP TABLE IF EXISTS project_memory_search_fts`;

      const scanCurlyFileRes = yield* memory.searchEntries({ projectId, query: "user's/auth" });
      assert.equal(scanCurlyFileRes.totalMatched, 1);
      assert.equal(scanCurlyFileRes.results[0]?.entryId, ProjectMemoryEntryId.make("pm_bulk_0612"));
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "P1-03: pushes listEntries search filter into SQL so 506+ archived matches never deadlock pagination",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const envId = yield* memory.resolveEnvironmentId();
      const projectId = ProjectId.make("project:wave2a-list-510");

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO project_memory_state (
              environment_id, project_id, revision, generation, last_cleared_generation, updated_at
            ) VALUES (${envId}, ${projectId}, 510, 0, NULL, '2026-12-07T02:00:00.000Z')
          `;
          for (let i = 0; i < 510; i++) {
            // Newest entry is index 509; index 4 sits past the 500-row scan cap at rank 505.
            const isTarget = i === 4;
            const minutes = String(Math.floor(i / 60)).padStart(2, "0");
            const seconds = String(i % 60).padStart(2, "0");
            const ts = `2026-12-07T00:${minutes}:${seconds}.000Z`;
            const entryId = `pm_arch_${String(i).padStart(4, "0")}`;
            const title =
              i === 4
                ? "Needle at position 506"
                : i === 5
                  ? "Überprüfung der Speicherpfade"
                  : `Archived item ${i}`;
            const body = isTarget
              ? "Hidden body past the 500-row scan boundary."
              : `Regular body ${i}`;
            const filesJson = isTarget
              ? JSON.stringify([{ relativePath: "apps/server/user\u2019s/cache.ts", line: 42 }])
              : "[]";
            yield* sql`
              INSERT INTO project_memory_entries (
                environment_id, project_id, entry_id, category, status, title, body,
                tags_json, files_json, source_json, source_kind, archive_reason, archived_at,
                revision, generation, created_at, updated_at
              ) VALUES (
                ${envId}, ${projectId}, ${entryId}, 'LESSONS', 'archived', ${title}, ${body},
                '[]', ${filesJson}, ${JSON.stringify({ kind: "manual", projectId, capturedAt: ts })},
                'manual', 'manual', ${ts}, ${i + 1}, 0, ${ts}, ${ts}
              )
            `;
          }
        }),
      );

      const singleMatch = yield* memory.listEntries({
        projectId,
        status: "archived",
        search: "position 506",
      });
      assert.equal(singleMatch.totalCount, 1);
      assert.isFalse(singleMatch.truncated);
      assert.isNull(singleMatch.nextCursor);
      assert.deepEqual(
        singleMatch.entries.map((e) => e.id),
        [ProjectMemoryEntryId.make("pm_arch_0004")],
      );

      // Curly-quote normalization also works in listEntries SQL search across file paths.
      const fileMatch = yield* memory.listEntries({
        projectId,
        status: "archived",
        search: "user's/cache.ts:42",
      });
      assert.equal(fileMatch.totalCount, 1);
      assert.equal(fileMatch.entries[0]?.id, ProjectMemoryEntryId.make("pm_arch_0004"));

      // P1-03 Unicode: case-insensitive Unicode search past 500-row cap matches Überprüfung via überprüfung,
      // and UTF-8 BINARY cursor ordering matches SQLite across BMP U+E000 vs astral emoji 😀 IDs.
      const tieTs = "2026-12-07T01:00:00.000Z";
      for (const tieId of ["pm_tie_\uE000", "pm_tie_\u{1F600}"]) {
        yield* sql`
          INSERT INTO project_memory_entries (
            environment_id, project_id, entry_id, category, status, title, body,
            tags_json, files_json, source_json, source_kind, archive_reason, archived_at,
            revision, generation, created_at, updated_at
          ) VALUES (
            ${envId}, ${projectId}, ${tieId}, 'LESSONS', 'archived', 'Überprüfung tie-break', 'Tie details',
            '[]', '[]', ${JSON.stringify({ kind: "manual", projectId, capturedAt: tieTs })},
            'manual', 'manual', ${tieTs}, 999, 0, ${tieTs}, ${tieTs}
          )
        `;
      }
      const unicodePage1 = yield* memory.listEntries({
        projectId,
        status: "archived",
        search: "überprüfung",
        limit: 1,
      });
      assert.equal(unicodePage1.totalCount, 3);
      assert.equal(unicodePage1.entries.length, 1);
      assert.isNotNull(unicodePage1.nextCursor);
      const unicodePage2 = yield* memory.listEntries({
        projectId,
        status: "archived",
        search: "überprüfung",
        limit: 1,
        cursor: unicodePage1.nextCursor!,
      });
      assert.equal(unicodePage2.entries.length, 1);
      assert.isNotNull(unicodePage2.nextCursor);
      const unicodePage3 = yield* memory.listEntries({
        projectId,
        status: "archived",
        search: "überprüfung",
        limit: 1,
        cursor: unicodePage2.nextCursor!,
      });
      assert.equal(unicodePage3.entries.length, 1);
      assert.isNull(unicodePage3.nextCursor);
      assert.deepEqual(
        [unicodePage1.entries[0]!.id, unicodePage2.entries[0]!.id, unicodePage3.entries[0]!.id],
        [
          ProjectMemoryEntryId.make("pm_tie_\u{1F600}"),
          ProjectMemoryEntryId.make("pm_tie_\uE000"),
          ProjectMemoryEntryId.make("pm_arch_0005"),
        ],
      );

      // All-matching search > 500 rows reports true totalCount and paginates through all 510 rows.
      const allPage1 = yield* memory.listEntries({
        projectId,
        status: "archived",
        search: "body",
        limit: 50,
      });
      assert.equal(allPage1.totalCount, 510);
      assert.isNotNull(allPage1.nextCursor);
      assert.lengthOf(allPage1.entries, 50);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "P1-04/P2-13/P2-17: enforces setPinned resurrection guards/cleanup, idempotent no-op revision/event gating, and empty clear preservation",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const envId = yield* memory.resolveEnvironmentId();
      const projectId = ProjectId.make("project:wave2a-pin-clear-events");
      const threadId = ThreadId.make("thread:wave2a-pin");
      const runId = RunId.make("run:wave2a-pin");

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${threadId}, ${projectId}, 'Pin Thread', 'codex', 'auto', 'default',
          NULL, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', NULL, NULL, 'codex', '{}'
        )
      `;

      const e1 = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Decision E1",
        body: "Will be superseded then resurrected via pin.",
        source: { kind: "manual", projectId, threadId },
      });
      const e2 = yield* memory.supersede({
        projectId,
        targetEntryId: e1.entry!.id,
        replacement: {
          category: "DECISIONS",
          title: "Decision E2",
          body: "Supersedes E1.",
          source: { kind: "manual", projectId, threadId },
        },
      });
      const e3 = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Lesson E3",
        body: "Will be cleared.",
        source: { kind: "manual", projectId, threadId },
      });

      // Clear active entries (E2, E3), then call clear() again on empty active set (P2-13).
      const eventsFiber = yield* memory
        .subscribeEvents({ projectId })
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;

      const clear1 = yield* memory.clear({ projectId });
      assert.equal(clear1.clearedCount, 2);
      const clear2 = yield* memory.clear({ projectId });
      assert.equal(clear2.clearedCount, 0);
      assert.equal(clear2.revision, clear1.revision);
      assert.equal(clear2.generation, clear1.generation);

      // Agent cannot resurrect user-cleared entry via setPinned(true).
      const clearedPinErr = yield* memory
        .setPinned({ projectId, threadId, entryId: e3.entry!.id, pinned: true })
        .pipe(Effect.flip);
      assert.equal(clearedPinErr.code, "access_denied");

      // Unpinning an already-archived entry is a pure idempotent no-op (no revision bump, no event).
      const beforeNoopUnpin = yield* memory.getSummary({ projectId });
      const archivedUnpin = yield* memory.setPinned({
        projectId,
        threadId,
        entryId: e1.entry!.id,
        pinned: false,
      });
      assert.equal(archivedUnpin.revision, beforeNoopUnpin.revision);
      assert.equal(archivedUnpin.entry.status, "archived");

      // Duplicate archive on already-archived entry is an idempotent no-op (no event).
      const dupArchive = yield* memory.archive({ projectId, entryId: e1.entry!.id });
      assert.equal(dupArchive.revision, beforeNoopUnpin.revision);

      // Pinning a superseded archived entry cleanly resurrects it to current generation and clears archive columns.
      const pinnedE1 = yield* memory.setPinned({
        projectId,
        threadId,
        entryId: e1.entry!.id,
        pinned: true,
      });
      assert.equal(pinnedE1.entry.status, "active");
      assert.isTrue(pinnedE1.entry.pinned);
      assert.equal(pinnedE1.entry.generation, clear1.generation);
      const rawE1Rows = yield* sql<{
        readonly archiveReason: string | null;
        readonly archivedAt: string | null;
        readonly supersededByEntryId: string | null;
        readonly clearedGeneration: number | null;
        readonly generation: number;
      }>`
        SELECT
          archive_reason AS "archiveReason",
          archived_at AS "archivedAt",
          superseded_by_entry_id AS "supersededByEntryId",
          cleared_generation AS "clearedGeneration",
          generation
        FROM project_memory_entries
        WHERE environment_id = ${envId} AND project_id = ${projectId} AND entry_id = ${e1.entry!.id}
      `;
      assert.deepStrictEqual(rawE1Rows[0], {
        archiveReason: null,
        archivedAt: null,
        supersededByEntryId: null,
        clearedGeneration: null,
        generation: clear1.generation,
      });

      // Duplicate restore on already-active entry & duplicate setPinned(true) emit zero events.
      const dupRestore = yield* memory.restore({ projectId, entryId: e1.entry!.id });
      assert.equal(dupRestore.revision, pinnedE1.revision);
      const dupPin = yield* memory.setPinned({
        projectId,
        threadId,
        entryId: e1.entry!.id,
        pinned: true,
      });
      assert.equal(dupPin.revision, pinnedE1.revision);

      // No-arg restoreCleared() still restores the first batch (E2, E3) after empty clear2().
      const restoredCleared = yield* memory.restoreCleared({ projectId });
      assert.equal(restoredCleared.restoredCount, 2);

      // Only the 3 real state transitions (clear1, pinnedE1, restore_cleared) emitted events.
      const events = [...(yield* Fiber.join(eventsFiber))];
      assert.deepEqual(
        events.map((ev) => (ev.type === "revision_changed" ? ev.reason : ev.type)),
        ["clear", "pin", "restore_cleared"],
      );

      // Deleted (tombstoned) entry cannot be resurrected via setPinned(true) across generations.
      yield* memory.deleteEntryByAgent({
        projectId,
        threadId,
        runId,
        entryId: e2.entry!.id,
        reason: "Permanent tombstone check.",
      });
      yield* memory.clear({ projectId });
      const tombstonedPinErr = yield* memory
        .setPinned({ projectId, threadId, entryId: e2.entry!.id, pinned: true })
        .pipe(Effect.flip);
      assert.equal(tombstonedPinErr.code, "revision_conflict");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "P1-08: rejects high-confidence secrets in tags across add, recordNote, delete replacement, and importMarkdown",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:wave2a-secret-tags");
      const threadId = ThreadId.make("thread:wave2a-secret-tags");
      const runId = RunId.make("run:wave2a-secret-tags");
      const secretTagShort = "ghp_abcdefghijklmnopqrstuvwxyz123456";
      const secretTagLong = `sk-proj-${"a".repeat(48)}`;

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${threadId}, ${projectId}, 'Secret Tags Thread', 'codex', 'auto', 'default',
          NULL, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', NULL, NULL, 'codex', '{}'
        )
      `;

      for (const secretTag of [secretTagShort, secretTagLong]) {
        const addErr = yield* memory
          .add({
            projectId,
            category: "LESSONS",
            title: "Tag secret",
            body: "Must fail secret validation.",
            tags: [secretTag],
            source: { kind: "manual", projectId },
          })
          .pipe(Effect.flip);
        assert.equal(addErr.code, "secret_rejected");

        const importErr = yield* memory
          .importMarkdown({
            projectId,
            expectedRevision: 0,
            markdown: [
              "## LESSONS",
              "### Imported tag secret",
              `<!-- entry:v1 ${JSON.stringify({ category: "LESSONS", tags: [secretTag] })} -->`,
              "Must reject secret tag during import.",
            ].join("\n"),
          })
          .pipe(Effect.flip);
        assert.equal(importErr.code, "secret_rejected");
      }

      const noteErr = yield* memory
        .recordNote({
          projectId,
          threadId,
          runId,
          title: "Note secret tag",
          body: "Must reject secret tag.",
          tags: [secretTagShort],
        })
        .pipe(Effect.flip);
      assert.equal(noteErr.code, "secret_rejected");

      const validEntry = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Clean entry",
        body: "Clean body.",
        source: { kind: "manual", projectId },
      });
      const deleteReplErr = yield* memory
        .deleteEntryByAgent({
          projectId,
          threadId,
          runId,
          entryId: validEntry.entry!.id,
          reason: "Testing replacement tag validation.",
          replacement: {
            title: "Clean replacement",
            body: "Replacement body.",
            tags: [secretTagShort],
          },
        })
        .pipe(Effect.flip);
      assert.equal(deleteReplErr.code, "secret_rejected");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "P1-11/P2-05/P2-14/P2-16: honors delete_run_reverted_at, 4 active run statuses, supersede rollback restoration, and optional expectedTaskAttempts on rollback_pending",
  () =>
    Effect.gen(function* () {
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:wave2a-rollback-runs");
      const threadId = ThreadId.make("thread:wave2a-rb");
      const run1 = RunId.make("run:wave2a-1");
      const run2 = RunId.make("run:wave2a-2");
      const run10 = RunId.make("run:wave2a-10");
      const run11 = RunId.make("run:wave2a-11");
      const runWaiting = RunId.make("run:wave2a-waiting");
      const runPendingRb = RunId.make("run:wave2a-pending-rb");
      const pt = ProviderThreadId.make("pt:wave2a-rb");
      const pi = ProviderInstanceId.make("codex");
      const now = "2026-12-07T03:00:00.000Z";

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${threadId}, ${projectId}, 'Rollback Thread', 'codex', 'auto', 'default',
          ${pt}, ${now}, ${now}, NULL, NULL, ${pi}, '{}'
        )
      `;
      const insertRun = (runId: RunId, ordinal: number, status: string) => sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
        ) VALUES (
          ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, ${status}, ${now}, ${status === "completed" ? now : null}, ${pi}, '{}'
        )
      `;
      const insertTask = (runId: RunId, taskId: string, ordinal: number) => sql`
        INSERT INTO project_memory_capture_queue (
          environment_id, task_id, project_id, thread_id, run_id, attempt_id, run_ordinal,
          provider_driver, provider_instance_id, checkpoint_evidence_json, explicit_note_ids_json,
          status, attempts, last_error, next_attempt_at, claimed_at, completed_at, created_at, updated_at
        ) VALUES (
          'environment:local', ${taskId}, ${projectId}, ${threadId}, ${runId}, NULL, ${ordinal},
          'codex', 'codex', '{}', '[]', 'running', 1, NULL, NULL, ${now}, NULL, ${now}, ${now}
        )
      `;

      // P2-14: Run 1 adds decision E1 -> Run 2 supersedes E1 with E2 -> rolling back Run 2 restores E1 and locks E2,
      // without clobbering unrelated in-flight session B's delivery_nonce.
      yield* memory.add({
        projectId,
        category: "INDEX",
        title: "Unrelated active anchor",
        body: "Frozen in session B before E1/E2.",
        source: { kind: "manual", projectId, threadId },
      });
      const ptUnrelated = ProviderThreadId.make("pt:wave2a-unrelated-b");
      const snapUnrelatedB = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: ptUnrelated,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(snapUnrelatedB.shouldDeliver);
      const unrelatedNonceB = snapUnrelatedB.snapshot!.deliveryNonce;
      assert.isNotNull(unrelatedNonceB);

      yield* insertRun(run1, 1, "completed");
      yield* insertRun(run2, 2, "completed");
      const e1 = yield* memory.add({
        projectId,
        category: "DECISIONS",
        title: "Use WAL journaling",
        body: "Run 1 baseline decision.",
        source: { kind: "capture", projectId, threadId, runId: run1, runOrdinal: 1 },
      });
      const e2 = yield* memory.supersede({
        projectId,
        targetEntryId: e1.entry!.id,
        replacement: {
          category: "DECISIONS",
          title: "Switch to DELETE journaling",
          body: "Run 2 replacement decision.",
          source: { kind: "capture", projectId, threadId, runId: run2, runOrdinal: 2 },
        },
      });
      // Freeze snapshot while E2 is active so rollback must also invalidate it.
      const snapBeforeRb = yield* memory.prepareDeliverySnapshot({
        projectId,
        threadId,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(snapBeforeRb.shouldDeliver);

      yield* ProjectMemoryService.revertRolledBackRunsInTx(sql, {
        threadId,
        runIds: [run2],
        now: "2026-12-07T03:01:00.000Z",
      });

      assert.isTrue(
        yield* memory.markFrozenSnapshotDeliveryState({
          projectId,
          threadId,
          appProviderThreadId: ptUnrelated,
          providerInstanceId: pi,
          deliveryState: "accepted",
          expectedDeliveryNonce: unrelatedNonceB,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );

      const fetchedAfterRb = yield* memory.getEntriesByIds({
        projectId,
        entryIds: [e1.entry!.id, e2.entry!.id],
      });
      const restoredE1 = fetchedAfterRb.entries.find((e) => e.id === e1.entry!.id);
      const lockedE2 = fetchedAfterRb.entries.find((e) => e.id === e2.entry!.id);
      assert.equal(restoredE1?.status, "active");
      assert.equal(lockedE2?.status, "archived");
      if (lockedE2?.status === "archived") {
        assert.equal(lockedE2.archiveReason, "rollback_reverted");
      }
      // Restored E1 is discoverable via active FTS search and stale snapshot is invalidated.
      const activeSearch = yield* memory.searchEntries({
        projectId,
        status: "active",
        query: "WAL journaling",
      });
      assert.deepEqual(
        activeSearch.results.map((r) => r.entryId),
        [e1.entry!.id],
      );
      const snapAfterRb = yield* memory.getFrozenSnapshot({
        projectId,
        threadId,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(snapAfterRb.snapshot?.contentInvalidated);

      // P2-05: waiting status is accepted by deleteEntryByAgent; completed is rejected.
      yield* insertRun(runWaiting, 3, "waiting");
      yield* insertRun(run11, 4, "running");
      const toDeleteByWaiting = yield* memory.add({
        projectId,
        category: "INDEX",
        title: "Waiting-run delete target",
        body: "Target for waiting run.",
        source: { kind: "manual", projectId, threadId },
      });
      const deletedInWaiting = yield* memory.deleteEntryByAgent({
        projectId,
        threadId,
        runId: runWaiting,
        requireActiveRun: true,
        entryId: toDeleteByWaiting.entry!.id,
        reason: "Deleted while run status is waiting.",
      });
      assert.equal(deletedInWaiting.deletedEntryId, toDeleteByWaiting.entry!.id);

      const completedErr = yield* memory
        .deleteEntryByAgent({
          projectId,
          threadId,
          runId: run1,
          requireActiveRun: true,
          entryId: e1.entry!.id,
          reason: "Should reject completed run.",
        })
        .pipe(Effect.flip);
      assert.equal(completedErr.code, "access_denied");

      // P1-11: Run 10 origin precedes Run 11's deletion; after Run 11 rolls back, Run 10's slow capture is unblocked,
      // while the deleted entry ID itself remains permanently non-reusable.
      const victim = yield* memory.add({
        projectId,
        category: "LESSONS",
        title: "Temporary lesson",
        body: "Will be deleted by Run 11 before Run 11 rolls back.",
        source: { kind: "manual", projectId, threadId },
      });
      yield* insertRun(run10, 5, "completed");
      yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
        projectId,
        runId: run10,
        threadId,
        now,
      });
      yield* memory.deleteEntryByAgent({
        projectId,
        threadId,
        runId: run11,
        entryId: victim.entry!.id,
        reason: "Run 11 deleted this before rollback.",
      });
      yield* ProjectMemoryService.revertRolledBackRunsInTx(sql, {
        threadId,
        runIds: [run11],
        now: "2026-12-07T03:05:00.000Z",
      });
      const latestAfterRun11Rb = yield* memory.getSummary({ projectId });
      yield* insertTask(run10, "task:wave2a-10", 5);
      const run10Commit = yield* memory.commitCapture({
        taskId: "task:wave2a-10",
        expectedTaskAttempts: 1,
        projectId,
        threadId,
        runId: run10,
        expectedRevision: latestAfterRun11Rb.revision,
        expectedGeneration: latestAfterRun11Rb.generation,
        entries: [
          {
            category: "LESSONS",
            title: "Run 10 surviving lesson",
            body: "Must commit cleanly because Run 11 delete was reverted.",
            source: { kind: "capture", projectId, threadId, runId: run10 },
          },
        ],
      });
      assert.equal(run10Commit.outcome, "applied");
      assert.lengthOf(run10Commit.entries, 1);

      const reuseDeletedIdErr = yield* memory
        .add({
          projectId,
          entryId: victim.entry!.id,
          category: "LESSONS",
          title: "Reuse rolled-back tombstone ID",
          body: "Historical deleted ID must still stay forbidden.",
          source: { kind: "manual", projectId },
        })
        .pipe(Effect.flip);
      assert.equal(reuseDeletedIdErr.code, "revision_conflict");

      // P2-16: commitCapture with rollback_pending=1 and omitted expectedTaskAttempts defers without SQL bind error.
      yield* insertRun(runPendingRb, 6, "completed");
      yield* ProjectMemoryService.recordRunCaptureOriginInTx(sql, {
        projectId,
        runId: runPendingRb,
        threadId,
        now,
      });
      yield* ProjectMemoryService.markRunsRollbackPendingInTx(sql, {
        threadId,
        runIds: [runPendingRb],
      });
      yield* insertTask(runPendingRb, "task:wave2a-pending-rb", 6);
      const deferNoAttemptRes = yield* memory.commitCapture({
        taskId: "task:wave2a-pending-rb",
        projectId,
        threadId,
        runId: runPendingRb,
        expectedRevision: run10Commit.revision,
        expectedGeneration: run10Commit.generation,
        entries: [
          {
            category: "INDEX",
            title: "Deferred without expectedTaskAttempts",
            body: "Should defer cleanly to pending.",
            source: { kind: "capture", projectId, threadId, runId: runPendingRb },
          },
        ],
      });
      assert.equal(deferNoAttemptRes.outcome, "rollback_pending");
      const deferredRow = yield* sql<{ readonly status: string; readonly attempts: number }>`
        SELECT status, attempts FROM project_memory_capture_queue WHERE task_id = 'task:wave2a-pending-rb'
      `;
      assert.equal(deferredRow[0]?.status, "pending");
      assert.equal(deferredRow[0]?.attempts, 0);

      // P1-04 × P2-14: E1 -> E2(supersede E1) -> clear() -> rollback E2 must NOT resurrect pre-clear E1.
      const clearedProjectId = ProjectId.make("project:wave2a-clear-rollback");
      const clearedThreadId = ThreadId.make("thread:wave2a-clear-rb");
      const runClearedRb = RunId.make("run:wave2a-clear-rb-2");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${clearedThreadId}, ${clearedProjectId}, 'Clear Rollback Thread', 'codex', 'auto', 'default',
          NULL, ${now}, ${now}, NULL, NULL, ${pi}, '{}'
        )
      `;
      const preClearE1 = yield* memory.add({
        projectId: clearedProjectId,
        category: "DECISIONS",
        title: "Pre-clear decision E1",
        body: "Must stay archived if clear() ran before E2 rollback.",
        source: { kind: "manual", projectId: clearedProjectId, threadId: clearedThreadId },
      });
      const preClearE2 = yield* memory.supersede({
        projectId: clearedProjectId,
        targetEntryId: preClearE1.entry!.id,
        replacement: {
          category: "DECISIONS",
          title: "Pre-clear replacement E2",
          body: "Supersedes E1 in run before clear().",
          source: {
            kind: "capture",
            projectId: clearedProjectId,
            threadId: clearedThreadId,
            runId: runClearedRb,
            runOrdinal: 1,
          },
        },
      });
      const clearedRes = yield* memory.clear({ projectId: clearedProjectId });
      assert.equal(clearedRes.clearedCount, 1);

      yield* ProjectMemoryService.revertRolledBackRunsInTx(sql, {
        threadId: clearedThreadId,
        runIds: [runClearedRb],
        now: "2026-12-07T03:06:00.000Z",
      });

      const afterClearRb = yield* memory.getEntriesByIds({
        projectId: clearedProjectId,
        entryIds: [preClearE1.entry!.id, preClearE2.entry!.id],
      });
      const e1AfterClearRb = afterClearRb.entries.find((e) => e.id === preClearE1.entry!.id);
      const e2AfterClearRb = afterClearRb.entries.find((e) => e.id === preClearE2.entry!.id);
      assert.equal(e1AfterClearRb?.status, "archived");
      if (e1AfterClearRb?.status === "archived") {
        assert.equal(e1AfterClearRb.archiveReason, "superseded");
      }
      assert.equal(e2AfterClearRb?.status, "archived");
      if (e2AfterClearRb?.status === "archived") {
        assert.equal(e2AfterClearRb.archiveReason, "rollback_reverted");
      }
      const summaryAfterClearRb = yield* memory.getSummary({ projectId: clearedProjectId });
      assert.equal(summaryAfterClearRb.activeCount, 0);
      assert.isFalse(summaryAfterClearRb.canRestoreClear);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("the summary names only a fixed reason for the last capture that needs attention", () =>
  Effect.gen(function* () {
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const sql = yield* SqlClient.SqlClient;
    const envA = EnvironmentId.make("env:alpha");
    const envB = EnvironmentId.make("env:beta");
    const project = ProjectId.make("project:captures");
    const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;
    const evidence = JSON.stringify({
      version: 1,
      primaryScopeId: "",
      primaryBaselineRef: null,
      primaryEndRef: null,
      scopes: [],
    });
    const queue = (input: {
      readonly environmentId: EnvironmentId;
      readonly id: string;
      readonly status: string;
      readonly lastError: string | null;
      readonly at: string;
    }) => sql`
      INSERT INTO project_memory_capture_queue (
        environment_id, task_id, project_id, thread_id, run_id, run_ordinal,
        checkpoint_evidence_json, explicit_note_ids_json, status, attempts, last_error,
        completed_at, created_at, updated_at
      )
      VALUES (
        ${input.environmentId}, ${`pm_capture:${input.id}`}, ${project}, ${`thread:${input.id}`},
        ${`run:${input.id}`}, 1, ${evidence}, '[]', ${input.status}, 1, ${input.lastError},
        ${input.at}, ${input.at}, ${input.at}
      )
    `;
    const summaryOf = (environmentId: EnvironmentId) =>
      memory.getSummary({ environmentId, projectId: project });
    const warning = (reason: string, outcome = "failed") => ({
      outcome,
      reason,
      at: at(1),
    });

    assert.isUndefined((yield* summaryOf(envA)).lastCapture);
    assert.isUndefined((yield* summaryOf(envA)).lastCaptureClearedAt);

    // A refused route is the one cancellation worth naming: the user can fix it.
    yield* queue({
      environmentId: envA,
      id: "refused",
      status: "cancelled",
      lastError: "Project memory capture blocked (unauthorized_route).",
      at: at(1),
    });
    assert.deepEqual((yield* summaryOf(envA)).lastCapture, {
      outcome: "cancelled",
      reason: "unauthorized_route",
      at: at(1),
    });

    // The same project on another environment has its own record, with its own raw text left behind.
    yield* queue({
      environmentId: envB,
      id: "leaky",
      status: "failed",
      lastError:
        "Rejected API key sk-abcdefghijklmnopqrstuvwxyz for https://api.example.com/v1 (note: the password is hunter2)",
      at: at(1),
    });
    const envBSummary = yield* summaryOf(envB);
    assert.deepEqual(envBSummary.lastCapture, warning("failed"));
    const wire = JSON.stringify(encodeSummary(envBSummary));
    assert.notInclude(wire, "sk-abcdef");
    assert.notInclude(wire, "api.example.com");
    assert.notInclude(wire, "hunter2");
    assert.equal((yield* summaryOf(envA)).lastCapture?.reason, "unauthorized_route");

    // A later timeout on that environment wins, as the most recent capture.
    yield* queue({
      environmentId: envB,
      id: "slow",
      status: "failed",
      lastError: "Project memory extraction exceeded 1m 30s deadline.",
      at: at(3),
    });
    assert.deepEqual((yield* summaryOf(envB)).lastCapture, {
      ...warning("timeout"),
      at: at(3),
    });

    // Ends that say nothing about extraction working do not clear it, even later: a skip for
    // lack of evidence, for a mode change, a generation conflict, a deletion barrier, and a
    // capture that was only queued and then rolled back.
    for (const [id, status, lastError, minute] of [
      ["no-evidence", "skipped", "no_evidence", 4],
      ["mode", "skipped", "Project memory mode changed to 'read-only' before commit.", 4],
      ["generation", "skipped", "Invalidated by project memory generation change.", 5],
      ["tombstone", "skipped", "All candidate entries blocked by conflict deletion tombstones.", 5],
      ["rolled-back", "cancelled", "Source run was rolled back before commit.", 5],
    ] as const) {
      yield* queue({ environmentId: envA, id, status, lastError, at: at(minute) });
      assert.deepEqual(
        (yield* summaryOf(envA)).lastCapture,
        {
          outcome: "cancelled",
          reason: "unauthorized_route",
          at: at(1),
        },
        id,
      );
      assert.isUndefined((yield* summaryOf(envA)).lastCaptureClearedAt, id);
    }

    // A tie is not "later": the warning stays.
    yield* queue({
      environmentId: envA,
      id: "tie",
      status: "completed",
      lastError: null,
      at: at(1),
    });
    assert.equal((yield* summaryOf(envA)).lastCapture?.reason, "unauthorized_route");

    // Only a completed capture, or an empty extraction, ends the warning, and says when.
    yield* queue({
      environmentId: envA,
      id: "empty",
      status: "skipped",
      lastError: "empty_extraction",
      at: at(6),
    });
    const clearedA = yield* summaryOf(envA);
    assert.isUndefined(clearedA.lastCapture);
    assert.equal(clearedA.lastCaptureClearedAt, at(6));

    // Isolation is cancelled too, but says only that: which rule kept it out stays on the server.
    yield* queue({
      environmentId: envA,
      id: "guest",
      status: "cancelled",
      lastError: "Project memory capture blocked (guest_share).",
      at: at(7),
    });
    const blocked = yield* summaryOf(envA);
    assert.deepEqual(blocked.lastCapture, { outcome: "cancelled", reason: "blocked", at: at(7) });
    assert.notInclude(JSON.stringify(blocked), "guest_share");
    // The earlier healthy capture is still reported, and predates the warning.
    assert.equal(blocked.lastCaptureClearedAt, at(6));

    // An older server's stored message that names nothing in particular is still a failure.
    yield* queue({
      environmentId: envA,
      id: "legacy",
      status: "failed",
      lastError: null,
      at: at(8),
    });
    assert.deepEqual((yield* summaryOf(envA)).lastCapture, { ...warning("failed"), at: at(8) });

    // A completed capture after it clears it; work still in flight counts for nothing.
    yield* queue({
      environmentId: envA,
      id: "later-ok",
      status: "completed",
      lastError: null,
      at: at(9),
    });
    yield* queue({
      environmentId: envA,
      id: "in-flight",
      status: "running",
      lastError: "Project memory extraction exceeded 1m 30s deadline.",
      at: at(10),
    });
    const settled = yield* summaryOf(envA);
    assert.isUndefined(settled.lastCapture);
    assert.equal(settled.lastCaptureClearedAt, at(9));
    // The other environment's record is untouched.
    assert.deepEqual((yield* summaryOf(envB)).lastCapture, {
      ...warning("timeout"),
      at: at(3),
    });
  }).pipe(Effect.provide(makeLayer())),
);
