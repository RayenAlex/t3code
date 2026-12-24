import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2ThreadShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { applyToProjection, emptyProjection } from "./ProjectionStore.ts";
import {
  TEST_PROVIDER_INSTANCE_ID,
  makeThread,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const at = (day: number): DateTime.Utc => DateTime.makeUnsafe(`2026-01-0${day}T00:00:00.000Z`);
const createdAt = at(1);

const partner: ThreadModelPartnerBinding = {
  presetId: ModelPartnerPresetId.make("preset-1"),
  name: "Lead → Opus",
  implementer: { kind: "lead" },
  reviewer: {
    kind: "model",
    selection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-4-6" },
  },
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};

// As the orchestrator writes it: the event is later than the activity time it carries.
const partnerUpdate = (
  threadId: ThreadId,
  modelPartner: ThreadModelPartnerBinding | null,
  occurredAt: DateTime.Utc,
): Extract<
  Parameters<typeof applyToProjection>[1],
  { readonly type: "thread.partner-updated" }
> => ({
  id: EventId.make(`event:${threadId}:partner:${occurredAt}`),
  type: "thread.partner-updated",
  threadId,
  providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
  occurredAt,
  payload: { threadId, modelPartner, updatedAt: createdAt },
});

it("a partner change replaces the binding and leaves the activity time alone", () => {
  const threadId = ThreadId.make("partner-projection");
  const projection = emptyProjection(
    threadCreatedEvent("event:partner-projection:created", makeThread(threadId, createdAt)),
  );
  const updated = applyToProjection(projection, partnerUpdate(threadId, partner, at(2)));
  assert.deepEqual(updated.thread.modelPartner, partner);
  assert.strictEqual(updated.thread.updatedAt, createdAt);
  assert.strictEqual(updated.updatedAt, createdAt);

  const unbound = applyToProjection(updated, partnerUpdate(threadId, null, at(3)));
  assert.isNull(unbound.thread.modelPartner);
  assert.strictEqual(unbound.thread.updatedAt, createdAt);
});

it.effect("keeps model_partner_json, the stored thread and the shell row in step", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("partner-sql");
    const soloId = ThreadId.make("partner-sql-solo");
    yield* store.apply(
      threadCreatedEvent(
        "event:partner-sql:created",
        makeThread(threadId, createdAt, { modelPartner: partner }),
      ),
    );
    yield* store.apply(threadCreatedEvent("event:partner-sql:solo", makeThread(soloId, createdAt)));

    const row = (id: ThreadId) =>
      sql<{ readonly model_partner_json: string | null; readonly updated_at: string }>`
            SELECT model_partner_json, updated_at FROM orchestration_v2_projection_threads
            WHERE thread_id = ${id}
          `;
    const shellPartner = Effect.map(
      store.getShellSnapshot(),
      (snapshot: OrchestrationV2ThreadShellSnapshot) =>
        snapshot.threads.find((entry) => entry.id === threadId)?.modelPartner,
    );
    const created = (yield* row(threadId))[0]!;
    assert.deepEqual(JSON.parse(created.model_partner_json!), partner);
    assert.isNull((yield* row(soloId))[0]!.model_partner_json);
    assert.deepEqual(yield* shellPartner, partner);

    yield* store.apply(partnerUpdate(threadId, null, at(2)));

    const unbound = (yield* row(threadId))[0]!;
    assert.isNull(unbound.model_partner_json);
    assert.equal(unbound.updated_at, created.updated_at);
    assert.isNull((yield* store.getThread(threadId)).modelPartner);
    assert.isUndefined(yield* shellPartner);
  }).pipe(Effect.provide(layerTest)),
);
