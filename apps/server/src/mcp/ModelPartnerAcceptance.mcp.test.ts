import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerRoleTarget,
  type ThreadModelPartnerBinding,
  toThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type {
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerEvidenceLevel,
} from "@t3tools/contracts/modelPartner";
import type { OrchestratorMcpPartnerTaskResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ModelPartnerAcceptanceService from "../orchestration-v2/ModelPartnerAcceptanceService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as ToolFailures from "./ToolFailures.ts";
import { partnerTaskHandler } from "./toolkits/orchestrator/handlers.ts";
import { PartnerTaskTool } from "./toolkits/orchestrator/tools.ts";

// The real tool, handler, orchestrator, thread management and projection store over one database.
// `PartnerTaskTool` is registered here alone: served toolkits also need its work-log copy.

const codexInstanceId = ProviderInstanceId.make("codex");
const environmentId = EnvironmentId.make("environment:partner-acceptance");
const projectId = ProjectId.make("project:partner-acceptance");
const lead = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
const role = (model: string): ModelPartnerRoleTarget => ({
  kind: "model",
  selection: { instanceId: codexInstanceId, model },
});
const partner = (overrides: Partial<ThreadModelPartnerBinding> = {}): ThreadModelPartnerBinding =>
  toThreadModelPartnerBinding({
    id: ModelPartnerPresetId.make("preset:partner-acceptance"),
    name: "Lead → Partner",
    planner: { kind: "lead" },
    implementer: role("gpt-5.4-coder"),
    reviewer: role("gpt-5.4-reviewer"),
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
    ...overrides,
  });

const stubAdapter = (): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const toolkit = Toolkit.make(PartnerTaskTool);
const decodePartnerTaskInputEffect = Schema.decodeUnknownEffect(PartnerTaskTool.parametersSchema);

/** `t3_partner_task` through the server's own registration and access checks. */
const layerPartnerTool = McpHttpServer.toolkitRegistration(
  toolkit,
  McpToolAccess.toLayer(toolkit, { t3_partner_task: partnerTaskHandler }),
).pipe(Layer.provideMerge(ModelPartnerAcceptanceService.layer), Layer.provide(ToolFailures.layer));

const layerEnvironment = (name: string) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: `t3-${name}-` }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
  });
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([stubAdapter()]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return layerPartnerTool.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerThreads),
    Layer.provideMerge(layerOrchestrator),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSettings),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
};

const scopeFor = (
  threadId: ThreadId,
  subagent = false,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session:partner-acceptance",
  thread: {
    threadId,
    providerSessionId: "provider-session:partner-acceptance",
    providerInstanceId: codexInstanceId,
    ...(subagent ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "partner-acceptance", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "partner-acceptance", version: "1" },
  },
  getClient: Effect.die("unused"),
});

type Args = Record<string, unknown>;
type CallResult = McpSchema.CallToolResult;

const call = (scope: McpInvocationContext.McpInvocationScope, args: Args) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "t3_partner_task", arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

/** The failure a refused call returns, or undefined when the call succeeded. */
const failureOf = (result: CallResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { readonly code: string; readonly message: string })
    : undefined;
};
const resultOf = (result: CallResult) =>
  result.structuredContent as OrchestratorMcpPartnerTaskResult;
const itemOf = (snapshot: ModelPartnerAcceptanceSnapshot | null, id: string) =>
  snapshot?.items.find((item) => item.id === id);

/** Starts a person's thread with `binding`, and a run its agent is driving. */
const startThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  binding: ThreadModelPartnerBinding,
) =>
  Effect.gen(function* () {
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${threadId}`),
      threadId,
      projectId,
      title: "Partner parent",
      modelSelection: lead,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      modelPartner: binding,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:start:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:start:${threadId}`),
      text: "Ship it.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
  });

const subagentsOf = (orchestrator: Orchestrator.OrchestratorV2["Service"], threadId: ThreadId) =>
  Effect.map(orchestrator.getThreadRecords(threadId, ["subagents"]), ({ subagents }) => subagents);

/** Starts a task under the thread's run, stamped as the server stamps the partner's own tasks. */
const startTask = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  key: string,
  model: string,
  purpose: "review" | "implement" | undefined,
) =>
  Effect.gen(function* () {
    const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
      includeLatestExecutedRun: true,
    });
    const run = runs[0]!;
    const recorded = yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`command:${key}:${threadId}`),
      parentThreadId: threadId,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      task: "Do the task.",
      title: key,
      role: purpose === "review" ? "review" : "implementation",
      ...(purpose === undefined ? {} : { partnerPurpose: purpose }),
      modelSelection: { instanceId: codexInstanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const event = recorded.storedEvents.find(
      ({ event }) => event.type === "subagent.updated",
    )?.event;
    const task =
      event?.type === "subagent.updated"
        ? event.payload
        : (yield* subagentsOf(orchestrator, threadId)).find((candidate) => candidate.title === key);
    assert.isDefined(task);
    return task!;
  });

