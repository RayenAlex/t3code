import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { modelPartnerBindingsEqual } from "@t3tools/shared/model";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerPreset,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type Msg, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import {
  createModelPartnerChangeTracker,
  type ModelPartnerPresetDraft,
} from "./modelPartner.logic";
import { toastManager } from "../ui/toast";

export type ModelPartnerTarget =
  | {
      readonly kind: "draft";
      readonly environmentId: EnvironmentId;
      readonly draftTarget: ComposerThreadTarget;
    }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    };

// A change outlives the composer that asked for it, so the next one is judged against the latest ask.
const partnerChanges = createModelPartnerChangeTracker();

/**
 * Binds a partner to a draft or to an existing thread. A draft also takes `undefined`, to follow
 * the default again. On a thread the server keeps the binding, so a save that fails is reported.
 */
export function setModelPartnerOnTarget(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly target: ModelPartnerTarget;
  readonly modelPartner: ThreadModelPartnerBinding | null | undefined;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { target, modelPartner } = input;
  if (target.kind === "draft") {
    useComposerDraftStore.getState().setModelPartner(target.draftTarget, modelPartner);
    return Promise.resolve();
  }
  if (modelPartner === undefined) return Promise.resolve();
  const current =
    input.registry.get(environmentThreadShells.threadShellAtom(target))?.source.modelPartner ??
    null;
  // The server treats an unchanged binding as a no-op. A change still on its way counts as made,
  // or a quick switch back to solo would be dropped and leave the thread on the first pick.
  if (modelPartnerBindingsEqual(modelPartner, partnerChanges.desired(target, current))) {
    return Promise.resolve();
  }
  const answered = partnerChanges.begin(target, modelPartner, current);
  return runAtomCommand(
    input.registry,
    threadEnvironment.setModelPartner,
    {
      environmentId: target.environmentId,
      input: { threadId: target.threadId, modelPartner },
    },
    { label: "change model partner", reportFailure: false },
  ).then((result) => {
    answered(result._tag === "Success");
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: input.resolve(msg("Could not change model partner")),
      description: thrownErrorMessage(squashAtomCommandFailure(result), input.resolve),
    });
  });
}

type PartnerSettings = Pick<ServerSettings, "modelPartners" | "defaultModelPartnerId">;
type PartnerSettingsPatch = Pick<ServerSettingsPatch, "modelPartners" | "defaultModelPartnerId">;

/** What the server answered a change with, until the loaded settings show it or have moved past it. */
interface Unmirrored {
  /** Each older state that may still arrive as a delayed push before `latest` lands. */
  older: ReadonlyArray<PartnerSettings>;
  latest: PartnerSettings;
  /** The exact snapshot reference held by the atom when this entry was recorded or last observed. */
  loadedRef: ServerSettings;
  unsubscribe: () => void;
}

// By registry: each holds its own loaded settings for the same environment.
const writeTails = new WeakMap<AtomRegistry.AtomRegistry, Map<EnvironmentId, Promise<void>>>();
const unmirrored = new WeakMap<AtomRegistry.AtomRegistry, Map<EnvironmentId, Unmirrored>>();

function samePartnerSettings(left: PartnerSettings, right: PartnerSettings): boolean {
  return (
    left.defaultModelPartnerId === right.defaultModelPartnerId &&
    Equal.equals(left.modelPartners, right.modelPartners)
  );
}

function clearUnmirrored(
  mirrors: Map<EnvironmentId, Unmirrored>,
  environmentId: EnvironmentId,
): void {
  const pending = mirrors.get(environmentId);
  if (pending === undefined) return;
  mirrors.delete(environmentId);
  pending.unsubscribe();
}

