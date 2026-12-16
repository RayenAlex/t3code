import { Maximize2, MessageSquareText, Plus, Scale } from "lucide-react";
import { useStore } from "zustand";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import en from "../../copy/en.json";
import { useDockCopy } from "../../host/panelContext";
import type { CustomDockPanelDefinition } from "../../host/types";
import { MascotAvatar } from "../avatars/MascotAvatar";
import { useDiscussionEnvironment } from "../hooks/useDiscussionEnvironment";
import {
  usePrdDiscussionRun,
  type DiscussionParticipant,
  type ParsedPrdDiscussionRun,
} from "../hooks/usePrdDiscussionRun";
import { BUILT_IN_ROLES, getBuiltInRole } from "../roles/builtInRoles";
import type { RemarkAction } from "../schemas";
import { discussionShellStore, openDiscussionShell } from "../store/discussionShellStore";
import { WorkflowInstallerCard } from "../views/WorkflowInstallerCard";

const PREVIEW_ROLE_IDS = ["editor", "reviewer", "ideator", "auditor"] as const;

interface CompactRemarkItem {
  readonly id: string;
  readonly round: number;
  readonly seatLabel: string;
  readonly avatarId: string;
  readonly color: string;
  readonly actionLabel: string;
  readonly actionVariant: "info" | "error" | "success" | "warning" | "secondary" | "default";
  readonly text: string;
}

function remarkActionMeta(
  action: "proposal" | RemarkAction,
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "info" | "error" | "success" | "warning" | "secondary" | "default";
} {
  switch (action) {
    case "proposal":
      return { label: copy.prdRoomActionProposal, variant: "info" };
    case "rebut":
      return { label: copy.prdRoomActionRebut, variant: "error" };
    case "concede":
      return { label: copy.prdRoomActionConcede, variant: "success" };
    case "question":
      return { label: copy.prdRoomActionQuestion, variant: "warning" };
    case "evidence":
      return { label: copy.prdRoomActionEvidence, variant: "secondary" };
    case "new_issue":
      return { label: copy.prdRoomActionNewIssue, variant: "default" };
  }
}

function extractLatestRemarks(
  parsed: ParsedPrdDiscussionRun | null,
  copy: ReturnType<typeof useDockCopy>,
): ReadonlyArray<CompactRemarkItem> {
  if (parsed === null) return [];
  const participantBySeatId = new Map<string, DiscussionParticipant>(
    parsed.participants.map((p) => [p.seatId, p]),
  );
  const items: Array<CompactRemarkItem> = [];

  for (const entry of parsed.proposals?.proposals ?? []) {
    const participant = participantBySeatId.get(entry.seatId);
    const roleMeta = getBuiltInRole(entry.role);
    const meta = remarkActionMeta("proposal", copy);
    items.push({
      id: `prd-msg-proposal-${entry.seatId}`,
      round: 0,
      seatLabel: participant?.label ?? entry.label,
      avatarId: participant?.avatarId ?? roleMeta?.avatarId ?? entry.role,
      color: participant?.color ?? roleMeta?.color ?? "#64748b",
      actionLabel: meta.label,
      actionVariant: meta.variant,
      text: entry.proposal.stanceSummary || entry.proposal.architecture || entry.proposal.title,
    });
  }

  for (const roundPayload of parsed.debateRounds) {
    for (const turnEntry of roundPayload.turns) {
      const participant = participantBySeatId.get(turnEntry.seatId);
      const roleMeta = getBuiltInRole(turnEntry.role);
      const seatLabel = participant?.label ?? turnEntry.label;
      const avatarId = participant?.avatarId ?? roleMeta?.avatarId ?? turnEntry.role;
      const color = participant?.color ?? roleMeta?.color ?? "#64748b";

      if (turnEntry.turn.remarks.length === 0) {
        const meta = remarkActionMeta("evidence", copy);
        items.push({
          id: `prd-msg-r${roundPayload.round}-${turnEntry.seatId}-summary`,
          round: roundPayload.round,
          seatLabel,
          avatarId,
          color,
          actionLabel: meta.label,
          actionVariant: meta.variant,
          text: turnEntry.turn.stanceSummary,
        });
        continue;
      }

      turnEntry.turn.remarks.forEach((remark, idx) => {
        const meta = remarkActionMeta(remark.action, copy);
        items.push({
          id: `prd-msg-r${roundPayload.round}-${turnEntry.seatId}-${idx}`,
          round: roundPayload.round,
          seatLabel,
          avatarId,
          color,
          actionLabel: meta.label,
          actionVariant: meta.variant,
          text: remark.argument || remark.stance,
        });
      });
    }
  }

  return items.slice(-3).reverse();
}

