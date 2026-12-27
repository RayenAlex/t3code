import {
  buildModelPartnerAvailableInstances,
  checkModelPartnerAvailability,
  formatModelPartnerCompactLabel,
  formatModelSelectionOptionSummary,
  matchModelPartnerPreset,
  modelPartnerEnvironmentIds,
  modelPartnerLinkedEnvironments,
  type ModelPartnerSlashCommand,
  type PartnerEnvironmentState,
  parsePartnerSlashCommand,
  toThreadModelPartnerBinding,
} from "@t3tools/client-runtime/state/models";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import {
  createModelSelection,
  DEFAULT_VARIANT_CHOICE_ID,
  formatModelSlugName,
  stripModelDisplayPrefix,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  isSameModelPartnerTargetWithOptions,
  type ModelPartnerAvailability,
  type ModelPartnerRole,
  modelPartnerBindingsEqual,
} from "@t3tools/shared/model";
import { resolveEffectiveModelPartnerPreset } from "@t3tools/shared/projectSettings";
import { EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionChoice, ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  DEFAULT_MODEL_PARTNER_EXECUTION_PREFERENCE,
  DEFAULT_MODEL_PARTNER_PLANNING_POLICY,
  DEFAULT_MODEL_PARTNER_REVIEW_DIMENSIONS,
  isModelPartnerEligibleThread,
  type ModelPartnerExecutionPreference,
  type ModelPartnerImplementationPolicy,
  type ModelPartnerPlanningPolicy,
  type ModelPartnerPolicy,
  type ModelPartnerPreset,
  type ModelPartnerReviewDimension,
  type ModelPartnerReviewTrigger,
  type ModelPartnerRoleTarget,
  type ModelPartnerUnavailablePolicy,
  RECOMMENDED_MODEL_PARTNER_POLICY,
  resolveModelPartnerImplementationPolicy,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { getLocale, type M, type Msg, msg, part, plural } from "gt-react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import { getTriggerDisplayModelName, type ModelEsque } from "./providerIconUtils";

/** A preset as its editor holds it, before it has an id or a recorded last use. */
export type ModelPartnerPresetDraft = Omit<ModelPartnerPreset, "id" | "lastUsedAt">;

export interface ModelPartnerCatalog {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
}

export const MODEL_PARTNER_IMPLEMENTATION_POLICY_LABELS: Record<
  ModelPartnerImplementationPolicy,
  string | Msg
> = {
  smart: msg({ context: "model partner implementation policy" })`Smart`,
  always: msg({ context: "model partner implementation policy" })`Always`,
  manual: msg({ context: "model partner implementation policy" })`On request`,
};

export const MODEL_PARTNER_IMPLEMENTATION_POLICY_DESCRIPTIONS: Record<
  ModelPartnerImplementationPolicy,
  string | Msg
> = {
  smart: msg(
    "Lead handles diagnosed small fixes and local tweaks; bounded work goes to the implementer.",
  ),
  always: msg("Delegate all code changes to the implementer."),
  manual: msg("Lead implements by default; delegates only when you ask."),
};

export const MODEL_PARTNER_REVIEW_TRIGGER_LABELS: Record<ModelPartnerReviewTrigger, string | Msg> =
  {
    "on-code-change": msg("Reviews when code changed"),
    always: msg("Reviews every turn"),
    manual: msg("Reviews only when asked"),
  };

const MODEL_PARTNER_ROLE_LABELS: Record<ModelPartnerRole, string | Msg> = {
  planner: msg("planner"),
  implementer: msg("implementer"),
  reviewer: msg("reviewer"),
};

export interface ModelPartnerReasoningSelect {
  readonly descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>;
  readonly choices: ReadonlyArray<ProviderOptionChoice>;
  readonly currentValue: string;
}

/** The primary reasoning select descriptor for a model target, or null when the model exposes none. */
export function resolveModelPartnerReasoningSelect(
  catalog: ModelPartnerCatalog,
  selection: ModelSelection,
): ModelPartnerReasoningSelect | null {
  const entry = catalog.instanceEntries.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (entry === undefined) return null;
  const caps = getProviderModelCapabilities(entry.models, selection.model, entry.driverKind, false);
  const descriptors = getProviderOptionDescriptors({ caps, selections: selection.options });
  const descriptor = descriptors.find(isReasoningSelect);
  if (descriptor === undefined) return null;
  const choices = selectableProviderOptionChoices(descriptor);
  if (choices.length === 0) return null;
  const rawCurrent = getProviderOptionCurrentValue(descriptor, selection);
  const currentValue =
    typeof rawCurrent === "string" && choices.some((choice) => choice.id === rawCurrent)
      ? rawCurrent
      : (choices.find((choice) => choice.isDefault)?.id ?? choices[0]?.id ?? null);
  if (currentValue === null) return null;
  return { descriptor, choices, currentValue };
}

/** Updates one reasoning option on a model target while preserving all other options on its selection. */
export function withModelPartnerReasoningOption(
  target: ModelPartnerRoleTarget,
  descriptorId: string,
  value: string,
): ModelPartnerRoleTarget {
  if (target.kind !== "model") return target;
  const rest = (target.selection.options ?? []).filter((option) => option.id !== descriptorId);
  const nextOptions =
    descriptorId === "variant" && value === DEFAULT_VARIANT_CHOICE_ID
      ? rest
      : [...rest, { id: descriptorId, value }];
  return {
    ...target,
    selection: createModelSelection(
      target.selection.instanceId,
      target.selection.model,
      nextOptions,
    ),
  };
}

export const MODEL_PARTNER_READY: ModelPartnerAvailability = {
  status: "ready",
  missingRoles: [],
  unverifiedRoles: [],
  sameModelWarning: false,
};

const ROLE_NONE_VALUE = "none";
const ROLE_LEAD_VALUE = "lead";
const ROLE_MODEL_PREFIX = "model";
const ROLE_VALUE_SEPARATOR = "\u0000";
const ROLE_LEAD_TARGET: ModelPartnerRoleTarget = { kind: "lead" };

/** Encodes a partner role target into a select value, keeping remote and local same-name models distinct. */
export function encodeModelPartnerRoleTarget(target: ModelPartnerRoleTarget | null): string {
  if (target === null) return ROLE_NONE_VALUE;
  if (target.kind === "lead") return ROLE_LEAD_VALUE;
  return [
    ROLE_MODEL_PREFIX,
    target.environmentId ?? "",
    target.selection.instanceId,
    target.selection.model,
  ].join(ROLE_VALUE_SEPARATOR);
}

/** Decodes a select value produced by `encodeModelPartnerRoleTarget`. */
export function decodeModelPartnerRoleTarget(value: string): ModelPartnerRoleTarget | null {
  if (value === ROLE_NONE_VALUE) return null;
  if (value === ROLE_LEAD_VALUE) return ROLE_LEAD_TARGET;
  const [kind, environmentId, instanceId, ...modelParts] = value.split(ROLE_VALUE_SEPARATOR);
  const model = modelParts.join(ROLE_VALUE_SEPARATOR);
  if (kind !== ROLE_MODEL_PREFIX || environmentId === undefined || !instanceId || !model) {
    return ROLE_LEAD_TARGET;
  }
  return {
    kind: "model",
    selection: createModelSelection(ProviderInstanceId.make(instanceId), model),
    ...(environmentId === "" ? {} : { environmentId: EnvironmentId.make(environmentId) }),
  };
}

function sameRoleTargetIdentity(
  left: ModelPartnerRoleTarget | null | undefined,
  right: Extract<ModelPartnerRoleTarget, { readonly kind: "model" }>,
): left is Extract<ModelPartnerRoleTarget, { readonly kind: "model" }> {
  return (
    left?.kind === "model" &&
    left.environmentId === right.environmentId &&
    left.selection.instanceId === right.selection.instanceId &&
    left.selection.model === right.selection.model
  );
}

/**
 * Resolves a role select pick, preserving options only when the exact same environment, instance,
 * and model identity was picked again.
 */
export function pickModelPartnerRoleTarget(
  value: string,
  previous: ModelPartnerRoleTarget | null,
  preserved?: ModelPartnerRoleTarget | null,
): ModelPartnerRoleTarget | null {
  const next = decodeModelPartnerRoleTarget(value);
  if (next === null || next.kind === "lead") return next;
  if (sameRoleTargetIdentity(previous, next)) return previous;
  if (sameRoleTargetIdentity(preserved, next)) return preserved;
  return next;
}

/**
 * Whether a role runs the lead's own model with the lead's own options. A planner or reviewer
 * that does is the lead working in its own turn, not a separate model to call.
 */
export function modelPartnerTargetIsLead(
  target: ModelPartnerRoleTarget,
  leadSelection: ModelSelection | null,
): boolean {
  return (
    target.kind === "lead" ||
    (leadSelection !== null &&
      isSameModelPartnerTargetWithOptions(target, ROLE_LEAD_TARGET, leadSelection))
  );
}

export const MODEL_PARTNER_PLANNING_POLICY_LABELS: Record<
  ModelPartnerPlanningPolicy,
  string | Msg
> = {
  smart: msg({ context: "model partner planning policy" })`Smart`,
  always: msg({ context: "model partner planning policy" })`Always`,
  manual: msg({ context: "model partner planning policy" })`Manual`,
};

export const MODEL_PARTNER_EXECUTION_PREFERENCE_LABELS: Record<
  ModelPartnerExecutionPreference,
  string | Msg
> = {
  speed: msg({ context: "model partner execution preference" })`Speed`,
  balanced: msg({ context: "model partner execution preference" })`Balanced`,
  quota: msg({ context: "model partner execution preference" })`Quota`,
};

/** What each round limit of the policy may be set to; `null` in the form leaves it unset. */
export const MODEL_PARTNER_LEAD_FIX_ROUND_CHOICES: ReadonlyArray<number> = [0, 1, 2, 3];
export const MODEL_PARTNER_REVIEW_ROUND_CHOICES: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6];
export const MODEL_PARTNER_STALLED_ROUND_CHOICES: ReadonlyArray<number> = [1, 2, 3];

