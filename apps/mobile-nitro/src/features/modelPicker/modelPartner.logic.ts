import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  buildModelPartnerAvailableInstances,
  checkModelPartnerAvailability,
  formatModelPartnerCompactLabel,
  formatModelSelectionOptionSummary,
  modelPartnerEnvironmentIds,
  modelPartnerLinkedEnvironments,
  type PartnerEnvironmentState,
  sortModelPartnerPresetsByMru,
  toThreadModelPartnerBinding,
} from "@t3tools/client-runtime/state/models";
import {
  formatModelSlugName,
  stripModelDisplayPrefix,
  type ModelPartnerRole,
  modelPartnerBindingsEqual,
  type ModelPartnerAvailability,
} from "@t3tools/shared/model";
import {
  resolveDefaultModelPartnerId,
  resolveEffectiveModelPartnerPreset,
} from "@t3tools/shared/projectSettings";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isModelPartnerEligibleThread,
  type ModelPartnerPreset,
  type ModelPartnerPresetId,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { ServerProvider } from "@t3tools/contracts/server";
import { type M, msg } from "gt-i18n";

/** What a picker lists: the environment's providers, and its rows, each naming its model as it shows it. */
export interface ModelPartnerCatalog {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly modelOptions: ReadonlyArray<{
    readonly label: string;
    readonly shortName?: string | undefined;
    readonly selection: ModelSelection;
  }>;
}

const PARTNER_READY: ModelPartnerAvailability = {
  status: "ready",
  missingRoles: [],
  unverifiedRoles: [],
  sameModelWarning: false,
};

const LEAD_LABEL = msg({ context: "the thread's own model, which a partner role can name" })`Lead`;
const ROLE_LABELS = {
  planner: msg("planner"),
  implementer: msg("implementer"),
  reviewer: msg("reviewer"),
} as const;
const QUICK_PICK_COUNT = 3;
const NO_PRESETS: ReadonlyArray<ModelPartnerPreset> = [];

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
    | null,
): boolean {
  // A shell carries its workflow origin as null where the contract leaves it out.
  return (
    thread === null ||
    isModelPartnerEligibleThread({ ...thread, workflowRun: thread.workflowRun ?? undefined })
  );
}

export { modelPartnerEnvironmentIds, type PartnerEnvironmentState };

/** Names a model the way the model picker does; remote or unlisted models avoid local catalog descriptors. */
function modelPartnerModelLabel(
  catalog: ModelPartnerCatalog,
  selection: ModelSelection,
  remote = false,
): string {
  if (remote) {
    const baseLabel = formatModelSlugName(selection.model);
    if (!selection.options || selection.options.length === 0) return baseLabel;
    const optionSummary = formatModelSelectionOptionSummary(selection);
    return optionSummary ? `${baseLabel} (${optionSummary})` : baseLabel;
  }
  const provider = catalog.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const model = provider?.models.find(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model),
  );
  // A picker row is keyed by its model's catalog slug, not by the alias a selection may name.
  const option = catalog.modelOptions.find(
    (candidate) =>
      candidate.selection.model === model?.slug &&
      candidate.selection.instanceId === selection.instanceId,
  );
  const baseLabel = stripModelDisplayPrefix(
    option
      ? (option.shortName ?? option.label)
      : formatModelSlugName(model?.slug ?? selection.model),
  );
  if (!selection.options || selection.options.length === 0) return baseLabel;
  const optionSummary = formatModelSelectionOptionSummary(
    selection,
    model?.capabilities?.optionDescriptors ?? [],
  );
  return optionSummary ? `${baseLabel} (${optionSummary})` : baseLabel;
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
      modelPartnerModelLabel(catalog, selection, environmentId !== undefined),
    resolve(LEAD_LABEL),
  );
}