function PrdDiscussionPanel() {
  const copy = useDockCopy();
  const storedEnvId = useStore(discussionShellStore, (state) => state.environmentId);
  const selectedRunId = useStore(discussionShellStore, (state) => state.selectedRunId);
  const env = useDiscussionEnvironment(storedEnvId);

  const previewRun =
    env.runs.find((run) => run.runId === selectedRunId) ??
    env.runs.find((run) => env.openQuestions.some((q) => q.runId === run.runId)) ??
    env.runs[0] ??
    null;

  const parsed = usePrdDiscussionRun({
    environmentId: env.activeEnvironmentId,
    run: previewRun,
    openQuestions: env.openQuestions,
    active: env.workflowsEnabled && env.installed && previewRun !== null,
  });

  const previewRoles = BUILT_IN_ROLES.filter((role) =>
    (PREVIEW_ROLE_IDS as ReadonlyArray<string>).includes(role.id),
  );
  const latestRemarks = extractLatestRemarks(parsed, copy);
  const disputedCount =
    previewRun === null
      ? 0
      : parsed?.detail !== null && parsed !== null
        ? parsed.stillOpenIssues.length
        : null;
  const pendingVerdictCount =
    parsed?.gateQuestion !== null && parsed !== null
      ? Math.max(parsed.stillOpenIssues.length, env.openQuestions.length)
      : env.openQuestions.length;

  return (
    <div className="flex flex-col gap-3 p-3" data-prd-discussion-panel="">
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
                mode: "steward",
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

      <div className="rounded-xl border border-border bg-card p-3 shadow-xs">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <MascotAvatar avatarId="editor" size={32} />
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold">{copy.prdDiscussionTitle}</h3>
              <p className="text-xs text-muted-foreground">
                {previewRun !== null
                  ? previewRun.title || previewRun.runId
                  : copy.prdNoActiveThreadNote}
              </p>
            </div>
          </div>
          {env.activeEnvironmentId !== null && (
            <Badge
              size="sm"
              variant={!env.workflowsEnabled ? "warning" : env.installed ? "success" : "secondary"}
            >
              {!env.workflowsEnabled
                ? copy.prdWorkflowsOffBadge
                : env.installed
                  ? copy.prdInstalledBadge
                  : copy.prdNotInstalledBadge}
            </Badge>
          )}
        </div>

        <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
          {copy.prdPanelSummary}
        </p>

        {previewRun === null && (
          <div className="mt-3 flex items-center gap-1.5">
            {previewRoles.map((role) => (
              <MascotAvatar key={role.id} avatarId={role.avatarId} color={role.color} size={26} />
            ))}
          </div>
        )}

        {env.workflowsEnabled && env.installed && (
          <div className="mt-3 grid grid-cols-2 gap-2" data-prd-dock-stats="">
            <div className="rounded-lg border border-border bg-background px-2.5 py-2">
              <div
                data-prd-dock-disputed-count=""
                className="font-mono text-base font-bold text-warning-foreground tabular-nums"
              >
                {disputedCount ?? copy.missingMetric}
              </div>
              <div className="text-2xs text-muted-foreground">{copy.prdPanelDisputedLabel}</div>
            </div>
            <div className="rounded-lg border border-border bg-background px-2.5 py-2">
              <div
                data-prd-dock-pending-count=""
                className="font-mono text-base font-bold text-foreground tabular-nums"
              >
                {pendingVerdictCount}
              </div>
              <div className="text-2xs text-muted-foreground">{copy.prdPanelPendingGatesLabel}</div>
            </div>
          </div>
        )}

        {env.workflowsEnabled && env.installed && previewRun !== null && (
          <div className="mt-3 flex flex-col gap-2">
            <div className="flex items-center justify-between text-2xs text-muted-foreground">
              <span>{copy.prdPanelLatestRemarks}</span>
              <span className="font-mono">
                {parsed !== null && parsed.currentRound > 0
                  ? copy.prdRoomRoundBadge.replace("{round}", String(parsed.currentRound))
                  : copy.prdRoomPreparingBadge}
              </span>
            </div>

            {parsed?.isPending && parsed.detail === null ? (
              <p className="rounded-lg border border-dashed border-border p-2.5 text-2xs text-muted-foreground">
                {copy.prdRoomLoadingDetail}
              </p>
            ) : latestRemarks.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-2.5 text-2xs text-muted-foreground">
                {copy.prdPanelNoRemarksYet}
              </p>
            ) : (
              <div className="flex flex-col gap-1.5" data-prd-dock-latest-remarks="">
                {latestRemarks.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-prd-dock-remark={item.id}
                    onClick={() =>
                      openDiscussionShell({
                        tab: "debate",
                        environmentId: env.activeEnvironmentId,
                        runId: previewRun.runId,
                        focusMessageDomId: item.id,
                      })
                    }
                    className="flex w-full cursor-pointer flex-col gap-1 rounded-lg border border-border bg-background p-2 text-left transition-colors hover:border-input hover:bg-accent/40"
                  >
                    <div className="flex items-center gap-1.5">
                      <MascotAvatar avatarId={item.avatarId} color={item.color} size={20} />
                      <span className="truncate text-2xs font-semibold text-foreground">
                        {item.seatLabel}
                      </span>
                      <Badge size="sm" variant={item.actionVariant}>
                        {item.actionLabel}
                      </Badge>
                      <span className="ml-auto font-mono text-2xs text-muted-foreground">
                        R{item.round}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                      {item.text}
                    </p>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="default"
            data-prd-open-studio=""
            onClick={() =>
              openDiscussionShell({
                tab: "debate",
                environmentId: env.activeEnvironmentId,
                runId: previewRun?.runId ?? null,
              })
            }
          >
            <Maximize2 className="size-3.5" />
            {copy.prdPanelEnterFullscreen}
          </Button>

          {env.workflowsEnabled && env.installed && env.activeEnvironmentId !== null && (
            <Button
              size="sm"
              variant="outline"
              data-prd-panel-new-discussion=""
              onClick={() =>
                openDiscussionShell({
                  tab: "debate",
                  environmentId: env.activeEnvironmentId,
                  runId: previewRun?.runId ?? null,
                  openNewDiscussion: true,
                })
              }
            >
              <Plus className="size-3.5" />
              {copy.prdDiscussionTitle}
            </Button>
          )}

          {env.openQuestions.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              data-prd-open-verdict=""
              onClick={() =>
                openDiscussionShell({
                  tab: "verdict",
                  environmentId: env.activeEnvironmentId,
                  runId:
                    parsed?.gateQuestion?.runId ??
                    env.openQuestions[0]?.runId ??
                    previewRun?.runId ??
                    null,
                })
              }
            >
              <Scale className="size-3.5" />
              {copy.prdPanelOpenVerdict.replace("{count}", String(env.openQuestions.length))}
            </Button>
          )}
        </div>
      </div>

      {env.activeEnvironmentId !== null && env.workflowsEnabled && (
        <div className="rounded-xl border border-border bg-card p-3 shadow-xs">
          <div className="mb-2 flex items-center justify-between gap-2 text-xs font-medium text-foreground">
            <span>{copy.prdInstallGuideTitle}</span>
            <Badge size="sm" variant={env.installed ? "success" : "secondary"}>
              {env.installed ? copy.prdInstalledBadge : copy.prdNotInstalledBadge}
            </Badge>
          </div>
          <WorkflowInstallerCard
            environmentId={env.activeEnvironmentId}
            workflowsEnabled={env.workflowsEnabled}
            installed={env.installed}
            installedVersion={env.installedVersion}
            compact
          />
        </div>
      )}

      {!env.workflowsEnabled && env.activeEnvironmentId !== null && (
        <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <MessageSquareText className="size-3.5" />
            {copy.prdInstallGuideTitle}
          </div>
          <p className="mt-1 leading-relaxed">{copy.prdWorkflowsOffDesc}</p>
        </div>
      )}
    </div>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "prd-discussion",
  title: en.prdDiscussionTitle,
  icon: "discussion",
  order: 20,
  renderPanel: () => <PrdDiscussionPanel />,
  renderIdlePanel: () => <PrdDiscussionPanel />,
};
