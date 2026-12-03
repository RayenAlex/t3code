import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { QuotaWindowState } from "../core/quotaWindow";
import { useDockCopy } from "./panelContext";

// oxlint-disable-next-line t3code/no-em-dash-copy -- missing metric indicator matching Session Glance
const DASH = "\u2014";

function valueToneClass(tone: QuotaWindowState["tone"] | null): string {
  if (tone === "error") return "text-destructive-foreground";
  if (tone === "warning") return "text-warning-foreground";
  if (tone === "normal") return "text-foreground";
  return "text-muted-foreground";
}

function fillToneClass(tone: QuotaWindowState["tone"]): string {
  if (tone === "error") return "bg-destructive-foreground";
  if (tone === "warning") return "bg-warning-foreground";
  return "";
}

type QuotaWindowProps = {
  readonly label: string;
  readonly windowState: QuotaWindowState | null;
  readonly accentColor: string;
  readonly now: number;
};

function useQuotaWindowText({ label, windowState, now }: QuotaWindowProps) {
  const copy = useDockCopy();
  const messages = useMessages();
  const resetsIn = windowState ? formatResetsIn(windowState.window, now, messages, "refill") : null;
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
  const { resetsIn, remainingText, tooltip } = useQuotaWindowText(props);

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
