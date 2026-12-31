import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import type {
  OrchestrationV2AppThreadLineage,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2ThreadReference,
  OrchestrationV2WorkflowOrigin,
} from "./orchestrationV2.ts";

export const ModelPartnerPresetId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("ModelPartnerPresetId"),
);
export type ModelPartnerPresetId = typeof ModelPartnerPresetId.Type;

/** `lead` is the thread's own model; `model` names a selection, on this environment unless `environmentId` says otherwise. */
export const ModelPartnerRoleTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("lead") }),
  Schema.Struct({
    kind: Schema.Literal("model"),
    selection: ModelSelection,
    environmentId: Schema.optionalKey(EnvironmentId),
  }),
]);
export type ModelPartnerRoleTarget = typeof ModelPartnerRoleTarget.Type;

export const ModelPartnerImplementationPolicy = Schema.Literals(["smart", "always", "manual"]);
export type ModelPartnerImplementationPolicy = typeof ModelPartnerImplementationPolicy.Type;

export const DEFAULT_MODEL_PARTNER_PLANNER: ModelPartnerRoleTarget = { kind: "lead" };
export const DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY: ModelPartnerImplementationPolicy =
  "smart";

export const ModelPartnerReviewTrigger = Schema.Literals(["on-code-change", "always", "manual"]);
export type ModelPartnerReviewTrigger = typeof ModelPartnerReviewTrigger.Type;

export const ModelPartnerMaxFixRounds = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2 }),
);
export type ModelPartnerMaxFixRounds = typeof ModelPartnerMaxFixRounds.Type;

export const ModelPartnerFocusNote = TrimmedString.check(Schema.isMaxLength(240));
export type ModelPartnerFocusNote = typeof ModelPartnerFocusNote.Type;

export const ModelPartnerPlanningPolicy = Schema.Literals(["smart", "always", "manual"]);
export type ModelPartnerPlanningPolicy = typeof ModelPartnerPlanningPolicy.Type;

export const ModelPartnerExecutionPreference = Schema.Literals(["speed", "balanced", "quota"]);
export type ModelPartnerExecutionPreference = typeof ModelPartnerExecutionPreference.Type;

export const ModelPartnerReviewDimension = Schema.Literals([
  "code",
  "requirements",
  "visual",
  "interaction",
]);
export type ModelPartnerReviewDimension = typeof ModelPartnerReviewDimension.Type;

const reviewDimensionsField = Schema.Array(ModelPartnerReviewDimension).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4),
);

const policyRounds = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const ModelPartnerUnavailablePolicy = Schema.Literals(["pause", "wait", "lead", "fallback"]);
export type ModelPartnerUnavailablePolicy = typeof ModelPartnerUnavailablePolicy.Type;

export const ModelPartnerPolicy = Schema.Struct({
  planningPolicy: Schema.optionalKey(ModelPartnerPlanningPolicy),
  executionPreference: Schema.optionalKey(ModelPartnerExecutionPreference),
  maxLeadFixRounds: Schema.optionalKey(policyRounds(0, 3)),
  maxReviewRounds: Schema.optionalKey(policyRounds(1, 6)),
  maxStalledRounds: Schema.optionalKey(policyRounds(1, 3)),
  reviewDimensions: Schema.optionalKey(reviewDimensionsField),
  unavailablePolicy: Schema.optionalKey(ModelPartnerUnavailablePolicy),
  fallbackTarget: Schema.optionalKey(ModelPartnerRoleTarget),
});
export type ModelPartnerPolicy = typeof ModelPartnerPolicy.Type;

export interface ResolvedModelPartnerPolicy {
  readonly planningPolicy: ModelPartnerPlanningPolicy;
  readonly executionPreference: ModelPartnerExecutionPreference;
  readonly maxLeadFixRounds: number | null;
  readonly maxReviewRounds: number | null;
  readonly maxStalledRounds: number | null;
  readonly reviewDimensions: ReadonlyArray<ModelPartnerReviewDimension>;
  readonly unavailablePolicy: ModelPartnerUnavailablePolicy;
  readonly fallbackTarget: ModelPartnerRoleTarget | null;
}

