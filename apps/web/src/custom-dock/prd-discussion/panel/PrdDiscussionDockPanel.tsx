import { Maximize2, MessageSquareText } from "lucide-react";
import { useStore } from "zustand";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import en from "../../copy/en.json";
import { useDockCopy } from "../../host/panelContext";
import type { CustomDockPanelDefinition } from "../../host/types";
import { useDiscussionEnvironment } from "../hooks/useDiscussionEnvironment";
import { discussionShellStore, openDiscussionShell } from "../store/discussionShellStore";

function ChiefStewardDockPanel() {
  const copy = useDockCopy();
  const storedEnvId = useStore(discussionShellStore, (state) => state.environmentId);
  const env = useDiscussionEnvironment(storedEnvId);

  return (
    <div className="flex flex-col gap-3 p-3" data-steward-dock-panel="">
      <div
        className="rounded-xl border border-border bg-card p-3 shadow-xs"
        data-steward-dock-card=""
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-xs font-bold text-primary-foreground">
              {copy.stewardAvatarChar}
            </div>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold">{copy.stewardDockSummaryTitle}</h3>
              <p className="truncate text-xs text-muted-foreground">
                {env.stewardRuns[0]?.title || copy.stewardStatusIdle}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {env.stewardOpenQuestions.length > 0 && (
              <Badge size="sm" variant="warning">
                {copy.stewardDockPendingGates.replace(
                  "{count}",
                  String(env.stewardOpenQuestions.length),
                )}
              </Badge>
            )}
            {env.activeEnvironmentId !== null && (
              <Badge
                size="sm"
                variant={
                  !env.workflowsEnabled
                    ? "warning"
                    : env.stewardNeedsUpgrade ||
                        env.stewardHasNewerTemplateRevision ||
                        (env.stewardHasNewerVersion && !env.stewardCurrentInstalled)
                      ? "warning"
                      : env.stewardInstalled
                        ? "success"
                        : "secondary"
                }
              >
                {!env.workflowsEnabled
                  ? copy.prdWorkflowsOffBadge
                  : env.stewardNeedsUpgrade
                    ? copy.stewardHeaderBadgeUpgrade
                    : env.stewardHasNewerTemplateRevision ||
                        (env.stewardHasNewerVersion && !env.stewardCurrentInstalled)
                      ? copy.stewardHeaderBadgeClientOutdated
                      : env.stewardInstalled
                        ? copy.stewardHeaderBadgeReady
                        : copy.stewardHeaderBadgeNotInstalled}
              </Badge>
            )}
          </div>
        </div>

        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {copy.stewardDockSummaryDesc}
        </p>

        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="default"
            data-steward-open-workbench=""
            onClick={() =>
              openDiscussionShell({
                environmentId: env.activeEnvironmentId,
                stewardRunId: env.stewardRuns[0]?.runId ?? null,
              })
            }
          >
            <Maximize2 className="size-3.5" />
            {copy.stewardDockOpenBtn}
          </Button>
        </div>
      </div>

      {!env.workflowsEnabled && env.activeEnvironmentId !== null && (
        <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <MessageSquareText className="size-3.5" />
            {copy.prdWorkflowsOffBadge}
          </div>
          <p className="mt-1 leading-relaxed">{copy.prdWorkflowsOffDesc}</p>
        </div>
      )}
    </div>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "chief-steward",
  title: en.stewardTitle,
  icon: "discussion",
  order: 20,
  renderPanel: () => <ChiefStewardDockPanel />,
  renderIdlePanel: () => <ChiefStewardDockPanel />,
};
