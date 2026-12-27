import {
  type CustomModelSetting,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  ModelCapabilities,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  resolveModelPartnerImplementationPolicy,
  resolveModelPartnerPlanner,
  resolveModelPartnerPolicy,
  type ModelPartnerRoleTarget,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { copySorted } from "./Array.ts";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

export function modelSelectionCommandType(
  currentInstanceId: ProviderInstanceId,
  selection: ModelSelection,
) {
  return currentInstanceId === selection.instanceId
    ? ("thread.model-selection.set" as const)
    : ("provider.switch" as const);
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

/** Converts selection option entries to the key-value map MCP tools advertise. */
export function modelSelectionOptionsToRecord(
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Readonly<Record<string, string | boolean>> | undefined {
  if (!options || options.length === 0) return undefined;
  const record: Record<string, string | boolean> = {};
  for (const option of options) {
    if (!Object.prototype.hasOwnProperty.call(record, option.id)) {
      record[option.id] = option.value;
    }
  }
  return record;
}

function canonicalModelSelectionOptions(
  modelSelection: ModelSelection,
): ReadonlyArray<readonly [id: string, value: string | boolean]> {
  return copySorted(
    (modelSelection.options ?? []).map(
      (selection): readonly [id: string, value: string | boolean] => [
        selection.id,
        selection.value,
      ],
    ),
    // Stable sort: readers use the first entry for an id, so same-id order must survive.
    ([leftId], [rightId]) => (leftId < rightId ? -1 : leftId > rightId ? 1 : 0),
  );
}

export function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId || left.model !== right.model) {
    return false;
  }
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

/** One role's model as a comparable key: the provider instance and slug, not options such as effort. */
export function normalizePartnerModelIdentity(selection: ModelSelection): string {
  return `${selection.instanceId}:${normalizeCustomModelSlug(selection.model) ?? ""}`;
}

/**
 * Whether two model partner roles run on one model. A `lead` role is `leadSelection`, so it equals
 * a `model` role only when that names the lead's own model on this environment.
 */
export function isSameModelPartnerTarget(
  a: ModelPartnerRoleTarget,
  b: ModelPartnerRoleTarget,
  leadSelection: ModelSelection | null,
): boolean {
  if (a.kind === "lead" && b.kind === "lead") return true;
  if (a.kind === "model" && b.kind === "model") {
    return (
      a.environmentId === b.environmentId &&
      normalizePartnerModelIdentity(a.selection) === normalizePartnerModelIdentity(b.selection)
    );
  }
  const model = a.kind === "model" ? a : b.kind === "model" ? b : null;
  return (
    model !== null &&
    model.environmentId === undefined &&
    leadSelection !== null &&
    normalizePartnerModelIdentity(model.selection) === normalizePartnerModelIdentity(leadSelection)
  );
}

function sameSelectionWithOptions(left: ModelSelection, right: ModelSelection): boolean {
  if (normalizePartnerModelIdentity(left) !== normalizePartnerModelIdentity(right)) return false;
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

/** Stricter than `isSameModelPartnerTarget`: also compares options such as reasoning effort. */
export function isSameModelPartnerTargetWithOptions(
  a: ModelPartnerRoleTarget,
  b: ModelPartnerRoleTarget,
  leadSelection: ModelSelection | null,
): boolean {
  if (a.kind === "lead" && b.kind === "lead") return true;
  if (a.kind === "model" && b.kind === "model") {
    return (
      a.environmentId === b.environmentId && sameSelectionWithOptions(a.selection, b.selection)
    );
  }
  const model = a.kind === "model" ? a : b.kind === "model" ? b : null;
  return (
    model !== null &&
    model.environmentId === undefined &&
    leadSelection !== null &&
    sameSelectionWithOptions(model.selection, leadSelection)
  );
}

function modelPartnerRoleTargetsEqual(
  left: ModelPartnerRoleTarget,
  right: ModelPartnerRoleTarget,
): boolean {
  if (left.kind === "lead" || right.kind === "lead") {
    return left.kind === "lead" && right.kind === "lead";
  }
  return (
    left.environmentId === right.environmentId &&
    modelSelectionsEqual(left.selection, right.selection)
  );
}

/** Whether two bindings describe the same partner. Absent and null both mean solo. */
export function modelPartnerBindingsEqual(
  left: ThreadModelPartnerBinding | null | undefined,
  right: ThreadModelPartnerBinding | null | undefined,
): boolean {
  if (left == null || right == null) return left == null && right == null;
  return (
    left.presetId === right.presetId &&
    left.name === right.name &&
    modelPartnerRoleTargetsEqual(
      resolveModelPartnerPlanner(left),
      resolveModelPartnerPlanner(right),
    ) &&
    modelPartnerRoleTargetsEqual(left.implementer, right.implementer) &&
    (left.reviewer === null || right.reviewer === null
      ? left.reviewer === right.reviewer
      : modelPartnerRoleTargetsEqual(left.reviewer, right.reviewer)) &&
    resolveModelPartnerImplementationPolicy(left) ===
      resolveModelPartnerImplementationPolicy(right) &&
    left.reviewTrigger === right.reviewTrigger &&
    left.maxFixRounds === right.maxFixRounds &&
    left.focusNote === right.focusNote &&
    modelPartnerPoliciesEqual(left.policy, right.policy)
  );
}

function modelPartnerPoliciesEqual(
  left: ThreadModelPartnerBinding["policy"],
  right: ThreadModelPartnerBinding["policy"],
): boolean {
  const a = resolveModelPartnerPolicy({ policy: left });
  const b = resolveModelPartnerPolicy({ policy: right });
  return (
    a.planningPolicy === b.planningPolicy &&
    a.executionPreference === b.executionPreference &&
    a.maxLeadFixRounds === b.maxLeadFixRounds &&
    a.maxReviewRounds === b.maxReviewRounds &&
    a.maxStalledRounds === b.maxStalledRounds &&
    a.reviewDimensions.length === b.reviewDimensions.length &&
    a.reviewDimensions.every((dimension, index) => dimension === b.reviewDimensions[index]) &&
    a.unavailablePolicy === b.unavailablePolicy &&
    (a.fallbackTarget === null || b.fallbackTarget === null
      ? a.fallbackTarget === b.fallbackTarget
      : modelPartnerRoleTargetsEqual(a.fallbackTarget, b.fallbackTarget))
  );
}

export type ModelPartnerRole = "planner" | "implementer" | "reviewer";

/** Why a role cannot run now. */
export type ModelPartnerUnavailableReason =
  /** Nothing provides an instance of that id where the role runs. */
  | "instance"
  | "disabled"
  /** Signed out, not installed, or reported unavailable. */
  | "not-ready"
  /** Its last check failed. */
  | "failed"
  /** Its provider's catalog does not list it. */
  | "model"
  /** This side cannot say whether the environment is linked, as without link state. */
  | "environment-unchecked"
  | "environment-unlinked"
  | "environment-unreachable";

export interface ModelPartnerMissingRole {
  readonly role: ModelPartnerRole;
  readonly selection: ModelSelection;
  /** Absent when an older caller only says a role is missing. */
  readonly reason?: ModelPartnerUnavailableReason | undefined;
  /** Set for a role that runs in a linked environment. */
  readonly environmentId?: EnvironmentId | undefined;
}

export type ModelPartnerUnverifiedReason = "remote-catalog-unverified";

export interface ModelPartnerUnverifiedRole {
  readonly role: ModelPartnerRole;
  readonly selection: ModelSelection;
  readonly reason: ModelPartnerUnverifiedReason;
  readonly environmentId: EnvironmentId;
}

export interface ModelPartnerAvailability {
  readonly status: "ready" | "unavailable" | "unverified";
  readonly missingRoles: ReadonlyArray<ModelPartnerMissingRole>;
  readonly unverifiedRoles: ReadonlyArray<ModelPartnerUnverifiedRole>;
  readonly sameModelWarning: boolean;
}

export interface ModelPartnerAvailableInstance {
  readonly enabled: boolean;
  /** False when its provider is signed out, not installed, or reported unavailable. */
  readonly ready?: boolean | undefined;
  /** Its provider's last state; `disabled`, `unavailable` and `error` cannot run a turn. */
  readonly status?: string | undefined;
  /** The models its provider lists. */
  readonly models?: ReadonlyArray<string> | undefined;
  /** Whether `models` is what the provider offers now, an empty list included, rather than none loaded. */
  readonly modelsKnown?: boolean | undefined;
}

/** What this environment knows of one it links to. */
export interface ModelPartnerLinkedEnvironment {
  readonly connected: boolean;
  /** True when a client does not track this environment and defers its check to the server. */
  readonly deferred?: true | undefined;
  /** Why not, when it is not: no usable link here, or one that did not answer. */
  readonly reason?: "unlinked" | "unreachable" | "unchecked" | undefined;
  /** Its providers, once this environment has read them there. */
  readonly instances?: ReadonlyMap<ProviderInstanceId, ModelPartnerAvailableInstance> | undefined;
}

const listsWith = (instance: ModelPartnerAvailableInstance): boolean =>
  instance.modelsKnown === true ||
  (instance.modelsKnown === undefined && instance.models !== undefined);

const unavailableReason = (
  instance: ModelPartnerAvailableInstance | undefined,
  model: string,
): ModelPartnerUnavailableReason | null => {
  if (instance === undefined) return "instance";
  if (!instance.enabled || instance.status === "disabled") return "disabled";
  if (instance.ready === false) return "not-ready";
  if (instance.status === "error" || instance.status === "unavailable") return "failed";
  return listsWith(instance) && !(instance.models ?? []).includes(model) ? "model" : null;
};

/**
 * What stops a partner from running. A `model` role is missing when its provider instance is
 * unknown, switched off, signed out or failing, or has a catalog that does not list it; a known
 * catalog, an empty one included, refuses what it does not list. A role on a linked environment
 * is held to `linkedEnvironments` when given, and never reported missing without it.
 */
export function checkModelPartnerAvailability(input: {
  readonly partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer">;
  readonly availableInstances: ReadonlyMap<ProviderInstanceId, ModelPartnerAvailableInstance>;
  readonly leadSelection: ModelSelection | null;
  readonly linkedEnvironments?:
    | ReadonlyMap<EnvironmentId, ModelPartnerLinkedEnvironment>
    | undefined;
  readonly roles?: ReadonlyArray<ModelPartnerRole> | undefined;
}): ModelPartnerAvailability {
  const allRoles: ReadonlyArray<{
    readonly role: ModelPartnerRole;
    readonly target: ModelPartnerRoleTarget;
  }> = [
    ...(input.partner.planner === undefined
      ? []
      : [{ role: "planner" as const, target: input.partner.planner }]),
    { role: "implementer" as const, target: input.partner.implementer },
    ...(input.partner.reviewer === null
      ? []
      : [{ role: "reviewer" as const, target: input.partner.reviewer }]),
  ];
  const allowedRoles = input.roles === undefined ? null : new Set(input.roles);
  const roles =
    allowedRoles === null ? allRoles : allRoles.filter(({ role }) => allowedRoles.has(role));
  const missingRoles: Array<ModelPartnerMissingRole> = [];
  const unverifiedRoles: Array<ModelPartnerUnverifiedRole> = [];
  for (const { role, target } of roles) {
    if (target.kind !== "model") continue;
    const { instanceId, model } = target.selection;
    const environmentId = target.environmentId;
    if (environmentId === undefined) {
      const reason = unavailableReason(input.availableInstances.get(instanceId), model);
      if (reason !== null) missingRoles.push({ role, selection: target.selection, reason });
      continue;
    }
    if (input.linkedEnvironments === undefined) continue;
    const linked = input.linkedEnvironments.get(environmentId);
    if (linked?.deferred === true) continue;
    if (linked?.connected !== true) {
      missingRoles.push({
        role,
        selection: target.selection,
        environmentId,
        reason: `environment-${linked?.reason ?? "unlinked"}`,
      });
      continue;
    }
    if (linked.instances === undefined) {
      unverifiedRoles.push({
        role,
        selection: target.selection,
        environmentId,
        reason: "remote-catalog-unverified",
      });
      continue;
    }
    const reason = unavailableReason(linked.instances.get(instanceId), model);
    if (reason !== null) {
      missingRoles.push({ role, selection: target.selection, environmentId, reason });
    }
  }
  // Only implementer vs reviewer independence matters; sharing a model between planner and reviewer is intentional.
  const sameModelWarning =
    input.partner.reviewer !== null &&
    isSameModelPartnerTarget(
      input.partner.implementer,
      input.partner.reviewer,
      input.leadSelection,
    );
  return {
    status:
      missingRoles.length > 0 ? "unavailable" : unverifiedRoles.length > 0 ? "unverified" : "ready",
    missingRoles,
    unverifiedRoles,
    sameModelWarning,
  };
}

/**
 * Whether a composer's draft model pick is what the thread already runs. Web sends
 * `fastMode: false` for models with a fast toggle while mobile omits it, so off counts as unset.
 */
export function draftModelPickMatchesThread(pick: ModelSelection, thread: ModelSelection): boolean {
  const withoutFastModeOff = (selection: ModelSelection) => {
    const fastMode = selection.options?.find((option) => option.id === "fastMode");
    return createModelSelection(selection.instanceId, selection.model, [
      ...(selection.options?.filter((option) => option.id !== "fastMode") ?? []),
      ...(fastMode !== undefined && fastMode.value !== false ? [fastMode] : []),
    ]);
  };
  return modelSelectionsEqual(withoutFastModeOff(pick), withoutFastModeOff(thread));
}

/** Cursor ACP can default Fast to true; T3 requires a user selection. */
export function withImplicitFastModeDefault(
  caps: ModelCapabilities,
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const hasExplicitFastMode = modelOptions?.some((selection) => selection.id === "fastMode");
  if (hasExplicitFastMode) {
    return modelOptions ?? undefined;
  }
  const hasFastModeDescriptor = caps.optionDescriptors?.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
  );
  if (!hasFastModeDescriptor) {
    return modelOptions ?? undefined;
  }
  return [...(modelOptions ?? []), { id: "fastMode", value: false }];
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

// Prompt-injected levels such as Ultrathink still work when typed, but pickers and agents' option
// lists do not offer them.
export function selectableProviderOptionChoices(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
) {
  return descriptor.options.filter(
    (option) => !descriptor.promptInjectedValues?.includes(option.id),
  );
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

// Ultracode was a Claude effort level before it became its own toggle; that level ran at xhigh.
export function withLegacyUltracodeEffort<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: Selections,
): Selections | Array<ProviderOptionSelection> {
  if (
    getRawSelectionValueById(selections, "effort") !== "ultracode" ||
    !descriptors?.some(
      (descriptor) => descriptor.id === "ultracode" && descriptor.type === "boolean",
    )
  ) {
    return selections;
  }
  return [
    ...(selections ?? []).map((selection) =>
      selection.id === "effort" && selection.value === "ultracode"
        ? { id: "effort", value: "xhigh" }
        : selection,
    ),
    ...(getRawSelectionValueById(selections, "ultracode") === undefined
      ? [{ id: "ultracode", value: true }]
      : []),
  ];
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);
  const selections = withLegacyUltracodeEffort(baseDescriptors, input.selections);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

function getReportedOptionValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  if (
    !selection ||
    !reportedSelection ||
    selection.instanceId !== reportedSelection.instanceId ||
    selection.model !== reportedSelection.model ||
    selection.options?.some((option) => option.id === id)
  )
    return undefined;
  return getRawSelectionValueById(reportedSelection.options, id);
}

export function getProviderOptionStatedValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  return (
    getRawSelectionValueById(selection?.options, id) ??
    getReportedOptionValue(id, selection, reportedSelection)
  );
}

/** The variant choice that sends no variant; distinct from any variant name a provider defines. */
export const DEFAULT_VARIANT_CHOICE_ID = "t3:default";

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  const hasExplicitOption = selection?.options?.some((option) => option.id === descriptor.id);
  // Reported values are display-only; callers that build dispatch options omit this context.
  const reportedValue = getReportedOptionValue(descriptor.id, selection, reportedSelection);
  if (reportedValue !== undefined) return reportedValue;
  // Without an explicit variant none is sent, which is exactly the catalog's Default choice.
  if (
    descriptor.type === "select" &&
    descriptor.id === "variant" &&
    selection &&
    !hasExplicitOption &&
    descriptor.options.some((option) => option.id === DEFAULT_VARIANT_CHOICE_ID)
  ) {
    return DEFAULT_VARIANT_CHOICE_ID;
  }
  if (descriptor.id === "variant" && selection && !hasExplicitOption) return undefined;
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return (
    descriptor.options.find((option) => option.id === currentValue)?.label ??
    (getReportedOptionValue(descriptor.id, selection, reportedSelection) === "default"
      ? "Default"
      : descriptor.id === "variant"
        ? "Unknown"
        : undefined)
  );
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(
    withLegacyUltracodeEffort(descriptors, selections).map(({ id }) => id),
  );
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

export function codexModelFamily(slug: string): string {
  return slug.startsWith("openai.gpt-") ? slug.slice("openai.".length) : slug;
}

export function stripModelDisplayPrefix(label: string): string {
  const beforeRoute = label.split(/\s+·\s+/u, 1)[0]?.trim() || label;
  const afterChevron = beforeRoute.slice(beforeRoute.lastIndexOf("›") + 1).trim() || beforeRoute;
  const separator = Math.max(afterChevron.lastIndexOf("/"), afterChevron.lastIndexOf("\\")) + 1;
  return (afterChevron.slice(separator) || afterChevron).trim();
}

export function formatModelSlugName(slug: string): string {
  const separator = Math.max(slug.lastIndexOf("/"), slug.lastIndexOf("\\")) + 1;
  const name = slug.slice(separator) || slug;
  if (/^gpt-\d/i.test(name)) {
    return name.replace(/^gpt/i, "GPT").replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
  }
  if (!/^(claude-(opus|sonnet|haiku|fable)|gemini|grok|composer)-\d/i.test(name)) return name;
  return name
    .replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|\[|$)/i, "$1.$2")
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  readonly capabilities: ModelCapabilities | null;
}

