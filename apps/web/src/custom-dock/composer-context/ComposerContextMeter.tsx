import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useLocale } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useQuietThreadProjection } from "~/state/entities";

import { ComposerContextDetails, occupancyTone } from "./ComposerContextDetails";
import { ComposerOutputRate } from "./ComposerOutputRate";
import { deriveComposerContextWindow } from "./contextDetails";

export type ComposerContextPlacement = "inline" | "tray";

export function ComposerContextMeter({
  scope,
  canCompact,
  modelSelection,
  providers,
  onCompact,
  placement = "inline",
}: {
  readonly scope: ScopedThreadRef | null;
  readonly canCompact: boolean;
  readonly modelSelection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onCompact: () => void;
  readonly placement?: ComposerContextPlacement | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const projection = useQuietThreadProjection(scope)?.projection ?? null;
  const usage = deriveComposerContextWindow(projection);
  const percent = usage?.usedPercentage ?? null;
  const badge =
    percent === null
      ? null
      : new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100);
  const tone = occupancyTone(percent);
  const tokens = new Intl.NumberFormat(locale).format(usage?.usedTokens ?? 0);
  const percentText =
    percent === null
      ? null
      : new Intl.NumberFormat(locale, {
          style: "percent",
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }).format(percent / 100);
  const label =
    usage === null
      ? gt`Context window: no usage reported`
      : percentText === null
        ? gt`Context window: ${{ tokens }} tokens used`
        : gt`Context window: ${{ percentage: percentText }} used`;
  const inTray = placement === "tray";

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          disabled={open}
          side="top"
          label={
            usage?.maxTokens
              ? gt`${{ usageLabel: label }} · ${{ used: tokens }} / ${{ max: new Intl.NumberFormat(locale).format(usage.maxTokens) }} tokens`
              : label
          }
          render={
            <PopoverTrigger
              render={
                <Button
                  size={inTray ? "xs" : badge === null ? "icon-sm" : "sm"}
                  variant={open || (!inTray && badge !== null) ? "outline" : "ghost"}
                  type="button"
                  aria-label={label}
                  data-composer-context-meter={placement}
                />
              }
            />
          }
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className={`${inTray ? "size-3.5" : "size-4.5"} shrink-0 ${tone}`}
          >
            <circle
              cx="10"
              cy="10"
              r="7"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              className="opacity-30"
            />
            {percent !== null && percent > 0 ? (
              <circle
                cx="10"
                cy="10"
                r="7"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                pathLength="100"
                strokeDasharray={`${percent} 100`}
                transform="rotate(-90 10 10)"
              />
            ) : null}
          </svg>
          {badge === null ? null : (
            <span className={`text-xs font-semibold tabular-nums ${tone}`}>{badge}</span>
          )}
        </SharedTooltipTrigger>
        {open ? (
          <PopoverContent
            width="md"
            padding="none"
            side="top"
            align="start"
            sideOffset={10}
            touchBackdrop
          >
            <ComposerContextDetails
              projection={projection}
              scope={scope}
              usage={usage}
              canCompact={
                canCompact &&
                usage !== null &&
                resolvePendingHandoff(projection, modelSelection, providers) === null
              }
              onCompact={() => {
                setOpen(false);
                onCompact();
              }}
              onClose={() => setOpen(false)}
            />
          </PopoverContent>
        ) : null}
      </Popover>
      {scope && projection ? (
        <ComposerOutputRate scope={scope} projection={projection} placement={placement} />
      ) : null}
    </>
  );
}
