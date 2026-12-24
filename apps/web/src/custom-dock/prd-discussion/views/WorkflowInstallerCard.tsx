import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AlertTriangle, CheckCircle2, Download, RefreshCw } from "lucide-react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../components/ui/dialog";
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import { useWorkflowInstaller, type WorkflowInstallerState } from "../hooks/useWorkflowInstaller";
import {
  PRD_DISCUSSION_BUNDLE,
  type BundledWorkflowSpec,
  computeLineDiff,
  highestWorkflowVersion,
} from "../workflow/bundledWorkflow";

export interface WorkflowInstallerCardProps {
  readonly environmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly installed: boolean;
  readonly installedVersion?: number | null | undefined;
  readonly compact?: boolean;
  readonly target?: BundledWorkflowSpec | undefined;
}

function formatInstallerError(
  state: Extract<WorkflowInstallerState, { readonly kind: "error" }>,
  targetFilename: string,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (state.code) {
    case "missing_read_permission":
      return copy.prdInstallMissingReadPerm;
    case "missing_save_permission":
      return copy.prdInstallMissingSavePerm;
    case "workflows_disabled":
      return copy.prdWorkflowsOffDesc;
    case "single_mode_blocked":
      return copy.prdInstallSingleModeBlocked
        .replace("{file}", state.existingFileName ?? "unknown")
        .replace("{directory}", state.directory ?? "")
        .replace("{target}", targetFilename);
    case "duplicate_workflow":
      return copy.prdInstallDuplicateWorkflow
        .replace("{file}", state.conflictingFileName ?? "")
        .replace("{version}", state.conflictingVersion ?? "");
    case "newer_version":
      return copy.prdInstallNewerVersionError.replace("{file}", targetFilename);
    case "readback_failed":
      return copy.prdInstallReadbackFailed.replace("{detail}", state.detail ?? "");
    case "inspect_failed":
    case "save_failed":
    case "save_problems":
      return state.detail ?? copy.prdInstallFailed;
  }
}

