import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import {
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { AlertTriangle, BookOpen, Check, Info, Plus, X } from "lucide-react";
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
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../../providerInstances";
import { getProviderModelCapabilities } from "../../../providerModels";
import { useEnvironmentProviders } from "../../../state/environments";
import {
  EMPTY_SERVER_PROVIDERS,
  primaryServerSettingsAtom,
  serverEnvironment,
} from "../../../state/server";
import { useDockCopy } from "../../host/panelContext";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { PrdWorkflowStoreClient } from "../roles/roleLibraryStore";
import type { ModelOptionEntry, ModelSpec } from "../schemas";
import {
  isDomesticModelName,
  isOverthinkingReasoningValue,
  resolveAutoPromptPackId,
  STEWARD_PROMPT_PACK_LIST,
  type StewardPromptPackId,
} from "./promptProfiles";
import type {
  StewardPromptInjectScope,
  StewardPromptProfile,
  StewardTeamConfig,
  StewardTier,
} from "./stewardSchemas";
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
  readonly activeTier?: StewardTier | undefined;
}

const PROMPT_PROFILE_OPTIONS: ReadonlyArray<StewardPromptProfile> = [
  "auto",
  "frontier",
  "domestic-exploratory",
  "domestic-checklist",
  "off",
];

const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
};

interface OverthinkingCalibration {
  readonly descriptorId: string;
  readonly currentValue: string;
  readonly targetValue: string;
  readonly targetLabel: string;
}

