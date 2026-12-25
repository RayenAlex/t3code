import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerReportUsage,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import {
  OrchestrationV2ProviderTurnJson,
  OrchestrationV2RunJson,
  OrchestrationV2SubagentJson,
  type OrchestrationV2ProviderTurn as ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelPartnerAcceptanceStore from "./ModelPartnerAcceptanceStore.ts";
import * as ModelPartnerReportService from "./ModelPartnerReportService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const ISO = "2026-12-25T08:00:00.000Z";
const EPOCH = DateTime.makeUnsafe(ISO);
const codex = ProviderInstanceId.make("codex");
const codexKind = ProviderDriverKind.make("codex");
const encodeTurn = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2ProviderTurnJson));
const encodeSubagent = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2SubagentJson));
const encodeRun = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2RunJson));

const binding: ThreadModelPartnerBinding = {
  presetId: ModelPartnerPresetId.make("preset:report"),
  name: "Partner",
  planner: { kind: "lead" },
  implementer: { kind: "model", selection: { instanceId: codex, model: "coder" } },
  reviewer: { kind: "model", selection: { instanceId: codex, model: "reviewer" } },
  implementationPolicy: "smart",
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};

const makeRun = (id: string, threadId: ThreadId, ordinal = 1): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId,
  ordinal,
  providerInstanceId: codex,
  modelSelection: { instanceId: codex, model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: NodeId.make(`root:${id}`),
  activeAttemptId: null,
  status: "completed",
  requestedAt: EPOCH,
  startedAt: EPOCH,
  completedAt: EPOCH,
  checkpointId: null,
  contextHandoffId: null,
});

const makeSubagent = (input: {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly runId: string;
  readonly childThreadId: string | null;
}): OrchestrationV2Subagent => ({
  id: NodeId.make(input.id),
  threadId: input.threadId,
  runId: RunId.make(input.runId),
  parentNodeId: NodeId.make(`parent:${input.id}`),
  origin: "app_owned",
  createdBy: "agent",
  driver: codexKind,
  providerInstanceId: codex,
  providerThreadId: null,
  childThreadId: input.childThreadId === null ? null : ThreadId.make(input.childThreadId),
  nativeTaskRef: null,
  partnerPurpose: "implement",
  prompt: "work",
  title: null,
  model: null,
  status: "completed",
  result: null,
  startedAt: EPOCH,
  completedAt: EPOCH,
  updatedAt: EPOCH,
});

type CompleteLedger = Extract<
  NonNullable<ProviderTurn["turnTokenUsage"]>,
  { usageStatus: "complete" }
>;

const ledger = (
  inputTokens: number,
  outputTokens: number,
  extra: { cachedInputTokens?: number; reasoningTokens?: number } = {},
): CompleteLedger => ({
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens,
  outputTokens,
  ...extra,
});

interface AttemptSeed {
  readonly id: string;
  readonly runId: string;
  readonly threadId: ThreadId;
}

interface TurnSeed {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly attemptId: string | null;
  readonly turnTokenUsage?: NonNullable<ProviderTurn["turnTokenUsage"]>;
  readonly tokenUsage?: NonNullable<ProviderTurn["tokenUsage"]>;
}

interface SeedSpec {
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly attempts?: ReadonlyArray<AttemptSeed>;
  readonly turns?: ReadonlyArray<TurnSeed>;
}

