import {
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  type ModelPartnerAcceptanceSnapshot,
  type ModelPartnerDelegationPurpose,
  type ModelPartnerFindingItem,
  type ModelPartnerReport,
  type ModelPartnerReportRoleKey,
  type ModelPartnerReportSummaryResult,
  type ModelPartnerReportUsage,
  RECOMMENDED_MODEL_PARTNER_POLICY,
  resolveModelPartnerPlanner,
  type ModelPartnerPreset,
  type ModelPartnerPresetId,
  type ModelPartnerRoleTarget,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  formatModelSlugName,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  isSameModelPartnerTarget,
  isSameModelPartnerTargetWithOptions,
  modelSelectionOptionsToRecord,
  withLegacyUltracodeEffort,
  type ModelPartnerAvailableInstance,
  type ModelPartnerLinkedEnvironment,
} from "@t3tools/shared/model";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  type PendingBackgroundWorkTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export { toThreadModelPartnerBinding } from "@t3tools/contracts/modelPartner";
export { checkModelPartnerAvailability } from "@t3tools/shared/model";
export type {
  ModelPartnerAvailability,
  ModelPartnerAvailableInstance,
  ModelPartnerLinkedEnvironment,
  ModelPartnerMissingRole,
  ModelPartnerRole,
  ModelPartnerUnavailableReason,
  ModelPartnerUnverifiedReason,
  ModelPartnerUnverifiedRole,
} from "@t3tools/shared/model";

const LEAD_LABEL = "Lead";
const LEAD_TARGET: ModelPartnerRoleTarget = { kind: "lead" };
const RESEARCH_ROLE = "research";
const DESIGN_ROLE = "design";
const IMPLEMENTATION_ROLE = "implementation";
const REVIEW_ROLE = "review";
const MODEL_PARTNER_NAME_MAX_LENGTH = 80;

const EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
];

