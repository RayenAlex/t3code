import type {
  OrchestratorMcpPartnerDraftItem,
  OrchestratorMcpPartnerTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ModelPartnerAcceptanceItem,
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerFindingItem,
  ModelPartnerPrototypeReview,
  type ModelPartnerEvidenceLevel,
  type ModelPartnerPrototypeMismatch,
  type ModelPartnerPrototypeReviewInput,
  type ModelPartnerRoleTarget,
} from "@t3tools/contracts/modelPartner";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

type ReportedFinding = NonNullable<OrchestratorMcpPartnerTaskInput["findings"]>[number];

export const levelRank: Readonly<Record<ModelPartnerEvidenceLevel, number>> = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
  L4: 4,
};

export const MAX_ACCEPTANCE_ITEMS = 40;
export const MAX_ACCEPTANCE_FINDINGS = 60;

const isAcceptanceItem = Schema.is(ModelPartnerAcceptanceItem);
const isFindingItem = Schema.is(ModelPartnerFindingItem);
const isSnapshot = Schema.is(ModelPartnerAcceptanceSnapshot);
const isPrototypeReview = Schema.is(ModelPartnerPrototypeReview);

/** A pass needs evidence of the level the item asks for; none or L0 never passes. */
export function applyEvidenceGate(
  item: ModelPartnerAcceptanceItem,
  notes: ReadonlyArray<string> & Array<string>,
): ModelPartnerAcceptanceItem {
  if (item.status !== "pass") return item;
  const level = item.evidenceLevel;
  if (level !== undefined && level !== "L0" && levelRank[level] >= levelRank[item.requiredLevel]) {
    return item;
  }
  notes.push(
    `${item.id} requires ${item.requiredLevel} evidence but got ${level ?? "none"}; kept unverified.`,
  );
  return { ...item, status: "unverified" };
}

const ITEM_LIMITS =
  "Each item needs a non-empty id (max 24 chars), a text (max 300 chars) and verifyBy (max 200 chars).";

/**
 * The Lead's list: an item kept by id keeps the verdict and evidence it already has, so resending
 * the list cannot clear a failure; an item not seen before starts pending.
 */
export function mergeDraftItems(input: {
  readonly drafts: ReadonlyArray<OrchestratorMcpPartnerDraftItem>;
  readonly previous: ReadonlyArray<ModelPartnerAcceptanceItem>;
  readonly notes: Array<string>;
}):
  | { readonly ok: true; readonly items: ReadonlyArray<ModelPartnerAcceptanceItem> }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  if (input.drafts.length === 0) {
    return { ok: false, message: "set_acceptance needs a non-empty `items` list." };
  }
  if (input.drafts.length > MAX_ACCEPTANCE_ITEMS) {
    return { ok: false, message: `At most ${MAX_ACCEPTANCE_ITEMS} acceptance items.` };
  }
  const before = new Map(input.previous.map((item) => [item.id, item] as const));
  const seen = new Set<string>();
  const items: Array<ModelPartnerAcceptanceItem> = [];
  for (const draft of input.drafts) {
    const id = draft.id.trim();
    const verifyBy = draft.verifyBy?.trim() ?? "";
    if (id === "" || seen.has(id)) {
      return { ok: false, message: "Acceptance item ids must be non-empty and unique." };
    }
    seen.add(id);
    const kept = before.get(id);
    const text = draft.text.trim();
    // Positive evidence belongs to the wording it verified; new wording needs fresh evidence to pass.
    // Failures stay failed on a rewording so the Lead cannot launder a failure by rewording it.
    const textChanged =
      kept !== undefined && (kept.text !== text || (kept.verifyBy ?? "") !== verifyBy);
    const carry = kept !== undefined && !(textChanged && kept.status === "pass");
    if (textChanged && kept?.status === "pass") {
      input.notes.push(`${id} wording changed; earlier pass cleared and pending fresh review.`);
    }
    const prior = carry ? kept : undefined;
    const item: ModelPartnerAcceptanceItem = {
      id,
      text,
      origin: draft.origin,
      ...(verifyBy === "" ? {} : { verifyBy }),
      requiredLevel: draft.requiredLevel,
      status: prior?.status ?? "pending",
      ...(prior?.evidenceLevel === undefined ? {} : { evidenceLevel: prior.evidenceLevel }),
      ...(prior?.evidenceSource === undefined ? {} : { evidenceSource: prior.evidenceSource }),
      ...(prior?.note === undefined ? {} : { note: prior.note }),
    };
    if (!isAcceptanceItem(item)) return { ok: false, message: ITEM_LIMITS };
    items.push(applyEvidenceGate(item, input.notes));
  }
  return { ok: true, items };
}

/** A finding as the reviewer reported it, open; clipped by UTF-16 length and never dropped. */
export function readFinding(reported: ReportedFinding): ModelPartnerFindingItem | null {
  let summary = reported.summary.trim().slice(0, 300);
  // Do not cut an emoji surrogate pair in half; Schema length is UTF-16 code units.
  if (/[\uD800-\uDBFF]$/.test(summary)) summary = summary.slice(0, -1);
  summary = summary.trim();
  if (summary === "") return null;
  const finding: ModelPartnerFindingItem = {
    summary,
    severity: reported.severity,
    dimension: reported.dimension,
    status: "open",
  };
  return isFindingItem(finding) ? finding : null;
}

/**
 * What the review still stands behind: an open finding the review no longer reports is resolved,
 * one it reports again stays open under what it now says, and a new one opens.
 */
