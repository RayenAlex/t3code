import type { EnvironmentId, ProjectId, WorkflowQuestion, WorkflowRun } from "@t3tools/contracts";
import { Plus } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select";
import { useDockCopy } from "../../host/panelContext";
import type { PrdWorkflowStoreClient } from "../roles/roleLibraryStore";
import { StewardAlignPane, type StewardProjectOption } from "./StewardAlignPane";
import { StewardBuildPane } from "./StewardBuildPane";
import { StewardDesignPane } from "./StewardDesignPane";
import { StewardJourneyNav } from "./StewardJourneyNav";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardReportPane } from "./StewardReportPane";
import { StewardRosterSection } from "./StewardRosterSection";
import { StewardTalkBar } from "./StewardTalkBar";
import type { StewardJourneyStage, StewardRunPhase } from "./stewardSchemas";
import { useStewardTeamConfig } from "./teamConfigStore";
import { useChiefStewardRun } from "./useChiefStewardRun";

export interface StewardWorkbenchViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly stewardInstalled: boolean;
  readonly runs: ReadonlyArray<WorkflowRun>;
  readonly openQuestions: ReadonlyArray<WorkflowQuestion>;
  readonly selectedRunId: string | null;
  readonly onSelectRunId: (runId: string | null) => void;
  readonly projects: ReadonlyArray<StewardProjectOption>;
  readonly storeClient?: PrdWorkflowStoreClient | undefined;
  readonly active: boolean;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

function statusPillInfo(
  phase: StewardRunPhase | null,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "info" | "warning" | "success" | "secondary" | "error";
} {
  switch (phase) {
    case "align":
      return { label: copy.stewardStatusAlign, variant: "info" };
    case "design":
      return { label: copy.stewardStatusDesign, variant: "warning" };
    case "build":
      return { label: copy.stewardStatusBuild, variant: "info" };
    case "report":
    case "done":
      return {
        label: phase === "done" ? copy.stewardStatusDone : copy.stewardStatusReport,
        variant: "success",
      };
    case "cancelled":
      return { label: copy.stewardStatusCancelled, variant: "error" };
    case null:
      return { label: copy.stewardStatusIdle, variant: "secondary" };
  }
}

