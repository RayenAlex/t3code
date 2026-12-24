import { Tabs } from "@base-ui/react/tabs";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T, useGT, useLocale } from "gt-react";
import { ArrowUpRight, History, Layers, Plus, Scale, Shield, Users, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useStore } from "zustand";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
  PortalContainerContext,
  usePortalContainer,
} from "../../../components/ui/portal-container";
import { openWorkflowPaneTab } from "../../../components/workflows/workflowPane.logic";
import { isElectron } from "../../../env";
import { createNewThreadHandler } from "../../../hooks/useHandleNewThread";
import { cn } from "../../../lib/utils";
import type { AppRouter } from "../../../router";
import { useProjects } from "../../../state/entities";
import { pullRequestEnvironment } from "../../../state/pullRequests";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { DockTab, DockTabList } from "../../host/DockTabs";
import { useDockCopy } from "../../host/panelContext";
import { useMacosWindowTrafficLightInset } from "../../prototype/useMacosWindowFullscreen";
import { MascotAvatar } from "../avatars/MascotAvatar";
import { ExecutionBoardView, type RunMergeActionInput } from "../execution/ExecutionBoardView";
import { SubjectHistoryPanel } from "../history/SubjectHistoryPanel";
import type { ReopenDiscussionContext } from "../history/subjectHistory";
import { useDiscussionEnvironment } from "../hooks/useDiscussionEnvironment";
import { usePrdDiscussionRun } from "../hooks/usePrdDiscussionRun";
import { usePrdWorkflowStoreClient } from "../hooks/usePrdWorkflowStoreClient";
import { NewDiscussionModal, type NewDiscussionStartInput } from "../modals/NewDiscussionModal";
import { RoleLibraryView } from "../roles/RoleLibraryView";
import { decodeGateQuestionData, type SeatConfig } from "../schemas";
import {
  buildStewardChatHandoffPrompt,
  type StewardChatHandoffRequest,
} from "../steward/stewardHandoff";
import { StewardWorkbenchView } from "../steward/StewardWorkbenchView";
import {
  closeDiscussionShell,
  discussionShellStore,
  type DiscussionShellTab,
} from "../store/discussionShellStore";
import { VerdictView } from "../verdict/VerdictView";
import { DebateRoomView } from "./DebateRoomView";
import { GateBar } from "./GateBar";
import { WorkflowInstallerCard } from "./WorkflowInstallerCard";

function formatCommandError(failure: unknown): string {
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem.trim() !== "") return problem;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return String(failure);
}