export function mergeFindings(
  previous: ReadonlyArray<ModelPartnerFindingItem>,
  reported: ReadonlyArray<ModelPartnerFindingItem>,
): ReadonlyArray<ModelPartnerFindingItem> {
  // One summary reported at several severities stays blocking: a repeat cannot lower it.
  const bySummary = new Map<string, ModelPartnerFindingItem>();
  for (const finding of reported) {
    const prior = bySummary.get(finding.summary);
    bySummary.set(
      finding.summary,
      prior !== undefined && prior.severity === "blocking" ? prior : finding,
    );
  }
  const again = new Map(bySummary);
  const uniqueReported = Array.from(bySummary.values());
  const known = new Set(previous.map((finding) => finding.summary));
  const merged = previous.map((finding): ModelPartnerFindingItem => {
    const repeat = again.get(finding.summary);
    if (repeat !== undefined) return repeat;
    return finding.status === "open" ? { ...finding, status: "resolved" } : finding;
  });
  const added: Array<ModelPartnerFindingItem> = [];
  for (const finding of uniqueReported) {
    if (known.has(finding.summary)) continue;
    known.add(finding.summary);
    added.push(finding);
  }
  const all = [...merged, ...added];
  // The oldest resolved findings go first when a long review history fills the list.
  let evict = all.length - MAX_ACCEPTANCE_FINDINGS;
  return evict <= 0
    ? all
    : all.filter((finding) => {
        if (evict > 0 && finding.status === "resolved") {
          evict -= 1;
          return false;
        }
        return true;
      });
}

/** A prototype comparison clipped to 300 UTF-16 units without dropping or splitting a mismatch. */
export function readPrototypeReview(
  input: ModelPartnerPrototypeReviewInput,
  checkedAt: string,
):
  | {
      readonly ok: true;
      readonly review: ModelPartnerPrototypeReview;
      readonly shortened: boolean;
    }
  | { readonly ok: false; readonly message: string } {
  let shortened = false;
  const clip = (text: string): string => {
    let clipped = text.slice(0, 300);
    if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
    return clipped.trim();
  };
  const mismatches: Array<ModelPartnerPrototypeMismatch> = [];
  for (const mismatch of input.mismatches) {
    const description = clip(mismatch.description);
    if (description === "") {
      return {
        ok: false,
        message: "Each prototype mismatch needs a non-empty description (at most 300 characters).",
      };
    }
    if (description !== mismatch.description) shortened = true;
    mismatches.push({ blocking: mismatch.blocking, description });
  }
  const note = input.note === undefined ? undefined : clip(input.note);
  if (input.note !== undefined && note !== input.note) shortened = true;
  const review: ModelPartnerPrototypeReview = {
    verdict: input.verdict,
    mismatches,
    ...(note === undefined || note === "" ? {} : { note }),
    checkedAt,
  };
  return isPrototypeReview(review)
    ? { ok: true, review, shortened }
    : { ok: false, message: "Invalid prototype review." };
}

/** True only when an independent model reviewer passed the whole list with nothing blocking left. */
export function computeIndependentReviewPassed(input: {
  readonly reviewer: ModelPartnerRoleTarget | null;
  readonly reviewVerdict: ModelPartnerAcceptanceSnapshot["reviewVerdict"];
  readonly findings: ReadonlyArray<ModelPartnerFindingItem>;
  readonly items: ReadonlyArray<ModelPartnerAcceptanceItem>;
  readonly prototypeReview?: ModelPartnerPrototypeReview | undefined;
}): boolean {
  const prototype = input.prototypeReview;
  const prototypePassed =
    prototype === undefined ||
    ((prototype.verdict === "match" || prototype.verdict === "minor_diff") &&
      !prototype.mismatches.some((mismatch) => mismatch.blocking));
  return (
    input.reviewer?.kind === "model" &&
    input.reviewVerdict === "pass" &&
    !input.findings.some(
      (finding) => finding.severity === "blocking" && finding.status === "open",
    ) &&
    input.items.length > 0 &&
    input.items.every((item) => item.status === "pass") &&
    prototypePassed
  );
}

/** The stored snapshot, with its pass recomputed; null when a field is too long to store. */
export function buildSnapshot(input: {
  readonly items: ReadonlyArray<ModelPartnerAcceptanceItem>;
  readonly findings: ReadonlyArray<ModelPartnerFindingItem>;
  readonly reviewVerdict: ModelPartnerAcceptanceSnapshot["reviewVerdict"];
  readonly prototypeNote: string | undefined;
  readonly prototypeHash?: string | undefined;
  readonly prototypeReview?: ModelPartnerPrototypeReview | undefined;
  readonly reviewer: ModelPartnerRoleTarget | null;
  readonly updatedAt: string;
}): ModelPartnerAcceptanceSnapshot | null {
  const snapshot: ModelPartnerAcceptanceSnapshot = {
    items: input.items,
    findings: input.findings,
    independentReviewPassed: computeIndependentReviewPassed({
      reviewer: input.reviewer,
      reviewVerdict: input.reviewVerdict,
      findings: input.findings,
      items: input.items,
      ...(input.prototypeReview === undefined ? {} : { prototypeReview: input.prototypeReview }),
    }),
    ...(input.reviewVerdict === undefined ? {} : { reviewVerdict: input.reviewVerdict }),
    ...(input.prototypeNote === undefined ? {} : { prototypeNote: input.prototypeNote }),
    ...(input.prototypeHash === undefined ? {} : { prototypeHash: input.prototypeHash }),
    ...(input.prototypeReview === undefined ? {} : { prototypeReview: input.prototypeReview }),
    updatedAt: input.updatedAt,
  };
  return isSnapshot(snapshot) ? snapshot : null;
}

/** A task the server started as the partner's review, which a snapshot can be shown on. */
export const isPartnerReviewTask = (
  subagent: Pick<OrchestrationV2Subagent, "partnerPurpose" | "childThreadId">,
): boolean => subagent.partnerPurpose === "review" && subagent.childThreadId !== null;