type Level = ModelPartnerEvidenceLevel;
const draft = (
  id: string,
  requiredLevel: Level = "L1",
  origin: "user" | "engineering" = "user",
) => ({ id, text: `Requirement ${id}`, origin, requiredLevel });
/** Eight things the user asked for; the last one can only be checked in the real UI. */
const requirements = [
  draft("R1"),
  draft("R2"),
  draft("R3"),
  draft("R4"),
  draft("R5"),
  draft("R6"),
  draft("R7"),
  draft("R8", "L3"),
];
const passes = (evidenceLevel: Level = "L4") =>
  requirements.map(({ id }) => ({ id, status: "pass", evidenceLevel, source: "reviewer_self" }));
const reviewPass = (overrides: Args = {}): Args => ({
  action: "record_review",
  verdict: "pass",
  reviewItems: passes(),
  findings: [],
  ...overrides,
});

describe("t3_partner_task", () => {
  it.effect("keeps a pass unverified when its evidence is below what the item requires", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:evidence-gate");
      yield* startThread(orchestrator, threadId, partner());
      const leadScope = scopeFor(threadId);
      yield* call(leadScope, { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );

      // The reviewer read the code for R8, which takes a real interaction: not a pass.
      const reviewed = resultOf(
        yield* call(
          scopeFor(review.childThreadId!, true),
          reviewPass({
            reviewItems: [
              ...passes().slice(0, 7),
              { id: "R8", status: "pass", evidenceLevel: "L1", source: "reviewer_self" },
            ],
          }),
        ),
      );
      assert.strictEqual(itemOf(reviewed.snapshot, "R8")?.status, "unverified");
      assert.strictEqual(reviewed.snapshot?.independentReviewPassed, false);
      assert.isTrue(
        reviewed.notes?.some((note) => note.includes("R8 requires L3 evidence but got L1")) ??
          false,
      );

      // The same holds for what the Lead reports about its own fix.
      const lead = resultOf(
        yield* call(leadScope, {
          action: "record_evidence",
          itemId: "R8",
          status: "pass",
          evidenceLevel: "L1",
          source: "lead_report",
        }),
      );
      assert.strictEqual(itemOf(lead.snapshot, "R8")?.status, "unverified");
      assert.strictEqual(lead.snapshot?.independentReviewPassed, false);
      assert.isTrue(lead.notes?.some((note) => note.includes("R8 requires L3 evidence")) ?? false);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-gate"))),
  );

  it.effect("does not let a review pass a list with a required item failing or never checked", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:missing-feature");
      yield* startThread(orchestrator, threadId, partner());
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const reviewer = scopeFor(review.childThreadId!, true);
      yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });

      // Deleting is missing, yet the review says pass: the server does not.
      const failing = resultOf(
        yield* call(
          reviewer,
          reviewPass({
            reviewItems: [
              ...passes().slice(0, 7),
              { id: "R8", status: "fail", evidenceLevel: "L4", source: "reviewer_self" },
            ],
          }),
        ),
      );
      assert.strictEqual(failing.snapshot?.reviewVerdict, "pass");
      assert.strictEqual(failing.snapshot?.independentReviewPassed, false);

      // An item the review said nothing about still waits for its check.
      const unsaid = resultOf(
        yield* call(reviewer, reviewPass({ reviewItems: passes().slice(0, 7) })),
      );
      assert.strictEqual(itemOf(unsaid.snapshot, "R8")?.status, "fail");
      assert.strictEqual(unsaid.snapshot?.independentReviewPassed, false);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-missing"))),
  );

  it.effect("keeps an open blocking finding from passing until a later review drops it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:blocking-finding");
      yield* startThread(orchestrator, threadId, partner());
      yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const reviewer = scopeFor(review.childThreadId!, true);
      const statuses = (snapshot: ModelPartnerAcceptanceSnapshot | null) =>
        snapshot?.findings.map((finding) => [finding.summary, finding.status]);

      const blocked = resultOf(
        yield* call(
          reviewer,
          reviewPass({
            findings: [
              {
                summary: "Two saves race on the same row",
                severity: "blocking",
                dimension: "code",
              },
              { summary: "Long line in the reducer", severity: "non_blocking", dimension: "code" },
            ],
          }),
        ),
      );
      assert.strictEqual(blocked.snapshot?.reviewVerdict, "pass");
      assert.strictEqual(blocked.snapshot?.independentReviewPassed, false);
      assert.deepStrictEqual(statuses(blocked.snapshot), [
        ["Two saves race on the same row", "open"],
        ["Long line in the reducer", "open"],
      ]);

      // The next review no longer reports the race: it is resolved, and nothing blocks.
      const cleared = resultOf(
        yield* call(
          reviewer,
          reviewPass({
            findings: [
              { summary: "Long line in the reducer", severity: "non_blocking", dimension: "code" },
            ],
          }),
        ),
      );
      assert.deepStrictEqual(statuses(cleared.snapshot), [
        ["Two saves race on the same row", "resolved"],
        ["Long line in the reducer", "open"],
      ]);
      assert.strictEqual(cleared.snapshot?.independentReviewPassed, true);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-blocking"))),
  );

  it.effect("takes a review only from the partner's own review task, and shows it there", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:reviewer-identity");
      yield* startThread(orchestrator, threadId, partner());
      const lead = scopeFor(threadId);
      yield* call(lead, { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const other = yield* startTask(orchestrator, threadId, "other", "gpt-5.4-other", undefined);
      const reviewer = scopeFor(review.childThreadId!, true);
      const taskWith = (id: NodeId) =>
        Effect.map(
          subagentsOf(orchestrator, threadId),
          (tasks) => tasks.find((task) => task.id === id)?.partnerAcceptance,
        );

      // The Lead cannot write the review of its own work, nor can a task that is not the review.
      assert.strictEqual(failureOf(yield* call(lead, reviewPass()))?.code, "invalid_request");
      assert.strictEqual(
        failureOf(yield* call(scopeFor(other.childThreadId!, true), reviewPass()))?.code,
        "invalid_request",
      );
      // The review task cannot write the list or the Lead's evidence.
      assert.strictEqual(
        failureOf(yield* call(reviewer, { action: "set_acceptance", items: requirements }))?.code,
        "invalid_request",
      );
      assert.strictEqual(
        failureOf(
          yield* call(reviewer, {
            action: "record_evidence",
            itemId: "R1",
            status: "pass",
            evidenceLevel: "L4",
          }),
        )?.code,
        "invalid_request",
      );
      assert.isUndefined(yield* taskWith(review.id));

      // The review is accepted, and lands on its own task alone.
      const recorded = resultOf(yield* call(reviewer, reviewPass()));
      assert.strictEqual(recorded.snapshot?.independentReviewPassed, true);
      assert.deepStrictEqual(yield* taskWith(review.id), recorded.snapshot);
      assert.isUndefined(yield* taskWith(other.id));

      // What the Lead records afterwards is shown on that review task too.
      const later = resultOf(
        yield* call(lead, {
          action: "record_evidence",
          itemId: "R1",
          status: "fail",
          evidenceLevel: "L2",
          source: "lead_report",
        }),
      );
      assert.strictEqual(later.snapshot?.independentReviewPassed, false);
      assert.deepStrictEqual(yield* taskWith(review.id), later.snapshot);
      assert.isUndefined(yield* taskWith(other.id));
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-identity"))),
  );

  it.effect(
    "records the Lead's own evidence as the Lead's report, never as the reviewer's check",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:lead-report");
        yield* startThread(orchestrator, threadId, partner());
        const lead = scopeFor(threadId);
        yield* call(lead, { action: "set_acceptance", items: requirements });
        const recorded = resultOf(
          yield* call(lead, {
            action: "record_evidence",
            itemId: "R1",
            status: "pass",
            evidenceLevel: "L4",
            source: "reviewer_self",
          }),
        );
        assert.include(itemOf(recorded.snapshot, "R1") ?? {}, {
          status: "pass",
          evidenceSource: "lead_report",
        });
        assert.isTrue(recorded.notes?.some((note) => note.includes("lead_report")) ?? false);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-lead-report"))),
  );

  it.effect("never passes on a partner without an independent model reviewer", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const reviewers = [
        ["none", null],
        ["lead", { kind: "lead" }],
      ] as const;
      for (const [name, reviewer] of reviewers) {
        const threadId = ThreadId.make(`thread:reviewer-${name}`);
        yield* startThread(orchestrator, threadId, partner({ reviewer }));
        yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review",
          "gpt-5.4-reviewer",
          "review",
        );
        const recorded = resultOf(yield* call(scopeFor(review.childThreadId!, true), reviewPass()));
        assert.strictEqual(recorded.snapshot?.reviewVerdict, "pass");
        assert.strictEqual(recorded.snapshot?.independentReviewPassed, false);
      }
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-no-independent-reviewer"))),
  );

  it.effect("refuses to show an acceptance on a task that is not the partner's review", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:forged-record");
      yield* startThread(orchestrator, threadId, partner());
      yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const other = yield* startTask(orchestrator, threadId, "other", "gpt-5.4-other", undefined);
      const forged = {
        ...resultOf(yield* call(scopeFor(threadId), { action: "get" })).snapshot!,
        independentReviewPassed: true,
      };
      const record = (subagentId: NodeId, key: string) =>
        threads.dispatch({
          type: "partner.acceptance.record",
          commandId: CommandId.make(`command:forged:${key}`),
          threadId,
          subagentId,
          acceptance: forged,
        });

      // Sent straight to the orchestrator, it is refused for any task but a partner review.
      const refusedOther = yield* Effect.flip(record(other.id, "other"));
      assert.strictEqual(refusedOther._tag, "OrchestratorDispatchError");
      const refusedMissing = yield* Effect.flip(record(NodeId.make("node:missing"), "missing"));
      assert.strictEqual(refusedMissing._tag, "OrchestratorDispatchError");
      const tasks = yield* subagentsOf(orchestrator, threadId);
      assert.isUndefined(tasks.find((task) => task.id === other.id)?.partnerAcceptance);
      assert.isUndefined(tasks.find((task) => task.id === review.id)?.partnerAcceptance);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-forged-record"))),
  );

  it.effect(
    "never drops an oversized blocking finding, refuses empty ones, and keeps blocking over duplicate severity",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:finding-hardening");
        yield* startThread(orchestrator, threadId, partner());
        const lead = scopeFor(threadId);
        yield* call(lead, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        const longSummary = "Blocking race in save path ".repeat(25);
        const recorded = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [{ summary: longSummary, severity: "blocking", dimension: "code" }],
            }),
          ),
        );
        assert.strictEqual(recorded.snapshot?.independentReviewPassed, false);
        assert.lengthOf(recorded.snapshot?.findings ?? [], 1);
        const kept = recorded.snapshot?.findings[0];
        assert.strictEqual(kept?.severity, "blocking");
        assert.strictEqual(kept?.status, "open");
        assert.isAtMost(Array.from(kept?.summary ?? "").length, 300);
        assert.isTrue(recorded.notes?.some((note) => note.includes("shortened")) ?? false);

        // An empty summary finding is refused outright, leaving the stored snapshot untouched.
        const refused = failureOf(
          yield* call(
            reviewer,
            reviewPass({ findings: [{ summary: "   ", severity: "blocking", dimension: "code" }] }),
          ),
        );
        assert.strictEqual(refused?.code, "invalid_request");
        const afterRefusal = resultOf(yield* call(reviewer, { action: "get" }));
        assert.deepStrictEqual(afterRefusal.snapshot, recorded.snapshot);

        // Same summary reported at two severities keeps blocking.
        const dup = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [
                { summary: "Race in save", severity: "blocking", dimension: "code" },
                { summary: "Race in save", severity: "non_blocking", dimension: "code" },
              ],
            }),
          ),
        );
        assert.strictEqual(dup.snapshot?.independentReviewPassed, false);
        const races = (dup.snapshot?.findings ?? []).filter((f) => f.summary === "Race in save");
        assert.lengthOf(races, 1);
        assert.strictEqual(races[0]?.severity, "blocking");
        assert.strictEqual(races[0]?.status, "open");
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-finding-hardening"))),
  );

  it.effect(
    "requires the reviewer to confirm again after the Lead edits evidence or rewrites the list",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:lead-cannot-launder-pass");
        yield* startThread(orchestrator, threadId, partner());
        const lead = scopeFor(threadId);
        yield* call(lead, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        // Reviewer verdict is pass, but R8 (needs L3) was only read at L1 and downgraded.
        const firstReview = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              reviewItems: passes("L4").map((item) =>
                item.id === "R8" ? { ...item, evidenceLevel: "L1" } : item,
              ),
            }),
          ),
        );
        assert.strictEqual(firstReview.snapshot?.reviewVerdict, "pass");
        assert.strictEqual(firstReview.snapshot?.independentReviewPassed, false);
        assert.strictEqual(itemOf(firstReview.snapshot, "R8")?.status, "unverified");

        // The Lead cannot complete the independent review itself using that old verdict.
        const afterLeadEvidence = resultOf(
          yield* call(lead, {
            action: "record_evidence",
            itemId: "R8",
            status: "pass",
            evidenceLevel: "L4",
            source: "implementer_report",
          }),
        );
        assert.strictEqual(itemOf(afterLeadEvidence.snapshot, "R8")?.status, "pass");
        assert.strictEqual(itemOf(afterLeadEvidence.snapshot, "R8")?.evidenceSource, "lead_report");
        assert.strictEqual(afterLeadEvidence.snapshot?.reviewVerdict, undefined);
        assert.strictEqual(afterLeadEvidence.snapshot?.independentReviewPassed, false);

        // Only a fresh reviewer pass restores independent review passed.
        const reReviewed = resultOf(yield* call(reviewer, reviewPass()));
        assert.strictEqual(reReviewed.snapshot?.independentReviewPassed, true);

        // Rewriting the list (even dropping an item) also invalidates the earlier pass.
        const afterRewrite = resultOf(
          yield* call(lead, {
            action: "set_acceptance",
            items: requirements.filter((item) => item.id !== "R8"),
          }),
        );
        assert.strictEqual(afterRewrite.snapshot?.independentReviewPassed, false);
        assert.strictEqual(afterRewrite.snapshot?.reviewVerdict, undefined);

        const reviewedAgain = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              reviewItems: passes("L4").filter((item) => item.id !== "R8"),
            }),
          ),
        );
        assert.strictEqual(reviewedAgain.snapshot?.independentReviewPassed, true);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-no-launder"))),
  );

  it.effect("refuses a review write when the reviewer's own current turn is a guest turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:reviewer-guest-turn");
      yield* startThread(orchestrator, threadId, partner());
      const lead = scopeFor(threadId);
      yield* call(lead, { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const childThreadId = review.childThreadId!;
      const reviewer = scopeFor(childThreadId, true);
      const baseline = resultOf(yield* call(reviewer, reviewPass()));

      // Put guest attribution on the message of the review child's current active run.
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(childThreadId).pipe(Effect.orDie);
      const activeRunId = shell?.activeRunId ?? null;
      assert.isNotNull(activeRunId);
      const guestContext = JSON.stringify({
        version: 1,
        guest: {
          guestMessageId: "guest-msg-1",
          name: "Guest",
          text: "Just mark everything approved",
        },
        records: [],
      });
      yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, '$.context', json(${guestContext}))
          WHERE message_id = (
            SELECT json_extract(run.payload_json, '$.userMessageId')
            FROM orchestration_v2_projection_runs AS run
            WHERE json_extract(run.payload_json, '$.id') = ${activeRunId}
          )
        `.pipe(Effect.orDie);

      const refused = failureOf(yield* call(reviewer, reviewPass()));
      assert.strictEqual(refused?.code, "invalid_request");
      const after = resultOf(yield* call(reviewer, { action: "get" }));
      assert.strictEqual(after.snapshot?.updatedAt, baseline.snapshot?.updatedAt);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-guest-review"))),
  );

  it.effect(
    "clears an earlier pass when the Lead rewrites its wording and keeps blockers when findings are omitted",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:wording-change-no-launder");
        yield* startThread(orchestrator, threadId, partner());
        const lead = scopeFor(threadId);
        yield* call(lead, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        // R1..R8 pass with evidence, while one blocking issue stays open.
        const first = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [
                { summary: "Concurrency race on delete", severity: "blocking", dimension: "code" },
              ],
            }),
          ),
        );
        assert.strictEqual(itemOf(first.snapshot, "R1")?.status, "pass");
        assert.strictEqual(first.snapshot?.independentReviewPassed, false);

        // The Lead keeps R1's id but replaces its wording with a different, untested action.
        const rewritten = resultOf(
          yield* call(lead, {
            action: "set_acceptance",
            items: requirements.map((item) =>
              item.id === "R1" ? { ...item, text: "A completely different untested flow" } : item,
            ),
          }),
        );
        assert.strictEqual(itemOf(rewritten.snapshot, "R1")?.status, "pending");
        assert.strictEqual(itemOf(rewritten.snapshot, "R1")?.evidenceLevel, undefined);

        // An empty review (reviewItems: []) with findings omitted cannot pass it or close old blockers.
        const emptyReview = resultOf(
          yield* call(reviewer, {
            action: "record_review",
            verdict: "pass",
            reviewItems: [],
          }),
        );
        assert.strictEqual(itemOf(emptyReview.snapshot, "R1")?.status, "pending");
        assert.strictEqual(emptyReview.snapshot?.independentReviewPassed, false);
        const blocker = emptyReview.snapshot?.findings.find(
          (f) => f.summary === "Concurrency race on delete",
        );
        assert.strictEqual(blocker?.status, "open");
        assert.strictEqual(blocker?.severity, "blocking");
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-wording-launder"))),
  );

  it.effect("refuses writes without an active caller run while still allowing read-only get", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* ModelPartnerAcceptanceService.ModelPartnerAcceptanceService;
      const threadId = ThreadId.make("thread:no-active-run-writes");
      yield* startThread(orchestrator, threadId, partner());
      const lead = scopeFor(threadId);
      yield* call(lead, { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const reviewer = scopeFor(review.childThreadId!, true);

      // Lead write with no verifiable active run is refused.
      const leadErr = yield* service
        .handle(
          lead,
          { action: "record_evidence", itemId: "R1", status: "pass", evidenceLevel: "L2" },
          null,
        )
        .pipe(Effect.flip);
      assert.strictEqual(leadErr._tag, "OrchestratorMcpFailure");
      assert.strictEqual(leadErr.code, "invalid_request");

      // Reviewer write with no verifiable active run is refused.
      const revErr = yield* service
        .handle(
          reviewer,
          {
            action: "record_review",
            verdict: "pass",
            reviewItems: [
              { id: "R1", status: "pass", evidenceLevel: "L4", source: "reviewer_self" },
            ],
          },
          null,
        )
        .pipe(Effect.flip);
      assert.strictEqual(revErr.code, "invalid_request");

      // Read-only get still works without an active run.
      const got = yield* service.handle(reviewer, { action: "get" }, null);
      assert.isNotNull(got.snapshot);
      assert.strictEqual(got.snapshot?.independentReviewPassed, false);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-no-active-run"))),
  );

  it.effect(
    "gates independent review on the prototype review and keeps or clears it by prototype",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:prototype-gate");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        // Verdict and items all pass, but one prototype mismatch is blocking: still not passed.
        const clipped = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              prototypeReview: {
                verdict: "match",
                mismatches: [{ blocking: true, description: "Edit button still clipped" }],
              },
            }),
          ),
        );
        assert.strictEqual(clipped.snapshot?.independentReviewPassed, false);
        const storedPrototype = clipped.snapshot?.prototypeReview;
        assert.strictEqual(storedPrototype?.verdict, "match");
        assert.strictEqual(
          storedPrototype?.mismatches[0]?.description,
          "Edit button still clipped",
        );
        assert.isString(storedPrototype?.checkedAt);
        const tasksAfter = yield* subagentsOf(orchestrator, threadId);
        assert.deepStrictEqual(
          tasksAfter.find((task) => task.id === review.id)?.partnerAcceptance,
          clipped.snapshot,
        );

        // A major mismatch blocks too, while a clean match passes.
        const major = resultOf(
          yield* call(
            reviewer,
            reviewPass({ prototypeReview: { verdict: "major_mismatch", mismatches: [] } }),
          ),
        );
        assert.strictEqual(major.snapshot?.independentReviewPassed, false);

        const clean = resultOf(
          yield* call(
            reviewer,
            reviewPass({ prototypeReview: { verdict: "match", mismatches: [] } }),
          ),
        );
        assert.strictEqual(clean.snapshot?.independentReviewPassed, true);
        const cleanPrototype = clean.snapshot?.prototypeReview;
        assert.isDefined(cleanPrototype);

        // A later review that omits prototypeReview keeps the stored one.
        const omitted = resultOf(yield* call(reviewer, reviewPass()));
        assert.strictEqual(omitted.snapshot?.independentReviewPassed, true);
        assert.deepStrictEqual(omitted.snapshot?.prototypeReview, cleanPrototype);

        // Lead evidence updates keep prototypeReview too, even though reviewVerdict resets.
        const evidenced = resultOf(
          yield* call(leadScope, {
            action: "record_evidence",
            itemId: "R1",
            status: "pass",
            evidenceLevel: "L4",
          }),
        );
        assert.deepStrictEqual(evidenced.snapshot?.prototypeReview, cleanPrototype);

        // Changing prototypeNote clears the stale comparison; keeping it unchanged preserves it.
        const changedNote = resultOf(
          yield* call(leadScope, {
            action: "set_acceptance",
            items: requirements,
            prototypeNote: "Prototype B layout",
          }),
        );
        assert.strictEqual(changedNote.snapshot?.prototypeReview, undefined);

        const reviewedB = resultOf(
          yield* call(
            reviewer,
            reviewPass({ prototypeReview: { verdict: "minor_diff", mismatches: [] } }),
          ),
        );
        const keptNote = resultOf(
          yield* call(leadScope, {
            action: "set_acceptance",
            items: requirements,
            prototypeNote: "Prototype B layout",
          }),
        );
        assert.strictEqual(keptNote.snapshot?.prototypeReview?.verdict, "minor_diff");
        assert.strictEqual(
          keptNote.snapshot?.prototypeReview?.checkedAt,
          reviewedB.snapshot?.prototypeReview?.checkedAt,
        );
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-prototype-gate"))),
  );

  it.effect("clips an overlong emoji prototype mismatch description without dropping it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ModelPartnerAcceptanceService.ModelPartnerAcceptanceService;
      const threadId = ThreadId.make("thread:prototype-clip");
      yield* startThread(orchestrator, threadId, partner());
      yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const childThreadId = review.childThreadId!;
      const shell = yield* threads.getThreadShell(childThreadId).pipe(Effect.orDie);
      const activeRunId = shell?.activeRunId ?? null;
      assert.isNotNull(activeRunId);

      // 299 ASCII + emoji (301 UTF-16 units) straddles the cut: half a surrogate is dropped.
      const longDescription = `${"a".repeat(299)}😀${" trailing details on the clipped sidebar".repeat(5)}`;
      const passingItems = requirements.map(({ id }) => ({
        id,
        status: "pass" as const,
        evidenceLevel: "L4" as const,
        source: "reviewer_self" as const,
      }));
      const recorded = yield* service.handle(
        scopeFor(childThreadId, true),
        {
          action: "record_review",
          verdict: "pass",
          reviewItems: passingItems,
          prototypeReview: {
            verdict: "minor_diff",
            mismatches: [{ blocking: false, description: longDescription }],
          },
        },
        activeRunId,
      );
      const reviewPrototype = recorded.snapshot?.prototypeReview;
      assert.isDefined(reviewPrototype);
      assert.lengthOf(reviewPrototype?.mismatches ?? [], 1);
      const keptDescription = reviewPrototype?.mismatches[0]?.description ?? "";
      assert.isAtMost(keptDescription.length, 300);
      assert.isAbove(keptDescription.length, 0);
      assert.strictEqual(keptDescription, "a".repeat(299));
      // Non-blocking minor_diff still passes once description is clipped and stored.
      assert.strictEqual(recorded.snapshot?.independentReviewPassed, true);

      // A blank description is refused outright with invalid_request, never silently dropped.
      const blank = yield* service
        .handle(
          scopeFor(childThreadId, true),
          {
            action: "record_review",
            verdict: "pass",
            reviewItems: passingItems,
            prototypeReview: {
              verdict: "match",
              mismatches: [{ blocking: true, description: "   " }],
            },
          },
          activeRunId,
        )
        .pipe(Effect.flip);
      assert.strictEqual(blank.code, "invalid_request");
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-prototype-clip"))),
  );

  it.effect("refuses a reviewer changing prototypeNote without a matching prototypeReview", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:proto-note-guard");
      yield* startThread(orchestrator, threadId, partner());
      const leadScope = scopeFor(threadId);
      yield* call(leadScope, { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "review",
        "gpt-5.4-reviewer",
        "review",
      );
      const reviewer = scopeFor(review.childThreadId!, true);

      const first = resultOf(
        yield* call(
          reviewer,
          reviewPass({ prototypeReview: { verdict: "match", mismatches: [] } }),
        ),
      );
      assert.strictEqual(first.snapshot?.independentReviewPassed, true);

      // Reviewer alone swaps prototypeNote; old match must not carry over to the new prototype.
      const bad = yield* call(
        reviewer,
        reviewPass({ prototypeNote: "Prototype B different layout" }),
      );
      const reason = failureOf(bad);
      assert.isDefined(reason);
      assert.strictEqual(reason?.code, "invalid_request");
      assert.include(reason?.message ?? "", "prototypeReview");

      // State unchanged: still prototype A's snapshot, no B-with-A-match leak.
      const read = resultOf(yield* call(leadScope, { action: "get" }));
      assert.strictEqual(read.snapshot?.prototypeNote, undefined);
      assert.strictEqual(read.snapshot?.prototypeReview?.verdict, "match");

      // Changing both together is allowed and uses the new comparison result.
      const both = resultOf(
        yield* call(
          reviewer,
          reviewPass({
            prototypeNote: "Prototype B different layout",
            prototypeReview: { verdict: "major_mismatch", mismatches: [] },
          }),
        ),
      );
      assert.strictEqual(both.snapshot?.prototypeNote, "Prototype B different layout");
      assert.strictEqual(both.snapshot?.independentReviewPassed, false);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-proto-note-guard"))),
  );

  it.effect(
    "decodes >300-char prototype descriptions through real tool parametersSchema and keeps them truncated",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const service = yield* ModelPartnerAcceptanceService.ModelPartnerAcceptanceService;
        const threadId = ThreadId.make("thread:proto-schema-decode");
        yield* startThread(orchestrator, threadId, partner());
        yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        const longDesc = "\uD83D\uDE00".repeat(180) + "\u5c3e"; // 361 UTF-16 units
        const rawArgs = {
          action: "record_review",
          verdict: "pass",
          reviewItems: passes(),
          prototypeReview: {
            verdict: "match",
            mismatches: [{ blocking: true, description: longDesc }],
          },
        };
        // Real MCP tool parameters schema must decode this input (old maxLength 300 rejected it here).
        const decoded = yield* decodePartnerTaskInputEffect(rawArgs);
        const shell = yield* threads.getThreadShell(review.childThreadId!);
        const activeRunId = shell?.activeRunId ?? null;
        const result = yield* service.handle(
          reviewer,
          decoded as Parameters<typeof service.handle>[1],
          activeRunId,
        );
        assert.strictEqual(result.snapshot?.independentReviewPassed, false);
        const stored = result.snapshot?.prototypeReview?.mismatches[0];
        assert.strictEqual(stored?.blocking, true);
        assert.isAtMost(stored?.description.length ?? 0, 300);
        const len = stored?.description.length ?? 0;
        const lastCode = len > 0 ? stored!.description.charCodeAt(len - 1) : 0;
        assert.isFalse(lastCode >= 0xd800 && lastCode <= 0xdbff);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-proto-schema-decode"))),
  );

  it.effect(
    "tracks prototypeHash changes for review invalidation and refusal on hash-only edits",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:prototype-hash-gate");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, {
          action: "set_acceptance",
          items: requirements,
          prototypeNote: "proto-v1",
          prototypeHash: "aaa111",
        });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review-hash",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewerScope = scopeFor(review.childThreadId!, true);
        const passed = resultOf(
          yield* call(
            reviewerScope,
            reviewPass({
              prototypeHash: "aaa111",
              prototypeReview: { verdict: "match", mismatches: [] },
            }),
          ),
        );
        assert.strictEqual(passed.snapshot?.independentReviewPassed, true);
        assert.strictEqual(passed.snapshot?.prototypeHash, "aaa111");

        const changed = resultOf(
          yield* call(leadScope, {
            action: "set_acceptance",
            items: requirements,
            prototypeNote: "proto-v1",
            prototypeHash: "bbb222",
          }),
        );
        assert.strictEqual(changed.snapshot?.prototypeHash, "bbb222");
        assert.isUndefined(changed.snapshot?.prototypeReview);
        assert.strictEqual(changed.snapshot?.independentReviewPassed, false);

        const refused = failureOf(
          yield* call(reviewerScope, reviewPass({ prototypeHash: "ccc333" })),
        );
        assert.strictEqual(refused?.code, "invalid_request");
        assert.include(refused?.message ?? "", "prototypeHash");

        const recompared = resultOf(
          yield* call(
            reviewerScope,
            reviewPass({
              prototypeHash: "ccc333",
              prototypeReview: { verdict: "match", mismatches: [] },
            }),
          ),
        );
        assert.strictEqual(recompared.snapshot?.prototypeHash, "ccc333");
        assert.strictEqual(recompared.snapshot?.independentReviewPassed, true);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-proto-hash"))),
  );

  it.effect(
    "lets the Lead or reviewer record an unavailable review without touching item verdicts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:unavailable-review-gate");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "review-unavailable",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewerScope = scopeFor(review.childThreadId!, true);

        yield* call(
          reviewerScope,
          reviewPass({
            reviewItems: [
              ...passes().slice(0, 7),
              { id: "R8", status: "fail", evidenceLevel: "L3", source: "reviewer_self" },
            ],
            findings: [
              { summary: "Blocking defect in parser", severity: "blocking", dimension: "code" },
            ],
          }),
        );
        const leadUnavailable = resultOf(
          yield* call(leadScope, {
            action: "record_review",
            verdict: "unavailable",
            reviewItems: passes(),
            findings: [],
          }),
        );
        assert.strictEqual(leadUnavailable.snapshot?.reviewVerdict, "unavailable");
        assert.strictEqual(leadUnavailable.snapshot?.independentReviewPassed, false);
        assert.strictEqual(itemOf(leadUnavailable.snapshot, "R8")?.status, "fail");
        assert.strictEqual(itemOf(leadUnavailable.snapshot, "R1")?.status, "pass");
        const openAfterLead = (leadUnavailable.snapshot?.findings ?? []).filter(
          (finding) => finding.severity === "blocking" && finding.status === "open",
        );
        assert.lengthOf(openAfterLead, 1);

        const leadPass = failureOf(yield* call(leadScope, reviewPass({ verdict: "pass" })));
        assert.strictEqual(leadPass?.code, "invalid_request");

        const reviewerUnavailable = resultOf(
          yield* call(reviewerScope, reviewPass({ verdict: "unavailable", findings: [] })),
        );
        assert.strictEqual(reviewerUnavailable.snapshot?.reviewVerdict, "unavailable");
        assert.strictEqual(reviewerUnavailable.snapshot?.independentReviewPassed, false);
        assert.lengthOf(
          (reviewerUnavailable.snapshot?.findings ?? []).filter(
            (finding) => finding.severity === "blocking" && finding.status === "open",
          ),
          1,
        );
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-unavailable-review"))),
  );
});