const EFFORT_LABELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** Summarizes explicit model selection options (e.g. effort or fast mode) for compact labels. */
export function formatModelSelectionOptionSummary(
  selection: ModelSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> = [],
): string | null {
  const rawOptions = selection.options;
  if (!rawOptions || rawOptions.length === 0) return null;
  const options = withLegacyUltracodeEffort(descriptors, rawOptions);
  const normalized: ModelSelection = options ? { ...selection, options } : selection;
  const parts: Array<string> = [];
  const effortIds = [
    ...descriptors.flatMap((descriptor) =>
      descriptor.type === "select" && descriptor.role === "reasoning" ? [descriptor.id] : [],
    ),
    ...EFFORT_OPTION_IDS,
  ];
  for (const id of effortIds) {
    const value = getModelSelectionStringOptionValue(normalized, id);
    if (!value || value === DEFAULT_VARIANT_CHOICE_ID) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === id);
    const label =
      descriptor?.type === "select"
        ? (descriptor.options.find((option) => option.id === value)?.label ??
          EFFORT_LABELS[value.toLowerCase()] ??
          value)
        : (EFFORT_LABELS[value.toLowerCase()] ?? value);
    parts.push(label);
    break;
  }
  const serviceTier = getModelSelectionStringOptionValue(normalized, "serviceTier");
  const fastMode = getModelSelectionBooleanOptionValue(normalized, "fastMode");
  if (serviceTier === "fast" || serviceTier === "priority" || fastMode === true) {
    const tierDescriptor = descriptors.find(
      (candidate) => candidate.id === "serviceTier" && candidate.type === "select",
    );
    const fastLabel =
      tierDescriptor?.type === "select" && serviceTier !== undefined
        ? (tierDescriptor.options.find((option) => option.id === serviceTier)?.label ?? "Fast")
        : "Fast";
    parts.push(fastLabel);
  }
  if (getModelSelectionBooleanOptionValue(normalized, "ultracode") === true) {
    parts.push("Ultracode");
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function resolveModelPartnerTargetLabel(
  target: ModelPartnerRoleTarget,
  resolveModelLabel: (
    selection: ModelSelection,
    environmentId?: EnvironmentId | undefined,
  ) => string,
  leadLabel: string,
): string {
  return target.kind === "lead"
    ? leadLabel
    : resolveModelLabel(target.selection, target.environmentId);
}

/** `implementer → reviewer`, optionally prefixed by a separate planner as `planner · implementer → reviewer`. */
export function formatModelPartnerCompactLabel(
  partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer" | "name">,
  resolveModelLabel: (
    selection: ModelSelection,
    environmentId?: EnvironmentId | undefined,
  ) => string,
  leadLabel: string = LEAD_LABEL,
): string {
  const planner = resolveModelPartnerPlanner(partner);
  const implementer = resolveModelPartnerTargetLabel(
    partner.implementer,
    resolveModelLabel,
    leadLabel,
  );
  const reviewer =
    partner.reviewer === null
      ? null
      : resolveModelPartnerTargetLabel(partner.reviewer, resolveModelLabel, leadLabel);
  const execution =
    reviewer === null || reviewer === implementer
      ? implementer || partner.name
      : `${implementer} → ${reviewer}`;
  if (planner.kind !== "model") return execution;
  const plannerLabel = resolveModelPartnerTargetLabel(planner, resolveModelLabel, leadLabel);
  if (!plannerLabel) return execution;
  return execution ? `${plannerLabel} · ${execution}` : plannerLabel;
}

/** The default preset first, then the rest by last use, newest first; never-used presets follow by name. */
export function sortModelPartnerPresetsByMru(
  presets: ReadonlyArray<ModelPartnerPreset>,
  defaultPresetId: ModelPartnerPresetId | null,
): ReadonlyArray<ModelPartnerPreset> {
  const lastUsedMs = (preset: ModelPartnerPreset): number => {
    if (preset.lastUsedAt === undefined) return Number.NEGATIVE_INFINITY;
    const parsed = Date.parse(preset.lastUsedAt);
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  return presets
    .map((preset, index) => ({ preset, index }))
    .sort((left, right) => {
      const leftDefault = left.preset.id === defaultPresetId;
      const rightDefault = right.preset.id === defaultPresetId;
      if (leftDefault !== rightDefault) return leftDefault ? -1 : 1;
      const leftMs = lastUsedMs(left.preset);
      const rightMs = lastUsedMs(right.preset);
      if (leftMs !== rightMs) return rightMs - leftMs;
      return left.preset.name.localeCompare(right.preset.name) || left.index - right.index;
    })
    .map((entry) => entry.preset);
}

export type ModelPartnerStepStatus = "done" | "running" | "warn" | "idle";

export interface ModelPartnerTurnStep {
  readonly id: "plan" | "implement" | "review" | "fix" | "lead_fix";
  readonly status: ModelPartnerStepStatus;
  readonly roleTarget: ModelPartnerRoleTarget | null;
  readonly subagentThreadId?: ThreadId;
  /** The linked environment the subagent ran in; absent when it ran in this one. */
  readonly subagentEnvironmentId?: EnvironmentId;
}

export interface ModelPartnerTurnProgress {
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  /** The turn changed code and ended without its independent model reviewer running, so the UI warns. */
  readonly needsManualReviewFallback: boolean;
  /** The turn changed code and ended without a review subagent, so the UI can offer to request one. */
  readonly canRequestManualReview: boolean;
  /** How many times the partner's reviewer reviewed this turn; absent for a thread without a partner. */
  readonly reviewCount?: number;
  /** How many delegated fix tasks the implementer ran this turn (distinct from server repair-wave budget); absent for a thread without a partner. */
  readonly fixCount?: number;
}

/**
 * One subagent of the turn, as the partner progress reads it. `role` is the role it was delegated
 * with, and `environmentId` is set when it ran in a linked environment.
 */
export interface PartnerTurnSubagent {
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId | undefined;
  readonly role?: string | null | undefined;
  readonly status: string;
  readonly modelSelection?: ModelSelection | null | undefined;
  readonly title?: string | null | undefined;
  /** What the server started the task for, once a partner asked for it; a task the lead asked for itself has none. */
  readonly partnerPurpose?: ModelPartnerDelegationPurpose | undefined;
  /** Acceptance snapshot stamped on a partner review task by the server. */
  readonly partnerAcceptance?: ModelPartnerAcceptanceSnapshot | undefined;
}

const NO_PARTNER_PROGRESS: ModelPartnerTurnProgress = {
  steps: [],
  needsManualReviewFallback: false,
  canRequestManualReview: false,
};

/** An implement step the lead opened for a model whose own subagent has not started yet: the lead is still at work, not that model. */
export function isUnstartedModelImplement(step: ModelPartnerTurnStep): boolean {
  return (
    step.id === "implement" &&
    step.status === "running" &&
    step.roleTarget !== null &&
    step.roleTarget.kind === "model" &&
    step.subagentThreadId === undefined
  );
}

/**
 * The one step the partner reads as at work. The implement step runs for the whole turn of a lead
 * that implements itself, so a review or a fix at work beside it says more; it is read only when
 * nothing else runs, and then as the lead's own work while no subagent has taken it.
 */
export function selectModelPartnerRunningStep(
  steps: ReadonlyArray<ModelPartnerTurnStep>,
): ModelPartnerTurnStep | null {
  return (
    steps.find((step) => step.status === "running" && step.id !== "implement") ??
    steps.find((step) => step.status === "running") ??
    null
  );
}

const isCompletedStatus = (status: string): boolean => status === "completed";

const isActiveStatus = (status: string): boolean =>
  status === "pending" ||
  status === "queued" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting";

/** The latest subagent decides: a completed one is done, a live one is running, any other end is a warning. */
function subagentStepStatus(
  subagents: ReadonlyArray<PartnerTurnSubagent>,
  whenMissing: ModelPartnerStepStatus,
): ModelPartnerStepStatus {
  const latest = subagents.at(-1);
  if (latest === undefined) return whenMissing;
  if (isCompletedStatus(latest.status)) return "done";
  return isActiveStatus(latest.status) ? "running" : "warn";
}

function withSubagent(
  step: ModelPartnerTurnStep,
  subagent: PartnerTurnSubagent | undefined,
): ModelPartnerTurnStep {
  if (subagent === undefined) return step;
  const { threadId, environmentId } = subagent;
  return {
    ...step,
    subagentThreadId: threadId,
    ...(environmentId === undefined ? {} : { subagentEnvironmentId: environmentId }),
  };
}

/** The model target a subagent ran as, or null when it was recorded without its model. */
function subagentTarget(
  subagent: Pick<PartnerTurnSubagent, "modelSelection" | "environmentId">,
): ModelPartnerRoleTarget | null {
  const { modelSelection } = subagent;
  if (modelSelection == null) return null;
  return {
    kind: "model",
    selection: modelSelection,
    ...(subagent.environmentId === undefined ? {} : { environmentId: subagent.environmentId }),
  };
}

/** A review as the server started it for the partner, or as the role of a task says. */
const isReviewTask = (task: {
  readonly role?: string | null | undefined;
  readonly partnerPurpose?: ModelPartnerDelegationPurpose | undefined;
}): boolean =>
  task.partnerPurpose === "review" ||
  (task.partnerPurpose === undefined && task.role === REVIEW_ROLE);

/**
 * The partner steps of one turn from its subagents, in the order they ran. A task carries the
 * server's purpose when it started it for the partner; one it did not is read from its role as
 * before, where only the implementer's own model counts. Only the partner's own reviewer's review
 * counts, and a lead that fixed the findings itself shows in place of an implementer fix round.
 */
export type PartnerTurnActivity = { readonly threadId: ThreadId } | { readonly fileChange: true };

/**
 * Work the turn left behind that is still at work, beyond the subagents `partnerTurnSubagentsOf`
 * lists: a subagent, a background task, or a command or monitor the agent said it resumes on. A
 * pull request watch waits on other people, so it never keeps the turn open. A task is another
 * turn's when its `runId` says so; one without a `runId` is read as this turn's, not ignored.
 */
export function partnerTurnHasPendingBackgroundWork(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "taskId" | "kind" | "awaited" | "runId">>,
  turnRunIds: ReadonlySet<RunId>,
): boolean {
  return tasks.some(
    (task) =>
      !isPullRequestWatchTask(task) &&
      (task.runId === undefined || turnRunIds.has(task.runId)) &&
      backgroundWorkHoldsCompletion([task]),
  );
}

/**
 * Whether the partner's turn is still at work, so it is not over yet: its run is open, a subagent
 * it delegated is still at work, or work it left behind holds it.
 */
export function isPartnerTurnActive(input: {
  readonly isTurnRunning: boolean;
  readonly subagents: ReadonlyArray<Pick<PartnerTurnSubagent, "status">>;
  readonly hasPendingBackgroundWork?: boolean | undefined;
}): boolean {
  return (
    input.isTurnRunning ||
    input.hasPendingBackgroundWork === true ||
    input.subagents.some((subagent) => isActiveStatus(subagent.status))
  );
}

export function deriveTurnPartnerProgress(input: {
  readonly activePartner: ThreadModelPartnerBinding | null;
  readonly subagents: ReadonlyArray<PartnerTurnSubagent>;
  readonly hasCodeChanges: boolean;
  readonly isTurnRunning: boolean;
  /** Whether work the turn left behind is at work, as `partnerTurnHasPendingBackgroundWork` reads it. */
  readonly hasPendingBackgroundWork?: boolean | undefined;
  /** The thread's own model, which tells a `lead` reviewer apart from another model. */
  readonly leadSelection?: ModelSelection | null | undefined;
  /** The turn's review and edit rows in order; an edit only counts after the partner's own review. */
  readonly turnActivity?: ReadonlyArray<PartnerTurnActivity> | undefined;
}): ModelPartnerTurnProgress {
  const partner = input.activePartner;
  if (partner === null) return NO_PARTNER_PROGRESS;
  const subagents = input.subagents;
  // The owed review waits for the whole turn; each step shows its own work, by the run alone.
  const isTurnActive = isPartnerTurnActive({
    isTurnRunning: input.isTurnRunning,
    subagents,
    hasPendingBackgroundWork: input.hasPendingBackgroundWork,
  });
  const planner = resolveModelPartnerPlanner(partner);
  const reviewer = partner.reviewer;
  const implementer = partner.implementer;
  const leadSelection = input.leadSelection ?? null;
  const isPartnersTarget = (
    expected: ModelPartnerRoleTarget,
    subagent: PartnerTurnSubagent,
    allowMissingModelSelection: boolean,
  ): boolean => {
    const expectedEnvironmentId = expected.kind === "model" ? expected.environmentId : undefined;
    if (subagent.environmentId !== expectedEnvironmentId) return false;
    if (subagent.modelSelection == null) {
      return allowMissingModelSelection;
    }
    if (expected.kind === "lead" && input.leadSelection == null) {
      return true;
    }
    const ran = subagentTarget(subagent);
    return ran !== null && isSameModelPartnerTarget(expected, ran, leadSelection);
  };
  const isPartnersReview = (subagent: PartnerTurnSubagent): boolean =>
    reviewer === null ? true : isPartnersTarget(reviewer, subagent, true);
  // Independent planner matching requires a verifiable model selection so unidentified tasks cannot spoof it.
  const isPartnersPlan = (subagent: PartnerTurnSubagent): boolean =>
    planner.kind === "model" && isPartnersTarget(planner, subagent, false);
  // A planner on the lead's own model and options plans inside the lead's turn by default, so
  // research the lead farmed out on that model is not a plan step of the partner's own.
  const plannerIsLead =
    planner.kind === "model" &&
    leadSelection !== null &&
    isSameModelPartnerTargetWithOptions(planner, LEAD_TARGET, leadSelection);
  const ranAsLead = (subagent: PartnerTurnSubagent): boolean => {
    const ran = subagentTarget(subagent);
    return ran !== null && isSameModelPartnerTargetWithOptions(ran, LEAD_TARGET, leadSelection);
  };
  const isReview = (subagent: PartnerTurnSubagent): boolean =>
    isReviewTask(subagent) && (subagent.partnerPurpose === "review" || isPartnersReview(subagent));
  const isImplementation = (subagent: PartnerTurnSubagent) => subagent.role === IMPLEMENTATION_ROLE;
  const isPlan = (subagent: PartnerTurnSubagent) =>
    subagent.partnerPurpose === "plan"
      ? !ranAsLead(subagent)
      : subagent.partnerPurpose === undefined &&
        !plannerIsLead &&
        (subagent.role === RESEARCH_ROLE || subagent.role === DESIGN_ROLE) &&
        isPartnersPlan(subagent);
  const plans = subagents.filter(isPlan);
  const reviews = subagents.filter(isReview);
  const firstReviewIndex = subagents.findIndex(isReview);
  const implementations: Array<PartnerTurnSubagent> = [];
  const fixes: Array<PartnerTurnSubagent> = [];
  subagents.forEach((subagent, index) => {
    if (subagent.partnerPurpose === "implement") {
      implementations.push(subagent);
      return;
    }
    if (subagent.partnerPurpose === "implementer_fix") {
      fixes.push(subagent);
      return;
    }
    if (
      subagent.partnerPurpose !== undefined ||
      !isImplementation(subagent) ||
      !isPartnersTarget(implementer, subagent, true)
    ) {
      return;
    }
    (firstReviewIndex === -1 || index < firstReviewIndex ? implementations : fixes).push(subagent);
  });
  const reviewRan = reviews.some(
    (subagent) => isCompletedStatus(subagent.status) || isActiveStatus(subagent.status),
  );
  const partnerReviewThreads = new Set(subagents.filter(isReview).map((task) => task.threadId));
  let afterPartnerReview = false;
  let hasLeadFileChangesAfterReview = false;
  for (const entry of input.turnActivity ?? []) {
    if ("fileChange" in entry) {
      if (afterPartnerReview) hasLeadFileChangesAfterReview = true;
    } else if (partnerReviewThreads.has(entry.threadId)) {
      afterPartnerReview = true;
    }
  }
  const canRequestManualReview =
    !isTurnActive && partner.reviewer !== null && input.hasCodeChanges && !reviewRan;
  const needsManualReviewFallback = canRequestManualReview && partner.reviewer?.kind === "model";

  const steps: Array<ModelPartnerTurnStep> = [];
  let planRunning = false;
  if (planner.kind === "model" && plans.length > 0) {
    const planStatus = subagentStepStatus(plans, "idle");
    planRunning = planStatus === "running";
    steps.push(
      withSubagent(
        {
          id: "plan",
          status: planStatus,
          roleTarget: planner,
        },
        plans.at(-1),
      ),
    );
  }
  steps.push(
    implementer.kind === "lead"
      ? {
          id: "implement",
          status: input.isTurnRunning ? "running" : "done",
          roleTarget: implementer,
        }
      : withSubagent(
          {
            id: "implement",
            status: subagentStepStatus(
              implementations,
              input.isTurnRunning && !planRunning ? "running" : "idle",
            ),
            roleTarget: implementer,
          },
          implementations.at(-1),
        ),
  );
  if (reviewer !== null) {
    const reviewed = subagentStepStatus(reviews, "idle");
    steps.push(
      withSubagent(
        {
          id: "review",
          status:
            reviewed === "idle" && needsManualReviewFallback && partner.reviewTrigger !== "manual"
              ? "warn"
              : reviewed,
          roleTarget: reviewer,
        },
        reviews.at(-1),
      ),
    );
    // One of the two closes the review: the implementer was sent back, or the lead fixed it itself.
    if (reviewRan && fixes.length === 0 && hasLeadFileChangesAfterReview) {
      steps.push({
        id: "lead_fix",
        status: input.isTurnRunning ? "running" : "done",
        roleTarget: LEAD_TARGET,
      });
    } else if (partner.maxFixRounds > 0 || fixes.length > 0) {
      steps.push(
        withSubagent(
          { id: "fix", status: subagentStepStatus(fixes, "idle"), roleTarget: implementer },
          fixes.at(-1),
        ),
      );
    }
  }
  return {
    steps,
    needsManualReviewFallback,
    canRequestManualReview,
    reviewCount: reviews.length,
    fixCount: fixes.length,
  };
}

const modelSlugLabel = (selection: ModelSelection): string => formatModelSlugName(selection.model);

function draftPresetName(
  implementer: ModelPartnerRoleTarget,
  reviewer: ModelPartnerRoleTarget | null,
  planner?: ModelPartnerRoleTarget,
): string {
  const name = formatModelPartnerCompactLabel(
    {
      ...(planner === undefined ? {} : { planner }),
      implementer,
      reviewer,
      name: LEAD_LABEL,
    },
    modelSlugLabel,
  );
  return Array.from(name).slice(0, MODEL_PARTNER_NAME_MAX_LENGTH).join("");
}

/**
 * The partner a finished turn already ran by hand, for "Save as partner": null unless the thread
 * has no partner and a completed implementation or review subagent used a model other than the
 * lead's, or both roles ran.
 */
export function detectSavablePartnerFromTurn(input: {
  readonly activePartner: ThreadModelPartnerBinding | null;
  readonly subagents: ReadonlyArray<PartnerTurnSubagent>;
  readonly leadSelection: ModelSelection | null;
}): Omit<ModelPartnerPreset, "id" | "lastUsedAt"> | null {
  if (input.activePartner !== null) return null;
  const hasModelSelection = (
    subagent: PartnerTurnSubagent,
  ): subagent is PartnerTurnSubagent & { readonly modelSelection: ModelSelection } =>
    subagent.modelSelection != null;
  const indexedCompleted = input.subagents.flatMap((subagent, index) =>
    isCompletedStatus(subagent.status) && hasModelSelection(subagent) ? [{ subagent, index }] : [],
  );
  const firstExecutionIndex = input.subagents.findIndex(
    (subagent) => subagent.role === IMPLEMENTATION_ROLE || subagent.role === REVIEW_ROLE,
  );
  const plan = indexedCompleted.findLast(
    ({ subagent, index }) =>
      (subagent.role === DESIGN_ROLE || subagent.role === RESEARCH_ROLE) &&
      (firstExecutionIndex === -1 || index < firstExecutionIndex),
  )?.subagent;
  const implementation = indexedCompleted.findLast(
    ({ subagent }) => subagent.role === IMPLEMENTATION_ROLE,
  )?.subagent;
  const review = indexedCompleted.findLast(
    ({ subagent }) => subagent.role === REVIEW_ROLE,
  )?.subagent;
  // A model is the lead's only when it ran in this environment; the same one elsewhere is another target.
  const ownTarget = ({
    modelSelection,
    environmentId,
  }: PartnerTurnSubagent & {
    readonly modelSelection: ModelSelection;
  }): ModelPartnerRoleTarget | null => {
    const target: ModelPartnerRoleTarget = {
      kind: "model",
      selection: modelSelection,
      ...(environmentId === undefined ? {} : { environmentId }),
    };
    return isSameModelPartnerTarget(LEAD_TARGET, target, input.leadSelection) ? null : target;
  };
  const planTarget = plan === undefined ? null : ownTarget(plan);
  const implementationTarget = implementation === undefined ? null : ownTarget(implementation);
  const reviewTarget = review === undefined ? null : ownTarget(review);
  if (
    implementationTarget === null &&
    reviewTarget === null &&
    !(implementation !== undefined && review !== undefined)
  ) {
    return null;
  }
  const implementer: ModelPartnerRoleTarget = implementationTarget ?? LEAD_TARGET;
  const reviewer: ModelPartnerRoleTarget | null =
    review === undefined ? null : (reviewTarget ?? LEAD_TARGET);
  return {
    name: draftPresetName(implementer, reviewer, planTarget ?? undefined),
    ...(planTarget === null ? {} : { planner: planTarget }),
    implementer,
    reviewer,
    reviewTrigger: "on-code-change",
    maxFixRounds: reviewer === null ? 0 : 1,
    policy: RECOMMENDED_MODEL_PARTNER_POLICY,
  };
}

/** The message that asks a solo thread for the review its partner would have run. */
export function buildManualReviewPrompt(partner: ThreadModelPartnerBinding): string {
  const lines = [
    "Review the code changes from this turn as my model partner's reviewer.",
    `Partner: ${partner.name}.`,
  ];
  const reviewer = partner.reviewer;
  if (reviewer?.kind === "model") {
    // The same target the partner's turn context names, so the review reaches that exact model.
    const options = modelSelectionOptionsToRecord(reviewer.selection.options);
    const target = JSON.stringify({
      providerInstanceId: reviewer.selection.instanceId,
      model: reviewer.selection.model,
      ...(options === undefined ? {} : { options }),
      ...(reviewer.environmentId === undefined ? {} : { environmentId: reviewer.environmentId }),
    });
    lines.push(`Review with delegate_task(role="review", target=${target}) when it is available.`);
  }
  if (partner.focusNote !== undefined && partner.focusNote !== "") {
    lines.push(`Focus: ${partner.focusNote}`);
  }
  lines.push(
    "Read the diff before the code. Check correctness, regressions, security, and missing tests.",
    "Rank findings by impact with file and line references. Reproduce architecture, data-integrity and security failures. Treat style and speculative edges as advice. Do not edit files.",
    'End with a verdict: "approve", or the changes needed to approve.',
  );
  return lines.join("\n");
}

export type ModelPartnerSlashCommand =
  | { readonly kind: "open" }
  | { readonly kind: "off" }
  | { readonly kind: "select"; readonly query: string };

const PARTNER_COMMAND_PATTERN = /^\/partner(?:[^\S\n]+([^\n]*))?(?=\n|$)/iu;

/** `/partner` opens the picker, `/partner off` clears the thread's partner, and `/partner <query>` pre-filters it. */
export function parsePartnerSlashCommand(text: string): ModelPartnerSlashCommand | null {
  const match = PARTNER_COMMAND_PATTERN.exec(text.trim());
  if (match === null) return null;
  const query = (match[1] ?? "").trim();
  if (query === "") return { kind: "open" };
  if (query.toLowerCase() === "off") return { kind: "off" };
  return { kind: "select", query };
}

/** The preset `/partner <query>` names: its id or its full name, in any casing. */
export function matchModelPartnerPreset(
  presets: ReadonlyArray<ModelPartnerPreset>,
  query: string,
): ModelPartnerPreset | null {
  const wanted = query.trim().toLowerCase();
  if (wanted === "") return null;
  return (
    presets.find((preset) => preset.id.toLowerCase() === wanted) ??
    presets.find((preset) => preset.name.toLowerCase() === wanted) ??
    null
  );
}

/**
 * What `checkModelPartnerAvailability` reads about an environment: whether each instance is
 * switched on and can run, and the models its picker lists. An instance the picker has listed
 * for is held to that list, an empty one included; one it has not listed yet is not.
 */
export function buildModelPartnerAvailableInstances(
  entries: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly enabled: boolean;
    readonly ready?: boolean | undefined;
    readonly status?: string | undefined;
    /** Its model list is still on its way, so an empty one says nothing yet. */
    readonly modelsPending?: boolean | undefined;
  }>,
  modelsByInstance:
    | ReadonlyMap<ProviderInstanceId, ReadonlyArray<{ readonly slug: string }>>
    | undefined,
): ReadonlyMap<ProviderInstanceId, ModelPartnerAvailableInstance> {
  return new Map(
    entries.map(({ instanceId, modelsPending, ...state }) => {
      const models = modelsByInstance?.get(instanceId);
      return [
        instanceId,
        {
          ...state,
          ...(models === undefined || modelsPending === true
            ? {}
            : { models: models.map((model) => model.slug), modelsKnown: true }),
        },
      ];
    }),
  );
}

/** What this client can say of an environment a partner's role runs in. */
export type PartnerEnvironmentState =
  | "connected"
  | "disconnected"
  | "unknown"
  | {
      readonly status: "connected";
      readonly instances?:
        | ReadonlyMap<ProviderInstanceId, ModelPartnerAvailableInstance>
        | undefined;
    };

/** The environments a partner's model roles run in, each once. */
export function modelPartnerEnvironmentIds(
  partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer">,
): ReadonlyArray<EnvironmentId> {
  const environmentIds = new Set<EnvironmentId>();
  for (const target of [partner.planner, partner.implementer, partner.reviewer]) {
    if (target?.kind === "model" && target.environmentId !== undefined) {
      environmentIds.add(target.environmentId);
    }
  }
  return [...environmentIds];
}

/** Builds the availability map for an environment from its ServerProvider snapshots. */
export function buildModelPartnerInstancesFromProviders(
  providers: ReadonlyArray<
    Pick<
      ServerProvider,
      | "instanceId"
      | "enabled"
      | "installed"
      | "availability"
      | "auth"
      | "status"
      | "modelsPending"
      | "models"
    >
  >,
): ReadonlyMap<ProviderInstanceId, ModelPartnerAvailableInstance> {
  return buildModelPartnerAvailableInstances(
    providers.map((provider) => ({
      instanceId: provider.instanceId,
      enabled: provider.enabled,
      ready:
        provider.installed &&
        provider.availability !== "unavailable" &&
        provider.auth.status !== "unauthenticated",
      status: provider.status,
      modelsPending: provider.modelsPending,
    })),
    new Map(providers.map((provider) => [provider.instanceId, provider.models])),
  );
}

/**
 * The environments a partner's roles run in, as far as this client can vouch for them. It speaks
 * only for environments it has: one it is connected to runs (and checks its loaded catalog when
 * present), one it is not does not. A partner that names one it does not have is left to the server.
 */
export function modelPartnerLinkedEnvironments(
  partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer">,
  environmentState: (environmentId: EnvironmentId) => PartnerEnvironmentState,
): ReadonlyMap<EnvironmentId, ModelPartnerLinkedEnvironment> | undefined {
  const environmentIds = modelPartnerEnvironmentIds(partner);
  if (environmentIds.length === 0) return undefined;
  const linked = new Map<EnvironmentId, ModelPartnerLinkedEnvironment>();
  for (const environmentId of environmentIds) {
    const state = environmentState(environmentId);
    linked.set(
      environmentId,
      state === "connected"
        ? { connected: true }
        : state === "unknown"
          ? { connected: false, deferred: true }
          : state === "disconnected"
            ? { connected: false, reason: "unreachable" }
            : {
                connected: true,
                ...(state.instances === undefined ? {} : { instances: state.instances }),
              },
    );
  }
  return linked;
}

/**
 * The child threads one run delegated to, in the order they were asked for, with the role of
 * each. A task that ran in a linked environment stands in for its thread there.
 */
export function partnerTurnSubagentsOf(
  subagents: ReadonlyArray<
    Pick<
      OrchestrationV2Subagent,
      | "runId"
      | "origin"
      | "childThreadId"
      | "remoteChild"
      | "status"
      | "parked"
      | "role"
      | "partnerPurpose"
      | "partnerAcceptance"
      | "modelSelection"
      | "title"
    >
  >,
  runIds: ReadonlySet<RunId>,
): ReadonlyArray<PartnerTurnSubagent> {
  return subagents.flatMap((subagent) => {
    const remote = subagent.remoteChild;
    const child =
      subagent.childThreadId !== null
        ? { threadId: subagent.childThreadId }
        : remote === undefined
          ? null
          : { threadId: remote.threadId, environmentId: remote.environmentId };
    if (
      child === null ||
      subagent.runId === null ||
      !runIds.has(subagent.runId) ||
      subagent.origin !== "app_owned"
    ) {
      return [];
    }
    return [
      {
        ...child,
        ...(subagent.role === undefined ? {} : { role: subagent.role }),
        status: orchestrationV2SubagentDisplayStatus(subagent),
        ...(subagent.modelSelection === undefined
          ? {}
          : { modelSelection: subagent.modelSelection }),
        ...(subagent.title === null ? {} : { title: subagent.title }),
        ...(subagent.partnerPurpose === undefined
          ? {}
          : { partnerPurpose: subagent.partnerPurpose }),
        ...(subagent.partnerAcceptance === undefined
          ? {}
          : { partnerAcceptance: subagent.partnerAcceptance }),
      },
    ];
  });
}

/**
 * The runs of the latest turn a person started: its first run, and each later run that continues
 * one of it or wakes it for work it delegated. A wake for an older turn's work, a scheduled
 * task's run, or another thread's message is not the person's turn. Null for a thread without
 * such a turn.
 */
export function latestUserTurnRunIds(input: {
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      | "id"
      | "ordinal"
      | "userMessageId"
      | "restartContinuationOfRunId"
      | "manualContinuationOfRunId"
      | "usageLimitContinuationOfRunId"
    >
  >;
  readonly messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      | "id"
      | "role"
      | "createdBy"
      | "senderThreadId"
      | "linkedSender"
      | "scheduledTaskId"
      | "delegatedCompletion"
    >
  >;
}): ReadonlySet<RunId> | null {
  const sentByPerson = new Set(
    input.messages
      .filter(
        (message) =>
          message.role === "user" &&
          message.createdBy === "user" &&
          message.senderThreadId === undefined &&
          message.linkedSender === undefined &&
          message.scheduledTaskId === undefined &&
          message.delegatedCompletion === undefined,
      )
      .map((message) => message.id),
  );
  const scheduled = new Set(
    input.messages
      .filter((message) => message.scheduledTaskId !== undefined)
      .map((message) => message.id),
  );
  const wakeOf = new Map(
    input.messages.flatMap((message) =>
      message.delegatedCompletion === undefined
        ? []
        : [[message.id, message.delegatedCompletion.parentRunId] as const],
    ),
  );
  const continuationOf = (run: (typeof input.runs)[number]): RunId | undefined =>
    run.restartContinuationOfRunId ??
    run.manualContinuationOfRunId ??
    run.usageLimitContinuationOfRunId;
  // The latest run a person's own message started; manual/restart continuations follow an earlier root.
  let root: (typeof input.runs)[number] | undefined;
  let fallbackRoot: (typeof input.runs)[number] | undefined;
  for (const run of input.runs) {
    if (!sentByPerson.has(run.userMessageId)) continue;
    if (fallbackRoot === undefined || run.ordinal > fallbackRoot.ordinal) fallbackRoot = run;
    if (continuationOf(run) === undefined && (root === undefined || run.ordinal > root.ordinal)) {
      root = run;
    }
  }
  root ??= fallbackRoot;
  if (root === undefined) return null;
  const turn = new Set<RunId>([root.id]);
  // Runs come in ordinal order, so a run is reached after the one it follows from.
  for (const run of input.runs) {
    if (run.ordinal <= root.ordinal || scheduled.has(run.userMessageId)) continue;
    const follows = wakeOf.get(run.userMessageId) ?? continuationOf(run);
    if (follows !== undefined && turn.has(follows)) turn.add(run.id);
  }
  return turn;
}

type PartnerTurnItem = {
  readonly type: string;
  readonly runId: RunId | null;
  readonly files?: ReadonlyArray<unknown> | undefined;
  readonly filesTotal?: { readonly count: number } | undefined;
};

/**
 * Whether a turn changed code. Its checkpoint lists what the turn left changed, an implementer it
 * delegated included; an edit the lead made itself shows as its own item.
 */
export function partnerTurnHasCodeChanges(
  turnItems: ReadonlyArray<PartnerTurnItem>,
  runIds: ReadonlySet<RunId>,
): boolean {
  return turnItems.some((item) => {
    if (item.runId === null || !runIds.has(item.runId)) return false;
    if (item.type === "file_change") return true;
    return (
      item.type === "checkpoint" &&
      ((item.files?.length ?? 0) > 0 || (item.filesTotal?.count ?? 0) > 0)
    );
  });
}

/**
 * The turn's review and lead-edit rows in order, as markers for `deriveTurnPartnerProgress`. A
 * remote task's item has no local `childThreadId`, so it falls back to `remoteChild.threadId` as
 * `partnerTurnSubagentsOf` does.
 */
export function partnerTurnActivity(
  turnItems: ReadonlyArray<{
    readonly type: string;
    readonly runId: RunId | null;
    readonly childThreadId?: ThreadId | null | undefined;
    readonly remoteChild?: { readonly threadId: ThreadId } | undefined;
  }>,
  runIds: ReadonlySet<RunId>,
): Array<PartnerTurnActivity> {
  const activity: Array<PartnerTurnActivity> = [];
  for (const item of turnItems) {
    if (item.runId === null || !runIds.has(item.runId)) continue;
    if (item.type === "file_change") {
      activity.push({ fileChange: true });
    } else if (item.type === "subagent") {
      const threadId = item.childThreadId ?? item.remoteChild?.threadId;
      if (threadId !== null && threadId !== undefined) activity.push({ threadId });
    }
  }
  return activity;
}

/** True when the acceptance snapshot flags a redesign after repeated repair waves. */
export function isModelPartnerRedesignRequired(
  acceptance: Pick<ModelPartnerAcceptanceSnapshot, "redesignRequired"> | null | undefined,
): boolean {
  return acceptance?.redesignRequired === true;
}

export function isModelPartnerOpenBlocker(
  finding: Pick<ModelPartnerFindingItem, "severity" | "status">,
): boolean {
  return finding.status === "open" && finding.severity === "blocking";
}

export function effectiveModelPartnerReviewVerdict(
  acceptance?:
    | Pick<ModelPartnerAcceptanceSnapshot, "reviewVerdict" | "calibratedReviewVerdict">
    | null
    | undefined,
): NonNullable<ModelPartnerAcceptanceSnapshot["reviewVerdict"]> | null {
  return acceptance?.calibratedReviewVerdict ?? acceptance?.reviewVerdict ?? null;
}

export function isModelPartnerVerdictCalibrated(
  acceptance:
    | Pick<ModelPartnerAcceptanceSnapshot, "reviewVerdict" | "calibratedReviewVerdict">
    | null
    | undefined,
): boolean {
  return (
    acceptance?.calibratedReviewVerdict !== undefined &&
    acceptance.calibratedReviewVerdict !== acceptance.reviewVerdict
  );
}

export type ModelPartnerFindingCalibrationTag =
  | "downgraded_to_advice"
  | "still_blocking"
  | "escalated_high_cost"
  | null;

export function modelPartnerFindingCalibrationBadge(
  finding: Pick<
    ModelPartnerFindingItem,
    "riskTier" | "calibrationReason" | "severity" | "reportedSeverity"
  >,
): {
  readonly isHighCost: boolean;
  readonly calibrationTag: ModelPartnerFindingCalibrationTag;
} {
  const calibrationTag: ModelPartnerFindingCalibrationTag =
    finding.calibrationReason === "low_cost_advisory" ||
    (finding.severity === "non_blocking" && finding.reportedSeverity === "blocking")
      ? "downgraded_to_advice"
      : finding.calibrationReason === "prior_blocker"
        ? "still_blocking"
        : finding.calibrationReason === "high_cost_repro"
          ? "escalated_high_cost"
          : null;
  return {
    isHighCost: finding.riskTier === "high_cost",
    calibrationTag,
  };
}

/** True when independent review passed with no redesign flag, failing verdict, prototype mismatch, or open blocker. */
export function isModelPartnerAcceptancePassed(
  acceptance:
    | (Pick<
        ModelPartnerAcceptanceSnapshot,
        "independentReviewPassed" | "redesignRequired" | "findings"
      > &
        Partial<
          Pick<
            ModelPartnerAcceptanceSnapshot,
            "reviewVerdict" | "calibratedReviewVerdict" | "prototypeReview" | "items"
          >
        >)
    | null
    | undefined,
): boolean {
  if (acceptance == null) return false;
  if (acceptance.redesignRequired === true) return false;
  if (acceptance.findings.some(isModelPartnerOpenBlocker)) {
    return false;
  }
  if (acceptance.reviewVerdict !== undefined || acceptance.calibratedReviewVerdict !== undefined) {
    if (effectiveModelPartnerReviewVerdict(acceptance) !== "pass") return false;
  }
  const prototype = acceptance.prototypeReview;
  if (
    prototype !== undefined &&
    ((prototype.verdict !== "match" && prototype.verdict !== "minor_diff") ||
      prototype.mismatches.some((mismatch) => mismatch.blocking))
  ) {
    return false;
  }

  return acceptance.independentReviewPassed === true;
}

/** The most recent acceptance snapshot (by updatedAt) stamped on a partner review task, if any. */
export function partnerAcceptanceOfSubagents(
  subagents: ReadonlyArray<Pick<PartnerTurnSubagent, "partnerPurpose" | "partnerAcceptance">>,
): ModelPartnerAcceptanceSnapshot | null {
  let latest: ModelPartnerAcceptanceSnapshot | null = null;
  for (const subagent of subagents) {
    if (subagent.partnerPurpose !== "review" || subagent.partnerAcceptance === undefined) continue;
    // ISO UTC timestamps compare lexically; equal timestamps keep the later task in order.
    if (latest === null || subagent.partnerAcceptance.updatedAt >= latest.updatedAt) {
      latest = subagent.partnerAcceptance;
    }
  }
  return latest;
}

type ReportIntervalMs = { readonly start: number; readonly end: number };

function unionDurationMs(intervals: ReadonlyArray<ReportIntervalMs>): number {
  const sorted = intervals
    .filter((interval) => interval.end > interval.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  let total = 0;
  let merged: ReportIntervalMs | null = null;
  for (const interval of sorted) {
    if (merged === null) {
      merged = { ...interval };
    } else if (interval.start <= merged.end) {
      merged = { start: merged.start, end: Math.max(merged.end, interval.end) };
    } else {
      total += merged.end - merged.start;
      merged = { ...interval };
    }
  }
  return merged === null ? total : total + (merged.end - merged.start);
}

function reportIntervalOf(
  startAt: DateTime.Utc | null,
  endAt: DateTime.Utc | null,
  nowMs: number | undefined,
): ReportIntervalMs | null {
  if (startAt === null) return null;
  const start = DateTime.toEpochMillis(startAt);
  const end =
    endAt !== null
      ? DateTime.toEpochMillis(endAt)
      : nowMs !== undefined && nowMs >= start
        ? nowMs
        : null;
  return end === null || end < start ? null : { start, end };
}

type PartnerSubRole = Exclude<ModelPartnerReportRoleKey, "lead">;

const REPORT_FIRST_SUB_ROLES = ["plan", "implement", "implementer_fix", "review"] as const;

function partnerSubRoleOf(subagent: OrchestrationV2Subagent): PartnerSubRole | null {
  if (subagent.partnerPurpose !== undefined) return subagent.partnerPurpose;
  if (subagent.role === "design" || subagent.role === "research") return "plan";
  if (subagent.role === "review") return "review";
  if (subagent.role === "implementation") return "unstamped";
  return null;
}

function runsOfSubagent(
  subagent: OrchestrationV2Subagent,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> {
  return runs.filter(
    (run) =>
      (subagent.childThreadId !== null && run.threadId === subagent.childThreadId) ||
      (run.delegatedTaskId !== undefined && run.delegatedTaskId === subagent.id) ||
      (subagent.remoteResultRunId !== undefined && run.id === subagent.remoteResultRunId) ||
      (subagent.remoteChild?.runId !== undefined && run.id === subagent.remoteChild.runId),
  );
}

/**
 * Aggregates one turn's partner report. Parallel intervals are merged by union, never summed twice.
 * Token sums only count provider turns linked via an attempt to `runIds`; a field absent everywhere stays null.
 */
export function buildModelPartnerReport(input: {
  readonly runIds: ReadonlyArray<RunId>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly acceptance?: ModelPartnerAcceptanceSnapshot | null;
  readonly nowMs?: number;
}): ModelPartnerReport {
  const ids = new Set(input.runIds);
  const taskRuns = input.runs.filter((run) => ids.has(run.id));
  // `subagent.runId` is the run that delegated the task (same link `partnerTurnSubagentsOf` uses).
  const linkedSubagents = input.subagents.filter(
    (subagent) => subagent.runId !== null && ids.has(subagent.runId),
  );

  const subagentRunIds = new Set<RunId>();
  const fallbackIntervals: Array<ReportIntervalMs> = [];
  const intervalsByRole = new Map<PartnerSubRole, Array<ReportIntervalMs>>();
  const runsByRole = new Map<PartnerSubRole, Set<RunId>>();
  for (const subagent of linkedSubagents) {
    const ownRuns = runsOfSubagent(subagent, input.runs);
    for (const run of ownRuns) subagentRunIds.add(run.id);
    const role = partnerSubRoleOf(subagent);
    if (role === null) continue;
    const intervals = intervalsByRole.get(role) ?? [];
    const roleRunIds = runsByRole.get(role) ?? new Set<RunId>();
    intervalsByRole.set(role, intervals);
    runsByRole.set(role, roleRunIds);
    for (const run of ownRuns) {
      if (roleRunIds.has(run.id)) continue;
      roleRunIds.add(run.id);
      const interval = reportIntervalOf(run.startedAt, run.completedAt, input.nowMs);
      if (interval !== null) intervals.push(interval);
    }
    // Fall back to the task's own timestamps only when none of its runs are in scope.
    if (ownRuns.length === 0) {
      const fallback = reportIntervalOf(subagent.startedAt, subagent.completedAt, input.nowMs);
      if (fallback !== null) {
        intervals.push(fallback);
        fallbackIntervals.push(fallback);
      }
    }
  }

  const allInScopeRuns = new Map<RunId, OrchestrationV2Run>();
  for (const run of input.runs) {
    if (ids.has(run.id) || subagentRunIds.has(run.id)) allInScopeRuns.set(run.id, run);
  }
  const allIntervals: Array<ReportIntervalMs> = [...fallbackIntervals];
  for (const run of allInScopeRuns.values()) {
    const interval = reportIntervalOf(run.startedAt, run.completedAt, input.nowMs);
    if (interval !== null) allIntervals.push(interval);
  }

  const startMsList = [...allInScopeRuns.values()].flatMap((run) =>
    run.startedAt === null ? [] : [DateTime.toEpochMillis(run.startedAt)],
  );
  for (const interval of fallbackIntervals) startMsList.push(interval.start);
  const endMsList = allIntervals.map((interval) => interval.end);
  const startMs = startMsList.length > 0 ? Math.min(...startMsList) : null;
  const endMs = endMsList.length > 0 ? Math.max(...endMsList) : null;
  const startedAt = startMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(startMs));

  // Lead runs are `taskRuns` not owned by any linked subagent; count is run count, activeMs their union.
  const leadRuns = taskRuns.filter((run) => !subagentRunIds.has(run.id));
  const leadIntervals = leadRuns.flatMap((run) => {
    const interval = reportIntervalOf(run.startedAt, run.completedAt, input.nowMs);
    return interval === null ? [] : [interval];
  });
  const countForRole = (role: PartnerSubRole): number =>
    linkedSubagents.filter((subagent) => partnerSubRoleOf(subagent) === role).length;
  const delegations = {
    plan: countForRole("plan"),
    implement: countForRole("implement"),
    implementerFix: countForRole("implementer_fix"),
    review: countForRole("review"),
    unstamped: countForRole("unstamped"),
    userCreated: linkedSubagents.filter((subagent) => subagent.createdBy === "user").length,
  };
  const roleBreakdown: ModelPartnerReport["roleBreakdown"] = [
    ...REPORT_FIRST_SUB_ROLES.map((role) => ({
      role,
      count: delegations[role === "implementer_fix" ? "implementerFix" : role],
      activeMs: unionDurationMs(intervalsByRole.get(role) ?? []),
    })),
    {
      role: "lead",
      count: leadRuns.length,
      activeMs: unionDurationMs(leadIntervals),
    },
    {
      role: "unstamped",
      count: delegations.unstamped,
      activeMs: unionDurationMs(intervalsByRole.get("unstamped") ?? []),
    },
  ];

  const acceptance = input.acceptance ?? null;
  const items = acceptance?.items ?? [];
  const attemptRunIds = new Map(input.attempts.map((attempt) => [attempt.id, attempt.runId]));
  // Only provider turns whose runAttemptId resolves through an attempt to `runIds` are counted.
  const matchedTurns = input.providerTurns.filter((turn) => {
    if (turn.runAttemptId === null) return false;
    const runId = attemptRunIds.get(turn.runAttemptId);
    return runId !== undefined && ids.has(runId);
  });
  // Child threads' provider turns do not live in this thread's projection; mark partial totals
  // whenever a linked subagent has no visible provider turn of its own accounted for here.
  const hasUncoveredSubagentTokens = linkedSubagents.some((subagent) => {
    const ownRunIds = new Set(runsOfSubagent(subagent, input.runs).map((run) => run.id));
    if (ownRunIds.size === 0) return true;
    return !matchedTurns.some((turn) => {
      if (
        turn.runAttemptId === null ||
        (turn.turnTokenUsage === undefined && turn.tokenUsage?.usedTokens === undefined)
      ) {
        return false;
      }
      const turnRunId = attemptRunIds.get(turn.runAttemptId);
      return turnRunId !== undefined && ownRunIds.has(turnRunId);
    });
  });
  // Prefer the per-turn cumulative ledger (`turnTokenUsage`); `tokenUsage` is the last context snapshot.
  let usedSnapshotFallback = false;
  let ledgerIncomplete = false;
  const sumLedgerOrSnapshot = (
    pickLedger: (
      u: NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>,
    ) => number | undefined,
    pickSnapshot: (u: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>) => number | undefined,
  ): number | null => {
    let sum = 0;
    let seen = false;
    for (const turn of matchedTurns) {
      let value: number | undefined;
      if (turn.turnTokenUsage !== undefined) {
        value = pickLedger(turn.turnTokenUsage);
        if (turn.turnTokenUsage.usageStatus !== "complete") ledgerIncomplete = true;
      } else {
        value = turn.tokenUsage === undefined ? undefined : pickSnapshot(turn.tokenUsage);
        if (value !== undefined) usedSnapshotFallback = true;
      }
      if (value !== undefined) {
        sum += value;
        seen = true;
      }
    }
    return seen ? sum : null;
  };
  const inputTokens = sumLedgerOrSnapshot(
    (u) => u.inputTokens,
    (u) => u.inputTokens,
  );
  const outputTokens = sumLedgerOrSnapshot(
    (u) => u.outputTokens,
    (u) => u.outputTokens,
  );
  const cachedInputTokens = sumLedgerOrSnapshot(
    (u) => u.cachedInputTokens,
    (u) => u.cachedInputTokens,
  );
  const reasoningOutputTokens = sumLedgerOrSnapshot(
    (u) => u.reasoningTokens,
    (u) => u.reasoningOutputTokens,
  );
  let totalTokens = 0;
  let totalSeen = false;
  for (const turn of matchedTurns) {
    const input = turn.turnTokenUsage?.inputTokens;
    const output = turn.turnTokenUsage?.outputTokens;
    if (turn.turnTokenUsage !== undefined && input !== undefined && output !== undefined) {
      totalTokens += input + output;
      totalSeen = true;
    } else if (turn.turnTokenUsage === undefined && turn.tokenUsage?.usedTokens !== undefined) {
      totalTokens += turn.tokenUsage.usedTokens;
      totalSeen = true;
    }
  }
  const tokens: ModelPartnerReportUsage = {
    totalTokens: totalSeen ? totalTokens : null,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(hasUncoveredSubagentTokens || usedSnapshotFallback || ledgerIncomplete
      ? { partial: true }
      : {}),
  };

  return {
    startedAt,
    endedAt: endMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(endMs)),
    spanMs: startMs !== null && endMs !== null ? endMs - startMs : null,
    activeWorkMs: unionDurationMs(allIntervals),
    delegations,
    roleBreakdown,
    review: {
      count: delegations.review,
      openBlocking: acceptance?.findings.filter(isModelPartnerOpenBlocker).length ?? 0,
      verdict: effectiveModelPartnerReviewVerdict(acceptance),
    },
    acceptance,
    verifiedCriteria: items.filter((item) => item.status === "pass").length,
    totalCriteria: items.length,
    uiVerifiedCriteria: items.filter(
      (item) =>
        item.status === "pass" && (item.evidenceLevel === "L3" || item.evidenceLevel === "L4"),
    ).length,
    tokens,
    costUsd: null,
  };
}

/** Merges server cross-thread tokens and interventions only when they belong to this report's anchor. */
export function applyModelPartnerReportSummary(
  report: ModelPartnerReport,
  summary: ModelPartnerReportSummaryResult | null,
  anchorRunId: RunId | null,
): ModelPartnerReport {
  if (
    summary === null ||
    !summary.active ||
    summary.anchorRunId === null ||
    anchorRunId === null ||
    summary.anchorRunId !== anchorRunId
  ) {
    return report;
  }
  const tokens =
    summary.tokens.totalTokens !== null || report.tokens.totalTokens === null
      ? summary.tokens
      : report.tokens;
  return {
    ...report,
    tokens,
    interventionCount: summary.interventionCount,
  };
}