/**
 * The advanced policy as its editor holds it. A `null` limit is unset, which is what a preset
 * saved before the policy has and the server reads as no limit.
 */
export interface ModelPartnerPolicyForm {
  readonly planningPolicy: ModelPartnerPlanningPolicy;
  readonly executionPreference: ModelPartnerExecutionPreference;
  readonly maxLeadFixRounds: number | null;
  readonly maxReviewRounds: number | null;
  readonly maxStalledRounds: number | null;
  readonly reviewDimensions: ReadonlyArray<ModelPartnerReviewDimension>;
  readonly unavailablePolicy: ModelPartnerUnavailablePolicy;
  readonly fallbackTarget: ModelPartnerRoleTarget | null;
}

export const MODEL_PARTNER_UNAVAILABLE_POLICY_LABELS: Record<
  ModelPartnerUnavailablePolicy,
  string | Msg
> = {
  pause: msg("Pause and report"),
  wait: msg("Wait for reset"),
  lead: msg("Lead takes over"),
  fallback: msg("Use fallback model"),
};

export const MODEL_PARTNER_REVIEW_DIMENSION_CHOICES: ReadonlyArray<ModelPartnerReviewDimension> = [
  "code",
  "requirements",
  "visual",
  "interaction",
];

export const MODEL_PARTNER_REVIEW_DIMENSION_LABELS: Record<
  ModelPartnerReviewDimension,
  string | Msg