function parsePullRequestUrl(
  prUrl: string,
): { readonly host: string; readonly repository: string; readonly number: number } | null {
  try {
    const parsed = new URL(prUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const ghIdx = segments.indexOf("pull");
    if (ghIdx >= 2 && segments[ghIdx + 1] !== undefined) {
      const num = Number.parseInt(segments[ghIdx + 1]!, 10);
      if (Number.isInteger(num) && num > 0) {
        return {
          host: parsed.host,
          repository: segments.slice(0, ghIdx).join("/"),
          number: num,
        };
      }
    }
    const glIdx = segments.indexOf("merge_requests");
    if (glIdx >= 2 && segments[glIdx + 1] !== undefined) {
      const repoEnd = segments[glIdx - 1] === "-" ? glIdx - 1 : glIdx;
      const num = Number.parseInt(segments[glIdx + 1]!, 10);
      if (repoEnd >= 2 && Number.isInteger(num) && num > 0) {
        return {
          host: parsed.host,
          repository: segments.slice(0, repoEnd).join("/"),
          number: num,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function DiscussionLayer({ children }: { readonly children: ReactNode }) {
  const parentPortalContainer = usePortalContainer();
  const [shellPortalHost, setShellPortalHost] = useState<HTMLDivElement | null>(null);
  return (
    <div className="fixed inset-0 z-100 [-webkit-app-region:no-drag]">
      <div
        aria-hidden="true"
        data-prd-discussion-backdrop=""
        className="absolute inset-0 bg-foreground/20 backdrop-blur-xs"
      />
      <PortalContainerContext value={shellPortalHost ?? parentPortalContainer}>
        {children}
      </PortalContainerContext>
      <div ref={setShellPortalHost} data-prd-discussion-portal-host="" />
    </div>
  );
}

export function DiscussionShell({ router }: { readonly router: AppRouter }) {
  const copy = useDockCopy();
  const gt = useGT();
  const locale = useLocale();
  const isZh = locale.split("-")[0] === "zh";
  const open = useStore(discussionShellStore, (state) => state.open);
  const mode = useStore(discussionShellStore, (state) => state.mode);
  const activeTab = useStore(discussionShellStore, (state) => state.activeTab);
  const storedEnvId = useStore(discussionShellStore, (state) => state.environmentId);
  const selectedRunId = useStore(discussionShellStore, (state) => state.selectedRunId);
  const selectedStewardRunId = useStore(
    discussionShellStore,
    (state) => state.selectedStewardRunId,
  );
  const focusMessageDomId = useStore(discussionShellStore, (state) => state.focusMessageDomId);
  const newDiscussionOpen = useStore(discussionShellStore, (state) => state.newDiscussionOpen);
  const trafficLightInset = useMacosWindowTrafficLightInset();
  const env = useDiscussionEnvironment(storedEnvId);
  const projects = useProjects();
  const storeClient = usePrdWorkflowStoreClient(env.activeEnvironmentId);
  const startWorkflowRun = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "prd-discussion start",
    reportFailure: false,
  });
  const runPullRequestAction = useAtomCommand(pullRequestEnvironment.runAction, {
    label: "prd-discussion atomic merge",
    reportFailure: false,
  });

  const [prefilledTeam, setPrefilledTeam] = useState<{
    readonly seatRoleIds: ReadonlyArray<string>;
    readonly moderatorRoleId: string;
  } | null>(null);
  const [reopenContext, setReopenContext] = useState<ReopenDiscussionContext | null>(null);
  const parentPortalContainer = usePortalContainer();

  const activeRun = env.runs.find((run) => run.runId === selectedRunId) ?? env.runs[0] ?? null;
  const activeStewardRun =
    env.stewardRuns.find((run) => run.runId === selectedStewardRunId) ?? env.stewardRuns[0] ?? null;
  const verdictRun =
    activeRun ??
    env.runs.find((run) => env.openQuestions.some((q) => q.runId === run.runId)) ??
    null;

  const parsedVerdictRun = usePrdDiscussionRun({
    environmentId: env.activeEnvironmentId,
    run: verdictRun,
    openQuestions: env.openQuestions,
    active: open && mode === "debate" && activeTab === "verdict" && verdictRun !== null,
  });

  if (!open) return null;

  const activeGateQuestion =
    parsedVerdictRun?.gateQuestion ??
    (activeRun !== null
      ? (env.openQuestions.find((q) => q.runId === activeRun.runId) ?? null)
      : null) ??
    env.openQuestions[0] ??
    null;

  const activeGateData = (() => {
    if (parsedVerdictRun?.gateData) return parsedVerdictRun.gateData;
    if (
      activeGateQuestion === null ||
      typeof activeGateQuestion.request !== "object" ||
      activeGateQuestion.request === null
    ) {
      return null;
    }
    const decoded = decodeGateQuestionData(
      (activeGateQuestion.request as { readonly data?: unknown }).data,
    );
    return Option.isSome(decoded) ? decoded.value : null;
  })();

  const envProjects = projects.filter(
    (project) =>
      env.activeEnvironmentId === null || project.environmentId === env.activeEnvironmentId,
  );
  const defaultProjectCwd = envProjects[0]?.workspaceRoot;

  const handleStartDiscussion = async (
    request: NewDiscussionStartInput,
  ): Promise<{ readonly runId: string }> => {
    const startInput =
      reopenContext !== null
        ? {
            workflow: request.workflow,
            input: {
              ...request.input,
              requirement: request.input.requirement.trim() || reopenContext.requirement,
            },
            idempotencyKey: request.idempotencyKey,
            version: request.version,
            subject: request.subject ?? reopenContext.subject,
          }
        : {
            workflow: request.workflow,
            input: request.input,
            idempotencyKey: request.idempotencyKey,
            version: request.version,
            ...(request.subject !== undefined ? { subject: request.subject } : {}),
          };

    const result = await startWorkflowRun({
      environmentId: request.environmentId,
      input: startInput,
    });
    if (result._tag === "Failure") {
      throw new Error(formatCommandError(squashAtomCommandFailure(result)));
    }
    setReopenContext(null);
    return result.value;
  };

  const handleRunMergeAction = async (input: RunMergeActionInput): Promise<void> => {
    if (env.activeEnvironmentId === null) {
      throw new Error(gt`No active environment is connected.`);
    }
    const parsedRef = parsePullRequestUrl(input.prUrl);
    if (parsedRef === null) {
      throw new Error(gt`Could not parse pull request reference from URL.`);
    }
    const matchedProject =
      envProjects.find((project) =>
        project.repositoryIdentity?.displayName
          ?.toLowerCase()
          .endsWith(parsedRef.repository.toLowerCase()),
      ) ?? envProjects[0];
    if (matchedProject === undefined) {
      throw new Error(gt`No registered project matched this pull request.`);
    }
    const result = await runPullRequestAction({
      environmentId: env.activeEnvironmentId,
      input: {
        projectId: matchedProject.id as ProjectId,
        host: parsedRef.host,
        repository: parsedRef.repository,
        number: parsedRef.number,
        action: "merge",
        expectedHeadSha: input.expectedHeadSha,
        mergeMethod: input.mergeMethod,
      },
    });
    if (result._tag === "Failure") {
      throw new Error(formatCommandError(squashAtomCommandFailure(result)));
    }
  };

  const handleStartWithTeam = (team: {
    readonly seats: ReadonlyArray<SeatConfig>;
    readonly moderator: SeatConfig;
  }) => {
    setReopenContext(null);
    setPrefilledTeam({
      seatRoleIds: team.seats.map((seat) => seat.role),
      moderatorRoleId: team.moderator.role,
    });
    discussionShellStore.getState().setNewDiscussionOpen(true);
  };

  const handleReopenSubject = (context: ReopenDiscussionContext) => {
    setPrefilledTeam(null);
    setReopenContext(context);
    discussionShellStore.getState().setNewDiscussionOpen(true);
  };

  const handleOpenWorkflowThread = (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId?: string;
  }) => {
    const resolvedRunId =
      target.runId ?? (mode === "steward" ? activeStewardRun?.runId : activeRun?.runId) ?? null;
    if (env.activeEnvironmentId === null || resolvedRunId === null) return;
    const tab =
      target.environmentId === env.activeEnvironmentId
        ? { thread: target.threadId }
        : { thread: target.threadId, env: target.environmentId };
    closeDiscussionShell();
    void router.navigate({
      to: "/workflows",
      search: {
        env: env.activeEnvironmentId,
        run: resolvedRunId,
        ...openWorkflowPaneTab({}, tab),
      },
    });
  };

  const handleHandOffStewardToChat = async (request: StewardChatHandoffRequest) => {
    const matchedProject =
      envProjects.find(
        (project) =>
          request.projectWorkspaceRoot && project.workspaceRoot === request.projectWorkspaceRoot,
      ) ??
      envProjects[0] ??
      null;
    if (matchedProject === null) return;
    const prompt = buildStewardChatHandoffPrompt(request, isZh);
    const safeRouter = ((router as { readonly state?: { readonly matches?: unknown } }).state
      ?.matches
      ? router
      : { ...router, state: { matches: [] } }) as unknown as AnyRouter;
    const openNewThread = createNewThreadHandler(safeRouter);
    closeDiscussionShell();
    await openNewThread(scopeProjectRef(request.environmentId, matchedProject.id), {
      ...(request.branch ? { branch: request.branch } : {}),
      ...(request.worktreePath
        ? { worktreePath: request.worktreePath, envMode: "worktree" as const }
        : { envMode: "local" as const }),
      prompt,
    });
  };

  const modeInstalled = mode === "steward" ? env.stewardInstalled : env.installed;
  const headerRunId =
    mode === "steward" ? (activeStewardRun?.runId ?? null) : (activeRun?.runId ?? null);

  return (
    <DiscussionLayer>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "steward" ? copy.stewardTitle : copy.prdDiscussionTitle}
        data-prd-discussion-shell=""
        data-shell-mode={mode}
        tabIndex={-1}
        className="relative flex size-full flex-col overflow-hidden bg-background text-foreground outline-none"
      >
        <header
          style={trafficLightInset}
          className={cn(
            "flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-4 py-2.5",
            isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <MascotAvatar avatarId="editor" size={30} />
            <div className="min-w-0">
              <h1 className="truncate text-sm font-semibold">
                {mode === "steward" ? copy.stewardTitle : copy.prdDiscussionTitle}
              </h1>
              <p className="truncate text-xs text-muted-foreground">
                {mode === "steward" ? copy.stewardSubtitle : copy.prdPanelSummary}
              </p>
            </div>
            {env.activeEnvironmentId !== null && (
              <Badge
                size="sm"
                variant={
                  !env.workflowsEnabled
                    ? "warning"
                    : mode === "steward" &&
                        (env.stewardNeedsUpgrade ||
                          env.stewardHasNewerTemplateRevision ||
                          (env.stewardHasNewerVersion && !env.stewardCurrentInstalled))
                      ? "warning"
                      : modeInstalled
                        ? "success"
                        : "secondary"
                }
              >
                {!env.workflowsEnabled
                  ? copy.prdWorkflowsOffBadge
                  : mode === "steward"
                    ? env.stewardNeedsUpgrade
                      ? copy.stewardHeaderBadgeUpgrade
                      : env.stewardHasNewerTemplateRevision ||
                          (env.stewardHasNewerVersion && !env.stewardCurrentInstalled)
                        ? copy.stewardHeaderBadgeClientOutdated
                        : env.stewardInstalled
                          ? copy.stewardHeaderBadgeReady
                          : copy.stewardHeaderBadgeNotInstalled
                    : env.installed
                      ? copy.prdInstalledBadge
                      : copy.prdNotInstalledBadge}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
            <div
              role="tablist"
              aria-label={copy.stewardTitle}
              className="flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
            >
              <Button
                type="button"
                size="xs"
                variant={mode === "steward" ? "secondary" : "ghost"}
                data-shell-mode-tab="steward"
                onClick={() => discussionShellStore.getState().setMode("steward")}
              >
                <span>{copy.stewardModeLabel}</span>
                {env.stewardOpenQuestions.length > 0 && (
                  <Badge size="sm" variant="warning">
                    {env.stewardOpenQuestions.length}
                  </Badge>
                )}
              </Button>
              <Button
                type="button"
                size="xs"
                variant={mode === "debate" ? "secondary" : "ghost"}
                data-shell-mode-tab="debate"
                onClick={() => discussionShellStore.getState().setMode("debate")}
              >
                <span>{copy.debateModeLabel}</span>
                {env.openQuestions.length > 0 && (
                  <Badge size="sm" variant="warning">
                    {env.openQuestions.length}
                  </Badge>
                )}
              </Button>
            </div>

            {mode === "debate" &&
              env.activeEnvironmentId !== null &&
              env.workflowsEnabled &&
              env.installed && (
                <Button
                  size="xs"
                  variant="default"
                  data-prd-open-new-discussion=""
                  onClick={() => {
                    setReopenContext(null);
                    setPrefilledTeam(null);
                    discussionShellStore.getState().setNewDiscussionOpen(true);
                  }}
                >
                  <Plus className="size-3.5" />
                  <T>New Discussion</T>
                </Button>
              )}

            {env.environments.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>{copy.prdEnvironmentLabel}</span>
                <div className="flex flex-wrap gap-1">
                  {env.environments.map((item) => {
                    const selected = item.environmentId === env.activeEnvironmentId;
                    return (
                      <Button
                        key={item.environmentId}
                        size="xs"
                        variant={selected ? "secondary" : "ghost"}
                        onClick={() =>
                          discussionShellStore
                            .getState()
                            .setEnvironmentId(item.environmentId as EnvironmentId)
                        }
                      >
                        {item.label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}

            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                closeDiscussionShell();
                if (env.workflowsEnabled) {
                  void router.navigate({
                    to: "/workflows",
                    search: {
                      ...(env.activeEnvironmentId !== null ? { env: env.activeEnvironmentId } : {}),
                      ...(headerRunId !== null ? { run: headerRunId } : {}),
                    },
                  });
                } else {
                  void router.navigate({ to: "/settings" });
                }
              }}
            >
              <ArrowUpRight className="size-3.5" />
              {env.workflowsEnabled ? copy.prdOpenWorkflows : copy.prdOpenSettings}
            </Button>

            <span className="hidden text-xs text-muted-foreground sm:inline">
              {copy.prdCloseShortcut}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={copy.prdCloseStudio}
              onClick={closeDiscussionShell}
            >
              <XIcon />
            </Button>
          </div>
        </header>

        {mode === "steward" ? (
          env.activeEnvironmentId === null ? (
            <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6">
              <div className="mx-auto max-w-5xl rounded-xl border border-dashed border-border bg-card p-6 text-sm text-muted-foreground">
                {copy.prdNoEnvironment}
              </div>
            </div>
          ) : !env.workflowsEnabled ? (
            <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6">
              <div className="mx-auto max-w-5xl rounded-xl border border-border bg-card p-6">
                <h2 className="text-sm font-semibold">{copy.prdWorkflowsOffBadge}</h2>
                <p className="mt-1.5 text-sm text-muted-foreground">{copy.prdWorkflowsOffDesc}</p>
                <div className="mt-4">
                  <Button
                    size="sm"
                    variant="default"
                    onClick={() => {
                      closeDiscussionShell();
                      void router.navigate({ to: "/settings" });
                    }}
                  >
                    <ArrowUpRight className="size-3.5" />
                    {copy.prdOpenSettings}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <StewardWorkbenchView
              environmentId={env.activeEnvironmentId}
              workflowsEnabled={env.workflowsEnabled}
              stewardInstalled={env.stewardInstalled}
              stewardInstalledVersion={env.stewardInstalledVersion}
              stewardCurrentInstalled={env.stewardCurrentInstalled}
              stewardHasNewerTemplateRevision={env.stewardHasNewerTemplateRevision}
              stewardNeedsUpgrade={env.stewardNeedsUpgrade}
              runs={env.stewardRuns}
              openQuestions={env.stewardOpenQuestions}
              selectedRunId={selectedStewardRunId}
              onSelectRunId={(runId) =>
                discussionShellStore.getState().setSelectedStewardRunId(runId)
              }
              projects={envProjects.map((project) => ({
                id: project.id,
                name: project.title,
                workspaceRoot: project.workspaceRoot,
              }))}
              storeClient={storeClient}
              active={open && mode === "steward"}
              onOpenThread={handleOpenWorkflowThread}
              onHandOffToChat={handleHandOffStewardToChat}
            />
          )
        ) : (
          <>
            <Tabs.Root
              value={activeTab}
              className="flex min-h-0 flex-1 flex-col"
              onValueChange={(value) => {
                if (
                  value === "debate" ||
                  value === "verdict" ||
                  value === "execution" ||
                  value === "roles" ||
                  value === "history"
                ) {
                  discussionShellStore.getState().setActiveTab(value as DiscussionShellTab);
                }
              }}
            >
              <div className="shrink-0 border-b border-border bg-card/50 px-4 py-2">
                <DockTabList aria-label={copy.prdDiscussionTitle}>
                  <DockTab value="debate">
                    <Users className="size-3.5" />
                    {copy.prdTabDebate}
                  </DockTab>
                  <DockTab value="verdict">
                    <Scale className="size-3.5" />
                    <span>{copy.prdTabVerdict}</span>
                    {env.openQuestions.length > 0 && (
                      <Badge size="sm" variant="warning" data-prd-verdict-badge="">
                        {env.openQuestions.length}
                      </Badge>
                    )}
                  </DockTab>
                  <DockTab value="execution">
                    <Layers className="size-3.5" />
                    {copy.prdTabExecution}
                  </DockTab>
                  <DockTab value="roles">
                    <Shield className="size-3.5" />
                    {copy.prdTabRoles}
                  </DockTab>
                  <DockTab value="history">
                    <History className="size-3.5" />
                    <T>History</T>
                    {env.runs.length > 0 && (
                      <Badge size="sm" variant="secondary">
                        {env.runs.length}
                      </Badge>
                    )}
                  </DockTab>
                </DockTabList>
              </div>

              <Tabs.Panel
                value="debate"
                className="flex min-h-0 flex-1 flex-col overflow-hidden outline-none"
              >
                {env.activeEnvironmentId !== null &&
                env.workflowsEnabled &&
                env.installed &&
                activeRun !== null ? (
                  <DebateRoomView
                    environmentId={env.activeEnvironmentId}
                    run={activeRun}
                    runs={env.runs}
                    openQuestions={env.openQuestions}
                    active={open && activeTab === "debate"}
                    focusMessageDomId={focusMessageDomId}
                    onFocusMessageConsumed={() =>
                      discussionShellStore.getState().clearFocusMessageDomId()
                    }
                    onSelectRun={(runId) => discussionShellStore.getState().setSelectedRunId(runId)}
                    onGoToVerdict={() => discussionShellStore.getState().setActiveTab("verdict")}
                    onOpenThread={handleOpenWorkflowThread}
                  />
                ) : (
                  <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6">
                    <div className="mx-auto flex max-w-5xl flex-col gap-4">
                      {env.activeEnvironmentId === null ? (
                        <div className="rounded-xl border border-dashed border-border bg-card p-6 text-sm text-muted-foreground">
                          {copy.prdNoEnvironment}
                        </div>
                      ) : !env.workflowsEnabled ? (
                        <div className="rounded-xl border border-border bg-card p-6">
                          <h2 className="text-sm font-semibold">{copy.prdWorkflowsOffBadge}</h2>
                          <p className="mt-1.5 text-sm text-muted-foreground">
                            {copy.prdWorkflowsOffDesc}
                          </p>
                          <div className="mt-4">
                            <Button
                              size="sm"
                              variant="default"
                              onClick={() => {
                                closeDiscussionShell();
                                void router.navigate({ to: "/settings" });
                              }}
                            >
                              <ArrowUpRight className="size-3.5" />
                              {copy.prdOpenSettings}
                            </Button>
                          </div>
                        </div>
                      ) : !env.installed ? (
                        <div className="rounded-xl border border-border bg-card p-6">
                          <h2 className="text-sm font-semibold">{copy.prdNotInstalledBadge}</h2>
                          <p className="mt-1.5 text-sm text-muted-foreground">
                            {copy.prdNotInstalledDesc}
                          </p>
                          <div className="mt-4 flex flex-wrap items-start gap-3">
                            <WorkflowInstallerCard
                              environmentId={env.activeEnvironmentId}
                              workflowsEnabled={env.workflowsEnabled}
                              installed={env.installed}
                              installedVersion={env.installedVersion}
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                closeDiscussionShell();
                                void router.navigate({ to: "/workflows" });
                              }}
                            >
                              <ArrowUpRight className="size-3.5" />
                              {copy.prdOpenWorkflows}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="rounded-xl border border-dashed border-border bg-card p-6">
                          <h2 className="text-sm font-semibold">{copy.prdDebateEmptyTitle}</h2>
                          <p className="mt-1.5 text-sm text-muted-foreground">
                            {copy.prdDebateEmptyDesc}
                          </p>
                          <div className="mt-4 flex flex-wrap items-center gap-3">
                            <Button
                              size="sm"
                              variant="default"
                              onClick={() => {
                                setReopenContext(null);
                                setPrefilledTeam(null);
                                discussionShellStore.getState().setNewDiscussionOpen(true);
                              }}
                            >
                              <Plus className="size-3.5" />
                              <T>New Discussion</T>
                            </Button>
                            <WorkflowInstallerCard
                              environmentId={env.activeEnvironmentId}
                              workflowsEnabled={env.workflowsEnabled}
                              installed={env.installed}
                              installedVersion={env.installedVersion}
                              compact
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </Tabs.Panel>

              <Tabs.Panel
                value="verdict"
                className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6 outline-none"
              >
                <div className="mx-auto flex max-w-5xl flex-col gap-4">
                  {env.openQuestions.length > 1 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-2.5">
                      <span className="text-xs font-medium text-muted-foreground">
                        {copy.prdGateSelectRun}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {env.openQuestions.map((question) => {
                          const selected =
                            activeGateQuestion !== null &&
                            question.runId === activeGateQuestion.runId &&
                            question.name === activeGateQuestion.name;
                          return (
                            <Button
                              key={`${question.runId}:${question.name}`}
                              size="xs"
                              variant={selected ? "secondary" : "outline"}
                              onClick={() =>
                                discussionShellStore.getState().setSelectedRunId(question.runId)
                              }
                            >
                              <span className="font-mono">{question.name}</span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {env.activeEnvironmentId !== null && parsedVerdictRun !== null ? (
                    <VerdictView
                      environmentId={env.activeEnvironmentId}
                      run={parsedVerdictRun.run}
                      detail={parsedVerdictRun.detail}
                      issues={parsedVerdictRun.currentIssues}
                      participants={parsedVerdictRun.participants.map((participant) => ({
                        seatId: participant.seatId,
                        label: participant.label,
                        avatarId: participant.avatarId,
                        color: participant.color,
                        modelLabel: participant.model?.model,
                      }))}
                      gateQuestion={activeGateQuestion}
                      gateData={activeGateData}
                      onBackToDebate={() => discussionShellStore.getState().setActiveTab("debate")}
                    />
                  ) : env.activeEnvironmentId !== null && activeGateQuestion !== null ? (
                    <GateBar
                      environmentId={env.activeEnvironmentId}
                      question={activeGateQuestion}
                      gateData={activeGateData}
                    />
                  ) : (
                    <div className="rounded-xl border border-border bg-card p-5">
                      <h2 className="text-sm font-semibold">{copy.prdOpenQuestionsHeading}</h2>
                      <p className="mt-2 text-sm text-muted-foreground">
                        {copy.prdVerdictEmptyDesc}
                      </p>
                    </div>
                  )}
                </div>
              </Tabs.Panel>

              <Tabs.Panel
                value="execution"
                className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6 outline-none"
              >
                {env.activeEnvironmentId !== null && activeRun !== null ? (
                  <div className="mx-auto max-w-5xl">
                    <ExecutionBoardView
                      environmentId={env.activeEnvironmentId}
                      run={activeRun}
                      openQuestions={env.openQuestions}
                      active={open && activeTab === "execution"}
                      onOpenThread={handleOpenWorkflowThread}
                      onRunMergeAction={handleRunMergeAction}
                    />
                  </div>
                ) : (
                  <div className="mx-auto max-w-4xl rounded-xl border border-dashed border-border bg-card p-6 text-sm text-muted-foreground">
                    {copy.prdExecutionComingSoon}
                  </div>
                )}
              </Tabs.Panel>

              <Tabs.Panel
                value="roles"
                className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6 outline-none"
              >
                <div className="mx-auto max-w-5xl">
                  <PortalContainerContext value={parentPortalContainer}>
                    <RoleLibraryView
                      environmentId={env.activeEnvironmentId}
                      storeClient={storeClient}
                      onStartDiscussionWithTeam={handleStartWithTeam}
                    />
                  </PortalContainerContext>
                </div>
              </Tabs.Panel>

              <Tabs.Panel
                value="history"
                className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6 outline-none"
              >
                <div className="mx-auto max-w-5xl">
                  <SubjectHistoryPanel
                    runs={env.runs}
                    openQuestions={env.openQuestions}
                    selectedRunId={activeRun?.runId ?? null}
                    onSelectRun={(runId) => {
                      discussionShellStore.getState().setSelectedRunId(runId);
                      discussionShellStore.getState().setActiveTab("debate");
                    }}
                    onReopenSubject={handleReopenSubject}
                  />
                </div>
              </Tabs.Panel>
            </Tabs.Root>

            <PortalContainerContext value={parentPortalContainer}>
              <NewDiscussionModal
                open={newDiscussionOpen}
                onOpenChange={(nextOpen) => {
                  discussionShellStore.getState().setNewDiscussionOpen(nextOpen);
                  if (!nextOpen) {
                    setReopenContext(null);
                  }
                }}
                environmentId={env.activeEnvironmentId}
                defaultProject={defaultProjectCwd}
                storeClient={storeClient}
                initialSeatRoleIds={prefilledTeam?.seatRoleIds}
                initialModeratorRoleId={prefilledTeam?.moderatorRoleId}
                onStartDiscussion={handleStartDiscussion}
                onStarted={(runId) => {
                  discussionShellStore.getState().setSelectedRunId(runId);
                  discussionShellStore.getState().setActiveTab("debate");
                }}
              />
            </PortalContainerContext>
          </>
        )}
      </div>
    </DiscussionLayer>
  );
}
