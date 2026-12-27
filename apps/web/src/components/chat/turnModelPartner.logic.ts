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
  type ModelPartnerTurnStep,
  type PartnerTurnActivity,
  type PartnerTurnSubagent,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import type { PendingBackgroundWorkTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerControlState,
  ModelPartnerInterventionAction,
  ModelPartnerReport,
  ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";

import type { ModelPartnerCatalog, ModelPartnerPresetDraft } from "./modelPartner.logic";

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