> = {
  code: msg("Code"),
  requirements: msg("Requirements"),
  visual: msg("Visual"),
  interaction: msg("Interaction"),
};

function isDefaultReviewDimensions(
  dimensions: ReadonlyArray<ModelPartnerReviewDimension>,
): boolean {
  return (
    dimensions.length === DEFAULT_MODEL_PARTNER_REVIEW_DIMENSIONS.length &&
    DEFAULT_MODEL_PARTNER_REVIEW_DIMENSIONS.every((d) => dimensions.includes(d))
  );
}

/** Toggles one review dimension; the last selected one stays so the list is never empty. */
export function toggleModelPartnerReviewDimension(
  form: ModelPartnerPolicyForm,
  dimension: ModelPartnerReviewDimension,
): ModelPartnerPolicyForm {
  const has = form.reviewDimensions.includes(dimension);
  const next = has
    ? form.reviewDimensions.filter((candidate) => candidate !== dimension)
    : MODEL_PARTNER_REVIEW_DIMENSION_CHOICES.filter(
        (candidate) => candidate === dimension || form.reviewDimensions.includes(candidate),
      );
  if (next.length === 0) return form;
  return { ...form, reviewDimensions: next };
}

export type ModelPartnerPolicyLimit = Extract<
  keyof ModelPartnerPolicy,
  "maxLeadFixRounds" | "maxReviewRounds" | "maxStalledRounds"
