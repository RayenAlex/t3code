import { Fragment, type ComponentType } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type EnvironmentId,
  ProviderInstanceId,
  type ProviderSettingsFormOption,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { mSource, msg, T, useGT, useMessages, type Msg } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, type ProviderInstanceEntry } from "../../providerInstances";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { ModelEsque } from "../chat/providerIconUtils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import type {
  ProviderSettingsFieldModel,
  ProviderSettingsFieldRowProps,
  ProviderSettingsFormProps,
  SettingsFormDefinition,
} from "./ProviderSettingsForm";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";

export interface DeriveProviderSettingsFieldsOptions {
  readonly antigravityOfficialModels?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly hasRelayProviderPicker?: boolean | undefined;
}

export interface AntigravityRelayFormContext {
  readonly officialModels: ReadonlyArray<ProviderSettingsFormOption>;
  readonly providers: ReadonlyArray<ServerProvider>;
}

const ANTIGRAVITY_RELAY_MODEL_PREFIX = "t3-agy-relay-";
const ANTIGRAVITY_ORCHESTRATOR_SLUG = /(?:^|-)orchestrator(?:$|-)/i;
const ANTIGRAVITY_ORCHESTRATOR_NAME = /^orchestrator\b/i;
const RELAY_SUPPORTED_AGENT_DRIVERS = new Set(["claudeAgent", "codex", "antigravity", "grok"]);

export const ANTIGRAVITY_RELAY_FIELD_TEXT: ReadonlyMap<string, string | Msg> = new Map([
  ["Orchestrator relay", msg("Orchestrator relay")],
  [
    "Experimental. Use a separate Antigravity instance and sign in to Google again.",
    msg("Experimental. Use a separate Antigravity instance and sign in to Google again."),
  ],
  ["External only", msg("External only")],
  ["Google + external (advanced)", msg("Google + external (advanced)")],
  ["External API", msg("External API")],
  ["Google account catalog", msg("Google account catalog")],
  ["Connected T3 agent", msg("Connected T3 agent")],
  ["Chat Completions", msg("Chat Completions")],
  ["Responses", msg("Responses")],
  ["Planner source", msg("Planner source")],
  ["Planner model ID", msg("Planner model ID")],
  ["Planner API base URL", msg("Planner API base URL")],
  ["Planner API key", msg("Planner API key")],
  ["Planner API format", msg("Planner API format")],
  ["Planner reasoning effort", msg("Planner reasoning effort")],
  ["Executor source", msg("Executor source")],
  ["Executor agent", msg("Executor agent")],
  ["Executor model ID", msg("Executor model ID")],
  ["Executor API base URL", msg("Executor API base URL")],
  ["Executor API key", msg("Executor API key")],
  ["Executor API format", msg("Executor API format")],
  ["Executor reasoning effort", msg("Executor reasoning effort")],
]);

function readConfigString(config: unknown, key: string): string {
  if (config === null || typeof config !== "object") return "";
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function isAntigravityRelayInstance(
  entry: ProviderInstanceEntry,
  settings: Pick<UnifiedSettings, "providerInstances">,
): boolean {
  if (entry.driverKind !== "antigravity") return false;
  const config = settings.providerInstances?.[entry.instanceId]?.config;
  const mode = readConfigString(config, "relayMode");
  if (mode === "external-only" || mode === "mixed") return true;
  return (
    entry.models.length > 0 &&
    entry.models.every((model) => model.slug.startsWith(ANTIGRAVITY_RELAY_MODEL_PREFIX))
  );
}

function hasClaudeDirectEndpointEnv(
  instanceId: ProviderInstanceId,
  settings: Pick<UnifiedSettings, "providerInstances">,
): boolean {
  const variables = settings.providerInstances?.[instanceId]?.environment;
  if (!variables) return false;
  return variables.some(
    (variable) =>
      (variable.name === "ANTHROPIC_BASE_URL" ||
        variable.name === "ANTHROPIC_API_KEY" ||
        variable.name === "ANTHROPIC_AUTH_TOKEN") &&
      (typeof variable.value !== "string" || variable.value.trim().length > 0),
  );
}

function antigravityReasoningChoices(
  model: ServerProvider["models"][number],
): ReadonlyArray<{ readonly id: string; readonly label: string }> {
  const reasoning = model.capabilities?.optionDescriptors?.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        descriptor.id === "thought_level" ||
        descriptor.id === "thinking_level"),
  );
  if (reasoning?.type !== "select" || reasoning.options.length === 0) return [];
  return reasoning.options
    .filter((choice) => !choice.id.startsWith("_t3/"))
    .map((choice) => ({ id: choice.id, label: choice.label }));
}