export const DEFAULT_MODEL_PARTNER_PLANNING_POLICY: ModelPartnerPlanningPolicy = "smart";
export const DEFAULT_MODEL_PARTNER_EXECUTION_PREFERENCE: ModelPartnerExecutionPreference =
  "balanced";
export const DEFAULT_MODEL_PARTNER_REVIEW_DIMENSIONS: ReadonlyArray<ModelPartnerReviewDimension> = [
  "code",
  "requirements",
];

export const RECOMMENDED_MODEL_PARTNER_POLICY: ModelPartnerPolicy = {
  planningPolicy: "smart",
  executionPreference: "balanced",
  maxLeadFixRounds: 2,
  maxReviewRounds: 4,
  maxStalledRounds: 2,
};

/** Absent policy fields keep legacy review/takeover freedom; `maxFixRounds` still caps implementer fixes. */
export const resolveModelPartnerPolicy = (partner: {
  readonly policy?: ModelPartnerPolicy | undefined;
}): ResolvedModelPartnerPolicy => ({
  planningPolicy: partner.policy?.planningPolicy ?? DEFAULT_MODEL_PARTNER_PLANNING_POLICY,
  executionPreference:
    partner.policy?.executionPreference ?? DEFAULT_MODEL_PARTNER_EXECUTION_PREFERENCE,
  maxLeadFixRounds: partner.policy?.maxLeadFixRounds ?? null,
  maxReviewRounds: partner.policy?.maxReviewRounds ?? null,
  maxStalledRounds: partner.policy?.maxStalledRounds ?? null,
  reviewDimensions: partner.policy?.reviewDimensions ?? [
    ...DEFAULT_MODEL_PARTNER_REVIEW_DIMENSIONS,
  ],
  unavailablePolicy: partner.policy?.unavailablePolicy ?? "pause",
  fallbackTarget: partner.policy?.fallbackTarget ?? null,
});

export const ModelPartnerEvidenceLevel = Schema.Literals(["L0", "L1", "L2", "L3", "L4"]);
export type ModelPartnerEvidenceLevel = typeof ModelPartnerEvidenceLevel.Type;

export const ModelPartnerEvidenceSource = Schema.Literals([
  "reviewer_self",
  "implementer_report",
  "lead_report",
]);
export type ModelPartnerEvidenceSource = typeof ModelPartnerEvidenceSource.Type;

export const ModelPartnerCriterionStatus = Schema.Literals([
  "pending",
  "pass",
  "fail",
  "unverified",
]);
export type ModelPartnerCriterionStatus = typeof ModelPartnerCriterionStatus.Type;

export const ModelPartnerCriterionOrigin = Schema.Literals(["user", "engineering"]);
export type ModelPartnerCriterionOrigin = typeof ModelPartnerCriterionOrigin.Type;

export const ModelPartnerAcceptanceItem = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(24)),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  origin: ModelPartnerCriterionOrigin,
  verifyBy: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(200))),
  requiredLevel: ModelPartnerEvidenceLevel,
  status: ModelPartnerCriterionStatus,
  evidenceLevel: Schema.optionalKey(ModelPartnerEvidenceLevel),
  evidenceSource: Schema.optionalKey(ModelPartnerEvidenceSource),
  note: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(300))),
});
export type ModelPartnerAcceptanceItem = typeof ModelPartnerAcceptanceItem.Type;

export const ModelPartnerFindingId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);
export type ModelPartnerFindingId = typeof ModelPartnerFindingId.Type;

export const ModelPartnerFindingRelation = Schema.Literals([
  "new",
  "persists",
  "regression",
  "resolved",
]);
export type ModelPartnerFindingRelation = typeof ModelPartnerFindingRelation.Type;

export const ModelPartnerFindingRiskTier = Schema.Literals(["high_cost", "standard", "low_cost"]);
export type ModelPartnerFindingRiskTier = typeof ModelPartnerFindingRiskTier.Type;

export const ModelPartnerFindingCalibrationReason = Schema.Literals([
  "high_cost_repro",
  "low_cost_advisory",
  "prior_blocker",
]);
export type ModelPartnerFindingCalibrationReason = typeof ModelPartnerFindingCalibrationReason.Type;

