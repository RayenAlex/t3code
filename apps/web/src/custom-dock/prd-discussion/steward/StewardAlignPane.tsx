import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { VcsRef } from "@t3tools/contracts/git";
import { useLocale } from "gt-react";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  GitBranch,
  MessageSquarePlus,
  Paperclip,
  X,
} from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Checkbox } from "../../../components/ui/checkbox";
import { Input } from "../../../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import { cn, randomUUID } from "../../../lib/utils";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../../providerInstances";
import { useVisibleThreadShells } from "../../../state/entities";
import { useEnvironmentProviders } from "../../../state/environments";
import { gitEnvironment } from "../../../state/git";
import { useEnvironmentQuery } from "../../../state/query";
import {
  EMPTY_SERVER_PROVIDERS,
  primaryServerSettingsAtom,
  serverEnvironment,
} from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vcsEnvironment } from "../../../state/vcs";
import { useDockCopy } from "../../host/panelContext";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { ModelSpec } from "../schemas";
import { WorkflowInstallerCard } from "../views/WorkflowInstallerCard";
import { CHIEF_STEWARD_BUNDLE } from "../workflow/bundledWorkflow";
import type { StewardFailureDiagnostic } from "./stewardDiagnostics";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import {
  CHIEF_STEWARD_LATEST_VERSION,
  CHIEF_STEWARD_WORKFLOW_NAME,
  type StewardAlignQuestionData,
  type StewardAlignViewPayload,
  type StewardAttachedFile,
  type StewardAttachedThread,
  type StewardPrototypePolicy,
  type StewardRequestedTier,
  type StewardRunPhase,
  type StewardScopeSignals,
  type StewardTeamConfig,
  type StewardTier,
} from "./stewardSchemas";
import {
  formatModelShortLabel,
  getActiveSeatCountForTier,
  normalizeModelIdentity,
  toModelKey,
} from "./stewardSteps";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardProjectOption {
  readonly id: ProjectId;
  readonly name: string;
  readonly workspaceRoot: string;
}

export interface StewardAlignPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly stewardInstalled: boolean;
  readonly stewardInstalledVersion: number | null;
  readonly stewardCurrentInstalled: boolean;
  readonly stewardNeedsUpgrade: boolean;
  readonly projects: ReadonlyArray<StewardProjectOption>;
  readonly selectedProjectRoot: string;
  readonly onSelectProjectRoot: (root: string) => void;
  readonly selectedTier?: StewardRequestedTier | undefined;
  readonly onSelectTier?: ((tier: StewardRequestedTier) => void) | undefined;
  readonly selectedPrototypePolicy?: StewardPrototypePolicy | undefined;
  readonly onSelectPrototypePolicy?: ((policy: StewardPrototypePolicy) => void) | undefined;
  readonly teamConfig: StewardTeamConfig;
  readonly onOpenTeamConfig: () => void;
  readonly composingNew: boolean;
  readonly alignView: StewardAlignViewPayload | null;
  readonly runPhase?: StewardRunPhase | undefined;
  readonly activeGate: StewardActiveGate | null;
  readonly latestFailure?: StewardFailureDiagnostic | null | undefined;
  readonly onStartedRun: (runId: string) => void;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

const TIER_RANK: Readonly<Record<StewardTier, number>> = {
  small: 0,
  medium: 1,
  large: 2,
};

const REQUESTED_TIERS: ReadonlyArray<StewardRequestedTier> = ["auto", "small", "medium", "large"];
const CONCRETE_TIERS: ReadonlyArray<StewardTier> = ["small", "medium", "large"];
const PROTOTYPE_POLICIES: ReadonlyArray<StewardPrototypePolicy> = ["auto", "required", "skip"];
const MAX_DEFAULT_CANDIDATES = 4;

function normalizeCandidateSpec(spec: ModelSpec): ModelSpec {
  const instanceId = spec.instanceId.trim();
  const model = spec.model.trim();
  const options = spec.options?.filter(
    (entry) =>
      entry.id.trim() !== "" && (typeof entry.value === "boolean" || entry.value.trim() !== ""),
  );
  return {
    instanceId,
    model,
    ...(options !== undefined && options.length > 0 ? { options } : {}),
  };
}

