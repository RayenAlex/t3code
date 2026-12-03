import { ArrowUpRight, RefreshCw } from "lucide-react";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { useClientSettings } from "../../hooks/useSettings";
import { formatShortTimestamp } from "../../timestampFormat";
import type { GeminiQuotaCardState, GeminiQuotaTier } from "../core/geminiQuota";
import { useDockCopy } from "./panelContext";
import { QuotaProgressRow } from "./QuotaProgressRow";

const TIER_STYLE = {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Google AI product tier name
  ultra: { color: "#e0b23c", label: "Google AI Ultra" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Google AI product tier name
  pro: { color: "#a78bfa", label: "Google AI Pro" },
} as const satisfies Record<GeminiQuotaTier, unknown>;

function GeminiQuotaTierPill({ tier }: { readonly tier: GeminiQuotaTier }) {
  const { color, label } = TIER_STYLE[tier];
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            aria-label={label}
            className="inline-flex shrink-0 items-center gap-0.75 rounded-full border px-1.5 py-0.5 text-3xs leading-none font-bold tracking-wide uppercase"
            style={{
              color,
              backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
              borderColor: `color-mix(in srgb, ${color} 35%, transparent)`,
            }}
          />
        }
      >
        <span aria-hidden="true" className="size-[5px] rounded-full bg-current" />
        {label.replace("Google AI ", "")}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={8}>
        {label}
      </TooltipPopup>
    </Tooltip>
  );
}

export function RightRailGeminiQuotaCard({
  card,
  now,
  refreshing,
  onRefresh,
  onOpenUsage,
}: {
  readonly card: GeminiQuotaCardState;
  readonly now: number;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly onOpenUsage: () => void;
}) {
  const copy = useDockCopy();
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const checkedAt = card.status === "ready" ? card.checkedAt : null;
  const checkedTime = checkedAt ? formatShortTimestamp(checkedAt, timestampFormat) : "";
  const hasPace =
    card.status === "ready" &&
    (card.fiveHour?.paceRemainingPercent != null || card.weekly?.paceRemainingPercent != null);
  return (
    <TooltipProvider>
      <section
        data-custom-dock-gemini-quota="inline"
        aria-label={copy.geminiQuota}
        className="dropdown-glass pointer-events-auto shrink-0 overflow-hidden rounded-2xl border border-border/75 bg-card/95 text-card-foreground shadow-sm"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5 pb-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium text-muted-foreground">
            <h2 className="min-w-0 truncate">{copy.geminiQuota}</h2>
            {card.tier !== null && <GeminiQuotaTierPill tier={card.tier} />}
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-2xs leading-none font-semibold text-foreground" />
                }
              >
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: card.accentColor }}
                  aria-hidden="true"
                />
                <span>{card.accountLabel}</span>
              </TooltipTrigger>
              <TooltipPopup side="left" sideOffset={12}>
                {card.email ?? card.accountLabel}
              </TooltipPopup>
            </Tooltip>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={refreshing}
                    aria-label={copy.refreshQuota}
                    onClick={onRefresh}
                  />
                }
              >
                <RefreshCw aria-hidden="true" className={refreshing ? "opacity-45" : undefined} />
              </TooltipTrigger>
              <TooltipPopup side="top">{copy.refreshQuota}</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={copy.openUsage}
                    onClick={onOpenUsage}
                  />
                }
              >
                <ArrowUpRight aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup side="top">{copy.openUsage}</TooltipPopup>
            </Tooltip>
          </div>
        </header>
        <div className="px-3 pt-1 pb-3">
          {card.status === "ready" ? (
            <>
              <QuotaProgressRow
                label={copy.quotaFiveHour}
                windowState={card.fiveHour}
                accentColor={card.accentColor}
                now={now}
              />
              <div className="mt-2.5">
                <QuotaProgressRow
                  label={copy.quotaWeekly}
                  windowState={card.weekly}
                  accentColor={card.accentColor}
                  now={now}
                />
              </div>
              <footer className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-border/65 pt-2 text-3xs text-muted-foreground">
                {hasPace && <span>{gt`Vertical line: even usage pace`}</span>}
                {checkedAt && checkedTime && (
                  <time className="ml-auto tabular-nums" dateTime={checkedAt}>
                    {gt`Updated at ${{ time: checkedTime }}`}
                  </time>
                )}
              </footer>
            </>
          ) : (
            <p className="text-xs leading-snug text-muted-foreground">
              {card.message ?? copy.quotaUnavailable}
            </p>
          )}
        </div>
      </section>
    </TooltipProvider>
  );
}
