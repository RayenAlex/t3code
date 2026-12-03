import * as Schema from "effect/Schema";

import { ForwardCompatibleOptional, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageWindow } from "./providerUsageLimits.ts";

export const MagpieGlmQuotaBinding = Schema.Struct({
  instanceId: ProviderInstanceId,
  origin: TrimmedNonEmptyString,
  modelAliases: Schema.Array(TrimmedNonEmptyString),
});
export type MagpieGlmQuotaBinding = typeof MagpieGlmQuotaBinding.Type;

export const MagpieGlmQuotaInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  refresh: Schema.optionalKey(Schema.Literal(true)),
});
export type MagpieGlmQuotaInput = typeof MagpieGlmQuotaInput.Type;

export const MagpieQuotaBalancePart = Schema.Struct({
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  percent: ForwardCompatibleOptional(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
});
export type MagpieQuotaBalancePart = typeof MagpieQuotaBalancePart.Type;

export const MagpieQuotaAccount = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  checkedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  windows: Schema.Array(ServerProviderUsageWindow),
  balance: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  balanceParts: Schema.optionalKey(Schema.Array(MagpieQuotaBalancePart)),
});
export type MagpieQuotaAccount = typeof MagpieQuotaAccount.Type;

export const MagpieGlmQuota = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    checkedAt: IsoDateTime,
    expiresAt: IsoDateTime,
    windows: Schema.Array(ServerProviderUsageWindow),
    balance: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    balanceParts: Schema.optionalKey(Schema.Array(MagpieQuotaBalancePart)),
    accounts: Schema.optionalKey(Schema.Array(MagpieQuotaAccount)),
  }),
  Schema.Struct({
    status: Schema.Literals([
      "notConfigured",
      "notApplicable",
      "noCard",
      "ambiguous",
      "unconfirmed",
      "unreachable",
      "refreshFailed",
    ]),
  }),
]);
export type MagpieGlmQuota = typeof MagpieGlmQuota.Type;

export const MAGPIE_CPA_PROVIDER = "cpa";

export function magpieGatewayOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) &&
      url.pathname === "/" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

export function matchesMagpieGptRoute(
  endpoint: string | undefined,
  gatewayOrigin: string,
  routeOrigin: string | undefined,
): boolean {
  return (
    endpoint !== undefined &&
    (endpoint === gatewayOrigin ||
      (routeOrigin !== undefined && endpoint === magpieGatewayOrigin(routeOrigin)))
  );
}

export function supportsMagpieQuotaDriver(driver: string): boolean {
  return driver === "claudeAgent" || driver === "codex";
}

export function isMagpieGlmDriver(driver: string): boolean {
  return supportsMagpieQuotaDriver(driver);
}

const GLM_MODEL_PATTERN = /(?:^|[-_/\s])glm(?=[-_.0-9\s]|$)/i;

export type MagpieQuotaFamily = "glm" | "gpt";

const GPT_MODEL_PATTERN = /(?:^|[-_/\s])gpt(?=[-_.0-9\s]|$)/i;

export function magpieQuotaFamily(
  model: string,
  modelName: string | undefined,
  glmAliases: readonly string[] | undefined,
  gptAliases: readonly string[] | undefined,
): MagpieQuotaFamily | undefined {
  if (
    glmAliases &&
    (GLM_MODEL_PATTERN.test(model) ||
      (modelName !== undefined && GLM_MODEL_PATTERN.test(modelName)) ||
      glmAliases.includes(model))
  ) {
    return "glm";
  }
  if (
    gptAliases &&
    (GPT_MODEL_PATTERN.test(model) ||
      (modelName !== undefined && GPT_MODEL_PATTERN.test(modelName)) ||
      gptAliases.includes(model))
  ) {
    return "gpt";
  }
  return undefined;
}

export interface MagpieQuotaRouteInput {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly gatewayOrigin: string;
  readonly glmAliases?: readonly string[] | undefined;
  readonly gpt?:
    | {
        readonly enabled: boolean;
        readonly provider?: string | undefined;
        readonly routeOrigin?: string | undefined;
        readonly modelAliases: readonly string[];
      }
    | undefined;
}

export type MagpieQuotaSelection =
  | { readonly family: "glm"; readonly canRefresh: false }
  | { readonly family: "gpt"; readonly provider: string; readonly canRefresh: boolean };

export function resolveMagpieQuotaSelection(
  input: MagpieQuotaRouteInput,
): MagpieQuotaSelection | undefined {
  const gpt =
    input.gpt?.enabled &&
    matchesMagpieGptRoute(input.endpoint, input.gatewayOrigin, input.gpt.routeOrigin)
      ? input.gpt
      : undefined;
  const family = magpieQuotaFamily(
    input.model,
    input.modelName,
    input.glmAliases,
    gpt?.modelAliases,
  );
  if (!family) return undefined;
  if (family === "glm") {
    return { family: "glm", canRefresh: false };
  }
  const provider = gpt?.provider ?? "codex";
  return {
    family: "gpt",
    provider,
    canRefresh: provider === MAGPIE_CPA_PROVIDER,
  };
}
