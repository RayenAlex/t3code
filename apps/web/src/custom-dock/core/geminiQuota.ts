import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import { resolveThreadDetailsLimits } from "../../components/chat/ThreadDetailsUsage.logic";
import { toQuotaWindowState, type QuotaWindowState } from "./quotaWindow";

const FIVE_HOUR_MINS = 5 * 60;
const WEEKLY_MINS = 7 * 24 * 60;
const ANTIGRAVITY_DEFAULT_COLOR = "#8c7bd1";

export type GeminiQuotaTier = "pro" | "ultra";

export type GeminiQuotaCardState =
  | {
      readonly status: "ready";
      readonly instanceId: ProviderInstanceId;
      readonly accountLabel: string;
      readonly email: string | null;
      readonly accentColor: string;
      readonly tier: GeminiQuotaTier | null;
      readonly checkedAt: string | null;
      readonly fiveHour: QuotaWindowState | null;
      readonly weekly: QuotaWindowState | null;
    }
  | {
      readonly status: "unavailable";
      readonly instanceId: ProviderInstanceId;
      readonly accountLabel: string;
      readonly email: string | null;
      readonly accentColor: string;
      readonly tier: GeminiQuotaTier | null;
      readonly message: string | null;
    };

type GeminiFamily = "default" | "argon" | "carbon";

function geminiQuotaTier(label: string | undefined): GeminiQuotaTier | null {
  const text = label?.toLowerCase() ?? "";
  if (text.includes("ultra")) return "ultra";
  if (text.includes("pro")) return "pro";
  return null;
}

function modelGeminiFamily(model: string | null): GeminiFamily {
  const base = model?.slice(model.lastIndexOf("/") + 1).toLowerCase() ?? "";
  if (!base.startsWith("gemini")) return "default";
  if (base.includes("argon")) return "argon";
  if (base.includes("carbon")) return "carbon";
  return "default";
}

function windowGeminiFamily(id: string): GeminiFamily | null {
  const lower = id.toLowerCase();
  if (!lower.startsWith("gemini")) return null;
  if (lower.includes("argon")) return "argon";
  if (lower.includes("carbon")) return "carbon";
  return "default";
}

function isFiveHourWindow(window: ServerProviderUsageWindow): boolean {
  return (
    window.kind === "session" ||
    window.windowDurationMins === FIVE_HOUR_MINS ||
    window.id.toLowerCase().endsWith("-5h")
  );
}

function isWeeklyWindow(window: ServerProviderUsageWindow): boolean {
  return (
    window.kind === "weekly" ||
    window.windowDurationMins === WEEKLY_MINS ||
    window.id.toLowerCase().endsWith("-weekly")
  );
}

function pickGeminiWindow(
  windows: readonly ServerProviderUsageWindow[],
  preferredFamily: GeminiFamily,
  matchesCadence: (window: ServerProviderUsageWindow) => boolean,
): ServerProviderUsageWindow | null {
  const candidates = windows.filter(
    (window) => windowGeminiFamily(window.id) !== null && matchesCadence(window),
  );
  if (candidates.length === 0) return null;
  return (
    candidates.find((window) => windowGeminiFamily(window.id) === preferredFamily) ??
    candidates.find((window) => windowGeminiFamily(window.id) === "default") ??
    candidates[0] ??
    null
  );
}

function resolveWindowsFromLimits(
  limits: ServerProviderUsageLimits,
  preferredFamily: GeminiFamily,
  now: number,
): {
  readonly fiveHour: QuotaWindowState | null;
  readonly weekly: QuotaWindowState | null;
} {
  const fiveHour = pickGeminiWindow(limits.windows, preferredFamily, isFiveHourWindow);
  const weekly = pickGeminiWindow(limits.windows, preferredFamily, isWeeklyWindow);
  return {
    fiveHour: fiveHour ? toQuotaWindowState(fiveHour, now) : null,
    weekly: weekly ? toQuotaWindowState(weekly, now) : null,
  };
}

export function resolveGeminiQuotaCard(input: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): GeminiQuotaCardState | null {
  if (input.providerInstanceId === null) return null;
  const provider = input.providers.find((entry) => entry.instanceId === input.providerInstanceId);
  if (!provider) return null;

  const hasGeminiWindow = (provider.usageLimits?.windows ?? []).some(
    (window) => windowGeminiFamily(window.id) !== null,
  );
  if (provider.driver !== "antigravity" && !hasGeminiWindow) return null;

  const accountLabel = provider.displayName?.trim() || provider.auth.email?.trim() || "Antigravity";
  const email = provider.auth.email?.trim() || null;
  const accentColor =
    normalizeProviderAccentColor(provider.accentColor) ?? ANTIGRAVITY_DEFAULT_COLOR;
  const tier = geminiQuotaTier(provider.usageLimits?.plan) ?? geminiQuotaTier(provider.auth.label);
  const preferredFamily = modelGeminiFamily(input.model);

  const resolved = resolveThreadDetailsLimits(
    provider.instanceId,
    input.model,
    input.providers,
    input.sources,
    input.now,
  );

  if (resolved === null) {
    return {
      status: "unavailable",
      instanceId: provider.instanceId,
      accountLabel,
      email,
      accentColor,
      tier,
      message: null,
    };
  }

  if (resolved.kind === "pool") {
    const poolWindows: ServerProviderUsageWindow[] = resolved.windows.map((window) => ({
      id: window.id,
      kind: window.kind,
      label: window.label,
      usedPercent: window.usedPercent,
      ...(window.resets[0]?.member.window.resetsAt
        ? { resetsAt: window.resets[0].member.window.resetsAt }
        : {}),
      ...(window.members[0]?.window.windowDurationMins !== undefined
        ? { windowDurationMins: window.members[0].window.windowDurationMins }
        : {}),
    }));
    const fiveHour = pickGeminiWindow(poolWindows, preferredFamily, isFiveHourWindow);
    const weekly = pickGeminiWindow(poolWindows, preferredFamily, isWeeklyWindow);
    if (fiveHour === null && weekly === null) {
      return {
        status: "unavailable",
        instanceId: provider.instanceId,
        accountLabel,
        email,
        accentColor,
        tier,
        message: null,
      };
    }
    return {
      status: "ready",
      instanceId: provider.instanceId,
      accountLabel,
      email,
      accentColor,
      tier,
      checkedAt: null,
      fiveHour: fiveHour ? toQuotaWindowState(fiveHour, input.now) : null,
      weekly: weekly ? toQuotaWindowState(weekly, input.now) : null,
    };
  }

  const notice = limitsNotice(resolved.limits);
  if (notice !== null) {
    return {
      status: "unavailable",
      instanceId: provider.instanceId,
      accountLabel,
      email,
      accentColor,
      tier,
      message: notice,
    };
  }

  const { fiveHour, weekly } = resolveWindowsFromLimits(
    resolved.limits,
    preferredFamily,
    input.now,
  );
  if (fiveHour === null && weekly === null) {
    return {
      status: "unavailable",
      instanceId: provider.instanceId,
      accountLabel,
      email,
      accentColor,
      tier,
      message: null,
    };
  }

  return {
    status: "ready",
    instanceId: provider.instanceId,
    accountLabel,
    email,
    accentColor,
    tier,
    checkedAt: resolved.limits.checkedAt,
    fiveHour,
    weekly,
  };
}
