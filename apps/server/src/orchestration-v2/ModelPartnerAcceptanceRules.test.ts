import { describe, expect, it } from "vite-plus/test";

import {
  MAX_ACCEPTANCE_FINDINGS,
  applyEvidenceGate,
  buildSnapshot,
  computeIndependentReviewPassed,
  computeRedesignRequired,
  isPartnerReviewTask,
  levelRank,
  mergeDraftItems,
  mergeFindings,
  parseFinding,
  readFinding,
  readPrototypeReview,
} from "./ModelPartnerAcceptanceRules.ts";

import type {
  ModelPartnerAcceptanceItem,
  ModelPartnerFindingItem,
  ModelPartnerPrototypeReview,
} from "@t3tools/contracts/modelPartner";

const item = (overrides: Partial<ModelPartnerAcceptanceItem> & { readonly id: string }) => ({
  text: `Check ${overrides.id}`,
  origin: "user" as const,
  requiredLevel: "L1" as const,
  status: "pending" as const,
  ...overrides,
});
const finding = (
  summary: string,
  severity: "blocking" | "non_blocking" = "blocking",
  status: "open" | "resolved" = "open",
) => ({ summary, severity, dimension: "code" as const, status });
const reviewer = {
  kind: "model",
  selection: { instanceId: "codex" as never, model: "r" },
} as const;
const draft = (id: string, requiredLevel: "L1" | "L3" = "L1") => ({
  id,
  text: `Check ${id}`,
  origin: "user" as const,
  requiredLevel,
});

