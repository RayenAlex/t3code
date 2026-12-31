import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpPartnerTaskInput } from "@t3tools/contracts/orchestratorMcp";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type ModelPartnerAcceptanceItem,
  type ModelPartnerAcceptanceSnapshot,
  type ModelPartnerEvidenceSource,
  type ModelPartnerFindingItem,
  type ModelPartnerPrototypeReview,
  type ModelPartnerRoleTarget,
} from "@t3tools/contracts/modelPartner";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { refusal } from "./ModelPartnerAcceptanceIdentity.ts";
import {
  DEFAULT_MAX_STALLED_ROUNDS,
  applyEvidenceGate,
  buildSnapshot,
  computeRedesignRequired,
  mergeDraftItems,
  mergeFindings,
  parseFinding,
  readPrototypeReview,
  stalledBlockingFindings,
} from "./ModelPartnerAcceptanceRules.ts";

interface SnapshotFields {
  readonly items: ReadonlyArray<ModelPartnerAcceptanceItem>;
  readonly findings: ReadonlyArray<ModelPartnerFindingItem>;
  readonly reviewVerdict: ModelPartnerAcceptanceSnapshot["reviewVerdict"];
  readonly calibratedReviewVerdict?: ModelPartnerAcceptanceSnapshot["calibratedReviewVerdict"];
  readonly reviewTaskId: NodeId | undefined;
  readonly maxStalledRounds: number | null | undefined;
  readonly prototypeNote: string | undefined;
  readonly prototypeHash: string | undefined;
  readonly prototypeReview: ModelPartnerPrototypeReview | undefined;
  readonly reviewer: ModelPartnerRoleTarget | null;
}

export interface ReviewContext {
  readonly reviewTaskId?: NodeId | undefined;
  readonly canIncrementStalled?: boolean | undefined;
  readonly maxStalledRounds?: number | null | undefined;
}

const appendRedesignNote = (
  findings: ReadonlyArray<ModelPartnerFindingItem>,
  maxStalledRounds: number | null | undefined,
  notes: Array<string>,
): void => {
  const stalled = stalledBlockingFindings(findings, maxStalledRounds);
  if (stalled.length === 0) return;
  const threshold = maxStalledRounds ?? DEFAULT_MAX_STALLED_ROUNDS;
  const labels = stalled.map((finding) => finding.findingId ?? `"${finding.summary}"`).join(", ");
  notes.push(
    `Redesign required: open blocking finding(s) [${labels}] stalled for >= ${threshold} repair round(s). Stop repeated fixes and revisit design.`,
  );
};

export interface Changed {
  readonly snapshot: ModelPartnerAcceptanceSnapshot;
  /** What the server changed or left out, for the caller to read. */
  readonly notes: ReadonlyArray<string>;
}

/** Stamps the snapshot and recomputes its pass; a field too long to store refuses the change. */
const assemble = Effect.fn("ModelPartnerAcceptance.assemble")(function* (fields: SnapshotFields) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  const snapshot = buildSnapshot({ ...fields, updatedAt });
  return (
    snapshot ??
    (yield* refusal(
      "The acceptance is too large to save: keep notes and the prototype note under 300 characters.",
    ))
  );
});

/** The note as sent, or the earlier one when the call names none. */
const orKept = (text: string | undefined, kept: string | undefined) => text?.trim() || kept;

const withoutNote = ({ note: _note, ...item }: ModelPartnerAcceptanceItem) => item;

