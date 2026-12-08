import { Check } from "lucide-react";

import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import type { StewardJourneyStage, StewardRunPhase } from "./stewardSchemas";

export interface StewardJourneyNavProps {
  readonly activeView: StewardJourneyStage;
  readonly runPhase: StewardRunPhase;
  readonly hideDesign?: boolean | undefined;
  readonly onSelectView: (stage: StewardJourneyStage) => void;
}

const STAGE_ORDER: ReadonlyArray<StewardJourneyStage> = ["align", "design", "build", "report"];

function phaseToOrderIndex(phase: StewardRunPhase): number {
  switch (phase) {
    case "align":
      return 0;
    case "design":
      return 1;
    case "build":
    case "cancelled":
      return 2;
    case "report":
    case "done":
      return 3;
  }
}

export function StewardJourneyNav({
  activeView,
  runPhase,
  hideDesign = false,
  onSelectView,
}: StewardJourneyNavProps) {
  const copy = useDockCopy();
  const currentPhaseIndex = phaseToOrderIndex(runPhase);

  const allItems: ReadonlyArray<{
    readonly stage: StewardJourneyStage;
    readonly title: string;
    readonly subtitle: string;
  }> = [
    {
      stage: "align",
      title: copy.stewardJourneyAlignTitle,
      subtitle: copy.stewardJourneyAlignSub,
    },
    {
      stage: "design",
      title: copy.stewardJourneyDesignTitle,
      subtitle: copy.stewardJourneyDesignSub,
    },
    {
      stage: "build",
      title: copy.stewardJourneyBuildTitle,
      subtitle: copy.stewardJourneyBuildSub,
    },
    {
      stage: "report",
      title: copy.stewardJourneyReportTitle,
      subtitle: copy.stewardJourneyReportSub,
    },
  ];

  const visibleItems = hideDesign ? allItems.filter((item) => item.stage !== "design") : allItems;

  return (
    <nav
      aria-label={copy.stewardTitle}
      data-steward-journey-nav=""
      className="shrink-0 border-b border-border bg-muted/30 px-5 py-3"
    >
      <div
        className={cn(
          "mx-auto grid max-w-5xl gap-2",
          hideDesign ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2 sm:grid-cols-4",
        )}
      >
        {visibleItems.map((item, visibleIndex) => {
          const idx = STAGE_ORDER.indexOf(item.stage);
          const isActive = activeView === item.stage;
          const isDone = runPhase === "done" || idx < currentPhaseIndex;

          return (
            <button
              key={item.stage}
              type="button"
              data-steward-journey-step={item.stage}
              data-active={isActive ? "true" : "false"}
              onClick={() => onSelectView(item.stage)}
              className={cn(
                "flex items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors",
                isActive
                  ? "border-info/50 bg-info/8 text-foreground shadow-xs"
                  : "border-border/70 bg-card/80 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "grid size-6 shrink-0 place-items-center rounded-full border text-xs font-bold",
                  isActive
                    ? "border-primary bg-primary text-primary-foreground"
                    : isDone
                      ? "border-success/50 bg-success/12 text-success-foreground"
                      : "border-border bg-background text-muted-foreground",
                )}
              >
                {isDone && !isActive ? <Check className="size-3.5" /> : String(visibleIndex + 1)}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold leading-snug">
                  {item.title}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {item.subtitle}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
