import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";
import { useLocale } from "gt-react";
import { ArrowUpRight, XIcon } from "lucide-react";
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
import { useDockCopy } from "../../host/panelContext";
import { useMacosWindowTrafficLightInset } from "../../prototype/useMacosWindowFullscreen";
import { MascotAvatar } from "../avatars/MascotAvatar";
import { useDiscussionEnvironment } from "../hooks/useDiscussionEnvironment";
import { usePrdWorkflowStoreClient } from "../hooks/usePrdWorkflowStoreClient";
import {
  buildStewardChatHandoffPrompt,
  type StewardChatHandoffRequest,
} from "../steward/stewardHandoff";
import { StewardWorkbenchView } from "../steward/StewardWorkbenchView";
import { closeDiscussionShell, discussionShellStore } from "../store/discussionShellStore";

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
  const locale = useLocale();
  const isZh = locale.split("-")[0] === "zh";
  const open = useStore(discussionShellStore, (state) => state.open);
  const storedEnvId = useStore(discussionShellStore, (state) => state.environmentId);
  const selectedStewardRunId = useStore(
    discussionShellStore,
    (state) => state.selectedStewardRunId,
  );
  const trafficLightInset = useMacosWindowTrafficLightInset();
  const env = useDiscussionEnvironment(storedEnvId);
  const projects = useProjects();
  const storeClient = usePrdWorkflowStoreClient(env.activeEnvironmentId);

  const activeStewardRun =
    env.stewardRuns.find((run) => run.runId === selectedStewardRunId) ?? env.stewardRuns[0] ?? null;

  if (!open) return null;

  const envProjects = projects.filter(
    (project) =>
      env.activeEnvironmentId === null || project.environmentId === env.activeEnvironmentId,
  );

  const handleOpenWorkflowThread = (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId?: string;
  }) => {
    const resolvedRunId = target.runId ?? activeStewardRun?.runId ?? null;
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

  const headerRunId = activeStewardRun?.runId ?? null;

  return (
    <DiscussionLayer>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.stewardTitle}
        data-prd-discussion-shell=""
        data-shell-mode="steward"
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
              <h1 className="truncate text-sm font-semibold">{copy.stewardTitle}</h1>
              <p className="truncate text-xs text-muted-foreground">{copy.stewardSubtitle}</p>
            </div>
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

          <div className="flex flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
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

        {env.activeEnvironmentId === null ? (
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
            active={open}
            onOpenThread={handleOpenWorkflowThread}
            onHandOffToChat={handleHandOffStewardToChat}
          />
        )}
      </div>
    </DiscussionLayer>
  );
}