export const ModelPartnerFindingItem = Schema.Struct({
  findingId: Schema.optionalKey(ModelPartnerFindingId),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  severity: Schema.Literals(["blocking", "non_blocking"]),
  dimension: ModelPartnerReviewDimension,
  status: Schema.Literals(["open", "resolved"]),
  relation: Schema.optionalKey(ModelPartnerFindingRelation),
  reproduction: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  stalledRounds: Schema.optionalKey(NonNegativeInt),
  riskTier: Schema.optionalKey(ModelPartnerFindingRiskTier),
  reportedSeverity: Schema.optionalKey(Schema.Literals(["blocking", "non_blocking"])),
  calibrationReason: Schema.optionalKey(ModelPartnerFindingCalibrationReason),
});
export type ModelPartnerFindingItem = typeof ModelPartnerFindingItem.Type;

export const ModelPartnerPrototypeVerdict = Schema.Literals([
  "match",
  "minor_diff",
  "major_mismatch",
  "unverified",
]);
export type ModelPartnerPrototypeVerdict = typeof ModelPartnerPrototypeVerdict.Type;

export const ModelPartnerPrototypeMismatch = Schema.Struct({
  blocking: Schema.Boolean,
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
});
export type ModelPartnerPrototypeMismatch = typeof ModelPartnerPrototypeMismatch.Type;

export const ModelPartnerPrototypeMismatchInput = Schema.Struct({
  blocking: Schema.Boolean,
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
});
export type ModelPartnerPrototypeMismatchInput = typeof ModelPartnerPrototypeMismatchInput.Type;

export const ModelPartnerPrototypeReviewInput = Schema.Struct({
  verdict: ModelPartnerPrototypeVerdict,
  mismatches: Schema.Array(ModelPartnerPrototypeMismatchInput).check(Schema.isMaxLength(20)),
  note: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1000))),
});
export type ModelPartnerPrototypeReviewInput = typeof ModelPartnerPrototypeReviewInput.Type;

export const ModelPartnerPrototypeReview = Schema.Struct({
  verdict: ModelPartnerPrototypeVerdict,
  mismatches: Schema.Array(ModelPartnerPrototypeMismatch).check(Schema.isMaxLength(20)),
  note: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(300))),
  checkedAt: IsoDateTime,
});
export type ModelPartnerPrototypeReview = typeof ModelPartnerPrototypeReview.Type;

export const ModelPartnerAcceptanceSnapshot = Schema.Struct({
  items: Schema.Array(ModelPartnerAcceptanceItem).check(Schema.isMaxLength(40)),
  findings: Schema.Array(ModelPartnerFindingItem).check(Schema.isMaxLength(60)),
  independentReviewPassed: Schema.Boolean,
  reviewVerdict: Schema.optionalKey(Schema.Literals(["pass", "changes_needed", "unavailable"])),
  calibratedReviewVerdict: Schema.optionalKey(
    Schema.Literals(["pass", "changes_needed", "unavailable"]),
  ),
  reviewTaskId: Schema.optionalKey(NodeId),
  redesignRequired: Schema.optionalKey(Schema.Boolean),
  prototypeNote: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(300))),
  prototypeHash: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(128))),
  updatedAt: IsoDateTime,
  prototypeReview: Schema.optionalKey(ModelPartnerPrototypeReview),
});
export type ModelPartnerAcceptanceSnapshot = typeof ModelPartnerAcceptanceSnapshot.Type;

export const ModelPartnerDelegationPurpose = Schema.Literals([
  "plan",
  "implement",
  "implementer_fix",
  "review",
]);
export type ModelPartnerDelegationPurpose = typeof ModelPartnerDelegationPurpose.Type;

const ModelPartnerName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

