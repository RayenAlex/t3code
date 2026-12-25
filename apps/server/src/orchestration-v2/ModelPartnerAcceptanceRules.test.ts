import { describe, expect, it } from "vite-plus/test";

import {
  applyEvidenceGate,
  buildSnapshot,
  computeIndependentReviewPassed,
  isPartnerReviewTask,
  levelRank,
  mergeDraftItems,
  mergeFindings,
  readFinding,
  readPrototypeReview,
} from "./ModelPartnerAcceptanceRules.ts";

import type {
  ModelPartnerAcceptanceItem,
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

  it("resolves an open finding the next review no longer reports and keeps what it repeats", () => {
    const previous = [
      finding("Delete misses the second row"),
      finding("Button clipped", "non_blocking"),
      finding("Old issue", "blocking", "resolved"),
    ];
    const next = mergeFindings(previous, [
      finding("Button clipped", "blocking"),
      finding("Old issue"),
      finding("New regression"),
    ]);
    expect(next).toEqual([
      finding("Delete misses the second row", "blocking", "resolved"),
      finding("Button clipped", "blocking"),
      finding("Old issue"),
      finding("New regression"),
    ]);
    expect(mergeFindings([], [])).toEqual([]);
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
    const merged = mergeFindings(
      [],
      [
        readFinding({ summary: "race on save", severity: "blocking", dimension: "code" })!,
        readFinding({ summary: "race on save", severity: "non_blocking", dimension: "code" })!,
      ],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.severity).toBe("blocking");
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