>;

function policyFormOf(policy: ModelPartnerPolicy | undefined): ModelPartnerPolicyForm {
  return {
    planningPolicy: policy?.planningPolicy ?? DEFAULT_MODEL_PARTNER_PLANNING_POLICY,
    executionPreference: policy?.executionPreference ?? DEFAULT_MODEL_PARTNER_EXECUTION_PREFERENCE,
    maxLeadFixRounds: policy?.maxLeadFixRounds ?? null,
    maxReviewRounds: policy?.maxReviewRounds ?? null,
    maxStalledRounds: policy?.maxStalledRounds ?? null,
    reviewDimensions: policy?.reviewDimensions ?? DEFAULT_MODEL_PARTNER_REVIEW_DIMENSIONS,
    unavailablePolicy: policy?.unavailablePolicy ?? "pause",
    fallbackTarget: policy?.fallbackTarget ?? null,
  };
}

/** Every limit unset and both choices on their default: what a preset saved before the policy runs with. */
export const LEGACY_MODEL_PARTNER_POLICY_FORM: ModelPartnerPolicyForm = policyFormOf(undefined);

/**
 * What the editor starts from. A new preset takes the recommended round limits; one saved without
 * a policy keeps every limit unset, as it ran before.
 */
export function parseModelPartnerPolicyForm(
  initial: Pick<ModelPartnerPreset, "policy"> | null,
): ModelPartnerPolicyForm {
  return policyFormOf(initial === null ? RECOMMENDED_MODEL_PARTNER_POLICY : initial.policy);
}

/** The form on the recommended round limits, keeping the choices already made. */
export function withRecommendedModelPartnerPolicyBudget(
  form: ModelPartnerPolicyForm,
): ModelPartnerPolicyForm {
  return {
    ...form,
    maxLeadFixRounds: RECOMMENDED_MODEL_PARTNER_POLICY.maxLeadFixRounds ?? form.maxLeadFixRounds,
    maxReviewRounds: RECOMMENDED_MODEL_PARTNER_POLICY.maxReviewRounds ?? form.maxReviewRounds,
    maxStalledRounds: RECOMMENDED_MODEL_PARTNER_POLICY.maxStalledRounds ?? form.maxStalledRounds,
  };
}

export function withModelPartnerPolicyLimit(
  form: ModelPartnerPolicyForm,
  limit: ModelPartnerPolicyLimit,
  value: number | null,
): ModelPartnerPolicyForm {
  switch (limit) {
    case "maxLeadFixRounds":
      return { ...form, maxLeadFixRounds: value };
    case "maxReviewRounds":
      return { ...form, maxReviewRounds: value };
    case "maxStalledRounds":
      return { ...form, maxStalledRounds: value };
  }
}

/**
 * The policy to save. A choice on its default and an unset limit say what a policy left out
 * already says, so a form with nothing else saves no policy at all.
 */
export function buildModelPartnerPolicy(
  form: ModelPartnerPolicyForm,
): ModelPartnerPolicy | undefined {
  const policy: ModelPartnerPolicy = {
    ...(form.planningPolicy === DEFAULT_MODEL_PARTNER_PLANNING_POLICY
      ? {}
      : { planningPolicy: form.planningPolicy }),
    ...(form.executionPreference === DEFAULT_MODEL_PARTNER_EXECUTION_PREFERENCE
      ? {}
      : { executionPreference: form.executionPreference }),
    ...(form.maxLeadFixRounds === null ? {} : { maxLeadFixRounds: form.maxLeadFixRounds }),
    ...(form.maxReviewRounds === null ? {} : { maxReviewRounds: form.maxReviewRounds }),
    ...(form.maxStalledRounds === null ? {} : { maxStalledRounds: form.maxStalledRounds }),
    ...(isDefaultReviewDimensions(form.reviewDimensions)
      ? {}
      : { reviewDimensions: form.reviewDimensions }),
    ...(form.unavailablePolicy === "pause" ? {} : { unavailablePolicy: form.unavailablePolicy }),
    ...(form.unavailablePolicy === "fallback" && form.fallbackTarget !== null
      ? { fallbackTarget: form.fallbackTarget }
      : {}),
  };
  return Object.keys(policy).length === 0 ? undefined : policy;
}

