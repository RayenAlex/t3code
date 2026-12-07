import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  USER_MEMORY_MAX_ACTIVE_ENTRIES,
  USER_MEMORY_MAX_DELETES_PER_RUN,
  USER_MEMORY_MAX_PINNED_ENTRIES,
  USER_MEMORY_MAX_SNAPSHOT_BYTES,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { hasMemoryExposureInAncestryInTx } from "../memory/MemoryIsolation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectMemoryAccessPolicy from "../projectMemory/ProjectMemoryAccessPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UserMemoryAccessPolicy from "./UserMemoryAccessPolicy.ts";
import * as UserMemoryService from "./UserMemoryService.ts";

const makeLayer = (options?: {
  readonly userMemoryMode?: "off" | "read-only" | "auto";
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
      assert.isFalse(emptyPrep.shouldDeliver);
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, emptyThread));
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
      assert.isTrue(yield* hasMemoryExposureInAncestryInTx(sql, scratchThread));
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
      assert.isFalse(yield* hasMemoryExposureInAncestryInTx(sql, prewarmThread));
      yield* pmPolicy.assertSafeForGuestShare(prewarmThread);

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
