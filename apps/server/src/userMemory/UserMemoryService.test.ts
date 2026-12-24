import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  USER_MEMORY_MAX_ACTIVE_ENTRIES,
  USER_MEMORY_MAX_DELETES_PER_RUN,
  USER_MEMORY_MAX_PINNED_ENTRIES,
  USER_MEMORY_MAX_SNAPSHOT_BYTES,
  UserMemoryEntryId,
} from "@t3tools/contracts/userMemory";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { hasMemoryExposureInAncestryInTx } from "../memory/MemoryIsolation.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectMemoryAccessPolicy from "../projectMemory/ProjectMemoryAccessPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UserMemoryAccessPolicy from "./UserMemoryAccessPolicy.ts";
import * as UserMemoryService from "./UserMemoryService.ts";

const makeLayer = (options?: {
  readonly userMemoryMode?: "off" | "read-only" | "auto";
  readonly projectSettingsOverrides?: Record<
    string,
    { readonly userMemoryMode?: "off" | "read-only" | "auto" }
  >;
  readonly scratchProjectIds?: ReadonlySet<string>;
}) => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-user-memory-test-",
  }).pipe(Layer.provideMerge(layerPlatform));
  const layerPersistence = SqlitePersistence.layerMemory.pipe(
    Layer.provideMerge(layerServerConfig),
  );
  const layerSettings = ServerSettings.layerTest({
    projectMemoryMode: "auto",
    userMemoryMode: options?.userMemoryMode ?? "auto",
    ...(options?.projectSettingsOverrides === undefined
      ? {}
      : { projectSettingsOverrides: options.projectSettingsOverrides }),
  }).pipe(Layer.provideMerge(layerServerConfig), Layer.provideMerge(layerPersistence));
  const layerManagedFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/tmp/t3-named",
    isScratchProject: (projectId) =>
      Effect.succeed(options?.scratchProjectIds?.has(projectId) ?? false),
  });
  return Layer.mergeAll(
    UserMemoryService.layer,
    UserMemoryAccessPolicy.layer,
    ProjectMemoryAccessPolicy.layer.pipe(Layer.provide(layerManagedFolders)),
  ).pipe(Layer.provideMerge(layerSettings));
};