type PartnerEligibleThread = Parameters<typeof isModelPartnerEligibleThread>[0];

/**
 * Whether a person drives this thread themselves, so its turns may run a partner, as the server
 * judges it before a turn. A draft has no thread yet.
 */
export function threadCanRunModelPartner(
  thread:
    | (Omit<PartnerEligibleThread, "workflowRun"> & {
        readonly workflowRun?: PartnerEligibleThread["workflowRun"] | null;
      })
    | undefined,
): boolean {
  // A shell carries its workflow origin as null where the contract leaves it out.
  return (
    thread === undefined ||
    isModelPartnerEligibleThread({ ...thread, workflowRun: thread.workflowRun ?? undefined })
  );
}

/**
 * Follows each thread's latest partner change from the ask until the server shows it, so the next
 * change is judged against where the thread is heading, not a shell that has not caught up.
 */
export function createModelPartnerChangeTracker() {
  const pending = new Map<string, PendingPartnerChange>();
  let lastToken = 0;
  const keyOf = (target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
    `${target.environmentId}\u0000${target.threadId}`;

  /** The binding a thread is heading to: its latest change the server has yet to show, else `current`. */
  const desired = (
    target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
    current: ThreadModelPartnerBinding | null,
  ): ThreadModelPartnerBinding | null => {
    const key = keyOf(target);
    const change = pending.get(key);
    if (change === undefined) return current;
    // A change is spent once the thread shows it, or once it was answered and the thread moved on.
    const landed =
      modelPartnerBindingsEqual(current, change.binding) &&
      (change.settled || !modelPartnerBindingsEqual(change.binding, change.previous));
    const overtaken =
      change.settled &&
      !modelPartnerBindingsEqual(current, change.binding) &&
      !modelPartnerBindingsEqual(current, change.previous);
    if (landed || overtaken) {
      pending.delete(key);
      return current;
    }
    return change.binding;
  };

  /** Notes that `binding` was asked for while the thread showed `current`. What it returns reports the server's answer. */
  const begin = (
    target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
    binding: ThreadModelPartnerBinding | null,
    current: ThreadModelPartnerBinding | null,
  ): ((saved: boolean) => void) => {
    const key = keyOf(target);
    const token = ++lastToken;
    pending.set(key, { binding, previous: current, token, settled: false });
    return (saved) => {
      const change = pending.get(key);
      // The answer to an earlier change says nothing of the latest one.
      if (change?.token !== token) return;
      // One that failed leaves the thread where it was, so a later ask is judged on its own.
      if (saved) pending.set(key, { ...change, settled: true });
      else pending.delete(key);
    };
  };

  return { desired, begin };
}

interface PendingPartnerChange {
  readonly binding: ThreadModelPartnerBinding | null;
  /** What the server held when the change was asked for. */
  readonly previous: ThreadModelPartnerBinding | null;
  readonly token: number;
  /** The server has answered, so the thread shows `binding` unless something else moved it. */
  readonly settled: boolean;
}

export { modelPartnerEnvironmentIds, type PartnerEnvironmentState };

/**
 * Whether a partner's models can run now, read as the server reads it before a turn: an instance
 * switched on for the thread's project that is signed in and lists its model, an empty list
 * included, and a linked environment this client is connected to. Without a catalog nothing is
 * known to be missing: the server checks again before a turn starts.
 */
export function modelPartnerAvailability(input: {
  readonly partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer"> | null;
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId | null;
  readonly catalog: ModelPartnerCatalog | null;
  readonly leadSelection: ModelSelection | null;
  /** Without it a role on a linked environment is not judged here. */
  readonly environmentState?:
    | ((environmentId: EnvironmentId) => PartnerEnvironmentState)
    | undefined;
  readonly roles?: ReadonlyArray<ModelPartnerRole> | undefined;
}): ModelPartnerAvailability {
  const { partner, catalog } = input;
  if (partner === null || catalog === null) return MODEL_PARTNER_READY;
  const linkedEnvironments =
    input.environmentState === undefined
      ? undefined
      : modelPartnerLinkedEnvironments(partner, input.environmentState);
  return checkModelPartnerAvailability({
    partner,
    availableInstances: buildModelPartnerAvailableInstances(
      catalog.instanceEntries.map((entry) => ({
        instanceId: entry.instanceId,
        enabled:
          entry.snapshot.enabled &&
          resolveProjectProviderInstanceEnabled(input.settings, input.projectId, entry.instanceId),
        ready:
          entry.installed &&
          entry.snapshot.availability !== "unavailable" &&
          entry.snapshot.auth.status !== "unauthenticated",
        status: entry.snapshot.status,
        modelsPending: entry.snapshot.modelsPending,
      })),
      catalog.modelOptionsByInstance,
    ),
    leadSelection: input.leadSelection,
    ...(linkedEnvironments === undefined ? {} : { linkedEnvironments }),
    ...(input.roles === undefined ? {} : { roles: input.roles }),
  });
}

/**
 * Whether a saved preset is the partner in use. A thread keeps the preset as it was bound, so one
 * edited since leaves the thread on its earlier definition.
 */
export function isModelPartnerPresetActive(
  preset: ModelPartnerPreset,
  activePartner: ThreadModelPartnerBinding | null,
): boolean {
  return modelPartnerBindingsEqual(activePartner, toThreadModelPartnerBinding(preset));
}

/**
 * The presets every selected environment holds with the same definition, so one pick sets the
 * default on all of them. One that the others lack would leave them solo instead.
 */
export function commonModelPartnerPresets(
  targets: ReadonlyArray<{ readonly settings: Pick<ServerSettings, "modelPartners"> }>,
): ReadonlyArray<ModelPartnerPreset> {
  const reference = targets[0];
  if (reference === undefined) return [];
  return reference.settings.modelPartners.filter((preset) => {
    const binding = toThreadModelPartnerBinding(preset);
    return targets.every((target) =>
      target.settings.modelPartners.some(
        (candidate) =>
          candidate.id === preset.id &&
          modelPartnerBindingsEqual(binding, toThreadModelPartnerBinding(candidate)),
      ),
    );
  });
}

/** Names a model the way the model picker does; remote or unlisted models avoid local catalog descriptors. */
export function modelPartnerModelLabel(
  catalog: ModelPartnerCatalog,
  selection: ModelSelection,
  options?: { readonly includeOptions?: boolean; readonly remote?: boolean },
): string {
  if (options?.remote === true) {
    const baseLabel = formatModelSlugName(selection.model);
    if (options.includeOptions === false || !selection.options || selection.options.length === 0) {
      return baseLabel;
    }
    const optionSummary = formatModelSelectionOptionSummary(selection);
    return optionSummary ? `${baseLabel} (${optionSummary})` : baseLabel;
  }
  const entry = catalog.instanceEntries.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const option = catalog.modelOptionsByInstance
    .get(selection.instanceId)
    ?.find(
      (candidate) =>
        candidate.slug === selection.model || candidate.aliases?.includes(selection.model),
    );
  const baseLabel = stripModelDisplayPrefix(
    option
      ? getTriggerDisplayModelName(option, entry?.driverKind)
      : formatModelSlugName(selection.model),
  );
  if (options?.includeOptions === false || !selection.options || selection.options.length === 0) {
    return baseLabel;
  }
  const descriptors =
    entry === undefined
      ? []
      : getProviderOptionDescriptors({
          caps: getProviderModelCapabilities(
            entry.models,
            selection.model,
            entry.driverKind,
            false,
          ),
          selections: selection.options,
        });
  const optionSummary = formatModelSelectionOptionSummary(selection, descriptors);
  return optionSummary ? `${baseLabel} (${optionSummary})` : baseLabel;
}

export function modelPartnerFixRoundsLabel(rounds: number, resolve: M): string {
  if (rounds === 0) return resolve(msg("No fix rounds"));
  return resolve(
    msg`${plural(
      { count: rounds },
      { one: part`${{ count: rounds }} fix round`, other: part`${{ count: rounds }} fix rounds` },
    )}`,
  );
}

/** `Planner · Implementer → Reviewer`; a partner without a separate planner or reviewer omits them. */
export function modelPartnerSummary(
  partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer">,
  catalog: ModelPartnerCatalog,
  resolve: M,
): string {
  return formatModelPartnerCompactLabel(
    {
      ...(partner.planner === undefined ? {} : { planner: partner.planner }),
      implementer: partner.implementer,
      reviewer: partner.reviewer,
      name: "",
    },
    (selection, environmentId) =>
      modelPartnerModelLabel(catalog, selection, { remote: environmentId !== undefined }),
    resolve(msg({ context: "the thread's own model, which a partner role can name" })`Lead`),
  );
}

export interface ModelPartnerDescription {
  readonly summary: string;
  /** Execution policy (when implementer is separate), review trigger, and fix rounds. */
  readonly detail: string;
}

export function modelPartnerDetail(
  partner: Pick<
    ThreadModelPartnerBinding,
    "implementer" | "reviewer" | "implementationPolicy" | "reviewTrigger" | "maxFixRounds"
  >,
  resolve: M,
): string {
  const parts: Array<string> = [];
  if (partner.implementer.kind === "model") {
    const policy = resolveModelPartnerImplementationPolicy(partner);
    parts.push(resolve(MODEL_PARTNER_IMPLEMENTATION_POLICY_LABELS[policy]));
  }
  if (partner.reviewer === null) {
    parts.push(resolve(msg("No review step")));
  } else {
    parts.push(resolve(MODEL_PARTNER_REVIEW_TRIGGER_LABELS[partner.reviewTrigger]));
    parts.push(modelPartnerFixRoundsLabel(partner.maxFixRounds, resolve));
  }
  return parts.join(" · ");
}

export function describeModelPartner(
  partner: Pick<
    ThreadModelPartnerBinding,
    | "planner"
    | "implementer"
    | "reviewer"
    | "implementationPolicy"
    | "reviewTrigger"
    | "maxFixRounds"
  >,
  catalog: ModelPartnerCatalog,
  resolve: M,
): ModelPartnerDescription {
  return {
    summary: modelPartnerSummary(partner, catalog, resolve),
    detail: modelPartnerDetail(partner, resolve),
  };
}

/** The models a partner needs that this environment cannot run now, each named with its role. */
export function modelPartnerMissingModels(
  availability: ModelPartnerAvailability,
  catalog: ModelPartnerCatalog,
  resolve: M,
): string {
  return formatConjunctionList(
    availability.missingRoles.map(({ role, selection, environmentId }) =>
      resolve(
        msg`${{ role: resolve(MODEL_PARTNER_ROLE_LABELS[role]) }} (${{ model: modelPartnerModelLabel(catalog, selection, { remote: environmentId !== undefined }) }})`,
      ),
    ),
    getLocale(),
    resolve,
  );
}

/** A draft's partner: its own pick, else what a new thread in its project would start with. */
export function resolveDraftModelPartner(
  draftPartner: ThreadModelPartnerBinding | null | undefined,
  settings: Pick<
    ServerSettings,
    "modelPartners" | "defaultModelPartnerId" | "projectSettingsOverrides"
  >,
  projectId: ProjectId | null,
): ThreadModelPartnerBinding | null {
  if (draftPartner !== undefined) return draftPartner;
  const preset = resolveEffectiveModelPartnerPreset(settings, projectId);
  return preset === null ? null : toThreadModelPartnerBinding(preset);
}

export type PartnerSlashAction =
  | { readonly kind: "open" }
  | { readonly kind: "solo" }
  | { readonly kind: "preset"; readonly preset: ModelPartnerPreset };

/** What `/partner …` does: a name no preset has opens the picker instead of guessing. */
export function resolvePartnerSlashAction(
  command: ModelPartnerSlashCommand,
  presets: ReadonlyArray<ModelPartnerPreset>,
): PartnerSlashAction {
  if (command.kind === "open") return { kind: "open" };
  if (command.kind === "off") return { kind: "solo" };
  const preset = matchModelPartnerPreset(presets, command.query);
  return preset === null ? { kind: "open" } : { kind: "preset", preset };
}

/**
 * The partner command a send typed instead of a message. Only a prompt that is nothing else
 * counts: a command quoted inside a longer message is text for the model.
 */
export function partnerSlashCommandOfPrompt(prompt: string): ModelPartnerSlashCommand | null {
  const text = prompt.trim();
  return text.includes("\n") ? null : parsePartnerSlashCommand(text);
}