function reconcileUnmirrored(
  mirrors: Map<EnvironmentId, Unmirrored>,
  environmentId: EnvironmentId,
  pending: Unmirrored,
  loaded: ServerSettings | null,
): PartnerSettings | null {
  if (loaded === null) {
    clearUnmirrored(mirrors, environmentId);
    return null;
  }
  if (loaded === pending.loadedRef) return pending.latest;
  // Once the push matching our latest answer lands (or any state outside our older pushes arrives),
  // drop the cached reply immediately so a later external ABA revert cannot resurrect old presets.
  if (
    samePartnerSettings(loaded, pending.latest) ||
    !pending.older.some((seen) => samePartnerSettings(seen, loaded))
  ) {
    clearUnmirrored(mirrors, environmentId);
    return loaded;
  }
  pending.loadedRef = loaded;
  return pending.latest;
}

/** Runs `change` once the changes already asked for in this environment have settled. */
function afterEarlierChanges<A>(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  change: () => Promise<A>,
): Promise<A> {
  const tails = writeTails.get(registry) ?? new Map<EnvironmentId, Promise<void>>();
  writeTails.set(registry, tails);
  // One that failed must not hold back the next.
  const run = (tails.get(environmentId) ?? Promise.resolve()).then(change);
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(environmentId, tail);
  void tail.then(() => {
    if (tails.get(environmentId) === tail) tails.delete(environmentId);
  });
  return run;
}

/** The presets a change starts from, or null until the environment's settings have loaded. */
function currentPartnerSettings(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): PartnerSettings | null {
  const settings = registry.get(serverEnvironment.settingsValueAtom(environmentId));
  const mirrors = unmirrored.get(registry);
  if (settings === null) {
    if (mirrors !== undefined) clearUnmirrored(mirrors, environmentId);
    return null;
  }
  const pending = mirrors?.get(environmentId);
  if (mirrors === undefined || pending === undefined) return settings;
  return reconcileUnmirrored(mirrors, environmentId, pending, settings);
}

function rememberUnmirrored(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  base: PartnerSettings,
  answer: PartnerSettings,
): void {
  const atom = serverEnvironment.settingsValueAtom(environmentId);
  const loaded = registry.get(atom);
  const mirrors = unmirrored.get(registry) ?? new Map<EnvironmentId, Unmirrored>();
  unmirrored.set(registry, mirrors);
  if (loaded === null || samePartnerSettings(loaded, answer)) {
    clearUnmirrored(mirrors, environmentId);
    return;
  }
  const existing = mirrors.get(environmentId);
  if (existing !== undefined) {
    existing.older = [...existing.older, base];
    existing.latest = answer;
    existing.loadedRef = loaded;
    return;
  }
  const entry: Unmirrored = {
    older: [base],
    latest: answer,
    loadedRef: loaded,
    unsubscribe: () => {},
  };
  mirrors.set(environmentId, entry);
  const unsubscribe = registry.subscribe(atom, (next) => {
    if (mirrors.get(environmentId) !== entry) return;
    reconcileUnmirrored(mirrors, environmentId, entry, next);
  });
  if (mirrors.get(environmentId) === entry) {
    entry.unsubscribe = unsubscribe;
  } else {
    unsubscribe();
  }
}

type PartnerChangeResult = PartnerSettingsPatch | { readonly error: string | Msg };

/**
 * Changes the environment's presets once the changes already asked for there have settled, and
 * resolves with what the server then held, or says why it could not and rejects.
 */