function isAntigravityStandaloneModel(model: ServerProvider["models"][number]): boolean {
  return !(
    model.isCustom ||
    model.slug === ANTIGRAVITY_DEFAULT_MODEL ||
    model.slug.startsWith(ANTIGRAVITY_RELAY_MODEL_PREFIX) ||
    ANTIGRAVITY_ORCHESTRATOR_SLUG.test(model.slug) ||
    ANTIGRAVITY_ORCHESTRATOR_NAME.test(model.name)
  );
}

function expandAntigravityStandaloneModels(
  modelGroups: ReadonlyArray<ReadonlyArray<ServerProvider["models"][number]>>,
): ReadonlyArray<{ readonly slug: string; readonly name: string }> {
  const models = new Map<
    string,
    { name: string; choices: ReadonlyArray<{ readonly id: string; readonly label: string }> }
  >();
  for (const group of modelGroups) {
    for (const model of group) {
      if (!isAntigravityStandaloneModel(model)) continue;
      const choices = antigravityReasoningChoices(model);
      const existing = models.get(model.slug);
      if (existing === undefined) {
        models.set(model.slug, { name: model.name, choices });
      } else if (existing.choices.length === 0 && choices.length > 0) {
        models.set(model.slug, { name: existing.name, choices });
      }
    }
  }
  const seen = new Set<string>();
  const expanded: Array<{ readonly slug: string; readonly name: string }> = [];
  for (const [slug, entry] of models) {
    if (entry.choices.length === 0) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      expanded.push({ slug, name: entry.name });
      continue;
    }
    for (const choice of entry.choices) {
      const expandedSlug = slug.endsWith(`-${choice.id}`) ? slug : `${slug}-${choice.id}`;
      if (seen.has(expandedSlug)) continue;
      seen.add(expandedSlug);
      expanded.push({ slug: expandedSlug, name: `${entry.name} (${choice.label})` });
    }
  }
  return expanded;
}

function antigravityStandalonePickerModels(
  entry: ProviderInstanceEntry,
  selectedModel: string | null | undefined,
): ReadonlyArray<ModelEsque> {
  const models: ModelEsque[] = [...expandAntigravityStandaloneModels([entry.models])];
  const trimmedSelected = selectedModel?.trim();
  if (trimmedSelected && !models.some((model) => model.slug === trimmedSelected)) {
    models.unshift({
      slug: trimmedSelected,
      name: trimmedSelected,
      isUnavailable: true,
    });
  }
  return models;
}

export function deriveAntigravityOfficialRelayModelOptions(
  providers: ReadonlyArray<ServerProvider>,
  preferredInstanceId?: ProviderInstanceId,
): ReadonlyArray<ProviderSettingsFormOption> {
  const matching = providers.filter(
    (provider) =>
      provider.driver === "antigravity" &&
      (provider.auth.type === undefined || provider.auth.type === "oauth-personal"),
  );
  const ordered =
    preferredInstanceId === undefined
      ? matching
      : [
          ...matching.filter((provider) => provider.instanceId === preferredInstanceId),
          ...matching.filter((provider) => provider.instanceId !== preferredInstanceId),
        ];
  return expandAntigravityStandaloneModels(ordered.map((provider) => provider.models)).map(
    ({ slug, name }) => ({ value: slug, label: name }),
  );
}