function deriveDefaultHeterogeneousCandidates(
  teamConfig: StewardTeamConfig,
  providerEntries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ModelSpec> {
  const driverByInstance = new Map<string, ProviderDriverKind>(
    providerEntries.map((entry) => [entry.instanceId, entry.driverKind]),
  );
  const coderSpec = teamConfig.coder;
  const coderKey = coderSpec !== undefined ? toModelKey(coderSpec) : null;
  const coderIdentity = coderSpec !== undefined ? normalizeModelIdentity(coderSpec) : null;
  const coderDriver =
    coderSpec !== undefined ? (driverByInstance.get(coderSpec.instanceId) ?? null) : null;

  const gathered: Array<ModelSpec> = [];
  for (const seatModel of [
    teamConfig.auditor,
    ...teamConfig.reviewers.map((seat) => seat.model),
    teamConfig.steward,
  ]) {
    if (
      seatModel !== undefined &&
      seatModel.instanceId.trim() !== "" &&
      seatModel.model.trim() !== ""
    ) {
      gathered.push(normalizeCandidateSpec(seatModel));
    }
  }
  for (const entry of providerEntries) {
    if (!entry.enabled || entry.models.length === 0) continue;
    const preferred = entry.models.find((m) => m.isDefault) ?? entry.models[0];
    if (preferred !== undefined && preferred.slug.trim() !== "") {
      gathered.push({ instanceId: entry.instanceId, model: preferred.slug });
    }
  }

  const pickHeterogeneous = (requireDistinctDriver: boolean): Array<ModelSpec> => {
    const picked: Array<ModelSpec> = [];
    const seenKeys = new Set<string>();
    const seenIdentities = new Set<string>();
    const seenDrivers = new Set<ProviderDriverKind>();
    for (const spec of gathered) {
      if (picked.length >= MAX_DEFAULT_CANDIDATES) break;
      const key = toModelKey(spec);
      const identity = normalizeModelIdentity(spec);
      const driver = driverByInstance.get(spec.instanceId) ?? null;
      if (coderKey !== null && (key === coderKey || identity === coderIdentity)) continue;
      if (
        requireDistinctDriver &&
        coderDriver !== null &&
        driver !== null &&
        driver === coderDriver
      ) {
        continue;
      }
      if (seenKeys.has(key) || seenIdentities.has(identity)) continue;
      if (requireDistinctDriver && driver !== null && seenDrivers.has(driver)) continue;
      picked.push(spec);
      seenKeys.add(key);
      seenIdentities.add(identity);
      if (driver !== null) seenDrivers.add(driver);
    }
    return picked;
  };

  const crossDriver = pickHeterogeneous(true);
  if (crossDriver.length > 0) return crossDriver;
  return pickHeterogeneous(false);
}

const SCOPE_SIGNAL_LABELS = {
  zh: {
    filesPrefix: "预估",
    filesSuffix: "个文件",
    crossModule: "跨模块",
    auth: "鉴权 / 安全",
    concurrency: "并发 / 状态机",
    billing: "计费 / 迁移",
    contract: "公共契约",
    adjustTierPrompt: "调整本次档位",
  },
  en: {
    filesPrefix: "~",
    filesSuffix: "files",
    crossModule: "cross-module",
    auth: "auth / security",
    concurrency: "concurrency / state machine",
    billing: "billing / migration",
    contract: "public contract",
    adjustTierPrompt: "Adjust tier",
  },
} as const;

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

function prototypePolicyLabel(
  policy: StewardPrototypePolicy,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (policy) {
    case "auto":
      return copy.stewardProtoPolicyAuto;
    case "required":
      return copy.stewardProtoPolicyRequired;
    case "skip":
      return copy.stewardProtoPolicySkip;
  }
}

function requestedTierLabel(
  tier: StewardRequestedTier,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (tier) {
    case "auto":
      return copy.stewardTierAuto;
    case "small":
      return copy.stewardTierSmall;
    case "medium":
      return copy.stewardTierMedium;
    case "large":
      return copy.stewardTierLarge;
  }
}

function sanitizeBranchName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toUpperCase() === "HEAD") return null;
  return trimmed;
}

function resolveGitPanelLogRef(
  branchName: string | null,
  refs: ReadonlyArray<VcsRef>,
): string | null {
  if (!branchName) return null;
  if (/^refs\/(?:heads|remotes)\/[^\0]+$/.test(branchName)) {
    return branchName;
  }
  if (/[\s\0]/.test(branchName)) return null;
  const matched = refs.find((r) => r.name === branchName);
  if (matched?.isRemote) return `refs/remotes/${branchName}`;
  return `refs/heads/${branchName}`;
}

function buildScopeSignalChips(
  signals: StewardScopeSignals,
  isZh: boolean,
): ReadonlyArray<{ readonly key: string; readonly text: string; readonly risky: boolean }> {
  const dict = SCOPE_SIGNAL_LABELS[isZh ? "zh" : "en"];
  const chips: Array<{ readonly key: string; readonly text: string; readonly risky: boolean }> = [
    {
      key: "estimatedFiles",
      text: `${dict.filesPrefix} ${signals.estimatedFiles} ${dict.filesSuffix}`,
      risky: signals.estimatedFiles > 5,
    },
  ];
  if (signals.crossModule) {
    chips.push({ key: "crossModule", text: dict.crossModule, risky: true });
  }
  if (signals.touchesAuthOrSecurity) {
    chips.push({ key: "auth", text: dict.auth, risky: true });
  }
  if (signals.touchesConcurrencyOrStateMachine) {
    chips.push({ key: "concurrency", text: dict.concurrency, risky: true });
  }
  if (signals.touchesBillingOrMigration) {
    chips.push({ key: "billing", text: dict.billing, risky: true });
  }
  if (signals.touchesPublicContract) {
    chips.push({ key: "contract", text: dict.contract, risky: true });
  }
  return chips;
}

