import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import type { ZcodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { makeZcodeAcpRuntime, resolveZcodeProbeTarget, zcodeProbeTimeoutMs } from "./acpSupport.ts";

const QUOTA_STATUS_METHOD = "quota/status";
const GLM_POOL_ID = "glm";
const GLM_WINDOWS = [
  { id: "token_5h", kind: "session", label: "5h", windowDurationMins: 300 },
  { id: "token_week", kind: "weekly", label: "Week", windowDurationMins: 10080 },
] as const satisfies ReadonlyArray<
  Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "windowDurationMins">
>;
const UNREADABLE_RESPONSE = "ZCode returned an unreadable usage response.";

// Other providers' pools are skipped unread, so a malformed one cannot hide the GLM Coding Plan.
const QuotaStatus = Schema.Struct({ pools: Schema.Array(Schema.Unknown) });
const GlmPool = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  meters: Schema.Array(Schema.Unknown),
});
const decodeQuotaStatus = Schema.decodeUnknownOption(QuotaStatus);
const decodeGlmPool = Schema.decodeUnknownOption(GlmPool);

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const resetsAtIso = (raw: unknown): string | undefined =>
  typeof raw === "string" && ISO_DATE_TIME.test(raw)
    ? Option.getOrUndefined(Option.map(DateTime.make(raw), DateTime.formatIso))
    : undefined;

const withoutPlanLimits = (checkedAt: string) =>
  makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });

const glmUnavailableMessage = (description: string | undefined): string => {
  switch (description) {
    case "sign in required":
      return "Sign in to ZCode to see GLM Coding Plan usage.";
    case "rate limited, try again later":
      return "ZCode rate-limited the usage check. Try again later.";
    default:
      return "Could not read ZCode GLM Coding Plan usage.";
  }
};

export function parseZcodeQuotaStatus(
  response: unknown,
  checkedAt: string,
): ServerProviderUsageLimits {
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  const pools = Option.getOrUndefined(decodeQuotaStatus(response))?.pools;
  if (pools === undefined) return failed(UNREADABLE_RESPONSE);
  const glmPools = pools.filter((pool) => Predicate.isObject(pool) && pool.poolId === GLM_POOL_ID);
  if (glmPools.length === 0) return withoutPlanLimits(checkedAt);
  if (glmPools.length > 1) return failed(UNREADABLE_RESPONSE);
  const pool = Option.getOrUndefined(decodeGlmPool(glmPools[0]));
  if (pool === undefined) return failed(UNREADABLE_RESPONSE);
  if (pool.state === "unavailable") {
    // No plan is a steady state rather than a failed read, so there is nothing to retry.
    if (pool.description === "no active plan") return withoutPlanLimits(checkedAt);
    return failed(glmUnavailableMessage(pool.description));
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const { id, kind, label, windowDurationMins } of GLM_WINDOWS) {
    // Only an unambiguous meter is shown: duplicates may each be a different quota.
    const [candidate, ...duplicates] = pool.meters.filter(
      (meter) => Predicate.isObject(meter) && meter.meterId === id,
    );
    if (duplicates.length > 0 || !Predicate.isObject(candidate)) continue;
    const usedPercent = candidate.usedPercent;
    if (usedPercent === undefined) continue;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) {
      return failed(UNREADABLE_RESPONSE);
    }
    const resetsAt = resetsAtIso(candidate.resetsAt);
    windows.push({
      id,
      kind,
      label,
      usedPercent: clampPercent(usedPercent),
      windowDurationMins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (windows.length === 0) return withoutPlanLimits(checkedAt);
  const plan = pool.description?.trim();
  return {
    ...makeUsageLimits({ checkedAt, windows }),
    ...(plan ? { plan } : {}),
  };
}

// `effect-acp` drops the `quota` capability while decoding `initialize`, so support is learned
// from the reply: JSON-RPC "method not found" means the bridge predates `quota/status`.
const isUnsupportedQuota = (error: EffectAcpErrors.AcpError): boolean =>
  error._tag === "AcpRequestError" && error.code === -32601;

export const readZcodeQuotaStatus = Effect.fn("ZcodeProvider.readZcodeQuotaStatus")(function* (
  runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "request">,
  timeoutMs: number,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  const response = yield* runtime
    .request(QUOTA_STATUS_METHOD, {})
    .pipe(Effect.timeoutOption(timeoutMs), Effect.result);
  if (Result.isFailure(response)) {
    return isUnsupportedQuota(response.failure)
      ? withoutPlanLimits(checkedAt)
      : failed("Could not read ZCode GLM Coding Plan usage.");
  }
  return Option.isNone(response.success)
    ? failed("ZCode did not answer the usage check in time. Try again later.")
    : parseZcodeQuotaStatus(response.success.value, checkedAt);
});

export const probeZcodeUsageLimits = Effect.fn("ZcodeProvider.probeZcodeUsageLimits")(function* (
  settings: ZcodeSettings,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const failed = () =>
    makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Could not read ZCode GLM Coding Plan usage.",
    });
  if (!settings.enabled) return undefined;
  const target = yield* resolveZcodeProbeTarget(settings, environment).pipe(Effect.result);
  if (Result.isFailure(target)) return failed();
  const timeoutMs = zcodeProbeTimeoutMs(environment);
  const usageLimits = yield* Effect.gen(function* () {
    const runtime = yield* makeZcodeAcpRuntime({
      resolved: target.success.resolved,
      environment: target.success.environment,
      cwd: yield* HostProcess.WorkingDirectory,
      clientInfo: { name: "t3-code-usage-probe", version: "0.0.0" },
    });
    const initialized = yield* runtime.initialize().pipe(Effect.timeoutOption(timeoutMs));
    if (Option.isNone(initialized)) return failed();
    return yield* readZcodeQuotaStatus(runtime, timeoutMs);
  }).pipe(Effect.scoped, Effect.result);
  return Result.isFailure(usageLimits) ? failed() : usageLimits.success;
});