export const ModelPartnerPreset = Schema.Struct({
  id: ModelPartnerPresetId,
  name: ModelPartnerName,
  planner: Schema.optionalKey(ModelPartnerRoleTarget),
  implementer: ModelPartnerRoleTarget,
  reviewer: Schema.NullOr(ModelPartnerRoleTarget),
  implementationPolicy: Schema.optionalKey(ModelPartnerImplementationPolicy),
  reviewTrigger: ModelPartnerReviewTrigger,
  maxFixRounds: ModelPartnerMaxFixRounds,
  focusNote: Schema.optionalKey(ModelPartnerFocusNote),
  policy: Schema.optionalKey(ModelPartnerPolicy),
  lastUsedAt: Schema.optionalKey(IsoDateTime),
});
export type ModelPartnerPreset = typeof ModelPartnerPreset.Type;

/** A snapshot of a preset on one thread: later edits to the preset do not change threads already bound to it. */
export const ThreadModelPartnerBinding = Schema.Struct({
  presetId: Schema.NullOr(ModelPartnerPresetId),
  name: ModelPartnerName,
  planner: Schema.optionalKey(ModelPartnerRoleTarget),
  implementer: ModelPartnerRoleTarget,
  reviewer: Schema.NullOr(ModelPartnerRoleTarget),
  implementationPolicy: Schema.optionalKey(ModelPartnerImplementationPolicy),
  reviewTrigger: ModelPartnerReviewTrigger,
  maxFixRounds: ModelPartnerMaxFixRounds,
  focusNote: Schema.optionalKey(ModelPartnerFocusNote),
  policy: Schema.optionalKey(ModelPartnerPolicy),
});
export type ThreadModelPartnerBinding = typeof ThreadModelPartnerBinding.Type;

export const resolveModelPartnerPlanner = (
  partner: Pick<ThreadModelPartnerBinding, "planner">,
): ModelPartnerRoleTarget => partner.planner ?? DEFAULT_MODEL_PARTNER_PLANNER;

export const resolveModelPartnerImplementationPolicy = (
  partner: Pick<ThreadModelPartnerBinding, "implementationPolicy">,
): ModelPartnerImplementationPolicy =>
  partner.implementationPolicy ?? DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY;

export const toThreadModelPartnerBinding = (
  preset: ModelPartnerPreset,
): ThreadModelPartnerBinding => {
  const { id, lastUsedAt: _lastUsedAt, ...binding } = preset;
  return { presetId: id, ...binding };
};

/**
 * Whether a thread's own turns may run a model partner: a person drives it for themselves. A
 * delegated, launched or workflow thread would nest a partner under its parent's, and a side chat
 * is a digression from a thread that already has its own.
 */
export const isModelPartnerEligibleThread = (thread: {
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | null | undefined;
  readonly launchedFrom?: OrchestrationV2ThreadReference | undefined;
  readonly workflowRun?: OrchestrationV2WorkflowOrigin | null | undefined;
  readonly lineage: Pick<
    OrchestrationV2AppThreadLineage,
    "relationshipToParent" | "sideChat" | "workflowStep"
  >;
}): boolean =>
  thread.delegatedFrom == null &&
  thread.launchedFrom == null &&
  thread.workflowRun == null &&
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.lineage.sideChat !== true &&
  thread.lineage.workflowStep !== true;

export const ModelPartnerInterventionAction = Schema.Literals([
  "pause",
  "resume",
  "add_fix_budget",
  "skip_review_once",
  "stop",
]);
export type ModelPartnerInterventionAction = typeof ModelPartnerInterventionAction.Type;

export const ModelPartnerControlState = Schema.Struct({
  paused: Schema.Boolean,
  stopped: Schema.Boolean,
  skipReviewCount: NonNegativeInt,
  bonusFixBudget: NonNegativeInt,
  interventions: Schema.Array(
    Schema.Struct({ action: ModelPartnerInterventionAction, at: IsoDateTime }),
  ).check(Schema.isMaxLength(100)),
  updatedAt: IsoDateTime,
});
export type ModelPartnerControlState = typeof ModelPartnerControlState.Type;

export const emptyModelPartnerControlState = (
  updatedAt: string = "1970-01-01T00:00:00.000Z",
): ModelPartnerControlState => ({
  paused: false,
  stopped: false,
  skipReviewCount: 0,
  bonusFixBudget: 0,
  interventions: [],
  updatedAt: updatedAt as ModelPartnerControlState["updatedAt"],
});