export function StewardWorkbenchView({
  environmentId,
  workflowsEnabled,
  stewardInstalled,
  runs,
  openQuestions,
  selectedRunId,
  onSelectRunId,
  projects,
  storeClient,
  active,
  onOpenThread,
}: StewardWorkbenchViewProps) {
  const copy = useDockCopy();
  const teamStore = useStewardTeamConfig(environmentId, storeClient);

  const activeRun =
    selectedRunId !== null
      ? (runs.find((r) => r.runId === selectedRunId) ?? runs[0] ?? null)
      : (runs[0] ?? null);

  const parsed = useChiefStewardRun({
    environmentId,
    run: activeRun,
    openQuestions,
    teamConfig: teamStore.config,
    active: active && workflowsEnabled && stewardInstalled && activeRun !== null,
  });

  const [composingNew, setComposingNew] = useState(activeRun === null);
  const [configOpen, setConfigOpen] = useState(false);
  const [selectedView, setSelectedView] = useState<StewardJourneyStage>(
    parsed?.currentJourneyStage ?? "align",
  );
  const [selectedProjectRoot, setSelectedProjectRoot] = useState<string>(
    projects[0]?.workspaceRoot ?? "",
  );

  const phaseKey = `${activeRun?.runId ?? "none"}::${parsed?.phase ?? "none"}`;
  const [trackedPhaseKey, setTrackedPhaseKey] = useState(phaseKey);
  if (trackedPhaseKey !== phaseKey) {
    setTrackedPhaseKey(phaseKey);
    if (activeRun === null) {
      setComposingNew(true);
      setSelectedView("align");
    } else if (parsed !== null) {
      setComposingNew(false);
      setSelectedView(parsed.currentJourneyStage);
    }
  }

  const effectiveProject =
    projects.find((p) => p.workspaceRoot === selectedProjectRoot) ?? projects[0] ?? null;

  const statusPill = statusPillInfo(
    composingNew || activeRun === null ? null : (parsed?.phase ?? "align"),
    copy,
  );
  const currentPhase: StewardRunPhase =
    composingNew || activeRun === null ? "align" : (parsed?.phase ?? "align");
  const activeStage: StewardJourneyStage =
    composingNew || activeRun === null ? "align" : selectedView;

  const activeDesignMember =
    parsed?.roster.find((m) => m.status === "running" && m.threadId !== null) ??
    parsed?.roster.find((m) => m.roleKind === "steward") ??
    null;

  return (
    <div
      data-steward-workbench=""
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col overflow-hidden border-x border-border bg-card">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-xs font-bold text-primary-foreground">
              {copy.stewardAvatarChar}
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-bold text-foreground">{copy.stewardTitle}</div>
              <p className="truncate text-2xs text-muted-foreground">{copy.stewardSubtitle}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge size="sm" variant={statusPill.variant} data-steward-status-pill="">
              {statusPill.label}
            </Badge>

            {runs.length > 0 && (
              <Select
                value={activeRun?.runId ?? ""}
                onValueChange={(value) => {
                  if (!value) return;
                  setComposingNew(false);
                  onSelectRunId(value);
                }}
              >
                <SelectTrigger size="xs" data-steward-run-select="">
                  <SelectValue>
                    {activeRun ? activeRun.title || activeRun.runId : copy.stewardRunSelectLabel}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {runs.map((r) => (
                    <SelectItem key={r.runId} value={r.runId}>
                      {r.title || r.runId}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}

            <Button
              type="button"
              size="xs"
              variant={composingNew ? "secondary" : "outline"}
              data-steward-new-task=""
              onClick={() => {
                setComposingNew(true);
                setSelectedView("align");
              }}
            >
              <Plus className="size-3" />
              {copy.stewardNewTaskButton}
            </Button>

            <Button
              type="button"
              size="xs"
              variant="outline"
              data-steward-top-config=""
              onClick={() => setConfigOpen(true)}
            >
              {copy.stewardConfigTeamButton}
            </Button>
          </div>
        </div>

        <StewardJourneyNav
          activeView={activeStage}
          runPhase={currentPhase}
          onSelectView={(stage) => {
            if (stage !== "align") setComposingNew(false);
            setSelectedView(stage);
          }}
        />

        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="flex flex-col gap-3 p-4">
            {activeStage === "align" && (
              <StewardAlignPane
                environmentId={environmentId}
                workflowsEnabled={workflowsEnabled}
                stewardInstalled={stewardInstalled}
                projects={projects}
                selectedProjectRoot={effectiveProject?.workspaceRoot ?? ""}
                onSelectProjectRoot={setSelectedProjectRoot}
                teamConfig={teamStore.config}
                onOpenTeamConfig={() => setConfigOpen(true)}
                composingNew={composingNew || activeRun === null}
                alignView={parsed?.align ?? null}
                activeGate={parsed?.activeGate ?? null}
                onStartedRun={(runId) => {
                  setComposingNew(false);
                  onSelectRunId(runId);
                }}
                onOpenThread={onOpenThread}
              />
            )}

            {activeStage === "design" && (
              <StewardDesignPane
                environmentId={environmentId}
                runId={activeRun?.runId ?? null}
                designView={parsed?.design ?? null}
                activeGate={parsed?.activeGate ?? null}
                activeDesignMember={activeDesignMember}
                onOpenThread={onOpenThread}
              />
            )}

            {activeStage === "build" && (
              <StewardBuildPane
                environmentId={environmentId}
                runId={activeRun?.runId ?? null}
                buildView={parsed?.build ?? null}
                activeGate={parsed?.activeGate ?? null}
                activeThreadsByStep={parsed?.activeThreadsByStep ?? new Map()}
                onOpenThread={onOpenThread}
              />
            )}

            {activeStage === "report" && (
              <StewardReportPane
                environmentId={environmentId}
                reportView={parsed?.report ?? null}
                activeGate={parsed?.activeGate ?? null}
                onOpenThread={onOpenThread}
              />
            )}
          </div>

          <StewardRosterSection
            environmentId={environmentId}
            projectId={(effectiveProject?.id as ProjectId | undefined) ?? null}
            workspaceCwd={effectiveProject?.workspaceRoot ?? null}
            runId={activeRun?.runId ?? null}
            storeClient={storeClient}
            teamConfig={teamStore.config}
            teamConfigEtag={teamStore.etag}
            onTeamConfigSaved={() => teamStore.refresh()}
            members={composingNew || activeRun === null ? null : (parsed?.roster ?? null)}
            configOpen={configOpen}
            onToggleConfig={(next) => setConfigOpen(next ?? !configOpen)}
            onOpenThread={onOpenThread}
          />
        </div>

        <StewardTalkBar
          environmentId={environmentId}
          runId={composingNew ? null : (activeRun?.runId ?? null)}
          runStatus={composingNew ? null : (activeRun?.status ?? null)}
          runEndedAt={composingNew ? null : (activeRun?.endedAt ?? null)}
        />
      </div>
    </div>
  );
}