const decodeCustomModelCapabilities = Schema.decodeUnknownOption(ModelCapabilities);

export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === "string"
        ? { slug: raw }
        : raw !== null && typeof raw === "object"
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === "string" ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : Option.getOrNull(decodeCustomModelCapabilities(record.capabilities));
    entries.push({
      slug,
      name,
      capabilities: capabilities
        ? createModelCapabilities({ optionDescriptors: capabilities.optionDescriptors ?? [] })
        : null,
    });
  }
  return entries;
}

export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}

function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

// A queued turn keeps its other explicit choices even if the catalog changed while offline.
export function normalizeQueuedCodexEffort(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  const effort = getModelSelectionStringOptionValue(selection, "reasoningEffort");
  if (!capabilities || !effort || !selection.options) return selection;
  const descriptor = capabilities.optionDescriptors?.find(({ id }) => id === "reasoningEffort");
  const value =
    descriptor?.type === "select" ? resolveDescriptorChoiceValue(descriptor, effort) : undefined;
  if (value === effort) return selection;
  const options = selection.options.filter(({ id }) => id !== "reasoningEffort");
  if (value) options.push({ id: "reasoningEffort", value });
  return createModelSelection(selection.instanceId, selection.model, options);
}

export function normalizeSelectionOptions(
  selection: ModelSelection,
  driver: string | undefined,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  if (!capabilities || !selection.options?.length || driver === "antigravity") return selection;
  let selections = selection.options;
  if (driver === "codex") {
    const saved = getModelSelectionStringOptionValue(selection, "serviceTier");
    const tier = capabilities.optionDescriptors?.find(({ id }) => id === "serviceTier");
    const wantsFast =
      saved === "fast" ||
      saved === "priority" ||
      (saved === undefined && getModelSelectionBooleanOptionValue(selection, "fastMode"));
    if (wantsFast && tier?.type === "select" && !tier.options.some(({ id }) => id === saved)) {
      const fast =
        tier.options.find(({ id }) => id === "fast" || id === "priority") ??
        tier.options.find(({ label }) => label === "Fast");
      if (fast) {
        selections = [
          ...selections.filter(({ id }) => id !== "serviceTier"),
          { id: "serviceTier", value: fast.id },
        ];
      }
    }
  }
  const options = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({ caps: capabilities, selections }),
    selections,
  );
  return options
    ? { ...selection, options }
    : { instanceId: selection.instanceId, model: selection.model };
}

/** A model picker's pick: re-picking the current model keeps its options, another model starts without any. */
export function pickModelSelection(
  current: ModelSelection | null | undefined,
  instanceId: ProviderInstanceId,
  model: string,
): ModelSelection {
  return current?.instanceId === instanceId && current.model === model
    ? current
    : createModelSelection(instanceId, model);
}

export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

// Command names allow any token without a second slash.
export const SLASH_COMMAND_PATTERN = /^\/[^\s/]+(?:\s|$)/u;

/**
 * Before further lines, the first line's indentation belongs to the code or outline they form, so
 * only leading blank lines go. A slash command only runs at the very start, so it is never indented.
 */
export function trimMessageText(text: string): string {
  const trimmed = text.replace(/^\s*\n/u, "").trimEnd();
  const body = trimmed.trimStart();
  return trimmed.includes("\n") && !SLASH_COMMAND_PATTERN.test(body) ? trimmed : body;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = trimMessageText(text);
  // Prefixing slash commands prevents Claude invocation.
  if (!trimmed || effort !== "ultrathink" || SLASH_COMMAND_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.trimStart().startsWith("Ultrathink:")) {
    return trimmed;
  }
  return `Ultrathink:\n${trimmed}`;
}
