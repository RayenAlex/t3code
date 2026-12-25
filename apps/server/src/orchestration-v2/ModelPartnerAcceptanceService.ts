import { CommandId, type NodeId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelPartnerAcceptanceSnapshot } from "@t3tools/contracts/modelPartner";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpPartnerTaskInput,
  type OrchestratorMcpPartnerTaskResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import {
  recordEvidence,
  recordReview,
  setAcceptance,
  type Changed,
} from "./ModelPartnerAcceptanceActions.ts";
import {
  identifyPartnerCaller,
  latestReviewTaskOf,
  partnerRequestOf,
  refusal,
  unreadable,
  type PartnerCaller,
} from "./ModelPartnerAcceptanceIdentity.ts";
import * as ModelPartnerAcceptanceStore from "./ModelPartnerAcceptanceStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export interface ModelPartnerAcceptanceServiceShape {
  readonly handle: (
    scope: McpInvocationScope,
    input: OrchestratorMcpPartnerTaskInput,
    /** The calling thread's active run, which tells the request this call belongs to. */
    activeRunId: RunId | null,
  ) => Effect.Effect<OrchestratorMcpPartnerTaskResult, OrchestratorMcpFailure>;
}

export class ModelPartnerAcceptanceService extends Context.Service<
  ModelPartnerAcceptanceService,
  ModelPartnerAcceptanceServiceShape
>()("t3/orchestration-v2/ModelPartnerAcceptanceService") {}

const failure = (code: "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

const make = Effect.gen(function* () {
  const store = yield* ModelPartnerAcceptanceStore.ModelPartnerAcceptanceStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  // One change at a time keeps each read-change-write whole, whoever races for it.
  const lock = yield* Semaphore.make(1);

  /** Puts the snapshot on the review task, where its clients read it; only the server can send this. */
  const show = Effect.fn("ModelPartnerAcceptance.show")(function* (
    threadId: PartnerCaller["threadId"],
    taskId: NodeId,
    snapshot: ModelPartnerAcceptanceSnapshot,
  ) {
    const commandId = CommandId.make(`partner-acceptance:${yield* random.uuidV4()}`);
    yield* threads
      .dispatch({
        type: "partner.acceptance.record",
        commandId,
        threadId,
        subagentId: taskId,
        acceptance: snapshot,
      })
      .pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          failure(
            "orchestration_error",
            `Saved, but the review task was not updated: ${cause.message}`,
          ),
        ),
      );
  });

  const load = Effect.fn("ModelPartnerAcceptance.load")(function* (
    threadId: PartnerCaller["threadId"],
    anchorRunId: RunId,
  ) {
    return yield* store
      .load(threadId, anchorRunId)
      .pipe(
        Effect.mapError(() => failure("orchestration_error", "Could not read the acceptance.")),
      );
  });

  /** Saves first, so a retry of a call whose showing failed saves the same snapshot again. */
  const commit = Effect.fn("ModelPartnerAcceptance.commit")(function* (
    caller: PartnerCaller,
    anchorRunId: RunId,
    changed: Changed,
    taskId: NodeId | null,
  ) {
    const record = yield* store
      .save({
        threadId: caller.threadId,
        anchorRunId,
        snapshot: changed.snapshot,
        reviewSubagentId: taskId,
        updatedAt: changed.snapshot.updatedAt,
      })
      .pipe(
        Effect.mapError(() => failure("orchestration_error", "Could not save the acceptance.")),
      );
    if (taskId !== null) yield* show(caller.threadId, taskId, changed.snapshot);
    return {
      partnerTaskId: record.partnerTaskId,
      snapshot: record.snapshot,
      ...(changed.notes.length === 0 ? {} : { notes: [...changed.notes] }),
    } satisfies OrchestratorMcpPartnerTaskResult;
  });

  const handle: ModelPartnerAcceptanceServiceShape["handle"] = Effect.fn(
    "ModelPartnerAcceptanceService.handle",
  )(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpPartnerTaskInput,
    activeRunId: RunId | null,
  ) {
    const calling = scope.thread;
    if (calling === undefined)
      return yield* refusal("t3_partner_task is for a thread's own agent.");
    const caller = yield* identifyPartnerCaller(projections, calling.threadId, activeRunId);
    const start = caller.role === "reviewer" ? caller.reviewTask.runId : caller.startRunId;
    const request = yield* partnerRequestOf(projections, caller.threadId, start);
    if (input.action === "get") {
      const found = yield* load(caller.threadId, request.anchorRunId);
      return { partnerTaskId: found.partnerTaskId, snapshot: found.snapshot };
    }
    // A review comes from the review task; the Lead may only record that a review is unavailable.
    const isReviewer = caller.role === "reviewer";
    const isUnavailableReview = input.action === "record_review" && input.verdict === "unavailable";
    if (input.action === "record_review" && !(isReviewer || isUnavailableReview)) {
      return yield* refusal(
        "The Lead cannot record the partner's review: it comes from the review task (only an unavailable review may be reported by the Lead).",
      );
    }
    if (input.action !== "record_review" && isReviewer) {
      return yield* refusal("Only the Lead sets the acceptance list and records its own evidence.");
    }
    // Writes need an active turn to verify guest origin; read-only `get` is allowed without one.
    if (activeRunId === null) {
      return yield* refusal(
        "This call has no active turn to verify its origin; retry in an active turn.",
      );
    }
    // A guest's turn on the caller itself (e.g. a review child woken by a guest) cannot change it either.
    const callingRunMessage = yield* projections
      .getRunMessage(calling.threadId, activeRunId)
      .pipe(Effect.mapError(unreadable));
    if (request.guest || callingRunMessage?.context?.guest !== undefined) {
      return yield* refusal("A guest's turn cannot change a model partner's acceptance.");
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = (yield* load(caller.threadId, request.anchorRunId)).snapshot;
        const changed =
          input.action === "set_acceptance"
            ? yield* setAcceptance(input, current, caller.reviewer)
            : input.action === "record_evidence"
              ? yield* recordEvidence(input, current, caller.reviewer)
              : yield* recordReview(input, current, caller.reviewer);
        const task = isReviewer
          ? caller.reviewTask
          : yield* latestReviewTaskOf(projections, caller.threadId, request.anchorRunId);
        return yield* commit(caller, request.anchorRunId, changed, task?.id ?? null);
      }),
    );
  });

  return ModelPartnerAcceptanceService.of({ handle });
});

export const layer: Layer.Layer<
  ModelPartnerAcceptanceService,
  never,
  | SqlClient.SqlClient
  | ProjectionStore.ProjectionStoreV2
  | ThreadManagementService.ThreadManagementService
  | SecureRandom.SecureRandom
> = Layer.effect(ModelPartnerAcceptanceService, make).pipe(
  Layer.provide(ModelPartnerAcceptanceStore.layer),
);
