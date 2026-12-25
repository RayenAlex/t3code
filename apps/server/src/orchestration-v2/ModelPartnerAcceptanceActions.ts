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
  applyEvidenceGate,
  buildSnapshot,
  mergeDraftItems,
  mergeFindings,
  readFinding,
  readPrototypeReview,
} from "./ModelPartnerAcceptanceRules.ts";

interface SnapshotFields {
  readonly items: ReadonlyArray<ModelPartnerAcceptanceItem>;
  readonly findings: ReadonlyArray<ModelPartnerFindingItem>;
  readonly reviewVerdict: ModelPartnerAcceptanceSnapshot["reviewVerdict"];
  readonly prototypeNote: string | undefined;
  readonly prototypeReview: ModelPartnerPrototypeReview | undefined;
  readonly reviewer: ModelPartnerRoleTarget | null;
}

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
): Effect.fn.Return<Changed, OrchestratorMcpFailure> {
  const notes: Array<string> = [];
  const merged = mergeDraftItems({
    drafts: input.items ?? [],
    previous: current?.items ?? [],
    notes,
  });
  if (!merged.ok) return yield* refusal(merged.message);
  const prototypeNote = orKept(input.prototypeNote, current?.prototypeNote);
  // A new prototype reference invalidates the earlier comparison against the old one.
  const prototypeReview =
    prototypeNote === current?.prototypeNote ? current?.prototypeReview : undefined;
  return {
    notes,
    snapshot: yield* assemble({
      items: merged.items,
      findings: current?.findings ?? [],
      // The Lead changed the list: an earlier review pass no longer applies to it.
      reviewVerdict: undefined,
      prototypeNote,
      prototypeReview,
      reviewer,
    }),
  };
});

/** What the Lead checked itself: its evidence is a report, never the reviewer's own check. */
export const recordEvidence = Effect.fn("ModelPartnerAcceptance.recordEvidence")(function* (
  input: OrchestratorMcpPartnerTaskInput,
  current: ModelPartnerAcceptanceSnapshot | null,
  reviewer: ModelPartnerRoleTarget | null,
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
  return {
    notes,
    snapshot: yield* assemble({
      items,
      findings: current.findings,
      // Evidence the Lead recorded itself is not the reviewer's pass; the reviewer must confirm again.
      reviewVerdict: undefined,
      prototypeNote: current.prototypeNote,
      prototypeReview: current.prototypeReview,
      reviewer,
    }),
  };
});

/** The partner review's own verdicts; items it says nothing about keep what they had. */
export const recordReview = Effect.fn("ModelPartnerAcceptance.recordReview")(function* (
  input: OrchestratorMcpPartnerTaskInput,
  current: ModelPartnerAcceptanceSnapshot | null,
  reviewer: ModelPartnerRoleTarget | null,
): Effect.fn.Return<Changed, OrchestratorMcpFailure> {
  const { verdict, reviewItems } = input;
  if (verdict === undefined || reviewItems === undefined) {
    return yield* refusal("record_review needs `verdict` and `reviewItems`.");
  }
  if (current === null) {
    return yield* refusal("The Lead has not set an acceptance list for this request yet.");
  }
  const notes: Array<string> = [];
  const verdicts = new Map<string, (typeof reviewItems)[number]>();
  for (const own of reviewItems) {
    // A verdict on an item that is not in the list is dropped, not stored.
    if (current.items.some((item) => item.id === own.id)) verdicts.set(own.id, own);
    else notes.push(`Unknown item ${own.id} ignored.`);
  }
  const items = current.items.map((item) => {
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
  // Omitting `findings` leaves stored findings alone; only an explicit list resolves unreported ones.
  let nextFindings = current.findings;
  if (input.findings !== undefined) {
    const findings: Array<ModelPartnerFindingItem> = [];
    for (const reported of input.findings) {
      const finding = readFinding(reported);
      // An empty finding cannot be dropped silently: refuse so a blocking issue never vanishes.
      if (finding === null) {
        return yield* refusal("Each finding needs a non-empty summary (at most 300 characters).");
      }
      if (finding.summary !== reported.summary.trim()) {
        notes.push("A long finding summary was shortened to fit 300 characters and kept.");
      }
      findings.push(finding);
    }
    nextFindings = mergeFindings(current.findings, findings);
  } else {
    notes.push("No findings list given; existing findings are unchanged.");
  }
  const nextPrototypeNote = orKept(input.prototypeNote, current.prototypeNote);
  if (input.prototypeReview === undefined && nextPrototypeNote !== current.prototypeNote) {
    return yield* refusal("Changing prototypeNote requires a matching prototypeReview.");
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
  return {
    notes,
    snapshot: yield* assemble({
      items,
      findings: nextFindings,
      reviewVerdict: verdict,
      prototypeNote: nextPrototypeNote,
      prototypeReview: nextPrototypeReview,
      reviewer,
    }),
  };
});
