import { RegistryContext } from "@effect/atom-react";
import {
  sortModelPartnerPresetsByMru,
  toThreadModelPartnerBinding,
} from "@t3tools/client-runtime/state/models";
import { modelPartnerBindingsEqual, type ModelPartnerAvailability } from "@t3tools/shared/model";
import { resolveDefaultModelPartnerId } from "@t3tools/shared/projectSettings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ModelPartnerPreset,
  ModelPartnerPresetId,
  ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react";
import { useContext } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import type { Thread } from "../../types";
import {
  type ModelPartnerCatalog,
  MODEL_PARTNER_READY,
  modelPartnerMissingModels,
  modelPartnerAvailability,
  modelPartnerSendBlock,
  modelPartnerSummary,
  resolveDraftModelPartner,
} from "./modelPartner.logic";
import { type ModelPartnerTarget, setModelPartnerOnTarget } from "./modelPartnerActions";
import { useModelPartnerEnvironmentStates } from "./useModelPartnerEnvironmentStates";

export interface ComposerModelPartner {
  /** This composer may pick a partner: a thread the person drives and can change. */
  readonly enabled: boolean;
  readonly activePartner: ThreadModelPartnerBinding | null;
  /** The draft follows the default partner rather than carrying a pick of its own. */
  readonly draftFollowsDefault: boolean;
  readonly availability: ModelPartnerAvailability;
  /** Whether a saved partner can run here now, read as the partner in use is. */
  readonly availabilityOf: (
    partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer"> | null,
  ) => ModelPartnerAvailability;
  /** Saved presets, the default first, then by last use. */
  readonly presets: ReadonlyArray<ModelPartnerPreset>;
  readonly defaultPresetId: ModelPartnerPresetId | null;
  /** What a send carries: nothing while the thread already runs this partner. */
  readonly sendPartner: ThreadModelPartnerBinding | null | undefined;
  /** Why a send is refused; null when it may go. */
  readonly sendBlock: ModelPartnerAvailability | null;
  /** `Implementer → Reviewer` for the partner in use. */
  readonly activeSummary: string | null;
  /** The off models an unavailable partner needs, when it needs any. */
  readonly unavailableModels: string | null;
  readonly selectPartner: (partner: ThreadModelPartnerBinding | null) => void;
  readonly selectPreset: (preset: ModelPartnerPreset) => void;
  /** A draft follows the default partner again. */
  readonly followDefault: () => void;
}

/**
 * The partner a composer's turns run with: what the draft picked or the thread holds, whether its
 * models are available, and what a send must carry or be refused for.
 */
export function useComposerModelPartner(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly activeThread: Thread | undefined;
  readonly projectId: ProjectId | null;
  readonly settings: UnifiedSettings;
  readonly catalog: ModelPartnerCatalog;
  readonly leadSelection: ModelSelection | null;
  readonly interactionMode: string | null | undefined;
  /** Whether this composer may pick a partner at all. */
  readonly canSelect: boolean;
}): ComposerModelPartner {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const draftPartner = useComposerDraftStore((state) =>
    typeof input.composerDraftTarget === "string"
      ? state.getComposerDraft(input.composerDraftTarget)?.modelPartner
      : undefined,
  );

  const isDraft = typeof input.composerDraftTarget === "string";
  const threadPartner = isDraft ? null : (input.activeThread?.source.modelPartner ?? null);
  const activePartner = isDraft
    ? resolveDraftModelPartner(draftPartner, input.settings, input.projectId)
    : threadPartner;
  const defaultPresetId = resolveDefaultModelPartnerId(input.settings, input.projectId);
  // Where no partner can be picked, none runs and none is refused, so their models are not read.
  const selectable = input.canSelect;
  const environmentState = useModelPartnerEnvironmentStates(
    selectable ? [activePartner, ...input.settings.modelPartners] : [],
  );
  const availabilityOf = (
    partner: Pick<ThreadModelPartnerBinding, "implementer" | "reviewer"> | null,
  ) =>
    selectable
      ? modelPartnerAvailability({
          partner,
          settings: input.settings,
          projectId: input.projectId,
          catalog: input.catalog,
          leadSelection: input.leadSelection,
          environmentState,
        })
      : MODEL_PARTNER_READY;
  const availability = availabilityOf(activePartner);
  const sendPartner = isDraft
    ? draftPartner
    : modelPartnerBindingsEqual(activePartner, threadPartner)
      ? undefined
      : activePartner;
  const sendBlock = modelPartnerSendBlock({
    enabled: selectable,
    partner: activePartner,
    availability,
    interactionMode: input.interactionMode,
  });
  const activeSummary =
    activePartner === null ? null : modelPartnerSummary(activePartner, input.catalog, m);
  const unavailableModels =
    availability.status === "unavailable"
      ? modelPartnerMissingModels(availability, input.catalog, m)
      : null;
  const target: ModelPartnerTarget | null = isDraft
    ? { kind: "draft", environmentId: input.environmentId, draftTarget: input.composerDraftTarget }
    : input.activeThread === undefined
      ? null
      : {
          kind: "thread",
          environmentId: input.activeThread.environmentId,
          threadId: input.activeThread.id,
        };

  const selectPartner = (partner: ThreadModelPartnerBinding | null) => {
    if (target === null || !selectable) return;
    void setModelPartnerOnTarget({ registry, target, modelPartner: partner, resolve: m });
  };
  const followDefault = () => {
    if (target?.kind !== "draft") return;
    void setModelPartnerOnTarget({ registry, target, modelPartner: undefined, resolve: m });
  };

  return {
    enabled: selectable,
    activePartner,
    draftFollowsDefault: isDraft && draftPartner === undefined,
    availability,
    availabilityOf,
    presets: sortModelPartnerPresetsByMru(input.settings.modelPartners, defaultPresetId),
    defaultPresetId,
    sendPartner,
    sendBlock,
    activeSummary,
    unavailableModels,
    selectPartner,
    selectPreset: (preset) => selectPartner(toThreadModelPartnerBinding(preset)),
    followDefault,
  };
}