it.effect(
  "supports explicit write, secret rejection, dedupe, FTS5 vs scan isomorphism, delete guards, and permanent archive",
  () =>
    Effect.gen(function* () {
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:um-lifecycle");
      const runId = RunId.make("run:um-lifecycle");

      // High-confidence secret hard-reject.
      const secretErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "GitHub Token",
          body: "Use ghp_abcdefghijklmnopqrstuvwxyz123456 for pushes.",
        })
        .pipe(Effect.flip);
      assert.equal(secretErr.code, "secret_rejected");

      // Explicit write + content_hash idempotent dedupe.
      const written = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "中文回复偏好",
        body: "Always reply in concise Chinese with clickable file links (Go & TS).",
        tags: ["style", "zh"],
        pinned: true,
      });
      assert.isFalse(written.deduplicated);
      assert.isTrue(written.entry.pinned);

      const deduped = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "中文回复偏好",
        body: "Always reply in concise Chinese with clickable file links (Go & TS).",
        tags: ["style", "zh"],
      });
      assert.isTrue(deduped.deduplicated);
      assert.equal(deduped.entry.id, written.entry.id);

      // FTS5 trigram vs forceTableScan 100% isomorphism on Chinese & 1-2 char terms after VACUUM.
      yield* sql`VACUUM`;
      for (const query of ["中文回复", "Go", "clickable", "zh"]) {
        const fts = yield* userMemory.searchEntries({ query });
        const scan = yield* userMemory.searchEntries({ query, forceTableScan: true });
        assert.deepEqual(
          fts.hits.map((h) => h.id),
          scan.hits.map((h) => h.id),
        );
        assert.equal(fts.totalMatched, scan.totalMatched);
        assert.isAtLeast(fts.hits.length, 1);
      }

      // getEntriesByIds updates lastRecalledAt.
      const fetched = yield* userMemory.getEntriesByIds({
        threadId,
        entryIds: [written.entry.id],
      });
      assert.lengthOf(fetched.entries, 1);
      assert.isDefined(fetched.entries[0]!.lastRecalledAt);

      // Pinned delete guard + atomic replacement + idempotent replay.
      const pinGuardErr = yield* userMemory
        .deleteEntryByAgent({
          threadId,
          runId,
          entryId: written.entry.id,
          reason: "User switched preference to English.",
        })
        .pipe(Effect.flip);
      assert.equal(pinGuardErr.code, "pinned_confirmation_required");

      const deleted = yield* userMemory.deleteEntryByAgent({
        threadId,
        runId,
        entryId: written.entry.id,
        confirmPinned: true,
        reason: "User switched preference to English.",
        replacement: {
          title: "English reply preference",
          body: "Reply concisely in English.",
          tags: ["style"],
          pinned: true,
        },
      });
      assert.isFalse(deleted.idempotentReplay);
      assert.isNotNull(deleted.replacementEntry);

      const replay = yield* userMemory.deleteEntryByAgent({
        threadId,
        runId,
        entryId: written.entry.id,
        confirmPinned: true,
        reason: "User switched preference to English.",
        replacement: {
          title: "English reply preference",
          body: "Reply concisely in English.",
          tags: ["style"],
          pinned: true,
        },
      });
      assert.isTrue(replay.idempotentReplay);
      assert.equal(replay.tombstoneId, deleted.tombstoneId);

      // Active cap (40) + pinned cap (10) + permanent archive retention.
      for (let i = 0; i < USER_MEMORY_MAX_ACTIVE_ENTRIES + 5; i++) {
        yield* TestClock.setTime(Date.parse("2026-12-06T12:00:00.000Z") + i * 100);
        yield* userMemory.writeEntry({
          threadId,
          runId: RunId.make(`run:um-fill-${i}`),
          title: `Preference ${i}`,
          body: `Durable habit number ${i}.`,
          pinned: i < USER_MEMORY_MAX_PINNED_ENTRIES + 2,
        });
      }
      const activeSearch = yield* userMemory.searchEntries({ status: "active", limit: 20 });
      const archivedSearch = yield* userMemory.searchEntries({ status: "archived", limit: 20 });
      assert.equal(activeSearch.totalMatched, USER_MEMORY_MAX_ACTIVE_ENTRIES);
      assert.isAtLeast(archivedSearch.totalMatched, 6);

      // Outer snapshot wire bytes stay strictly <= 4,096 B.
      const prepared = yield* userMemory.prepareDeliverySnapshot({
        threadId,
        appProviderThreadId: ProviderThreadId.make("pt:um-budget"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      assert.isTrue(prepared.shouldDeliver);
      assert.isAtMost(prepared.snapshot!.byteLength, USER_MEMORY_MAX_SNAPSHOT_BYTES);
      assert.isAtMost(prepared.snapshot!.pinnedCount, USER_MEMORY_MAX_PINNED_ENTRIES);

      // Per-run delete cap (<= 5).
      const capRun = RunId.make("run:um-del-cap");
      const targets = activeSearch.hits
        .filter((h) => !h.pinned)
        .slice(0, USER_MEMORY_MAX_DELETES_PER_RUN + 1);
      for (let i = 0; i < USER_MEMORY_MAX_DELETES_PER_RUN; i++) {
        yield* userMemory.deleteEntryByAgent({
          threadId,
          runId: capRun,
          entryId: targets[i]!.id,
          reason: `Outdated preference ${i}.`,
        });
      }
      const rateErr = yield* userMemory
        .deleteEntryByAgent({
          threadId,
          runId: capRun,
          entryId: targets[USER_MEMORY_MAX_DELETES_PER_RUN]!.id,
          reason: "Exceeds per-run cap.",
        })
        .pipe(Effect.flip);
      assert.equal(rateErr.code, "rate_limit_exceeded");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "allows Scratch workspaces, blocks GuestShare/Webhook/LinkOrigin/External, and enforces monotonic GuestShare interlock + nonce CAS",
  () =>
    Effect.gen(function* () {
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const userPolicy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;
      const pmPolicy = yield* ProjectMemoryAccessPolicy.ProjectMemoryAccessPolicy;
      const sql = yield* SqlClient.SqlClient;

      const scratchProject = ProjectId.make("project:scratch");
      const scratchThread = ThreadId.make("thread:scratch");
      const guestThread = ThreadId.make("thread:guest");
      const linkThread = ThreadId.make("thread:link");
      const emptyThread = ThreadId.make("thread:empty-um");
      const now = "2026-12-06T12:00:00.000Z";

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, archived_at, deleted_at
        )
        VALUES (${scratchProject}, 'Scratch', '/tmp/t3-scratch', NULL, '[]', ${now}, ${now}, NULL, NULL)
      `;
      for (const [tid, payload] of [
        [scratchThread, {}],
        [guestThread, { guestShare: { id: "gs:1", status: "open" } }],
        [linkThread, { linkOrigin: { kind: "peer", peerEnvironmentId: "env:remote" } }],
        [emptyThread, {}],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
          ) VALUES (
            ${tid}, ${scratchProject}, 'Thread', 'codex', 'auto', 'default',
            NULL, ${now}, ${now}, NULL, NULL, 'codex', ${JSON.stringify(payload)}
          )
        `;
      }

      // 1) Empty User Memory store must NOT poison thread for GuestShare.
      const emptyPrep = yield* userMemory.prepareDeliverySnapshot({
        threadId: emptyThread,
        appProviderThreadId: ProviderThreadId.make("pt:empty"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const localEnvId = yield* userMemory.resolveEnvironmentId();
      assert.isFalse(emptyPrep.shouldDeliver);
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, emptyThread));
      yield* pmPolicy.assertSafeForGuestShare(emptyThread);

      // 2) Scratch allows User Memory while blocking Project Memory.
      const umScratch = yield* userPolicy.evaluateAccess({
        operation: "snapshot_inject",
        threadId: scratchThread,
      });
      assert.equal(umScratch.access.decision, "allowed");
      const pmScratch = yield* pmPolicy.evaluateAccess({
        operation: "snapshot_inject",
        projectId: scratchProject,
        threadId: scratchThread,
      });
      assert.equal(pmScratch.access.decision, "blocked");
      assert.equal(pmScratch.access.reason, "scratch_project");

      // 3) GuestShare, Webhook, LinkOrigin, and external MCP clients are blocked.
      const guestEval = yield* userPolicy.evaluateAccess({
        operation: "snapshot_inject",
        threadId: guestThread,
      });
      assert.equal(guestEval.access.reason, "guest_share");

      const webhookEval = yield* userPolicy.evaluateAccess({
        operation: "snapshot_inject",
        threadId: scratchThread,
        isWebhookMessage: true,
      });
      assert.equal(webhookEval.access.reason, "external_webhook");

      const externalEval = yield* userPolicy.evaluateAccess({
        operation: "mcp_read",
        threadId: scratchThread,
        route: "mcp",
        isExternalMcpClient: true,
      });
      assert.equal(externalEval.access.reason, "unauthorized_route");

      const remoteEval = yield* userPolicy.evaluateAccess({
        operation: "mcp_read",
        environmentId: EnvironmentId.make("environment:remote"),
        threadId: scratchThread,
      });
      assert.equal(remoteEval.access.reason, "remote_environment");

      // 4) Non-empty snapshot reservation writes monotonic exposure latch that survives /clear
      //    AND deliveryNonce CAS rejects stale settle after /clear.
      yield* userMemory.writeEntry({
        threadId: scratchThread,
        title: "Use bun for scripts",
        body: "Prefer concise scripts.",
      });
      const pt = ProviderThreadId.make("pt:um-nonce");
      const pi = ProviderInstanceId.make("codex");
      const p1 = yield* userMemory.prepareDeliverySnapshot({
        threadId: scratchThread,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(p1.shouldDeliver);
      const n1 = p1.snapshot!.deliveryNonce;
      assert.isNotNull(n1);

      // /clear resets frozen snapshot, but monotonic memory_thread_exposures still blocks GuestShare!
      yield* userMemory.resetFrozenSnapshotForClear({
        threadId: scratchThread,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, scratchThread));
      const guestErr = yield* pmPolicy.assertSafeForGuestShare(scratchThread).pipe(Effect.flip);
      assert.equal(guestErr.code, "access_denied");

      // Fresh prepare gets n2; stale settle with n1 is rejected (TLC CE-2).
      const p2 = yield* userMemory.prepareDeliverySnapshot({
        threadId: scratchThread,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.notEqual(p2.snapshot!.deliveryNonce, n1);
      const staleOk = yield* userMemory.markFrozenSnapshotDeliveryState({
        threadId: scratchThread,
        appProviderThreadId: pt,
        providerInstanceId: pi,
        deliveryState: "accepted",
        expectedDeliveryNonce: n1,
        onlyIfCurrentStateIn: ["pending"],
      });
      assert.isFalse(staleOk);

      // P0-4: Accepting without a matching non-empty nonce is strictly refused.
      assert.isFalse(
        yield* userMemory.markFrozenSnapshotDeliveryState({
          threadId: scratchThread,
          appProviderThreadId: pt,
          providerInstanceId: pi,
          deliveryState: "accepted",
          onlyIfCurrentStateIn: ["pending"],
        }),
      );

      // P1-2: Pre-warm snapshot (markInFlight: false, deliveryNonce: null) must NOT poison GuestShare.
      const prewarmThread = ThreadId.make("thread:prewarm-um");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${prewarmThread}, ${scratchProject}, 'Prewarm', 'codex', 'auto', 'default',
          NULL, ${now}, ${now}, NULL, NULL, 'codex', '{}'
        )
      `;
      const prewarmed = yield* userMemory.prepareDeliverySnapshot({
        threadId: prewarmThread,
        appProviderThreadId: ProviderThreadId.make("pt:um-prewarm"),
        providerInstanceId: pi,
        markInFlight: false,
      });
      assert.isTrue(prewarmed.shouldDeliver);
      assert.isNull(prewarmed.snapshot!.deliveryNonce);
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, prewarmThread));
      yield* pmPolicy.assertSafeForGuestShare(prewarmThread);

      // P1-07 × P2-12: Pre-warmed UM snapshot stays unexposed after compaction (both active and archived-only).
      assert.isFalse(
        yield* userMemory.markFrozenSnapshotsCompacted({
          threadId: prewarmThread,
          appProviderThreadId: ProviderThreadId.make("pt:um-prewarm"),
          providerInstanceId: pi,
        }),
      );
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, localEnvId, prewarmThread));
      yield* pmPolicy.assertSafeForGuestShare(prewarmThread);

      // P2-12: Accepted archived-only UM footer skips duplicates when active=0, then delivers 1st active entry.
      const umArchivedEnvThread = ThreadId.make("thread:um-archived-footer");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${umArchivedEnvThread}, ${scratchProject}, 'UM Footer', 'codex', 'auto', 'default',
          NULL, ${now}, ${now}, NULL, NULL, 'codex', '{}'
        )
      `;
      const umFooterPt = ProviderThreadId.make("pt:um-footer");
      // Archive all active entries temporarily via budget/supersede? Easier: insert an archived-only row in a clean env or simulate via SQL.
      const isolatedEnv = EnvironmentId.make("env:um-footer-only");
      yield* sql`
        INSERT INTO user_memory_state (environment_id, revision, generation, updated_at)
        VALUES (${isolatedEnv}, 1, 0, ${now})
      `;
      yield* sql`
        INSERT INTO user_memory_entries (
          environment_id, entry_id, status, pinned, title, body, tags_json, source_json,
          source_kind, archive_reason, archived_at, revision, generation, created_at, updated_at
        ) VALUES (
          ${isolatedEnv}, 'ume_footer_arch', 'archived', 0, 'Archived pref', 'Old pref',
          '[]', ${JSON.stringify({ kind: "manual", capturedAt: now })}, 'manual', 'manual',
          ${now}, 1, 0, ${now}, ${now}
        )
      `;
      const umFooterPrewarm = yield* userMemory.prepareDeliverySnapshot({
        environmentId: isolatedEnv,
        threadId: umArchivedEnvThread,
        appProviderThreadId: umFooterPt,
        providerInstanceId: pi,
        markInFlight: false,
      });
      assert.isTrue(umFooterPrewarm.shouldDeliver);
      assert.equal(umFooterPrewarm.snapshot?.entryCount, 0);
      assert.isAbove(umFooterPrewarm.snapshot?.byteLength ?? 0, 0);
      assert.isFalse(
        yield* userMemory.markFrozenSnapshotsCompacted({
          environmentId: isolatedEnv,
          threadId: umArchivedEnvThread,
          appProviderThreadId: umFooterPt,
          providerInstanceId: pi,
        }),
      );
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, isolatedEnv, umArchivedEnvThread));

      const umFooterTurn1 = yield* userMemory.prepareDeliverySnapshot({
        environmentId: isolatedEnv,
        threadId: umArchivedEnvThread,
        appProviderThreadId: umFooterPt,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(umFooterTurn1.shouldDeliver);
      assert.equal(umFooterTurn1.snapshot?.entryCount, 0);
      assert.isTrue(
        yield* userMemory.markFrozenSnapshotDeliveryState({
          environmentId: isolatedEnv,
          threadId: umArchivedEnvThread,
          appProviderThreadId: umFooterPt,
          providerInstanceId: pi,
          deliveryState: "accepted",
          expectedDeliveryNonce: umFooterTurn1.snapshot!.deliveryNonce,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      const umFooterTurn2 = yield* userMemory.prepareDeliverySnapshot({
        environmentId: isolatedEnv,
        threadId: umArchivedEnvThread,
        appProviderThreadId: umFooterPt,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isFalse(umFooterTurn2.shouldDeliver);

      const umFirstActive = yield* userMemory.writeEntry({
        environmentId: isolatedEnv,
        threadId: umArchivedEnvThread,
        title: "First active user preference",
        body: "Must rebuild and deliver after archived-only footer.",
      });
      const umFooterTurn3 = yield* userMemory.prepareDeliverySnapshot({
        environmentId: isolatedEnv,
        threadId: umArchivedEnvThread,
        appProviderThreadId: umFooterPt,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(umFooterTurn3.shouldDeliver);
      assert.equal(umFooterTurn3.snapshot?.entryCount, 1);
      assert.isNull(umFooterTurn3.previousDeliveryState);
      assert.include(umFooterTurn3.snapshot?.renderedContent ?? "", umFirstActive.entry.id);

      // Failed send rollback on rebuilt active snapshot marks it dropped (never accepted) so next turn delivers.
      assert.isTrue(
        yield* userMemory.markFrozenSnapshotDeliveryState({
          environmentId: isolatedEnv,
          threadId: umArchivedEnvThread,
          appProviderThreadId: umFooterPt,
          providerInstanceId: pi,
          deliveryState:
            umFooterTurn3.previousDeliveryState === "pending"
              ? "dropped"
              : (umFooterTurn3.previousDeliveryState ?? "dropped"),
          expectedRevision: umFooterTurn3.snapshot!.revision,
          expectedGeneration: umFooterTurn3.snapshot!.generation,
          expectedDeliveryNonce: umFooterTurn3.snapshot!.deliveryNonce,
          onlyIfCurrentStateIn: ["pending"],
        }),
      );
      const umFooterTurn4Retry = yield* userMemory.prepareDeliverySnapshot({
        environmentId: isolatedEnv,
        threadId: umArchivedEnvThread,
        appProviderThreadId: umFooterPt,
        providerInstanceId: pi,
        markInFlight: true,
      });
      assert.isTrue(umFooterTurn4Retry.shouldDeliver);
      assert.equal(umFooterTurn4Retry.snapshot?.entryCount, 1);

      // P0-7: Single XML-escaped pinned entry exceeding 2,048B pinned budget is rejected both directly AND via dedupe upgrade.
      const xmlPinErr = yield* userMemory
        .writeEntry({
          threadId: scratchThread,
          title: "XML heavy pin",
          body: "<".repeat(520),
          pinned: true,
        })
        .pipe(Effect.flip);
      assert.equal(xmlPinErr.code, "budget_exceeded");

      const xmlUnpinned = yield* userMemory.writeEntry({
        threadId: scratchThread,
        title: "XML heavy pin",
        body: "<".repeat(520),
        pinned: false,
      });
      assert.isFalse(xmlUnpinned.entry.pinned);
      const xmlDedupePinErr = yield* userMemory
        .writeEntry({
          threadId: scratchThread,
          title: "XML heavy pin",
          body: "<".repeat(520),
          pinned: true,
        })
        .pipe(Effect.flip);
      assert.equal(xmlDedupePinErr.code, "budget_exceeded");

      // P1-5: deleteEntryByAgent rejects a completed run inside the SQLite write transaction.
      const completedUmRun = RunId.make("run:um-completed");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
        ) VALUES (
          ${completedUmRun}, ${scratchThread}, 99, 'codex', NULL, 'completed', ${now}, ${now}, 'codex', '{}'
        )
      `;
      const completedUmErr = yield* userMemory
        .deleteEntryByAgent({
          threadId: scratchThread,
          runId: completedUmRun,
          entryId: xmlUnpinned.entry.id,
          reason: "Should fail because run is already completed.",
        })
        .pipe(Effect.flip);
      assert.equal(completedUmErr.code, "access_denied");

      // P1-3: Secret in deleteEntryByAgent reason is hard-rejected.
      const secretReasonErr = yield* userMemory
        .deleteEntryByAgent({
          threadId: scratchThread,
          runId: RunId.make("run:um-secret-reason"),
          entryId: xmlUnpinned.entry.id,
          reason: "Removed token ghp_abcdefghijklmnopqrstuvwxyz123456.",
        })
        .pipe(Effect.flip);
      assert.equal(secretReasonErr.code, "secret_rejected");
    }).pipe(Effect.provide(makeLayer({ scratchProjectIds: new Set(["project:scratch"]) }))),
);

it.effect(
  "gates UserMemory writes/deletes during rollback_pending and archives entries + invalidates snapshots on EventSink rollback",
  () =>
    Effect.gen(function* () {
      const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-user-memory-rollback-test-",
      }).pipe(Layer.provideMerge(layerPlatform));
      const layerPersistence = SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(layerServerConfig),
      );
      const layerSettings = ServerSettings.layerTest({
        projectMemoryMode: "auto",
        userMemoryMode: "auto",
      }).pipe(Layer.provideMerge(layerServerConfig), Layer.provideMerge(layerPersistence));
      const layerManagedFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/tmp/t3-named",
        isScratchProject: () => Effect.succeed(false),
      });
      const layerTest = RuntimeLayer.layerEventSink.pipe(
        Layer.provideMerge(UserMemoryService.layer),
        Layer.provideMerge(UserMemoryAccessPolicy.layer),
        Layer.provideMerge(
          ProjectMemoryAccessPolicy.layer.pipe(Layer.provide(layerManagedFolders)),
        ),
        Layer.provideMerge(layerSettings),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const userMemory = yield* UserMemoryService.UserMemoryService;
        const events = yield* EventSink.EventSinkV2;
        const now = "2026-12-07T00:00:00.000Z";
        const projectId = ProjectId.make("project:um-rollback");
        const threadId = ThreadId.make("thread:um-rollback");
        const runId = RunId.make("run:um-rollback-1");
        const otherRunId = RunId.make("run:um-rollback-other");
        const pt = ProviderThreadId.make("pt:um-rollback");
        const pi = ProviderInstanceId.make("codex");

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
          ) VALUES (
            ${threadId}, ${projectId}, 'UM Rollback Thread', 'codex', 'auto', 'default',
            ${pt}, ${now}, ${now}, NULL, NULL, ${pi}, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
          ) VALUES (
            ${runId}, ${threadId}, 1, 'codex', ${pt}, 'running', ${now}, NULL, ${pi}, '{}'
          )
        `;

        // Seed an independent baseline entry to delete with replacement during runId.
        const priorVictim = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: otherRunId,
          title: "Legacy editor preference",
          body: "Prefer minimal inline comments.",
        });

        // 1) rollback_pending blocks both writeEntry and deleteEntryByAgent; clearing unblocks both.
        yield* UserMemoryService.markUserMemoryRunsRollbackPendingInTx(sql, {
          threadId,
          runIds: [runId],
        });
        const pendingWriteErr = yield* userMemory
          .writeEntry({
            threadId,
            originProjectId: projectId,
            runId,
            title: "Blocked during pending rollback",
            body: "Should reject with revision_conflict.",
          })
          .pipe(Effect.flip);
        assert.equal(pendingWriteErr.code, "revision_conflict");

        // P1-12: Thread-level rollback_pending gate also blocks runId = null writes on the same thread.
        const pendingNullRunErr = yield* userMemory
          .writeEntry({
            threadId,
            originProjectId: projectId,
            runId: null,
            title: "Null runId bypass attempt",
            body: "Must also reject with revision_conflict during pending rollback.",
          })
          .pipe(Effect.flip);
        assert.equal(pendingNullRunErr.code, "revision_conflict");

        const pendingDeleteErr = yield* userMemory
          .deleteEntryByAgent({
            threadId,
            originProjectId: projectId,
            runId,
            entryId: priorVictim.entry.id,
            reason: "Blocked during pending rollback.",
            requireActiveRun: true,
          })
          .pipe(Effect.flip);
        assert.equal(pendingDeleteErr.code, "revision_conflict");

        yield* UserMemoryService.clearUserMemoryRunsRollbackPendingInTx(sql, {
          threadId,
          runIds: [runId],
        });

        // 2) After abort/clear, explicit write (pinned) and delete-with-replacement succeed for runId.
        const explicitPinned = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId,
          title: "Explicit habit from run",
          body: "Respond concisely with diff highlights.",
          pinned: true,
        });
        assert.isTrue(explicitPinned.entry.pinned);

        const deletedWithRepl = yield* userMemory.deleteEntryByAgent({
          threadId,
          originProjectId: projectId,
          runId,
          entryId: priorVictim.entry.id,
          reason: "Replaced during runId.",
          requireActiveRun: true,
          replacement: {
            title: "Replaced editor preference",
            body: "Prefer concise comments only on subtle invariants.",
            pinned: true,
          },
        });
        assert.isNotNull(deletedWithRepl.replacementEntry);

        // Freeze & accept snapshot referencing both run-attributed entries.
        const prep = yield* userMemory.prepareDeliverySnapshot({
          threadId,
          appProviderThreadId: pt,
          providerInstanceId: pi,
          markInFlight: true,
        });
        assert.isTrue(prep.shouldDeliver);
        assert.isTrue(
          yield* userMemory.markFrozenSnapshotDeliveryState({
            threadId,
            appProviderThreadId: pt,
            providerInstanceId: pi,
            deliveryState: "accepted",
            expectedDeliveryNonce: prep.snapshot!.deliveryNonce,
            onlyIfCurrentStateIn: ["pending"],
          }),
        );

        // 3) Commit rollback via EventSink: archives explicit & agent_replace entries, preserves tombstone,
        // clears pinned, invalidates frozen snapshot, and blocks reactivation/reuse of rolled-back run.
        const occurredAt = yield* DateTime.now;
        yield* events.write({
          events: [
            {
              id: EventId.make("um-rb:run-rolled-back"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: pi,
                modelSelection: {
                  instanceId: pi,
                  model: "gpt-5.4",
                },
                providerThreadId: pt,
                userMessageId: MessageId.make("msg:um-rollback-1"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "rolled_back",
                requestedAt: occurredAt,
                startedAt: occurredAt,
                completedAt: occurredAt,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });

        const fetched = yield* userMemory.getEntriesByIds({
          entryIds: [explicitPinned.entry.id, deletedWithRepl.replacementEntry!.id],
          updateRecalledAt: false,
        });
        assert.lengthOf(fetched.entries, 2);
        for (const revertedEntry of fetched.entries) {
          assert.equal(revertedEntry.status, "archived");
          assert.isFalse(revertedEntry.pinned);
          if (revertedEntry.status === "archived") {
            assert.equal(revertedEntry.archiveReason, "rollback_reverted");
          }
        }

        const tombstoneRows = yield* sql<{
          readonly tombstoneId: string;
          readonly deleteRunRevertedAt: string | null;
        }>`
          SELECT
            tombstone_id AS "tombstoneId",
            delete_run_reverted_at AS "deleteRunRevertedAt"
          FROM user_memory_tombstones
          WHERE tombstone_id = ${deletedWithRepl.tombstoneId}
        `;
        assert.lengthOf(tombstoneRows, 1);
        assert.isNotNull(tombstoneRows[0]?.deleteRunRevertedAt);

        const snapRows = yield* sql<{
          readonly deliveryState: string;
          readonly contentInvalidated: number;
          readonly deliveryNonce: string | null;
          readonly renderedContent: string;
        }>`
          SELECT
            delivery_state AS "deliveryState",
            content_invalidated AS "contentInvalidated",
            delivery_nonce AS "deliveryNonce",
            rendered_content AS "renderedContent"
          FROM user_memory_frozen_snapshots
          WHERE thread_id = ${threadId}
            AND app_provider_thread_id = ${pt}
        `;
        assert.lengthOf(snapRows, 1);
        assert.equal(snapRows[0]?.contentInvalidated, 1);
        assert.equal(snapRows[0]?.deliveryState, "redeliverable-after-compaction");
        assert.isNull(snapRows[0]?.deliveryNonce);
        assert.equal(snapRows[0]?.renderedContent, "");

        // Rewriting the same content starts a fresh entry rather than resurrecting the reverted ID.
        const freshRewrite = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: otherRunId,
          title: "Explicit habit from run",
          body: "Respond concisely with diff highlights.",
        });
        assert.isFalse(freshRewrite.deduplicated);
        assert.notEqual(freshRewrite.entry.id, explicitPinned.entry.id);

        // Late writes or deletes attributed to the rolled-back run remain blocked.
        const postRbWriteErr = yield* userMemory
          .writeEntry({
            threadId,
            originProjectId: projectId,
            runId,
            title: "Late write after rollback",
            body: "Should be rejected.",
          })
          .pipe(Effect.flip);
        assert.equal(postRbWriteErr.code, "revision_conflict");

        // Sibling sweep (P2-14): Run A writes U1 -> Run B supersedes U1 with U2 -> rolling back Run B restores U1 and locks U2,
        // while preserving unrelated in-flight session B's delivery_nonce.
        const umRunA = RunId.make("run:um-rb-a");
        const umRunB = RunId.make("run:um-rb-b");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
          ) VALUES
            (${umRunA}, ${threadId}, 2, 'codex', ${pt}, 'running', ${now}, NULL, ${pi}, '{}'),
            (${umRunB}, ${threadId}, 3, 'codex', ${pt}, 'running', ${now}, NULL, ${pi}, '{}')
        `;
        const umUnrelated = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: otherRunId,
          title: "UM unrelated session B entry",
          body: "Frozen before U1/U2 chain.",
        });
        const ptUmUnrelated = ProviderThreadId.make("pt:um-rb-unrelated-b");
        const snapUmUnrelated = yield* userMemory.prepareDeliverySnapshot({
          threadId,
          appProviderThreadId: ptUmUnrelated,
          providerInstanceId: pi,
          markInFlight: true,
        });
        assert.isTrue(snapUmUnrelated.shouldDeliver);
        assert.include(snapUmUnrelated.snapshot!.renderedContent, umUnrelated.entry.id);
        const umUnrelatedNonce = snapUmUnrelated.snapshot!.deliveryNonce;
        assert.isNotNull(umUnrelatedNonce);

        const u1 = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umRunA,
          title: "UM baseline formatting rule",
          body: "Prefer compact bullet lists.",
        });
        const u2 = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umRunB,
          title: "UM superseded formatting rule",
          body: "Prefer full prose paragraphs.",
          supersedesEntryId: u1.entry.id,
        });
        const ptSupSnap = ProviderThreadId.make("pt:um-rb-supersede");
        const snapPreSupRb = yield* userMemory.prepareDeliverySnapshot({
          threadId,
          appProviderThreadId: ptSupSnap,
          providerInstanceId: pi,
        });
        assert.isTrue(snapPreSupRb.shouldDeliver);

        yield* UserMemoryService.revertUserMemoryRolledBackRunsInTx(sql, {
          threadId,
          runIds: [umRunB],
          now: "2026-12-07T00:05:00.000Z",
        });

        assert.isTrue(
          yield* userMemory.markFrozenSnapshotDeliveryState({
            threadId,
            appProviderThreadId: ptUmUnrelated,
            providerInstanceId: pi,
            deliveryState: "accepted",
            expectedDeliveryNonce: umUnrelatedNonce,
            onlyIfCurrentStateIn: ["pending"],
          }),
        );

        const afterSupRb = yield* userMemory.getEntriesByIds({
          entryIds: [u1.entry.id, u2.entry.id],
          updateRecalledAt: false,
        });
        const restoredU1 = afterSupRb.entries.find((e) => e.id === u1.entry.id);
        const lockedU2 = afterSupRb.entries.find((e) => e.id === u2.entry.id);
        assert.equal(restoredU1?.status, "active");
        if (restoredU1?.status === "active") {
          assert.isUndefined(
            (restoredU1 as { readonly supersededByEntryId?: unknown }).supersededByEntryId,
          );
        }
        assert.equal(lockedU2?.status, "archived");
        if (lockedU2?.status === "archived") {
          assert.equal(lockedU2.archiveReason, "rollback_reverted");
        }
        const supSnapAfterRb = yield* sql<{ readonly contentInvalidated: number }>`
          SELECT content_invalidated AS "contentInvalidated"
          FROM user_memory_frozen_snapshots
          WHERE thread_id = ${threadId}
            AND app_provider_thread_id = ${ptSupSnap}
        `;
        assert.equal(supSnapAfterRb[0]?.contentInvalidated, 1);

        // P1-06 × P1-12: Dedupe reuse of A + supersedesEntryId B + pin upgrade A in Run 2 -> rollback Run 2
        // restores B, unpins A, bumps revision/revertedEntryCount, invalidates snapshots, and protects Run 3's explicit pin.
        const umDedupeRun1 = RunId.make("run:um-dedupe-1");
        const umDedupeRun2 = RunId.make("run:um-dedupe-2");
        const umDedupeRun3 = RunId.make("run:um-dedupe-3");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, provider_instance_id, payload_json
          ) VALUES
            (${umDedupeRun1}, ${threadId}, 4, 'codex', ${pt}, 'running', ${now}, NULL, ${pi}, '{}'),
            (${umDedupeRun2}, ${threadId}, 5, 'codex', ${pt}, 'running', ${now}, NULL, ${pi}, '{}'),
            (${umDedupeRun3}, ${threadId}, 6, 'codex', ${pt}, 'running', ${now}, NULL, ${pi}, '{}')
        `;
        const entryA = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun1,
          title: "UM reusable canonical rule",
          body: "Use strict TypeScript checks.",
          pinned: false,
        });
        const entryB = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun1,
          title: "UM obsolete rule B",
          body: "Skip strict checks temporarily.",
          pinned: false,
        });
        const entryA2 = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun1,
          title: "UM shared cross-run pin target",
          body: "Keep deterministic builds.",
          pinned: false,
        });

        const run2DedupePinSup = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun2,
          title: "UM reusable canonical rule",
          body: "Use strict TypeScript checks.",
          pinned: true,
          supersedesEntryId: entryB.entry.id,
        });
        assert.isTrue(run2DedupePinSup.deduplicated);
        assert.equal(run2DedupePinSup.entry.id, entryA.entry.id);
        assert.isTrue(run2DedupePinSup.entry.pinned);

        // Run 2 pins A2; later Run 3 explicitly affirms A2.pinned=true before Run 2 rolls back.
        yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun2,
          title: "UM shared cross-run pin target",
          body: "Keep deterministic builds.",
          pinned: true,
        });
        yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun3,
          title: "UM shared cross-run pin target",
          body: "Keep deterministic builds.",
          pinned: true,
        });

        const ptDedupeSnap = ProviderThreadId.make("pt:um-dedupe-pin-rb");
        const snapPreDedupePinRb = yield* userMemory.prepareDeliverySnapshot({
          threadId,
          appProviderThreadId: ptDedupeSnap,
          providerInstanceId: pi,
          markInFlight: true,
        });
        assert.isTrue(snapPreDedupePinRb.shouldDeliver);

        const dedupeRevertRes = yield* UserMemoryService.revertUserMemoryRolledBackRunsInTx(sql, {
          threadId,
          runIds: [umDedupeRun2],
          now: "2026-12-07T00:08:00.000Z",
        });
        assert.isAbove(dedupeRevertRes.revertedEntryCount, 0);
        assert.equal(dedupeRevertRes.invalidatedSnapshotCount, 1);

        const afterDedupePinRb = yield* userMemory.getEntriesByIds({
          entryIds: [entryA.entry.id, entryB.entry.id, entryA2.entry.id],
          updateRecalledAt: false,
        });
        const aAfter = afterDedupePinRb.entries.find((e) => e.id === entryA.entry.id);
        const bAfter = afterDedupePinRb.entries.find((e) => e.id === entryB.entry.id);
        const a2After = afterDedupePinRb.entries.find((e) => e.id === entryA2.entry.id);
        assert.equal(bAfter?.status, "active");
        assert.equal(aAfter?.status, "active");
        assert.isFalse(aAfter?.pinned);
        assert.equal(a2After?.status, "active");
        assert.isTrue(a2After?.pinned);

        // Subsequent Run 3 explicit pin on A works and survives an idempotent Run 2 rollback call.
        const run3RepinA = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun3,
          title: "UM reusable canonical rule",
          body: "Use strict TypeScript checks.",
          pinned: true,
        });
        assert.isTrue(run3RepinA.entry.pinned);
        yield* UserMemoryService.revertUserMemoryRolledBackRunsInTx(sql, {
          threadId,
          runIds: [umDedupeRun2],
          now: "2026-12-07T00:09:00.000Z",
        });
        const aProtected = yield* userMemory.getEntriesByIds({
          entryIds: [entryA.entry.id],
          updateRecalledAt: false,
        });
        assert.isTrue(aProtected.entries[0]?.pinned);

        // Rolling back ONLY Run 3 after Run 2 + Run 3 both affirmed pin on A2 keeps Run 2's pin intact;
        // rolling back both [Run A, Run B] unpins cleanly.
        const umPinRunA = RunId.make("run:um-pin-claim-a");
        const umPinRunB = RunId.make("run:um-pin-claim-b");
        const claimTarget = yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umDedupeRun1,
          title: "UM multi-run pin claim target",
          body: "Preserve earlier pin when later confirmation rolls back.",
          pinned: false,
        });
        yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umPinRunA,
          title: "UM multi-run pin claim target",
          body: "Preserve earlier pin when later confirmation rolls back.",
          pinned: true,
        });
        yield* userMemory.writeEntry({
          threadId,
          originProjectId: projectId,
          runId: umPinRunB,
          title: "UM multi-run pin claim target",
          body: "Preserve earlier pin when later confirmation rolls back.",
          pinned: true,
        });
        const revertOnlyB = yield* UserMemoryService.revertUserMemoryRolledBackRunsInTx(sql, {
          threadId,
          runIds: [umPinRunB],
          now: "2026-12-07T00:09:30.000Z",
        });
        assert.equal(revertOnlyB.revertedEntryCount, 0);
        const afterOnlyB = yield* userMemory.getEntriesByIds({
          entryIds: [claimTarget.entry.id],
          updateRecalledAt: false,
        });
        assert.isTrue(afterOnlyB.entries[0]?.pinned);

        const revertRemainingA = yield* UserMemoryService.revertUserMemoryRolledBackRunsInTx(sql, {
          threadId,
          runIds: [umPinRunA],
          now: "2026-12-07T00:09:45.000Z",
        });
        assert.equal(revertRemainingA.revertedEntryCount, 1);
        const afterAAlsoReverted = yield* userMemory.getEntriesByIds({
          entryIds: [claimTarget.entry.id],
          updateRecalledAt: false,
        });
        assert.isFalse(afterAAlsoReverted.entries[0]?.pinned);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect(
  "P1-01: executes UserMemory FTS5 search via SCAN user_memory_search_fts without correlated subquery across 1,000+ entries",
  () =>
    Effect.gen(function* () {
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const envId = yield* userMemory.resolveEnvironmentId();

      const plan = yield* sql<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${UserMemoryService.searchEntriesQuery(sql, {
        environmentId: envId,
        statusFilter: "all",
        useFts: true,
        ftsMatch: '"needle"',
        allTerms: ["needle"],
        termsJson: '["needle"]',
        limit: 10,
      })}`;
      const planText = plan.map((row) => `${row.id}:${row.parent}:${row.detail}`).join("\n");
      const ftsIndex = plan.findIndex((row) => row.detail.includes("SCAN user_memory_search_fts"));
      const ftsParentId = plan[ftsIndex]?.parent;
      const docsLookupIndex = plan.findIndex(
        (row) =>
          row.parent === ftsParentId &&
          (row.detail.includes("SEARCH d ") || row.detail.includes("user_memory_search_docs")),
      );
      assert.isAtLeast(ftsIndex, 0, planText);
      assert.isBelow(ftsIndex, docsLookupIndex, planText);

      const byId = new Map(plan.map((row) => [row.id, row]));
      let cursorRow = plan[ftsIndex];
      while (cursorRow !== undefined) {
        assert.notInclude(cursorRow.detail, "CORRELATED", planText);
        cursorRow = cursorRow.parent === 0 ? undefined : byId.get(cursorRow.parent);
      }

      const totalRows = 1_050;
      const now = "2026-12-07T01:00:00.000Z";
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO user_memory_state (environment_id, revision, generation, updated_at)
            VALUES (${envId}, ${totalRows}, 0, ${now})
            ON CONFLICT (environment_id) DO UPDATE SET revision = ${totalRows}, updated_at = ${now}
          `;
          for (let i = 0; i < totalRows; i++) {
            const entryId = `um_bulk_${String(i).padStart(4, "0")}`;
            const isTarget = i === 612;
            const title = isTarget ? "Needle target preference" : `Routine preference ${i}`;
            const body = isTarget
              ? "Unique needle payload for UserMemory FTS scaling verification."
              : `Unrelated filler preference ${i}`;
            yield* sql`
              INSERT INTO user_memory_entries (
                environment_id, entry_id, status, pinned, title, body,
                tags_json, source_json, source_kind, revision, generation,
                created_at, updated_at
              ) VALUES (
                ${envId}, ${entryId}, 'active', 0, ${title}, ${body},
                '[]', ${JSON.stringify({ kind: "manual", capturedAt: now })},
                'manual', ${i + 1}, 0, ${now}, ${now}
              )
            `;
          }
        }),
      );

      const ftsRes = yield* userMemory.searchEntries({ query: "needle" });
      const scanRes = yield* userMemory.searchEntries({ query: "needle", forceTableScan: true });
      assert.isTrue(ftsRes.usedFts);
      assert.equal(ftsRes.totalMatched, 1);
      assert.equal(ftsRes.hits[0]?.id, UserMemoryEntryId.make("um_bulk_0612"));
      assert.deepEqual(
        ftsRes.hits.map((h) => h.id),
        scanRes.hits.map((h) => h.id),
      );
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "P2-06/P1-05/P1-06/P2-02: validates supersedesEntryId targets, enforces confirmPinned, preserves supersede on dedupe with snapshot invalidation, and dedupes replacement inserts",
  () =>
    Effect.gen(function* () {
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:um-supersede-guards");
      const runId = RunId.make("run:um-supersede-guards");
      const pt = ProviderThreadId.make("pt:um-supersede-guards");
      const pi = ProviderInstanceId.make("codex");

      // P2-06: missing or non-active supersedesEntryId must fail without persisting.
      const missingErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "Dangling supersede",
          body: "Should reject missing target.",
          supersedesEntryId: UserMemoryEntryId.make("ume_nonexistent"),
        })
        .pipe(Effect.flip);
      assert.equal(missingErr.code, "not_found");
      const afterMissing = yield* userMemory.searchEntries({ query: "Dangling supersede" });
      assert.equal(afterMissing.totalMatched, 0);

      const baseline = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Baseline preference",
        body: "Initial unpinned preference.",
      });
      const replacement = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Updated preference",
        body: "Supersedes baseline preference.",
        supersedesEntryId: baseline.entry.id,
      });
      assert.equal(replacement.entry.supersedesEntryId, baseline.entry.id);

      const archivedTargetErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "Second supersede of archived",
          body: "Should reject already-archived target.",
          supersedesEntryId: baseline.entry.id,
        })
        .pipe(Effect.flip);
      assert.equal(archivedTargetErr.code, "revision_conflict");
      const afterArchivedTarget = yield* userMemory.searchEntries({
        query: "Second supersede of archived",
      });
      assert.equal(afterArchivedTarget.totalMatched, 0);

      // P1-05: superseding a pinned entry requires confirmPinned=true.
      const pinnedTarget = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Pinned rule",
        body: "Always verify builds before replying.",
        pinned: true,
      });
      const pinErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "Attempted override",
          body: "Should fail without confirmPinned.",
          supersedesEntryId: pinnedTarget.entry.id,
        })
        .pipe(Effect.flip);
      assert.equal(pinErr.code, "pinned_confirmation_required");
      const pinnedStillActive = yield* userMemory.getEntriesByIds({
        entryIds: [pinnedTarget.entry.id],
        updateRecalledAt: false,
      });
      assert.equal(pinnedStillActive.entries[0]?.status, "active");
      assert.isTrue(pinnedStillActive.entries[0]?.pinned);

      const pinnedSuperseded = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Confirmed override",
        body: "Verify builds and run targeted tests.",
        supersedesEntryId: pinnedTarget.entry.id,
        confirmPinned: true,
      });
      const pinnedAfter = yield* userMemory.getEntriesByIds({
        entryIds: [pinnedTarget.entry.id],
        updateRecalledAt: false,
      });
      assert.equal(pinnedAfter.entries[0]?.status, "archived");
      assert.isFalse(pinnedAfter.entries[0]?.pinned);
      if (pinnedAfter.entries[0]?.status === "archived") {
        assert.equal(pinnedAfter.entries[0].archiveReason, "superseded");
        assert.equal(pinnedAfter.entries[0].supersededByEntryId, pinnedSuperseded.entry.id);
      }

      // P1-06: dedupe hit with self-supersede preserves existing active entry (with optional pin upgrade).
      const selfDedupe = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Confirmed override",
        body: "Verify builds and run targeted tests.",
        supersedesEntryId: pinnedSuperseded.entry.id,
        pinned: true,
      });
      assert.isTrue(selfDedupe.deduplicated);
      assert.equal(selfDedupe.entry.id, pinnedSuperseded.entry.id);
      assert.isTrue(selfDedupe.entry.pinned);

      // P1-06: dedupe hit with supersedesEntryId != existing.id validates guards, archives target, bumps revision, and invalidates snapshots.
      const otherPinned = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Old pinned habit",
        body: "Use legacy test runner.",
        pinned: true,
      });
      const existingCanonical = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Canonical test runner",
        body: "Use vp test run.",
        pinned: false,
      });

      const snapBeforeDedupeSup = yield* userMemory.prepareDeliverySnapshot({
        threadId,
        appProviderThreadId: pt,
        providerInstanceId: pi,
      });
      assert.isTrue(snapBeforeDedupeSup.shouldDeliver);
      assert.include(snapBeforeDedupeSup.snapshot!.renderedContent, otherPinned.entry.id);

      const dedupeMissingErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "Canonical test runner",
          body: "Use vp test run.",
          supersedesEntryId: UserMemoryEntryId.make("ume_missing_dedupe"),
        })
        .pipe(Effect.flip);
      assert.equal(dedupeMissingErr.code, "not_found");

      const dedupePinErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "Canonical test runner",
          body: "Use vp test run.",
          supersedesEntryId: otherPinned.entry.id,
        })
        .pipe(Effect.flip);
      assert.equal(dedupePinErr.code, "pinned_confirmation_required");

      // Rollback safety: if pin upgrade exceeds budget on dedupe+supersede, target remains active.
      const xmlExisting = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Large XML body",
        body: "<".repeat(520),
        pinned: false,
      });
      const dedupeBudgetErr = yield* userMemory
        .writeEntry({
          threadId,
          runId,
          title: "Large XML body",
          body: "<".repeat(520),
          pinned: true,
          supersedesEntryId: otherPinned.entry.id,
          confirmPinned: true,
        })
        .pipe(Effect.flip);
      assert.equal(dedupeBudgetErr.code, "budget_exceeded");
      const otherPinnedStillActive = yield* userMemory.getEntriesByIds({
        entryIds: [otherPinned.entry.id],
        updateRecalledAt: false,
      });
      assert.equal(otherPinnedStillActive.entries[0]?.status, "active");
      assert.isTrue(otherPinnedStillActive.entries[0]?.pinned);

      // Confirmed dedupe+supersede archives target, clears pin, upgrades canonical pin, bumps revision, and invalidates snapshot.
      const dedupeSupersedeOk = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Canonical test runner",
        body: "Use vp test run.",
        pinned: true,
        supersedesEntryId: otherPinned.entry.id,
        confirmPinned: true,
      });
      assert.isTrue(dedupeSupersedeOk.deduplicated);
      assert.equal(dedupeSupersedeOk.entry.id, existingCanonical.entry.id);
      assert.isTrue(dedupeSupersedeOk.entry.pinned);
      assert.isAbove(dedupeSupersedeOk.revision, xmlExisting.revision);

      const archivedOther = yield* userMemory.getEntriesByIds({
        entryIds: [otherPinned.entry.id],
        updateRecalledAt: false,
      });
      assert.equal(archivedOther.entries[0]?.status, "archived");
      assert.isFalse(archivedOther.entries[0]?.pinned);
      if (archivedOther.entries[0]?.status === "archived") {
        assert.equal(archivedOther.entries[0].archiveReason, "superseded");
        assert.equal(archivedOther.entries[0].supersededByEntryId, existingCanonical.entry.id);
      }

      const snapRowsAfter = yield* sql<{
        readonly contentInvalidated: number;
        readonly deliveryNonce: string | null;
      }>`
        SELECT content_invalidated AS "contentInvalidated", delivery_nonce AS "deliveryNonce"
        FROM user_memory_frozen_snapshots
        WHERE thread_id = ${threadId} AND app_provider_thread_id = ${pt}
      `;
      assert.equal(snapRowsAfter[0]?.contentInvalidated, 1);
      assert.isNull(snapRowsAfter[0]?.deliveryNonce);

      // P2-02: deleteEntryByAgent replacement reuses matching active entry instead of creating duplicate content_hash.
      const victimForRepl = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Outdated formatter rule",
        body: "Run custom formatter manually.",
      });
      const existingTargetForRepl = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Prefer vp fmt",
        body: "Format with vp fmt.",
        tags: ["tooling", "format"],
        pinned: false,
      });
      // Budget failure on reusing + upgrading existing replacement rolls back delete cleanly.
      const victimForXmlRepl = yield* userMemory.writeEntry({
        threadId,
        runId,
        title: "Victim before XML failure",
        body: "Should remain active after budget rollback.",
      });
      const replBudgetErr = yield* userMemory
        .deleteEntryByAgent({
          threadId,
          runId,
          entryId: victimForXmlRepl.entry.id,
          reason: "Attempt replacement with over-budget XML pin.",
          replacement: {
            title: "Large XML body",
            body: "<".repeat(520),
            pinned: true,
          },
        })
        .pipe(Effect.flip);
      assert.equal(replBudgetErr.code, "budget_exceeded");
      const victimStillThere = yield* userMemory.getEntriesByIds({
        entryIds: [victimForXmlRepl.entry.id],
        updateRecalledAt: false,
      });
      assert.equal(victimStillThere.entries[0]?.status, "active");

      const deletedWithReuse = yield* userMemory.deleteEntryByAgent({
        threadId,
        runId,
        entryId: victimForRepl.entry.id,
        reason: "Replaced with existing canonical vp fmt preference.",
        replacement: {
          title: "  prefer   vp fmt  ",
          body: "Format with vp fmt.",
          tags: ["FORMAT", "tooling"],
          pinned: true,
        },
      });
      assert.isFalse(deletedWithReuse.idempotentReplay);
      assert.equal(deletedWithReuse.replacementEntry?.id, existingTargetForRepl.entry.id);
      assert.isTrue(deletedWithReuse.replacementEntry?.pinned);

      const matchingActiveRows = yield* sql<{ readonly entryId: string }>`
        SELECT entry_id AS "entryId"
        FROM user_memory_entries
        WHERE status = 'active' AND lower(trim(title)) LIKE '%vp fmt%'
      `;
      assert.lengthOf(matchingActiveRows, 1);
      assert.equal(matchingActiveRows[0]?.entryId, existingTargetForRepl.entry.id);

      const tombstoneReplRows = yield* sql<{ readonly replacementEntryId: string | null }>`
        SELECT replacement_entry_id AS "replacementEntryId"
        FROM user_memory_tombstones
        WHERE tombstone_id = ${deletedWithReuse.tombstoneId}
      `;
      assert.equal(tombstoneReplRows[0]?.replacementEntryId, existingTargetForRepl.entry.id);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "enforces per-project userMemoryMode overrides across policy and service operations",
  () => {
    const projectOff = ProjectId.make("project:um-off");
    const projectReadOnly = ProjectId.make("project:um-readonly");
    const projectInherit = ProjectId.make("project:um-inherit");
    const threadOff = ThreadId.make("thread:um-off");
    const threadReadOnly = ThreadId.make("thread:um-readonly");
    const threadInherit = ThreadId.make("thread:um-inherit");
    const threadScratch = ThreadId.make("thread:um-scratch");

    return Effect.gen(function* () {
      const userMemory = yield* UserMemoryService.UserMemoryService;
      const policy = yield* UserMemoryAccessPolicy.UserMemoryAccessPolicy;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-08T12:00:00.000Z";

      for (const [threadId, projectId] of [
        [threadOff, projectOff],
        [threadReadOnly, projectReadOnly],
        [threadInherit, projectInherit],
        [threadScratch, ""],
      ] as const) {
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, provider_instance_id, payload_json
        ) VALUES (
          ${threadId}, ${projectId}, 'Test thread', 'codex', 'full-access', 'default',
          NULL, ${now}, ${now}, NULL, NULL, 'codex', '{}'
        )
      `;
      }

      const seeded = yield* userMemory.writeEntry({
        threadId: threadInherit,
        title: "Use concise Chinese summaries",
        body: "Prefer concise bullet summaries.",
      });

      const offInject = yield* policy.evaluateAccess({
        operation: "snapshot_inject",
        threadId: threadOff,
        route: "internal",
      });
      assert.equal(offInject.access.decision, "blocked");
      assert.equal(offInject.access.reason, "mode_off");
      assert.equal(offInject.mode, "off");

      const offWriteErr = yield* userMemory
        .writeEntry({
          threadId: threadOff,
          title: "Blocked write",
          body: "Should be blocked by project override.",
        })
        .pipe(Effect.flip);
      assert.equal(offWriteErr.code, "mode_disabled");
      assert.equal(offWriteErr.denialReason, "mode_off");

      const offDeleteErr = yield* userMemory
        .deleteEntryByAgent({
          threadId: threadOff,
          entryId: seeded.entry.id,
          reason: "Blocked delete on off project.",
        })
        .pipe(Effect.flip);
      assert.equal(offDeleteErr.code, "mode_disabled");
      assert.equal(offDeleteErr.denialReason, "mode_off");

      const roInject = yield* policy.evaluateAccess({
        operation: "snapshot_inject",
        threadId: threadReadOnly,
        route: "internal",
      });
      assert.equal(roInject.access.decision, "allowed");
      assert.equal(roInject.mode, "read-only");

      const roWrite = yield* policy.evaluateAccess({
        operation: "mcp_write",
        threadId: threadReadOnly,
        route: "mcp",
      });
      assert.equal(roWrite.access.decision, "blocked");
      assert.equal(roWrite.access.reason, "mode_read_only");

      const roWriteErr = yield* userMemory
        .writeEntry({
          threadId: threadReadOnly,
          title: "Blocked read-only write",
          body: "Should be blocked by project read-only override.",
        })
        .pipe(Effect.flip);
      assert.equal(roWriteErr.code, "mode_disabled");
      assert.equal(roWriteErr.denialReason, "mode_read_only");

      const roGet = yield* userMemory.getEntriesByIds({
        threadId: threadReadOnly,
        entryIds: [seeded.entry.id],
      });
      assert.isUndefined(roGet.entries[0]?.lastRecalledAt);

      const inheritWrite = yield* policy.evaluateAccess({
        operation: "mcp_write",
        threadId: threadInherit,
        route: "mcp",
      });
      assert.equal(inheritWrite.access.decision, "allowed");
      assert.equal(inheritWrite.mode, "auto");

      const scratchWrite = yield* policy.evaluateAccess({
        operation: "mcp_write",
        threadId: threadScratch,
        route: "mcp",
      });
      assert.equal(scratchWrite.access.decision, "allowed");
      assert.equal(scratchWrite.mode, "auto");

      const inheritGet = yield* userMemory.getEntriesByIds({
        threadId: threadInherit,
        entryIds: [seeded.entry.id],
      });
      assert.isDefined(inheritGet.entries[0]?.lastRecalledAt);
    }).pipe(
      Effect.provide(
        makeLayer({
          userMemoryMode: "auto",
          projectSettingsOverrides: {
            [projectOff]: { userMemoryMode: "off" },
            [projectReadOnly]: { userMemoryMode: "read-only" },
          },
        }),
      ),
    );
  },
);