export function deriveAntigravityRelayProviderPickerData(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly settings: UnifiedSettings;
  readonly relayMode: string;
  readonly ownerInstanceId?: ProviderInstanceId | undefined;
  readonly selectedInstanceId?: ProviderInstanceId | undefined;
  readonly selectedModel?: string | undefined;
  readonly resolve?: MessageResolver | undefined;
}): {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
} {
  const resolve = input.resolve ?? mSource;
  const isTextGenerator = (instanceId: ProviderInstanceId) =>
    Object.hasOwn(input.settings.textGenerators ?? {}, instanceId);
  const instanceEntries = input.entries.filter((entry) => {
    if (input.ownerInstanceId !== undefined && entry.instanceId === input.ownerInstanceId) {
      return false;
    }
    if (isAntigravityRelayInstance(entry, input.settings)) {
      return false;
    }
    const isSelected = entry.instanceId === input.selectedInstanceId;
    if (!entry.enabled && !isSelected) return false;
    if (isTextGenerator(entry.instanceId)) return true;
    if (RELAY_SUPPORTED_AGENT_DRIVERS.has(entry.driverKind)) return true;
    return isSelected;
  });

  const entriesById = new Map(instanceEntries.map((entry) => [entry.instanceId, entry] as const));
  const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>();
  for (const entry of instanceEntries) {
    const selectedForEntry =
      entry.instanceId === input.selectedInstanceId ? input.selectedModel : null;
    if (entry.driverKind === "antigravity" && !isTextGenerator(entry.instanceId)) {
      modelOptionsByInstance.set(
        entry.instanceId,
        antigravityStandalonePickerModels(entry, selectedForEntry),
      );
      continue;
    }
    modelOptionsByInstance.set(
      entry.instanceId,
      getAppModelOptionsForInstance(input.settings, entry, selectedForEntry),
    );
  }

  const getModelDisabledReason = (
    instanceId: ProviderInstanceId,
    _model: string,
  ): string | null => {
    const entry = entriesById.get(instanceId);
    if (!entry) return null;
    if (!entry.enabled) {
      return resolve(msg("Enable this provider instance in Settings to use it."));
    }
    if (isTextGenerator(instanceId)) return null;
    if (!RELAY_SUPPORTED_AGENT_DRIVERS.has(entry.driverKind)) {
      return resolve(
        msg("This provider does not expose a direct model API for Orchestrator relay."),
      );
    }
    if (
      entry.driverKind === "claudeAgent" &&
      entry.snapshot.auth.status === "authenticated" &&
      entry.snapshot.auth.type !== "customEndpoint" &&
      entry.snapshot.auth.type !== "apiKey" &&
      !hasClaudeDirectEndpointEnv(instanceId, input.settings)
    ) {
      return resolve(msg("Requires a Claude API key or custom API endpoint."));
    }
    if (entry.driverKind === "antigravity") {
      if (entry.snapshot.auth.type === "agent-platform") {
        return resolve(msg("Use a Google account or Gemini API key Antigravity instance."));
      }
      if (input.relayMode === "external-only" && entry.snapshot.auth.type !== "gemini-api-key") {
        return resolve(
          msg(
            "Switch Orchestrator relay to Google + external to use a Google account Antigravity instance.",
          ),
        );
      }
    }
    return null;
  };

  return { instanceEntries, modelOptionsByInstance, getModelDisabledReason };
}

export function shouldHideAntigravityRelayField(
  driverKind: SettingsFormDefinition["driverKind"],
  key: string,
  value: unknown,
  fieldOptions?: DeriveProviderSettingsFieldsOptions,
): boolean {
  if (
    driverKind !== "antigravity" ||
    !key.startsWith("relay") ||
    key === "relayMode" ||
    value === undefined
  ) {
    return false;
  }
  const mode = readConfigString(value, "relayMode");
  if (mode !== "external-only" && mode !== "mixed") return true;
  if (key === "relayPlannerSource" && mode !== "mixed") return true;
  const isPlanner = key.startsWith("relayPlanner");
  const roleSource = isPlanner ? "relayPlannerSource" : "relayExecutorSource";
  const sourceValue = readConfigString(value, roleSource);
  if (key === "relayExecutorInstanceId") {
    if (sourceValue !== "provider" || fieldOptions?.hasRelayProviderPicker === true) {
      return true;
    }
  }
  if (
    mode === "mixed" &&
    sourceValue === "official" &&
    !key.endsWith("Model") &&
    !key.endsWith("Source")
  ) {
    return true;
  }
  if (
    !isPlanner &&
    sourceValue === "provider" &&
    key !== "relayExecutorSource" &&
    key !== "relayExecutorInstanceId" &&
    key !== "relayExecutorModel" &&
    key !== "relayExecutorEffort"
  ) {
    return true;
  }
  return false;
}

