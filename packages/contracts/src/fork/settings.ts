import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ForwardCompatibleDefault,
  ForwardCompatibleNullable,
  TrimmedNonEmptyString,
  TrimmedString,
} from "../baseSchemas.ts";
import { magpieGatewayOrigin } from "../magpieGlmQuota.ts";
import { SafeDataSettings, SafeDataSettingsPatch } from "../safeData.ts";
import { DEFAULT_PROJECT_MEMORY_MODE, ProjectMemoryMode } from "../projectMemory.ts";
import { DEFAULT_USER_MEMORY_MODE, UserMemoryMode } from "../userMemory.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { ModelPartnerPreset, ModelPartnerPresetId } from "../modelPartner.ts";

const AntigravityRelayMode = Schema.Literals(["off", "external-only", "mixed"]);
const AntigravityRelaySource = Schema.Literals(["external", "official"]);
const AntigravityRelayExecutorSource = Schema.Literals(["external", "official", "provider"]);
const AntigravityRelayWireApi = Schema.Literals(["chat", "responses"]);

const relaySourceOptions = [
  { value: "external", label: "External API" },
  { value: "official", label: "Google account catalog" },
] as const;
const relayExecutorSourceOptions = [
  ...relaySourceOptions,
  { value: "provider", label: "Connected T3 agent" },
] as const;
const relayWireApiOptions = [
  { value: "chat", label: "Chat Completions" },
  { value: "responses", label: "Responses" },
] as const;
const relayRoleFields = (prefix: "Planner" | "Executor") => ({
  source: Schema.optionalKey(AntigravityRelaySource).pipe(
    Schema.annotateKey({
      title: `${prefix} source`,
      providerSettingsForm: { control: "select", options: relaySourceOptions },
    }),
  ),
  model: Schema.optionalKey(TrimmedString).pipe(
    Schema.annotateKey({
      title: `${prefix} model ID`,
      providerSettingsForm: { clearWhenEmpty: "omit" },
    }),
  ),
  baseUrl: Schema.optionalKey(TrimmedString).pipe(
    Schema.annotateKey({
      title: `${prefix} API base URL`,
      providerSettingsForm: { clearWhenEmpty: "omit" },
    }),
  ),
  apiKey: Schema.optionalKey(TrimmedString).pipe(
    Schema.annotateKey({
      title: `${prefix} API key`,
      settingsSecret: true,
      providerSettingsForm: { control: "password", clearWhenEmpty: "omit" },
    }),
  ),
  wireApi: Schema.optionalKey(AntigravityRelayWireApi).pipe(
    Schema.annotateKey({
      title: `${prefix} API format`,
      providerSettingsForm: { control: "select", options: relayWireApiOptions },
    }),
  ),
  effort: Schema.optionalKey(TrimmedString).pipe(
    Schema.annotateKey({
      title: `${prefix} reasoning effort`,
      providerSettingsForm: { clearWhenEmpty: "omit", placeholder: "Optional" },
    }),
  ),
});
const plannerRelayFields = relayRoleFields("Planner");
const executorRelayFields = relayRoleFields("Executor");

export const ForkAntigravitySettingsFields = {
  relayMode: Schema.optionalKey(AntigravityRelayMode).pipe(
    Schema.annotateKey({
      title: "Orchestrator relay",
      description: "Experimental. Use a separate Antigravity instance and sign in to Google again.",
      providerSettingsForm: {
        control: "select",
        options: [
          { value: "off", label: "Off" },
          { value: "external-only", label: "External only" },
          { value: "mixed", label: "Google + external (advanced)" },
        ],
      },
    }),
  ),
  relayPlannerSource: plannerRelayFields.source,
  relayPlannerModel: plannerRelayFields.model,
  relayPlannerBaseUrl: plannerRelayFields.baseUrl,
  relayPlannerApiKey: plannerRelayFields.apiKey,
  relayPlannerWireApi: plannerRelayFields.wireApi,
  relayPlannerEffort: plannerRelayFields.effort,
  relayExecutorSource: Schema.optionalKey(AntigravityRelayExecutorSource).pipe(
    Schema.annotateKey({
      title: "Executor source",
      providerSettingsForm: { control: "select", options: relayExecutorSourceOptions },
    }),
  ),
  relayExecutorInstanceId: Schema.optionalKey(ProviderInstanceId).pipe(
    Schema.annotateKey({
      title: "Executor agent",
      providerSettingsForm: { clearWhenEmpty: "omit" },
    }),
  ),
  relayExecutorModel: executorRelayFields.model,
  relayExecutorBaseUrl: executorRelayFields.baseUrl,
  relayExecutorApiKey: executorRelayFields.apiKey,
  relayExecutorWireApi: executorRelayFields.wireApi,
  relayExecutorEffort: executorRelayFields.effort,
};