function writeModelPartners(
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly environmentId: EnvironmentId;
    /** Names the change that failed, as the toast's title. */
    readonly failureTitle: string | Msg;
    readonly resolve: MessageResolver;
  },
  options: { readonly label: string; readonly reportFailure: false },
  change: (settings: PartnerSettings) => PartnerChangeResult,
): Promise<PartnerSettings> {
  const { registry, environmentId } = input;
  return afterEarlierChanges(registry, environmentId, () => {
    // Read here, not when asked: a change settled since may have replaced the presets.
    const base = currentPartnerSettings(registry, environmentId);
    if (base === null) {
      toastManager.add({
        type: "error",
        title: input.resolve(input.failureTitle),
        description: input.resolve(msg("This environment's settings have not loaded yet.")),
      });
      return Promise.reject(new Error("Model partner settings are not loaded"));
    }
    const nextPatch = change(base);
    if ("error" in nextPatch) {
      const description = input.resolve(nextPatch.error);
      toastManager.add({
        type: "error",
        title: input.resolve(input.failureTitle),
        description,
      });
      return Promise.reject(new Error(description));
    }
    const atom = serverEnvironment.settingsValueAtom(environmentId);
    const loadedBeforeSend = registry.get(atom);
    const seenDuringSend: Array<ServerSettings | null> = [];
    let lastObserved = loadedBeforeSend;
    const stopObserving = registry.subscribe(atom, (next) => {
      if (next === lastObserved) return;
      lastObserved = next;
      seenDuringSend.push(next);
    });
    const expectedOlder = unmirrored.get(registry)?.get(environmentId)?.older ?? [];
    return runAtomCommand(
      registry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: nextPatch } },
      options,
    )
      .then((result) => {
        stopObserving();
        if (result._tag === "Success") {
          const answer: PartnerSettings = {
            modelPartners: result.value.modelPartners,
            defaultModelPartnerId: result.value.defaultModelPartnerId,
          };
          const answerAlreadyMirroredOrSuperseded = seenDuringSend.some(
            (snapshot) =>
              snapshot === null ||
              samePartnerSettings(snapshot, answer) ||
              (!samePartnerSettings(snapshot, base) &&
                !expectedOlder.some((older) => samePartnerSettings(older, snapshot))),
          );
          if (answerAlreadyMirroredOrSuperseded) {
            const mirrors = unmirrored.get(registry);
            if (mirrors !== undefined) clearUnmirrored(mirrors, environmentId);
          } else {
            rememberUnmirrored(registry, environmentId, base, answer);
          }
          return answer;
        }
        const error = squashAtomCommandFailure(result);
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: input.resolve(input.failureTitle),
            description: thrownErrorMessage(error, input.resolve),
          });
        }
        return Promise.reject(error);
      })
      .finally(stopObserving);
  });
}

/** Adds a preset, or replaces `previous` with the edited one, and resolves with what was saved. */
export function saveModelPartnerPreset(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  /** The preset being edited; null adds a new one. */
  readonly previous: ModelPartnerPreset | null;
  readonly draft: ModelPartnerPresetDraft;
  readonly resolve: MessageResolver;
}): Promise<ModelPartnerPreset> {
  const { previous } = input;
  const saved: ModelPartnerPreset = {
    ...input.draft,
    id: previous?.id ?? ModelPartnerPresetId.make(`partner-${randomUUID()}`),
    ...(previous?.lastUsedAt === undefined ? {} : { lastUsedAt: previous.lastUsedAt }),
  };
  return writeModelPartners(
    {
      registry: input.registry,
      environmentId: input.environmentId,
      failureTitle: msg("Model partner not saved"),
      resolve: input.resolve,
    },
    { label: "save model partner", reportFailure: false },
    (settings) => {
      if (previous === null) {
        return { modelPartners: [...settings.modelPartners, saved] };
      }
      if (!settings.modelPartners.some((candidate) => candidate.id === saved.id)) {
        return { error: msg("This model partner was removed before your changes were saved.") };
      }
      return {
        modelPartners: settings.modelPartners.map((candidate) =>
          candidate.id === saved.id ? saved : candidate,
        ),
      };
    },
  ).then(() => saved);
}

/** Removes a preset, and a default that named it, or says why it could not and rejects. */
export function deleteModelPartnerPreset(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly preset: ModelPartnerPreset;
  readonly resolve: MessageResolver;
}): Promise<void> {
  return writeModelPartners(
    {
      registry: input.registry,
      environmentId: input.environmentId,
      failureTitle: msg("Model partner not removed"),
      resolve: input.resolve,
    },
    { label: "remove model partner", reportFailure: false },
    (settings) => ({
      modelPartners: settings.modelPartners.filter((candidate) => candidate.id !== input.preset.id),
      // A default that named it would read as solo; say so instead of leaving a dangling id.
      ...(settings.defaultModelPartnerId === input.preset.id
        ? { defaultModelPartnerId: null }
        : {}),
    }),
  ).then(() => undefined);
}
