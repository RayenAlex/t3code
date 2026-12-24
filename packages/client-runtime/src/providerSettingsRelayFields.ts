import type { ProviderSettingsFormOption } from "@t3tools/contracts/settings";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import type { ProviderSettingsFieldModel, SettingsFormDefinition } from "./providerSettingsForm.ts";

export interface DeriveProviderSettingsFieldsOptions {
  readonly antigravityOfficialModels?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly hasRelayProviderPicker?: boolean | undefined;
}

// Orchestrator relay field text authored by the Antigravity client, keyed by that English.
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
  resolve: M = mSource,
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
