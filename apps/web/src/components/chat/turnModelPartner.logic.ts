import {
  deriveTurnPartnerProgress,
  detectSavablePartnerFromTurn,
  isPartnerTurnActive,
  latestUserTurnRunIds,
  partnerTurnActivity,
  partnerAcceptanceOfSubagents,
  partnerTurnHasCodeChanges,
  partnerTurnHasPendingBackgroundWork,
  partnerTurnSubagentsOf,
  buildModelPartnerReport,
  effectiveModelPartnerReviewVerdict,
  isModelPartnerAcceptancePassed,
  isModelPartnerOpenBlocker,
  isModelPartnerRedesignRequired,
  type ModelPartnerTurnStep,
  type PartnerTurnActivity,
  type PartnerTurnSubagent,
  selectModelPartnerRunningStep,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import type { PendingBackgroundWorkTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerControlState,
  ModelPartnerFindingItem,
  ModelPartnerInterventionAction,
  ModelPartnerReport,
  ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { type Msg, msg, part, plural } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

import {
  type ModelPartnerCatalog,
  type ModelPartnerPresetDraft,
  modelPartnerSummary,
} from "./modelPartner.logic";

export interface TurnModelPartnerState {
  /** The turn's first run. Notices of the turn are keyed by it, so one dismissal covers its wakes. */
  readonly turnId: RunId | null;
  /** The tasks the turn delegated, in the order they were asked for. */
  readonly subagents: ReadonlyArray<PartnerTurnSubagent>;
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  readonly hasCodeChanges: boolean;
  /** The turn changed code and ended without its independent model reviewer running. */
  readonly needsManualReview: boolean;
  /** The turn changed code and ended without a review subagent, so the user can request one. */
  readonly canRequestManualReview?: boolean;
  /** The split a solo turn ran by hand, worth keeping as a preset. */
  readonly savablePartner: ModelPartnerPresetDraft | null;
  /** Acceptance snapshot from the latest partner review task, when the server recorded one. */
  readonly acceptance?: ModelPartnerAcceptanceSnapshot | null;
  /** End-of-turn partner summary, computed only once the turn is over, subagents and all. */
  readonly report?: ModelPartnerReport | null;
}

/** A thread that cannot run a partner, or has no turn of its own yet: nothing to show for it. */
export const NO_TURN_PARTNER_STATE: TurnModelPartnerState = {
  turnId: null,
  subagents: [],
  steps: [],
  hasCodeChanges: false,
  needsManualReview: false,
  canRequestManualReview: false,
  savablePartner: null,
};

const NO_BACKGROUND_TASKS: ReadonlyArray<PendingBackgroundWorkTask> = [];

/** What the latest turn did, as far as the thread's structure alone says. */
export interface TurnPartnerSource {
  /** The turn's first run. Notices of the turn are keyed by it, so one dismissal covers its wakes. */
  readonly turnId: RunId | null;
  /** The tasks the turn delegated, in the order they were asked for. */
  readonly subagents: ReadonlyArray<PartnerTurnSubagent>;
  readonly hasCodeChanges: boolean;
  /** The turn's review and file-change rows in order, for locating the partner's review. */
  readonly turnActivity: ReadonlyArray<PartnerTurnActivity>;
  readonly acceptance: ModelPartnerAcceptanceSnapshot | null;
  /** An array: `sameData` holds this source by content and reads two `Set`s as unequal. */
  readonly turnRunIds: ReadonlyArray<RunId>;
  readonly runs: ThreadStructure["runs"];
  readonly fullSubagents: ThreadStructure["subagents"];
  readonly attempts: ThreadStructure["attempts"];
  readonly providerTurns: ThreadStructure["providerTurns"];
}

/**
 * The part of the turn's partner state that reads the thread's structure only. It stays equal
 * while a tool starts or finishes, so a selector over the structure can hold it.
 */
export function deriveTurnPartnerSource(
  projection: Pick<
    ThreadStructure,
    "runs" | "messages" | "subagents" | "turnItems" | "attempts" | "providerTurns"
  > | null,
): TurnPartnerSource | null {
  if (projection === null) return null;
  const runIds = latestUserTurnRunIds(projection);
  if (runIds === null) return null;
  let turnId: RunId | null = null;
  let firstOrdinal = Number.POSITIVE_INFINITY;
  for (const run of projection.runs) {
    if (runIds.has(run.id) && run.ordinal < firstOrdinal) {
      firstOrdinal = run.ordinal;
      turnId = run.id;
    }
  }
  const subagents = partnerTurnSubagentsOf(projection.subagents, runIds);
  return {
    turnId,
    subagents,
    hasCodeChanges: partnerTurnHasCodeChanges(projection.turnItems, runIds),
    turnActivity: partnerTurnActivity(projection.turnItems, runIds),
    acceptance: partnerAcceptanceOfSubagents(subagents),
    turnRunIds: [...runIds],
    runs: projection.runs,
    fullSubagents: projection.subagents,
    attempts: projection.attempts,
    providerTurns: projection.providerTurns,
  };
}

/** What the latest turn did under its partner, or would have done with one. */
export function deriveTurnModelPartnerState(input: {
  readonly projection: Pick<
    ThreadStructure,
    "runs" | "messages" | "subagents" | "turnItems" | "attempts" | "providerTurns"
  > | null;
  readonly activePartner: ThreadModelPartnerBinding | null;
  readonly leadSelection: ModelSelection | null;
  readonly isTurnRunning: boolean;
  readonly pendingBackgroundTasks?: ReadonlyArray<PendingBackgroundWorkTask> | undefined;
}): TurnModelPartnerState {
  return turnPartnerStateFromSource(deriveTurnPartnerSource(input.projection), input);
}

/** As `deriveTurnModelPartnerState`, from a source already derived from the structure. */
export function turnPartnerStateFromSource(
  source: TurnPartnerSource | null,
  input: {
    readonly activePartner: ThreadModelPartnerBinding | null;
    readonly leadSelection: ModelSelection | null;
    readonly isTurnRunning: boolean;
    /** The thread's background work; what this turn left behind keeps its turn open. */
    readonly pendingBackgroundTasks?: ReadonlyArray<PendingBackgroundWorkTask> | undefined;
  },
): TurnModelPartnerState {
  if (source === null) return NO_TURN_PARTNER_STATE;
  const { subagents, hasCodeChanges, turnActivity } = source;
  const turnRunIdSet = new Set(source.turnRunIds);
  const hasPendingBackgroundWork = partnerTurnHasPendingBackgroundWork(
    input.pendingBackgroundTasks ?? NO_BACKGROUND_TASKS,
    turnRunIdSet,
  );
  // The owed review and the report read one verdict on whether the turn ended.
  const isTurnActive = isPartnerTurnActive({
    isTurnRunning: input.isTurnRunning,
    subagents,
    hasPendingBackgroundWork,
  });
  const { steps, needsManualReviewFallback, canRequestManualReview } = deriveTurnPartnerProgress({
    activePartner: input.activePartner,
    subagents,
    hasCodeChanges,
    isTurnRunning: input.isTurnRunning,
    hasPendingBackgroundWork,
    // Tells a review by the thread's own model apart from one the partner's reviewer ran.
    leadSelection: input.leadSelection,
    turnActivity,
  });
  return {
    turnId: source.turnId,
    subagents,
    steps,
    hasCodeChanges,
    needsManualReview: needsManualReviewFallback,
    canRequestManualReview,
    savablePartner: detectSavablePartnerFromTurn({
      activePartner: input.activePartner,
      subagents,
      leadSelection: input.leadSelection,
    }),
    acceptance: source.acceptance,
    report: buildTurnEndPartnerReport(source, input.activePartner, isTurnActive, turnRunIdSet),
  };
}

function buildTurnEndPartnerReport(
  source: TurnPartnerSource,
  activePartner: ThreadModelPartnerBinding | null,
  isTurnActive: boolean,
  turnRunIds: ReadonlySet<RunId>,
): ModelPartnerReport | null {
  if (isTurnActive || activePartner === null || source.turnId === null) return null;
  const rootIds = turnRunIds;
  const reportIds = new Set<RunId>(turnRunIds);
  const linkedChildThreads = new Set(
    source.fullSubagents.flatMap((subagent) =>
      subagent.runId !== null && rootIds.has(subagent.runId) && subagent.childThreadId !== null
        ? [subagent.childThreadId]
        : [],
    ),
  );
  for (const run of source.runs) {
    if (linkedChildThreads.has(run.threadId)) reportIds.add(run.id);
  }
  return buildModelPartnerReport({
    runIds: [...reportIds],
    runs: source.runs,
    subagents: source.fullSubagents,
    attempts: source.attempts,
    providerTurns: source.providerTurns,
    acceptance: source.acceptance,
  });
}

export type TurnPartnerNotice = "save" | "review" | "progress";

/**
 * The thread's latest turn under a partner, with all its strip shows and can do. A thread without
 * one, or whose turn has nothing to show, carries null and its composer shows the partner in use
 * alone.
 */
export interface TurnPartnerPresentation {
  readonly state: TurnModelPartnerState;
  /** Null while the turn shows only the controls of its partner run, before it has taken a step. */
  readonly notice: TurnPartnerNotice | null;
  /** The partner the thread runs with, named while its steps show. */
  readonly partnerName: string | null;
  readonly catalog: ModelPartnerCatalog;
  /** Opens a step's thread where it ran: in its linked environment when that is not this one. */
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId | undefined) => void;
  readonly onRunReviewer: () => void;
  /** What the partner's reviewer lacks to run, when it cannot: the owed review cannot be started. */
  readonly reviewerUnavailable: string | null;
  readonly onSavePartner: () => void;
  readonly onDismiss: () => void;
  /** The turn's intervention state while the server runs the partner; null once it is over. */
  readonly control: ModelPartnerControlState | null;
  readonly onIntervene: (action: ModelPartnerInterventionAction) => void;
  readonly canIntervene: boolean;
}

/**
 * Whether a turn has something to show for its partner: a split worth keeping, the review it owes,
 * its steps once it has taken any, or the controls of the partner run it is on.
 */
export function turnHasPartnerPresentation(input: {
  readonly state: TurnModelPartnerState;
  readonly notice: TurnPartnerNotice | null;
  readonly control: ModelPartnerControlState | null;
  /** Null for a solo turn, which can only offer to keep its split. */
  readonly partnerName: string | null;
}): boolean {
  const { notice } = input;
  if (notice === "save") return input.state.savablePartner !== null;
  if (
    notice !== "review" &&
    notice !== "progress" &&
    !(notice === null && input.control !== null)
  ) {
    return false;
  }
  return input.partnerName !== null;
}

/**
 * What the strip shows for a turn, most pressing first: an offer to keep a split ran by hand, the
 * review a partner never ran, or the partner's steps once it has taken any or touched code.
 */
export function turnPartnerNotice(
  state: TurnModelPartnerState,
  dismissed: { readonly turnId: string; readonly kind: "save" | "review" } | null,
): TurnPartnerNotice | null {
  const isDismissed = (kind: "save" | "review") =>
    dismissed !== null && dismissed.kind === kind && dismissed.turnId === state.turnId;
  if (state.savablePartner !== null) return isDismissed("save") ? null : "save";
  if (state.needsManualReview) return isDismissed("review") ? null : "review";
  if (state.steps.length > 0 && (state.subagents.length > 0 || state.hasCodeChanges)) {
    return "progress";
  }
  return null;
}

export const PARTNER_STEP_LABELS: Record<ModelPartnerTurnStep["id"], string | Msg> = {
  plan: msg("Plan"),
  implement: msg("Implement"),
  review: msg("Review"),
  fix: msg("Fix"),
  lead_fix: msg("Lead fix"),
};

/** The semantic color of the partner's state, shared by the strip, the pet's bubble and its plate. */
export type PartnerTone = "info" | "warn" | "ok" | "muted";

/** Which of the eight drawings the pet shows. */
export type PartnerPose =
  | "idle-cute"
  | "running"
  | "thinking"
  | "work-review"
  | "failure"
  | "success"
  | "sleep";

/** The identity mark's pattern on the strip, one per state of the turn. */
export type PartnerDisplayKind = "leadFix" | "running" | "review" | "warn" | "ok" | "idle";

/** Why the pet and the strip show what they do; the first match in the ladder below wins. */
export type PartnerDisplayReason =
  | "stopped"
  | "paused"
  | "review-unavailable"
  | "review"
  | "save"
  | "lead-fix"
  | "plan"
  | "reviewing"
  | "fix"
  | "lead-working"
  | "implementing"
  | "missing-model"
  | "working"
  | "passed"
  | "blockers"
  | "standing-by"
  | "history"
  | "solo";

/** What the composer says of the partner: the strip's line, and the pet's shorter bubble and plate. */
export interface PartnerDisplayState {
  readonly reason: PartnerDisplayReason;
  readonly kind: PartnerDisplayKind;
  readonly pose: PartnerPose;
  readonly tone: PartnerTone;
  /** A step of the partner's, or its run, is at work. */
  readonly busy: boolean;
  /** The pet's short line over its head; null leaves it unsaid. */
  readonly bubble: string | null;
  /** The plate under the pet: the partner's name, or its state in a word. */
  readonly plate: string;
  /** The strip's line on the turn; null keeps the strip to its identity alone. */
  readonly text: string | null;
  /** A quieter second line when the first needs saying more precisely. */
  readonly detail: string | null;
}

export interface PartnerDisplayInput {
  readonly notice: TurnPartnerNotice | null;
  readonly partnerName: string | null;
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  readonly control: ModelPartnerControlState | null;
  readonly savable: TurnModelPartnerState["savablePartner"];
  readonly acceptance: ModelPartnerAcceptanceSnapshot | null | undefined;
  readonly openBlockers: ReadonlyArray<ModelPartnerFindingItem>;
  readonly reviewerUnavailable: string | null;
  readonly catalog: ModelPartnerCatalog | null;
  /** The lineup of the partner in use, when the composer picks one. */
  readonly inUseSummary: string | null;
  /** The partner in use's own name, when the composer picks one. */
  readonly inUseName: string | null;
  /** Why the partner in use cannot run here. */
  readonly inUseWarning: string | null;
}

export const isOpenBlocker = isModelPartnerOpenBlocker;

/** The one thing to say about the partner, most pressing first; the pet and the strip both read it. */
export function derivePartnerDisplayState(
  input: PartnerDisplayInput,
  m: MessageResolver,
): PartnerDisplayState {
  const identity = input.inUseName ?? input.partnerName;
  const state = (
    reason: PartnerDisplayReason,
    kind: PartnerDisplayKind,
    pose: PartnerPose,
    tone: PartnerTone,
    busy: boolean,
    bubble: string | null,
    plate: string,
    text: string | null = null,
    detail: string | null = null,
  ): PartnerDisplayState => ({ reason, kind, pose, tone, busy, bubble, plate, text, detail });
  const reviewText = m(msg("Code changed, but no review ran."));
  if (input.control?.stopped === true) {
    const stopped = m(msg("Stopped"));
    return state(
      "stopped",
      "warn",
      "idle-cute",
      "muted",
      false,
      stopped,
      stopped,
      m(msg("Auto mode stopped")),
    );
  }
  if (input.control?.paused === true) {
    const paused = m(msg("Partner paused"));
    return state("paused", "warn", "idle-cute", "muted", false, paused, m(msg("Paused")), paused);
  }
  if (input.notice === "review") {
    const detail =
      input.reviewerUnavailable === null || input.partnerName === null
        ? null
        : m(
            msg`${{ partner: input.partnerName }} needs ${{ models: input.reviewerUnavailable }} to review the changes.`,
          );
    return detail === null
      ? state(
          "review",
          "review",
          "failure",
          "warn",
          false,
          m(msg("No review ran")),
          m(msg("Needs attention")),
          reviewText,
        )
      : state(
          "review-unavailable",
          "review",
          "failure",
          "warn",
          false,
          m(msg("No reviewer")),
          m(msg("Needs attention")),
          reviewText,
          detail,
        );
  }
  if (input.notice === "save") {
    return state(
      "save",
      "ok",
      "success",
      "ok",
      false,
      m(msg("Save partner?")),
      m(msg("Saveable")),
      m(msg("This turn split the work by hand. Keep it as a model partner?")),
      input.savable !== null && input.catalog !== null
        ? modelPartnerSummary(input.savable, input.catalog, m)
        : null,
    );
  }
  const running = selectModelPartnerRunningStep(input.steps);
  if (running !== null) {
    if (running.id === "lead_fix") {
      return state(
        "lead-fix",
        "leadFix",
        "running",
        "info",
        true,
        m(msg("Lead fixing…")),
        m(msg("Lead fix")),
        m(msg("Lead is fixing the review's findings…")),
      );
    }
    if (running.id === "implement" && running.subagentThreadId === undefined) {
      const leadWorking = m(msg("Lead working…"));
      return state(
        "lead-working",
        "running",
        "thinking",
        "info",
        true,
        leadWorking,
        leadWorking,
        leadWorking,
      );
    }
    const step = m(PARTNER_STEP_LABELS[running.id]);
    const stepRunning = m(msg`${{ step }} running…`);
    if (running.id === "plan") {
      return state(
        "plan",
        "running",
        "thinking",
        "info",
        true,
        m(msg("Planning…")),
        step,
        stepRunning,
      );
    }
    if (running.id === "review") {
      return state(
        "reviewing",
        "review",
        "work-review",
        "info",
        true,
        m(msg("Reviewing…")),
        step,
        stepRunning,
      );
    }
    if (running.id === "fix") {
      return state(
        "fix",
        "running",
        "running",
        "info",
        true,
        m(msg("Fixing issues…")),
        step,
        stepRunning,
      );
    }
    return state(
      "implementing",
      "running",
      "running",
      "info",
      true,
      m(msg("Writing code…")),
      identity ?? step,
      stepRunning,
    );
  }
  if (input.inUseWarning !== null) {
    return state(
      "missing-model",
      "warn",
      "failure",
      "warn",
      false,
      m(msg("Missing model")),
      m(msg("Needs attention")),
      input.inUseWarning,
    );
  }
  if (input.control !== null) {
    return state(
      "working",
      "running",
      "thinking",
      "info",
      true,
      m(msg("Working…")),
      identity ?? m(msg("Solo")),
      input.inUseSummary,
    );
  }
  if (isModelPartnerAcceptancePassed(input.acceptance)) {
    return state(
      "passed",
      "ok",
      "success",
      "ok",
      false,
      m(msg("All done!")),
      m(msg("Passed")),
      m(msg("Turn finished with a passing review")),
    );
  }
  if (input.openBlockers.length > 0) {
    const count = input.openBlockers.length;
    const blockers = m(
      msg`${plural(
        { count },
        { one: part`${{ count }} open blocker`, other: part`${{ count }} open blockers` },
      )}`,
    );
    return state(
      "blockers",
      "warn",
      "failure",
      "warn",
      false,
      m(msg("Open blockers")),
      m(msg("Needs attention")),
      blockers,
      isModelPartnerRedesignRequired(input.acceptance) ? m(msg("Design review needed")) : null,
    );
  }
  if (isModelPartnerRedesignRequired(input.acceptance)) {
    return state(
      "blockers",
      "warn",
      "failure",
      "warn",
      false,
      m(msg("Needs attention")),
      m(msg("Needs attention")),
      m(msg("Design review needed")),
    );
  }
  if (effectiveModelPartnerReviewVerdict(input.acceptance) === "changes_needed") {
    return state(
      "blockers",
      "warn",
      "failure",
      "warn",
      false,
      m(msg("Needs attention")),
      m(msg("Needs attention")),
      m(msg("Changes needed")),
    );
  }
  if (input.inUseSummary !== null) {
    return state(
      "standing-by",
      "idle",
      "idle-cute",
      "info",
      false,
      m(msg("Standing by")),
      identity ?? m(msg("Solo")),
      input.inUseSummary,
    );
  }
  if (input.partnerName !== null) {
    return state("history", "idle", "sleep", "muted", false, null, input.partnerName);
  }
  return state("solo", "idle", "sleep", "muted", false, null, m(msg("Working solo")));
}
