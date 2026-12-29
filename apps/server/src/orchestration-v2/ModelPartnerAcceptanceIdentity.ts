import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isModelPartnerEligibleThread,
  resolveModelPartnerPolicy,
  type ModelPartnerRoleTarget,
} from "@t3tools/contracts/modelPartner";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isPartnerReviewTask } from "./ModelPartnerAcceptanceRules.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** A longer chain is a cycle or a runaway; the request then starts at its end. */
const MAX_ANCESTOR_HOPS = 64;

type Projections = ProjectionStore.ProjectionStoreV2["Service"];

export const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const unreadable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not read the model partner's records.",
  });

/**
 * Who is calling, from the server's own record of the calling thread: the Lead of a thread that
 * runs a partner, or the partner's review task. The purpose on a task is the server's own stamp,
 * so no caller can claim to be the reviewer.
 */
export type PartnerCaller =
  | {
      readonly role: "lead";
      readonly threadId: ThreadId;
      readonly reviewer: ModelPartnerRoleTarget | null;
      readonly maxStalledRounds: number | null;
      readonly startRunId: RunId | null;
    }
  | {
      readonly role: "reviewer";
      readonly threadId: ThreadId;
      readonly reviewer: ModelPartnerRoleTarget | null;
      readonly maxStalledRounds: number | null;
      readonly reviewTask: OrchestrationV2Subagent;
    };

export const identifyPartnerCaller = Effect.fn("ModelPartnerAcceptance.identifyCaller")(function* (
  projections: Projections,
  callerThreadId: ThreadId,
  activeRunId: RunId | null,
) {
  const { thread } = yield* projections
    .getThreadRecords(callerThreadId, [])
    .pipe(Effect.mapError(unreadable));
  if (thread.deletedAt !== null) return yield* refusal("The calling thread was deleted.");
  if (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom == null) {
    const partner = thread.modelPartner;
    if (partner == null || !isModelPartnerEligibleThread(thread)) {
      return yield* refusal("This thread does not run a model partner.");
    }
    return {
      role: "lead",
      threadId: thread.id,
      reviewer: partner.reviewer,
      maxStalledRounds: resolveModelPartnerPolicy(partner).maxStalledRounds,
      startRunId: activeRunId,
    } satisfies PartnerCaller;
  }
  const parentThreadId = thread.lineage.parentThreadId;
  if (parentThreadId === null) {
    return yield* refusal("This task cannot record a model partner review.");
  }
  const parent = yield* projections
    .getThreadRecords(parentThreadId, ["subagents"], { subagentChildThreadIds: [thread.id] })
    .pipe(Effect.mapError(unreadable));
  const partner = parent.thread.modelPartner;
  const reviewTask =
    partner != null && isModelPartnerEligibleThread(parent.thread)
      ? parent.subagents.find(
          (task) => task.childThreadId === thread.id && task.partnerPurpose === "review",
        )
      : undefined;
  if (partner == null || reviewTask === undefined) {
    return yield* refusal("Only the partner's own review task can record a review.");
  }
  return {
    role: "reviewer",
    threadId: parentThreadId,
    reviewer: partner.reviewer,
    maxStalledRounds: resolveModelPartnerPolicy(partner).maxStalledRounds,
    reviewTask,
  } satisfies PartnerCaller;
});

/** The request a run belongs to: a continuation or a wake for delegated work keeps its request. */
export const requestAnchorRunId = Effect.fn("ModelPartnerAcceptance.requestAnchorRunId")(function* (
  projections: Projections,
  threadId: ThreadId,
  runId: RunId,
) {
  const seen = new Set<RunId>([runId]);
  let current = runId;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    const run = yield* projections.getRun(threadId, current);
    const message = yield* projections.getRunMessage(threadId, current);
    const parentId =
      run === undefined
        ? undefined
        : (run.restartContinuationOfRunId ??
          run.manualContinuationOfRunId ??
          run.usageLimitContinuationOfRunId ??
          message?.delegatedCompletion?.parentRunId);
    if (parentId === undefined || seen.has(parentId)) return current;
    seen.add(parentId);
    current = parentId;
  }
  return current;
}, Effect.mapError(unreadable));

export interface PartnerRequest {
  readonly anchorRunId: RunId;
  /** The request is a guest's message, which never changes a partner's acceptance. */
  readonly guest: boolean;
}

export const partnerRequestOf = Effect.fn("ModelPartnerAcceptance.requestOf")(function* (
  projections: Projections,
  threadId: ThreadId,
  startRunId: RunId | null,
) {
  let start = startRunId;
  if (start === null) {
    const { runs } = yield* projections
      .getThreadRecords(threadId, ["runs"], { includeLatestExecutedRun: true })
      .pipe(Effect.mapError(unreadable));
    start = runs[0]?.id ?? null;
    if (start === null) {
      return yield* refusal("This thread has no run to track acceptance for.");
    }
  }
  const anchorRunId = yield* requestAnchorRunId(projections, threadId, start);
  const message = yield* projections
    .getRunMessage(threadId, anchorRunId)
    .pipe(Effect.mapError(unreadable));
  return { anchorRunId, guest: message?.context?.guest !== undefined };
});

/**
 * The most recent review task the partner started for this request, which the Lead's updates are
 * shown on. A review of an earlier request keeps the acceptance it was given then.
 */
export const latestReviewTaskOf = Effect.fn("ModelPartnerAcceptance.latestReviewTask")(function* (
  projections: Projections,
  threadId: ThreadId,
  anchorRunId: RunId,
) {
  const { subagents } = yield* projections
    .getThreadRecords(threadId, ["subagents"])
    .pipe(Effect.mapError(unreadable));
  let latest: OrchestrationV2Subagent | null = null;
  for (const task of subagents) {
    if (!isPartnerReviewTask(task) || task.runId === null) continue;
    if ((yield* requestAnchorRunId(projections, threadId, task.runId)) !== anchorRunId) continue;
    const at = task.startedAt ?? task.updatedAt;
    if (
      latest === null ||
      DateTime.isGreaterThanOrEqualTo(at, latest.startedAt ?? latest.updatedAt)
    ) {
      latest = task;
    }
  }
  return latest;
});