export const ModelPartnerControlErrorCode = Schema.Literals([
  "thread_not_found",
  "not_eligible",
  "invalid_action",
]);
export type ModelPartnerControlErrorCode = typeof ModelPartnerControlErrorCode.Type;

export class ModelPartnerControlError extends Schema.TaggedError<ModelPartnerControlError>()(
  "ModelPartnerControlError",
  {
    code: ModelPartnerControlErrorCode,
    message: Schema.String,
  },
) {}

export const ModelPartnerGetControlInput = Schema.Struct({ threadId: ThreadId });
export type ModelPartnerGetControlInput = typeof ModelPartnerGetControlInput.Type;

export const ModelPartnerGetControlResult = Schema.Struct({
  threadId: ThreadId,
  active: Schema.Boolean,
  control: ModelPartnerControlState,
});
export type ModelPartnerGetControlResult = typeof ModelPartnerGetControlResult.Type;

export const ModelPartnerInterveneInput = Schema.Struct({
  threadId: ThreadId,
  action: ModelPartnerInterventionAction,
});
export type ModelPartnerInterveneInput = typeof ModelPartnerInterveneInput.Type;

export const ModelPartnerInterveneResult = Schema.Struct({
  threadId: ThreadId,
  active: Schema.Boolean,
  control: ModelPartnerControlState,
});
export type ModelPartnerInterveneResult = typeof ModelPartnerInterveneResult.Type;

export const ModelPartnerReportUsage = Schema.Struct({
  totalTokens: Schema.NullOr(NonNegativeInt),
  inputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
  reasoningOutputTokens: Schema.NullOr(NonNegativeInt),
  partial: Schema.optionalKey(Schema.Boolean),
});
export type ModelPartnerReportUsage = typeof ModelPartnerReportUsage.Type;

export const ModelPartnerReportRoleKey = Schema.Literals([
  "plan",
  "implement",
  "implementer_fix",
  "review",
  "lead",
  "unstamped",
]);
export type ModelPartnerReportRoleKey = typeof ModelPartnerReportRoleKey.Type;

export const ModelPartnerReport = Schema.Struct({
  startedAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  spanMs: Schema.NullOr(NonNegativeInt),
  activeWorkMs: NonNegativeInt,
  delegations: Schema.Struct({
    plan: NonNegativeInt,
    implement: NonNegativeInt,
    implementerFix: NonNegativeInt,
    review: NonNegativeInt,
    unstamped: NonNegativeInt,
    userCreated: NonNegativeInt,
  }),
  roleBreakdown: Schema.Array(
    Schema.Struct({
      role: ModelPartnerReportRoleKey,
      count: NonNegativeInt,
      activeMs: NonNegativeInt,
    }),
  ),
  review: Schema.Struct({
    count: NonNegativeInt,
    openBlocking: NonNegativeInt,
    verdict: Schema.NullOr(Schema.Literals(["pass", "changes_needed", "unavailable"])),
  }),
  acceptance: Schema.NullOr(ModelPartnerAcceptanceSnapshot),
  verifiedCriteria: NonNegativeInt,
  totalCriteria: NonNegativeInt,
  uiVerifiedCriteria: NonNegativeInt,
  tokens: ModelPartnerReportUsage,
  interventionCount: Schema.optionalKey(NonNegativeInt),
  costUsd: Schema.NullOr(Schema.Number),
});
export type ModelPartnerReport = typeof ModelPartnerReport.Type;

export const ModelPartnerReportSummaryInput = Schema.Struct({
  threadId: ThreadId,
  anchorRunId: Schema.optionalKey(RunId),
});
export type ModelPartnerReportSummaryInput = typeof ModelPartnerReportSummaryInput.Type;

export const ModelPartnerReportSummaryResult = Schema.Struct({
  threadId: ThreadId,
  anchorRunId: Schema.NullOr(RunId),
  active: Schema.Boolean,
  interventionCount: NonNegativeInt,
  tokens: ModelPartnerReportUsage,
});
export type ModelPartnerReportSummaryResult = typeof ModelPartnerReportSummaryResult.Type;
