import {
  deriveTurnPartnerProgress,
  detectSavablePartnerFromTurn,
  latestUserTurnRunIds,
  partnerTurnHasCodeChanges,
  partnerTurnSubagentsOf,
  type ModelPartnerTurnStep,
  type PartnerTurnSubagent,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import type { ModelSelection, RunId, ThreadModelPartnerBinding } from "@t3tools/contracts";

import type { ModelPartnerPresetDraft } from "./modelPartner.logic";

export interface TurnModelPartnerState {
  /** The turn's first run. Notices of the turn are keyed by it, so one dismissal covers its wakes. */
  readonly turnId: RunId | null;
  /** The tasks the turn delegated, in the order they were asked for. */
  readonly subagents: ReadonlyArray<PartnerTurnSubagent>;
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  readonly hasCodeChanges: boolean;
  /** The turn changed code and ended without the review its partner asks for. */
  readonly needsManualReview: boolean;
  /** The split a solo turn ran by hand, worth keeping as a preset. */
  readonly savablePartner: ModelPartnerPresetDraft | null;
}

/** A thread that cannot run a partner, or has no turn of its own yet: nothing to show for it. */
export const NO_TURN_PARTNER_STATE: TurnModelPartnerState = {
  turnId: null,
  subagents: [],
  steps: [],
  hasCodeChanges: false,
  needsManualReview: false,
  savablePartner: null,
};

/** What the latest turn did under its partner, or would have done with one. */
export function deriveTurnModelPartnerState(input: {
  readonly projection: Pick<
    ThreadStructure,
    "runs" | "messages" | "subagents" | "turnItems"
  > | null;
  readonly activePartner: ThreadModelPartnerBinding | null;
  readonly leadSelection: ModelSelection | null;
  readonly isTurnRunning: boolean;
}): TurnModelPartnerState {
  const { projection } = input;
  if (projection === null) return NO_TURN_PARTNER_STATE;
  const runIds = latestUserTurnRunIds(projection);
  if (runIds === null) return NO_TURN_PARTNER_STATE;
  let turnId: RunId | null = null;
  let firstOrdinal = Number.POSITIVE_INFINITY;
  for (const run of projection.runs) {
    if (runIds.has(run.id) && run.ordinal < firstOrdinal) {
      firstOrdinal = run.ordinal;
      turnId = run.id;
    }
  }
  const subagents = partnerTurnSubagentsOf(projection.subagents, runIds);
  const hasCodeChanges = partnerTurnHasCodeChanges(projection.turnItems, runIds);
  const { steps, needsManualReviewFallback } = deriveTurnPartnerProgress({
    activePartner: input.activePartner,
    subagents,
    hasCodeChanges,
    isTurnRunning: input.isTurnRunning,
    // Tells a review by the thread's own model apart from one the partner's reviewer ran.
    leadSelection: input.leadSelection,
  });
  return {
    turnId,
    subagents,
    steps,
    hasCodeChanges,
    needsManualReview: needsManualReviewFallback,
    savablePartner: detectSavablePartnerFromTurn({
      activePartner: input.activePartner,
      subagents,
      leadSelection: input.leadSelection,
    }),
  };
}

export type TurnPartnerNotice = "save" | "review" | "progress";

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
