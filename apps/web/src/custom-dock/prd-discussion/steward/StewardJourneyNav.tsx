import { Check } from "lucide-react";

import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import type { StewardJourneyStage, StewardRunPhase } from "./stewardSchemas";

export interface StewardJourneyNavProps {
  readonly activeView: StewardJourneyStage;
  readonly runPhase: StewardRunPhase;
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

export function StewardJourneyNav({ activeView, runPhase, onSelectView }: StewardJourneyNavProps) {
  const copy = useDockCopy();
  const currentPhaseIndex = phaseToOrderIndex(runPhase);

  const items: ReadonlyArray<{
    readonly stage: StewardJourneyStage;
    readonly indexLabel: string;
    readonly title: string;
    readonly subtitle: string;
  }> = [
    {
      stage: "align",
      indexLabel: "1",
      title: copy.stewardJourneyAlignTitle,
      subtitle: copy.stewardJourneyAlignSub,
    },
    {
      stage: "design",
      indexLabel: "2",
      title: copy.stewardJourneyDesignTitle,
      subtitle: copy.stewardJourneyDesignSub,
    },
    {
      stage: "build",
      indexLabel: "3",
      title: copy.stewardJourneyBuildTitle,
      subtitle: copy.stewardJourneyBuildSub,
    },
    {
      stage: "report",
      indexLabel: "4",
      title: copy.stewardJourneyReportTitle,
      subtitle: copy.stewardJourneyReportSub,
    },
  ];

  return (
    <nav
      aria-label={copy.stewardTitle}
      data-steward-journey-nav=""
      className="grid shrink-0 grid-cols-2 gap-1.5 border-b border-border bg-muted/35 px-4 py-2.5 sm:grid-cols-4"
    >
      {items.map((item) => {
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
              "flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors",
              isActive
                ? "border-border bg-card text-foreground shadow-xs"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground",
            )}
          >
            <span
              className={cn(
                "grid size-5 shrink-0 place-items-center rounded-full border text-2xs font-bold",
                isActive
                  ? "border-primary bg-primary text-primary-foreground"
                  : isDone
                    ? "border-success/50 bg-success/12 text-success-foreground"
                    : "border-border text-muted-foreground",
              )}
            >
              {isDone && !isActive ? <Check className="size-3" /> : item.indexLabel}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-xs font-semibold leading-tight">
                {item.title}
              </span>
              <span className="block truncate text-2xs text-muted-foreground">{item.subtitle}</span>
            </span>
          </button>
        );
      })}
    </nav>
  );
}
