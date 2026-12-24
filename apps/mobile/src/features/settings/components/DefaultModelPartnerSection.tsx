import { sortModelPartnerPresetsByMru } from "@t3tools/client-runtime/state/models";
import type { ModelPartnerPresetId } from "@t3tools/contracts/modelPartner";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";

import { ListChoiceRow as SettingsChoiceRow } from "../../../components/ui/ListChoiceRow";
import { buildModelOptions } from "../../../lib/modelOptions";
import { environmentServerConfigsAtom } from "../../../state/server";
import {
  commonModelPartnerPresets,
  modelPartnerSummary,
  type ModelPartnerCatalog,
} from "../../threads/modelPartner.logic";
import type { ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";

/**
 * The model partner new threads start with. Solo is a value of its own, for an environment and for
 * a project: a project keeps its pick until it returns to the environment's default.
 */
export function DefaultModelPartnerSection(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  /** The selected targets disagree, so no one row is the value. */
  readonly mixed: boolean;
  readonly disabled: boolean;
  readonly trailing?: ReactNode;
  readonly onSelect: (partnerId: ModelPartnerPresetId | null) => void;
  /** Drops the project's own pick, so new threads take the environment's default again. */
  readonly onInherit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const reference = props.targets[0];
  if (reference === undefined) return null;
  const environmentConfig = configs.get(reference.environment.environmentId) ?? null;
  // Only a preset every selected environment holds, as it holds it, can be chosen for all of them.
  const presets = commonModelPartnerPresets(props.targets);
  const ordered = sortModelPartnerPresetsByMru(presets, reference.settings.defaultModelPartnerId);
  // An id whose preset is gone reads as solo everywhere else. One still on this environment is
  // named for what it is, though only some environments hold it.
  const allPresets = reference.settings.modelPartners;
  const selectedId =
    reference.settings.defaultModelPartnerId !== null &&
    allPresets.some((preset) => preset.id === reference.settings.defaultModelPartnerId)
      ? reference.settings.defaultModelPartnerId
      : null;
  const environmentDefaultId = reference.environment.serverConfig.settings.defaultModelPartnerId;
  const environmentDefault = reference.environment.serverConfig.settings.modelPartners.find(
    (preset) => preset.id === environmentDefaultId,
  );
  // With several environments selected and no partner shared by all, only solo can be set for all.
  const noSharedPartner = props.targets.length > 1 && presets.length === 0;
  const catalog: ModelPartnerCatalog = {
    providers: environmentConfig?.providers ?? [],
    modelOptions: buildModelOptions(environmentConfig, null, undefined, reference.projectId),
  };
  const inherit = {
    key: "inherit",
    label: gt({ context: "use the environment's default model partner" })`Use environment default`,
    description: environmentDefault?.name ?? gt`Solo`,
    selected: false,
    onPress: props.onInherit,
  };
  const rows = [
    ...(props.projectSelected ? [inherit] : []),
    {
      key: "solo",
      label: gt`Solo`,
      description: gt`One model handles the whole turn`,
      selected: !props.mixed && selectedId === null,
      onPress: () => props.onSelect(null),
    },
    ...ordered.map((preset) => ({
      key: preset.id,
      label: preset.name,
      description: modelPartnerSummary(preset, catalog, m),
      selected: !props.mixed && selectedId === preset.id,
      onPress: () => props.onSelect(preset.id),
    })),
  ];
  return (
    <SettingsSection
      title={gt`Default model partner`}
      footer={
        noSharedPartner
          ? gt`No model partner is saved on all of the selected environments. Select a single environment to pick one.`
          : props.projectSelected
            ? gt`The model partner new threads in this project start with.`
            : gt`The model partner new threads start with. Projects can override it.`
      }
      {...(props.trailing === undefined ? {} : { trailing: props.trailing })}
    >
      {rows.map((row, index) => (
        <SettingsChoiceRow
          key={row.key}
          label={row.label}
          description={row.description}
          selected={row.selected}
          separated={index > 0}
          disabled={props.disabled}
          onPress={row.onPress}
        />
      ))}
    </SettingsSection>
  );
}
