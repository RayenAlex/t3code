import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, XIcon } from "lucide-react";
import { useRef, useState, type ComponentProps } from "react";

import type { ComposerModelPicker } from "../../../components/chat/ComposerFooterControls";
import { resolveModelPickerSelectedModel } from "../../../components/chat/ModelPickerContent";
import { ProviderInstanceIcon } from "../../../components/chat/ProviderInstanceIcon";
import {
  getDisplayModelName,
  getTriggerDisplayModelName,
  type ModelEsque,
} from "../../../components/chat/providerIconUtils";
import type { TraitsSelectionInput } from "../../../components/chat/TraitsPicker";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../../components/ui/popover";
import { cn } from "../../../lib/utils";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../../providerInstances";
import { getProviderModelCapabilities } from "../../../providerModels";
import { useEnvironmentProviders } from "../../../state/environments";
import {
  EMPTY_SERVER_PROVIDERS,
  primaryServerSettingsAtom,
  serverEnvironment,
} from "../../../state/server";
import { ModelCatalog } from "../../model-picker/ModelCatalog";
import { ModelOptions, ModelTraitSummary } from "../../model-picker/ModelOptions";
import styles from "../../model-picker/modelPicker.module.css";
import type { ModelOptionEntry, ModelSpec } from "../schemas";

export interface SeatModelPickerProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly value: ModelSpec | undefined;
  readonly onChange: (next: ModelSpec | undefined) => void;
  readonly providerInstanceEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
  readonly allowClear?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly size?: "sm" | "xs" | undefined;
  readonly className?: string | undefined;
  readonly align?: "start" | "end" | undefined;
  readonly side?: "top" | "bottom" | undefined;
  readonly onOpenProviderSetup?: ((instanceId: ProviderInstanceId) => void) | undefined;
  readonly ariaLabel?: string | undefined;
}

type ComposerPickerProps = ComponentProps<typeof ComposerModelPicker>;

function toModelEsque(entry: ProviderInstanceEntry["models"][number]): ModelEsque {
  return {
    slug: entry.slug,
    name: entry.name,
    ...(entry.shortName !== undefined ? { shortName: entry.shortName } : {}),
    ...(entry.subProvider !== undefined ? { subProvider: entry.subProvider } : {}),
    ...(entry.aliases !== undefined ? { aliases: entry.aliases } : {}),
    ...(entry.isDefault !== undefined ? { isDefault: entry.isDefault } : {}),
    ...(entry.badge !== undefined ? { badge: entry.badge } : {}),
    ...(entry.isLegacy !== undefined ? { isLegacy: entry.isLegacy } : {}),
  };
}