export function applyAntigravityRelayFieldOverrides(
  driverKind: SettingsFormDefinition["driverKind"],
  field: ProviderSettingsFieldModel,
  value: unknown,
  resolve: MessageResolver,
  fieldOptions?: DeriveProviderSettingsFieldsOptions,
): ProviderSettingsFieldModel {
  if (driverKind !== "antigravity" || value === undefined) return field;
  const relayMode = readConfigString(value, "relayMode");

  if (field.key === "relayExecutorSource" && relayMode === "external-only" && field.options) {
    return {
      ...field,
      options: field.options.filter((option) => option.value !== "official"),
    };
  }

  if (
    (relayMode === "mixed" || relayMode === "external-only") &&
    field.key === "relayExecutorModel" &&
    readConfigString(value, "relayExecutorSource") === "provider"
  ) {
    return {
      ...field,
      label: resolve(msg("Executor model")),
      description: resolve(
        msg(
          "Choose a model from a connected Claude (API key or custom endpoint), Codex, Antigravity, Grok, or model API provider.",
        ),
      ),
    };
  }

  const isOfficialRelayModel =
    relayMode === "mixed" &&
    ((field.key === "relayPlannerModel" &&
      readConfigString(value, "relayPlannerSource") === "official") ||
      (field.key === "relayExecutorModel" &&
        readConfigString(value, "relayExecutorSource") === "official"));
  const officialModelOptions =
    isOfficialRelayModel && (fieldOptions?.antigravityOfficialModels?.length ?? 0) > 0
      ? fieldOptions!.antigravityOfficialModels!
      : undefined;
  if (officialModelOptions === undefined) return field;

  const currentOfficialModel = readConfigString(value, field.key);
  const resolvedOfficialOptions =
    currentOfficialModel.length > 0 &&
    !officialModelOptions.some((option) => option.value === currentOfficialModel)
      ? [{ value: currentOfficialModel, label: currentOfficialModel }, ...officialModelOptions]
      : officialModelOptions;
  return {
    ...field,
    control: "select",
    placeholder: resolve(msg("Choose a model")),
    options: resolvedOfficialOptions,
    allowEmptyOption: true,
  };
}

export function applyAntigravityRelayConfigReset(
  base: Record<string, unknown>,
  fieldKey: string,
  value: string,
): void {
  if (fieldKey === "relayExecutorSource" && value !== "provider") {
    delete base.relayExecutorInstanceId;
  }
}

function isAntigravityRelayProviderExecutorField(fieldKey: string, value: unknown): boolean {
  return (
    fieldKey === "relayExecutorModel" &&
    readConfigString(value, "relayExecutorSource") === "provider"
  );
}

function resolveAntigravityRelayFieldManagedReason(
  managed: ProviderSettingsFormProps["managed"],
  fieldKey: string,
  useRelayProviderPicker: boolean,
): string | undefined {
  if (!managed) return undefined;
  if (useRelayProviderPicker) {
    return managed.keys.has("relayExecutorModel") || managed.keys.has("relayExecutorInstanceId")
      ? managed.reason
      : undefined;
  }
  return managed.keys.has(fieldKey) ? managed.reason : undefined;
}

