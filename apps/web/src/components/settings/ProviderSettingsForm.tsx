import { Fragment, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  acceptsSecretReference,
  isSecretReference,
  isSecretSetting,
  type EnvironmentId,
  ProviderInstanceId,
  type ProviderSettingsFormAnnotation,
  type ProviderSettingsFormControl,
  type ProviderSettingsFormOption,
  type ProviderSettingsFormSchemaAnnotation,
  type SecretReference,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { AlertTriangleIcon, PlusIcon, XIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, type ProviderInstanceEntry } from "../../providerInstances";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { ModelEsque } from "../chat/providerIconUtils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { SecretInput } from "./SecretInput";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";

export type SettingsFormDefinition = Pick<ProviderClientDefinition, "settingsSchema"> & {
  readonly driverKind?: ProviderClientDefinition["driverKind"];
};
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";

export interface ProviderSettingsFieldModel {
  readonly key: string;
  readonly control: ProviderSettingsFormControl;
  readonly label: string;
  readonly description?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly clearWhenEmpty: "omit" | "persist";
  /** Kept in the server's secret store: a saved value arrives as `SECRET_REDACTED` and never shows. */
  readonly secret?: boolean | undefined;
  /** Typed `SettingsSecretValue`: may name a secret provider reference instead of a value. */
  readonly acceptsSecretReference?: boolean | undefined;
  readonly defaultBooleanValue?: boolean | undefined;
  /** Whether the field's schema decodes a typed string; one it rejects is never stored. */
  readonly accepts?: ((value: string) => boolean) | undefined;

  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  /** Keep an empty value unset (showing placeholder) instead of defaulting to `options[0]`. */
  readonly allowEmptyOption?: boolean | undefined;
}

export interface DeriveProviderSettingsFieldsOptions {
  readonly antigravityOfficialModels?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly hasRelayProviderPicker?: boolean | undefined;
}

const ANTIGRAVITY_RELAY_MODEL_PREFIX = "t3-agy-relay-";
const ANTIGRAVITY_ORCHESTRATOR_SLUG = /(?:^|-)orchestrator(?:$|-)/i;
const ANTIGRAVITY_ORCHESTRATOR_NAME = /^orchestrator\b/i;
const RELAY_SUPPORTED_AGENT_DRIVERS = new Set(["claudeAgent", "codex", "antigravity", "grok"]);

function isAntigravityRelayInstance(
  entry: ProviderInstanceEntry,
  settings: Pick<UnifiedSettings, "providerInstances">,
): boolean {
  if (entry.driverKind !== "antigravity") return false;
  const config = settings.providerInstances?.[entry.instanceId]?.config;
  const mode = readProviderConfigString(config, "relayMode");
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

function antigravityStandalonePickerModels(
  entry: ProviderInstanceEntry,
  selectedModel: string | null | undefined,
): ReadonlyArray<ModelEsque> {
  const seen = new Set<string>();
  const models: ModelEsque[] = [];
  for (const model of entry.models) {
    if (
      model.isCustom ||
      model.slug === ANTIGRAVITY_DEFAULT_MODEL ||
      model.slug.startsWith(ANTIGRAVITY_RELAY_MODEL_PREFIX) ||
      ANTIGRAVITY_ORCHESTRATOR_SLUG.test(model.slug) ||
      ANTIGRAVITY_ORCHESTRATOR_NAME.test(model.name)
    ) {
      continue;
    }
    const choices = antigravityReasoningChoices(model);
    if (choices.length === 0) {
      if (seen.has(model.slug)) continue;
      seen.add(model.slug);
      models.push({ slug: model.slug, name: model.name });
      continue;
    }
    for (const choice of choices) {
      const slug = model.slug.endsWith(`-${choice.id}`) ? model.slug : `${model.slug}-${choice.id}`;
      if (seen.has(slug)) continue;
      seen.add(slug);
      models.push({ slug, name: `${model.name} (${choice.label})` });
    }
  }
  const trimmedSelected = selectedModel?.trim();
  if (trimmedSelected && !seen.has(trimmedSelected)) {
    models.unshift({
      slug: trimmedSelected,
      name: trimmedSelected,
      isUnavailable: true,
    });
  }
  return models;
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
  const resolve = input.resolve ?? m;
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
  const models = new Map<
    string,
    { name: string; choices: ReadonlyArray<{ readonly id: string; readonly label: string }> }
  >();
  for (const provider of ordered) {
    for (const model of provider.models) {
      if (
        model.isCustom ||
        model.slug === ANTIGRAVITY_DEFAULT_MODEL ||
        model.slug.startsWith(ANTIGRAVITY_RELAY_MODEL_PREFIX) ||
        ANTIGRAVITY_ORCHESTRATOR_SLUG.test(model.slug) ||
        ANTIGRAVITY_ORCHESTRATOR_NAME.test(model.name)
      ) {
        continue;
      }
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
  const options: ProviderSettingsFormOption[] = [];
  for (const [slug, entry] of models) {
    if (entry.choices.length === 0) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      options.push({ value: slug, label: entry.name });
      continue;
    }
    for (const choice of entry.choices) {
      const value = slug.endsWith(`-${choice.id}`) ? slug : `${slug}-${choice.id}`;
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: `${entry.name} (${choice.label})` });
    }
  }
  return options;
}

function titleizeFieldKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

function readFieldAnnotations(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
) {
  return Schema.resolveAnnotationsKey(fieldSchema) ?? Schema.resolveAnnotations(fieldSchema);
}

function readFieldAnnotationString(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
  key: "title" | "description",
): string | undefined {
  const annotations = readFieldAnnotations(fieldSchema);
  const value = annotations?.[key];
  return typeof value === "string" ? value : undefined;
}

function readProviderSettingsFormAnnotation(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): ProviderSettingsFormAnnotation {
  const annotation = readFieldAnnotations(fieldSchema)?.providerSettingsForm;
  return annotation ?? {};
}

function readProviderSettingsFormSchemaAnnotation(
  definition: SettingsFormDefinition,
): ProviderSettingsFormSchemaAnnotation {
  return Schema.resolveAnnotations(definition.settingsSchema)?.providerSettingsFormSchema ?? {};
}

function readFieldBooleanDefault(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): boolean | undefined {
  const decodeDefault = Schema.decodeUnknownOption(fieldSchema as Schema.Decoder<unknown>);
  const decoded = decodeDefault(undefined);
  return Option.isSome(decoded) && typeof decoded.value === "boolean" ? decoded.value : undefined;
}

function fieldAcceptsString(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): (value: string) => boolean {
  const decode = Schema.decodeUnknownOption(fieldSchema as Schema.Decoder<unknown>);
  return (value) => Option.isSome(decode(value));
}

// Field text authored in contracts and the provider and source-control packages, which the server
// also imports. Keyed by that English; text not listed here shows as authored.
const PACKAGE_FIELD_TEXT: ReadonlyMap<string, string | Msg> = new Map([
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
  ["Binary path", msg("Binary path")],
  ["ACP bridge path", msg("ACP bridge path")],
  ["ZCode CLI path", msg("ZCode CLI path")],
  ["CODEX_HOME path", msg("CODEX_HOME path")],
  ["Shadow home path", msg("Shadow home path")],
  ["Launch arguments", msg("Launch arguments")],
  ["CLAUDE_CONFIG_DIR path", msg("CLAUDE_CONFIG_DIR path")],
  ["Auto-compact after", msg("Auto-compact after")],
  ["Compact idle threads", msg("Compact idle threads")],
  ["Sign-in method", msg("Sign-in method")],
  ["API key", msg("API key")],
  ["GCP project", msg("GCP project")],
  ["GCP location", msg("GCP location")],
  ["ACP source", msg("ACP source")],
  ["Registry agent ID", msg("Registry agent ID")],
  ["Executable override", msg("Executable override")],
  ["Authentication method", msg("Authentication method")],
  ["Server URL", msg("Server URL")],
  ["Server password", msg("Server password")],
  ["Access token", msg("Access token")],
  ["Atlassian account email", msg("Atlassian account email")],
  ["API token", msg("API token")],
  ["Token", msg({ context: "settings field, an access token" })`Token`],
  [
    "Path to the Codex binary used by this instance.",
    msg("Path to the Codex binary used by this instance."),
  ],
  ["Custom Codex home and config directory.", msg("Custom Codex home and config directory.")],
  [
    "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
    msg(
      "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
    ),
  ],
  [
    "Additional CLI arguments passed to codex app-server on session start.",
    msg("Additional CLI arguments passed to codex app-server on session start."),
  ],
  [
    "Path to the Claude binary used by this instance.",
    msg("Path to the Claude binary used by this instance."),
  ],
  [
    "Custom Claude home and config directory. Keeps .claude.json and .claude separate.",
    msg("Custom Claude home and config directory. Keeps .claude.json and .claude separate."),
  ],
  [
    "Additional CLI arguments passed on session start.",
    msg("Additional CLI arguments passed on session start."),
  ],
  [
    "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
    msg("Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default."),
  ],
  [
    "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    msg(
      "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    ),
  ],
  [
    "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
    msg(
      "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
    ),
  ],
  [
    "Gemini or Vertex AI express key. Stored separately on the host.",
    msg("Gemini or Vertex AI express key. Stored separately on the host."),
  ],
  [
    "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
    msg("Required for Gemini Enterprise. Agent Platform uses it when no API key is set."),
  ],
  [
    "Region for Gemini Enterprise or Agent Platform.",
    msg("Region for Gemini Enterprise or Agent Platform."),
  ],
  [
    "Custom ACP executable. Leave empty to select automatically.",
    msg("Custom ACP executable. Leave empty to select automatically."),
  ],
  [
    "Agent identifier from the official ACP Registry, for example 'devin'.",
    msg("Agent identifier from the official ACP Registry, for example 'devin'."),
  ],
  [
    "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
    msg(
      "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
    ),
  ],
  [
    "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    msg(
      "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    ),
  ],
  [
    "Path to the fx binary. All fx instances on this machine share its fx login.",
    msg("Path to the fx binary. All fx instances on this machine share its fx login."),
  ],
  ["Path to the Grok CLI binary.", msg("Path to the Grok CLI binary.")],
  ["Path to the Kiro CLI binary.", msg("Path to the Kiro CLI binary.")],
  [
    "Path to zcode-acp-server, a launcher script, or an ACP-capable ZCode CLI. Leave blank to auto-detect.",
    msg(
      "Path to zcode-acp-server, a launcher script, or an ACP-capable ZCode CLI. Leave blank to auto-detect.",
    ),
  ],
  [
    "Optional path to zcode or zcode.cjs. Leave blank to auto-detect from ZCode Desktop or WSL Source Server.",
    msg(
      "Optional path to zcode or zcode.cjs. Leave blank to auto-detect from ZCode Desktop or WSL Source Server.",
    ),
  ],
  [
    "Path to the Muse Code binary on this environment. Sign in with muse login on that host.",
    msg("Path to the Muse Code binary on this environment. Sign in with muse login on that host."),
  ],
  ["Path to the OpenCode binary.", msg("Path to the OpenCode binary.")],
  [
    "Leave blank to let T3 Code spawn the server when needed.",
    msg("Leave blank to let T3 Code spawn the server when needed."),
  ],
  ["Stored separately on the host.", msg("Stored separately on the host.")],
  ["Path to the Pi coding agent binary.", msg("Path to the Pi coding agent binary.")],
  [
    "Additional CLI arguments passed to pi --mode rpc on session start.",
    msg("Additional CLI arguments passed to pi --mode rpc on session start."),
  ],
  [
    "Scoped to one repository, project, or workspace. Create it in that item's Bitbucket settings.",
    msg(
      "Scoped to one repository, project, or workspace. Create it in that item's Bitbucket settings.",
    ),
  ],
  [
    "With an API token instead of an access token.",
    msg("With an API token instead of an access token."),
  ],
  [
    "Reaches every repository your Atlassian account can. Give it read and write access to repositories and pull requests, plus read:user:bitbucket and read:workspace:bitbucket.",
    msg(
      "Reaches every repository your Atlassian account can. Give it read and write access to repositories and pull requests, plus read:user:bitbucket and read:workspace:bitbucket.",
    ),
  ],
  [
    "A git.cafe token, used before CAFE_TOKEN and the cafe login, so GitCafe works without the CLI signed in.",
    msg(
      "A git.cafe token, used before CAFE_TOKEN and the cafe login, so GitCafe works without the CLI signed in.",
    ),
  ],
  ["e.g. --chrome", msg("e.g. --chrome")],
  ["e.g. 300000", msg("e.g. 300000")],
  ["Optional", msg({ context: "placeholder of an optional settings field" })`Optional`],
  ["Automatic", msg({ context: "placeholder, chosen automatically when empty" })`Automatic`],
  ["Registry default", msg("Registry default")],
  ["When you return", msg("When you return")],
  ["Before the cache expires (beta)", msg("Before the cache expires (beta)")],
  ["Never", msg({ context: "option, never compact idle threads" })`Never`],
  ["Use default", msg("Use default")],
  ["Google account", msg("Google account")],
  ["Gemini API key", msg("Gemini API key")],
  ["Local command", msg("Local command")],
]);

function packageFieldText(text: string, resolve: MessageResolver): string {
  const entry = PACKAGE_FIELD_TEXT.get(text);
  return entry === undefined ? text : resolve(entry);
}

/** An unset select shows, and acts as, its first option. */
function readSelectValue(
  config: unknown,
  key: string,
  options: ReadonlyArray<ProviderSettingsFormOption> | undefined,
): string {
  return readProviderConfigString(config, key) || (options?.[0]?.value ?? "");
}

function hasConfiguredValue(config: unknown, key: string): boolean {
  if (config === null || typeof config !== "object") return false;
  const value = (config as Record<string, unknown>)[key];
  return value !== undefined && value !== "";
}

/**
 * Without a `value`, lists every field. With one, a `visibleWhen` field is hidden only while empty:
 * a leftover value still reaches the server, so it stays visible and clearable.
 */
export function deriveProviderSettingsFields(
  definition: SettingsFormDefinition,
  value?: unknown,
  resolve: MessageResolver = m,
  fieldOptions?: DeriveProviderSettingsFieldsOptions,
): ReadonlyArray<ProviderSettingsFieldModel> {
  const isLocalAcp =
    definition.driverKind === "acpRegistry" &&
    readProviderConfigString(value, "source") === "local";
  const schemaAnnotation = readProviderSettingsFormSchemaAnnotation(definition);
  const orderedKeys = new Map(
    (schemaAnnotation.order ?? []).map((key, index) => [key, index] as const),
  );
  const orderFallbackOffset = orderedKeys.size;

  return Object.keys(definition.settingsSchema.fields)
    .map((key, index) => ({ key, index }))
    .toSorted((left, right) => {
      return (
        (orderedKeys.get(left.key) ?? orderFallbackOffset + left.index) -
        (orderedKeys.get(right.key) ?? orderFallbackOffset + right.index)
      );
    })
    .flatMap(({ key }) => {
      const fieldSchema = definition.settingsSchema.fields[key]!;
      const formAnnotation = readProviderSettingsFormAnnotation(fieldSchema);
      if (formAnnotation.hidden) return [];
      const visibleWhen = formAnnotation.visibleWhen;
      const controller =
        visibleWhen === undefined ? undefined : definition.settingsSchema.fields[visibleWhen.field];
      if (
        visibleWhen !== undefined &&
        value !== undefined &&
        !hasConfiguredValue(value, key) &&
        !visibleWhen.values.includes(
          readSelectValue(
            value,
            visibleWhen.field,
            controller && readProviderSettingsFormAnnotation(controller).options,
          ),
        )
      ) {
        return [];
      }
      if (isLocalAcp && key !== "source" && key !== "commandPath") return [];
      if (
        definition.driverKind === "antigravity" &&
        key.startsWith("relay") &&
        key !== "relayMode" &&
        value !== undefined
      ) {
        const mode = readProviderConfigString(value, "relayMode");
        if (mode !== "external-only" && mode !== "mixed") return [];
        if (key === "relayPlannerSource" && mode !== "mixed") return [];
        const isPlanner = key.startsWith("relayPlanner");
        const roleSource = isPlanner ? "relayPlannerSource" : "relayExecutorSource";
        const sourceValue = readProviderConfigString(value, roleSource);
        if (key === "relayExecutorInstanceId") {
          if (sourceValue !== "provider" || fieldOptions?.hasRelayProviderPicker === true) {
            return [];
          }
        }
        if (
          mode === "mixed" &&
          sourceValue === "official" &&
          !key.endsWith("Model") &&
          !key.endsWith("Source")
        )
          return [];
        if (
          !isPlanner &&
          sourceValue === "provider" &&
          key !== "relayExecutorSource" &&
          key !== "relayExecutorInstanceId" &&
          key !== "relayExecutorModel" &&
          key !== "relayExecutorEffort"
        )
          return [];
      }

      const annotatedTitle = readFieldAnnotationString(fieldSchema, "title");
      const annotatedDescription = readFieldAnnotationString(fieldSchema, "description");
      const relayMode =
        definition.driverKind === "antigravity" && value !== undefined
          ? readProviderConfigString(value, "relayMode")
          : "";
      const isProviderRelayExecutorModel =
        definition.driverKind === "antigravity" &&
        value !== undefined &&
        (relayMode === "mixed" || relayMode === "external-only") &&
        key === "relayExecutorModel" &&
        readProviderConfigString(value, "relayExecutorSource") === "provider";
      const isOfficialRelayModel =
        definition.driverKind === "antigravity" &&
        value !== undefined &&
        relayMode === "mixed" &&
        ((key === "relayPlannerModel" &&
          readProviderConfigString(value, "relayPlannerSource") === "official") ||
          (key === "relayExecutorModel" &&
            readProviderConfigString(value, "relayExecutorSource") === "official"));
      const officialModelOptions =
        isOfficialRelayModel && (fieldOptions?.antigravityOfficialModels?.length ?? 0) > 0
          ? fieldOptions!.antigravityOfficialModels!
          : undefined;
      const currentOfficialModel =
        officialModelOptions !== undefined ? readProviderConfigString(value, key) : "";
      const resolvedOfficialOptions =
        officialModelOptions !== undefined
          ? currentOfficialModel.length > 0 &&
            !officialModelOptions.some((option) => option.value === currentOfficialModel)
            ? [
                { value: currentOfficialModel, label: currentOfficialModel },
                ...officialModelOptions,
              ]
            : officialModelOptions
          : undefined;
      const selectOptions =
        formAnnotation.control === "select" && formAnnotation.options
          ? formAnnotation.options
              .filter(
                (option) =>
                  !(
                    definition.driverKind === "antigravity" &&
                    key === "relayExecutorSource" &&
                    relayMode === "external-only" &&
                    option.value === "official"
                  ),
              )
              .map((option) => ({
                ...option,
                label: packageFieldText(option.label, resolve),
              }))
          : undefined;
      return [
        {
          key,
          control:
            resolvedOfficialOptions !== undefined ? "select" : (formAnnotation.control ?? "text"),
          label:
            isLocalAcp && key === "commandPath"
              ? resolve(msg("Executable"))
              : isProviderRelayExecutorModel
                ? resolve(msg("Executor model"))
                : annotatedTitle !== undefined
                  ? packageFieldText(annotatedTitle, resolve)
                  : titleizeFieldKey(key),
          ...(isLocalAcp && key === "commandPath"
            ? { description: resolve(msg("Executable name or path on this environment.")) }
            : isProviderRelayExecutorModel
              ? {
                  description: resolve(
                    msg(
                      "Choose a model from a connected Claude (API key or custom endpoint), Codex, Antigravity, Grok, or model API provider.",
                    ),
                  ),
                }
              : annotatedDescription !== undefined
                ? { description: packageFieldText(annotatedDescription, resolve) }
                : {}),
          ...(resolvedOfficialOptions !== undefined
            ? { placeholder: resolve(msg("Choose a model")) }
            : isLocalAcp && key === "commandPath"
              ? { placeholder: resolve(msg("e.g. dsh")) }
              : formAnnotation.placeholder !== undefined
                ? { placeholder: packageFieldText(formAnnotation.placeholder, resolve) }
                : {}),
          clearWhenEmpty: formAnnotation.clearWhenEmpty ?? "omit",
          ...(isSecretSetting(fieldSchema) ? { secret: true } : {}),
          ...(acceptsSecretReference(fieldSchema) ? { acceptsSecretReference: true } : {}),
          ...(formAnnotation.control === "switch"
            ? { defaultBooleanValue: readFieldBooleanDefault(fieldSchema) }
            : {}),
          accepts: fieldAcceptsString(fieldSchema),
          ...(resolvedOfficialOptions !== undefined
            ? { options: resolvedOfficialOptions, allowEmptyOption: true }
            : selectOptions !== undefined
              ? { options: selectOptions }
              : {}),
        } satisfies ProviderSettingsFieldModel,
      ];
    });
}

let commandArgumentDraftId = 0;
/**
 * Editable rows seeded from a configured value. `seen` is the value the rows
 * were last reconciled against; `lastPublished` is what the rows last sent to
 * the owner, so its echo does not reseed rows (and drop their ids) mid-edit.
 */
export interface RowsDraft<V, R> {
  readonly rows: ReadonlyArray<R>;
  readonly seen: V;
  readonly lastPublished: V | undefined;
}

export function seedRowsDraft<V, R>(
  value: V,
  toRows: (value: V) => ReadonlyArray<R>,
): RowsDraft<V, R> {
  return { rows: toRows(value), seen: value, lastPublished: undefined };
}

/** Reseeds the rows when the configured value changes from outside this editor. */
export function reconcileRowsDraft<V, R>(
  draft: RowsDraft<V, R>,
  incoming: V,
  equal: (left: V, right: V) => boolean,
  toRows: (value: V) => ReadonlyArray<R>,
): RowsDraft<V, R> {
  if (draft.seen === incoming || equal(draft.seen, incoming)) return draft;
  const echo = draft.lastPublished !== undefined && equal(draft.lastPublished, incoming);
  return { rows: echo ? draft.rows : toRows(incoming), seen: incoming, lastPublished: undefined };
}

const makeCommandArgumentDraftRow = (value: string) => ({
  id: `provider-argument-${commandArgumentDraftId++}`,
  value,
});

const toCommandArgumentRows = (args: ReadonlyArray<string>) =>
  args.map(makeCommandArgumentDraftRow);

function commandArgumentsEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>) {
  return left.length === right.length && left.every((argument, index) => argument === right[index]);
}

