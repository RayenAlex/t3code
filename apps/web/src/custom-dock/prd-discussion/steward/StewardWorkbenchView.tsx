import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  GitBranch,
  MessageSquarePlus,
  Plus,
  Users,
  X,
} from "lucide-react";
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
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import type { PrdWorkflowStoreClient } from "../roles/roleLibraryStore";
import { WorkflowInstallerCard } from "../views/WorkflowInstallerCard";
import { CHIEF_STEWARD_BUNDLE } from "../workflow/bundledWorkflow";
import { StewardAlignPane, type StewardProjectOption } from "./StewardAlignPane";
import { StewardBuildPane } from "./StewardBuildPane";
import { StewardDesignPane } from "./StewardDesignPane";
import { StewardJourneyNav } from "./StewardJourneyNav";
import { StewardPrototypePane } from "./StewardPrototypePane";
import type { StewardChatHandoffRequest } from "./stewardHandoff";
import {
  formatStewardFailureDetail,
  formatStewardStepDisplay,
  stewardFailureBadgeVariant,
  stewardFailureKindLabel,
} from "./stewardDiagnostics";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardReportPane } from "./StewardReportPane";
import { StewardRosterSection } from "./StewardRosterSection";
import { StewardTalkBar } from "./StewardTalkBar";
import type {
  StewardJourneyStage,
  StewardPrototypePolicy,
  StewardRequestedTier,
  StewardRunPhase,
  StewardTier,
} from "./stewardSchemas";
import { getActiveSeatCountForTier } from "./stewardSteps";
import { useStewardTeamConfig } from "./teamConfigStore";
import { useChiefStewardRun } from "./useChiefStewardRun";

export interface StewardWorkbenchViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly stewardInstalled: boolean;
  readonly stewardInstalledVersion: number | null;
  readonly stewardCurrentInstalled: boolean;
  readonly stewardHasNewerTemplateRevision?: boolean | undefined;
  readonly stewardNeedsUpgrade: boolean;
  readonly runs: ReadonlyArray<WorkflowRun>;
  readonly openQuestions: ReadonlyArray<WorkflowQuestion>;
  readonly selectedRunId: string | null;
  readonly onSelectRunId: (runId: string | null) => void;
  readonly projects: ReadonlyArray<StewardProjectOption>;
  readonly storeClient?: PrdWorkflowStoreClient | undefined;
  readonly active: boolean;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
  readonly onHandOffToChat?:
    | ((request: StewardChatHandoffRequest) => void | Promise<void>)
    | undefined;
}

function tierShortLabel(tier: StewardTier, copy: ReturnType<typeof useDockCopy>): string {
  switch (tier) {
    case "small":
      return copy.stewardTierSmallShort;
    case "medium":
      return copy.stewardTierMediumShort;
    case "large":
      return copy.stewardTierLargeShort;
  }
}

function tierBadgeVariant(tier: StewardTier): "secondary" | "info" | "warning" {
  switch (tier) {
    case "small":
      return "secondary";
    case "medium":
      return "info";
    case "large":
      return "warning";
  }
}

