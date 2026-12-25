import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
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

export const ModelPartnerPolicy = Schema.Struct({
  planningPolicy: Schema.optionalKey(ModelPartnerPlanningPolicy),
  executionPreference: Schema.optionalKey(ModelPartnerExecutionPreference),
  maxLeadFixRounds: Schema.optionalKey(policyRounds(0, 3)),
  maxReviewRounds: Schema.optionalKey(policyRounds(1, 6)),
  maxStalledRounds: Schema.optionalKey(policyRounds(1, 3)),
  reviewDimensions: Schema.optionalKey(reviewDimensionsField),
});
export type ModelPartnerPolicy = typeof ModelPartnerPolicy.Type;

export interface ResolvedModelPartnerPolicy {
  readonly planningPolicy: ModelPartnerPlanningPolicy;
  readonly executionPreference: ModelPartnerExecutionPreference;
  readonly maxLeadFixRounds: number | null;
  readonly maxReviewRounds: number | null;
  readonly maxStalledRounds: number | null;
  readonly reviewDimensions: ReadonlyArray<ModelPartnerReviewDimension>;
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

export const ModelPartnerFindingItem = Schema.Struct({
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  severity: Schema.Literals(["blocking", "non_blocking"]),
  dimension: ModelPartnerReviewDimension,
  status: Schema.Literals(["open", "resolved"]),
});
export type ModelPartnerFindingItem = typeof ModelPartnerFindingItem.Type;

export const ModelPartnerAcceptanceSnapshot = Schema.Struct({
  items: Schema.Array(ModelPartnerAcceptanceItem).check(Schema.isMaxLength(40)),
  findings: Schema.Array(ModelPartnerFindingItem).check(Schema.isMaxLength(60)),
  independentReviewPassed: Schema.Boolean,
  reviewVerdict: Schema.optionalKey(Schema.Literals(["pass", "changes_needed", "unavailable"])),
  prototypeNote: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(300))),
  updatedAt: IsoDateTime,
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
