import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import {
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";

export type QuotaTone = "normal" | "warning" | "error";

export interface QuotaWindowState {
  readonly window: ServerProviderUsageWindow;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly paceRemainingPercent: number | null;
  readonly pace: LimitPace | null;
  readonly tone: QuotaTone;
}

export function toQuotaWindowState(
  window: ServerProviderUsageWindow,
  now: number,
): QuotaWindowState {
  const remaining = remainingPercent(window);
  const used = Math.round(Math.max(0, Math.min(100, window.usedPercent)));
  return {
    window,
    remainingPercent: remaining,
    usedPercent: used,
    paceRemainingPercent: paceRemainingPercent(window, now),
    pace: paceOf(window, now),
    tone: remaining <= 10 ? "error" : remaining <= 20 ? "warning" : "normal",
  };
}
