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
