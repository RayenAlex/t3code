import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AlertTriangle, Check, Info, Plus, X } from "lucide-react";
import { useState } from "react";

import { Button } from "../../../components/ui/button";
import { useDockCopy } from "../../host/panelContext";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { PrdWorkflowStoreClient } from "../roles/roleLibraryStore";
import type { StewardTeamConfig } from "./stewardSchemas";
import {
  saveStewardTeamConfigWithCas,
  STEWARD_REVIEWER_MAX,
  STEWARD_REVIEWER_MIN,
  validateTeamConfig,
} from "./teamConfigStore";

export interface StewardTeamConfigPanelProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly storeClient?: PrdWorkflowStoreClient | undefined;
  readonly config: StewardTeamConfig;
  readonly etag: string | null;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}

export function StewardTeamConfigPanel({
  environmentId,
  projectId,
  workspaceCwd,
  storeClient,
  config,
  etag,
  onSaved,
  onClose,
}: StewardTeamConfigPanelProps) {
  const copy = useDockCopy();
  const [trackedSource, setTrackedSource] = useState<string>(() => JSON.stringify(config));
  const [draft, setDraft] = useState<StewardTeamConfig>(config);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{
    readonly kind: "saved" | "conflict" | "error";
    readonly text: string;
  } | null>(null);

  const incomingKey = JSON.stringify(config);
  if (incomingKey !== trackedSource && !saving) {
    setTrackedSource(incomingKey);
    setDraft(config);
  }

  const validation = validateTeamConfig(draft);
  const hasSameAuditorWarning = validation.warnings.includes("auditor_matches_coder");
  const hasBothDefaultHint = validation.warnings.includes("auditor_and_coder_both_default");

  const handleAddReviewer = () => {
    if (draft.reviewers.length >= STEWARD_REVIEWER_MAX) return;
    const existingIds = new Set(draft.reviewers.map((r) => r.id));
    const candidates = ["arch-a", "arch-b", "arch-c", "arch-d"];
    const nextId =
      candidates.find((id) => !existingIds.has(id)) ?? `arch-${draft.reviewers.length + 1}`;
    setDraft({
      ...draft,
      reviewers: [...draft.reviewers, { id: nextId }],
    });
    setNotice(null);
  };

  const handleRemoveReviewer = (index: number) => {
    if (draft.reviewers.length <= STEWARD_REVIEWER_MIN) return;
    setDraft({
      ...draft,
      reviewers: draft.reviewers.filter((_, idx) => idx !== index),
    });
    setNotice(null);
  };

  const handleSave = async () => {
    if (!storeClient || saving || !validation.ok) return;
    setSaving(true);
    setNotice(null);
    const outcome = await saveStewardTeamConfigWithCas(storeClient, draft, etag);
    setSaving(false);

    if (outcome.ok) {
      setNotice({ kind: "saved", text: copy.stewardConfigSavedToast });
      onSaved();
      return;
    }

    if (outcome.kind === "conflict") {
      setDraft(outcome.currentConfig);
      setNotice({ kind: "conflict", text: copy.stewardConfigConflictNotice });
      onSaved();
      return;
    }

    setNotice({
      kind: "error",
      text: outcome.kind === "error" ? outcome.message : outcome.errors.join(", "),
    });
  };

  return (
    <div
      data-steward-team-config-panel=""
      className="flex flex-col gap-3 rounded-xl border border-primary/35 bg-card p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-xs font-semibold text-foreground">
          {copy.stewardConfigHeading}
        </strong>
        <Button type="button" size="xs" variant="ghost" onClick={onClose}>
          {copy.stewardRosterConfigToggleOpen}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="flex flex-col gap-1.5">
          <span className="text-2xs font-semibold text-muted-foreground">
            {copy.stewardConfigStewardLabel}
          </span>
          <SeatModelPicker
            environmentId={environmentId}
            projectId={projectId}
            workspaceCwd={workspaceCwd}
            value={draft.steward}
            allowClear
            size="sm"
            placeholder={copy.stewardConfigModelPlaceholder}
            ariaLabel={copy.stewardConfigStewardLabel}
            onChange={(model) => {
              setDraft({ ...draft, steward: model });
              setNotice(null);
            }}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-2xs font-semibold text-muted-foreground">
            {copy.stewardConfigCoderLabel}
          </span>
          <SeatModelPicker
            environmentId={environmentId}
            projectId={projectId}
            workspaceCwd={workspaceCwd}
            value={draft.coder}
            allowClear
            size="sm"
            placeholder={copy.stewardConfigModelPlaceholder}
            ariaLabel={copy.stewardConfigCoderLabel}
            onChange={(model) => {
              setDraft({ ...draft, coder: model });
              setNotice(null);
            }}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-2xs font-semibold text-muted-foreground">
            {copy.stewardConfigAuditorLabel}
          </span>
          <SeatModelPicker
            environmentId={environmentId}
            projectId={projectId}
            workspaceCwd={workspaceCwd}
            value={draft.auditor}
            allowClear
            size="sm"
            placeholder={copy.stewardConfigModelPlaceholder}
            ariaLabel={copy.stewardConfigAuditorLabel}
            onChange={(model) => {
              setDraft({ ...draft, auditor: model });
              setNotice(null);
            }}
          />
        </div>
      </div>

      {hasSameAuditorWarning && (
        <div
          role="alert"
          data-steward-same-auditor-warning=""
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{copy.stewardConfigSameAuditorWarning}</span>
        </div>
      )}

      {!hasSameAuditorWarning && hasBothDefaultHint && (
        <div
          role="status"
          data-steward-both-default-hint=""
          className="flex items-start gap-2 rounded-lg border border-info/35 bg-info/10 px-3 py-2 text-xs text-info-foreground"
        >
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>{copy.stewardConfigBothDefaultHint}</span>
        </div>
      )}

      <div className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs font-semibold text-muted-foreground">
            {copy.stewardConfigPoolTitle}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-steward-add-reviewer=""
            disabled={draft.reviewers.length >= STEWARD_REVIEWER_MAX}
            onClick={handleAddReviewer}
          >
            <Plus className="size-3" />
            {draft.reviewers.length >= STEWARD_REVIEWER_MAX
              ? copy.stewardConfigMaxReviewers
              : copy.stewardConfigAddReviewer.replace("{next}", String(draft.reviewers.length + 1))}
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {draft.reviewers.map((seat, idx) => {
            const letter = String.fromCharCode(65 + idx);
            return (
              <div
                key={seat.id}
                data-steward-reviewer-slot={seat.id}
                className="flex items-center gap-2 rounded-lg border border-border bg-card p-2"
              >
                <span className="shrink-0 text-xs font-semibold text-foreground">
                  {copy.stewardRosterRoleReviewer.replace("{letter}", letter)}
                </span>
                <div className="min-w-0 flex-1">
                  <SeatModelPicker
                    environmentId={environmentId}
                    projectId={projectId}
                    workspaceCwd={workspaceCwd}
                    value={seat.model}
                    allowClear
                    size="xs"
                    placeholder={copy.stewardConfigModelPlaceholder}
                    ariaLabel={copy.stewardRosterRoleReviewer.replace("{letter}", letter)}
                    onChange={(nextModel) => {
                      const nextReviewers = draft.reviewers.map((item, i) =>
                        i === idx
                          ? { id: item.id, ...(nextModel ? { model: nextModel } : {}) }
                          : item,
                      );
                      setDraft({ ...draft, reviewers: nextReviewers });
                      setNotice(null);
                    }}
                  />
                </div>
                {draft.reviewers.length > STEWARD_REVIEWER_MIN && (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={copy.stewardConfigRemoveReviewer}
                    data-steward-remove-reviewer={seat.id}
                    onClick={() => handleRemoveReviewer(idx)}
                  >
                    <X className="size-3" />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs">
          {notice !== null && (
            <span
              className={
                notice.kind === "saved"
                  ? "inline-flex items-center gap-1 text-success-foreground"
                  : notice.kind === "conflict"
                    ? "text-warning-foreground"
                    : "text-destructive"
              }
            >
              {notice.kind === "saved" && <Check className="size-3.5" />}
              {notice.text}
            </span>
          )}
        </div>
        {storeClient !== undefined && (
          <Button
            type="button"
            size="xs"
            variant="default"
            data-steward-save-team-config=""
            disabled={saving || !validation.ok}
            onClick={() => void handleSave()}
          >
            {saving ? copy.stewardConfigSavingBtn : copy.stewardConfigSaveBtn}
          </Button>
        )}
      </div>
    </div>
  );
}