const seedProjections = Effect.fn("test.seedProjections")(function* (spec: SeedSpec) {
  const sql = yield* SqlClient.SqlClient;
  for (const run of spec.runs ?? []) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      )
      VALUES (${run.id}, ${run.threadId}, ${run.ordinal}, ${"codex"}, ${run.status}, ${ISO}, ${encodeRun(run)})
    `;
  }
  for (const sub of spec.subagents ?? []) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
        status, updated_at, payload_json
      )
      VALUES (
        ${sub.id}, ${sub.threadId}, ${sub.runId}, ${sub.parentNodeId}, ${"codex"},
        ${sub.childThreadId}, ${sub.origin}, ${sub.status}, ${ISO}, ${encodeSubagent(sub)}
      )
    `;
  }
  for (const attempt of spec.attempts ?? []) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_run_attempts (
        attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json
      )
      VALUES (
        ${attempt.id}, ${attempt.threadId}, ${attempt.runId}, ${1}, ${attempt.id}, ${"codex"},
        ${`pt:${attempt.id}`}, ${"completed"}, ${"{}"}
      )
    `;
  }
  for (const turn of spec.turns ?? []) {
    const attemptId = turn.attemptId === null ? null : RunAttemptId.make(turn.attemptId);
    const payload: ProviderTurn = {
      id: ProviderTurnId.make(`turn:${turn.id}`),
      providerThreadId: ProviderThreadId.make(`pt:${turn.id}`),
      nodeId: NodeId.make(`node:${turn.id}`),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt: EPOCH,
      completedAt: EPOCH,
      ...(turn.tokenUsage === undefined ? {} : { tokenUsage: turn.tokenUsage }),
      ...(turn.turnTokenUsage === undefined ? {} : { turnTokenUsage: turn.turnTokenUsage }),
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns (
        provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
        status, started_at, completed_at, payload_json
      )
      VALUES (
        ${payload.id}, ${turn.threadId}, ${payload.providerThreadId}, ${payload.nodeId},
        ${attemptId}, ${1}, ${"completed"}, ${ISO}, ${ISO}, ${encodeTurn(payload)}
      )
    `;
  }
});