function configuredCommandArgs(value: ProviderSettingsFormProps["value"]) {
  const configured =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>).commandArgs
      : undefined;
  return Array.isArray(configured)
    ? configured.filter((argument): argument is string => typeof argument === "string")
    : [];
}

function ProviderCommandArguments({
  value,
  onChange,
  managedReason,
}: Pick<ProviderSettingsFormProps, "value" | "onChange"> & {
  readonly managedReason: string | undefined;
}) {
  const gt = useGT();
  const args = configuredCommandArgs(value);
  const [storedDraft, setDraft] = useState(() => seedRowsDraft(args, toCommandArgumentRows));
  const draft = reconcileRowsDraft(storedDraft, args, commandArgumentsEqual, toCommandArgumentRows);
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;

  const updateArguments = (nextRows: typeof rows) => {
    const next = nextRows.map((row) => row.value);
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: next });
    const config =
      value !== null && typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
    onChange({ ...config, commandArgs: next });
  };

  return (
    <SettingsRow
      title={gt`Arguments`}
      description={gt`One literal argument per row, in launch order.`}
      managed={managedReason}
      control={
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => updateArguments([...rows, makeCommandArgumentDraftRow("")])}
        >
          <PlusIcon />
          <T>Add argument</T>
        </Button>
      }
    >
      {rows.length > 0 ? (
        <div className="mt-3 min-w-0 space-y-2 pb-2">
          {rows.map((argument, index) =>
            managedReason !== undefined ? (
              <code key={argument.id} className="block min-w-0 truncate text-xs">
                {argument.value}
              </code>
            ) : (
              <div key={argument.id} className="flex min-w-0 items-center gap-1.5">
                <DraftInput
                  size="sm"
                  font="mono"
                  value={argument.value}
                  onCommit={(next) =>
                    updateArguments(
                      rows.map((current) =>
                        current.id === argument.id ? { ...current, value: next } : current,
                      ),
                    )
                  }
                  aria-label={gt`Argument ${{ number: index + 1 }}`}
                  spellCheck={false}
                />
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-destructive"
                  onClick={() =>
                    updateArguments(rows.filter((current) => current.id !== argument.id))
                  }
                  aria-label={gt`Remove argument ${{ number: index + 1 }}`}
                >
                  <XIcon />
                </Button>
              </div>
            ),
          )}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function readProviderConfigString(config: unknown, key: string): string {
  if (config === null || typeof config !== "object") return "";
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function readProviderConfigBoolean(config: unknown, key: string, defaultValue = false): boolean {
  if (config === null || typeof config !== "object") return defaultValue;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : defaultValue;
}

export function nextProviderConfigWithFieldValue(
  config: unknown,
  field: ProviderSettingsFieldModel,
  value: string | boolean | SecretReference,
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};

  if (typeof value === "object") {
    base[field.key] = value;
    return base;
  }

  if (typeof value === "boolean") {
    const emptyBooleanValue = field.defaultBooleanValue ?? false;
    if (field.clearWhenEmpty === "omit" && value === emptyBooleanValue) {
      delete base[field.key];
    } else {
      base[field.key] = value;
    }
    return Object.keys(base).length > 0 ? base : undefined;
  }

  const trimmed = value.trim();
  if (field.clearWhenEmpty === "omit" && trimmed.length === 0) {
    delete base[field.key];
  } else if (field.accepts?.(value) !== false) {
    base[field.key] = value;
  }
  if (field.key === "relayExecutorSource" && value !== "provider") {
    delete base.relayExecutorInstanceId;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

interface ProviderSettingsFormProps {
  readonly definition: SettingsFormDefinition;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly variant: "card" | "dialog" | "settings";
  readonly onChange: (nextConfig: Record<string, unknown> | undefined) => void;
  /** Config keys an administrator's policy pins, shown inert with the reason. */
  readonly managed?: { readonly keys: ReadonlySet<string>; readonly reason: string } | undefined;
  /** Where the secret providers offered for `SettingsSecretValue` fields are configured. */
  readonly environmentId?: EnvironmentId | undefined;
  /** Optional provider instance ID used to prefer its own loaded catalog when deriving options. */
  readonly instanceId?: ProviderInstanceId | undefined;
}

function SecretSettingsControl({
  field,
  value,
  inputId,
  descriptionId,
  environmentId,
  onChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly onChange: ProviderSettingsFormProps["onChange"];
}) {
  const gt = useGT();
  const sources = useSecretSources(environmentId);
  const saved =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)[field.key]
      : undefined;
  const reference = isSecretReference(saved) ? saved : undefined;
  const configured = reference !== undefined || (typeof saved === "string" && saved.length > 0);
  return (
    <div className="flex w-full min-w-0 items-start gap-2 @min-[32rem]/settings-row:w-80">
      <SecretSourceInput
        id={inputId}
        aria-describedby={descriptionId}
        aria-label={field.label}
        size="sm"
        className="min-w-0 flex-1"
        value={reference ?? ""}
        configured={reference === undefined && configured}
        sources={sources}
        environmentId={environmentId}
        onCommit={(next) => onChange(nextProviderConfigWithFieldValue(value, field, next))}
        onSecretChange={(secret) =>
          onChange(nextProviderConfigWithFieldValue(value, field, secret ?? ""))
        }
      />
      {configured ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          onClick={() => onChange(nextProviderConfigWithFieldValue(value, field, ""))}
          aria-label={gt`Clear ${{ field: field.label }}`}
        >
          <XIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

function ProviderSettingsSelect({
  field,
  value,
  inputId,
  size,
  className,
  onChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly size: "sm" | "xs";
  readonly className?: string | undefined;
  readonly onChange: ProviderSettingsFormProps["onChange"];
}) {
  const options = field.options ?? [];
  if (field.allowEmptyOption) {
    const current = readProviderConfigString(value, field.key);
    const selected = options.find((option) => option.value === current);
    return (
      <Select
        value={current || null}
        onValueChange={(next) => {
          if (typeof next !== "string") return;
          onChange(nextProviderConfigWithFieldValue(value, field, next));
        }}
      >
        <SelectTrigger id={inputId} size={size} className={className} aria-label={field.label}>
          <SelectValue placeholder={field.placeholder}>{selected?.label}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} label={option.label}>
              {option.label !== option.value ? (
                <div className="grid min-w-0 gap-0.5">
                  <span className="truncate">{option.label}</span>
                  <span className="truncate font-mono text-2xs text-muted-foreground">
                    {option.value}
                  </span>
                </div>
              ) : (
                option.label
              )}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  }
  const fallback = options[0]?.value ?? "";
  const current = readSelectValue(value, field.key, options);
  const label = options.find((option) => option.value === current)?.label ?? current;
  return (
    <Select
      value={current}
      onValueChange={(next) => {
        if (typeof next !== "string") return;
        onChange(nextProviderConfigWithFieldValue(value, field, next === fallback ? "" : next));
      }}
    >
      <SelectTrigger id={inputId} size={size} className={className} aria-label={field.label}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ProviderSettingsTextInput({
  field,
  value,
  inputId,
  descriptionId,
  onChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly onChange: ProviderSettingsFormProps["onChange"];
}) {
  const [rejected, setRejected] = useState<string | null>(null);
  return (
    <div className="flex w-full min-w-0 flex-col gap-1 @min-[32rem]/settings-row:w-56">
      <DraftInput
        id={inputId}
        aria-describedby={descriptionId}
        size="sm"
        className="w-full max-w-full"
        type={field.control === "password" ? "password" : undefined}
        autoComplete={field.control === "password" ? "off" : undefined}
        value={rejected ?? readProviderConfigString(value, field.key)}
        placeholder={field.placeholder}
        onCommit={(next) => {
          const clears = field.clearWhenEmpty === "omit" && next.trim().length === 0;
          if (!clears && field.accepts?.(next) === false) {
            setRejected(next);
            return;
          }
          setRejected(null);
          onChange(nextProviderConfigWithFieldValue(value, field, next));
        }}
        aria-invalid={rejected !== null || undefined}
        spellCheck={false}
      />
      {rejected !== null ? (
        <p className="text-2xs text-destructive">
          <T>Enter a valid value. It was not saved.</T>
        </p>
      ) : null}
    </div>
  );
}

function FieldFrame(props: {
  readonly variant: ProviderSettingsFormProps["variant"];
  readonly children: ReactNode;
}) {
  if (props.variant === "card") {
    return <div>{props.children}</div>;
  }
  return <div className="grid gap-1.5">{props.children}</div>;
}

interface ProviderSettingsFieldRowProps {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly variant: ProviderSettingsFormProps["variant"];
  readonly onChange: ProviderSettingsFormProps["onChange"];
  readonly managedReason?: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
}

function ProviderSettingsFieldRow({
  field,
  value,
  idPrefix,
  variant,
  onChange,
  managedReason,
  environmentId,
}: ProviderSettingsFieldRowProps) {
  const gt = useGT();
  const inputId = `${idPrefix}-${field.key}`;
  const descriptionClassName =
    variant === "dialog"
      ? "text-2xs text-muted-foreground"
      : "mt-1 block text-xs text-muted-foreground";
  const label = <span className="text-xs font-medium text-foreground">{field.label}</span>;
  const description = field.description ? (
    <span className={descriptionClassName}>{field.description}</span>
  ) : null;

  if (variant === "settings") {
    const descriptionId = field.description ? `${inputId}-description` : undefined;
    const secretConfigured =
      field.secret === true && readProviderConfigString(value, field.key).length > 0;
    const control =
      field.control === "switch" ? (
        <Switch
          checked={readProviderConfigBoolean(value, field.key, field.defaultBooleanValue)}
          onCheckedChange={(checked) =>
            onChange(nextProviderConfigWithFieldValue(value, field, Boolean(checked)))
          }
          aria-label={field.label}
          aria-describedby={descriptionId}
        />
      ) : field.control === "select" ? (
        <ProviderSettingsSelect
          field={field}
          value={value}
          inputId={inputId}
          size="sm"
          className="w-full max-w-full @min-[32rem]/settings-row:w-56"
          onChange={onChange}
        />
      ) : field.control === "textarea" ? (
        <Textarea
          id={inputId}
          aria-describedby={descriptionId}
          className="w-full max-w-full @min-[32rem]/settings-row:w-[min(24rem,50cqw)]"
          value={readProviderConfigString(value, field.key)}
          onChange={(event) =>
            onChange(nextProviderConfigWithFieldValue(value, field, event.target.value))
          }
          placeholder={field.placeholder}
          spellCheck={false}
        />
      ) : field.acceptsSecretReference && environmentId !== undefined ? (
        <SecretSettingsControl
          field={field}
          value={value}
          inputId={inputId}
          descriptionId={descriptionId}
          environmentId={environmentId}
          onChange={onChange}
        />
      ) : field.secret ? (
        <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
          <SecretInput
            id={inputId}
            aria-describedby={descriptionId}
            size="sm"
            className="min-w-0 flex-1"
            configured={secretConfigured}
            value=""
            onCommit={(next) => onChange(nextProviderConfigWithFieldValue(value, field, next))}
          />
          {secretConfigured ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-destructive"
              onClick={() => onChange(nextProviderConfigWithFieldValue(value, field, ""))}
              aria-label={gt`Clear ${{ field: field.label }}`}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ) : (
        <ProviderSettingsTextInput
          field={field}
          value={value}
          inputId={inputId}
          descriptionId={descriptionId}
          onChange={onChange}
        />
      );

    return (
      <SettingsRow
        title={
          field.control === "switch" ? field.label : <label htmlFor={inputId}>{field.label}</label>
        }
        description={
          field.description ? <span id={descriptionId}>{field.description}</span> : undefined
        }
        control={control}
        managed={managedReason}
      />
    );
  }

  if (field.control === "switch") {
    return (
      <FieldFrame variant={variant}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            {label}
            {description}
          </div>
          <Switch
            checked={readProviderConfigBoolean(value, field.key, field.defaultBooleanValue)}
            onCheckedChange={(checked) =>
              onChange(nextProviderConfigWithFieldValue(value, field, Boolean(checked)))
            }
            aria-label={field.label}
          />
        </div>
      </FieldFrame>
    );
  }

  if (field.control === "select") {
    return (
      <FieldFrame variant={variant}>
        <label htmlFor={inputId} className={cn(variant === "card" && "block")}>
          {label}
          <ProviderSettingsSelect
            field={field}
            value={value}
            inputId={inputId}
            size="sm"
            className={cn("w-full", variant === "card" && "mt-1.5")}
            onChange={onChange}
          />
          {description}
        </label>
      </FieldFrame>
    );
  }

  if (field.control === "textarea") {
    return (
      <FieldFrame variant={variant}>
        <label htmlFor={inputId} className={cn(variant === "card" && "block")}>
          {label}
          <Textarea
            id={inputId}
            className={cn(variant === "card" && "mt-1.5")}
            value={readProviderConfigString(value, field.key)}
            onChange={(event) =>
              onChange(nextProviderConfigWithFieldValue(value, field, event.target.value))
            }
            placeholder={field.placeholder}
            spellCheck={false}
          />
          {description}
        </label>
      </FieldFrame>
    );
  }

  const type = field.control === "password" ? "password" : undefined;
  const BufferedInput = field.secret ? SecretInput : DraftInput;
  const ControlledInput = field.secret ? SecretInput : Input;
  return (
    <FieldFrame variant={variant}>
      <label htmlFor={inputId} className={cn(variant === "card" && "block")}>
        {label}
        {variant === "card" ? (
          <BufferedInput
            id={inputId}
            size="sm"
            className="mt-1.5"
            type={field.secret ? undefined : type}
            autoComplete={!field.secret && field.control === "password" ? "off" : undefined}
            value={readProviderConfigString(value, field.key)}
            onCommit={(next) => onChange(nextProviderConfigWithFieldValue(value, field, next))}
            placeholder={field.placeholder}
            spellCheck={false}
          />
        ) : (
          <ControlledInput
            id={inputId}
            type={field.secret ? undefined : type}
            autoComplete={!field.secret && field.control === "password" ? "off" : undefined}
            value={readProviderConfigString(value, field.key)}
            onChange={(event) =>
              onChange(nextProviderConfigWithFieldValue(value, field, event.target.value))
            }
            placeholder={field.placeholder}
            spellCheck={false}
          />
        )}
        {description}
      </label>
    </FieldFrame>
  );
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
  const relayMode = readProviderConfigString(value, "relayMode");
  const rawInstanceId = readProviderConfigString(value, "relayExecutorInstanceId");
  const selectedInstanceId = rawInstanceId ? ProviderInstanceId.make(rawInstanceId) : undefined;
  const selectedModel = readProviderConfigString(value, "relayExecutorModel");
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
  const triggerLabel =
    selectedInstanceId && selectedModel
      ? hasSelectedEntry
        ? undefined
        : selectedModel
      : gt("Choose a model");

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
      activeInstanceId={selectedInstanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId}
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

  return (
    <FieldFrame variant={variant}>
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
    </FieldFrame>
  );
}

function AntigravityProviderSettingsForm(
  props: ProviderSettingsFormProps & { readonly environmentId: EnvironmentId },
) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(props.environmentId));
  const antigravityOfficialModels = deriveAntigravityOfficialRelayModelOptions(
    providers,
    props.instanceId,
  );
  return (
    <ProviderSettingsFormBody
      {...props}
      antigravityOfficialModels={antigravityOfficialModels}
      antigravityProviders={providers}
    />
  );
}

export function ProviderSettingsForm(props: ProviderSettingsFormProps) {
  if (props.definition.driverKind === "antigravity" && props.environmentId !== undefined) {
    return <AntigravityProviderSettingsForm {...props} environmentId={props.environmentId} />;
  }
  return <ProviderSettingsFormBody {...props} />;
}

function ProviderSettingsFormBody({
  definition,
  value,
  idPrefix,
  variant,
  onChange,
  managed,
  environmentId,
  instanceId,
  antigravityOfficialModels,
  antigravityProviders,
}: ProviderSettingsFormProps & {
  readonly antigravityOfficialModels?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly antigravityProviders?: ReadonlyArray<ServerProvider> | undefined;
}) {
  const resolve = useMessages();
  const hasRelayProviderPicker =
    definition.driverKind === "antigravity" &&
    environmentId !== undefined &&
    antigravityProviders !== undefined;
  const fields = deriveProviderSettingsFields(definition, value ?? {}, resolve, {
    antigravityOfficialModels,
    hasRelayProviderPicker,
  });
  const isLocalAcp =
    definition.driverKind === "acpRegistry" &&
    readProviderConfigString(value, "source") === "local";

  if (fields.length === 0) {
    return null;
  }

  return (
    <>
      {fields.map((field) => {
        const useRelayProviderPicker =
          hasRelayProviderPicker &&
          field.key === "relayExecutorModel" &&
          readProviderConfigString(value, "relayExecutorSource") === "provider";
        const fieldManagedReason = useRelayProviderPicker
          ? managed?.keys.has("relayExecutorModel") || managed?.keys.has("relayExecutorInstanceId")
            ? managed.reason
            : undefined
          : managed?.keys.has(field.key)
            ? managed.reason
            : undefined;
        return (
          <Fragment key={field.key}>
            {useRelayProviderPicker ? (
              <AntigravityRelayExecutorModelField
                field={field}
                value={value}
                idPrefix={idPrefix}
                variant={variant}
                onChange={onChange}
                managedReason={fieldManagedReason}
                environmentId={environmentId}
                instanceId={instanceId}
                providers={antigravityProviders}
              />
            ) : (
              <ProviderSettingsFieldRow
                field={field}
                value={value}
                idPrefix={idPrefix}
                variant={variant}
                onChange={onChange}
                managedReason={fieldManagedReason}
                environmentId={environmentId}
              />
            )}
            {definition.driverKind === "antigravity" &&
            field.key === "relayMode" &&
            readProviderConfigString(value, "relayMode") === "mixed" ? (
              <div className="px-4 pb-3">
                <Alert variant="error">
                  <AlertTriangleIcon />
                  <AlertTitle>
                    <T>Mixed model routing is enabled</T>
                  </AlertTitle>
                  <AlertDescription>
                    <T>
                      Google and the external provider can receive conversation text and handoff
                      summaries. Tool traces do not cross providers, but summaries may still contain
                      sensitive content.
                    </T>
                  </AlertDescription>
                </Alert>
              </div>
            ) : null}
          </Fragment>
        );
      })}
      {isLocalAcp ? (
        <ProviderCommandArguments
          value={value}
          onChange={onChange}
          managedReason={managed?.keys.has("commandArgs") ? managed.reason : undefined}
        />
      ) : null}
    </>
  );
}