export function WorkflowInstallerCard({
  environmentId,
  workflowsEnabled,
  installed,
  installedVersion,
  compact = false,
  target,
}: WorkflowInstallerCardProps) {
  const activeTarget = target ?? PRD_DISCUSSION_BUNDLE;
  const copy = useDockCopy();
  const installer = useWorkflowInstaller({
    environmentId,
    workflowsEnabled,
    enabled: true,
    target: activeTarget,
  });

  const {
    state,
    busy,
    canReadDefinitions,
    canSaveDefinition,
    installedVersion: fileInstalledVersion,
    sourceStatus,
  } = installer;
  const permissionDenied =
    workflowsEnabled && environmentId !== null && (!canReadDefinitions || !canSaveDefinition);

  const bundledVersion = highestWorkflowVersion(activeTarget.targetVersions, activeTarget.id);
  const snapshotVersion = installedVersion ?? null;
  const snapshotNewer =
    snapshotVersion !== null && bundledVersion !== null && snapshotVersion > bundledVersion;
  const effectiveInstalledVersion =
    snapshotNewer && (fileInstalledVersion === null || snapshotVersion > fileInstalledVersion)
      ? snapshotVersion
      : (fileInstalledVersion ?? snapshotVersion);
  const effectiveSourceStatus = sourceStatus === "newer" || snapshotNewer ? "newer" : sourceStatus;
  const isNewerVersion = effectiveSourceStatus === "newer";
  const hasSameVersionUpdate =
    effectiveSourceStatus === "different" &&
    effectiveInstalledVersion !== null &&
    bundledVersion !== null &&
    effectiveInstalledVersion === bundledVersion;
  const bundledVersionLabel = bundledVersion !== null ? `v${bundledVersion}` : activeTarget.id;
  const installedVersionLabel =
    effectiveInstalledVersion !== null ? `v${effectiveInstalledVersion}` : "";

  const diffResult =
    state.kind === "diff_confirm" ? computeLineDiff(state.remoteSource, activeTarget.source) : null;

  return (
    <div className="flex flex-col gap-2" data-prd-workflow-installer="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
          data-prd-workflow-version-meta=""
        >
          <span className="font-mono text-foreground">{activeTarget.filename}</span>
          <Badge size="sm" variant="outline" data-prd-installed-version="">
            {effectiveInstalledVersion !== null
              ? copy.prdInstallVersionInstalled.replace("{version}", installedVersionLabel)
              : installed
                ? copy.prdInstalledBadge
                : copy.prdInstallVersionNone}
          </Badge>
          {bundledVersion !== null && (
            <Badge size="sm" variant="secondary" data-prd-bundled-version="">
              {copy.prdInstallVersionBundled.replace("{version}", bundledVersionLabel)}
            </Badge>
          )}
          {hasSameVersionUpdate && (
            <Badge size="sm" variant="warning" data-prd-same-version-update="">
              {copy.prdInstallSameVersionUpdate}
            </Badge>
          )}
          {isNewerVersion && (
            <Badge size="sm" variant="warning" data-prd-newer-version-badge="">
              {copy.prdInstallNewerVersionBadge}
            </Badge>
          )}
          {effectiveSourceStatus === "current" && effectiveInstalledVersion !== null && (
            <Badge size="sm" variant="success" data-prd-workflow-current-badge="">
              {copy.prdInstallTemplateCurrent}
            </Badge>
          )}
        </div>

        <Button
          size={compact ? "xs" : "sm"}
          variant={installed ? "outline" : "default"}
          data-prd-install-workflow=""
          disabled={
            environmentId === null ||
            !workflowsEnabled ||
            permissionDenied ||
            isNewerVersion ||
            busy
          }
          onClick={() => void installer.startInstall()}
        >
          {busy ? <RefreshCw className="size-3.5" /> : <Download className="size-3.5" />}
          {busy ? copy.prdInstalling : installed ? copy.prdUpdateButton : copy.prdInstallButton}
        </Button>
      </div>

      {isNewerVersion && state.kind !== "error" && (
        <div
          role="status"
          data-prd-install-newer-notice=""
          className="flex items-start gap-1.5 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {copy.prdInstallNewerVersionHint
              .replace("{file}", activeTarget.filename)
              .replace("{installed}", installedVersionLabel)
              .replace("{bundled}", bundledVersionLabel)}
          </span>
        </div>
      )}

      {permissionDenied && (
        <div
          role="alert"
          data-prd-install-permission-error=""
          className="flex items-start gap-1.5 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {!canReadDefinitions ? copy.prdInstallMissingReadPerm : copy.prdInstallMissingSavePerm}
          </span>
        </div>
      )}

      {state.kind === "success" && effectiveSourceStatus === "current" && (
        <div
          role="status"
          data-prd-install-status={state.status}
          className="flex items-start gap-1.5 rounded-lg border border-success/35 bg-success/8 px-2.5 py-2 text-xs text-success-foreground"
        >
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {(state.status === "idempotent" ? copy.prdInstallIdempotent : copy.prdInstallSuccess)
              .replace("{file}", state.fileName)
              .replace("{versions}", state.versions.join(", "))}
          </span>
        </div>
      )}

      {state.kind === "error" && (
        <div
          role="alert"
          data-prd-install-error={state.code}
          className="flex flex-col gap-1 rounded-lg border border-destructive/35 bg-destructive/8 px-2.5 py-2 text-xs text-destructive"
        >
          <div className="flex items-start gap-1.5 font-medium">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>{formatInstallerError(state, activeTarget.filename, copy)}</span>
          </div>
          {state.problems.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-2xs">
              {state.problems.map((problem) => (
                <li key={`${problem.line ?? "x"}:${problem.file ?? ""}:${problem.message}`}>
                  {problem.line !== undefined ? `L${problem.line}: ` : ""}
                  {problem.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <Dialog
        open={state.kind === "diff_confirm"}
        onOpenChange={(open) => {
          if (!open) installer.cancelDiff();
        }}
      >
        {state.kind === "diff_confirm" && diffResult !== null && (
          <DialogPopup className="max-w-3xl" data-prd-diff-dialog="">
            <DialogHeader>
              <DialogTitle>{copy.prdDiffTitle}</DialogTitle>
              <DialogDescription>
                {copy.prdDiffSubtitle
                  .replace("{file}", state.fileName)
                  .replace("{version}", bundledVersionLabel)}
              </DialogDescription>
            </DialogHeader>

            <DialogPanel>
              <div className="flex flex-col gap-3">
                {isNewerVersion && (
                  <div
                    role="alert"
                    data-prd-diff-newer-version=""
                    className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                  >
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <span>
                      {copy.prdInstallNewerVersionHint
                        .replace("{file}", state.fileName)
                        .replace("{installed}", installedVersionLabel)
                        .replace("{bundled}", bundledVersionLabel)}
                    </span>
                  </div>
                )}

                {state.remoteChanged && (
                  <div
                    role="alert"
                    data-prd-diff-remote-changed=""
                    className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                  >
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <span>{copy.prdDiffRemoteChanged}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <Badge size="sm" variant="outline">
                      <span className="font-mono">{state.fileName}</span>
                    </Badge>
                    <span className="font-mono text-muted-foreground" data-prd-diff-stats="">
                      {copy.prdDiffStats
                        .replace("{added}", String(diffResult.addedCount))
                        .replace("{removed}", String(diffResult.removedCount))
                        .replace("{revision}", String(state.revision))}
                    </span>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    data-prd-diff-refresh=""
                    disabled={busy}
                    onClick={() => void installer.refreshDiff()}
                  >
                    <RefreshCw className="size-3" />
                    {copy.prdDiffRefresh}
                  </Button>
                </div>

                {diffResult.hunks.length === 0 ? (
                  <div className="rounded-lg border border-success/35 bg-success/8 px-3 py-2 text-xs text-success-foreground">
                    {copy.prdDiffIdenticalAfterChange}
                  </div>
                ) : (
                  <div
                    data-prd-diff-viewer=""
                    className="max-h-80 overflow-auto rounded-lg border border-border bg-muted/40 font-mono text-2xs"
                  >
                    {diffResult.hunks.map((hunk) => (
                      <div key={hunk.header} className="border-b border-border/60 last:border-b-0">
                        <div className="bg-muted px-2.5 py-1 text-muted-foreground">
                          {hunk.header}
                        </div>
                        {hunk.rows.map((row) => (
                          <div
                            key={`${hunk.header}:${row.kind}:${row.oldLine ?? "n"}:${row.newLine ?? "n"}`}
                            className={cn(
                              "flex gap-2 px-2.5 py-0.5 whitespace-pre",
                              row.kind === "added" && "bg-success/12 text-success-foreground",
                              row.kind === "removed" && "bg-destructive/12 text-destructive",
                              row.kind === "context" && "text-muted-foreground",
                            )}
                          >
                            <span className="w-8 shrink-0 text-right opacity-65 select-none">
                              {row.oldLine ?? ""}
                            </span>
                            <span className="w-8 shrink-0 text-right opacity-65 select-none">
                              {row.newLine ?? ""}
                            </span>
                            <span className="w-3 shrink-0 select-none">
                              {row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " "}
                            </span>
                            <span className="min-w-0 flex-1">{row.text}</span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </DialogPanel>

            <DialogFooter>
              <Button
                size="sm"
                variant="ghost"
                data-prd-diff-cancel=""
                disabled={busy}
                onClick={installer.cancelDiff}
              >
                {copy.prdDiffCancel}
              </Button>
              <Button
                size="sm"
                variant="default"
                data-prd-diff-confirm=""
                disabled={busy || isNewerVersion}
                onClick={() => void installer.confirmDiff()}
              >
                {busy ? copy.prdInstalling : copy.prdDiffConfirm}
              </Button>
            </DialogFooter>
          </DialogPopup>
        )}
      </Dialog>
    </div>
  );
}
