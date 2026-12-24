import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { cn } from "../../../lib/utils";
import { useDockCopy } from "../../host/panelContext";
import type { PrdWorkflowStoreClient } from "../roles/roleLibraryStore";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardTeamConfigPanel } from "./StewardTeamConfigPanel";
import type { StewardTeamConfig, StewardTier } from "./stewardSchemas";
import {
  formatModelDisplayName,
  formatModelShortLabel,
  getActiveReviewersForTier,
} from "./stewardSteps";
import type { StewardRosterMemberState } from "./useChiefStewardRun";

export interface StewardRosterSectionProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly runId: string | null;
  readonly storeClient?: PrdWorkflowStoreClient | undefined;
  readonly teamConfig: StewardTeamConfig;
  readonly teamConfigEtag: string | null;
  readonly onTeamConfigSaved: () => void;
  readonly members: ReadonlyArray<StewardRosterMemberState> | null;
  readonly configOpen: boolean;
  readonly onToggleConfig: (open?: boolean) => void;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
  readonly activeTier?: StewardTier | undefined;
  readonly variant?: "sidebar" | "drawer" | undefined;
}

function buildIdleRoster(
  environmentId: EnvironmentId | null,
  teamConfig: StewardTeamConfig,
  copy: ReturnType<typeof useDockCopy>,
  activeTier: StewardTier,
): ReadonlyArray<StewardRosterMemberState> {
  if (environmentId === null) return [];
  const activeReviewers = getActiveReviewersForTier(teamConfig.reviewers, activeTier);
  return [
    {
      key: "steward",
      badgeCode: copy.stewardAvatarChar,
      roleKind: "steward",
      seatId: "steward",
      modelLabel: formatModelShortLabel(teamConfig.steward, copy.stewardConfigModelPlaceholder),
      status: "queued",
      doing: copy.stewardSubtitle,
      threadId: null,
      environmentId,
      startedAtMs: 0,
    },
    ...activeReviewers.map((seat, idx): StewardRosterMemberState => ({
      key: `reviewer:${seat.id}`,
      badgeCode: String.fromCharCode(65 + idx),
      roleKind: "reviewer",
      seatId: seat.id,
      modelLabel: formatModelShortLabel(seat.model, copy.stewardConfigModelPlaceholder),
      status: "queued",
      doing: copy.stewardDesignInProgressDesc,
      threadId: null,
      environmentId,
      startedAtMs: 0,
    })),
    {
      key: "coder",
      badgeCode: copy.stewardRosterBadgeCoder,
      roleKind: "coder",
      seatId: "coder",
      modelLabel: formatModelShortLabel(teamConfig.coder, copy.stewardConfigModelPlaceholder),
      status: "queued",
      doing: copy.stewardBuildStepImplementDesc,
      threadId: null,
      environmentId,
      startedAtMs: 0,
    },
    {
      key: "auditor",
      badgeCode: copy.stewardRosterBadgeAuditor,
      roleKind: "auditor",
      seatId: "auditor",
      modelLabel: formatModelShortLabel(teamConfig.auditor, copy.stewardConfigModelPlaceholder),
      status: "queued",
      doing: copy.stewardBuildStepAuditDesc,
      threadId: null,
      environmentId,
      startedAtMs: 0,
    },
  ];
}

function resolveRoleTitle(
  member: StewardRosterMemberState,
  reviewerIndex: number,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (member.roleKind) {
    case "steward":
      return copy.stewardRosterRoleSteward;
    case "reviewer":
      return copy.stewardRosterRoleReviewer.replace(
        "{letter}",
        String.fromCharCode(65 + reviewerIndex),
      );
    case "coder":
      return copy.stewardRosterRoleCoder;
    case "auditor":
      return copy.stewardRosterRoleAuditor;
  }
}

function statusPillMeta(
  status: StewardRosterMemberState["status"],
  copy: ReturnType<typeof useDockCopy>,
): {
  readonly label: string;
  readonly variant: "info" | "warning" | "success" | "secondary" | "error";
} {
  switch (status) {
    case "running":
      return { label: copy.stewardRosterStatusRunning, variant: "info" };
    case "waiting_user":
      return { label: copy.stewardRosterStatusWaiting, variant: "warning" };
    case "done":
      return { label: copy.stewardRosterStatusDone, variant: "success" };
    case "failed":
      return { label: copy.stewardRosterStatusFailed, variant: "error" };
    case "idle":
    case "queued":
      return { label: copy.stewardRosterStatusQueued, variant: "secondary" };
  }
}