function toProviderOptionSelections(
  options: ReadonlyArray<ModelOptionEntry> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (!options || options.length === 0) return undefined;
  const normalized: Array<ProviderOptionSelection> = [];
  for (const entry of options) {
    const id = entry.id.trim();
    if (!id) continue;
    if (typeof entry.value === "boolean") {
      normalized.push({ id, value: entry.value });
    } else if (typeof entry.value === "string" && entry.value.trim().length > 0) {
      normalized.push({ id, value: entry.value.trim() });
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

function resolveCalibratedReasoningChoice(
  choices: ReturnType<typeof selectableProviderOptionChoices>,
): { readonly id: string; readonly label: string } | null {
  const exactHigh =
    choices.find((choice) => choice.id === "high") ??
    choices.find((choice) => choice.id.toLowerCase() === "high");
  if (exactHigh !== undefined) {
    return { id: exactHigh.id, label: exactHigh.label };
  }
  const safeChoices = choices.filter(
    (choice) => !isOverthinkingReasoningValue(choice.id) && choice.id !== DEFAULT_VARIANT_CHOICE_ID,
  );
  if (safeChoices.length === 0) return null;
  const sorted = safeChoices
    .map((choice, idx) => ({
      choice,
      idx,
      rank: EFFORT_RANK[choice.id.toLowerCase()],
    }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
      if (a.rank !== undefined) return 1;
      if (b.rank !== undefined) return -1;
      return a.idx - b.idx;
    });
  const fallbackChoice = sorted.at(-1)?.choice;
  return fallbackChoice ? { id: fallbackChoice.id, label: fallbackChoice.label } : null;
}

function resolveOverthinkingCalibration(
  model: ModelSpec | undefined,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): OverthinkingCalibration | null {
  if (model === undefined || !isDomesticModelName(model.model)) return null;
  const entry = entries.find((candidate) => candidate.instanceId === model.instanceId);
  if (entry === undefined) return null;

  const normalizedOptions = toProviderOptionSelections(model.options);
  const caps = getProviderModelCapabilities(entry.models, model.model, entry.driverKind, false);
  const descriptors = getProviderOptionDescriptors({
    caps,
    selections: normalizedOptions,
  });
  const reasoningDescriptor = descriptors.find(isReasoningSelect);
  if (reasoningDescriptor === undefined) return null;

  const selection: ModelSelection = {
    instanceId: model.instanceId as ProviderInstanceId,
    model: model.model,
    ...(normalizedOptions ? { options: normalizedOptions } : {}),
  };
  const rawValue = getProviderOptionCurrentValue(reasoningDescriptor, selection);
  const currentValue = typeof rawValue === "string" ? rawValue.trim() : undefined;
  if (!isOverthinkingReasoningValue(currentValue)) return null;

  const choices = selectableProviderOptionChoices(reasoningDescriptor);
  const target = resolveCalibratedReasoningChoice(choices);
  if (target === null) return null;

  return {
    descriptorId: reasoningDescriptor.id,
    currentValue: currentValue!,
    targetValue: target.id,
    targetLabel: target.label,
  };
}

function promptPackLabel(
  packId: StewardPromptPackId,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (packId) {
    case "frontier":
      return copy.stewardConfigPromptFrontier;
    case "domestic-exploratory":
      return copy.stewardConfigPromptDomesticExploratory;
    case "domestic-checklist":
      return copy.stewardConfigPromptDomesticChecklist;
  }
}

function promptProfileLabel(
  profile: StewardPromptProfile,
  resolvedAutoPack: StewardPromptPackId,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (profile) {
    case "auto":
      return copy.stewardConfigPromptAuto.replace(
        "{resolved}",
        promptPackLabel(resolvedAutoPack, copy),
      );
    case "frontier":
    case "domestic-exploratory":
    case "domestic-checklist":
      return promptPackLabel(profile, copy);
    case "off":
      return copy.stewardConfigPromptOff;
  }
}

interface SeatConfigRowProps {
  readonly seatId: string;
  readonly label: string;
  readonly slotAttr: "fixed" | "reviewer";
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly model: ModelSpec | undefined;
  readonly onChangeModel: (next: ModelSpec | undefined) => void;
  readonly promptProfile: StewardPromptProfile;
  readonly onChangePromptProfile: (next: StewardPromptProfile) => void;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly copy: ReturnType<typeof useDockCopy>;
  readonly onRemove?: (() => void) | undefined;
}

function SeatConfigRow({
  seatId,
  label,
  slotAttr,
  environmentId,
  projectId,
  workspaceCwd,
  model,
  onChangeModel,
  promptProfile,
  onChangePromptProfile,
  providerEntries,
  copy,
  onRemove,
}: SeatConfigRowProps) {
  const resolvedAutoPack = resolveAutoPromptPackId(model?.model);
  const currentProfileLabel = promptProfileLabel(promptProfile, resolvedAutoPack, copy);
  const calibration = resolveOverthinkingCalibration(model, providerEntries);

  const handleCalibrate = () => {
    if (model === undefined || calibration === null) return;
    const nextOptions: Array<ModelOptionEntry> = [
      ...(model.options ?? []).filter((opt) => opt.id !== calibration.descriptorId),
      { id: calibration.descriptorId, value: calibration.targetValue },
    ];
    onChangeModel({
      ...model,
      options: nextOptions,
    });
  };

  return (
    <div
      data-steward-reviewer-slot={slotAttr === "reviewer" ? seatId : undefined}
      data-steward-seat-slot={slotAttr === "fixed" ? seatId : undefined}
      className="flex flex-col gap-2 rounded-lg border border-border bg-background/70 p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-semibold text-foreground">{label}</span>
        {onRemove !== undefined && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={copy.stewardConfigRemoveReviewer}
            data-steward-remove-reviewer={seatId}
            onClick={onRemove}
          >
            <X className="size-3.5" />
          </Button>
        )}
      </div>

      <SeatModelPicker
        environmentId={environmentId}
        projectId={projectId}
        workspaceCwd={workspaceCwd}
        value={model}
        allowClear
        size="sm"
        className="w-full"
        placeholder={copy.stewardConfigModelPlaceholder}
        ariaLabel={label}
        onChange={onChangeModel}
      />

      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-2xs text-muted-foreground">
          {copy.stewardConfigPromptProfileLabel}
        </span>
        <div className="min-w-0 flex-1">
          <Select
            value={promptProfile}
            onValueChange={(value) => {
              if (
                value === "auto" ||
                value === "frontier" ||
                value === "domestic-exploratory" ||
                value === "domestic-checklist" ||
                value === "off"
              ) {
                onChangePromptProfile(value);
              }
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={`${label} · ${copy.stewardConfigPromptProfileLabel}`}
              data-steward-seat-prompt-profile={seatId}
            >
              <SelectValue>{currentProfileLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {PROMPT_PROFILE_OPTIONS.map((opt) => (
                <SelectItem key={opt} value={opt}>
                  {promptProfileLabel(opt, resolvedAutoPack, copy)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>

      {calibration !== null && (
        <div
          role="alert"
          data-steward-overthinking-warning={seatId}
          className="flex flex-col gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-2xs leading-relaxed text-warning-foreground"
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {copy.stewardConfigOverthinkingWarning.replace("{level}", calibration.currentValue)}
            </span>
          </div>
          <div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-steward-calibrate-high={seatId}
              onClick={handleCalibrate}
            >
              {calibration.targetValue.toLowerCase() === "high"
                ? copy.stewardConfigCalibrateHighBtn
                : `${copy.stewardConfigCalibrateHighBtn} (${calibration.targetValue})`}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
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
  activeTier = "large",
}: StewardTeamConfigPanelProps) {
  const copy = useDockCopy();
  const providersByEnv = useEnvironmentProviders();
  const envSettings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : primaryServerSettingsAtom,
  );
  const providerEntries =
    environmentId !== null
      ? providerInstanceEntriesFor(
          providersByEnv.get(environmentId) ?? EMPTY_SERVER_PROVIDERS,
          envSettings ?? DEFAULT_SERVER_SETTINGS,
          projectId ?? null,
        )
      : [];

  const [trackedSource, setTrackedSource] = useState<string>(() => JSON.stringify(config));
  const [draft, setDraft] = useState<StewardTeamConfig>(config);
  const [saving, setSaving] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [notice, setNotice] = useState<{
    readonly kind: "saved" | "conflict" | "error";
    readonly text: string;
  } | null>(null);

  const incomingKey = JSON.stringify(config);
  if (incomingKey !== trackedSource && !saving) {
    setTrackedSource(incomingKey);
    setDraft(config);
  }

  const validation = validateTeamConfig(draft, activeTier);
  const hasSameAuditorWarning = validation.warnings.includes("auditor_matches_coder");
  const hasBothDefaultHint = validation.warnings.includes("auditor_and_coder_both_default");

  const updateSeatProfile = (seatId: string, profile: StewardPromptProfile) => {
    const nextProfiles: Record<string, StewardPromptProfile> = { ...draft.seatPromptProfiles };
    if (profile === "auto") {
      delete nextProfiles[seatId];
    } else {
      nextProfiles[seatId] = profile;
    }
    const { seatPromptProfiles: _prev, ...rest } = draft;
    setDraft(
      Object.keys(nextProfiles).length > 0 ? { ...rest, seatPromptProfiles: nextProfiles } : rest,
    );
    setNotice(null);
  };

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
    const removedSeat = draft.reviewers[index];
    const nextReviewers = draft.reviewers.filter((_, idx) => idx !== index);
    if (removedSeat && draft.seatPromptProfiles?.[removedSeat.id] !== undefined) {
      const nextProfiles = { ...draft.seatPromptProfiles };
      delete nextProfiles[removedSeat.id];
      const { seatPromptProfiles: _prev, ...rest } = draft;
      setDraft({
        ...rest,
        reviewers: nextReviewers,
        ...(Object.keys(nextProfiles).length > 0 ? { seatPromptProfiles: nextProfiles } : {}),
      });
    } else {
      setDraft({
        ...draft,
        reviewers: nextReviewers,
      });
    }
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

  const currentScope: StewardPromptInjectScope = draft.promptInjectScope ?? "build_audit";
  const currentScopeLabel =
    currentScope === "all"
      ? copy.stewardConfigPromptScopeAll
      : copy.stewardConfigPromptScopeBuildAudit;

  const visibleReviewers =
    activeTier === "small"
      ? []
      : activeTier === "medium"
        ? draft.reviewers.slice(0, 1)
        : draft.reviewers;

  return (
    <div
      data-steward-team-config-panel=""
      data-steward-config-tier={activeTier}
      className="flex flex-col gap-3.5 rounded-xl border border-primary/35 bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm font-semibold text-foreground">
          {copy.stewardConfigHeading}
        </strong>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          {copy.stewardRosterConfigToggleOpen}
        </Button>
      </div>

      <div className="flex flex-col gap-2 rounded-lg border border-border bg-background/70 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-muted-foreground">
            {copy.stewardConfigPromptScopeLabel}
          </span>
          <Button
            type="button"
            size="xs"
            variant={rulesOpen ? "secondary" : "outline"}
            data-steward-toggle-prompt-rules=""
            aria-expanded={rulesOpen}
            onClick={() => setRulesOpen((prev) => !prev)}
          >
            <BookOpen className="size-3" />
            {copy.stewardConfigPromptPreviewBtn}
          </Button>
        </div>

        <Select
          value={currentScope}
          onValueChange={(value) => {
            if (value === "build_audit" || value === "all") {
              setDraft({ ...draft, promptInjectScope: value });
              setNotice(null);
            }
          }}
        >
          <SelectTrigger
            size="xs"
            aria-label={copy.stewardConfigPromptScopeLabel}
            data-steward-prompt-scope=""
          >
            <SelectValue>{currentScopeLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="build_audit">{copy.stewardConfigPromptScopeBuildAudit}</SelectItem>
            <SelectItem value="all">{copy.stewardConfigPromptScopeAll}</SelectItem>
          </SelectPopup>
        </Select>

        {rulesOpen && (
          <div
            data-steward-prompt-rules-preview=""
            className="flex flex-col gap-2.5 border-t border-border/70 pt-2.5"
          >
            <span className="text-xs font-semibold text-foreground">
              {copy.stewardConfigPromptPreviewTitle}
            </span>
            {STEWARD_PROMPT_PACK_LIST.map((pack) => (
              <div
                key={pack.id}
                data-steward-prompt-pack-card={pack.id}
                className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      {promptPackLabel(pack.id, copy)}
                    </span>
                    <Badge size="sm" variant="outline">
                      <span className="font-mono">{pack.filename}</span>
                    </Badge>
                    {pack.experimental && (
                      <Badge size="sm" variant="warning">
                        {copy.stewardConfigPromptExperimentalTag}
                      </Badge>
                    )}
                  </div>
                  <span className="font-mono text-2xs text-muted-foreground">
                    {copy.stewardConfigPromptPreviewChars.replace(
                      "{count}",
                      String(pack.charCount),
                    )}
                  </span>
                </div>
                <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded border border-border/70 bg-muted/40 p-2 font-mono text-2xs leading-relaxed text-muted-foreground select-text">
                  {pack.content}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2.5">
        <SeatConfigRow
          seatId="steward"
          slotAttr="fixed"
          label={copy.stewardConfigStewardLabel}
          environmentId={environmentId}
          projectId={projectId}
          workspaceCwd={workspaceCwd}
          model={draft.steward}
          onChangeModel={(model) => {
            setDraft({ ...draft, steward: model });
            setNotice(null);
          }}
          promptProfile={draft.seatPromptProfiles?.steward ?? "auto"}
          onChangePromptProfile={(profile) => updateSeatProfile("steward", profile)}
          providerEntries={providerEntries}
          copy={copy}
        />

        <SeatConfigRow
          seatId="coder"
          slotAttr="fixed"
          label={copy.stewardConfigCoderLabel}
          environmentId={environmentId}
          projectId={projectId}
          workspaceCwd={workspaceCwd}
          model={draft.coder}
          onChangeModel={(model) => {
            setDraft({ ...draft, coder: model });
            setNotice(null);
          }}
          promptProfile={draft.seatPromptProfiles?.coder ?? "auto"}
          onChangePromptProfile={(profile) => updateSeatProfile("coder", profile)}
          providerEntries={providerEntries}
          copy={copy}
        />

        <SeatConfigRow
          seatId="auditor"
          slotAttr="fixed"
          label={copy.stewardConfigAuditorLabel}
          environmentId={environmentId}
          projectId={projectId}
          workspaceCwd={workspaceCwd}
          model={draft.auditor}
          onChangeModel={(model) => {
            setDraft({ ...draft, auditor: model });
            setNotice(null);
          }}
          promptProfile={draft.seatPromptProfiles?.auditor ?? "auto"}
          onChangePromptProfile={(profile) => updateSeatProfile("auditor", profile)}
          providerEntries={providerEntries}
          copy={copy}
        />
      </div>

      {hasSameAuditorWarning && (
        <div
          role="alert"
          data-steward-same-auditor-warning=""
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs leading-relaxed text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{copy.stewardConfigSameAuditorWarning}</span>
        </div>
      )}

      {!hasSameAuditorWarning && hasBothDefaultHint && (
        <div
          role="status"
          data-steward-both-default-hint=""
          className="flex items-start gap-2 rounded-lg border border-info/35 bg-info/10 px-3 py-2.5 text-xs leading-relaxed text-info-foreground"
        >
          <Info className="mt-0.5 size-4 shrink-0" />
          <span>{copy.stewardConfigBothDefaultHint}</span>
        </div>
      )}

      {activeTier !== "small" && (
        <div
          data-steward-reviewer-pool=""
          className="flex flex-col gap-2.5 rounded-lg border border-border bg-background p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-muted-foreground">
              {copy.stewardConfigPoolTitle}
            </span>
            {activeTier === "large" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-add-reviewer=""
                disabled={draft.reviewers.length >= STEWARD_REVIEWER_MAX}
                onClick={handleAddReviewer}
              >
                <Plus className="size-3.5" />
                {draft.reviewers.length >= STEWARD_REVIEWER_MAX
                  ? copy.stewardConfigMaxReviewers
                  : copy.stewardConfigAddReviewer.replace(
                      "{next}",
                      String(draft.reviewers.length + 1),
                    )}
              </Button>
            )}
          </div>

          <div className="flex flex-col gap-2">
            {visibleReviewers.map((seat, idx) => {
              const letter = String.fromCharCode(65 + idx);
              return (
                <SeatConfigRow
                  key={seat.id}
                  seatId={seat.id}
                  slotAttr="reviewer"
                  label={copy.stewardRosterRoleReviewer.replace("{letter}", letter)}
                  environmentId={environmentId}
                  projectId={projectId}
                  workspaceCwd={workspaceCwd}
                  model={seat.model}
                  onChangeModel={(nextModel) => {
                    const nextReviewers = draft.reviewers.map((item, i) =>
                      i === idx
                        ? {
                            id: item.id,
                            ...(item.label ? { label: item.label } : {}),
                            ...(nextModel ? { model: nextModel } : {}),
                          }
                        : item,
                    );
                    setDraft({ ...draft, reviewers: nextReviewers });
                    setNotice(null);
                  }}
                  promptProfile={draft.seatPromptProfiles?.[seat.id] ?? "auto"}
                  onChangePromptProfile={(profile) => updateSeatProfile(seat.id, profile)}
                  providerEntries={providerEntries}
                  copy={copy}
                  onRemove={
                    activeTier === "large" && draft.reviewers.length > STEWARD_REVIEWER_MIN
                      ? () => handleRemoveReviewer(idx)
                      : undefined
                  }
                />
              );
            })}
          </div>
        </div>
      )}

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
            size="sm"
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