export const FORK_ANTIGRAVITY_SETTINGS_ORDER = Object.keys(ForkAntigravitySettingsFields) as Array<
  keyof typeof ForkAntigravitySettingsFields
>;

export const MagpieGlmQuotaSettings = Schema.Struct({
  url: TrimmedNonEmptyString.check(
    Schema.makeFilter((url) => magpieGatewayOrigin(url) !== undefined),
  ),
  provider: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  user: TrimmedString,
  kind: Schema.Literals(["plan", "subscription"]),
  modelAliases: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  gpt: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean,
      provider: Schema.optionalKey(TrimmedNonEmptyString),
      user: TrimmedString,
      modelAliases: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
      routeOrigin: Schema.optionalKey(
        TrimmedNonEmptyString.check(
          Schema.makeFilter((url) => magpieGatewayOrigin(url) !== undefined),
        ),
      ),
    }),
  ),
  gatewayKey: Schema.String.annotateKey({ settingsSecret: true }),
  revision: TrimmedNonEmptyString,
});
export type MagpieGlmQuotaSettings = typeof MagpieGlmQuotaSettings.Type;

export const FORK_PROJECT_SCOPED_SERVER_SETTING_KEYS = [
  "projectMemoryMode",
  "userMemoryMode",
] as const;

export const FORK_NULLABLE_PROJECT_SETTINGS_OVERRIDE_KEYS = ["defaultModelPartnerId"] as const;

export const ForkProjectSettingsOverrideFields = {
  defaultModelPartnerId: Schema.optionalKey(Schema.NullOr(ModelPartnerPresetId)),
  projectMemoryMode: Schema.optionalKey(ProjectMemoryMode),
  userMemoryMode: Schema.optionalKey(UserMemoryMode),
};

export const FORK_DEFAULT_DISABLED_PROVIDER_DRIVERS = ["zcode"] as const;

export const ForkServerSettingsFields = {
  modelPartners: ForwardCompatibleArray(ModelPartnerPreset).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  defaultModelPartnerId: Schema.NullOr(ModelPartnerPresetId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  magpieGlmQuota: ForwardCompatibleNullable(MagpieGlmQuotaSettings).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  projectMemoryMode: ProjectMemoryMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_MEMORY_MODE)),
  ),
  userMemoryMode: ForwardCompatibleDefault(UserMemoryMode, DEFAULT_USER_MEMORY_MODE),
  safeData: SafeDataSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
};

export const ForkServerSettingsPatchFields = {
  modelPartners: Schema.optionalKey(Schema.Array(ModelPartnerPreset)),
  defaultModelPartnerId: Schema.optionalKey(Schema.NullOr(ModelPartnerPresetId)),
  magpieGlmQuota: Schema.optionalKey(Schema.NullOr(MagpieGlmQuotaSettings)),
  projectMemoryMode: Schema.optionalKey(ProjectMemoryMode),
  userMemoryMode: Schema.optionalKey(UserMemoryMode),
  safeData: Schema.optionalKey(SafeDataSettingsPatch),
};

export function isForkProviderScopePatchKey(key: string): boolean {
  return key === "magpieGlmQuota";
}
