import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestratorMcpPartnerDraftItem,
  OrchestratorMcpPartnerTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ModelPartnerAcceptanceItem,
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerFindingId,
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
export const DEFAULT_MAX_STALLED_ROUNDS = 2;

const isAcceptanceItem = Schema.is(ModelPartnerAcceptanceItem);
const isFindingId = Schema.is(ModelPartnerFindingId);
const isFindingItem = Schema.is(ModelPartnerFindingItem);
const isSnapshot = Schema.is(ModelPartnerAcceptanceSnapshot);
const isPrototypeReview = Schema.is(ModelPartnerPrototypeReview);

const clipText = (raw: string, maxLength: number): string => {
  let clipped = raw.trim().slice(0, maxLength);
  // Do not cut an emoji surrogate pair in half; Schema length is UTF-16 code units.
  if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
  return clipped.trim();
};

const findingLabel = (finding: Pick<ModelPartnerFindingItem, "findingId" | "summary">): string =>
  finding.findingId ?? `"${finding.summary}"`;

export const stalledBlockingFindings = (
  findings: ReadonlyArray<ModelPartnerFindingItem>,
  maxStalledRounds: number | null | undefined,
): ReadonlyArray<ModelPartnerFindingItem> => {
  const threshold = maxStalledRounds ?? DEFAULT_MAX_STALLED_ROUNDS;
  return findings.filter(
    (finding) =>
      finding.status === "open" &&
      finding.severity === "blocking" &&
      (finding.stalledRounds ?? 0) >= threshold,
  );
};

export const computeRedesignRequired = (
  findings: ReadonlyArray<ModelPartnerFindingItem>,
  maxStalledRounds: number | null | undefined,
): boolean => stalledBlockingFindings(findings, maxStalledRounds).length > 0;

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

export type ParsedFindingResult =
  | {
      readonly ok: true;
      readonly finding: ModelPartnerFindingItem;
      readonly summaryShortened: boolean;
      readonly reproductionShortened: boolean;
    }
  | { readonly ok: false; readonly message: string };

/** Parses one reported finding, clipping UTF-16 text safely and validating id/resolution proof. */
export function parseFinding(reported: ReportedFinding): ParsedFindingResult {
  const rawFindingId = reported.findingId;
  let findingId: string | undefined;
  if (rawFindingId !== undefined) {
    findingId = rawFindingId.trim();
    if (!isFindingId(findingId)) {
      return {
        ok: false,
        message: "Each findingId must be 1-48 characters matching ^[A-Za-z0-9][A-Za-z0-9._-]*$.",
      };
    }
  }
  const trimmedSummary = reported.summary.trim();
  const summary = clipText(trimmedSummary, 300);
  if (summary === "") {
    return {
      ok: false,
      message: "Each finding needs a non-empty summary (at most 300 characters).",
    };
  }
  const rawRepro = reported.reproduction?.trim() ?? "";
  const clippedRepro = rawRepro === "" ? "" : clipText(rawRepro, 200);
  const reproduction = clippedRepro === "" ? undefined : clippedRepro;
  const relation = reported.relation;
  if (relation === "resolved" && reproduction === undefined) {
    return {
      ok: false,
      message: "Resolving a finding requires non-empty `reproduction` verification evidence.",
    };
  }
  const finding: ModelPartnerFindingItem = {
    ...(findingId === undefined ? {} : { findingId }),
    summary,
    severity: reported.severity,
    dimension: reported.dimension,
    status: relation === "resolved" ? "resolved" : "open",
    ...(relation === undefined ? {} : { relation }),
    ...(reproduction === undefined ? {} : { reproduction }),
  };
  return isFindingItem(finding)
    ? {
        ok: true,
        finding,
        summaryShortened: summary !== trimmedSummary,
        reproductionShortened: rawRepro !== "" && clippedRepro !== rawRepro,
      }
    : { ok: false, message: "Each finding needs valid fields within length limits." };
}

/** A finding as the reviewer reported it; clipped by UTF-16 length and never dropped. */
export function readFinding(reported: ReportedFinding): ModelPartnerFindingItem | null {
  const parsed = parseFinding(reported);
  return parsed.ok ? parsed.finding : null;
}