const insertTaskRow = Effect.fn("test.insertTaskRow")(function* (input: {
  readonly partnerTaskId: string;
  readonly threadId: ThreadId;
  readonly anchorRunId: string;
  readonly updatedAt: string;
  readonly state: Record<string, unknown>;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO model_partner_tasks (
      partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
    )
    VALUES (
      ${input.partnerTaskId}, ${input.threadId}, ${input.anchorRunId},
      ${JSON.stringify({ entries: {}, ...input.state })}, ${ISO}, ${input.updatedAt}
    )
  `;
});

const sqlLayer = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(NodeCrypto.layer),
);

const layerForThreads = (threads: ReadonlyMap<ThreadId, boolean>) => {
  const projectionStub = {
    findThread: (threadId: ThreadId) => {
      const hasPartner = threads.get(threadId);
      return Effect.succeed(
        hasPartner === undefined
          ? null
          : ({ id: threadId, modelPartner: hasPartner ? binding : null } as never),
      );
    },
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
  return Layer.mergeAll(
    ModelPartnerReportService.layer.pipe(
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(sqlLayer),
    ),
    sqlLayer,
  );
};

const usage = (
  input: Partial<ModelPartnerReportUsage> &
    Pick<ModelPartnerReportUsage, "totalTokens" | "inputTokens" | "outputTokens">,
): ModelPartnerReportUsage => ({
  cachedInputTokens: null,
  reasoningOutputTokens: null,
  ...input,
});

describe("ModelPartnerReportService", () => {
  it.effect(
    "sums only entries-scoped subagent and lead runs and ignores older tasks or foreign threads",
    () => {
      const threadId = ThreadId.make("thread:report-scope");
      const otherThreadId = ThreadId.make("thread:report-other");
      const child1 = ThreadId.make("thread:report-child-1");
      const child2 = ThreadId.make("thread:report-child-2");
      const excludedChild = ThreadId.make("thread:report-excluded-child");
      const testLayer = layerForThreads(new Map([[threadId, true]]));

      return Effect.gen(function* () {
        yield* seedProjections({
          runs: [
            makeRun("run-lead", threadId, 1),
            makeRun("run-lead-2", threadId, 2),
            makeRun("run-c1", child1, 1),
            makeRun("run-c2", child2, 1),
            makeRun("run-excluded", excludedChild, 1),
            makeRun("run-foreign", otherThreadId, 1),
          ],
          subagents: [
            makeSubagent({ id: "node-owned", threadId, runId: "run-lead", childThreadId: child1 }),
            makeSubagent({
              id: "node-unlisted",
              threadId,
              runId: "run-lead-2",
              childThreadId: child2,
            }),
            makeSubagent({
              id: "node-excluded",
              threadId,
              runId: "run-other-init",
              childThreadId: excludedChild,
            }),
          ],
          attempts: [
            { id: "att-lead", runId: "run-lead", threadId },
            { id: "att-lead-2", runId: "run-lead-2", threadId },
            { id: "att-c1", runId: "run-c1", threadId: child1 },
            { id: "att-c2", runId: "run-c2", threadId: child2 },
            { id: "att-excluded", runId: "run-excluded", threadId: excludedChild },
            { id: "att-foreign", runId: "run-foreign", threadId: otherThreadId },
          ],
          turns: [
            {
              id: "t-lead",
              threadId,
              attemptId: "att-lead",
              turnTokenUsage: ledger(100, 40, { cachedInputTokens: 20, reasoningTokens: 5 }),
            },
            {
              id: "t-c1",
              threadId: child1,
              attemptId: "att-c1",
              turnTokenUsage: ledger(50, 10),
            },
            {
              id: "t-c2-unlisted",
              threadId: child2,
              attemptId: "att-c2",
              turnTokenUsage: ledger(999, 999),
            },
            {
              id: "t-excluded",
              threadId: excludedChild,
              attemptId: "att-excluded",
              turnTokenUsage: ledger(888, 888),
            },
            {
              id: "t-lead2-unlisted",
              threadId,
              attemptId: "att-lead-2",
              turnTokenUsage: ledger(777, 777),
            },
            {
              id: "t-foreign",
              threadId: otherThreadId,
              attemptId: "att-foreign",
              turnTokenUsage: ledger(666, 666),
            },
            {
              id: "t-orphan-attempt",
              threadId: child1,
              attemptId: "att-missing",
              turnTokenUsage: ledger(555, 555),
            },
          ],
        });
        yield* insertTaskRow({
          partnerTaskId: "pt-older",
          threadId,
          anchorRunId: "run-old",
          updatedAt: "2026-12-25T07:00:00.000Z",
          state: {
            entries: { a: { taskId: "node-excluded" } },
            control: { interventions: [{ action: "pause" }] },
          },
        });
        yield* insertTaskRow({
          partnerTaskId: "pt-latest",
          threadId,
          anchorRunId: "run-lead",
          updatedAt: "2026-12-25T08:00:00.000Z",
          state: {
            entries: {
              a: { taskId: "node-owned" },
              b: { taskId: null },
            },
            control: { interventions: [{ action: "pause" }, { action: "resume" }] },
          },
        });
        const service = yield* ModelPartnerReportService.ModelPartnerReportService;
        const result = yield* service.getSummary({ threadId });
        assert.isTrue(result.active);
        assert.strictEqual(result.threadId, threadId);
        assert.strictEqual(result.interventionCount, 2);
        assert.deepEqual(
          result.tokens,
          usage({
            inputTokens: 150,
            outputTokens: 50,
            cachedInputTokens: 20,
            reasoningOutputTokens: 5,
            totalTokens: 200,
          }),
        );
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "reads the explicit anchorRunId row instead of the most recently updated task row",
    () => {
      const threadId = ThreadId.make("thread:report-anchor");
      const childOld = ThreadId.make("thread:report-anchor-child-old");
      const childNew = ThreadId.make("thread:report-anchor-child-new");
      const testLayer = layerForThreads(new Map([[threadId, true]]));

      return Effect.gen(function* () {
        yield* seedProjections({
          runs: [
            makeRun("run-anchor-old", threadId, 1),
            makeRun("run-anchor-new", threadId, 2),
            makeRun("run-child-old", childOld, 1),
            makeRun("run-child-new", childNew, 1),
          ],
          subagents: [
            makeSubagent({
              id: "node-anchor-old",
              threadId,
              runId: "run-anchor-old",
              childThreadId: childOld,
            }),
            makeSubagent({
              id: "node-anchor-new",
              threadId,
              runId: "run-anchor-new",
              childThreadId: childNew,
            }),
          ],
          attempts: [
            { id: "att-child-old", runId: "run-child-old", threadId: childOld },
            { id: "att-child-new", runId: "run-child-new", threadId: childNew },
          ],
          turns: [
            {
              id: "t-child-old",
              threadId: childOld,
              attemptId: "att-child-old",
              turnTokenUsage: ledger(10, 5),
            },
            {
              id: "t-child-new",
              threadId: childNew,
              attemptId: "att-child-new",
              turnTokenUsage: ledger(100, 50),
            },
          ],
        });
        yield* insertTaskRow({
          partnerTaskId: "pt-anchor-old",
          threadId,
          anchorRunId: "run-anchor-old",
          updatedAt: "2026-12-25T07:00:00.000Z",
          state: {
            entries: { a: { taskId: "node-anchor-old" } },
            control: { interventions: [{ action: "pause" }] },
          },
        });
        yield* insertTaskRow({
          partnerTaskId: "pt-anchor-new",
          threadId,
          anchorRunId: "run-anchor-new",
          updatedAt: "2026-12-25T08:00:00.000Z",
          state: {
            entries: { a: { taskId: "node-anchor-new" } },
            control: {
              interventions: Array.from({ length: 5 }, () => ({ action: "pause" })),
            },
          },
        });

        const service = yield* ModelPartnerReportService.ModelPartnerReportService;
        const oldAnchor = yield* service.getSummary({
          threadId,
          anchorRunId: RunId.make("run-anchor-old"),
        });
        assert.strictEqual(oldAnchor.active, true);
        assert.strictEqual(oldAnchor.anchorRunId, "run-anchor-old");
        assert.strictEqual(oldAnchor.interventionCount, 1);
        assert.strictEqual(oldAnchor.tokens.totalTokens, 15);

        const latest = yield* service.getSummary({ threadId });
        assert.strictEqual(latest.anchorRunId, "run-anchor-new");
        assert.strictEqual(latest.interventionCount, 5);
        assert.strictEqual(latest.tokens.totalTokens, 150);

        const missing = yield* service.getSummary({
          threadId,
          anchorRunId: RunId.make("run-missing-anchor"),
        });
        assert.strictEqual(missing.active, false);
        assert.strictEqual(missing.anchorRunId, null);
        assert.strictEqual(missing.interventionCount, 0);
        assert.strictEqual(missing.tokens.totalTokens, null);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "excludes older runs from a reused child thread that predate this task's creation window",
    () => {
      const threadId = ThreadId.make("thread:report-reused-child");
      const childId = ThreadId.make("thread:report-reused-child-1");
      const testLayer = layerForThreads(new Map([[threadId, true]]));
      return Effect.gen(function* () {
        const oldRun = makeRun("run-child-before", childId, 1);
        const oldRequested = DateTime.makeUnsafe("2026-12-25T05:00:00.000Z");
        yield* seedProjections({
          runs: [
            { ...oldRun, requestedAt: oldRequested },
            makeRun("run-child-in-window", childId, 2),
          ],
          subagents: [
            makeSubagent({
              id: "node-reused",
              threadId,
              runId: "run-lead-reuse",
              childThreadId: childId,
            }),
          ],
          attempts: [
            { id: "att-old", runId: "run-child-before", threadId: childId },
            { id: "att-new", runId: "run-child-in-window", threadId: childId },
          ],
          turns: [
            {
              id: "t-old",
              threadId: childId,
              attemptId: "att-old",
              turnTokenUsage: ledger(900, 900),
            },
            {
              id: "t-new",
              threadId: childId,
              attemptId: "att-new",
              turnTokenUsage: ledger(30, 20),
            },
          ],
        });
        // Stamp the old run with the same delegatedTaskId to prove the window still excludes it.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.delegatedTaskId', 'node-reused')
          WHERE run_id = 'run-child-before'
        `;
        yield* insertTaskRow({
          partnerTaskId: "pt-reused",
          threadId,
          anchorRunId: "run-lead-reuse",
          updatedAt: ISO,
          state: { entries: { a: { taskId: "node-reused" } } },
        });

        const service = yield* ModelPartnerReportService.ModelPartnerReportService;
        const summary = yield* service.getSummary({ threadId });
        assert.strictEqual(summary.tokens.totalTokens, 50);
        assert.strictEqual(summary.tokens.inputTokens, 30);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "includes later Lead wake runs of the turn, excludes untagged child runs before the anchor and marks missing child ledgers partial",
    () => {
      const threadId = ThreadId.make("thread:report-wake-coverage");
      const childId = ThreadId.make("thread:report-wake-child");
      const testLayer = layerForThreads(new Map([[threadId, true]]));
      return Effect.gen(function* () {
        const anchorReq = DateTime.makeUnsafe("2026-12-25T08:00:00.000Z");
        const olderUntagged = DateTime.makeUnsafe("2026-12-25T07:59:58.000Z");
        const wakeReq = DateTime.makeUnsafe("2026-12-25T08:05:00.000Z");
        yield* seedProjections({
          runs: [
            { ...makeRun("run-lead-anchor", threadId, 1), requestedAt: anchorReq },
            {
              ...makeRun("run-lead-wake", threadId, 2),
              requestedAt: wakeReq,
              manualContinuationOfRunId: RunId.make("run-lead-anchor"),
            },
            { ...makeRun("run-child-old-untagged", childId, 1), requestedAt: olderUntagged },
            { ...makeRun("run-child-turn", childId, 2), requestedAt: wakeReq },
          ],
          subagents: [
            makeSubagent({
              id: "node-wake-owned",
              threadId,
              runId: "run-lead-anchor",
              childThreadId: childId,
            }),
          ],
          attempts: [
            { id: "att-lead-anchor", runId: "run-lead-anchor", threadId },
            { id: "att-lead-wake", runId: "run-lead-wake", threadId },
            { id: "att-child-old", runId: "run-child-old-untagged", threadId: childId },
            { id: "att-child-turn", runId: "run-child-turn", threadId: childId },
          ],
          turns: [
            {
              id: "t-lead-anchor",
              threadId,
              attemptId: "att-lead-anchor",
              turnTokenUsage: ledger(100, 10),
            },
            {
              id: "t-lead-wake",
              threadId,
              attemptId: "att-lead-wake",
              turnTokenUsage: ledger(40, 10),
            },
            {
              id: "t-child-old-untagged",
              threadId: childId,
              attemptId: "att-child-old",
              turnTokenUsage: ledger(777, 777),
            },
            {
              id: "t-child-turn",
              threadId: childId,
              attemptId: "att-child-turn",
              turnTokenUsage: ledger(20, 10),
            },
          ],
        });
        yield* insertTaskRow({
          partnerTaskId: "pt-wake",
          threadId,
          anchorRunId: "run-lead-anchor",
          updatedAt: ISO,
          state: { entries: { a: { taskId: "node-wake-owned" } } },
        });

        const service = yield* ModelPartnerReportService.ModelPartnerReportService;
        const full = yield* service.getSummary({ threadId });
        assert.strictEqual(full.tokens.totalTokens, 190);
        assert.strictEqual("partial" in full.tokens, false);

        const sql = yield* SqlClient.SqlClient;
        const childTurnRow = yield* sql<{ readonly payloadJson: string }>`
          SELECT payload_json AS "payloadJson" FROM orchestration_v2_projection_provider_turns
          WHERE provider_turn_id = 'turn:t-child-turn'
        `;
        assert.strictEqual(childTurnRow.length, 1);
        yield* sql`
          DELETE FROM orchestration_v2_projection_provider_turns
          WHERE provider_turn_id = 'turn:t-child-turn'
        `;
        const partialRes = yield* service.getSummary({ threadId });
        assert.strictEqual(partialRes.tokens.partial, true);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "marks partial usage on snapshot fallback or incomplete ledger and keeps unseen fields null",
    () => {
      const threadId = ThreadId.make("thread:report-partial");
      const childId = ThreadId.make("thread:report-partial-child");
      const testLayer = layerForThreads(new Map([[threadId, true]]));
      return Effect.gen(function* () {
        yield* seedProjections({
          runs: [makeRun("run-p-lead", threadId, 1), makeRun("run-p-child", childId, 1)],
          subagents: [
            makeSubagent({
              id: "node-partial",
              threadId,
              runId: "run-p-lead",
              childThreadId: childId,
            }),
          ],
          attempts: [
            { id: "att-p-1", runId: "run-p-lead", threadId },
            { id: "att-p-2", runId: "run-p-child", threadId: childId },
          ],
          turns: [
            {
              id: "t-p-1",
              threadId,
              attemptId: "att-p-1",
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "partial",
                hasSubagents: false,
                inputTokens: 30,
                outputTokens: 15,
              },
            },
            {
              id: "t-p-2",
              threadId: childId,
              attemptId: "att-p-2",
              tokenUsage: { usedTokens: 80, inputTokens: 20, outputTokens: 10, updatedAt: ISO },
            },
          ],
        });
        yield* insertTaskRow({
          partnerTaskId: "pt-partial",
          threadId,
          anchorRunId: "run-p-lead",
          updatedAt: ISO,
          state: { entries: { a: { taskId: "node-partial" } } },
        });
        const service = yield* ModelPartnerReportService.ModelPartnerReportService;
        const result = yield* service.getSummary({ threadId });
        assert.strictEqual(result.interventionCount, 0);
        assert.deepEqual(
          result.tokens,
          usage({
            inputTokens: 50,
            outputTokens: 25,
            totalTokens: 125,
            partial: true,
          }),
        );
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "leaves all token fields null with no matching turns and fails unknown threads with thread_not_found",
    () => {
      const threadId = ThreadId.make("thread:report-empty");
      const soloId = ThreadId.make("thread:report-solo");
      const testLayer = layerForThreads(
        new Map<ThreadId, boolean>([
          [threadId, true],
          [soloId, false],
        ]),
      );
      return Effect.gen(function* () {
        const service = yield* ModelPartnerReportService.ModelPartnerReportService;
        const solo = yield* service.getSummary({ threadId: soloId });
        assert.isFalse(solo.active);
        assert.deepEqual(
          solo.tokens,
          usage({ totalTokens: null, inputTokens: null, outputTokens: null }),
        );
        assert.strictEqual(solo.interventionCount, 0);

        yield* insertTaskRow({
          partnerTaskId: "pt-empty",
          threadId,
          anchorRunId: "run-empty",
          updatedAt: ISO,
          state: { entries: {}, control: { interventions: [] } },
        });
        const empty = yield* service.getSummary({ threadId });
        assert.deepEqual(
          empty.tokens,
          usage({ totalTokens: null, inputTokens: null, outputTokens: null }),
        );

        const missing = yield* service
          .getSummary({ threadId: ThreadId.make("thread:report-missing") })
          .pipe(Effect.flip);
        assert.strictEqual(missing._tag, "ModelPartnerControlError");
        if (missing._tag === "ModelPartnerControlError") {
          assert.strictEqual(missing.code, "thread_not_found");
        }
      }).pipe(Effect.provide(testLayer));
    },
  );
});

describe("ModelPartnerAcceptanceStore retention", () => {
  it.effect("keeps only the latest 20 rows per thread after saving 22", () => {
    const threadId = ThreadId.make("thread:acceptance-prune");
    const otherThreadId = ThreadId.make("thread:acceptance-prune-other");
    const storeLayer = ModelPartnerAcceptanceStore.layer.pipe(Layer.provide(sqlLayer));
    const testLayer = Layer.mergeAll(storeLayer, sqlLayer);
    const snapshot = (n: number) => ({
      items: [
        {
          id: "R1",
          text: `Check ${n}`,
          origin: "user" as const,
          requiredLevel: "L1" as const,
          status: "pending" as const,
        },
      ],
      findings: [],
      independentReviewPassed: false,
      updatedAt: ISO,
    });
    return Effect.gen(function* () {
      const store = yield* ModelPartnerAcceptanceStore.ModelPartnerAcceptanceStore;
      for (let n = 1; n <= 22; n += 1) {
        const stamp = `2026-12-25T08:00:${String(n).padStart(2, "0")}.000Z`;
        yield* store.save({
          threadId,
          anchorRunId: RunId.make(`run-prune-${n}`),
          snapshot: snapshot(n),
          reviewSubagentId: null,
          updatedAt: stamp,
        });
      }
      yield* store.save({
        threadId: otherThreadId,
        anchorRunId: RunId.make("run-prune-other"),
        snapshot: snapshot(99),
        reviewSubagentId: null,
        updatedAt: ISO,
      });
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly partnerTaskId: string }>`
        SELECT partner_task_id AS "partnerTaskId" FROM model_partner_acceptance
        WHERE thread_id = ${threadId}
      `;
      assert.strictEqual(rows.length, 20);
      const ids = new Set(rows.map((row) => row.partnerTaskId));
      assert.notInclude(ids, `partner-acceptance:${threadId}:run-prune-1`);
      assert.notInclude(ids, `partner-acceptance:${threadId}:run-prune-2`);
      for (let n = 3; n <= 22; n += 1) {
        assert.include(ids, `partner-acceptance:${threadId}:run-prune-${n}`);
      }
      const otherRows = yield* sql<{ readonly partnerTaskId: string }>`
        SELECT partner_task_id AS "partnerTaskId" FROM model_partner_acceptance
        WHERE thread_id = ${otherThreadId}
      `;
      assert.strictEqual(otherRows.length, 1);
    }).pipe(Effect.provide(testLayer));
  });
});