function toProviderOptionSelections(
  options: ReadonlyArray<ModelOptionEntry> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (!options || options.length === 0) return undefined;
  const normalized: Array<ProviderOptionSelection> = [];
  for (const entry of options) {
    const id = entry.id.trim();
    if (!id) continue;
    if (typeof entry.value === "boolean") {
      normalized.push({ id, value: entry.value });
    } else if (typeof entry.value === "string" && entry.value.trim().length > 0) {
      normalized.push({ id, value: entry.value.trim() });
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

function mergePreservedModelOptions(
  knownIds: ReadonlySet<string>,
  existing: ReadonlyArray<ModelOptionEntry> | undefined,
  nextFromTraits: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ModelOptionEntry> | undefined {
  const preservedUnknown = (existing ?? []).filter((entry) => !knownIds.has(entry.id));
  const updatedKnown: Array<ModelOptionEntry> = (nextFromTraits ?? []).map((entry) => ({
    id: entry.id,
    value: entry.value,
  }));
  const merged = [...updatedKnown, ...preservedUnknown];
  return merged.length > 0 ? merged : undefined;
}

function formatFallbackOptionLabel(entry: ModelOptionEntry): string {
  return typeof entry.value === "boolean"
    ? `${entry.id}:${entry.value ? "on" : "off"}`
    : `${entry.id}:${entry.value}`;
}

export function SeatModelPicker(props: SeatModelPickerProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const providersByEnv = useEnvironmentProviders();
  const envSettings = useAtomValue(
    props.environmentId
      ? serverEnvironment.settingsValueAtom(props.environmentId)
      : primaryServerSettingsAtom,
  );

  const entries =
    props.providerInstanceEntries ??
    (props.environmentId !== null
      ? providerInstanceEntriesFor(
          providersByEnv.get(props.environmentId) ?? EMPTY_SERVER_PROVIDERS,
          envSettings ?? DEFAULT_SERVER_SETTINGS,
          props.projectId ?? null,
        )
      : []);

  const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>(
    entries.map((entry) => [entry.instanceId, entry.models.map(toModelEsque)]),
  );

  const fallbackEntry = entries.find((entry) => entry.enabled) ?? entries[0];
  const valueEntry = props.value
    ? entries.find((entry) => entry.instanceId === props.value?.instanceId)
    : undefined;
  const activeEntry = valueEntry ?? fallbackEntry;
  const activeInstanceId = (props.value?.instanceId ??
    activeEntry?.instanceId ??
    NO_PROVIDER_MODEL_SELECTION.instanceId) as ProviderInstanceId;
  const activeModel = props.value?.model ?? "";
  const normalizedOptions = toProviderOptionSelections(props.value?.options);

  const selectedModel = activeEntry
    ? resolveModelPickerSelectedModel({
        driverKind: activeEntry.driverKind,
        model: activeModel,
        options: modelOptionsByInstance.get(activeEntry.instanceId) ?? [],
      })
    : undefined;

  const selectedModelSelection: ModelSelection = {
    instanceId: activeInstanceId,
    model: activeModel,
    ...(normalizedOptions ? { options: normalizedOptions } : {}),
  };

  const pickerProps: ComposerPickerProps = {
    environmentId: props.environmentId,
    workspaceCwd: props.workspaceCwd ?? null,
    activeInstanceId,
    model: activeModel,
    lockedProvider: props.lockedProvider ?? null,
    lockedContinuationGroupKey: null,
    instanceEntries: entries,
    modelOptionsByInstance,
    multipleModelsEnabled: false,
    multipleModelSelections: null,
    selectedModelSelection,
    onMultipleModelSelectionsChange: () => {},
    onProviderModelSelect: () => {},
    disabled: Boolean(props.disabled),
    ...(props.onOpenProviderSetup ? { onOpenProviderSetup: props.onOpenProviderSetup } : {}),
  };

  const activeCaps = activeEntry
    ? getProviderModelCapabilities(activeEntry.models, activeModel, activeEntry.driverKind, false)
    : null;
  const activeDescriptors = activeCaps
    ? getProviderOptionDescriptors({ caps: activeCaps, selections: normalizedOptions })
    : [];
  const knownDescriptorIds = new Set(activeDescriptors.map((descriptor) => descriptor.id));

  const traitsInput: TraitsSelectionInput | null =
    activeEntry && activeModel
      ? {
          provider: activeEntry.driverKind,
          instanceId: activeEntry.instanceId,
          models: activeEntry.models,
          model: activeModel,
          modelOptions: normalizedOptions,
          allowPromptInjectedEffort: false,
          includePlanAgent: false,
          onModelOptionsChange: (nextOptions) => {
            const merged = mergePreservedModelOptions(
              knownDescriptorIds,
              props.value?.options,
              nextOptions,
            );
            props.onChange({
              instanceId: activeInstanceId,
              model: activeModel,
              ...(merged ? { options: merged } : {}),
            });
          },
        }
      : null;

  const focusEffort = () => {
    const target =
      popupRef.current?.querySelector<HTMLElement>("[role='slider']:not([aria-disabled='true'])") ??
      popupRef.current?.querySelector<HTMLElement>(
        "[data-dock-trait-focus]:not(:disabled):not([aria-disabled='true'])",
      );
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  };

  const handleCatalogSelect = (instanceId: ProviderInstanceId, model: string) => {
    if (props.disabled) return;
    const sameModel = props.value?.instanceId === instanceId && props.value.model === model;
    props.onChange({
      instanceId,
      model,
      ...(sameModel && props.value?.options ? { options: props.value.options } : {}),
    });
    window.requestAnimationFrame(focusEffort);
  };

  const choosePlaceholder = props.placeholder ?? gt`Choose model`;

  const displayLabel = props.value
    ? selectedModel
      ? getTriggerDisplayModelName(selectedModel, activeEntry?.driverKind)
      : props.value.model
    : choosePlaceholder;

  const accessibleModelLabel = props.value
    ? selectedModel
      ? getDisplayModelName(selectedModel)
      : props.value.model
    : choosePlaceholder;

  const unmappedOptions = (props.value?.options ?? []).filter(
    (entry) => !knownDescriptorIds.has(entry.id),
  );

  const buttonSize = props.size ?? "sm";

  return (
    <Popover modal open={open} onOpenChange={(nextOpen) => setOpen(nextOpen && !props.disabled)}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size={buttonSize}
            disabled={props.disabled}
            aria-label={props.ariaLabel ?? accessibleModelLabel}
            data-prd-seat-model-trigger=""
            className={cn("min-w-0 justify-between", props.className)}
          />
        }
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {valueEntry && (
            <ProviderInstanceIcon
              driverKind={valueEntry.driverKind}
              displayName={valueEntry.displayName}
              accentColor={valueEntry.accentColor}
              acpRegistryAgentId={valueEntry.acpRegistryAgentId}
              acpRegistryIconUrl={valueEntry.acpRegistryIconUrl}
              showBadge={shouldShowInstanceBadge(valueEntry, entries)}
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
              indicatorBackground="var(--background)"
            />
          )}
          <span
            data-prd-seat-model-label=""
            className={cn("min-w-0 truncate", !props.value && "text-muted-foreground")}
          >
            {displayLabel}
          </span>
          {traitsInput && <ModelTraitSummary input={traitsInput} display="label" size="xs" />}
          {unmappedOptions.length > 0 && (
            <span className="flex shrink-0 items-center gap-1">
              {unmappedOptions.map((opt) => (
                <Badge key={opt.id} size="sm" variant="outline">
                  {formatFallbackOptionLabel(opt)}
                </Badge>
              ))}
            </span>
          )}
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
      </PopoverTrigger>
      <PopoverPopup
        ref={popupRef}
        initialFocus={searchRef}
        align={props.align ?? "start"}
        side={props.side ?? "bottom"}
        collisionAvoidance={{ side: "shift", align: "shift" }}
        touchBackdrop
        padding="none"
        className="before:hidden"
        style={{ width: "min(26.5rem, calc(100dvw - 1.5rem))" }}
      >
        <div className={styles.modelPicker} data-prd-seat-model-popup="">
          <ModelCatalog
            picker={pickerProps}
            disabled={Boolean(props.disabled)}
            open={open}
            searchRef={searchRef}
            onSelect={handleCatalogSelect}
            onClose={() => setOpen(false)}
            onFocusEffort={focusEffort}
          />
          {traitsInput && (
            <ModelOptions
              key={`${activeInstanceId}:${activeModel}`}
              input={traitsInput}
              disabled={Boolean(props.disabled)}
              open={open}
            />
          )}
          <div className="flex items-center justify-between gap-2 border-t border-border/70 px-3 py-2">
            {props.allowClear && props.value !== undefined ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  props.onChange(undefined);
                  setOpen(false);
                }}
              >
                <XIcon className="size-3" />
                <T>Clear model</T>
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground">
                {props.value ? (
                  `${props.value.instanceId} · ${props.value.model}`
                ) : (
                  <T>Uses default fallback when unset</T>
                )}
              </span>
            )}
            <Button type="button" size="xs" variant="secondary" onClick={() => setOpen(false)}>
              <T>Done</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
