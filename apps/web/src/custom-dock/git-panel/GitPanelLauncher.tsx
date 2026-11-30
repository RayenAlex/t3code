import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { GitCommitHorizontalIcon } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Dialog, DialogTrigger } from "../../components/ui/dialog";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { vcsEnvironment } from "../../state/vcs";
import { useGitPanelCopy } from "./copy";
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
  ).data;
  const branch = summary?.isRepo ? (summary.refName ?? copy.detached) : null;
  const changed = summary?.isRepo ? copy.files(summary.workingTree.files.length) : null;
  if (!rail && !open) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {rail &&
        createPortal(
          <div
            data-git-panel-dots
            className="absolute top-2 z-30 min-w-0 rounded-2xl [-webkit-app-region:no-drag]"
            data-custom-dock-left-git={rail.density}
            style={{ left: rail.left, width: rail.density === "icon" ? undefined : rail.width }}
          >
            {rail.density === "card" ? (
              <div className="flex min-w-0 flex-col gap-1 rounded-2xl border border-border/75 bg-card/94 p-2 shadow-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-foreground text-background">
                    <GitCommitHorizontalIcon className="size-4" />
                  </span>
                  <div className="min-w-0 grow">
                    <div className="truncate text-xs font-semibold">{copy.title}</div>
                    <p className="truncate font-mono text-3xs text-muted-foreground">
                      {branch ?? copy.gitLabel}
                      {changed ? ` · ${changed}` : ""}
                    </p>
                  </div>
                </div>
                <DialogTrigger
                  render={<Button size="xs" variant="outline" className="w-full min-w-0" />}
                >
                  <span className="truncate">{copy.open}</span>
                </DialogTrigger>
              </div>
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
