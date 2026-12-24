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
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";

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

function readModelPartners(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): ReadonlyArray<ModelPartnerPreset> | null {
  return registry.get(serverEnvironment.settingsValueAtom(environmentId))?.modelPartners ?? null;
}

/** Writes the environment's presets, or says why it could not and rejects. */
function writeModelPartners(
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly environmentId: EnvironmentId;
    readonly presets: ReadonlyArray<ModelPartnerPreset>;
    readonly resolve: MessageResolver;
  },
  options: { readonly label: string; readonly reportFailure: false },
): Promise<void> {
  return runAtomCommand(
    input.registry,
    serverEnvironment.updateSettings,
    {
      environmentId: input.environmentId,
      input: { patch: { modelPartners: [...input.presets] } },
    },
    options,
  ).then((result) => {
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: input.resolve(msg("Model partner not saved")),
        description: thrownErrorMessage(error, input.resolve),
      });
    }
    return Promise.reject(error);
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
  const presets = readModelPartners(input.registry, input.environmentId);
  if (presets === null) {
    toastManager.add({
      type: "error",
      title: input.resolve(msg("Model partner not saved")),
      description: input.resolve(msg("This environment's settings have not loaded yet.")),
    });
    return Promise.reject(new Error("Model partner settings are not loaded"));
  }
  return writeModelPartners(
    {
      registry: input.registry,
      environmentId: input.environmentId,
      presets:
        previous === null
          ? [...presets, saved]
          : presets.map((candidate) => (candidate.id === saved.id ? saved : candidate)),
      resolve: input.resolve,
    },
    { label: "save model partner", reportFailure: false },
  ).then(() => saved);
}
