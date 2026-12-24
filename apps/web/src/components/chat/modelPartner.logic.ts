import {
  buildModelPartnerAvailableInstances,
  checkModelPartnerAvailability,
  formatModelPartnerCompactLabel,
  matchModelPartnerPreset,
  type ModelPartnerSlashCommand,
  parsePartnerSlashCommand,
  toThreadModelPartnerBinding,
} from "@t3tools/client-runtime/state/models";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  formatModelSlugName,
  type ModelPartnerAvailability,
  type ModelPartnerLinkedEnvironment,
  modelPartnerBindingsEqual,
} from "@t3tools/shared/model";
import { resolveEffectiveModelPartnerPreset } from "@t3tools/shared/projectSettings";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isModelPartnerEligibleThread,
  type ModelPartnerPreset,
  type ModelPartnerReviewTrigger,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { getLocale, type M, type Msg, msg, part, plural } from "gt-react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { getTriggerDisplayModelName, type ModelEsque } from "./providerIconUtils";

/** A preset as its editor holds it, before it has an id or a recorded last use. */
export type ModelPartnerPresetDraft = Omit<ModelPartnerPreset, "id" | "lastUsedAt">;

export interface ModelPartnerCatalog {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
}

export const MODEL_PARTNER_REVIEW_TRIGGER_LABELS: Record<ModelPartnerReviewTrigger, string | Msg> =
  {
    "on-code-change": msg("Reviews when code changed"),
    always: msg("Reviews every turn"),
    manual: msg("Reviews only when asked"),
  };

export const MODEL_PARTNER_READY: ModelPartnerAvailability = {
  status: "ready",
  missingRoles: [],
  sameModelWarning: false,
};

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

/** What this client can say of an environment a partner's role runs in. */
export type PartnerEnvironmentState = "connected" | "disconnected" | "unknown";

/** The environments a partner's model roles run in, each once. */
export function modelPartnerEnvironmentIds(
  partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer">,
): ReadonlyArray<EnvironmentId> {
  const environmentIds = new Set<EnvironmentId>();
  for (const target of [partner.implementer, partner.reviewer]) {
    if (target?.kind === "model" && target.environmentId !== undefined) {
      environmentIds.add(target.environmentId);
    }
  }
  return [...environmentIds];
}

/**
 * The environments a partner's roles run in, as far as this client can vouch for them. It speaks
 * only for environments it has: one it is connected to runs, one it is not does not. A partner
 * that names one it does not have is left to the server, which holds the links.
 */
export function modelPartnerLinkedEnvironments(
  partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer">,
  environmentState: (environmentId: EnvironmentId) => PartnerEnvironmentState,
): ReadonlyMap<EnvironmentId, ModelPartnerLinkedEnvironment> | undefined {
  const environmentIds = modelPartnerEnvironmentIds(partner);
  if (environmentIds.length === 0) return undefined;
  const linked = new Map<EnvironmentId, ModelPartnerLinkedEnvironment>();
  for (const environmentId of environmentIds) {
    const state = environmentState(environmentId);
    linked.set(
      environmentId,
      state === "connected"
        ? { connected: true }
        : state === "unknown"
          ? { connected: false, deferred: true }
          : { connected: false, reason: "unreachable" },
    );
  }
  return linked;
}

/**
 * Whether a partner's models can run now, read as the server reads it before a turn: an instance
 * switched on for the thread's project that is signed in and lists its model, an empty list
 * included, and a linked environment this client is connected to. Without a catalog nothing is
 * known to be missing: the server checks again before a turn starts.
 */
export function modelPartnerAvailability(input: {
  readonly partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer"> | null;
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId | null;
  readonly catalog: ModelPartnerCatalog | null;
  readonly leadSelection: ModelSelection | null;
  /** Without it a role on a linked environment is not judged here. */
  readonly environmentState?:
    | ((environmentId: EnvironmentId) => PartnerEnvironmentState)
    | undefined;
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

/** Names a model the way the model picker does; one its provider no longer lists shows its slug. */
export function modelPartnerModelLabel(
  catalog: ModelPartnerCatalog,
  selection: ModelSelection,
): string {
  const entry = catalog.instanceEntries.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const option = catalog.modelOptionsByInstance
    .get(selection.instanceId)
    ?.find(
      (candidate) =>
        candidate.slug === selection.model || candidate.aliases?.includes(selection.model),
    );
  return option
    ? getTriggerDisplayModelName(option, entry?.driverKind)
    : formatModelSlugName(selection.model);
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

/** `Implementer → Reviewer`; a partner without a reviewer shows its implementer alone. */
export function modelPartnerSummary(
  partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer">,
  catalog: ModelPartnerCatalog,
  resolve: M,
): string {
  return formatModelPartnerCompactLabel(
    { implementer: partner.implementer, reviewer: partner.reviewer, name: "" },
    (selection) => modelPartnerModelLabel(catalog, selection),
    resolve(msg({ context: "the thread's own model, which a partner role can name" })`Lead`),
  );
}

export interface ModelPartnerDescription {
  readonly summary: string;
  /** When the reviewer runs and how many fix rounds follow. */
  readonly detail: string;
}

export function describeModelPartner(
  partner: Pick<
    ThreadModelPartnerBinding,
    "implementer" | "reviewer" | "reviewTrigger" | "maxFixRounds"
  >,
  catalog: ModelPartnerCatalog,
  resolve: M,
): ModelPartnerDescription {
  return {
    summary: modelPartnerSummary(partner, catalog, resolve),
    detail:
      partner.reviewer === null
        ? resolve(msg("No review step"))
        : `${resolve(MODEL_PARTNER_REVIEW_TRIGGER_LABELS[partner.reviewTrigger])} · ${modelPartnerFixRoundsLabel(partner.maxFixRounds, resolve)}`,
  };
}

/** The models a partner needs that this environment cannot run now, each named with its role. */
export function modelPartnerMissingModels(
  availability: ModelPartnerAvailability,
  catalog: ModelPartnerCatalog,
  resolve: M,
): string {
  return formatConjunctionList(
    availability.missingRoles.map(({ role, selection }) =>
      resolve(
        msg`${{ role: resolve(role === "implementer" ? msg("implementer") : msg("reviewer")) }} (${{ model: modelPartnerModelLabel(catalog, selection) }})`,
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

/** Why a send must be refused, or null: the partner names a model this environment cannot run now. */
export function modelPartnerSendBlock(input: {
  readonly enabled: boolean;
  readonly partner: ThreadModelPartnerBinding | null;
  readonly availability: ModelPartnerAvailability;
  /** Plan mode keeps planning solo, so it never spends the partner's models. */
  readonly interactionMode: string | null | undefined;
}): ModelPartnerAvailability | null {
  if (
    !input.enabled ||
    input.partner === null ||
    input.interactionMode === "plan" ||
    input.availability.status !== "unavailable"
  ) {
    return null;
  }
  return input.availability;
}
