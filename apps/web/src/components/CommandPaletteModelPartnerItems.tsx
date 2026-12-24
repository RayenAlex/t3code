import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  sortModelPartnerPresetsByMru,
  toThreadModelPartnerBinding,
} from "@t3tools/client-runtime/state/models";
import { resolveDefaultModelPartnerId } from "@t3tools/shared/projectSettings";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ThreadModelPartnerBinding } from "@t3tools/contracts/modelPartner";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { HandshakeIcon } from "lucide-react";
import { useContext } from "react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  MODEL_PARTNER_REVIEW_TRIGGER_LABELS,
  isModelPartnerPresetActive,
  modelPartnerFixRoundsLabel,
  resolveDraftModelPartner,
  threadCanRunModelPartner,
} from "./chat/modelPartner.logic";
import { type ModelPartnerTarget, setModelPartnerOnTarget } from "./chat/modelPartnerActions";

const NO_SETTINGS = Atom.make<ServerSettings | null>(null);
const NO_THREAD = Atom.make<null>(null);
const PARTNER_SEARCH_TERMS = [
  "partner",
  "model partner",
  "reviewer",
  "implementer",
  "搭档",
  "模型搭档",
];

/** `Model partner` in the palette: a row that switches the open thread or draft to a preset or to solo. */
export function useCommandPaletteModelPartnerItems(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  /** The open thread; null while a draft is on screen. */
  readonly threadRef: ScopedThreadRef | null;
  readonly draftId: DraftId | null;
}): CommandPaletteSubmenuItem | null {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, threadRef, draftId } = input;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const settings = useAtomValue(
    environmentId === null ? NO_SETTINGS : serverEnvironment.settingsValueAtom(environmentId),
  );
  const thread = useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadShells.threadShellAtom(threadRef),
  );
  const draftPartner = useComposerDraftStore((state) =>
    draftId === null ? undefined : state.getComposerDraft(draftId)?.modelPartner,
  );

  if (
    settings === null ||
    environmentId === null ||
    !canOperate ||
    !threadCanRunModelPartner(thread ?? undefined) ||
    (thread === null && draftId === null)
  ) {
    return null;
  }
  const threadPartner = thread?.source.modelPartner ?? null;
  const defaultPresetId = resolveDefaultModelPartnerId(settings, input.projectId);
  const presets = sortModelPartnerPresetsByMru(settings.modelPartners, defaultPresetId);
  // A draft without a pick of its own runs the project's default partner.
  const activePartner =
    thread !== null
      ? threadPartner
      : resolveDraftModelPartner(draftPartner, settings, input.projectId);

  const apply = (partner: ThreadModelPartnerBinding | null) => {
    const target: ModelPartnerTarget | null =
      threadRef !== null
        ? {
            kind: "thread",
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }
        : draftId !== null
          ? { kind: "draft", environmentId, draftTarget: draftId }
          : null;
    if (target === null) return Promise.resolve();
    return setModelPartnerOnTarget({ registry, target, modelPartner: partner, resolve: m });
  };
  const current = (checked: boolean) =>
    checked ? (
      <span className="text-xs text-muted-foreground/70">
        <T context="the partner in use now">Current</T>
      </span>
    ) : undefined;
  const soloItem: CommandPaletteActionItem = {
    kind: "action",
    value: "model-partner:solo",
    title: gt`Solo`,
    description: gt`One model handles the whole turn`,
    searchTerms: ["solo", ...PARTNER_SEARCH_TERMS],
    icon: <HandshakeIcon className={ITEM_ICON_CLASS} />,
    titleTrailingContent: current(activePartner === null),
    run: () => apply(null),
  };
  const presetItems: ReadonlyArray<CommandPaletteActionItem> = presets.map((preset) => ({
    kind: "action",
    value: `model-partner:${preset.id}`,
    title: preset.name,
    description:
      preset.reviewer === null
        ? gt`No review step`
        : `${m(MODEL_PARTNER_REVIEW_TRIGGER_LABELS[preset.reviewTrigger])} · ${modelPartnerFixRoundsLabel(preset.maxFixRounds, m)}`,
    searchTerms: [preset.name, ...PARTNER_SEARCH_TERMS],
    icon: <HandshakeIcon className={ITEM_ICON_CLASS} />,
    titleTrailingContent: current(isModelPartnerPresetActive(preset, activePartner)),
    run: () => apply(toThreadModelPartnerBinding(preset)),
  }));

  return {
    kind: "submenu",
    value: "action:model-partner",
    searchTerms: PARTNER_SEARCH_TERMS,
    title: gt`Model partner`,
    icon: <HandshakeIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <HandshakeIcon className={ADDON_ICON_CLASS} />,
    groups: [
      { value: "model-partner", label: gt`Model partner`, items: [soloItem, ...presetItems] },
    ],
  };
}