function extractFailure(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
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

export function StewardAlignPane({
  environmentId,
  workflowsEnabled,
  stewardInstalled,
  stewardInstalledVersion,
  stewardCurrentInstalled,
  stewardNeedsUpgrade,
  projects,
  selectedProjectRoot,
  onSelectProjectRoot,
  selectedTier,
  onSelectTier,
  selectedPrototypePolicy,
  onSelectPrototypePolicy,
  teamConfig,
  onOpenTeamConfig,
  composingNew,
  alignView,
  runPhase,
  activeGate,
  latestFailure,
  onStartedRun,
  onOpenThread,
}: StewardAlignPaneProps) {
  const copy = useDockCopy();
  const locale = useLocale();
  const isZh = locale.split("-")[0] === "zh";
  const visibleThreads = useVisibleThreadShells(composingNew && environmentId !== null);
  const providersByEnv = useEnvironmentProviders();
  const envSettings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : primaryServerSettingsAtom,
  );
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const startRun = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "chief-steward start",
    reportFailure: false,
  });
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward align answer",
    reportFailure: false,
  });

  const [requirement, setRequirement] = useState("");
  const [internalTier, setInternalTier] = useState<StewardRequestedTier>("auto");
  const [internalPrototypePolicy, setInternalPrototypePolicy] =
    useState<StewardPrototypePolicy>("auto");
  const [fastMode, setFastMode] = useState(false);
  const [customCandidates, setCustomCandidates] = useState<ReadonlyArray<ModelSpec> | null>(null);
  const [draftCandidate, setDraftCandidate] = useState<ModelSpec | undefined>(undefined);
  const [trackedCandidateEnvId, setTrackedCandidateEnvId] = useState<EnvironmentId | null>(
    environmentId,
  );
  const [skipAlignConfirm, setSkipAlignConfirm] = useState(false);
  const [baseBranchOverride, setBaseBranchOverride] = useState<{
    readonly projectRoot: string;
    readonly value: string;
  } | null>(null);
  const [startFromOrigin, setStartFromOrigin] = useState(false);
  const [attachedThreads, setAttachedThreads] = useState<ReadonlyArray<StewardAttachedThread>>([]);
  const [attachedFiles, setAttachedFiles] = useState<ReadonlyArray<StewardAttachedFile>>([]);
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const alignGateKey =
    activeGate?.kind === "align"
      ? `${activeGate.question.runId}:${activeGate.question.name}`
      : "none";
  const [trackedAlignGateKey, setTrackedAlignGateKey] = useState(alignGateKey);
  const [overrideTier, setOverrideTier] = useState<StewardTier | null>(null);
  const [overridePrototypeRequired, setOverridePrototypeRequired] = useState<boolean | null>(null);
  const [confirmDowngrade, setConfirmDowngrade] = useState(false);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseReason, setReviseReason] = useState("");
  const [gateBusy, setGateBusy] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (trackedCandidateEnvId !== environmentId) {
    setTrackedCandidateEnvId(environmentId);
    setCustomCandidates(null);
    setDraftCandidate(undefined);
  }

  if (trackedAlignGateKey !== alignGateKey) {
    setTrackedAlignGateKey(alignGateKey);
    setOverrideTier(null);
    setOverridePrototypeRequired(null);
    setConfirmDowngrade(false);
    setReviseOpen(false);
    setReviseReason("");
    setGateBusy(false);
    setGateError(null);
  }

  const requestedTier = selectedTier ?? internalTier;
  const setRequestedTier = (next: StewardRequestedTier) => {
    setInternalTier(next);
    if (next !== "small") {
      setSkipAlignConfirm(false);
    }
    onSelectTier?.(next);
  };
  const prototypePolicy = selectedPrototypePolicy ?? internalPrototypePolicy;
  const setPrototypePolicy = (next: StewardPrototypePolicy) => {
    setInternalPrototypePolicy(next);
    onSelectPrototypePolicy?.(next);
  };

  const selectedProject =
    projects.find((p) => p.workspaceRoot === selectedProjectRoot) ?? projects[0] ?? null;
  const activeCwd = selectedProject?.workspaceRoot ?? "";
  const providerEntries =
    environmentId !== null
      ? providerInstanceEntriesFor(
          providersByEnv.get(environmentId) ?? EMPTY_SERVER_PROVIDERS,
          envSettings ?? DEFAULT_SERVER_SETTINGS,
          selectedProject?.id ?? null,
        )
      : [];
  const defaultCandidates = deriveDefaultHeterogeneousCandidates(teamConfig, providerEntries);
  const effectiveCandidates = customCandidates ?? defaultCandidates;

  const vcsStatusQuery = useEnvironmentQuery(
    composingNew && environmentId !== null && activeCwd !== ""
      ? vcsEnvironment.status({ environmentId, input: { cwd: activeCwd } })
      : null,
  );
  const vcsRefsQuery = useEnvironmentQuery(
    composingNew && environmentId !== null && activeCwd !== ""
      ? vcsEnvironment.listRefs({ environmentId, input: { cwd: activeCwd, limit: 100 } })
      : null,
  );

  const refsList = vcsRefsQuery.data?.refs ?? [];
  const isGitRepo = vcsRefsQuery.data?.isRepo ?? vcsStatusQuery.data?.isRepo ?? true;
  const checkedOutBranch =
    sanitizeBranchName(vcsStatusQuery.data?.refName) ??
    sanitizeBranchName(refsList.find((r) => r.current)?.name) ??
    sanitizeBranchName(refsList.find((r) => r.isDefault)?.name);

  const hasManualBranchOverride =
    baseBranchOverride !== null && baseBranchOverride.projectRoot === activeCwd;
  const rawBaseBranchInput = hasManualBranchOverride
    ? baseBranchOverride.value
    : (checkedOutBranch ?? "");
  const effectiveBaseRef = sanitizeBranchName(rawBaseBranchInput);

  const panelLogRef = resolveGitPanelLogRef(effectiveBaseRef, refsList);
  const branchLogQuery = useEnvironmentQuery(
    composingNew && environmentId !== null && activeCwd !== "" && isGitRepo && panelLogRef !== null
      ? gitEnvironment.panelLog({
          environmentId,
          input: { cwd: activeCwd, ref: panelLogRef },
        })
      : null,
  );

  const projectThreads = visibleThreads
    .filter(
      (thread) =>
        (environmentId === null || thread.environmentId === environmentId) &&
        (selectedProject === null || thread.projectId === selectedProject.id),
    )
    .slice(0, 12);

  const needsUpgrade = stewardNeedsUpgrade;
  const clientOutdated = stewardInstalled && !stewardCurrentInstalled && !needsUpgrade;
  const canLaunch = stewardInstalled && stewardCurrentInstalled;

  const handleFilesSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length === 0) return;

    const added: Array<StewardAttachedFile> = [];
    for (const file of files.slice(0, 10)) {
      const isImage = file.type.startsWith("image/");
      let summary = `${Math.max(1, Math.round(file.size / 1024))} KB`;
      if (!isImage && file.size <= 32_768) {
        const text = await file.text().catch(() => "");
        if (text.trim() !== "") {
          summary = text.trim().slice(0, 600);
        }
      }
      added.push({
        name: file.name,
        kind: isImage ? "image" : "file",
        summary,
      });
    }

    setAttachedFiles((prev) => {
      const existingNames = new Set(prev.map((f) => f.name));
      return [...prev, ...added.filter((f) => !existingNames.has(f.name))];
    });
    event.target.value = "";
  };

  const handleLaunch = async () => {
    if (
      starting ||
      environmentId === null ||
      !workflowsEnabled ||
      !canLaunch ||
      !canStart ||
      selectedProject === null ||
      requirement.trim() === ""
    ) {
      return;
    }

    setStarting(true);
    setStartError(null);

    const safeBaseRef = sanitizeBranchName(rawBaseBranchInput);
    const serializedCandidates = effectiveCandidates.map(normalizeCandidateSpec);
    const result = await startRun({
      environmentId,
      input: {
        workflow: CHIEF_STEWARD_WORKFLOW_NAME,
        version: CHIEF_STEWARD_LATEST_VERSION,
        idempotencyKey: randomUUID(),
        input: {
          requirement: requirement.trim(),
          project: selectedProject.workspaceRoot,
          requestedTier,
          prototypePolicy,
          fastMode,
          ...(serializedCandidates.length > 0 ? { candidates: serializedCandidates } : {}),
          ...(safeBaseRef !== null ? { baseRef: safeBaseRef } : {}),
          ...(startFromOrigin ? { startFromOrigin: true } : {}),
          ...(requestedTier === "small" && skipAlignConfirm ? { skipAlignConfirm: true } : {}),
          ...(attachedThreads.length > 0 ? { attachedThreads: [...attachedThreads] } : {}),
          ...(attachedFiles.length > 0 ? { attachedFiles: [...attachedFiles] } : {}),
          team: {
            ...(teamConfig.steward ? { steward: teamConfig.steward } : {}),
            ...(teamConfig.coder ? { coder: teamConfig.coder } : {}),
            ...(teamConfig.auditor ? { auditor: teamConfig.auditor } : {}),
            reviewers: teamConfig.reviewers.map((r) => ({
              id: r.id,
              ...(r.model ? { model: r.model } : {}),
            })),
            ...(teamConfig.seatPromptProfiles !== undefined
              ? { seatPromptProfiles: teamConfig.seatPromptProfiles }
              : {}),
            ...(teamConfig.promptInjectScope !== undefined
              ? { promptInjectScope: teamConfig.promptInjectScope }
              : {}),
          },
        },
      },
    });

    setStarting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setStartError(extractFailure(result));
      }
      return;
    }

    setRequirement("");
    setAttachedThreads([]);
    setAttachedFiles([]);
    setDraftCandidate(undefined);
    onStartedRun(result.value.runId);
  };

  if (composingNew) {
    const previewTier: StewardTier = requestedTier === "auto" ? "medium" : requestedTier;
    const activeSeatCount = getActiveSeatCountForTier(teamConfig, previewTier);
    const latestCommit = branchLogQuery.data?.commits[0] ?? null;
    const branchOptions =
      effectiveBaseRef !== null && !refsList.some((r) => r.name === effectiveBaseRef)
        ? [
            {
              name: effectiveBaseRef,
              current: true,
              isDefault: false,
              isRemote: false,
              worktreePath: null,
            } as VcsRef,
            ...refsList,
          ]
        : refsList;

    const showExpandedInstallerBanner = !stewardInstalled || needsUpgrade || clientOutdated;

    return (
      <section data-steward-align-composer="" className="flex flex-col gap-4">
        {environmentId !== null && workflowsEnabled && (
          <div
            data-steward-installer-banner={showExpandedInstallerBanner ? "" : undefined}
            data-steward-installer-compact={showExpandedInstallerBanner ? undefined : ""}
            className={cn(
              "flex flex-col rounded-xl border text-sm",
              showExpandedInstallerBanner
                ? "gap-2.5 border-warning/40 bg-warning/8 p-4"
                : "gap-2 border-border bg-muted/25 px-3.5 py-2.5",
            )}
          >
            {showExpandedInstallerBanner ? (
              <div className="flex flex-wrap items-center gap-2">
                {needsUpgrade && (
                  <Badge size="sm" variant="warning" data-steward-upgrade-badge="">
                    {copy.stewardHeaderBadgeUpgrade}
                  </Badge>
                )}
                {clientOutdated && (
                  <Badge size="sm" variant="warning" data-steward-client-outdated-badge="">
                    {copy.stewardHeaderBadgeClientOutdated}
                  </Badge>
                )}
                <p className="text-foreground">
                  {(!stewardInstalled
                    ? copy.stewardAlignInstallHint
                    : clientOutdated
                      ? copy.stewardAlignClientOutdatedHint
                          .replace(
                            "{installed}",
                            stewardInstalledVersion !== null ? `v${stewardInstalledVersion}` : "",
                          )
                          .replace("{bundled}", `v${CHIEF_STEWARD_LATEST_VERSION}`)
                      : copy.stewardAlignUpgradeHint
                  ).replace("{file}", CHIEF_STEWARD_BUNDLE.filename)}
                </p>
              </div>
            ) : null}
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

        <div className="flex flex-col gap-4 rounded-xl border border-primary/40 bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <h2 className="text-base font-semibold text-foreground">{copy.stewardAlignHeading}</h2>
            <div className="flex flex-wrap items-center gap-2">
              {projects.length > 0 ? (
                <div className="min-w-44">
                  <Select
                    value={selectedProject?.workspaceRoot ?? ""}
                    onValueChange={(value) => {
                      if (value) onSelectProjectRoot(value);
                    }}
                  >
                    <SelectTrigger size="sm" data-steward-project-select="">
                      <SelectValue>
                        {selectedProject
                          ? `${copy.stewardAlignProjectLabel}: ${selectedProject.name}`
                          : copy.stewardAlignProjectFallback}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {projects.map((proj) => (
                        <SelectItem key={proj.id} value={proj.workspaceRoot}>
                          {proj.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : (
                <Badge variant="warning">{copy.stewardAlignNoProject}</Badge>
              )}

              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-align-team-chip=""
                onClick={onOpenTeamConfig}
              >
                {copy.stewardAlignTeamChip.replace("{count}", String(activeSeatCount))}
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-muted-foreground">
              {copy.stewardTierLabel}
            </span>
            <div
              data-steward-tier-selector=""
              className="inline-flex flex-wrap gap-1 rounded-lg border border-border bg-muted/40 p-1"
            >
              {REQUESTED_TIERS.map((tier) => {
                const selected = requestedTier === tier;
                return (
                  <Button
                    key={tier}
                    type="button"
                    size="sm"
                    variant={selected ? "default" : "ghost"}
                    aria-pressed={selected}
                    data-steward-tier-option={tier}
                    disabled={starting}
                    onClick={() => setRequestedTier(tier)}
                  >
                    {requestedTierLabel(tier, copy)}
                  </Button>
                );
              })}
            </div>
          </div>

          {requestedTier === "small" && (
            <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5">
              <label className="flex cursor-pointer items-center gap-2.5 text-sm font-medium text-foreground">
                <Checkbox
                  data-steward-skip-align-checkbox=""
                  checked={skipAlignConfirm}
                  disabled={starting}
                  onCheckedChange={(checked) => setSkipAlignConfirm(Boolean(checked))}
                />
                <span>{copy.stewardSkipAlignLabel}</span>
              </label>
              <p className="pl-6 text-xs text-muted-foreground">{copy.stewardSkipAlignFloorHint}</p>
            </div>
          )}

          <div
            data-steward-prototype-policy-section=""
            className="flex flex-col gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                {copy.stewardProtoPolicyLabel}
              </span>
              <div
                data-steward-prototype-policy-selector=""
                className="inline-flex flex-wrap gap-1 rounded-md border border-border bg-background p-0.5"
              >
                {PROTOTYPE_POLICIES.map((policy) => {
                  const selected = prototypePolicy === policy;
                  return (
                    <Button
                      key={policy}
                      type="button"
                      size="xs"
                      variant={selected ? "default" : "ghost"}
                      aria-pressed={selected}
                      data-steward-prototype-policy-option={policy}
                      disabled={starting}
                      onClick={() => setPrototypePolicy(policy)}
                    >
                      {prototypePolicyLabel(policy, copy)}
                    </Button>
                  );
                })}
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{copy.stewardProtoPolicyHint}</p>
          </div>

          <div
            data-steward-fast-mode-section=""
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5"
          >
            <label className="flex cursor-pointer items-center gap-2.5 text-sm font-medium text-foreground">
              <Switch
                size="sm"
                data-steward-fast-mode-switch=""
                checked={fastMode}
                disabled={starting}
                onCheckedChange={(checked) => setFastMode(Boolean(checked))}
              />
              <span>{copy.stewardFastModeLabel}</span>
            </label>
            <span className="text-xs text-muted-foreground">{copy.stewardFastModeHint}</span>
          </div>

          <div
            data-steward-candidates-section=""
            className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-muted-foreground">
                  {copy.stewardCandidatesLabel}
                </span>
                <Badge
                  size="sm"
                  variant="outline"
                  data-steward-candidates-mode={
                    customCandidates === null ? "auto_heterogeneous" : "custom"
                  }
                >
                  {customCandidates === null
                    ? copy.stewardCandidatesDefaultBadge
                    : copy.stewardCandidatesCustomBadge}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5">
                {customCandidates !== null && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-steward-candidates-reset=""
                    disabled={starting}
                    onClick={() => {
                      setCustomCandidates(null);
                      setDraftCandidate(undefined);
                    }}
                  >
                    {copy.stewardCandidatesResetBtn}
                  </Button>
                )}
                {effectiveCandidates.length > 0 && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-steward-candidates-clear=""
                    disabled={starting}
                    onClick={() => {
                      setCustomCandidates([]);
                      setDraftCandidate(undefined);
                    }}
                  >
                    {copy.stewardCandidatesClearBtn}
                  </Button>
                )}
              </div>
            </div>

            <p className="text-xs text-muted-foreground">{copy.stewardCandidatesHint}</p>

            {effectiveCandidates.length > 0 ? (
              <div data-steward-candidates-list="" className="flex flex-wrap items-center gap-1.5">
                {effectiveCandidates.map((spec) => {
                  const key = toModelKey(spec);
                  const chipAttr = `${spec.instanceId}::${spec.model}`;
                  return (
                    <Badge
                      key={key}
                      size="sm"
                      variant="secondary"
                      data-steward-candidate-chip={chipAttr}
                    >
                      <span>{formatModelShortLabel(spec, spec.model)}</span>
                      <button
                        type="button"
                        aria-label={copy.stewardCandidatesRemoveAria}
                        data-steward-candidate-remove={chipAttr}
                        disabled={starting}
                        onClick={() => {
                          setCustomCandidates(
                            effectiveCandidates.filter((item) => toModelKey(item) !== key),
                          );
                          if (draftCandidate !== undefined && toModelKey(draftCandidate) === key) {
                            setDraftCandidate(undefined);
                          }
                        }}
                        className="ml-1 inline-flex items-center text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    </Badge>
                  );
                })}
              </div>
            ) : (
              <span data-steward-candidates-empty="" className="text-xs text-muted-foreground">
                {copy.stewardCandidatesEmpty}
              </span>
            )}

            <div className="max-w-xs" data-steward-candidates-picker="">
              <SeatModelPicker
                environmentId={environmentId}
                projectId={selectedProject?.id ?? null}
                workspaceCwd={selectedProject?.workspaceRoot ?? null}
                value={draftCandidate}
                allowClear
                size="xs"
                disabled={starting}
                placeholder={copy.stewardCandidatesAddPlaceholder}
                ariaLabel={copy.stewardCandidatesLabel}
                onChange={(picked) => {
                  setDraftCandidate(picked);
                  if (picked === undefined) return;
                  const normalized = normalizeCandidateSpec(picked);
                  const pickedKey = toModelKey(normalized);
                  const nextList = effectiveCandidates.some(
                    (item) => toModelKey(item) === pickedKey,
                  )
                    ? effectiveCandidates.map((item) =>
                        toModelKey(item) === pickedKey ? normalized : item,
                      )
                    : [...effectiveCandidates, normalized];
                  setCustomCandidates(nextList);
                }}
              />
            </div>
          </div>

          {selectedProject !== null && (
            <div
              data-steward-base-branch-section=""
              className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                  <GitBranch className="size-3.5" />
                  <span>{copy.stewardBaseBranchLabel}</span>
                </div>

                {latestCommit !== null && (
                  <span
                    data-steward-base-commit-preview=""
                    className="max-w-md truncate font-mono text-xs text-muted-foreground"
                  >
                    {latestCommit.oid.slice(0, 7)} · {latestCommit.subject}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {isGitRepo && branchOptions.length > 0 ? (
                  <div className="min-w-52 flex-1">
                    <Select
                      value={effectiveBaseRef ?? ""}
                      onValueChange={(value) => {
                        if (typeof value !== "string") return;
                        setBaseBranchOverride({ projectRoot: activeCwd, value });
                      }}
                    >
                      <SelectTrigger size="sm" data-steward-base-branch-select="">
                        <SelectValue>
                          <span className="block truncate font-mono">
                            {effectiveBaseRef ?? copy.stewardBaseBranchPlaceholder}
                          </span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {branchOptions.map((ref) => (
                          <SelectItem key={ref.name} value={ref.name}>
                            <span className="font-mono">{ref.name}</span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : (
                  <div className="min-w-52 flex-1">
                    <Input
                      size="sm"
                      font="mono"
                      data-steward-base-branch-input=""
                      value={rawBaseBranchInput}
                      disabled={starting}
                      placeholder={
                        vcsRefsQuery.isPending
                          ? copy.stewardBaseBranchLoading
                          : copy.stewardBaseBranchPlaceholder
                      }
                      onChange={(event) =>
                        setBaseBranchOverride({
                          projectRoot: activeCwd,
                          value: event.target.value,
                        })
                      }
                    />
                  </div>
                )}

                {isGitRepo && (
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      size="sm"
                      data-steward-start-from-origin=""
                      checked={startFromOrigin}
                      disabled={starting}
                      onCheckedChange={(checked) => setStartFromOrigin(Boolean(checked))}
                    />
                    <span>{copy.stewardBaseBranchOriginToggle}</span>
                  </label>
                )}
              </div>

              {vcsStatusQuery.data?.hasWorkingTreeChanges === true && (
                <div
                  data-steward-dirty-workspace-notice=""
                  className="flex items-start gap-2 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{copy.stewardBaseBranchDirtyNotice}</span>
                </div>
              )}
            </div>
          )}

          <Textarea
            data-steward-align-input=""
            rows={5}
            value={requirement}
            disabled={starting}
            placeholder={copy.stewardAlignPlaceholder}
            onChange={(event) => {
              setRequirement(event.target.value);
              if (startError !== null) setStartError(null);
            }}
          />

          {(attachedThreads.length > 0 || attachedFiles.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {attachedThreads.map((thread) => (
                <Badge key={thread.threadId} size="sm" variant="secondary">
                  <span className="max-w-44 truncate">{thread.title}</span>
                  <button
                    type="button"
                    aria-label={copy.cancel}
                    onClick={() =>
                      setAttachedThreads((prev) =>
                        prev.filter((item) => item.threadId !== thread.threadId),
                      )
                    }
                    className="ml-1 inline-flex items-center text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))}
              {attachedFiles.map((file) => (
                <Badge key={file.name} size="sm" variant="outline">
                  <FileText className="size-3" />
                  <span className="max-w-44 truncate">{file.name}</span>
                  <button
                    type="button"
                    aria-label={copy.cancel}
                    onClick={() =>
                      setAttachedFiles((prev) => prev.filter((item) => item.name !== file.name))
                    }
                    className="ml-1 inline-flex items-center text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          {startError !== null && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
            >
              {startError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Popover open={threadPickerOpen} onOpenChange={setThreadPickerOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-steward-attach-thread=""
                    />
                  }
                >
                  <MessageSquarePlus className="size-3.5" />
                  {copy.stewardAlignAddThread}
                </PopoverTrigger>
                <PopoverPopup align="start" side="top">
                  <div className="flex w-72 flex-col gap-1.5 p-2">
                    <span className="px-1 text-xs font-semibold text-muted-foreground">
                      {copy.stewardAlignAddThreadPickerTitle}
                    </span>
                    {projectThreads.length === 0 ? (
                      <p className="px-1 py-2 text-sm text-muted-foreground">
                        {copy.stewardAlignAddThreadEmpty}
                      </p>
                    ) : (
                      projectThreads.map((thread) => {
                        const already = attachedThreads.some((t) => t.threadId === thread.id);
                        return (
                          <button
                            key={thread.id}
                            type="button"
                            onClick={() => {
                              setAttachedThreads((prev) =>
                                already
                                  ? prev.filter((t) => t.threadId !== thread.id)
                                  : [
                                      ...prev,
                                      {
                                        threadId: thread.id,
                                        environmentId: thread.environmentId,
                                        title: thread.title,
                                      },
                                    ],
                              );
                            }}
                            className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                          >
                            <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                            {already && (
                              <CheckCircle2 className="size-3.5 shrink-0 text-success-foreground" />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </PopoverPopup>
              </Popover>

              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.md,.txt,.json,.ts,.tsx"
                className="hidden"
                onChange={(event) => void handleFilesSelected(event)}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-steward-attach-file=""
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip className="size-3.5" />
                {copy.stewardAlignAddFile}
              </Button>
            </div>

            <Button
              type="button"
              size="default"
              variant="default"
              data-steward-align-submit=""
              disabled={
                starting ||
                environmentId === null ||
                !workflowsEnabled ||
                !canLaunch ||
                !canStart ||
                selectedProject === null ||
                requirement.trim() === ""
              }
              onClick={() => void handleLaunch()}
            >
              {starting ? copy.stewardAlignStarting : copy.stewardAlignSubmit}
            </Button>
          </div>
        </div>
      </section>
    );
  }

  const gateData: StewardAlignQuestionData | null =
    activeGate?.kind === "align" ? activeGate.data : null;
  const displaySummary = alignView?.summary ?? gateData?.summary ?? null;
  const displayGoals = alignView?.goalPoints ?? gateData?.goalPoints ?? [];
  const displayAssumptions = alignView?.assumptions ?? gateData?.assumptions ?? [];
  const displayOutOfScope = alignView?.outOfScope ?? gateData?.outOfScope ?? [];
  const displayPlan = alignView?.plan.rationale ?? gateData?.planRationale ?? "";
  const round = alignView?.round ?? gateData?.round ?? 1;
  const canRevise = gateData !== null && gateData.round < gateData.maxRounds;

  const recommendedTier =
    gateData?.recommendedTier ??
    alignView?.executionPlan?.effectiveTier ??
    alignView?.plan.executionPlan?.effectiveTier ??
    null;
  const floorTier =
    gateData?.floorTier ??
    alignView?.executionPlan?.floorTier ??
    alignView?.plan.executionPlan?.floorTier ??
    null;
  const scopeSignals =
    gateData?.scopeSignals ?? alignView?.scopeSignals ?? alignView?.plan.scopeSignals ?? null;
  const skipAlignOverridden = gateData?.skipAlignOverridden === true;
  const confirmBaseRef =
    alignView?.baseRef ?? gateData?.baseRef ?? alignView?.executionPlan?.baseRef ?? null;

  const chosenTier: StewardTier | null = overrideTier ?? recommendedTier;
  const isTierOverridden =
    overrideTier !== null && (recommendedTier === null || overrideTier !== recommendedTier);
  const isBelowFloor =
    chosenTier !== null && floorTier !== null && TIER_RANK[chosenTier] < TIER_RANK[floorTier];
  const willSkipDesign =
    chosenTier === "small" ||
    (chosenTier === null && alignView?.executionPlan?.designSkipped === true);
  const recommendedPrototypeRequired =
    gateData?.recommendedPrototypeRequired ??
    alignView?.executionPlan?.prototypeRequired ??
    alignView?.plan.executionPlan?.prototypeRequired ??
    false;
  const prototypeScreensHint = gateData?.prototypeScreensHint ?? [];
  const chosenPrototypeRequired = overridePrototypeRequired ?? recommendedPrototypeRequired;
  const isPrototypeOverridden =
    overridePrototypeRequired !== null &&
    overridePrototypeRequired !== recommendedPrototypeRequired;

  const handleAlignDecision = async (choice: "confirm" | "revise" | "cancel") => {
    if (gateBusy || environmentId === null || activeGate?.kind !== "align" || !canAnswer) {
      return;
    }
    if (choice === "revise" && reviseReason.trim() === "") {
      setGateError(copy.stewardAlignRevisePlaceholder);
      return;
    }
    if (choice === "confirm" && isBelowFloor && !confirmDowngrade) {
      return;
    }

    const reasonPayload =
      choice === "revise"
        ? reviseReason.trim()
        : choice === "confirm" && (isTierOverridden || isPrototypeOverridden)
          ? JSON.stringify({
              ...(isTierOverridden && overrideTier !== null ? { overrideTier } : {}),
              ...(isTierOverridden && isBelowFloor ? { confirmDowngrade: true } : {}),
              ...(isPrototypeOverridden
                ? { overridePrototypeRequired: chosenPrototypeRequired }
                : {}),
            })
          : undefined;

    setGateBusy(true);
    setGateError(null);
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
        ...(reasonPayload !== undefined && reasonPayload !== "" ? { reason: reasonPayload } : {}),
      },
    });

    setGateBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setGateError(extractFailure(result));
      }
      return;
    }
    setReviseOpen(false);
    setReviseReason("");
  };

  const signalChips = scopeSignals !== null ? buildScopeSignalChips(scopeSignals, isZh) : [];

  return (
    <section data-steward-align-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          failedStep={latestFailure}
          onOpenThread={onOpenThread}
        />
      )}

      {displaySummary === null ? (
        <div className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground">
          {runPhase === "cancelled"
            ? copy.stewardStoppedBannerDefaultReason
            : copy.stewardAlignInProgress}
        </div>
      ) : (
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-muted-foreground">
              {copy.stewardAlignRestateKicker.replace("{round}", String(round))}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {confirmBaseRef && (
                <Badge size="sm" variant="outline" data-steward-align-base-ref="">
                  <GitBranch className="size-3" />
                  <span className="font-mono">{confirmBaseRef}</span>
                </Badge>
              )}
              {alignView?.confirmed && (
                <Badge variant="success">{copy.stewardBuildStateDone}</Badge>
              )}
            </div>
          </div>

          {skipAlignOverridden && (
            <div
              role="alert"
              data-steward-skip-overridden=""
              className="flex items-start gap-2 rounded-lg border border-warning/45 bg-warning/10 px-3.5 py-2.5 text-sm text-warning-foreground"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                {copy.stewardAlignSkipOverriddenNotice.replace(
                  "{tier}",
                  tierShortLabel(floorTier ?? recommendedTier ?? "medium", copy),
                )}
              </span>
            </div>
          )}

          {(recommendedTier !== null || floorTier !== null) && (
            <div
              data-steward-align-tier-summary=""
              className="flex flex-col gap-2 rounded-lg border border-border bg-background px-3.5 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">
                  {copy.stewardAlignTierRecommend
                    .replace(
                      "{tier}",
                      tierShortLabel(recommendedTier ?? floorTier ?? "medium", copy),
                    )
                    .replace(
                      "{floor}",
                      tierShortLabel(floorTier ?? recommendedTier ?? "small", copy),
                    )}
                </span>

                {activeGate?.kind === "align" && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      {SCOPE_SIGNAL_LABELS[isZh ? "zh" : "en"].adjustTierPrompt}
                    </span>
                    <div className="inline-flex gap-1 rounded-md border border-border bg-muted/40 p-0.5">
                      {CONCRETE_TIERS.map((tier) => {
                        const selected = (chosenTier ?? "medium") === tier;
                        return (
                          <Button
                            key={tier}
                            type="button"
                            size="xs"
                            variant={selected ? "default" : "ghost"}
                            data-steward-align-override-tier={tier}
                            disabled={gateBusy}
                            onClick={() => {
                              setOverrideTier(tier);
                              setConfirmDowngrade(false);
                            }}
                          >
                            {tierShortLabel(tier, copy)}
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {signalChips.length > 0 && (
                <div data-steward-scope-signals="" className="flex flex-wrap gap-1.5">
                  {signalChips.map((chip) => (
                    <Badge key={chip.key} size="sm" variant={chip.risky ? "warning" : "secondary"}>
                      {chip.text}
                    </Badge>
                  ))}
                </div>
              )}

              {scopeSignals?.summary && scopeSignals.summary.trim() !== "" && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {scopeSignals.summary}
                </p>
              )}
            </div>
          )}

          <p className="text-base font-medium leading-relaxed text-foreground">{displaySummary}</p>

          {displayGoals.length > 0 && (
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold text-muted-foreground">
                {copy.stewardAlignGoalPointsLabel}
              </span>
              {displayGoals.map((goal) => (
                <div
                  key={goal}
                  className="flex items-start gap-2.5 rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm text-foreground"
                >
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" />
                  <span>{goal}</span>
                </div>
              ))}
            </div>
          )}

          {displayAssumptions.length > 0 && (
            <div className="text-sm leading-relaxed text-muted-foreground">
              <strong className="text-foreground">{copy.stewardAlignAssumptionsLabel}: </strong>
              {displayAssumptions.join("；")}
            </div>
          )}

          {displayOutOfScope.length > 0 && (
            <div className="text-sm leading-relaxed text-muted-foreground">
              <strong className="text-foreground">{copy.stewardAlignOutOfScopeLabel}: </strong>
              {displayOutOfScope.join("；")}
            </div>
          )}

          {displayPlan !== "" && (
            <div className="rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm leading-relaxed text-muted-foreground">
              <strong className="text-foreground">{copy.stewardAlignStrategyLabel}: </strong>
              {displayPlan}
            </div>
          )}

          {(activeGate?.kind === "align" ||
            alignView?.executionPlan?.prototypeRequired === true) && (
            <div
              data-steward-align-prototype-gate=""
              className="flex flex-col gap-2 rounded-lg border border-info/35 bg-info/6 px-3.5 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-foreground">
                    {copy.stewardAlignProtoGateTitle}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {chosenPrototypeRequired
                      ? copy.stewardAlignProtoGateEnabledHint
                      : copy.stewardAlignProtoGateSkippedHint}
                  </span>
                </div>
                {activeGate?.kind === "align" ? (
                  <div className="inline-flex gap-1 rounded-md border border-border bg-card p-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant={chosenPrototypeRequired ? "default" : "ghost"}
                      data-steward-align-proto-toggle="required"
                      disabled={gateBusy}
                      onClick={() => setOverridePrototypeRequired(true)}
                    >
                      {copy.stewardProtoPolicyRequired}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={!chosenPrototypeRequired ? "default" : "ghost"}
                      data-steward-align-proto-toggle="skip"
                      disabled={gateBusy}
                      onClick={() => setOverridePrototypeRequired(false)}
                    >
                      {copy.stewardProtoPolicySkip}
                    </Button>
                  </div>
                ) : (
                  <Badge size="sm" variant="info">
                    {copy.stewardProtoPolicyRequired}
                  </Badge>
                )}
              </div>

              {chosenPrototypeRequired && prototypeScreensHint.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs text-muted-foreground">
                    {copy.stewardAlignProtoScreensHintLabel}
                  </span>
                  {prototypeScreensHint.map((screenName) => (
                    <Badge key={screenName} size="sm" variant="secondary">
                      {screenName}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeGate?.kind === "align" && (
            <div className="flex flex-col gap-3 border-t border-border pt-3.5">
              {!canAnswer && (
                <div className="text-sm text-warning-foreground">
                  {copy.stewardPermissionDenied}
                </div>
              )}

              {isBelowFloor && chosenTier !== null && (
                <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-warning/45 bg-warning/10 px-3.5 py-2.5 text-sm font-medium text-warning-foreground">
                  <Checkbox
                    data-steward-confirm-downgrade=""
                    checked={confirmDowngrade}
                    disabled={gateBusy}
                    onCheckedChange={(checked) => setConfirmDowngrade(Boolean(checked))}
                  />
                  <span>
                    {copy.stewardAlignOverrideDowngradeLabel.replace(
                      "{tier}",
                      tierShortLabel(chosenTier, copy),
                    )}
                  </span>
                </label>
              )}

              {reviseOpen && canRevise && (
                <Textarea
                  rows={2}
                  value={reviseReason}
                  disabled={gateBusy}
                  placeholder={copy.stewardAlignRevisePlaceholder}
                  onChange={(event) => {
                    setReviseReason(event.target.value);
                    setGateError(null);
                  }}
                />
              )}

              {gateError !== null && <div className="text-sm text-destructive">{gateError}</div>}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!canAnswer || gateBusy}
                  onClick={() => void handleAlignDecision("cancel")}
                >
                  {copy.stewardAlignCancelBtn}
                </Button>

                {canRevise && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!canAnswer || gateBusy}
                    onClick={() => {
                      if (!reviseOpen) {
                        setReviseOpen(true);
                      } else {
                        void handleAlignDecision("revise");
                      }
                    }}
                  >
                    {copy.stewardAlignReviseBtn}
                  </Button>
                )}

                <Button
                  type="button"
                  size="default"
                  variant="default"
                  data-steward-align-confirm=""
                  disabled={!canAnswer || gateBusy || (isBelowFloor && !confirmDowngrade)}
                  onClick={() => void handleAlignDecision("confirm")}
                >
                  {gateBusy
                    ? copy.stewardSubmittingGate
                    : chosenPrototypeRequired
                      ? copy.stewardAlignConfirmStartProtoBtn
                      : willSkipDesign
                        ? copy.stewardAlignConfirmStartBuildBtn
                        : copy.stewardAlignConfirmBtn}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