const isResolvedReport = (finding: ModelPartnerFindingItem): boolean =>
  finding.relation === "resolved" || finding.status === "resolved";

const combineDuplicateFinding = (
  prior: ModelPartnerFindingItem,
  next: ModelPartnerFindingItem,
):
  | { readonly ok: true; readonly finding: ModelPartnerFindingItem }
  | { readonly ok: false; readonly message: string } => {
  if (isResolvedReport(prior) !== isResolvedReport(next)) {
    return {
      ok: false,
      message: `Conflicting resolved and open reports for finding ${findingLabel(prior)}.`,
    };
  }
  const findingId = prior.findingId ?? next.findingId;
  const base = prior.severity === "blocking" || next.severity !== "blocking" ? prior : next;
  const reproduction =
    base.reproduction ?? (base === prior ? next.reproduction : prior.reproduction);
  return {
    ok: true,
    finding: {
      ...base,
      ...(findingId === undefined ? {} : { findingId }),
      ...(reproduction === undefined ? {} : { reproduction }),
    },
  };
};

/**
 * Merges a review's findings using exact `findingId` or unique normalized summary identity.
 * Open blockers and findings with `findingId` never close by omission.
 */
export function mergeFindings(input: {
  readonly previous: ReadonlyArray<ModelPartnerFindingItem>;
  readonly reported: ReadonlyArray<ModelPartnerFindingItem>;
  readonly canIncrementStalled: boolean;
  readonly notes: Array<string>;
}):
  | { readonly ok: true; readonly findings: ReadonlyArray<ModelPartnerFindingItem> }
  | { readonly ok: false; readonly message: string } {
  const prevById = new Map<string, number>();
  const prevBySummary = new Map<string, Array<number>>();
  const prevLegacyBySummary = new Map<string, Array<number>>();
  for (let index = 0; index < input.previous.length; index += 1) {
    const prev = input.previous[index]!;
    if (prev.findingId !== undefined) {
      prevById.set(prev.findingId, index);
    } else {
      const legacyIndices = prevLegacyBySummary.get(prev.summary);
      if (legacyIndices === undefined) prevLegacyBySummary.set(prev.summary, [index]);
      else legacyIndices.push(index);
    }
    const summaryIndices = prevBySummary.get(prev.summary);
    if (summaryIndices === undefined) prevBySummary.set(prev.summary, [index]);
    else summaryIndices.push(index);
  }

  const takeoverOwner = new Map<number, string>();
  const newSummaryIdentity = new Map<string, "with_id" | "without_id">();
  const byFindingId = new Map<
    string,
    { readonly groupKey: string; readonly finding: ModelPartnerFindingItem }
  >();
  const grouped = new Map<string, ModelPartnerFindingItem>();
  const resolvedExisting = new Map<number, ModelPartnerFindingItem>();
  const addedKeys: Array<string> = [];

  for (const finding of input.reported) {
    if (isResolvedReport(finding) && (finding.reproduction?.trim() ?? "") === "") {
      return {
        ok: false,
        message: `Resolving finding ${findingLabel(finding)} requires non-empty \`reproduction\` verification evidence.`,
      };
    }

    let matchedIndex: number | undefined;
    let groupKey: string;

    if (finding.findingId !== undefined) {
      const exactIdIndex = prevById.get(finding.findingId);
      if (exactIdIndex !== undefined) {
        matchedIndex = exactIdIndex;
        groupKey = `existing:${exactIdIndex}`;
      } else {
        const legacyMatches = prevLegacyBySummary.get(finding.summary) ?? [];
        const allMatches = prevBySummary.get(finding.summary) ?? [];
        if (legacyMatches.length === 1 && (allMatches.length === 1 || finding.relation !== "new")) {
          const legacyIndex = legacyMatches[0]!;
          const priorOwner = takeoverOwner.get(legacyIndex);
          if (priorOwner !== undefined && priorOwner !== finding.findingId) {
            return {
              ok: false,
              message: `Ambiguous findingId takeover for legacy finding "${finding.summary}".`,
            };
          }
          takeoverOwner.set(legacyIndex, finding.findingId);
          matchedIndex = legacyIndex;
          groupKey = `existing:${legacyIndex}`;
        } else {
          groupKey = `new_id:${finding.findingId}`;
        }
      }
    } else {
      const matches = prevBySummary.get(finding.summary) ?? [];
      if (matches.length > 1) {
        const legacyMatches = prevLegacyBySummary.get(finding.summary) ?? [];
        const singleLegacyWithResolvedIds =
          legacyMatches.length === 1 &&
          matches.every(
            (index) =>
              index === legacyMatches[0] ||
              (input.previous[index]!.findingId !== undefined &&
                input.previous[index]!.status === "resolved"),
          );
        if (singleLegacyWithResolvedIds) {
          matchedIndex = legacyMatches[0]!;
          groupKey = `existing:${matchedIndex}`;
        } else {
          return {
            ok: false,
            message: `Ambiguous finding summary "${finding.summary}": matches multiple findings; provide findingId.`,
          };
        }
      } else if (matches.length === 1) {
        matchedIndex = matches[0]!;
        groupKey = `existing:${matchedIndex}`;
      } else {
        groupKey = `new_summary:${finding.summary}`;
      }
    }

    if (
      matchedIndex === undefined &&
      (finding.relation === "resolved" || finding.relation === "persists")
    ) {
      return {
        ok: false,
        message: `Finding ${findingLabel(finding)} uses relation "${finding.relation}" for an unknown identity.`,
      };
    }

    if (matchedIndex === undefined) {
      const identityKind = finding.findingId !== undefined ? "with_id" : "without_id";
      const priorKind = newSummaryIdentity.get(finding.summary);
      if (priorKind !== undefined && priorKind !== identityKind) {
        return {
          ok: false,
          message: `Ambiguous finding summary "${finding.summary}": cannot report both an ID-less finding and a findingId finding with the same summary in one review.`,
        };
      }
      newSummaryIdentity.set(finding.summary, identityKind);
    }

    if (finding.findingId !== undefined) {
      const priorById = byFindingId.get(finding.findingId);
      if (priorById !== undefined && priorById.groupKey !== groupKey) {
        return {
          ok: false,
          message:
            isResolvedReport(priorById.finding) !== isResolvedReport(finding)
              ? `Conflicting resolved and open reports for finding ${finding.findingId}.`
              : `Duplicate findingId "${finding.findingId}" targets multiple findings in the same report.`,
        };
      }
    }

    const prior = grouped.get(groupKey);
    if (prior !== undefined) {
      const combined = combineDuplicateFinding(prior, finding);
      if (!combined.ok) return combined;
      grouped.set(groupKey, combined.finding);
    } else {
      grouped.set(groupKey, finding);
      if (matchedIndex === undefined) addedKeys.push(groupKey);
    }
    if (finding.findingId !== undefined) {
      byFindingId.set(finding.findingId, { groupKey, finding: grouped.get(groupKey)! });
    }
    if (matchedIndex !== undefined) {
      resolvedExisting.set(matchedIndex, grouped.get(groupKey)!);
    }
  }

  const merged = input.previous.map((prev, index): ModelPartnerFindingItem => {
    const incoming = resolvedExisting.get(index);
    if (incoming === undefined) {
      if (prev.status === "resolved") return prev;
      if (prev.severity === "blocking") {
        input.notes.push(
          `Open blocking finding ${findingLabel(prev)} was omitted and remains open; resolve it explicitly with relation "resolved" and reproduction evidence.`,
        );
        return prev;
      }
      if (prev.findingId !== undefined) {
        input.notes.push(
          `Open finding ${findingLabel(prev)} was omitted and remains open; findings with findingId close only explicitly.`,
        );
        return prev;
      }
      return { ...prev, status: "resolved" };
    }

    const findingId = prev.findingId ?? incoming.findingId;
    if (isResolvedReport(incoming)) {
      const severity =
        prev.severity === "blocking" || incoming.severity === "blocking"
          ? "blocking"
          : "non_blocking";
      return {
        ...(findingId === undefined ? {} : { findingId }),
        summary: incoming.summary,
        severity,
        dimension: incoming.dimension,
        status: "resolved",
        relation: "resolved",
        ...(incoming.reproduction === undefined ? {} : { reproduction: incoming.reproduction }),
        stalledRounds: 0,
      };
    }

    if (prev.status === "resolved") {
      return {
        ...(findingId === undefined ? {} : { findingId }),
        summary: incoming.summary,
        severity: incoming.severity,
        dimension: incoming.dimension,
        status: "open",
        relation: "regression",
        ...(incoming.reproduction === undefined ? {} : { reproduction: incoming.reproduction }),
        stalledRounds: 0,
      };
    }

    let severity = incoming.severity;
    if (prev.severity === "blocking" && incoming.severity === "non_blocking") {
      severity = "blocking";
      input.notes.push(
        `Blocking finding ${findingLabel(prev)} kept as blocking until explicitly resolved.`,
      );
    }
    const stalledRounds =
      prev.severity === "blocking" && input.canIncrementStalled
        ? (prev.stalledRounds ?? 0) + 1
        : prev.stalledRounds;
    const reproduction = incoming.reproduction ?? prev.reproduction;
    return {
      ...(findingId === undefined ? {} : { findingId }),
      summary: incoming.summary,
      severity,
      dimension: incoming.dimension,
      status: "open",
      relation: incoming.relation ?? "persists",
      ...(reproduction === undefined ? {} : { reproduction }),
      ...(stalledRounds === undefined ? {} : { stalledRounds }),
    };
  });

  const added = addedKeys.map((key) => grouped.get(key)!);
  const all = [...merged, ...added];
  // Evict only the oldest resolved findings; never drop an open finding.
  let evict = all.length - MAX_ACCEPTANCE_FINDINGS;
  const retained =
    evict <= 0
      ? all
      : all.filter((finding) => {
          if (evict > 0 && finding.status === "resolved") {
            evict -= 1;
            return false;
          }
          return true;
        });
  if (retained.length > MAX_ACCEPTANCE_FINDINGS) {
    return {
      ok: false,
      message: `Too many open findings (${retained.length}/${MAX_ACCEPTANCE_FINDINGS}); resolve existing findings explicitly before adding more.`,
    };
  }
  const retainedIds = new Set<string>();
  for (const finding of retained) {
    if (finding.findingId === undefined) continue;
    if (retainedIds.has(finding.findingId)) {
      return {
        ok: false,
        message: `Duplicate findingId "${finding.findingId}" in merged findings.`,
      };
    }
    retainedIds.add(finding.findingId);
  }
  return { ok: true, findings: retained };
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
  readonly redesignRequired?: boolean | undefined;
  readonly maxStalledRounds?: number | null | undefined;
}): boolean {
  const prototype = input.prototypeReview;
  const prototypePassed =
    prototype === undefined ||
    ((prototype.verdict === "match" || prototype.verdict === "minor_diff") &&
      !prototype.mismatches.some((mismatch) => mismatch.blocking));
  const redesignRequired =
    input.redesignRequired ?? computeRedesignRequired(input.findings, input.maxStalledRounds);
  return (
    !redesignRequired &&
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
  readonly reviewTaskId?: NodeId | undefined;
  readonly maxStalledRounds?: number | null | undefined;
  readonly redesignRequired?: boolean | undefined;
  readonly prototypeNote: string | undefined;
  readonly prototypeHash?: string | undefined;
  readonly prototypeReview?: ModelPartnerPrototypeReview | undefined;
  readonly reviewer: ModelPartnerRoleTarget | null;
  readonly updatedAt: string;
}): ModelPartnerAcceptanceSnapshot | null {
  const redesignRequired =
    input.redesignRequired ?? computeRedesignRequired(input.findings, input.maxStalledRounds);
  const snapshot: ModelPartnerAcceptanceSnapshot = {
    items: input.items,
    findings: input.findings,
    independentReviewPassed: computeIndependentReviewPassed({
      reviewer: input.reviewer,
      reviewVerdict: input.reviewVerdict,
      findings: input.findings,
      items: input.items,
      redesignRequired,
      ...(input.prototypeReview === undefined ? {} : { prototypeReview: input.prototypeReview }),
    }),
    redesignRequired,
    ...(input.reviewVerdict === undefined ? {} : { reviewVerdict: input.reviewVerdict }),
    ...(input.reviewTaskId === undefined ? {} : { reviewTaskId: input.reviewTaskId }),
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