/** The Lead's list of what must hold, under the verdicts and evidence its items already have. */
export const setAcceptance = Effect.fn("ModelPartnerAcceptance.setAcceptance")(function* (
  input: OrchestratorMcpPartnerTaskInput,
  current: ModelPartnerAcceptanceSnapshot | null,
  reviewer: ModelPartnerRoleTarget | null,
  maxStalledRounds?: number | null,
): Effect.fn.Return<Changed, OrchestratorMcpFailure> {
  const notes: Array<string> = [];
  const merged = mergeDraftItems({
    drafts: input.items ?? [],
    previous: current?.items ?? [],
    notes,
  });
  if (!merged.ok) return yield* refusal(merged.message);
  const prototypeNote = orKept(input.prototypeNote, current?.prototypeNote);
  const prototypeHash = input.prototypeHash ?? current?.prototypeHash;
  // A new prototype reference or hash invalidates the earlier comparison against the old one.
  const prototypeUnchanged =
    prototypeNote === current?.prototypeNote &&
    (input.prototypeHash === undefined || input.prototypeHash === current?.prototypeHash);
  const prototypeReview = prototypeUnchanged ? current?.prototypeReview : undefined;
  const findings = current?.findings ?? [];
  const snapshot = yield* assemble({
    items: merged.items,
    findings,
    // The Lead changed the list: an earlier review pass no longer applies to it.
    reviewVerdict: undefined,
    reviewTaskId: current?.reviewTaskId,
    maxStalledRounds,
    prototypeNote,
    prototypeHash,
    prototypeReview,
    reviewer,
  });
  appendRedesignNote(findings, maxStalledRounds, notes);
  return { notes, snapshot };
});

/** What the Lead checked itself: its evidence is a report, never the reviewer's own check. */
export const recordEvidence = Effect.fn("ModelPartnerAcceptance.recordEvidence")(function* (
  input: OrchestratorMcpPartnerTaskInput,
  current: ModelPartnerAcceptanceSnapshot | null,
  reviewer: ModelPartnerRoleTarget | null,
  maxStalledRounds?: number | null,
): Effect.fn.Return<Changed, OrchestratorMcpFailure> {
  const { itemId, status, evidenceLevel } = input;
  if (current === null) {
    return yield* refusal("No acceptance list yet: call set_acceptance first.");
  }
  if (itemId === undefined || status === undefined || evidenceLevel === undefined) {
    return yield* refusal("record_evidence needs `itemId`, `status` and `evidenceLevel`.");
  }
  const item = current.items.find((candidate) => candidate.id === itemId);
  if (item === undefined) {
    return yield* refusal(`Item ${itemId} is not in the acceptance list.`);
  }
  const notes: Array<string> = [];
  const source: ModelPartnerEvidenceSource = "lead_report";
  if (input.source !== undefined && input.source !== "lead_report") {
    notes.push("Lead evidence is recorded as lead_report.");
  }
  const note = input.note?.trim();
  const items = current.items.map((candidate) =>
    candidate.id === itemId
      ? applyEvidenceGate(
          {
            ...withoutNote(item),
            status,
            evidenceLevel,
            evidenceSource: source,
            ...(note === undefined || note === "" ? {} : { note }),
          },
          notes,
        )
      : candidate,
  );
  const snapshot = yield* assemble({
    items,
    findings: current.findings,
    // Evidence the Lead recorded itself is not the reviewer's pass; the reviewer must confirm again.
    reviewVerdict: undefined,
    reviewTaskId: current.reviewTaskId,
    maxStalledRounds,
    prototypeNote: current.prototypeNote,
    prototypeHash: current.prototypeHash,
    prototypeReview: current.prototypeReview,
    reviewer,
  });
  appendRedesignNote(current.findings, maxStalledRounds, notes);
  return { notes, snapshot };
});

const applyReviewItems = (
  currentItems: ReadonlyArray<ModelPartnerAcceptanceItem>,
  reviewItems: NonNullable<OrchestratorMcpPartnerTaskInput["reviewItems"]>,
  notes: Array<string>,
): ReadonlyArray<ModelPartnerAcceptanceItem> => {
  const verdicts = new Map<string, (typeof reviewItems)[number]>();
  for (const own of reviewItems) {
    // A verdict on an item that is not in the list is dropped, not stored.
    if (currentItems.some((item) => item.id === own.id)) verdicts.set(own.id, own);
    else notes.push(`Unknown item ${own.id} ignored.`);
  }
  return currentItems.map((item) => {
    const own = verdicts.get(item.id);
    if (own === undefined) return item;
    const note = own.note?.trim();
    return applyEvidenceGate(
      {
        ...withoutNote(item),
        status: own.status,
        evidenceLevel: own.evidenceLevel,
        evidenceSource: own.source ?? "reviewer_self",
        ...(note === undefined || note === "" ? {} : { note }),
      },
      notes,
    );
  });
};