function statusPillInfo(
  phase: StewardRunPhase | null,
  runPaused: boolean,
  copy: ReturnType<typeof useDockCopy>,
  deliveryOutcome?: "verified" | "partial" | "blocked" | "delivered" | null,
  hasSlices = false,
): {
  readonly label: string;
  readonly variant: "info" | "warning" | "success" | "secondary" | "error";
} {
  if (runPaused) {
    return { label: copy.stewardStatusPaused, variant: "warning" };
  }
  switch (phase) {
    case "align":
      return { label: copy.stewardStatusAlign, variant: "info" };
    case "prototype":
      return { label: copy.stewardStatusPrototype, variant: "warning" };
    case "design":
      return { label: copy.stewardStatusDesign, variant: "warning" };
    case "build":
      return { label: copy.stewardStatusBuild, variant: "info" };
    case "report":
    case "done":
      if (deliveryOutcome === "blocked") {
        return { label: copy.stewardReportBlockedPill, variant: "error" };
      }
      if (deliveryOutcome === "partial") {
        return {
          label: hasSlices
            ? copy.stewardReportPartialBadge
            : copy.stewardReportCandidatePreservedBadge,
          variant: "warning",
        };
      }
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
  stewardInstalledVersion,
  stewardCurrentInstalled,
  stewardHasNewerTemplateRevision = false,
  stewardNeedsUpgrade,
  runs,
  openQuestions,
  selectedRunId,
  onSelectRunId,
  projects,
  storeClient,
  active,
  onOpenThread,
  onHandOffToChat,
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
  const [teamDrawerOpen, setTeamDrawerOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [selectedTier, setSelectedTier] = useState<StewardRequestedTier>("auto");
  const [selectedPrototypePolicy, setSelectedPrototypePolicy] =
    useState<StewardPrototypePolicy>("auto");
  const [signoffSubmitting, setSignoffSubmitting] = useState(false);
  const [copiedField, setCopiedField] = useState<"worktree" | "branch" | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [selectedView, setSelectedView] = useState<StewardJourneyStage>(
    parsed?.currentJourneyStage ?? "align",
  );
  const [selectedProjectRoot, setSelectedProjectRoot] = useState<string>(
    projects[0]?.workspaceRoot ?? "",
  );

  const currentRunId = activeRun?.runId ?? "none";
  const [trackedRunId, setTrackedRunId] = useState(currentRunId);
  if (trackedRunId !== currentRunId) {
    setTrackedRunId(currentRunId);
    setSignoffSubmitting(false);
    setCopiedField(null);
    setHandoffBusy(false);
  }

  const phaseKey = `${currentRunId}::${parsed?.phase ?? "none"}`;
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
    if (parsed?.phase !== "report") {
      setSignoffSubmitting(false);
    }
  }

  const signoffGateName =
    parsed?.activeGate?.kind === "signoff" ? parsed.activeGate.question.name : null;
  const [trackedSignoffGate, setTrackedSignoffGate] = useState<string | null>(signoffGateName);
  if (trackedSignoffGate !== signoffGateName) {
    setTrackedSignoffGate(signoffGateName);
    if (signoffGateName !== null) {
      setSignoffSubmitting(false);
    }
  }

  const effectiveProject =
    projects.find((p) => p.workspaceRoot === selectedProjectRoot) ?? projects[0] ?? null;

  const isComposing = composingNew || activeRun === null;
  const previewTier: StewardTier = selectedTier === "auto" ? "medium" : selectedTier;
  const activeTier: StewardTier = isComposing ? previewTier : (parsed?.effectiveTier ?? "medium");
  const hidePrototype = isComposing
    ? selectedPrototypePolicy === "skip"
    : (parsed?.prototypeSkipped ?? true);
  const hideDesign = isComposing ? previewTier === "small" : (parsed?.designSkipped ?? false);
  const activeSeatCount = isComposing
    ? getActiveSeatCountForTier(teamStore.config, previewTier)
    : (parsed?.activeSeatCount ?? getActiveSeatCountForTier(teamStore.config, activeTier));

  const isPausedRun = !isComposing && activeRun !== null && parsed?.runPaused === true;
  const statusPill = statusPillInfo(
    isComposing ? null : (parsed?.phase ?? "align"),
    isPausedRun,
    copy,
    isComposing ? null : (parsed?.report?.deliveryOutcome ?? null),
    !isComposing && (parsed?.report?.slices?.length ?? 0) > 0,
  );
  const currentPhase: StewardRunPhase = isComposing ? "align" : (parsed?.phase ?? "align");
  const activeStage: StewardJourneyStage = isComposing
    ? "align"
    : hidePrototype && selectedView === "prototype"
      ? hideDesign
        ? "build"
        : "design"
      : hideDesign && selectedView === "design"
        ? parsed?.currentJourneyStage === "design"
          ? "build"
          : (parsed?.currentJourneyStage ?? "build")
        : selectedView;

  const effectiveBranch = isComposing
    ? null
    : (parsed?.report?.branch ?? parsed?.build?.branch ?? null);
  const effectiveBaseRef = isComposing
    ? null
    : (parsed?.baseRef ??
      parsed?.report?.baseRef ??
      parsed?.build?.baseRef ??
      parsed?.align?.baseRef ??
      null);

  const effectiveWorktreePath = isComposing ? null : (parsed?.worktreePath ?? null);
  const effectiveCommitSha = isComposing ? null : (parsed?.commitSha ?? null);
  const stoppedReason = isComposing ? null : (parsed?.stopReason ?? null);
  const latestFailure = isComposing ? null : (parsed?.latestFailure ?? null);
  const lastThreadTarget = isComposing ? null : (parsed?.lastThreadTarget ?? null);
  const isStoppedRun = !isComposing && activeRun !== null && currentPhase === "cancelled";
  const showStatusBanner = isStoppedRun || isPausedRun;
  const latestFailureText =
    latestFailure !== null
      ? formatStewardFailureDetail({
          kind: latestFailure.kind,
          detail: latestFailure.detail,
          copy,
        })
      : "";
  const canShowPreservedHint =
    effectiveWorktreePath !== null ||
    (effectiveBranch !== null &&
      latestFailure?.kind !== "unverified_workspace" &&
      parsed?.stewardStatus === null);

  const copyToClipboard = async (field: "worktree" | "branch", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
    } catch {
      return;
    }
  };

  const handleStoppedHandOff = async () => {
    if (
      handoffBusy ||
      onHandOffToChat === undefined ||
      environmentId === null ||
      activeRun === null
    ) {
      return;
    }
    const handoff = async () => {
      const relatedThreads = (parsed?.relatedThreads ?? []).map((entry) => ({
        threadId: entry.threadId,
        stepName: entry.stepName,
      }));
      const relatedThreadIds = relatedThreads.map((entry) => entry.threadId);
      await onHandOffToChat({
        environmentId,
        runId: activeRun.runId,
        title: activeRun.title,
        status: activeRun.status,
        projectWorkspaceRoot: parsed?.result?.project ?? effectiveProject?.workspaceRoot ?? null,
        branch: effectiveBranch,
        baseRef: effectiveBaseRef,
        worktreePath: effectiveWorktreePath,
        commitSha: effectiveCommitSha,
        stopReason: stoppedReason,
        lastFailure: latestFailure,
        uiVisualCheckStatus: parsed?.report?.uiVisualCheckStatus ?? null,
        uiPageFiles: parsed?.report?.uiPageFiles,
        uiScreenshots: parsed?.report?.uiScreenshots,
        residualRisks: parsed?.report?.residualRisks,
        advisoryNotes: parsed?.report?.advisoryNotes ?? parsed?.build?.advisoryNotes,
        relatedThreadIds,
        relatedThreads,
      });
    };
    setHandoffBusy(true);
    await handoff().finally(() => setHandoffBusy(false));
  };

  const activeStewardMember = parsed?.roster.find((m) => m.roleKind === "steward") ?? null;
  const activeDesignMember =
    parsed?.roster.find((m) => m.status === "running" && m.threadId !== null) ??
    activeStewardMember;

  return (
    <div
      data-steward-workbench=""
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {runs.length > 0 ? (
            <div className="min-w-0 max-w-md flex-1">
              <Select
                value={activeRun?.runId ?? ""}
                onValueChange={(value) => {
                  if (!value) return;
                  setComposingNew(false);
                  setSignoffSubmitting(false);
                  onSelectRunId(value);
                }}
              >
                <SelectTrigger size="sm" data-steward-run-select="">
                  <SelectValue>
                    <span className="block truncate">
                      {activeRun ? activeRun.title || activeRun.runId : copy.stewardRunSelectLabel}
                    </span>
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
            </div>
          ) : (
            <p className="truncate text-sm text-muted-foreground">{copy.stewardSubtitle}</p>
          )}

          <Badge size="control" variant={statusPill.variant} data-steward-status-pill="">
            {statusPill.label}
          </Badge>

          <Badge
            size="control"
            variant={tierBadgeVariant(activeTier)}
            data-steward-tier-badge={activeTier}
          >
            {isComposing && selectedTier === "auto"
              ? copy.stewardTierAuto
              : tierShortLabel(activeTier, copy)}
          </Badge>

          {effectiveBaseRef !== null && effectiveBranch !== null && (
            <Badge size="control" variant="outline" data-steward-branch-lineage="">
              <GitBranch className="size-3" />
              <span className="font-mono">
                {copy.stewardBaseBranchLineage
                  .replace("{base}", effectiveBaseRef)
                  .replace("{branch}", effectiveBranch)}
              </span>
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={teamDrawerOpen ? "secondary" : "outline"}
            data-steward-team-drawer-btn=""
            aria-expanded={teamDrawerOpen}
            onClick={() => setTeamDrawerOpen((prev) => !prev)}
          >
            <Users className="size-3.5" />
            {copy.stewardTopTeamBtn.replace("{count}", String(activeSeatCount))}
            <ChevronDown
              className={cn("size-3.5 transition-transform", teamDrawerOpen && "rotate-180")}
            />
          </Button>

          <Button
            type="button"
            size="sm"
            variant={composingNew ? "secondary" : "outline"}
            data-steward-new-task=""
            onClick={() => {
              setComposingNew(true);
              setSignoffSubmitting(false);
              setSelectedView("align");
            }}
          >
            <Plus className="size-3.5" />
            {copy.stewardNewTaskButton}
          </Button>
        </div>
      </div>

      {teamDrawerOpen && (
        <div
          data-steward-team-drawer=""
          className="max-h-96 shrink-0 overflow-y-auto border-b border-border bg-muted/20 scrollbar-gutter-both"
        >
          <div className="mx-auto max-w-5xl px-4 py-3">
            <div className="mb-3 flex items-center justify-between gap-2 border-b border-border/60 pb-2.5">
              <span className="text-xs font-semibold text-muted-foreground">
                {copy.stewardTopTeamDrawerTitle.replace("{count}", String(activeSeatCount))}
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={copy.cancel}
                data-steward-close-team-drawer=""
                onClick={() => setTeamDrawerOpen(false)}
              >
                <X className="size-3.5" />
              </Button>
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
              members={isComposing ? null : (parsed?.roster ?? null)}
              configOpen={configOpen}
              onToggleConfig={(next) => setConfigOpen(next ?? !configOpen)}
              onOpenThread={onOpenThread}
              activeTier={activeTier}
              variant="drawer"
            />
          </div>
        </div>
      )}

      <StewardJourneyNav
        activeView={activeStage}
        runPhase={currentPhase}
        hidePrototype={hidePrototype}
        hideDesign={hideDesign}
        onSelectView={(stage) => {
          if (stage !== "align") setComposingNew(false);
          setSelectedView(stage);
        }}
      />

      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-5">
        <div className="mx-auto flex max-w-5xl flex-col gap-4">
          {!isComposing &&
            environmentId !== null &&
            workflowsEnabled &&
            (stewardNeedsUpgrade || stewardHasNewerTemplateRevision) && (
              <div
                data-steward-active-run-installer-banner=""
                className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning/8 px-4 py-3 text-sm"
              >
                <WorkflowInstallerCard
                  environmentId={environmentId}
                  workflowsEnabled={workflowsEnabled}
                  installed={stewardInstalled}
                  installedVersion={stewardInstalledVersion}
                  target={CHIEF_STEWARD_BUNDLE}
                  compact
                />
              </div>
            )}

          {showStatusBanner && (
            <section
              role="status"
              data-steward-stopped-banner={isStoppedRun ? "" : undefined}
              data-steward-paused-banner={isPausedRun ? "" : undefined}
              className={cn(
                "flex flex-col gap-3 rounded-xl border p-4",
                isPausedRun
                  ? "border-warning/45 bg-warning/8"
                  : "border-destructive/35 bg-destructive/8",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <AlertTriangle
                    className={cn(
                      "size-4 shrink-0",
                      isPausedRun ? "text-warning-foreground" : "text-destructive",
                    )}
                  />
                  <span>
                    {isPausedRun ? copy.stewardPausedBannerTitle : copy.stewardStoppedBannerTitle}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {effectiveBranch && <Badge variant="outline">{effectiveBranch}</Badge>}
                  {effectiveCommitSha && (
                    <Badge variant="secondary">{effectiveCommitSha.slice(0, 8)}</Badge>
                  )}
                </div>
              </div>

              <p data-steward-stopped-reason="" className="text-sm leading-relaxed text-foreground">
                {isPausedRun
                  ? stoppedReason !== null &&
                    (latestFailure === null || latestFailure.detail !== stoppedReason)
                    ? stoppedReason
                    : copy.stewardPausedBannerDefaultReason
                  : (stoppedReason ?? copy.stewardStoppedBannerDefaultReason)}
              </p>

              {latestFailure !== null && (
                <div
                  data-steward-failure-diagnostic=""
                  data-steward-failure-kind={latestFailure.kind}
                  className="flex flex-col gap-1.5 rounded-lg border border-border bg-card/85 px-3.5 py-2.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      size="sm"
                      variant={stewardFailureBadgeVariant(latestFailure.kind)}
                      data-steward-failure-kind-badge={latestFailure.kind}
                    >
                      {stewardFailureKindLabel(latestFailure.kind, copy)}
                    </Badge>
                    {latestFailure.stepName !== null && (
                      <span
                        data-steward-failure-step=""
                        className="text-xs font-medium text-foreground"
                      >
                        {(isPausedRun
                          ? copy.stewardFailurePausedStepLabel
                          : copy.stewardFailureBeforeStopLabel
                        ).replace("{step}", formatStewardStepDisplay(latestFailure.stepName, copy))}
                      </span>
                    )}
                    {latestFailure.attempts !== null && (
                      <Badge size="sm" variant="outline" data-steward-failure-attempts="">
                        {copy.stewardFailureAttemptsBadge.replace(
                          "{count}",
                          String(latestFailure.attempts),
                        )}
                      </Badge>
                    )}
                    {latestFailure.threadStarted === false && (
                      <Badge size="sm" variant="secondary" data-steward-failure-unstarted="">
                        {copy.stewardFailureNoThreadStarted}
                      </Badge>
                    )}
                  </div>
                  {latestFailureText !== "" && (
                    <p
                      data-steward-failure-detail=""
                      className="text-xs leading-relaxed text-muted-foreground"
                    >
                      {latestFailureText}
                    </p>
                  )}
                </div>
              )}

              {canShowPreservedHint && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {copy.stewardStoppedBannerPreservedHint}
                  {effectiveWorktreePath ? ` (${effectiveWorktreePath})` : ""}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {onHandOffToChat !== undefined && environmentId !== null && activeRun !== null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-steward-stopped-handoff-chat=""
                    disabled={handoffBusy}
                    onClick={() => void handleStoppedHandOff()}
                  >
                    <MessageSquarePlus className="size-3.5" />
                    {handoffBusy ? copy.stewardHandoffToChatBusy : copy.stewardHandoffToChatBtn}
                  </Button>
                )}

                {lastThreadTarget !== null && onOpenThread !== undefined && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-steward-stopped-open-thread=""
                    onClick={() => onOpenThread(lastThreadTarget)}
                  >
                    <ArrowUpRight className="size-3.5" />
                    {copy.stewardStoppedBannerOpenThreadBtn}
                  </Button>
                )}

                {effectiveWorktreePath !== null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-steward-stopped-copy-worktree=""
                    onClick={() => void copyToClipboard("worktree", effectiveWorktreePath)}
                  >
                    {copiedField === "worktree" ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                    {copiedField === "worktree"
                      ? copy.stewardReportCopiedBtn
                      : copy.stewardStoppedBannerCopyWorktreeBtn}
                  </Button>
                )}

                {effectiveBranch !== null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-steward-stopped-copy-branch=""
                    onClick={() => void copyToClipboard("branch", effectiveBranch)}
                  >
                    {copiedField === "branch" ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                    {copiedField === "branch"
                      ? copy.stewardReportCopiedBtn
                      : copy.stewardStoppedBannerCopyBranchBtn}
                  </Button>
                )}
              </div>
            </section>
          )}

          {activeStage === "align" && (
            <StewardAlignPane
              environmentId={environmentId}
              workflowsEnabled={workflowsEnabled}
              stewardInstalled={stewardInstalled}
              stewardInstalledVersion={stewardInstalledVersion}
              stewardCurrentInstalled={stewardCurrentInstalled}
              stewardNeedsUpgrade={stewardNeedsUpgrade}
              projects={projects}
              selectedProjectRoot={effectiveProject?.workspaceRoot ?? ""}
              onSelectProjectRoot={setSelectedProjectRoot}
              selectedTier={selectedTier}
              onSelectTier={setSelectedTier}
              selectedPrototypePolicy={selectedPrototypePolicy}
              onSelectPrototypePolicy={setSelectedPrototypePolicy}
              teamConfig={teamStore.config}
              onOpenTeamConfig={() => {
                setTeamDrawerOpen(true);
                setConfigOpen(true);
              }}
              composingNew={isComposing}
              alignView={parsed?.align ?? null}
              runPhase={currentPhase}
              activeGate={parsed?.activeGate ?? null}
              latestFailure={latestFailure}
              onStartedRun={(runId) => {
                setComposingNew(false);
                setSignoffSubmitting(false);
                onSelectRunId(runId);
              }}
              onOpenThread={onOpenThread}
            />
          )}

          {activeStage === "prototype" && (
            <StewardPrototypePane
              environmentId={environmentId}
              runId={activeRun?.runId ?? null}
              prototypeView={parsed?.prototype ?? null}
              runPhase={currentPhase}
              runEndedAtMs={parsed?.runEndedAtMs ?? null}
              designSkipped={hideDesign}
              activeGate={parsed?.activeGate ?? null}
              latestFailure={latestFailure}
              activeStewardMember={activeStewardMember}
              onOpenThread={onOpenThread}
            />
          )}

          {activeStage === "design" && (
            <StewardDesignPane
              environmentId={environmentId}
              runId={activeRun?.runId ?? null}
              designView={parsed?.design ?? null}
              runPhase={currentPhase}
              runEndedAtMs={parsed?.runEndedAtMs ?? null}
              activeGate={parsed?.activeGate ?? null}
              latestFailure={latestFailure}
              activeDesignMember={activeDesignMember}
              onOpenThread={onOpenThread}
            />
          )}

          {activeStage === "build" && (
            <StewardBuildPane
              environmentId={environmentId}
              runId={activeRun?.runId ?? null}
              buildView={parsed?.build ?? null}
              runPhase={currentPhase}
              runPaused={isPausedRun}
              runEndedAtMs={parsed?.runEndedAtMs ?? null}
              activeGate={parsed?.activeGate ?? null}
              latestFailure={latestFailure}
              activeThreadsByStep={parsed?.activeThreadsByStep ?? new Map()}
              onOpenThread={onOpenThread}
            />
          )}

          {activeStage === "report" && (
            <StewardReportPane
              environmentId={environmentId}
              runId={activeRun?.runId ?? null}
              runTitle={activeRun?.title}
              runStatus={activeRun?.status}
              projectWorkspaceRoot={
                parsed?.result?.project ?? effectiveProject?.workspaceRoot ?? null
              }
              fallbackThreadId={lastThreadTarget?.threadId ?? null}
              reportView={parsed?.report ?? null}
              lockedPrototypes={
                parsed?.report?.lockedPrototypes ??
                (parsed?.prototype?.approved ? parsed.prototype.screens : undefined)
              }
              activeGate={parsed?.activeGate ?? null}
              latestFailure={latestFailure}
              onOpenThread={onOpenThread}
              onHandOffToChat={onHandOffToChat}
              onSignoffSubmittingChange={setSignoffSubmitting}
            />
          )}
        </div>
      </div>

      <StewardTalkBar
        environmentId={environmentId}
        runId={composingNew ? null : (activeRun?.runId ?? null)}
        runWorkflow={composingNew ? null : (activeRun?.workflow ?? null)}
        runVersion={composingNew ? null : (activeRun?.version ?? null)}
        runStatus={composingNew ? null : (activeRun?.status ?? null)}
        runEndedAt={composingNew ? null : (activeRun?.endedAt ?? null)}
        stewardStatus={composingNew ? null : (parsed?.stewardStatus ?? null)}
        deliveryOutcome={composingNew ? null : (parsed?.report?.deliveryOutcome ?? null)}
        hasSlices={!composingNew && (parsed?.report?.slices?.length ?? 0) > 0}
        onRefreshDetail={parsed?.refreshDetail}
        lockedForSignoff={!isComposing && signoffSubmitting}
      />
    </div>
  );
}