describe("model partner acceptance rules", () => {
  it("orders the evidence levels from a bare claim to an end-to-end check", () => {
    expect(levelRank).toEqual({ L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 });
  });

  it("keeps a pass unverified when its evidence is below what the item requires", () => {
    const notes: Array<string> = [];
    const weak = applyEvidenceGate(
      item({ id: "R1", requiredLevel: "L3", status: "pass", evidenceLevel: "L1" }),
      notes,
    );
    expect(weak.status).toBe("unverified");
    expect(notes).toEqual(["R1 requires L3 evidence but got L1; kept unverified."]);
    // No evidence at all, or a bare claim, never passes either.
    expect(applyEvidenceGate(item({ id: "R2", status: "pass" }), notes).status).toBe("unverified");
    expect(
      applyEvidenceGate(
        item({ id: "R3", requiredLevel: "L0", status: "pass", evidenceLevel: "L0" }),
        notes,
      ).status,
    ).toBe("unverified");
    expect(notes).toHaveLength(3);
    // Enough evidence passes, and a failure or an unverified item is left as reported.
    expect(
      applyEvidenceGate(
        item({ id: "R4", requiredLevel: "L3", status: "pass", evidenceLevel: "L4" }),
        notes,
      ).status,
    ).toBe("pass");
    expect(applyEvidenceGate(item({ id: "R5", status: "fail" }), notes).status).toBe("fail");
    expect(notes).toHaveLength(3);
  });

  it("keeps the verdict of an item the Lead lists again, and starts a new one pending", () => {
    const notes: Array<string> = [];
    const previous = [
      item({ id: "R1", status: "fail", evidenceLevel: "L2", evidenceSource: "reviewer_self" }),
      item({ id: "R2", status: "pass", evidenceLevel: "L2", evidenceSource: "lead_report" }),
    ];
    const merged = mergeDraftItems({
      drafts: [
        { ...draft("R1"), text: "Delete the row (reworded)" },
        { ...draft("R2"), requiredLevel: "L3" },
        draft("R3"),
      ],
      previous,
      notes,
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    // A reworded item keeps its failure: resending the list cannot clear it.
    expect(merged.items[0]).toMatchObject({
      id: "R1",
      text: "Delete the row (reworded)",
      status: "fail",
      evidenceLevel: "L2",
      evidenceSource: "reviewer_self",
    });
    // A raised requirement makes an earlier pass fall back to unverified.
    expect(merged.items[1]).toMatchObject({ id: "R2", requiredLevel: "L3", status: "unverified" });
    expect(merged.items[2]).toMatchObject({ id: "R3", status: "pending" });
    expect(notes).toEqual(["R2 requires L3 evidence but got L2; kept unverified."]);
  });

  it("refuses an empty list, duplicate ids and fields that cannot be stored", () => {
    const notes: Array<string> = [];
    expect(mergeDraftItems({ drafts: [], previous: [], notes })).toMatchObject({ ok: false });
    expect(
      mergeDraftItems({ drafts: [draft("R1"), draft(" R1 ")], previous: [], notes }),
    ).toMatchObject({ ok: false, message: "Acceptance item ids must be non-empty and unique." });
    expect(
      mergeDraftItems({ drafts: [{ ...draft("x".repeat(25)) }], previous: [], notes }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("max 24 chars") });
    expect(
      mergeDraftItems({ drafts: [{ ...draft("R1"), text: "t".repeat(301) }], previous: [], notes }),
    ).toMatchObject({ ok: false });
    expect(readFinding({ summary: "  ", severity: "blocking", dimension: "code" })).toBeNull();
    expect(
      readFinding({ summary: " Off by one ", severity: "blocking", dimension: "code" }),
    ).toEqual(finding("Off by one"));
  });

  it("keeps omitted blockers and findingId items open, closes legacy non-blocking omissions, and resolves explicitly with reproduction", () => {
    const previous: ReadonlyArray<ModelPartnerFindingItem> = [
      finding("Delete misses the second row"),
      finding("Button clipped", "non_blocking"),
      finding("Omitted legacy nit", "non_blocking"),
      { ...finding("Tracked nit", "non_blocking"), findingId: "NIT-1" },
      { ...finding("Old issue", "blocking", "resolved"), stalledRounds: 2 },
    ];
    const notes: Array<string> = [];
    const next = mergeFindings({
      previous,
      reported: [
        finding("Button clipped", "blocking"),
        finding("Old issue"),
        finding("New regression"),
      ],
      canIncrementStalled: false,
      notes,
    });
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.findings).toEqual([
      finding("Delete misses the second row"),
      { ...finding("Button clipped", "blocking", "open"), relation: "persists" },
      finding("Omitted legacy nit", "non_blocking", "resolved"),
      { ...finding("Tracked nit", "non_blocking"), findingId: "NIT-1" },
      { ...finding("Old issue", "blocking", "open"), relation: "regression", stalledRounds: 0 },
      finding("New regression"),
    ]);
    expect(notes.some((note) => note.includes("Delete misses the second row"))).toBe(true);
    expect(notes.some((note) => note.includes("NIT-1"))).toBe(true);

    // Explicit resolution requires non-empty reproduction evidence.
    const noRepro = mergeFindings({
      previous: next.findings,
      reported: [
        {
          summary: "Delete misses the second row",
          severity: "blocking",
          dimension: "code",
          status: "resolved",
          relation: "resolved",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(noRepro.ok).toBe(false);

    const resolved = mergeFindings({
      previous: next.findings,
      reported: [
        {
          findingId: "DEL-1",
          summary: "Delete misses the second row",
          severity: "blocking",
          dimension: "code",
          status: "resolved",
          relation: "resolved",
          reproduction: "Ran delete test for multi-row selection: passed",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.findings[0]).toEqual({
      findingId: "DEL-1",
      summary: "Delete misses the second row",
      severity: "blocking",
      dimension: "code",
      status: "resolved",
      relation: "resolved",
      reproduction: "Ran delete test for multi-row selection: passed",
      stalledRounds: 0,
    });

    expect(
      mergeFindings({ previous: [], reported: [], canIncrementStalled: false, notes: [] }),
    ).toEqual({ ok: true, findings: [] });
  });

  it("passes an independent review only on every condition together", () => {
    const pass = item({ id: "R1", status: "pass", evidenceLevel: "L1" });
    const verdict = {
      reviewer,
      reviewVerdict: "pass" as const,
      findings: [],
      items: [pass],
    };
    expect(computeIndependentReviewPassed(verdict)).toBe(true);
    // An empty list never passes, so clearing failed items cannot launder a pass.
    expect(computeIndependentReviewPassed({ ...verdict, items: [] })).toBe(false);
    expect(computeIndependentReviewPassed({ ...verdict, reviewer: null })).toBe(false);
    expect(computeIndependentReviewPassed({ ...verdict, reviewer: { kind: "lead" } })).toBe(false);
    expect(computeIndependentReviewPassed({ ...verdict, reviewVerdict: "changes_needed" })).toBe(
      false,
    );
    expect(computeIndependentReviewPassed({ ...verdict, reviewVerdict: undefined })).toBe(false);
    expect(
      computeIndependentReviewPassed({ ...verdict, findings: [finding("Race on save")] }),
    ).toBe(false);
    expect(
      computeIndependentReviewPassed({
        ...verdict,
        findings: [finding("Race on save", "blocking", "resolved"), finding("Nit", "non_blocking")],
      }),
    ).toBe(true);
    expect(
      computeIndependentReviewPassed({
        ...verdict,
        items: [pass, item({ id: "R2", status: "pending" })],
      }),
    ).toBe(false);
  });

  it("builds a snapshot that recomputes its pass, and refuses one too large to store", () => {
    const snapshot = buildSnapshot({
      items: [item({ id: "R1", status: "pass", evidenceLevel: "L1" })],
      findings: [],
      reviewVerdict: "pass",
      prototypeNote: undefined,
      reviewer,
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(snapshot).toMatchObject({ independentReviewPassed: true, reviewVerdict: "pass" });
    expect(snapshot).not.toHaveProperty("prototypeNote");
    expect(
      buildSnapshot({
        items: [],
        findings: [],
        reviewVerdict: undefined,
        prototypeNote: "n".repeat(301),
        reviewer,
        updatedAt: "2026-12-25T00:00:00.000Z",
      }),
    ).toBeNull();
  });

  it("gates independent review on prototype verdict and blocking mismatches when given", () => {
    const pass = item({ id: "R1", status: "pass", evidenceLevel: "L1" });
    const base = {
      reviewer,
      reviewVerdict: "pass" as const,
      findings: [],
      items: [pass],
    };
    const proto = (
      verdict: ModelPartnerPrototypeReview["verdict"],
      mismatches: ReadonlyArray<{ blocking: boolean; description: string }> = [],
    ): ModelPartnerPrototypeReview => ({
      verdict,
      mismatches: [...mismatches],
      checkedAt: "2026-12-25T00:00:00.000Z",
    });

    expect(computeIndependentReviewPassed(base)).toBe(true);
    expect(computeIndependentReviewPassed({ ...base, prototypeReview: proto("match") })).toBe(true);
    expect(
      computeIndependentReviewPassed({
        ...base,
        prototypeReview: proto("minor_diff", [
          { blocking: false, description: "4px spacing difference" },
        ]),
      }),
    ).toBe(true);
    expect(
      computeIndependentReviewPassed({
        ...base,
        prototypeReview: proto("minor_diff", [{ blocking: true, description: "Clipped button" }]),
      }),
    ).toBe(false);
    expect(
      computeIndependentReviewPassed({
        ...base,
        prototypeReview: proto("match", [{ blocking: true, description: "Missing control" }]),
      }),
    ).toBe(false);
    expect(
      computeIndependentReviewPassed({ ...base, prototypeReview: proto("major_mismatch") }),
    ).toBe(false);
    expect(computeIndependentReviewPassed({ ...base, prototypeReview: proto("unverified") })).toBe(
      false,
    );
  });

  it("clips prototype mismatch and note text safely and refuses blank descriptions", () => {
    const mixed = readPrototypeReview(
      {
        verdict: "minor_diff",
        mismatches: [{ blocking: true, description: "a".repeat(299) + "😀" }],
        note: "n".repeat(320),
      },
      "2026-12-25T01:02:03.000Z",
    );
    expect(mixed.ok).toBe(true);
    if (!mixed.ok) return;
    expect(mixed.shortened).toBe(true);
    expect(mixed.review.checkedAt).toBe("2026-12-25T01:02:03.000Z");
    expect(mixed.review.mismatches[0]?.description).toBe("a".repeat(299));
    expect(mixed.review.mismatches[0]?.blocking).toBe(true);
    expect(mixed.review.note).toBe("n".repeat(300));

    const emojis = readPrototypeReview(
      {
        verdict: "major_mismatch",
        mismatches: [{ blocking: false, description: "😀".repeat(200) }],
      },
      "2026-12-25T01:02:03.000Z",
    );
    expect(emojis.ok && emojis.review.mismatches[0]?.description.length).toBe(300);

    const blank = readPrototypeReview(
      { verdict: "match", mismatches: [{ blocking: false, description: "   " }] },
      "2026-12-25T01:02:03.000Z",
    );
    expect(blank.ok).toBe(false);
  });

  it("recognizes only a local task the server started as the partner's review", () => {
    expect(
      isPartnerReviewTask({ partnerPurpose: "review", childThreadId: "thread:r" as never }),
    ).toBe(true);
    expect(isPartnerReviewTask({ partnerPurpose: "review", childThreadId: null })).toBe(false);
    expect(isPartnerReviewTask({ partnerPurpose: "implement", childThreadId: null })).toBe(false);
    expect(isPartnerReviewTask({ childThreadId: null })).toBe(false);
  });
});

describe("finding normalization never drops or lowers blockers", () => {
  it("clips long summaries while keeping the blocking finding open, and keeps higher severity on duplicates", () => {
    const longText = "阻断：".repeat(120) + " end";
    const clipped = readFinding({ summary: longText, severity: "blocking", dimension: "code" });
    expect(clipped).not.toBeNull();
    expect(clipped?.severity).toBe("blocking");
    expect(clipped?.status).toBe("open");
    expect(Array.from(clipped?.summary ?? "").length).toBeLessThanOrEqual(300);

    expect(readFinding({ summary: "   ", severity: "blocking", dimension: "code" })).toBeNull();

    // Two reports share a summary; the non-blocking one arrives later and must not lower it.
    const merged = mergeFindings({
      previous: [],
      reported: [
        readFinding({ summary: "race on save", severity: "blocking", dimension: "code" })!,
        readFinding({ summary: "race on save", severity: "non_blocking", dimension: "code" })!,
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.findings).toHaveLength(1);
    expect(merged.findings[0]?.severity).toBe("blocking");
  });

  it("matches case-sensitive findingId across rewordings, separates duplicate summaries, and refuses ambiguities or conflicts", () => {
    const reworded = mergeFindings({
      previous: [{ ...finding("Original wording"), findingId: "F1", stalledRounds: 0 }],
      reported: [
        {
          ...finding("Completely different wording"),
          findingId: "F1",
          severity: "non_blocking",
          relation: "persists",
        },
        { ...finding("Original wording"), findingId: "f1" },
      ],
      canIncrementStalled: true,
      notes: [],
    });
    expect(reworded.ok).toBe(true);
    if (!reworded.ok) return;
    expect(reworded.findings).toHaveLength(2);
    expect(reworded.findings[0]).toMatchObject({
      findingId: "F1",
      summary: "Completely different wording",
      severity: "blocking",
      status: "open",
      relation: "persists",
      stalledRounds: 1,
    });
    expect(reworded.findings[1]).toMatchObject({
      findingId: "f1",
      summary: "Original wording",
      status: "open",
    });

    // Two distinct findingIds with identical summaries stay separate; ID-less repeat is ambiguous.
    const dupIds = mergeFindings({
      previous: [],
      reported: [
        { ...finding("Duplicate summary"), findingId: "A1" },
        { ...finding("Duplicate summary"), findingId: "A2" },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(dupIds.ok).toBe(true);
    if (!dupIds.ok) return;
    expect(dupIds.findings).toHaveLength(2);
    const ambiguous = mergeFindings({
      previous: dupIds.findings,
      reported: [finding("Duplicate summary")],
      canIncrementStalled: false,
      notes: [],
    });
    expect(ambiguous.ok).toBe(false);

    // Conflicting resolved + open on the same identity refuses the whole report.
    const conflict = mergeFindings({
      previous: dupIds.findings,
      reported: [
        { ...finding("Duplicate summary"), findingId: "A1", relation: "persists" },
        {
          ...finding("Duplicate summary", "blocking", "resolved"),
          findingId: "A1",
          relation: "resolved",
          reproduction: "Verified fixed",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(conflict.ok).toBe(false);

    // Unknown identity with resolved or persists is refused.
    expect(
      mergeFindings({
        previous: [],
        reported: [{ ...finding("Missing"), findingId: "GHOST", relation: "persists" }],
        canIncrementStalled: false,
        notes: [],
      }).ok,
    ).toBe(false);
    expect(
      mergeFindings({
        previous: [],
        reported: [
          {
            ...finding("Missing", "blocking", "resolved"),
            findingId: "GHOST",
            relation: "resolved",
            reproduction: "Verified",
          },
        ],
        canIncrementStalled: false,
        notes: [],
      }).ok,
    ).toBe(false);

    // Two distinct findingIds cannot both take over one legacy item without findingId.
    const ambiguousTakeover = mergeFindings({
      previous: [finding("Legacy issue")],
      reported: [
        { ...finding("Legacy issue"), findingId: "T1" },
        { ...finding("Legacy issue"), findingId: "T2" },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(ambiguousTakeover.ok).toBe(false);

    // Legacy takeover and a separate item cannot share the same findingId in one report.
    const idTakeoverResolveThenNew = mergeFindings({
      previous: [finding("A")],
      reported: [
        {
          ...finding("A", "blocking", "resolved"),
          findingId: "F",
          relation: "resolved",
          reproduction: "Verified fixed",
        },
        { ...finding("B"), findingId: "F", relation: "new" },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(idTakeoverResolveThenNew.ok).toBe(false);

    const idTakeoverNewThenResolve = mergeFindings({
      previous: [finding("A")],
      reported: [
        { ...finding("B"), findingId: "F", relation: "new" },
        {
          ...finding("A", "blocking", "resolved"),
          findingId: "F",
          relation: "resolved",
          reproduction: "Verified fixed",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(idTakeoverNewThenResolve.ok).toBe(false);

    const idTakeoverTwoLegacy = mergeFindings({
      previous: [finding("A"), finding("B")],
      reported: [
        { ...finding("A"), findingId: "F" },
        { ...finding("B"), findingId: "F" },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(idTakeoverTwoLegacy.ok).toBe(false);

    const idTakeoverOpenAndNew = mergeFindings({
      previous: [finding("A")],
      reported: [
        { ...finding("A"), findingId: "F" },
        { ...finding("B"), findingId: "F", relation: "new" },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(idTakeoverOpenAndNew.ok).toBe(false);

    const corruptedPreviousDup = mergeFindings({
      previous: [
        { ...finding("A"), findingId: "F" },
        { ...finding("B"), findingId: "F" },
      ],
      reported: [],
      canIncrementStalled: false,
      notes: [],
    });
    expect(corruptedPreviousDup.ok).toBe(false);
  });

  it("refuses mixed ID-less and findingId creation for the same summary and avoids deadlocks closing legacy items", () => {
    // 1. Same-report mixed new items (both orders) must be refused.
    expect(
      mergeFindings({
        previous: [],
        reported: [finding("A"), { ...finding("A"), findingId: "F" }],
        canIncrementStalled: false,
        notes: [],
      }).ok,
    ).toBe(false);
    expect(
      mergeFindings({
        previous: [],
        reported: [{ ...finding("A"), findingId: "F" }, finding("A")],
        canIncrementStalled: false,
        notes: [],
      }).ok,
    ).toBe(false);

    // 2a. Mixed history [anon A (open), F/A (open)]: resolve F first, then close anon A by summary.
    const mixedHistory: ReadonlyArray<ModelPartnerFindingItem> = [
      finding("A"),
      { ...finding("A"), findingId: "F" },
    ];
    const afterResolveF = mergeFindings({
      previous: mixedHistory,
      reported: [
        {
          ...finding("A", "blocking", "resolved"),
          findingId: "F",
          relation: "resolved",
          reproduction: "Verified F fixed",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(afterResolveF.ok).toBe(true);
    if (!afterResolveF.ok) return;
    expect(afterResolveF.findings[0]?.findingId).toBeUndefined();
    expect(afterResolveF.findings[0]?.status).toBe("open");
    expect(afterResolveF.findings[1]?.findingId).toBe("F");
    expect(afterResolveF.findings[1]?.status).toBe("resolved");

    const afterResolveAnon = mergeFindings({
      previous: afterResolveF.findings,
      reported: [
        {
          ...finding("A", "blocking", "resolved"),
          relation: "resolved",
          reproduction: "Verified anon A fixed",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(afterResolveAnon.ok).toBe(true);
    if (!afterResolveAnon.ok) return;
    expect(afterResolveAnon.findings[0]?.status).toBe("resolved");
    expect(afterResolveAnon.findings[1]?.status).toBe("resolved");

    // 2b. Mixed history while F/A is still open: a new findingId G can take over and close anon A.
    const takeoverCloseAnon = mergeFindings({
      previous: mixedHistory,
      reported: [
        {
          ...finding("A", "blocking", "resolved"),
          findingId: "G",
          relation: "resolved",
          reproduction: "Verified anon A fixed via takeover",
        },
      ],
      canIncrementStalled: false,
      notes: [],
    });
    expect(takeoverCloseAnon.ok).toBe(true);
    if (!takeoverCloseAnon.ok) return;
    expect(takeoverCloseAnon.findings[0]?.findingId).toBe("G");
    expect(takeoverCloseAnon.findings[0]?.status).toBe("resolved");
    expect(takeoverCloseAnon.findings[1]?.findingId).toBe("F");
    expect(takeoverCloseAnon.findings[1]?.status).toBe("open");

    // 3. [F1/Same (open), F2/Same (open)] remains ambiguous for ID-less reports.
    expect(
      mergeFindings({
        previous: [
          { ...finding("Same"), findingId: "F1" },
          { ...finding("Same"), findingId: "F2" },
        ],
        reported: [
          {
            ...finding("Same", "blocking", "resolved"),
            relation: "resolved",
            reproduction: "Ambiguous",
          },
        ],
        canIncrementStalled: false,
        notes: [],
      }).ok,
    ).toBe(false);
  });

  it("clips reproduction safely, evicts only oldest resolved findings, and gates redesignRequired", () => {
    const parsedRepro = parseFinding({
      findingId: "R1",
      summary: "Crash",
      severity: "blocking",
      dimension: "code",
      relation: "resolved",
      reproduction: `${"a".repeat(199)}😀`,
    });
    expect(parsedRepro.ok).toBe(true);
    if (!parsedRepro.ok) return;
    expect(parsedRepro.reproductionShortened).toBe(true);
    expect(parsedRepro.finding.reproduction).toBe("a".repeat(199));

    // Resolved without reproduction is refused at parse time too.
    expect(
      parseFinding({
        summary: "Crash",
        severity: "blocking",
        dimension: "code",
        relation: "resolved",
        reproduction: "   ",
      }).ok,
    ).toBe(false);

    // 58 open + 2 resolved + 1 new open => evicts 1 oldest resolved and keeps 60.
    const twoResolved: ReadonlyArray<ModelPartnerFindingItem> = [
      { ...finding("old-1", "blocking", "resolved"), findingId: "OLD-1" },
      { ...finding("old-2", "blocking", "resolved"), findingId: "OLD-2" },
    ];
    const openFiftyEight: ReadonlyArray<ModelPartnerFindingItem> = Array.from(
      { length: MAX_ACCEPTANCE_FINDINGS - 2 },
      (_, idx) => ({ ...finding(`open-${idx}`), findingId: `O-${idx}` }),
    );
    const evicted = mergeFindings({
      previous: [...twoResolved, ...openFiftyEight],
      reported: [{ ...finding("open-extra"), findingId: "O-EXTRA" }],
      canIncrementStalled: false,
      notes: [],
    });
    expect(evicted.ok).toBe(true);
    if (!evicted.ok) return;
    expect(evicted.findings).toHaveLength(MAX_ACCEPTANCE_FINDINGS);
    expect(evicted.findings.some((f) => f.findingId === "OLD-1")).toBe(false);
    expect(evicted.findings.some((f) => f.findingId === "OLD-2")).toBe(true);

    // 60 open + 1 new open => refused rather than dropping an open blocker.
    const allOpen = [
      ...openFiftyEight,
      { ...finding("open-59"), findingId: "O-59" },
      { ...finding("open-60"), findingId: "O-60" },
    ];
    const overflow = mergeFindings({
      previous: allOpen,
      reported: [{ ...finding("open-61"), findingId: "O-61" }],
      canIncrementStalled: false,
      notes: [],
    });
    expect(overflow.ok).toBe(false);

    // redesignRequired threshold defaults to 2 and blocks independentReviewPassed.
    const stalled = [{ ...finding("Looping blocker"), findingId: "ST-1", stalledRounds: 2 }];
    expect(computeRedesignRequired(stalled, null)).toBe(true);
    expect(computeRedesignRequired(stalled, 3)).toBe(false);
    expect(
      computeIndependentReviewPassed({
        reviewer,
        reviewVerdict: "pass",
        findings: [],
        items: [item({ id: "R1", status: "pass", evidenceLevel: "L1" })],
        redesignRequired: true,
      }),
    ).toBe(false);
  });

  it("clips by UTF-16 length without cutting an emoji surrogate pair, matching Schema length", () => {
    // 301 emojis = 602 UTF-16 code units: slicing by code units alone would leave a lone surrogate.
    const emojis = readFinding({
      summary: "😀".repeat(301),
      severity: "blocking",
      dimension: "code",
    });
    expect(emojis).not.toBeNull();
    expect(emojis?.summary.length).toBeLessThanOrEqual(300);
    const lastCp =
      Array.from(emojis?.summary ?? "")
        .at(-1)
        ?.codePointAt(0) ?? 0;
    expect(lastCp).toBeGreaterThan(0xffff);

    // 299 ASCII + emoji straddles the 300 boundary: half a surrogate is stripped cleanly.
    const mixed = readFinding({
      summary: "a".repeat(299) + "😀",
      severity: "blocking",
      dimension: "code",
    });
    expect(mixed?.summary).toBe("a".repeat(299));
    expect(
      buildSnapshot({
        items: [],
        findings: [mixed!],
        reviewVerdict: "changes_needed",
        prototypeNote: undefined,
        reviewer,
        updatedAt: "2026-12-25T00:00:00.000Z",
      }),
    ).not.toBeNull();
  });
});

describe("prototypeHash on snapshots", () => {
  it("passes prototypeHash through buildSnapshot and never passes an unavailable review", () => {
    const base = {
      items: [item({ id: "R1", status: "pass", evidenceLevel: "L2" })],
      findings: [],
      reviewer,
      updatedAt: "2026-12-25T00:00:00.000Z",
    };
    const snapshot = buildSnapshot({
      ...base,
      reviewVerdict: "unavailable",
      prototypeNote: undefined,
      prototypeHash: "abc123hash",
    });
    expect(snapshot?.prototypeHash).toBe("abc123hash");
    expect(snapshot?.reviewVerdict).toBe("unavailable");
    expect(snapshot?.independentReviewPassed).toBe(false);
    const kept = buildSnapshot({
      ...base,
      reviewVerdict: undefined,
      prototypeNote: undefined,
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(kept && "prototypeHash" in kept).toBe(false);
  });
});
