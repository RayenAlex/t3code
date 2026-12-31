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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ModelPartnerAcceptanceService from "../orchestration-v2/ModelPartnerAcceptanceService.ts";
import * as ModelPartnerTaskService from "../orchestration-v2/ModelPartnerTaskService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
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
  purpose: "review" | "implement" | "implementer_fix" | undefined,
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

  it.effect(
    "keeps an open blocking finding from passing until a later review explicitly resolves it with reproduction",
    () =>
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
                  findingId: "save-race",
                  summary: "Two saves race on the same row",
                  severity: "blocking",
                  dimension: "code",
                  relation: "new",
                },
                {
                  summary: "Long line in the reducer",
                  severity: "non_blocking",
                  dimension: "code",
                },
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

        // Omitting the blocker (either with [] or another item) cannot silently clear it;
        // the legacy non-blocking finding without findingId still closes on explicit list.
        const omitted = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [],
            }),
          ),
        );
        assert.deepStrictEqual(statuses(omitted.snapshot), [
          ["Two saves race on the same row", "open"],
          ["Long line in the reducer", "resolved"],
        ]);
        assert.strictEqual(omitted.snapshot?.independentReviewPassed, false);
        assert.isTrue(omitted.notes?.some((note) => note.includes("save-race")) ?? false);

        // Sending relation "resolved" without reproduction is refused.
        const missingProof = failureOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [
                {
                  findingId: "save-race",
                  summary: "Two saves race on the same row",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(missingProof?.code, "invalid_request");

        // Explicit resolution with reproduction closes the blocker and allows pass.
        const cleared = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [
                {
                  findingId: "save-race",
                  summary: "Two saves race on the same row",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                  reproduction: "Re-ran concurrent save test: serialized cleanly",
                },
              ],
            }),
          ),
        );
        assert.deepStrictEqual(statuses(cleared.snapshot), [
          ["Two saves race on the same row", "resolved"],
          ["Long line in the reducer", "resolved"],
        ]);
        assert.strictEqual(cleared.snapshot?.findings[0]?.stalledRounds, 0);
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

  it.effect(
    "tracks stalledRounds across repair waves, triggers redesignRequired, and blocks late or post-fix overwrites",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:stalled-rounds-gate");
        yield* startThread(orchestrator, threadId, partner());
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
          includeLatestExecutedRun: true,
        });
        const anchorRunId = runs[0]!.id;
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });

        const setTaskStart = (subagentId: NodeId, iso: string) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET started_at = ${iso},
                payload_json = json_set(payload_json, '$.startedAt', ${iso})
            WHERE subagent_id = ${subagentId}
          `.pipe(Effect.orDie);

        const upsertPartnerTaskEntries = (entries: Record<string, unknown>) =>
          sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${`pt:${threadId}`}, ${threadId}, ${anchorRunId},
              ${JSON.stringify({
                partnerTaskId: `pt:${threadId}`,
                threadId,
                anchorRunId,
                implementerFixUsed: Object.keys(entries).length,
                reviewUsed: 1,
                entries,
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
            ON CONFLICT (thread_id, anchor_run_id) DO UPDATE SET
              state_json = excluded.state_json,
              updated_at = excluded.updated_at
          `.pipe(Effect.orDie);

        const review1 = yield* startTask(
          orchestrator,
          threadId,
          "review-1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(review1.id, "2026-12-29T00:01:00.000Z");
        const reviewer1 = scopeFor(review1.childThreadId!, true);

        const first = resultOf(
          yield* call(reviewer1, {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F-RACE",
                summary: "Concurrent save overwrites row",
                severity: "blocking",
                dimension: "code",
                relation: "new",
              },
            ],
          }),
        );
        assert.strictEqual(first.snapshot?.reviewTaskId, review1.id);
        assert.strictEqual(first.snapshot?.findings[0]?.stalledRounds, undefined);
        assert.strictEqual(first.snapshot?.redesignRequired, false);

        // Retrying the same reviewTaskId before any fix keeps stalledRounds unchanged.
        const retry1 = resultOf(
          yield* call(reviewer1, {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F-RACE",
                summary: "Concurrent save overwrites row",
                severity: "blocking",
                dimension: "code",
                relation: "persists",
              },
            ],
          }),
        );
        assert.strictEqual(retry1.snapshot?.findings[0]?.stalledRounds, undefined);

        // A second review task with NO intervening repair wave does not increment stalledRounds.
        const review2 = yield* startTask(
          orchestrator,
          threadId,
          "review-2",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(review2.id, "2026-12-29T00:02:00.000Z");
        const reviewer2 = scopeFor(review2.childThreadId!, true);
        const noFixRound = resultOf(
          yield* call(reviewer2, {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F-RACE",
                summary: "Still racing on save",
                severity: "blocking",
                dimension: "code",
                relation: "persists",
              },
            ],
          }),
        );
        assert.strictEqual(noFixRound.snapshot?.reviewTaskId, review2.id);
        assert.strictEqual(noFixRound.snapshot?.findings[0]?.stalledRounds, undefined);

        // Late report from older review1 is refused.
        const late = failureOf(
          yield* call(reviewer1, {
            action: "record_review",
            verdict: "pass",
            reviewItems: passes(),
            findings: [],
          }),
        );
        assert.strictEqual(late?.code, "invalid_request");

        // Pre-Batch-2 legacy model_partner_tasks entry (no sourceReviewKey) with accepted fix started after review2.
        const fix1 = yield* startTask(
          orchestrator,
          threadId,
          "fix-1",
          "gpt-5.4-coder",
          "implementer_fix",
        );
        yield* setTaskStart(fix1.id, "2026-12-29T00:03:00.000Z");
        yield* upsertPartnerTaskEntries({
          "fix-1": {
            purpose: "implementer_fix",
            state: "accepted",
            taskId: fix1.id,
            commandId: null,
          },
        });

        // Post-fix overwrite of review2 is refused.
        const postFixOverwrite = failureOf(
          yield* call(reviewer2, {
            action: "record_review",
            verdict: "pass",
            reviewItems: passes(),
            findings: [],
          }),
        );
        assert.strictEqual(postFixOverwrite?.code, "invalid_request");

        // review3 rewords the summary under the same findingId -> stalledRounds increments to 1.
        const review3 = yield* startTask(
          orchestrator,
          threadId,
          "review-3",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(review3.id, "2026-12-29T00:04:00.000Z");
        const reviewer3 = scopeFor(review3.childThreadId!, true);
        const afterFix1 = resultOf(
          yield* call(reviewer3, {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F-RACE",
                summary: "Reworded: duplicate write collision",
                severity: "blocking",
                dimension: "code",
                relation: "persists",
              },
            ],
          }),
        );
        assert.strictEqual(afterFix1.snapshot?.findings[0]?.stalledRounds, 1);
        assert.strictEqual(afterFix1.snapshot?.redesignRequired, false);

        // Unavailable review and Lead updates preserve reviewTaskId without changing stalledRounds.
        const unavailable = resultOf(
          yield* call(leadScope, {
            action: "record_review",
            verdict: "unavailable",
            reviewItems: passes(),
          }),
        );
        assert.strictEqual(unavailable.snapshot?.reviewTaskId, review3.id);
        assert.strictEqual(unavailable.snapshot?.findings[0]?.stalledRounds, 1);

        // Batch-2 style sourceReviewKey matching review3 triggers stalledRounds=2 and redesignRequired=true.
        const fix2 = yield* startTask(
          orchestrator,
          threadId,
          "fix-2",
          "gpt-5.4-coder",
          "implementer_fix",
        );
        yield* setTaskStart(fix2.id, "2026-12-29T00:05:00.000Z");
        yield* upsertPartnerTaskEntries({
          "fix-1": {
            purpose: "implementer_fix",
            state: "accepted",
            taskId: fix1.id,
            commandId: null,
          },
          "fix-2": {
            purpose: "implementer_fix",
            state: "accepted",
            taskId: fix2.id,
            commandId: null,
            sourceReviewKey: review3.id,
          },
        });

        const review4 = yield* startTask(
          orchestrator,
          threadId,
          "review-4",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(review4.id, "2026-12-29T00:06:00.000Z");
        const reviewer4 = scopeFor(review4.childThreadId!, true);
        const stalled = resultOf(
          yield* call(
            reviewer4,
            reviewPass({
              findings: [
                {
                  findingId: "F-RACE",
                  summary: "Still colliding after second fix",
                  severity: "blocking",
                  dimension: "code",
                  relation: "persists",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(stalled.snapshot?.findings[0]?.stalledRounds, 2);
        assert.strictEqual(stalled.snapshot?.redesignRequired, true);
        assert.strictEqual(stalled.snapshot?.independentReviewPassed, false);
        assert.isTrue(stalled.notes?.some((note) => note.includes("F-RACE")) ?? false);

        // Explicit resolution with reproduction resets stalledRounds and clears redesignRequired.
        const resolved = resultOf(
          yield* call(
            reviewer4,
            reviewPass({
              findings: [
                {
                  findingId: "F-RACE",
                  summary: "Still colliding after second fix",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                  reproduction: "Verified serialized transaction test passes",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(resolved.snapshot?.findings[0]?.stalledRounds, 0);
        assert.strictEqual(resolved.snapshot?.redesignRequired, false);
        assert.strictEqual(resolved.snapshot?.independentReviewPassed, true);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-stalled-rounds"))),
  );

  it.effect(
    "keeps distinct findingIds with identical summaries separate and migrates legacy snapshot_json on explicit resolution",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:legacy-and-dup-ids");
        yield* startThread(orchestrator, threadId, partner());
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
          includeLatestExecutedRun: true,
        });
        const anchorRunId = runs[0]!.id;

        // Seed a legacy snapshot_json without findingId, reviewTaskId, or redesignRequired.
        const legacySnapshot = {
          items: requirements.map(({ id, text, origin, requiredLevel }) => ({
            id,
            text,
            origin,
            requiredLevel,
            status: "pass",
            evidenceLevel: "L4",
            evidenceSource: "reviewer_self",
          })),
          findings: [
            {
              summary: "Legacy race",
              severity: "blocking",
              dimension: "code",
              status: "open",
            },
          ],
          independentReviewPassed: false,
          reviewVerdict: "changes_needed",
          updatedAt: "2026-12-28T00:00:00.000Z",
        };
        yield* sql`
          INSERT INTO model_partner_acceptance (
            acceptance_id, thread_id, anchor_run_id, partner_task_id, review_subagent_id,
            snapshot_json, created_at, updated_at
          )
          VALUES (
            ${`${threadId}:${anchorRunId}`}, ${threadId}, ${anchorRunId},
            ${`partner-acceptance:${threadId}:${anchorRunId}`}, NULL,
            ${JSON.stringify(legacySnapshot)},
            '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z'
          )
        `.pipe(Effect.orDie);

        const review = yield* startTask(
          orchestrator,
          threadId,
          "review-legacy",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        // Legacy snapshot decodes cleanly, migrates on explicit resolve with reproduction,
        // and keeps two distinct findingIds with identical summaries separate.
        const migrated = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [
                {
                  findingId: "LEGACY-1",
                  summary: "Legacy race",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                  reproduction: "Legacy race test now green",
                },
                {
                  findingId: "DUP-1",
                  summary: "Same text",
                  severity: "blocking",
                  dimension: "code",
                  relation: "new",
                },
                {
                  findingId: "DUP-2",
                  summary: "Same text",
                  severity: "blocking",
                  dimension: "code",
                  relation: "new",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(migrated.snapshot?.findings[0]?.findingId, "LEGACY-1");
        assert.strictEqual(migrated.snapshot?.findings[0]?.status, "resolved");
        const dups = (migrated.snapshot?.findings ?? []).filter((f) => f.summary === "Same text");
        assert.lengthOf(dups, 2);

        // Subsequent ID-less report matching both DUP-1 and DUP-2 is refused as ambiguous.
        const ambiguous = failureOf(
          yield* call(
            reviewer,
            reviewPass({
              findings: [{ summary: "Same text", severity: "blocking", dimension: "code" }],
            }),
          ),
        );
        assert.strictEqual(ambiguous?.code, "invalid_request");
        assert.strictEqual(migrated.snapshot?.independentReviewPassed, false);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-legacy-and-dups"))),
  );

  it.effect(
    "runs full E2E wave cycle: Batch1-3 -> R0 -> W1(3 owners) -> R1 -> W2 -> R2 -> redesignRequired",
    () => {
      const layerFullEnvironment = () => {
        const layerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-partner-e2e-wave-",
        }).pipe(Layer.provide(NodeServices.layer));
        const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        });
        const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([stubAdapter()]);
        const layerStores = Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
        ).pipe(Layer.provideMerge(layerDatabase));
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "partner-e2e-wave" },
          layerAdapters,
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
        const layerEnvironmentId = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("Not read in this test."),
        });
        const layerPeers = PeerMcpClient.layer.pipe(
          Layer.provideMerge(PeerLinks.layer),
          Layer.provide(FetchHttpClient.layer),
        );
        const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
          Layer.provideMerge(layerPeers),
          Layer.provideMerge(layerEnvironmentId),
          Layer.provideMerge(layerThreads),
          Layer.provideMerge(layerAdapters),
          Layer.provide(FetchHttpClient.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerProviderRegistry = ProviderRegistryMock.layer([
          {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [lead.model, "gpt-5.4-coder", "gpt-5.4-reviewer"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
          },
        ]);
        const layerPartnerTasks = ModelPartnerTaskService.layer.pipe(
          Layer.provideMerge(layerStores),
          Layer.provide(NodeCrypto.layerSecureRandom),
        );
        const layerMcp = OrchestratorMcpService.layer.pipe(
          Layer.provide(layerProviderRegistry),
          Layer.provide(layerAdapters),
          Layer.provideMerge(layerPartnerTasks),
          Layer.provideMerge(layerSupport),
        );
        return layerPartnerTool.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(layerMcp),
          Layer.provideMerge(layerThreads),
          Layer.provideMerge(layerOrchestrator),
          Layer.provideMerge(layerStores),
          Layer.provideMerge(layerSettings),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.fresh,
        );
      };

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:e2e-wave-redesign");
        yield* startThread(
          orchestrator,
          threadId,
          partner({
            maxFixRounds: 2,
            policy: { maxReviewRounds: 4, maxStalledRounds: 2 },
          }),
        );
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });

        const delegateImpl = (clientRequestId: string) =>
          mcp.delegateTask(leadScope, {
            mode: "async",
            task: `Work ${clientRequestId}`,
            role: "implementation",
            target: { model: "gpt-5.4-coder" },
            clientRequestId,
          });
        const delegateReview = (clientRequestId: string) =>
          mcp.delegateTask(leadScope, {
            mode: "async",
            task: `Review ${clientRequestId}`,
            role: "review",
            target: { model: "gpt-5.4-reviewer" },
            clientRequestId,
          });
        const taskRow = Effect.gen(function* () {
          const rows = yield* sql<{ readonly stateJson: string }>`
            SELECT state_json AS "stateJson" FROM model_partner_tasks WHERE thread_id = ${threadId}
          `.pipe(Effect.orDie);
          return JSON.parse(rows[0]!.stateJson) as {
            readonly implementerFixUsed: number;
            readonly reviewUsed: number;
            readonly entries: Readonly<Record<string, { readonly sourceReviewKey?: string }>>;
          };
        });
        const childOf = (taskId: NodeId) =>
          Effect.map(
            subagentsOf(orchestrator, threadId),
            (tasks) => tasks.find((task) => task.id === taskId)?.childThreadId,
          );
        const setTaskStart = (subagentId: NodeId, iso: string) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET started_at = ${iso},
                payload_json = json_set(payload_json, '$.startedAt', ${iso})
            WHERE subagent_id = ${subagentId}
          `.pipe(Effect.orDie);
        const settleReview = (subagentId: NodeId) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET status = 'completed',
                payload_json = json_set(payload_json, '$.status', 'completed', '$.result', 'reviewed')
            WHERE subagent_id = ${subagentId}
          `.pipe(Effect.orDie);

        // Batch 1 -> Batch 2 -> Batch 3 (pre-review: implement, used=0).
        yield* delegateImpl("batch-1");
        yield* delegateImpl("batch-2");
        yield* delegateImpl("batch-3");
        assert.strictEqual((yield* taskRow).implementerFixUsed, 0);

        // R0 records blocking F1 (reviewUsed=1).
        const r0 = yield* delegateReview("review-0");
        yield* setTaskStart(r0.taskId!, "2026-12-29T00:01:00.000Z");
        const r0Snap = resultOf(
          yield* call(scopeFor((yield* childOf(r0.taskId!))!, true), {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F1",
                summary: "Blocking defect persists",
                severity: "blocking",
                dimension: "code",
                relation: "new",
              },
            ],
          }),
        );
        assert.strictEqual(r0Snap.snapshot?.reviewTaskId, r0.taskId);
        assert.strictEqual((yield* taskRow).reviewUsed, 1);
        yield* settleReview(r0.taskId!);

        // W1: 3 distinct owners charged as 1 wave; 4th owner refused.
        yield* delegateImpl("w1-owner-1");
        yield* delegateImpl("w1-owner-2");
        yield* delegateImpl("w1-owner-3");
        assert.strictEqual((yield* taskRow).implementerFixUsed, 1);
        const fourth = yield* delegateImpl("w1-owner-4").pipe(Effect.flip);
        assert.strictEqual(fourth.code, "partner_budget_exhausted");

        // R1: F1 persists -> stalledRounds=1 (reviewUsed=2).
        const r1 = yield* delegateReview("review-1");
        yield* setTaskStart(r1.taskId!, "2026-12-29T00:02:00.000Z");
        const r1Snap = resultOf(
          yield* call(scopeFor((yield* childOf(r1.taskId!))!, true), {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F1",
                summary: "Blocking defect persists",
                severity: "blocking",
                dimension: "code",
                relation: "persists",
              },
            ],
          }),
        );
        assert.strictEqual(r1Snap.snapshot?.findings[0]?.stalledRounds, 1);
        assert.strictEqual(r1Snap.snapshot?.redesignRequired, false);
        assert.strictEqual((yield* taskRow).reviewUsed, 2);
        yield* settleReview(r1.taskId!);

        // W2: opens on R1 (implementerFixUsed=2).
        yield* delegateImpl("w2-owner-1");
        assert.strictEqual((yield* taskRow).implementerFixUsed, 2);

        // R2: F1 persists again -> stalledRounds=2, redesignRequired=true (reviewUsed=3).
        const r2 = yield* delegateReview("review-2");
        yield* setTaskStart(r2.taskId!, "2026-12-29T00:03:00.000Z");
        const r2Snap = resultOf(
          yield* call(scopeFor((yield* childOf(r2.taskId!))!, true), {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F1",
                summary: "Blocking defect persists",
                severity: "blocking",
                dimension: "code",
                relation: "persists",
              },
            ],
          }),
        );
        assert.strictEqual(r2Snap.snapshot?.findings[0]?.stalledRounds, 2);
        assert.strictEqual(r2Snap.snapshot?.redesignRequired, true);
        assert.strictEqual(r2Snap.snapshot?.independentReviewPassed, false);
        assert.strictEqual((yield* taskRow).reviewUsed, 3);
      }).pipe(Effect.provide(layerFullEnvironment()));
    },
  );

  it.effect(
    "refuses late reviews that share the exact same startedAt millisecond using entries, run ordinal, and subagent order",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const sameIso = "2026-12-29T00:01:00.000Z";

        const setupThread = (threadId: ThreadId) =>
          Effect.gen(function* () {
            yield* startThread(orchestrator, threadId, partner());
            const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
              includeLatestExecutedRun: true,
            });
            yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
            return runs[0]!.id;
          });
        const setTaskStart = (subagentId: NodeId, iso: string) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET started_at = ${iso},
                payload_json = json_set(payload_json, '$.startedAt', ${iso})
            WHERE subagent_id = ${subagentId}
          `.pipe(Effect.orDie);
        const setTaskRun = (subagentId: NodeId, runId: string) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET run_id = ${runId},
                payload_json = json_set(payload_json, '$.runId', ${runId})
            WHERE subagent_id = ${subagentId}
          `.pipe(Effect.orDie);
        const blockerReview = {
          action: "record_review",
          verdict: "changes_needed",
          reviewItems: passes(),
          findings: [
            {
              findingId: "F-TIE",
              summary: "Newer review blocker",
              severity: "blocking",
              dimension: "code",
              relation: "new",
            },
          ],
        };

        // 1. Tie broken by model_partner_tasks.entries order (even if subagent timestamps match).
        const entriesThread = ThreadId.make("thread:review-tie-entries");
        const entriesAnchor = yield* setupThread(entriesThread);
        const r0Entries = yield* startTask(
          orchestrator,
          entriesThread,
          "tie-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const r1Entries = yield* startTask(
          orchestrator,
          entriesThread,
          "tie-r1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(r0Entries.id, sameIso);
        yield* setTaskStart(r1Entries.id, sameIso);
        yield* sql`
          INSERT INTO model_partner_tasks (
            partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
          )
          VALUES (
            ${`pt:${entriesThread}`}, ${entriesThread}, ${entriesAnchor},
            ${JSON.stringify({
              partnerTaskId: `pt:${entriesThread}`,
              threadId: entriesThread,
              anchorRunId: entriesAnchor,
              implementerFixUsed: 0,
              reviewUsed: 2,
              entries: {
                first: {
                  purpose: "review",
                  state: "accepted",
                  taskId: r0Entries.id,
                  commandId: null,
                },
                second: {
                  purpose: "review",
                  state: "accepted",
                  taskId: r1Entries.id,
                  commandId: null,
                },
              },
            })},
            ${sameIso}, ${sameIso}
          )
        `.pipe(Effect.orDie);
        const r1EntriesSnap = resultOf(
          yield* call(scopeFor(r1Entries.childThreadId!, true), blockerReview),
        );
        assert.strictEqual(r1EntriesSnap.snapshot?.reviewTaskId, r1Entries.id);
        const lateEntries = failureOf(
          yield* call(scopeFor(r0Entries.childThreadId!, true), reviewPass({ findings: [] })),
        );
        assert.strictEqual(lateEntries?.code, "invalid_request");
        const afterEntries = resultOf(yield* call(scopeFor(entriesThread), { action: "get" }));
        assert.strictEqual(afterEntries.snapshot?.reviewTaskId, r1Entries.id);
        assert.strictEqual(afterEntries.snapshot?.independentReviewPassed, false);

        // 2. Fallback to run.ordinal when entries has no review ordering.
        const ordinalThread = ThreadId.make("thread:review-tie-ordinal");
        const ordinalAnchor = yield* setupThread(ordinalThread);
        const r0Ordinal = yield* startTask(
          orchestrator,
          ordinalThread,
          "ord-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const r1Ordinal = yield* startTask(
          orchestrator,
          ordinalThread,
          "ord-r1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(r0Ordinal.id, sameIso);
        yield* setTaskStart(r1Ordinal.id, sameIso);
        const secondRunId = `run:tie-second:${ordinalThread}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            thread_id, run_id, ordinal, provider, status, requested_at, payload_json
          )
          SELECT
            thread_id,
            ${secondRunId},
            ordinal + 1,
            provider,
            status,
            requested_at,
            json_set(payload_json, '$.id', ${secondRunId}, '$.ordinal', ordinal + 1, '$.usageLimitContinuationOfRunId', ${ordinalAnchor})
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${ordinalThread} AND run_id = ${ordinalAnchor}
        `.pipe(Effect.orDie);
        yield* setTaskRun(r1Ordinal.id, secondRunId);
        yield* call(scopeFor(r1Ordinal.childThreadId!, true), blockerReview);
        const lateOrdinal = failureOf(
          yield* call(scopeFor(r0Ordinal.childThreadId!, true), reviewPass({ findings: [] })),
        );
        assert.strictEqual(lateOrdinal?.code, "invalid_request");

        // 3. Fallback to SQLite rowid when entries are empty, runs match, and IDs sort backwards.
        const renameSubagentId = (oldId: NodeId, newId: string) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET subagent_id = ${newId},
                payload_json = json_set(payload_json, '$.id', ${newId})
            WHERE subagent_id = ${oldId}
          `.pipe(Effect.orDie);
        const indexThread = ThreadId.make("thread:review-tie-index");
        yield* setupThread(indexThread);
        const r0Index = yield* startTask(
          orchestrator,
          indexThread,
          "idx-z0",
          "gpt-5.4-reviewer",
          "review",
        );
        const r1Index = yield* startTask(
          orchestrator,
          indexThread,
          "idx-a1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* renameSubagentId(r0Index.id, "idx-z0");
        yield* renameSubagentId(r1Index.id, "idx-a1");
        yield* setTaskStart(NodeId.make("idx-z0"), sameIso);
        yield* setTaskStart(NodeId.make("idx-a1"), sameIso);
        const orderedByProjection = (yield* subagentsOf(orchestrator, indexThread)).map(
          (task) => task.id,
        );
        assert.deepStrictEqual(orderedByProjection, ["idx-a1", "idx-z0"]);
        yield* call(scopeFor(r1Index.childThreadId!, true), blockerReview);
        const lateIndex = failureOf(
          yield* call(
            scopeFor(r0Index.childThreadId!, true),
            reviewPass({
              findings: [
                {
                  findingId: "F-TIE",
                  summary: "Newer review blocker",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                  reproduction: "Claimed resolved by older review",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(lateIndex?.code, "invalid_request");
        const afterIndex = resultOf(yield* call(scopeFor(indexThread), { action: "get" }));
        assert.strictEqual(afterIndex.snapshot?.reviewTaskId, "idx-a1");
        assert.strictEqual(afterIndex.snapshot?.independentReviewPassed, false);
        assert.strictEqual(afterIndex.snapshot?.findings[0]?.status, "open");

        // Forward direction: older idx-z0 records first, then newer idx-a1 is allowed to resolve.
        const forwardThread = ThreadId.make("thread:review-tie-index-forward");
        yield* setupThread(forwardThread);
        const r0Fwd = yield* startTask(
          orchestrator,
          forwardThread,
          "fwd-z0",
          "gpt-5.4-reviewer",
          "review",
        );
        const r1Fwd = yield* startTask(
          orchestrator,
          forwardThread,
          "fwd-a1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* renameSubagentId(r0Fwd.id, "fwd-z0");
        yield* renameSubagentId(r1Fwd.id, "fwd-a1");
        yield* setTaskStart(NodeId.make("fwd-z0"), sameIso);
        yield* setTaskStart(NodeId.make("fwd-a1"), sameIso);
        yield* call(scopeFor(r0Fwd.childThreadId!, true), blockerReview);
        const fwdPass = resultOf(
          yield* call(
            scopeFor(r1Fwd.childThreadId!, true),
            reviewPass({
              findings: [
                {
                  findingId: "F-TIE",
                  summary: "Newer review blocker",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                  reproduction: "Verified resolved by newer review",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(fwdPass.snapshot?.reviewTaskId, "fwd-a1");
        assert.strictEqual(fwdPass.snapshot?.independentReviewPassed, true);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-review-tie"))),
  );

  it.effect(
    "serializes record_review against reserve inside one SQLite write transaction so a fix cannot slip between guard and save",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        let txCount = 0;
        let pauseNextTaskRead = false;
        const pausedAfterFixCheck = yield* Deferred.make<void>();
        const releaseR0 = yield* Deferred.make<void>();
        const w1Done = yield* Deferred.make<void>();

        const wrapSqlForAcceptance = (base: SqlClient.SqlClient): SqlClient.SqlClient =>
          new Proxy(base, {
            get(target, prop, receiver) {
              if (prop === "withTransaction") {
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  target.withTransaction(
                    Effect.suspend(() => {
                      txCount += 1;
                      return effect;
                    }),
                  );
              }
              return Reflect.get(target, prop, receiver);
            },
            apply(target, thisArg, argArray) {
              const strings = argArray[0];
              const text = Array.isArray(strings) ? strings.join("?") : "";
              const result = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
                ReadonlyArray<unknown>,
                SqlError.SqlError
              >;
              if (text.includes("SELECT state_json")) {
                return Effect.flatMap(result, (rows) =>
                  Effect.gen(function* () {
                    if (pauseNextTaskRead) {
                      pauseNextTaskRead = false;
                      events.push("r0:after-fix-check");
                      yield* Deferred.succeed(pausedAfterFixCheck, undefined);
                      yield* Deferred.await(releaseR0);
                    }
                    return rows;
                  }),
                );
              }
              if (text.includes("INSERT INTO model_partner_acceptance")) {
                return Effect.flatMap(result, (rows) =>
                  Effect.sync(() => {
                    events.push("r0:saved");
                    return rows;
                  }),
                );
              }
              return result;
            },
          });

        const layerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-partner-accept-race-",
        }).pipe(Layer.provide(NodeServices.layer));
        const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        });
        const layerStores = Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
        ).pipe(Layer.provideMerge(layerDatabase));
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "partner-accept-race" },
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
        const layerWrappedSql = Layer.effect(
          SqlClient.SqlClient,
          Effect.map(SqlClient.SqlClient, wrapSqlForAcceptance),
        );
        const layerAcceptance = ModelPartnerAcceptanceService.layer.pipe(
          Layer.provide(layerWrappedSql),
        );
        const layerRaceTool = McpHttpServer.toolkitRegistration(
          toolkit,
          McpToolAccess.toLayer(toolkit, { t3_partner_task: partnerTaskHandler }),
        ).pipe(Layer.provideMerge(layerAcceptance), Layer.provide(ToolFailures.layer));
        const layerPartnerTasks = ModelPartnerTaskService.layer.pipe(
          Layer.provideMerge(layerStores),
          Layer.provide(NodeCrypto.layerSecureRandom),
        );
        const layerRace = layerRaceTool.pipe(
          Layer.provideMerge(layerPartnerTasks),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(layerThreads),
          Layer.provideMerge(layerOrchestrator),
          Layer.provideMerge(layerStores),
          Layer.provideMerge(layerSettings),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.fresh,
        );

        return yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const partnerTasks = yield* ModelPartnerTaskService.ModelPartnerTaskService;
          const threadId = ThreadId.make("thread:accept-race");
          yield* startThread(orchestrator, threadId, partner({ maxFixRounds: 2 }));
          const leadScope = scopeFor(threadId);
          yield* call(leadScope, { action: "set_acceptance", items: requirements });
          const r0 = yield* startTask(
            orchestrator,
            threadId,
            "race-r0",
            "gpt-5.4-reviewer",
            "review",
          );
          const fix = yield* startTask(
            orchestrator,
            threadId,
            "race-fix",
            "gpt-5.4-coder",
            "implementer_fix",
          );
          const reviewer0 = scopeFor(r0.childThreadId!, true);
          yield* call(reviewer0, {
            action: "record_review",
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                findingId: "F-RACE",
                summary: "Needs fix",
                severity: "blocking",
                dimension: "code",
                relation: "new",
              },
            ],
          });

          const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
            includeLatestExecutedRun: true,
          });
          // Seed accepted review entry so the subsequent implementer reserve is classified as implementer_fix.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${`pt:${threadId}`}, ${threadId}, ${runs[0]!.id},
              ${JSON.stringify({
                partnerTaskId: `pt:${threadId}`,
                threadId,
                anchorRunId: runs[0]!.id,
                implementerFixUsed: 0,
                reviewUsed: 1,
                entries: {
                  r0: { purpose: "review", state: "accepted", taskId: r0.id, commandId: null },
                },
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
          `.pipe(Effect.orDie);

          events.length = 0;
          const txBefore = txCount;
          pauseNextTaskRead = true;
          const r0Fiber = yield* call(
            reviewer0,
            reviewPass({
              findings: [
                {
                  findingId: "F-RACE",
                  summary: "Needs fix",
                  severity: "blocking",
                  dimension: "code",
                  relation: "resolved",
                  reproduction: "Verified",
                },
              ],
            }),
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(pausedAfterFixCheck);

          const w1Fiber = yield* partnerTasks
            .reserve({
              thread,
              run: runs[0]!,
              role: "implementation",
              target: role("gpt-5.4-coder"),
              leadSelection: lead,
              partnerInitiated: undefined,
              entryKey: "w1-race",
              commandId: CommandId.make("command:w1-race"),
            })
            .pipe(
              Effect.flatMap((reservation) => reservation!.confirm(fix.id)),
              Effect.andThen(
                Effect.sync(() => {
                  events.push("w1:confirmed");
                }),
              ),
              Effect.andThen(Deferred.succeed(w1Done, undefined)),
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* TestClock.adjust(0);
          const w1FinishedDuringTx = yield* Deferred.isDone(w1Done);
          yield* Deferred.succeed(releaseR0, undefined);
          const r0Result = yield* Fiber.join(r0Fiber);
          yield* Fiber.join(w1Fiber);

          assert.isAbove(txCount, txBefore);
          assert.isFalse(w1FinishedDuringTx);
          assert.deepStrictEqual(events, ["r0:after-fix-check", "r0:saved", "w1:confirmed"]);
          assert.strictEqual(resultOf(r0Result).snapshot?.independentReviewPassed, true);

          // Once W1 is confirmed on the writer connection, a subsequent R0 record_review is refused.
          const staleAfterConfirm = failureOf(yield* call(reviewer0, reviewPass({ findings: [] })));
          assert.strictEqual(staleAfterConfirm?.code, "invalid_request");
        }).pipe(Effect.provide(layerRace));
      }),
  );

  it.effect(
    "treats restart-pending reserved fixes as accepted via command receipts or null commandId before next reserve",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;

        const setTaskStart = (subagentId: NodeId, iso: string) =>
          sql`
            UPDATE orchestration_v2_projection_subagents
            SET started_at = ${iso},
                payload_json = json_set(payload_json, '$.startedAt', ${iso})
            WHERE subagent_id = ${subagentId}
          `.pipe(Effect.orDie);
        const insertTaskState = (
          threadId: ThreadId,
          anchorRunId: string,
          entries: Record<string, unknown>,
        ) =>
          sql`
            INSERT INTO model_partner_tasks (
              partner_task_id, thread_id, anchor_run_id, state_json, created_at, updated_at
            )
            VALUES (
              ${`pt:${threadId}`}, ${threadId}, ${anchorRunId},
              ${JSON.stringify({
                partnerTaskId: `pt:${threadId}`,
                threadId,
                anchorRunId,
                implementerFixUsed: 1,
                reviewUsed: 1,
                entries,
              })},
              '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
            )
          `.pipe(Effect.orDie);
        const insertAcceptedReceipt = (commandId: CommandId) =>
          sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
            ) VALUES (
              ${commandId}, 'thread', 'thread:test', '2026-12-29T00:00:00.000Z', 1, 'accepted', NULL
            )
          `.pipe(Effect.orDie);
        const blocker = {
          action: "record_review",
          verdict: "changes_needed",
          reviewItems: passes(),
          findings: [
            {
              findingId: "F-REC",
              summary: "Needs recovery guard",
              severity: "blocking",
              dimension: "code",
              relation: "new",
            },
          ],
        };
        const persists = {
          action: "record_review",
          verdict: "changes_needed",
          reviewItems: passes(),
          findings: [
            {
              findingId: "F-REC",
              summary: "Needs recovery guard",
              severity: "blocking",
              dimension: "code",
              relation: "persists",
            },
          ],
        };
        const resolvedPass = reviewPass({
          findings: [
            {
              findingId: "F-REC",
              summary: "Needs recovery guard",
              severity: "blocking",
              dimension: "code",
              relation: "resolved",
              reproduction: "Verified fixed",
            },
          ],
        });
        const setup = (threadId: ThreadId) =>
          Effect.gen(function* () {
            yield* startThread(orchestrator, threadId, partner());
            const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
              includeLatestExecutedRun: true,
            });
            yield* call(scopeFor(threadId), { action: "set_acceptance", items: requirements });
            const r0 = yield* startTask(
              orchestrator,
              threadId,
              "rec-r0",
              "gpt-5.4-reviewer",
              "review",
            );
            yield* setTaskStart(r0.id, "2026-12-29T00:01:00.000Z");
            const r0Scope = scopeFor(r0.childThreadId!, true);
            yield* call(r0Scope, blocker);
            return { anchorRunId: runs[0]!.id, r0, r0Scope };
          });

        // 1. Local reserved fix with accepted receipt blocks R0 overwrite and increments R1 stalledRounds.
        const localThread = ThreadId.make("thread:recovery-local-accepted");
        const local = yield* setup(localThread);
        const acceptedCmd = CommandId.make("cmd-accepted");
        yield* insertAcceptedReceipt(acceptedCmd);
        yield* insertTaskState(localThread, local.anchorRunId, {
          fix: {
            purpose: "implementer_fix",
            state: "reserved",
            taskId: null,
            commandId: acceptedCmd,
            sourceReviewKey: local.r0.id,
          },
        });
        const localOverwrite = failureOf(yield* call(local.r0Scope, resolvedPass));
        assert.strictEqual(localOverwrite?.code, "invalid_request");
        const localAfterRefusal = resultOf(yield* call(scopeFor(localThread), { action: "get" }));
        assert.strictEqual(localAfterRefusal.snapshot?.independentReviewPassed, false);
        assert.strictEqual(localAfterRefusal.snapshot?.findings[0]?.status, "open");
        const localR1 = yield* startTask(
          orchestrator,
          localThread,
          "rec-r1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(localR1.id, "2026-12-29T00:02:00.000Z");
        const localR1Result = resultOf(
          yield* call(scopeFor(localR1.childThreadId!, true), persists),
        );
        assert.strictEqual(localR1Result.snapshot?.findings[0]?.stalledRounds, 1);

        // 2. Remote reserved fix (commandId: null) fails closed and blocks R0 overwrite.
        const remoteThread = ThreadId.make("thread:recovery-remote-null");
        const remote = yield* setup(remoteThread);
        yield* insertTaskState(remoteThread, remote.anchorRunId, {
          fix: {
            purpose: "implementer_fix",
            state: "reserved",
            taskId: null,
            commandId: null,
            sourceReviewKey: remote.r0.id,
          },
        });
        const remoteOverwrite = failureOf(yield* call(remote.r0Scope, resolvedPass));
        assert.strictEqual(remoteOverwrite?.code, "invalid_request");
        const remoteAfterRefusal = resultOf(yield* call(scopeFor(remoteThread), { action: "get" }));
        assert.strictEqual(remoteAfterRefusal.snapshot?.independentReviewPassed, false);
        assert.strictEqual(remoteAfterRefusal.snapshot?.findings[0]?.status, "open");

        // 3. Negative control: reserved fix with missing receipt allows R0 retry and does not bump stalledRounds.
        const missingThread = ThreadId.make("thread:recovery-missing-receipt");
        const missing = yield* setup(missingThread);
        yield* insertTaskState(missingThread, missing.anchorRunId, {
          fix: {
            purpose: "implementer_fix",
            state: "reserved",
            taskId: null,
            commandId: CommandId.make("cmd-missing"),
            sourceReviewKey: missing.r0.id,
          },
        });
        const retryOk = resultOf(yield* call(missing.r0Scope, persists));
        assert.strictEqual(retryOk.snapshot?.reviewTaskId, missing.r0.id);
        const missingR1 = yield* startTask(
          orchestrator,
          missingThread,
          "rec-miss-r1",
          "gpt-5.4-reviewer",
          "review",
        );
        yield* setTaskStart(missingR1.id, "2026-12-29T00:02:00.000Z");
        const missingR1Result = resultOf(
          yield* call(scopeFor(missingR1.childThreadId!, true), persists),
        );
        assert.strictEqual(missingR1Result.snapshot?.findings[0]?.stalledRounds, undefined);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-recovery-accept"))),
  );

  it.effect(
    "rejects high_cost findings without reproduction atomically without changing snapshot or reviewTaskId",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:calibration-atomic-reject");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "cal-reject-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);
        const baseline = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              verdict: "changes_needed",
              reviewItems: passes().map((entry) =>
                entry.id === "R2" ? { ...entry, status: "fail" } : entry,
              ),
              findings: [
                {
                  findingId: "BASE-1",
                  summary: "Existing blocker",
                  severity: "blocking",
                  dimension: "code",
                  riskTier: "standard",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(baseline.snapshot?.reviewTaskId, review.id);

        // A later review task submits a mix of valid items and one high_cost finding missing reproduction.
        const review2 = yield* startTask(
          orchestrator,
          threadId,
          "cal-reject-r1",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer2 = scopeFor(review2.childThreadId!, true);
        const rejected = failureOf(
          yield* call(
            reviewer2,
            reviewPass({
              verdict: "changes_needed",
              reviewItems: passes(),
              findings: [
                {
                  findingId: "OK-1",
                  summary: "Valid minor note",
                  severity: "non_blocking",
                  dimension: "code",
                },
                {
                  findingId: "HC-NO-REPRO",
                  summary: "High cost security concern without repro",
                  severity: "blocking",
                  dimension: "code",
                  riskTier: "high_cost",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(rejected?.code, "invalid_request");
        assert.include(rejected?.message ?? "", "High-cost findings require");
        assert.include(rejected?.message ?? "", "unverified");

        const after = resultOf(yield* call(leadScope, { action: "get" }));
        assert.deepStrictEqual(after.snapshot, baseline.snapshot);
        assert.strictEqual(after.snapshot?.reviewTaskId, review.id);
        assert.strictEqual(itemOf(after.snapshot, "R2")?.status, "fail");
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-atomic-reject"))),
  );

  it.effect(
    "escalates high_cost non_blocking via reproduction and calibrates verdict pass to changes_needed",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:calibration-high-cost-up");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "cal-hc-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        const reviewed = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              verdict: "pass",
              reviewItems: passes(),
              findings: [
                {
                  findingId: "HC-UP",
                  summary: "Pool exhaustion under burst",
                  severity: "non_blocking",
                  riskTier: "high_cost",
                  dimension: "code",
                  relation: "new",
                  reproduction: "Run 50 parallel requests against pool size 10: timeouts after 3s",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(reviewed.snapshot?.reviewVerdict, "pass");
        assert.strictEqual(reviewed.snapshot?.calibratedReviewVerdict, "changes_needed");
        assert.strictEqual(reviewed.snapshot?.independentReviewPassed, false);
        const finding = reviewed.snapshot?.findings[0];
        assert.strictEqual(finding?.severity, "blocking");
        assert.strictEqual(finding?.reportedSeverity, "non_blocking");
        assert.strictEqual(finding?.calibrationReason, "high_cost_repro");
        assert.strictEqual(finding?.riskTier, "high_cost");
        assert.isTrue((reviewed.notes ?? []).some((note) => note.includes("high_cost_repro")));
        assert.isTrue((reviewed.notes ?? []).some((note) => note.includes("changes_needed")));
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-high-cost-up"))),
  );

  it.effect(
    "downgrades low_cost blocking and calibrates narrow changes_needed to pass only when all guards hold",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:calibration-low-cost-down");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "cal-lc-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        const reviewed = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              verdict: "changes_needed",
              reviewItems: passes(),
              findings: [
                {
                  findingId: "LC-DOWN",
                  summary: "Naming convention style drift",
                  severity: "blocking",
                  riskTier: "low_cost",
                  dimension: "code",
                  relation: "new",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(reviewed.snapshot?.reviewVerdict, "changes_needed");
        assert.strictEqual(reviewed.snapshot?.calibratedReviewVerdict, "pass");
        assert.strictEqual(reviewed.snapshot?.independentReviewPassed, true);
        const finding = reviewed.snapshot?.findings[0];
        assert.strictEqual(finding?.severity, "non_blocking");
        assert.strictEqual(finding?.reportedSeverity, "blocking");
        assert.strictEqual(finding?.calibrationReason, "low_cost_advisory");
        assert.isTrue((reviewed.notes ?? []).some((note) => note.includes("low_cost_advisory")));

        // Reviewer is a model reviewer in partner(); switching binding to a non-model reviewer prevents calibration.
        const nonModelThread = ThreadId.make("thread:calibration-non-model-reviewer");
        yield* startThread(orchestrator, nonModelThread, partner({ reviewer: { kind: "lead" } }));
        yield* call(scopeFor(nonModelThread), { action: "set_acceptance", items: requirements });
        const nonModelTask = yield* startTask(
          orchestrator,
          nonModelThread,
          "cal-non-model-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const nonModelRaw = yield* call(
          scopeFor(nonModelTask.childThreadId!, true),
          reviewPass({
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                summary: "Style nit",
                severity: "blocking",
                riskTier: "low_cost",
                dimension: "code",
              },
            ],
          }),
        );
        assert.notStrictEqual(nonModelRaw.isError, true);
        const nonModelReview = resultOf(nonModelRaw);
        assert.strictEqual(nonModelReview.snapshot?.calibratedReviewVerdict, undefined);
        assert.strictEqual(nonModelReview.snapshot?.independentReviewPassed, false);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-low-cost-down"))),
  );

  it.effect("enforces every negative guard on narrow changes_needed to pass calibration", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const lowCostNit = {
        summary: "Minor comment style",
        severity: "blocking",
        riskTier: "low_cost",
        dimension: "code",
      };
      const cases: ReadonlyArray<{
        readonly label: string;
        readonly seedFindings?: ReadonlyArray<Args>;
        readonly args: Args;
      }> = [
        {
          label: "empty findings",
          args: { verdict: "changes_needed", reviewItems: passes(), findings: [] },
        },
        {
          label: "only low_cost resolved (no open low_cost)",
          seedFindings: [lowCostNit],
          args: {
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              {
                ...lowCostNit,
                relation: "resolved",
                reproduction: "Cleaned up naming",
              },
            ],
          },
        },
        {
          label: "mixed low_cost and standard",
          args: {
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              lowCostNit,
              { summary: "Standard nit", severity: "non_blocking", dimension: "code" },
            ],
          },
        },
        {
          label: "mixed low_cost and standard riskTier explicit",
          args: {
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [
              lowCostNit,
              {
                summary: "Standard issue",
                severity: "non_blocking",
                riskTier: "standard",
                dimension: "code",
              },
            ],
          },
        },
        {
          label: "one reviewItem failed",
          args: {
            verdict: "changes_needed",
            reviewItems: passes().map((entry) =>
              entry.id === "R1" ? { ...entry, status: "fail" } : entry,
            ),
            findings: [lowCostNit],
          },
        },
        {
          label: "failing prototype review",
          args: {
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: [lowCostNit],
            prototypeReview: {
              verdict: "minor_diff",
              mismatches: [{ blocking: true, description: "Primary button overlaps footer" }],
            },
          },
        },
      ];
      for (let index = 0; index < cases.length; index += 1) {
        const testCase = cases[index]!;
        const threadId = ThreadId.make(`thread:cal-guard-${index}`);
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const first = yield* startTask(
          orchestrator,
          threadId,
          `cal-guard-${index}-r0`,
          "gpt-5.4-reviewer",
          "review",
        );
        yield* call(
          scopeFor(first.childThreadId!, true),
          reviewPass({
            verdict: "changes_needed",
            reviewItems: passes(),
            findings: testCase.seedFindings ?? [],
          }),
        );
        const review = yield* startTask(
          orchestrator,
          threadId,
          `cal-guard-${index}-r1`,
          "gpt-5.4-reviewer",
          "review",
        );
        const rawReviewed = yield* call(
          scopeFor(review.childThreadId!, true),
          reviewPass({ ...testCase.args }),
        );
        assert.notStrictEqual(
          rawReviewed.isError,
          true,
          `Call rejected for ${testCase.label}: ${JSON.stringify(rawReviewed.content)}`,
        );
        const reviewed = resultOf(rawReviewed);
        assert.strictEqual(
          reviewed.snapshot?.calibratedReviewVerdict,
          undefined,
          `Guard failed for: ${testCase.label}`,
        );
        assert.strictEqual(reviewed.snapshot?.independentReviewPassed, false);

        // Duplicate reviewItems ids never count as explicit complete review.
        const duplicateItem = resultOf(
          yield* call(
            scopeFor(review.childThreadId!, true),
            reviewPass({
              verdict: "changes_needed",
              reviewItems: [
                ...passes(),
                { id: "R1", status: "pass", evidenceLevel: "L4", source: "reviewer_self" },
              ],
              findings: [lowCostNit],
            }),
          ),
        );
        assert.strictEqual(duplicateItem.snapshot?.calibratedReviewVerdict, undefined);

        // Unknown reviewItems ids never count as explicit complete review.
        const unknownItem = resultOf(
          yield* call(
            scopeFor(review.childThreadId!, true),
            reviewPass({
              verdict: "changes_needed",
              reviewItems: [
                ...passes(),
                { id: "GHOST", status: "pass", evidenceLevel: "L4", source: "reviewer_self" },
              ],
              findings: [lowCostNit],
            }),
          ),
        );
        assert.strictEqual(unknownItem.snapshot?.calibratedReviewVerdict, undefined);
      }

      // Omitted acceptance item relying on a PRIOR PASS (item.status === "pass" in current.items).
      const threadId = ThreadId.make("thread:cal-guard-prior-pass");
      yield* startThread(orchestrator, threadId, partner());
      const leadScope = scopeFor(threadId);
      yield* call(leadScope, { action: "set_acceptance", items: requirements });
      const review = yield* startTask(
        orchestrator,
        threadId,
        "cal-guard-prior-r0",
        "gpt-5.4-reviewer",
        "review",
      );
      const reviewer = scopeFor(review.childThreadId!, true);
      yield* call(reviewer, reviewPass());
      const omittedPriorPass = resultOf(
        yield* call(
          reviewer,
          reviewPass({
            verdict: "changes_needed",
            reviewItems: passes().filter((entry) => entry.id !== "R3"),
            findings: [lowCostNit],
          }),
        ),
      );
      assert.strictEqual(itemOf(omittedPriorPass.snapshot, "R3")?.status, "pass");
      assert.strictEqual(omittedPriorPass.snapshot?.calibratedReviewVerdict, undefined);
      assert.strictEqual(omittedPriorPass.snapshot?.independentReviewPassed, false);
    }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-negative-guards"))),
  );

  it.effect(
    "clears calibratedReviewVerdict on set_acceptance, record_evidence, and unavailable review",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:calibration-clear");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "cal-clear-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        const makeCalibrated = () =>
          call(
            reviewer,
            reviewPass({
              verdict: "pass",
              reviewItems: passes(),
              findings: [
                {
                  summary: "Security boundary concern",
                  severity: "non_blocking",
                  riskTier: "high_cost",
                  dimension: "code",
                  reproduction: "Crafted input crosses tenant boundary",
                },
              ],
            }),
          );

        const initial = resultOf(yield* makeCalibrated());
        assert.strictEqual(initial.snapshot?.calibratedReviewVerdict, "changes_needed");

        const afterEvidence = resultOf(
          yield* call(leadScope, {
            action: "record_evidence",
            itemId: "R1",
            status: "pass",
            evidenceLevel: "L2",
          }),
        );
        assert.strictEqual(afterEvidence.snapshot?.calibratedReviewVerdict, undefined);
        assert.strictEqual(afterEvidence.snapshot?.reviewVerdict, undefined);

        assert.strictEqual(
          resultOf(yield* makeCalibrated()).snapshot?.calibratedReviewVerdict,
          "changes_needed",
        );
        const afterSet = resultOf(
          yield* call(leadScope, {
            action: "set_acceptance",
            items: requirements.map((item) =>
              item.id === "R2" ? { ...item, text: "Updated R2 requirement" } : item,
            ),
          }),
        );
        assert.strictEqual(afterSet.snapshot?.calibratedReviewVerdict, undefined);

        assert.strictEqual(
          resultOf(yield* makeCalibrated()).snapshot?.calibratedReviewVerdict,
          "changes_needed",
        );
        const afterUnavailable = resultOf(
          yield* call(reviewer, {
            action: "record_review",
            verdict: "unavailable",
            reviewItems: passes(),
          }),
        );
        assert.strictEqual(afterUnavailable.snapshot?.calibratedReviewVerdict, undefined);
        assert.strictEqual(afterUnavailable.snapshot?.reviewVerdict, "unavailable");
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-clear"))),
  );

  it.effect(
    "preserves prior high_cost blocker proof over MCP against low_cost downgrade and standard tier reduction",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:calibration-prior-proof");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });

        const report = (key: string, findings: Args[]) =>
          Effect.gen(function* () {
            const review = yield* startTask(
              orchestrator,
              threadId,
              key,
              "gpt-5.4-reviewer",
              "review",
            );
            return resultOf(
              yield* call(
                scopeFor(review.childThreadId!, true),
                reviewPass({ verdict: "changes_needed", reviewItems: passes(), findings }),
              ),
            );
          });

        const summary = "Payment retry double-debits account";
        const originalProof = "Retry twice: got 2 debits, expected 1";
        const r0 = yield* report("cal-prior-r0", [
          {
            findingId: "F1",
            summary,
            severity: "blocking",
            riskTier: "high_cost",
            dimension: "code",
            relation: "new",
            reproduction: originalProof,
          },
        ]);
        assert.strictEqual(r0.snapshot?.findings[0]?.riskTier, "high_cost");
        assert.strictEqual(r0.snapshot?.findings[0]?.severity, "blocking");
        assert.strictEqual(r0.snapshot?.findings[0]?.reproduction, originalProof);

        const r1 = yield* report("cal-prior-r1", [
          {
            findingId: "F1",
            summary,
            severity: "non_blocking",
            riskTier: "low_cost",
            dimension: "code",
            relation: "persists",
            reproduction: "minor naming issue",
          },
        ]);
        assert.strictEqual(r1.snapshot?.findings[0]?.riskTier, "high_cost");
        assert.strictEqual(r1.snapshot?.findings[0]?.severity, "blocking");
        assert.strictEqual(r1.snapshot?.findings[0]?.calibrationReason, "prior_blocker");
        assert.strictEqual(r1.snapshot?.findings[0]?.reproduction, originalProof);
        assert.strictEqual(r1.snapshot?.independentReviewPassed, false);

        const r2 = yield* report("cal-prior-r2", [
          {
            findingId: "F1",
            summary,
            severity: "blocking",
            riskTier: "standard",
            dimension: "code",
            relation: "persists",
            reproduction: "Only a minor log message formatting difference remains",
          },
        ]);
        assert.strictEqual(r2.snapshot?.findings[0]?.riskTier, "high_cost");
        assert.strictEqual(r2.snapshot?.findings[0]?.severity, "blocking");
        assert.strictEqual(r2.snapshot?.findings[0]?.reproduction, originalProof);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-prior-proof"))),
  );

  it.effect(
    "calibrates direct high_cost blocking pass to changes_needed while leaving untiered blockers uncalibrated",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:calibration-high-verdict");
        yield* startThread(orchestrator, threadId, partner());
        const leadScope = scopeFor(threadId);
        yield* call(leadScope, { action: "set_acceptance", items: requirements });
        const review = yield* startTask(
          orchestrator,
          threadId,
          "cal-high-verdict-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const reviewer = scopeFor(review.childThreadId!, true);

        const reviewed = resultOf(
          yield* call(
            reviewer,
            reviewPass({
              verdict: "pass",
              reviewItems: passes().map((entry) =>
                entry.id === "R1" ? { ...entry, evidenceLevel: "L2" } : entry,
              ),
              findings: [
                {
                  findingId: "F1",
                  summary: "Unbounded retry storm saturates workers",
                  severity: "blocking",
                  riskTier: "high_cost",
                  dimension: "code",
                  relation: "new",
                  reproduction:
                    "Trigger 200 concurrent retries against failing upstream: queue never drains",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(itemOf(reviewed.snapshot, "R1")?.status, "pass");
        assert.strictEqual(itemOf(reviewed.snapshot, "R1")?.evidenceLevel, "L2");
        assert.strictEqual(reviewed.snapshot?.reviewVerdict, "pass");
        assert.strictEqual(reviewed.snapshot?.calibratedReviewVerdict, "changes_needed");
        assert.strictEqual(reviewed.snapshot?.independentReviewPassed, false);
        assert.strictEqual(reviewed.snapshot?.findings[0]?.severity, "blocking");
        assert.strictEqual(reviewed.snapshot?.findings[0]?.riskTier, "high_cost");
        assert.strictEqual(reviewed.snapshot?.findings[0]?.calibrationReason, undefined);

        const legacyThreadId = ThreadId.make("thread:calibration-legacy-untiered-verdict");
        yield* startThread(orchestrator, legacyThreadId, partner());
        yield* call(scopeFor(legacyThreadId), {
          action: "set_acceptance",
          items: requirements,
        });
        const legacyReview = yield* startTask(
          orchestrator,
          legacyThreadId,
          "cal-legacy-verdict-r0",
          "gpt-5.4-reviewer",
          "review",
        );
        const legacy = resultOf(
          yield* call(
            scopeFor(legacyReview.childThreadId!, true),
            reviewPass({
              verdict: "pass",
              reviewItems: passes(),
              findings: [
                {
                  findingId: "LEGACY-1",
                  summary: "Legacy untiered blocker",
                  severity: "blocking",
                  dimension: "code",
                  relation: "new",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(legacy.snapshot?.reviewVerdict, "pass");
        assert.strictEqual(legacy.snapshot?.calibratedReviewVerdict, undefined);
        assert.strictEqual(legacy.snapshot?.independentReviewPassed, false);
      }).pipe(Effect.provide(layerEnvironment("partner-acceptance-cal-high-verdict"))),
  );
});
