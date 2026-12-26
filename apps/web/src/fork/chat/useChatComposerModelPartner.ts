import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useState } from "react";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useEnvironmentScope } from "~/state/session";
import type { Thread } from "~/types";
import {
  threadCanRunModelPartner,
  type ModelPartnerCatalog,
} from "~/components/chat/modelPartner.logic";
import { useComposerModelPartner } from "~/components/chat/useComposerModelPartner";

export interface UseChatComposerModelPartnerInput {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly activeThread: Thread | undefined;
  readonly projectId: ProjectId | null;
  readonly settings: UnifiedSettings;
  readonly providerInstanceEntries: ModelPartnerCatalog["instanceEntries"];
  readonly modelOptionsByInstance: ModelPartnerCatalog["modelOptionsByInstance"];
  readonly leadSelection: ModelSelection;
  readonly canPickPartner: boolean;
}

export function useChatComposerModelPartner(input: UseChatComposerModelPartnerInput) {
  const canEditModelPartners = useEnvironmentScope(input.environmentId, AuthSettingsWriteScope);
  const [isComposerModelPartnerOpen, setIsComposerModelPartnerOpen] = useState(false);
  const composerModelPartner = useComposerModelPartner({
    environmentId: input.environmentId,
    composerDraftTarget: input.composerDraftTarget,
    activeThread: input.activeThread,
    projectId: input.projectId,
    settings: input.settings,
    catalog: {
      instanceEntries: input.providerInstanceEntries,
      modelOptionsByInstance: input.modelOptionsByInstance,
    },
    leadSelection: input.leadSelection,
    canSelect: input.canPickPartner && threadCanRunModelPartner(input.activeThread),
  });

  return {
    composerModelPartner,
    isComposerModelPartnerOpen,
    setIsComposerModelPartnerOpen,
    canEditModelPartners,
  };
}