function AntigravityRelayExecutorModelField({
  field,
  value,
  idPrefix,
  variant,
  onChange,
  managedReason,
  environmentId,
  instanceId,
  providers,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly variant: ProviderSettingsFormProps["variant"];
  readonly onChange: ProviderSettingsFormProps["onChange"];
  readonly managedReason?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const relayMode = readConfigString(value, "relayMode");
  const rawInstanceId = readConfigString(value, "relayExecutorInstanceId");
  const selectedInstanceId = rawInstanceId ? ProviderInstanceId.make(rawInstanceId) : undefined;
  const selectedModel = readConfigString(value, "relayExecutorModel");
  const targets = useTextGenerationTargets({
    environmentId,
    settings,
    providers,
    projectId: null,
    selections:
      selectedInstanceId && selectedModel
        ? [{ instanceId: selectedInstanceId, model: selectedModel }]
        : [],
  });
  const pickerData = deriveAntigravityRelayProviderPickerData({
    entries: targets.entries,
    settings,
    relayMode,
    ownerInstanceId: instanceId,
    selectedInstanceId,
    selectedModel,
    resolve,
  });
  const hasSelectedEntry =
    selectedInstanceId !== undefined &&
    pickerData.instanceEntries.some((entry) => entry.instanceId === selectedInstanceId);
  const activeInstanceId = hasSelectedEntry
    ? selectedInstanceId
    : (pickerData.instanceEntries[0]?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId);
  const triggerLabel =
    selectedInstanceId && selectedModel
      ? hasSelectedEntry
        ? undefined
        : selectedModel
      : gt`Choose a model`;

  const handleSelect = (nextInstanceId: ProviderInstanceId, nextModel: string) => {
    const base: Record<string, unknown> =
      value !== null && typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
    onChange({
      ...base,
      relayExecutorSource: "provider",
      relayExecutorInstanceId: nextInstanceId,
      relayExecutorModel: nextModel,
    });
  };

  const picker = (
    <ProviderModelPicker
      environmentId={environmentId}
      activeInstanceId={activeInstanceId}
      model={selectedModel}
      lockedProvider={null}
      instanceEntries={pickerData.instanceEntries}
      modelOptionsByInstance={pickerData.modelOptionsByInstance}
      getModelDisabledReason={pickerData.getModelDisabledReason}
      triggerClassName={cn(
        SETTINGS_PICKER_TRIGGER_CLASSNAME,
        variant === "settings"
          ? "w-full justify-between @min-[32rem]/settings-row:w-56"
          : cn("w-full justify-between", variant === "card" && "mt-1.5"),
      )}
      {...(triggerLabel !== undefined ? { triggerLabel } : {})}
      triggerAriaLabel={field.label}
      onInstanceModelChange={handleSelect}
    />
  );

  const inputId = `${idPrefix}-${field.key}`;
  if (variant === "settings") {
    const descriptionId = field.description ? `${inputId}-description` : undefined;
    return (
      <SettingsRow
        title={field.label}
        description={
          field.description ? <span id={descriptionId}>{field.description}</span> : undefined
        }
        control={picker}
        managed={managedReason}
      />
    );
  }

  const content = (
    <div className={cn(variant === "card" && "block")}>
      <span className="text-xs font-medium text-foreground">{field.label}</span>
      {picker}
      {field.description ? (
        <span
          className={
            variant === "dialog"
              ? "text-2xs text-muted-foreground"
              : "mt-1 block text-xs text-muted-foreground"
          }
        >
          {field.description}
        </span>
      ) : null}
    </div>
  );
  return variant === "card" ? <div>{content}</div> : <div className="grid gap-1.5">{content}</div>;
}

function AntigravityRelayFieldAdornment({
  fieldKey,
  value,
}: {
  readonly fieldKey: string;
  readonly value: unknown;
}) {
  if (fieldKey !== "relayMode" || readConfigString(value, "relayMode") !== "mixed") {
    return null;
  }
  return (
    <div className="px-4 pb-3">
      <Alert variant="error">
        <AlertTriangleIcon />
        <AlertTitle>
          <T>Mixed model routing is enabled</T>
        </AlertTitle>
        <AlertDescription>
          <T>
            Google and the external provider can receive conversation text and handoff summaries.
            Tool traces do not cross providers, but summaries may still contain sensitive content.
          </T>
        </AlertDescription>
      </Alert>
    </div>
  );
}

export function AntigravityRelayFieldRow({
  field,
  value,
  idPrefix,
  variant,
  onChange,
  managed,
  environmentId,
  instanceId,
  relayContext,
  DefaultFieldRow,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly variant: ProviderSettingsFormProps["variant"];
  readonly onChange: ProviderSettingsFormProps["onChange"];
  readonly managed?: ProviderSettingsFormProps["managed"];
  readonly environmentId: EnvironmentId | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly relayContext?: AntigravityRelayFormContext | undefined;
  readonly DefaultFieldRow: ComponentType<ProviderSettingsFieldRowProps>;
}) {
  const useRelayProviderPicker =
    environmentId !== undefined &&
    relayContext !== undefined &&
    isAntigravityRelayProviderExecutorField(field.key, value);
  const managedReason = resolveAntigravityRelayFieldManagedReason(
    managed,
    field.key,
    useRelayProviderPicker,
  );
  return (
    <Fragment>
      {environmentId !== undefined && relayContext !== undefined && useRelayProviderPicker ? (
        <AntigravityRelayExecutorModelField
          field={field}
          value={value}
          idPrefix={idPrefix}
          variant={variant}
          onChange={onChange}
          managedReason={managedReason}
          environmentId={environmentId}
          instanceId={instanceId}
          providers={relayContext.providers}
        />
      ) : (
        <DefaultFieldRow
          field={field}
          value={value}
          idPrefix={idPrefix}
          variant={variant}
          onChange={onChange}
          managedReason={managedReason}
          environmentId={environmentId}
        />
      )}
      <AntigravityRelayFieldAdornment fieldKey={field.key} value={value} />
    </Fragment>
  );
}

export function AntigravityProviderSettingsForm<P>({
  environmentId,
  instanceId,
  formProps,
  Body,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly formProps: P;
  readonly Body: ComponentType<P & { readonly relayContext: AntigravityRelayFormContext }>;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const officialModels = deriveAntigravityOfficialRelayModelOptions(providers, instanceId);
  return <Body {...formProps} relayContext={{ officialModels, providers }} />;
}