/** The models a partner needs that this environment cannot run now, each named with its role. */
export function modelPartnerMissingModels(
  availability: ModelPartnerAvailability,
  catalog: ModelPartnerCatalog,
  locale: string,
  resolve: M,
): string {
  return formatConjunctionList(
    availability.missingRoles.map(({ role, selection, environmentId }) =>
      resolve(
        msg`${{ role: resolve(ROLE_LABELS[role]) }} (${{ model: modelPartnerModelLabel(catalog, selection, environmentId !== undefined) }})`,
      ),
    ),
    locale,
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

/**
 * Whether a partner's models can run now, read as the server reads it before a turn: a provider
 * switched on for the thread's project that is signed in and lists its model, an empty list
 * included, and a linked environment this client is connected to. Without a catalog nothing is
 * known to be missing: the server checks again before a turn starts.
 */
export function modelPartnerAvailability(input: {
  readonly partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer"> | null;
  readonly catalog: ModelPartnerCatalog | null;
  readonly leadSelection: ModelSelection | null;
  /** The environment's settings with the catalog's providers; without them no project override is read. */
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> | null;
  readonly projectId: ProjectId | null;
  /** Without it a role on a linked environment is not judged here. */
  readonly environmentState?:
    | ((environmentId: EnvironmentId) => PartnerEnvironmentState)
    | undefined;
  readonly roles?: ReadonlyArray<ModelPartnerRole> | undefined;
}): ModelPartnerAvailability {
  const { partner, catalog, settings } = input;
  if (partner === null || catalog === null) return PARTNER_READY;
  const linkedEnvironments =
    input.environmentState === undefined
      ? undefined
      : modelPartnerLinkedEnvironments(partner, input.environmentState);
  return checkModelPartnerAvailability({
    partner,
    availableInstances: buildModelPartnerAvailableInstances(
      catalog.providers.map((provider) => ({
        instanceId: provider.instanceId,
        enabled:
          provider.enabled &&
          (settings === null ||
            resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId)),
        ready:
          provider.installed &&
          provider.availability !== "unavailable" &&
          provider.auth.status !== "unauthenticated",
        status: provider.status,
        modelsPending: provider.modelsPending,
      })),
      new Map(catalog.providers.map((provider) => [provider.instanceId, provider.models])),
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

interface PendingPartnerChange {
  readonly binding: ThreadModelPartnerBinding | null;
  /** What the server held when the change was asked for. */
  readonly previous: ThreadModelPartnerBinding | null;
  readonly token: number;
  /** The server has answered, so the thread shows `binding` unless something else moved it. */
  readonly settled: boolean;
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

export type ModelPartnerQuickPick =
  | { readonly kind: "preset"; readonly preset: ModelPartnerPreset }
  | { readonly kind: "binding"; readonly binding: ThreadModelPartnerBinding };

export interface ModelPartnerPickerState {
  readonly activePartner: ThreadModelPartnerBinding | null;
  readonly picks: ReadonlyArray<ModelPartnerQuickPick>;
  readonly defaultPreset: ModelPartnerPreset | null;
  /** A draft without a pick of its own: it takes the project's default partner. */
  readonly followsDefault: boolean;
}

/**
 * What the partner section shows. A thread holds its partner; a draft's is undefined while it
 * follows the default, which the settings may not have loaded yet.
 */
export function resolveModelPartnerPickerState(input: {
  readonly settings:
    | Pick<ServerSettings, "modelPartners" | "defaultModelPartnerId" | "projectSettingsOverrides">
    | undefined;
  readonly projectId: ProjectId | null;
  readonly partner: ThreadModelPartnerBinding | null | undefined;
}): ModelPartnerPickerState {
  const { settings, partner } = input;
  const presets = settings?.modelPartners ?? NO_PRESETS;
  const defaultPresetId =
    settings === undefined ? null : resolveDefaultModelPartnerId(settings, input.projectId);
  const defaultPreset = presets.find((preset) => preset.id === defaultPresetId) ?? null;
  const activePartner =
    settings === undefined
      ? (partner ?? null)
      : resolveDraftModelPartner(partner, settings, input.projectId);
  return {
    activePartner,
    picks: modelPartnerQuickPicks(presets, defaultPresetId, activePartner),
    defaultPreset,
    followsDefault: partner === undefined,
  };
}

/**
 * The presets the picker offers first: the default, then the most recently used. A partner in use
 * that is not among them, or that a preset's later edit left behind, still shows as it runs, so
 * its thread can always be cleared to solo.
 */
export function modelPartnerQuickPicks(
  presets: ReadonlyArray<ModelPartnerPreset>,
  defaultPresetId: ModelPartnerPresetId | null,
  activePartner: ThreadModelPartnerBinding | null,
): ReadonlyArray<ModelPartnerQuickPick> {
  const recent = sortModelPartnerPresetsByMru(presets, defaultPresetId).slice(0, QUICK_PICK_COUNT);
  const picks: Array<ModelPartnerQuickPick> = recent.map((preset) => ({ kind: "preset", preset }));
  const activeShown =
    activePartner === null ||
    recent.some((preset) => isModelPartnerPresetActive(preset, activePartner));
  return activeShown ? picks : [...picks, { kind: "binding", binding: activePartner }];
}

/** Whether a quick pick is the partner in use: a preset by all it binds, a lone binding by what it runs. */
export function modelPartnerQuickPickIsActive(
  pick: ModelPartnerQuickPick,
  activePartner: ThreadModelPartnerBinding | null,
): boolean {
  if (activePartner === null) return false;
  return pick.kind === "preset"
    ? isModelPartnerPresetActive(pick.preset, activePartner)
    : modelPartnerBindingsEqual(pick.binding, activePartner);
}
