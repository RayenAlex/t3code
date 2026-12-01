import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { ArrowRightIcon, GitBranchIcon, GitCommitHorizontalIcon } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Dialog, DialogTrigger } from "../../components/ui/dialog";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { vcsEnvironment } from "../../state/vcs";
import { useGitPanelCopy, type GitPanelCopy } from "./copy";
import { GitPanelDialog } from "./GitPanelDialog";
import { useGitRailPlacement } from "./leftRailGeometry";

import "./git-panel.css";

export function GitPanelSlot({ scope }: { readonly scope: ScopedThreadRef }) {
  const shell = useQuietThreadShell(scope);
  const project = useProject(shell ? scopeProjectRef(scope.environmentId, shell.projectId) : null);
  const canRead = useEnvironmentScope(scope.environmentId, AuthFilesystemReadScope);
  if (!project || !canRead) return null;
  return (
    <GitPanelLauncher
      key={JSON.stringify([scope.environmentId, project.workspaceRoot, shell?.worktreePath])}
      environmentId={scope.environmentId}
      cwd={project.workspaceRoot}
      initialWorktree={shell?.worktreePath ?? undefined}
    />
  );
}

function GitPanelLauncher({
  environmentId,
  cwd,
  initialWorktree,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly initialWorktree: string | undefined;
}) {
  const copy = useGitPanelCopy();
  const rail = useGitRailPlacement();
  const [open, setOpen] = useState(false);
  const [worktreePath, setWorktreePath] = useState(initialWorktree);
  const summary = useEnvironmentQuery(
    rail?.density === "card"
      ? vcsEnvironment.status({
          environmentId,
          input: { cwd: worktreePath ?? cwd },
        })
      : null,
  );
  if (!rail && !open) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {rail &&
        createPortal(
          <div
            data-git-panel-dots={rail.density !== "card" || undefined}
            className="absolute top-2 z-30 min-w-0 rounded-2xl [-webkit-app-region:no-drag]"
            data-custom-dock-left-git={rail.density}
            style={{ left: rail.left, width: rail.density === "icon" ? undefined : rail.width }}
          >
            {rail.density === "card" ? (
              <GitPanelCard copy={copy} status={summary.data} pending={summary.isPending} />
            ) : (
              <DialogTrigger
                render={
                  <Button
                    size={rail.density === "icon" ? "icon-sm-pill" : "sm-pill"}
                    variant="glass"
                  />
                }
                aria-label={copy.open}
              >
                <GitCommitHorizontalIcon />
                {rail.density === "label" && <span className="truncate">{copy.title}</span>}
              </DialogTrigger>
            )}
          </div>,
          rail.canvas,
        )}
      {open && (
        <GitPanelDialog
          environmentId={environmentId}
          cwd={cwd}
          worktreePath={worktreePath}
          onSelectWorktree={setWorktreePath}
        />
      )}
    </Dialog>
  );
}

function GitPanelCard({
  copy,
  status,
  pending,
}: {
  readonly copy: GitPanelCopy;
  readonly status: VcsStatusResult | null;
  readonly pending: boolean;
}) {
  const repo = status?.isRepo ? status : null;
  const changed = repo?.hasWorkingTreeChanges === true;
  const branch = repo?.refName ?? copy.detached;
  const diverged = repo !== null && (repo.aheadCount > 0 || repo.behindCount > 0);
  const footerLabel = changed ? copy.launcherActions : copy.launcherHistory;

  return (
    <section
      aria-label={copy.title}
      className="dropdown-glass min-w-0 rounded-2xl border border-border/75 bg-card/95 px-3 pt-2.5 pb-2 text-card-foreground shadow-sm"
    >
      <header className="mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-muted-foreground">
        <h2 className="min-w-0 truncate">{copy.title}</h2>
        {repo && (
          <span
            className={`rounded-full px-1.5 py-0.5 text-2xs leading-none font-semibold ${changed ? "bg-info-foreground/15 text-info-foreground" : "bg-success-foreground/15 text-success-foreground"}`}
          >
            {changed ? copy.launcherDirty : copy.launcherClean}
          </span>
        )}
      </header>

      {repo ? (
        <SharedTooltipTrigger
          label={branch}
          render={
            <DialogTrigger
              render={
                <button
                  type="button"
                  className="block w-full cursor-pointer rounded-xl border border-border/65 bg-muted/50 px-2.5 py-2 text-left hover:border-border hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                />
              }
            />
          }
        >
          <span className="sr-only">{copy.open}</span>
          <span className="flex min-w-0 items-center gap-1.5">
            <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold">
              {branch}
            </span>
            {repo.hasUpstream && diverged && (
              <span className="flex shrink-0 gap-1 font-mono text-2xs font-semibold text-info-foreground tabular-nums">
                {repo.aheadCount > 0 && (
                  <span>
                    <span aria-hidden="true">↑{repo.aheadCount}</span>
                    <span className="sr-only">{copy.ahead(repo.aheadCount)}</span>
                  </span>
                )}
                {repo.behindCount > 0 && (
                  <span>
                    <span aria-hidden="true">↓{repo.behindCount}</span>
                    <span className="sr-only">{copy.behind(repo.behindCount)}</span>
                  </span>
                )}
              </span>
            )}
          </span>
          <span className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
            <span className="inline-flex items-baseline gap-1">
              <strong className="font-mono text-base leading-none font-semibold text-foreground tabular-nums">
                {repo.workingTree.files.length}
              </strong>
              <span>{copy.changes}</span>
            </span>
            {changed ? (
              <span className="flex gap-1 font-mono font-semibold tabular-nums">
                <span className="text-success-foreground">+{repo.workingTree.insertions}</span>
                <span className="text-destructive-foreground">-{repo.workingTree.deletions}</span>
              </span>
            ) : repo.hasUpstream && !diverged ? (
              <span>{copy.launcherSynced}</span>
            ) : null}
          </span>
        </SharedTooltipTrigger>
      ) : (
        <p className="px-2.5 py-2 text-xs text-muted-foreground">
          {pending ? copy.loading : copy.unavailable}
        </p>
      )}

      <footer className="mt-2.5 border-t border-border/65 pt-0.5">
        <DialogTrigger
          aria-label={copy.open}
          aria-description={footerLabel}
          render={
            <button
              type="button"
              className="flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md px-1 py-1.5 text-left text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            />
          }
        >
          <span className="min-w-0 wrap-break-word">{footerLabel}</span>
          <span className="flex shrink-0 items-center gap-1 font-semibold text-foreground">
            {copy.launcherOpen}
            <ArrowRightIcon className="size-3.5" aria-hidden="true" />
          </span>
        </DialogTrigger>
      </footer>
    </section>
  );
}