export function StewardRosterSection({
  environmentId,
  projectId,
  workspaceCwd,
  runId,
  storeClient,
  teamConfig,
  teamConfigEtag,
  onTeamConfigSaved,
  members,
  configOpen,
  onToggleConfig,
  onOpenThread,
  activeTier = "large",
  variant = "sidebar",
}: StewardRosterSectionProps) {
  const copy = useDockCopy();
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const effectiveMembers = members ?? buildIdleRoster(environmentId, teamConfig, copy, activeTier);
  const activeCount = effectiveMembers.filter((m) => m.status === "running").length;
  const reviewerKeys = effectiveMembers.filter((m) => m.roleKind === "reviewer").map((m) => m.key);
  const isDrawer = variant === "drawer";

  return (
    <section
      data-steward-roster-section=""
      data-steward-roster-variant={variant}
      className={cn("flex flex-col gap-3.5", isDrawer ? "p-1" : "p-4")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">{copy.stewardRosterTitle}</h2>
          <Badge variant="info">
            {copy.stewardRosterSummary
              .replace("{total}", String(effectiveMembers.length))
              .replace("{active}", String(activeCount))}
          </Badge>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-steward-toggle-team-config=""
          onClick={() => onToggleConfig(!configOpen)}
        >
          {configOpen ? copy.stewardRosterConfigToggleOpen : copy.stewardRosterConfigToggleClosed}
        </Button>
      </div>

      {configOpen && (
        <StewardTeamConfigPanel
          environmentId={environmentId}
          projectId={projectId}
          workspaceCwd={workspaceCwd}
          storeClient={storeClient}
          config={teamConfig}
          etag={teamConfigEtag}
          onSaved={onTeamConfigSaved}
          onClose={() => onToggleConfig(false)}
          activeTier={activeTier}
        />
      )}

      <div
        className={cn(
          "grid grid-cols-1 gap-2.5 sm:grid-cols-2",
          !isDrawer && "lg:flex lg:flex-col",
        )}
      >
        {effectiveMembers.map((member) => {
          const roleIdx =
            member.roleKind === "reviewer" ? Math.max(0, reviewerKeys.indexOf(member.key)) : 0;
          const roleTitle = resolveRoleTitle(member, roleIdx, copy);
          const pill = statusPillMeta(member.status, copy);
          const canExpand = member.threadId !== null || member.status === "running";
          const isExpanded = canExpand && expandedKey === member.key;
          const displayModel = formatModelDisplayName(member.modelLabel);

          return (
            <div
              key={member.key}
              data-steward-roster-card={member.key}
              className={cn(
                "overflow-hidden rounded-xl border bg-card transition-colors",
                member.status === "running" ? "border-info/55 bg-info/5" : "border-border",
              )}
            >
              <button
                type="button"
                disabled={!canExpand}
                onClick={() => {
                  if (!canExpand) return;
                  setExpandedKey(isExpanded ? null : member.key);
                }}
                className={cn(
                  "flex w-full items-start gap-3 p-3.5 text-left",
                  canExpand && "cursor-pointer hover:bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "grid size-8 shrink-0 place-items-center rounded-lg border text-sm font-bold",
                    member.status === "running"
                      ? "border-info/45 bg-info/12 text-info-foreground"
                      : member.status === "done"
                        ? "border-success/45 bg-success/12 text-success-foreground"
                        : "border-border bg-muted text-foreground",
                  )}
                >
                  {member.badgeCode}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-foreground">
                      {roleTitle}
                    </span>
                    <Badge variant={pill.variant}>{pill.label}</Badge>
                  </div>
                  <div className="mt-1 truncate font-mono text-xs font-medium text-info-foreground">
                    {displayModel}
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {member.doing}
                  </p>
                </div>
              </button>

              {isExpanded && (
                <StewardLivePanel
                  environmentId={member.environmentId}
                  threadId={member.threadId}
                  runId={runId ?? undefined}
                  startedAtMs={member.startedAtMs}
                  endedAtMs={member.endedAtMs ?? null}
                  isLive={member.status === "running"}
                  modelLabel={displayModel}
                  fallbackDescription={member.doing}
                  onOpenThread={onOpenThread}
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