/** The partner review's own verdicts; items it says nothing about keep what they had. */
export const recordReview = Effect.fn("ModelPartnerAcceptance.recordReview")(function* (
  input: OrchestratorMcpPartnerTaskInput,
  current: ModelPartnerAcceptanceSnapshot | null,
  reviewer: ModelPartnerRoleTarget | null,
  context?: ReviewContext,
): Effect.fn.Return<Changed, OrchestratorMcpFailure> {
  const { verdict, reviewItems } = input;
  if (verdict === undefined || reviewItems === undefined) {
    return yield* refusal("record_review needs `verdict` and `reviewItems`.");
  }
  if (current === null) {
    return yield* refusal("The Lead has not set an acceptance list for this request yet.");
  }
  const maxStalledRounds = context?.maxStalledRounds;
  if (verdict === "unavailable") {
    // Reporting an unavailable review never alters items, findings, reviewTaskId or prototype comparison.
    return {
      notes: ["Review recorded as unavailable; independent review remains incomplete."],
      snapshot: yield* assemble({
        items: current.items,
        findings: current.findings,
        reviewVerdict: "unavailable",
        reviewTaskId: current.reviewTaskId,
        maxStalledRounds,
        prototypeNote: current.prototypeNote,
        prototypeHash: current.prototypeHash,
        prototypeReview: current.prototypeReview,
        reviewer,
      }),
    };
  }
  const notes: Array<string> = [];
  const items = applyReviewItems(current.items, reviewItems, notes);
  const reviewItemIds = reviewItems.map((entry) => entry.id);
  const reviewItemIdSet = new Set(reviewItemIds);
  const currentItemIds = new Set(current.items.map((item) => item.id));
  const allItemsExplicitlyReviewed =
    current.items.length > 0 &&
    reviewItemIdSet.size === reviewItemIds.length &&
    reviewItems.every((entry) => currentItemIds.has(entry.id)) &&
    current.items.every((item) => reviewItemIdSet.has(item.id));
  let nextFindings = current.findings;
  let reportedFindings: ReadonlyArray<ModelPartnerFindingItem> = [];
  if (input.findings !== undefined) {
    const findings: Array<ModelPartnerFindingItem> = [];
    for (const reported of input.findings) {
      const parsed = parseFinding(reported);
      if (!parsed.ok) return yield* refusal(parsed.message);
      if (parsed.summaryShortened) {
        notes.push("A long finding summary was shortened to fit 300 characters and kept.");
      }
      if (parsed.reproductionShortened) {
        notes.push("Long finding reproduction text was shortened to fit 200 characters and kept.");
      }
      findings.push(parsed.finding);
    }
    reportedFindings = findings;
    const merged = mergeFindings({
      previous: current.findings,
      reported: findings,
      canIncrementStalled: context?.canIncrementStalled ?? false,
      notes,
    });
    if (!merged.ok) return yield* refusal(merged.message);
    nextFindings = merged.findings;
    for (const reported of reportedFindings) {
      if (
        reported.calibrationReason !== "high_cost_repro" &&
        reported.calibrationReason !== "low_cost_advisory"
      ) {
        continue;
      }
      const persisted = nextFindings.find((candidate) =>
        reported.findingId !== undefined
          ? candidate.findingId === reported.findingId
          : candidate.summary === reported.summary &&
            candidate.dimension === reported.dimension &&
            candidate.status === "open",
      );
      if (persisted?.calibrationReason === "high_cost_repro") {
        notes.push(
          `Finding "${persisted.summary}" calibrated from non_blocking to blocking (high_cost with reproduction, calibrationReason: high_cost_repro).`,
        );
      } else if (persisted?.calibrationReason === "low_cost_advisory") {
        notes.push(
          `Finding "${persisted.summary}" calibrated from blocking to non_blocking (low_cost is advisory only, calibrationReason: low_cost_advisory).`,
        );
      }
    }
  } else {
    notes.push("No findings list given; existing findings are unchanged.");
  }
  const nextPrototypeNote = orKept(input.prototypeNote, current.prototypeNote);
  const nextPrototypeHash =
    input.prototypeHash !== undefined && input.prototypeHash !== ""
      ? input.prototypeHash
      : current.prototypeHash;
  const hashChanged = nextPrototypeHash !== current.prototypeHash;
  if (input.prototypeReview === undefined && nextPrototypeNote !== current.prototypeNote) {
    return yield* refusal("Changing prototypeNote requires a matching prototypeReview.");
  }
  if (input.prototypeReview === undefined && hashChanged) {
    return yield* refusal("Changing prototypeHash requires a matching prototypeReview.");
  }
  let nextPrototypeReview = current.prototypeReview;
  if (input.prototypeReview !== undefined) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const parsed = readPrototypeReview(input.prototypeReview, checkedAt);
    if (!parsed.ok) return yield* refusal(parsed.message);
    if (parsed.shortened) {
      notes.push("Long prototype review text was shortened to fit 300 characters and kept.");
    }
    nextPrototypeReview = parsed.review;
  }
  const isOpenLowCostAdvisory = (finding: ModelPartnerFindingItem): boolean =>
    finding.status !== "open" ||
    (finding.riskTier === "low_cost" && finding.severity === "non_blocking");
  const prototypePassed =
    nextPrototypeReview === undefined ||
    ((nextPrototypeReview.verdict === "match" || nextPrototypeReview.verdict === "minor_diff") &&
      !nextPrototypeReview.mismatches.some((mismatch) => mismatch.blocking));
  let calibratedReviewVerdict: ModelPartnerAcceptanceSnapshot["calibratedReviewVerdict"];
  if (
    verdict === "changes_needed" &&
    reviewer?.kind === "model" &&
    input.findings !== undefined &&
    reportedFindings.some(
      (finding) => finding.status === "open" && finding.riskTier === "low_cost",
    ) &&
    reportedFindings.every(isOpenLowCostAdvisory) &&
    nextFindings.every(isOpenLowCostAdvisory) &&
    allItemsExplicitlyReviewed &&
    items.every((item) => item.status === "pass") &&
    prototypePassed &&
    !computeRedesignRequired(nextFindings, maxStalledRounds)
  ) {
    calibratedReviewVerdict = "pass";
    notes.push(
      "Verdict calibrated from changes_needed to pass: only advisory low_cost non-blocking findings remain, and all acceptance items were explicitly verified pass.",
    );
  } else if (
    verdict === "pass" &&
    nextFindings.some(
      (finding) =>
        finding.status === "open" &&
        finding.severity === "blocking" &&
        (finding.riskTier === "high_cost" ||
          finding.calibrationReason === "high_cost_repro" ||
          finding.calibrationReason === "prior_blocker"),
    )
  ) {
    calibratedReviewVerdict = "changes_needed";
    notes.push(
      "Verdict calibrated from pass to changes_needed: open blocking finding(s) with high_cost riskTier, high_cost_repro, or prior_blocker remain.",
    );
  }
  const snapshot = yield* assemble({
    items,
    findings: nextFindings,
    reviewVerdict: verdict,
    ...(calibratedReviewVerdict === undefined ? {} : { calibratedReviewVerdict }),
    reviewTaskId: context?.reviewTaskId ?? current.reviewTaskId,
    maxStalledRounds,
    prototypeNote: nextPrototypeNote,
    prototypeHash: nextPrototypeHash,
    prototypeReview: nextPrototypeReview,
    reviewer,
  });
  appendRedesignNote(nextFindings, maxStalledRounds, notes);
  return { notes, snapshot };
});
