import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { ArrowUpRight, Gauge, RefreshCw } from "lucide-react";
import { useGT, useMessages } from "gt-react";

import { Button } from "../../components/ui/button";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { useClientSettings } from "../../hooks/useSettings";
import { formatShortTimestamp } from "../../timestampFormat";
import type { GeminiQuotaCardState, GeminiQuotaWindowState } from "../core/geminiQuota";
import { useDockCopy } from "./panelContext";

// oxlint-disable-next-line t3code/no-em-dash-copy -- missing metric indicator matching Session Glance
const DASH = "\u2014";

function valueToneClass(tone: GeminiQuotaWindowState["tone"] | null): string {
  if (tone === "error") return "text-destructive-foreground";
  if (tone === "warning") return "text-warning-foreground";
  if (tone === "normal") return "text-foreground";
  return "text-muted-foreground";
}

function fillToneClass(tone: GeminiQuotaWindowState["tone"]): string {
  if (tone === "error") return "bg-destructive-foreground";
  if (tone === "warning") return "bg-warning-foreground";
  return "";
}

type QuotaWindowProps = {
  readonly label: string;
  readonly windowState: GeminiQuotaWindowState | null;
  readonly accentColor: string;
  readonly now: number;
};

function useQuotaWindowText(
  { label, windowState, now }: QuotaWindowProps,
  style: "full" | "refill",
) {
  const copy = useDockCopy();
  const messages = useMessages();
  const resetsIn = windowState ? formatResetsIn(windowState.window, now, messages, style) : null;
  const remainingText = windowState
    ? copy.quotaRemaining.replace("{value}", String(windowState.remainingPercent))
    : DASH;
  const tooltip = windowState
    ? [
        copy.quotaRowTooltip
          .replace("{label}", label)
          .replace("{remaining}", String(windowState.remainingPercent))
          .replace("{used}", String(windowState.usedPercent)),
        resetsIn,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ")
    : label;
  return { resetsIn, remainingText, tooltip };
}

function QuotaProgressTrack({
  label,
  windowState,
  accentColor,
  remainingText,
  className,
}: Omit<QuotaWindowProps, "now"> & {
  readonly remainingText: string;
  readonly className: string;
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={windowState?.remainingPercent}
      aria-valuetext={remainingText}
      className={`relative overflow-hidden rounded-full ${className}`}
    >
      {windowState && windowState.remainingPercent > 0 && (
        <span
          className={`absolute inset-y-0 left-0 rounded-full ${fillToneClass(windowState.tone)}`}
          style={{
            width: `${windowState.remainingPercent}%`,
            ...(windowState.tone === "normal" ? { backgroundColor: accentColor } : {}),
          }}
        />
      )}
      {windowState && windowState.paceRemainingPercent !== null && (
        <span
          aria-hidden="true"
          className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/65"
          style={{
            left: `clamp(1px, ${windowState.paceRemainingPercent}%, calc(100% - 1px))`,
          }}
        />
      )}
    </div>
  );
}

export function QuotaProgressRow(props: QuotaWindowProps) {
  const { label, windowState, accentColor } = props;
  const { resetsIn, remainingText, tooltip } = useQuotaWindowText(props, "refill");

  return (
    <Tooltip>
      <TooltipTrigger render={<div className="space-y-1" />}>
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0 font-medium text-foreground/90">{label}</span>
            {resetsIn && (
              <span className="truncate text-2xs text-muted-foreground tabular-nums">
                {resetsIn}
              </span>
            )}
          </span>
          <span
            className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${valueToneClass(windowState?.tone ?? null)}`}
          >
            {remainingText}
          </span>
        </div>
        <QuotaProgressTrack
          label={label}
          windowState={windowState}
          accentColor={accentColor}
          remainingText={remainingText}
          className="h-1.5 w-full bg-muted"
        />
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

function GeminiQuotaWindow(props: QuotaWindowProps & { readonly primary?: boolean }) {
  const { label, windowState, accentColor, primary = false } = props;
  const { resetsIn, remainingText, tooltip } = useQuotaWindowText(props, "full");
  const tone = windowState?.tone ?? null;
  const nodeTone =
    tone === "error"
      ? "bg-destructive-foreground ring-3 ring-destructive-foreground/20"
      : tone === "warning"
        ? "bg-warning-foreground ring-3 ring-warning-foreground/20"
        : tone === "normal"
          ? "bg-success-foreground"
          : "border border-muted-foreground/60 bg-card";
  const track = (
    <QuotaProgressTrack
      label={label}
      windowState={windowState}
      accentColor={accentColor}
      remainingText={remainingText}
      className={`bg-muted-foreground/20 ${primary ? "h-1 w-full" : "h-0.75 min-w-8 flex-1"}`}
    />
  );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div className={`flex ${primary ? "items-center gap-2.5" : "items-start gap-2"}`} />
        }
      >
        {primary ? (
          <>
            <span className="grid size-8 shrink-0 place-items-center rounded-full border-2 border-border">
              <Gauge className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm leading-snug font-semibold">{label}</h3>
              {track}
              <div className="flex items-baseline gap-2 text-2xs text-muted-foreground tabular-nums">
                {resetsIn && <span className="min-w-0">{resetsIn}</span>}
                <strong
                  className={`ml-auto shrink-0 font-mono font-semibold ${valueToneClass(tone)}`}
                >
                  {windowState ? `${windowState.remainingPercent}%` : DASH}
                </strong>
              </div>
            </div>
          </>
        ) : (
          <>
            <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center">
              <span className={`size-2 rounded-full ${nodeTone}`} />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
                <h3 className="font-medium">{label}</h3>
                <span
                  className={`ml-auto font-mono text-2xs font-semibold tabular-nums ${valueToneClass(tone)}`}
                >
                  {remainingText}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                {track}
                {resetsIn && (
                  <span className="ml-auto max-w-full text-right text-2xs text-muted-foreground tabular-nums">
                    {resetsIn}
                  </span>
                )}
              </div>
            </div>
          </>
        )}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        {tooltip}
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
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex min-w-0 max-w-24 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-2xs leading-none font-semibold" />
                }
              >
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: card.accentColor }}
                  aria-hidden="true"
                />
                <span className="truncate">{card.accountLabel}</span>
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
              <GeminiQuotaWindow
                primary
                label={copy.quotaFiveHour}
                windowState={card.fiveHour}
                accentColor={card.accentColor}
                now={now}
              />
              <div className="mt-2.5">
                <GeminiQuotaWindow
                  label={copy.quotaWeekly}
                  windowState={card.weekly}
                  accentColor={card.accentColor}
                  now={now}
                />
              </div>
              {(hasPace || checkedTime) && (
                <footer className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-border/65 pt-2 text-3xs text-muted-foreground">
                  {hasPace && <span>{gt("Vertical line: even usage pace")}</span>}
                  {checkedAt && checkedTime && (
                    <time className="ml-auto tabular-nums" dateTime={checkedAt}>
                      {gt("Updated at {time}", { time: checkedTime })}
                    </time>
                  )}
                </footer>
              )}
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
