export type V7DeliveryOutcome = "verified" | "partial" | "blocked" | "delivered";

export interface V7GoalItem {
  readonly goalId: string;
  readonly description: string;
  readonly safetyProtected: boolean;
  readonly status: "pending" | "verified" | "unverified";
  readonly evidenceSummary?: string;
}

export interface V7LeadReceipt {
  readonly status: "continue" | "ready_for_review" | "blocked";
  readonly commitSha: string;
  readonly workingTreeClean: boolean;
  readonly summary: string;
  readonly remaining: readonly string[];
  readonly nextAction?: string;
}

export interface V7AuditFinding {
  readonly id: string;
  readonly severity: "blocker" | "advisory";
  readonly category: "safety_data" | "requirement_gap" | "regression" | "advisory";
  readonly goalId?: string;
  readonly file?: string;
  readonly summary: string;
  readonly evidence: string;
  readonly safetyProtected: boolean;
}

export interface V7IssueClosureEvidence {
  readonly target: string;
  readonly check: string;
  readonly result: string;
}

export interface V7IssueResolution {
  readonly issueKey: string;
  readonly status: "closed" | "still_open" | "insufficient_evidence";
  readonly note?: string;
  readonly verificationEvidence?: V7IssueClosureEvidence;
}

export interface V7IssueLedgerItem {
  readonly issueKey: string;
  readonly fingerprint: string;
  readonly sourceFindingId: string;
  readonly severity: "blocker" | "advisory";
  readonly category: "safety_data" | "requirement_gap" | "regression" | "advisory";
  readonly goalId?: string;
  readonly file?: string;
  readonly summary: string;
  readonly evidence: string;
  readonly safetyProtected: boolean;
  readonly status: "open" | "closed" | "waived";
  readonly openedAtCycle: number;
  readonly openedAtSha: string;
  readonly lastSeenCycle: number;
  readonly lastSeenSha?: string;
  readonly reworkAttempts: number;
  readonly closedAtSha?: string;
  readonly closureNote?: string;
  readonly waiverReason?: string;
}

export interface V7AuditVerdict {
  readonly verdict: "approved" | "blocked" | "insufficient_evidence";
  readonly reviewedCommitSha: string;
  readonly workingTreeClean: boolean;
  readonly confirmedGoalIds: readonly string[];
  readonly missingGoalIds: readonly string[];
  readonly findings: readonly V7AuditFinding[];
  readonly issueResolutions?: readonly V7IssueResolution[];
  readonly summary: string;
}

export interface V7BaselineCheck {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly cwdRelative?: string;
  readonly timeoutMs: number;
}

export interface V7HostCheckRun {
  readonly checkId: string;
  readonly label: string;
  readonly command: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdoutDigest: string;
  readonly summary: string;
  readonly testStats?: {
    readonly collected: number;
    readonly passed: number;
    readonly skipped: number;
    readonly failed: number;
  };
}

export interface V7GitDiffSummary {
  readonly baseCommitSha: string;
  readonly headSha: string;
  readonly branch: string;
  readonly clean: boolean;
  readonly changedFiles: readonly string[];
  readonly deletedTestFiles: readonly string[];
  readonly modifiedTestConfigFiles: readonly string[];
  readonly diffStat: string;
}

export interface V7HostVerifyResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly snapshot: V7GitDiffSummary;
  readonly runs: readonly V7HostCheckRun[];
  readonly warnings: readonly string[];
}

export interface V7ConvergenceState {
  readonly lastAuditSha?: string;
  readonly lastBlockingIds: readonly string[];
  readonly repeatedBlockingRounds: number;
  readonly evidenceSupplementSha?: string;
  readonly auditCyclesCompleted?: number;
  readonly nextIssueSeq?: number;
  readonly issueLedger?: readonly V7IssueLedgerItem[];
  readonly strategySwitchesUsed?: number;
}

export type V7AuditStopReason =
  | "same_sha_stalled"
  | "no_progress_stalled"
  | "evidence_supplement_exhausted"
  | "evidence_supplement_failed"
  | "audit_budget_exhausted"
  | "lead_budget_exhausted";

export interface V7AuditCycleDecision {
  readonly outcome:
    | "approved"
    | "rework"
    | "switch_lead_strategy"
    | "supplement"
    | "stop_converged";
  readonly blockers: readonly V7AuditFinding[];
  readonly advisories: readonly V7AuditFinding[];
  readonly updatedGoals: readonly V7GoalItem[];
  readonly nextConvergence: V7ConvergenceState;
  readonly openIssues: readonly V7IssueLedgerItem[];
  readonly closedThisRound: readonly V7IssueLedgerItem[];
  readonly newlyOpenedThisRound: readonly V7IssueLedgerItem[];
  readonly stillOpenThisRound: readonly V7IssueLedgerItem[];
  readonly madeProgress: boolean;
  readonly stopReason?: V7AuditStopReason;
  readonly reason: string;
}

export interface V7WaiveIssueResult {
  readonly convergence: V7ConvergenceState;
  readonly waived: boolean;
  readonly rejectedReason?: string;
}

function normalizeV7Sha(sha: string | undefined): string {
  return (sha ?? "").trim().toLowerCase();
}

function isV7BlockingFinding(
  finding: V7AuditFinding,
  safetyGoalIds?: ReadonlySet<string>,
): boolean {
  return (
    finding.severity === "blocker" ||
    isV7ProtectedIssue(finding, safetyGoalIds ?? new Set<string>())
  );
}

const TRIVIAL_CLOSURE_EVIDENCE_RE =
  /^(?:ok|okay|done|pass|passed|fixed|yes|true|n\/a|na|none|verified|confirmed|lgtm|good)$/i;

function isSubstantiveEvidenceField(value: string | undefined): boolean {
  const trimmed = (value ?? "").trim();
  if (trimmed.length < 3) return false;
  return !TRIVIAL_CLOSURE_EVIDENCE_RE.test(trimmed);
}

function hasSubstantiveSafetyClosureProof(resolution: V7IssueResolution | undefined): boolean {
  const ev = resolution?.verificationEvidence;
  if (!ev) return false;
  return (
    isSubstantiveEvidenceField(ev.target) &&
    isSubstantiveEvidenceField(ev.check) &&
    isSubstantiveEvidenceField(ev.result)
  );
}

function formatV7ClosureNote(resolution: V7IssueResolution | undefined): string | undefined {
  if (!resolution) return undefined;
  const ev = resolution.verificationEvidence;
  const note = resolution.note?.trim() ?? "";
  if (
    ev &&
    isSubstantiveEvidenceField(ev.target) &&
    isSubstantiveEvidenceField(ev.check) &&
    isSubstantiveEvidenceField(ev.result)
  ) {
    const structured = `[${ev.target.trim()}] ${ev.check.trim()} -> ${ev.result.trim()}`;
    return note !== "" ? `${structured} (${note})` : structured;
  }
  return note !== "" ? note : undefined;
}

function uniqueSortedStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen].sort();
}

function normalizeV7FileKey(file: string | undefined): string {
  const raw = (file ?? "").trim().toLowerCase().replace(/\\/g, "/");
  return raw.replace(/^\.\//, "").replace(/:\d+(?:[-–]\d+)?$/, "");
}

function normalizeV7OrderedTokens(text: string): string {
  const tokens =
    text
      .trim()
      .toLowerCase()
      .match(/[a-z0-9_]+|[\u4e00-\u9fff]/g) ?? [];
  return tokens.join(" ").slice(0, 240);
}

export function computeV7FindingFingerprint(
  finding: Pick<V7AuditFinding, "category" | "goalId" | "file" | "summary">,
): string {
  const category = finding.category.trim().toLowerCase();
  const goalId = (finding.goalId ?? "").trim().toLowerCase();
  const file = normalizeV7FileKey(finding.file);
  const summaryKey = normalizeV7OrderedTokens(finding.summary);
  return `${category}|${goalId}|${file}|${summaryKey}`;
}

function formatV7IssueKey(seq: number): string {
  return `ISS-${String(seq).padStart(2, "0")}`;
}

function isV7ProtectedIssue(
  item: Pick<V7IssueLedgerItem, "safetyProtected" | "category" | "goalId">,
  safetyGoalIds: ReadonlySet<string>,
): boolean {
  return (
    item.safetyProtected ||
    item.category === "safety_data" ||
    (item.goalId !== undefined && safetyGoalIds.has(item.goalId.trim()))
  );
}

function ledgerItemToV7Finding(item: V7IssueLedgerItem): V7AuditFinding {
  return {
    id: item.sourceFindingId,
    severity: item.severity,
    category: item.category,
    ...(item.goalId !== undefined ? { goalId: item.goalId } : {}),
    ...(item.file !== undefined ? { file: item.file } : {}),
    summary: item.summary,
    evidence: item.evidence,
    safetyProtected: item.safetyProtected,
  };
}

function resolutionPrecedence(status: V7IssueResolution["status"]): number {
  if (status === "still_open") return 3;
  if (status === "insufficient_evidence") return 2;
  return 1;
}

export function normalizeV7Goals(
  rawGoals: readonly {
    readonly goalId: string;
    readonly description: string;
    readonly safetyProtected?: boolean;
    readonly scope?: "target_repository" | "host" | "environment";
  }[],
): {
  readonly targetGoals: readonly V7GoalItem[];
  readonly excludedBoundaryNotes: readonly string[];
} {
  const targetGoals: V7GoalItem[] = [];
  const indexById = new Map<string, number>();
  const excludedBoundaryNotes: string[] = [];

  for (const raw of rawGoals) {
    const goalId = raw.goalId.trim();
    const description = raw.description.trim();
    if (goalId === "" || description === "") continue;
    const scope = raw.scope ?? "target_repository";
    if (scope !== "target_repository") {
      excludedBoundaryNotes.push(`[${goalId}][${scope}] ${description}`);
      continue;
    }
    const existingIndex = indexById.get(goalId);
    if (existingIndex !== undefined) {
      const prev = targetGoals[existingIndex]!;
      targetGoals[existingIndex] = {
        ...prev,
        safetyProtected: prev.safetyProtected || Boolean(raw.safetyProtected),
      };
      continue;
    }
    indexById.set(goalId, targetGoals.length);
    targetGoals.push({
      goalId,
      description,
      safetyProtected: Boolean(raw.safetyProtected),
      status: "pending",
    });
  }

  return { targetGoals, excludedBoundaryNotes };
}

export function invalidateV7GoalsForNewCommit(goals: readonly V7GoalItem[]): readonly V7GoalItem[] {
  return goals.map((goal) => ({
    goalId: goal.goalId,
    description: goal.description,
    safetyProtected: goal.safetyProtected,
    status: "pending",
  }));
}

export function waiveV7LedgerIssue(input: {
  readonly convergence: V7ConvergenceState;
  readonly issueKey: string;
  readonly waiverReason: string;
  readonly goals?: readonly V7GoalItem[];
  readonly allowedIssueKeys: readonly string[];
}): V7WaiveIssueResult {
  const targetKey = input.issueKey.trim().toUpperCase();
  const reason = input.waiverReason.trim();
  if (targetKey === "") {
    return { convergence: input.convergence, waived: false, rejectedReason: "missing_issue_key" };
  }
  if (reason === "") {
    return {
      convergence: input.convergence,
      waived: false,
      rejectedReason: "empty_waiver_reason",
    };
  }
  if (!Array.isArray(input.allowedIssueKeys) || input.allowedIssueKeys.length === 0) {
    return {
      convergence: input.convergence,
      waived: false,
      rejectedReason: "missing_allowed_issue_keys",
    };
  }
  const allowed = new Set(input.allowedIssueKeys.map((k) => k.trim().toUpperCase()));
  if (!allowed.has(targetKey)) {
    return {
      convergence: input.convergence,
      waived: false,
      rejectedReason: "issue_not_submitted",
    };
  }

  const safetyGoalIds = new Set(
    (input.goals ?? []).filter((g) => g.safetyProtected).map((g) => g.goalId.trim()),
  );
  const prevLedger = input.convergence.issueLedger ?? [];
  const targetItem = prevLedger.find((item) => item.issueKey.toUpperCase() === targetKey);
  if (!targetItem || targetItem.status !== "open") {
    return {
      convergence: input.convergence,
      waived: false,
      rejectedReason: "issue_not_open",
    };
  }
  if (isV7ProtectedIssue(targetItem, safetyGoalIds)) {
    return {
      convergence: input.convergence,
      waived: false,
      rejectedReason: "safety_protected_issue",
    };
  }

  const nextLedger: V7IssueLedgerItem[] = prevLedger.map((item) =>
    item.issueKey.toUpperCase() === targetKey
      ? { ...item, status: "waived", waiverReason: reason }
      : item,
  );
  const openFingerprints = uniqueSortedStrings(
    nextLedger.filter((item) => item.status === "open").map((item) => item.fingerprint),
  );
  return {
    convergence: {
      ...input.convergence,
      issueLedger: nextLedger,
      lastBlockingIds: openFingerprints,
    },
    waived: true,
  };
}

export function evaluateV7AuditCycle(input: {
  readonly goals: readonly V7GoalItem[];
  readonly audit: V7AuditVerdict;
  readonly expectedSha: string;
  readonly convergence: V7ConvergenceState;
  readonly maxStrategySwitches?: number;
}): V7AuditCycleDecision {
  const expected = normalizeV7Sha(input.expectedSha);
  const reviewed = normalizeV7Sha(input.audit.reviewedCommitSha);
  const prevAuditSha = normalizeV7Sha(input.convergence.lastAuditSha);
  const prevSupplementSha = normalizeV7Sha(input.convergence.evidenceSupplementSha);
  const prevLedger = input.convergence.issueLedger ?? [];
  const prevOpenIssues = prevLedger.filter((item) => item.status === "open");
  const cycle = (input.convergence.auditCyclesCompleted ?? 0) + 1;
  const maxStrategySwitches = input.maxStrategySwitches ?? 2;
  const strategySwitchesUsed = input.convergence.strategySwitchesUsed ?? 0;
  const safetyGoalIds = new Set(
    input.goals.filter((goal) => goal.safetyProtected).map((goal) => goal.goalId.trim()),
  );

  const incomingBlockers: V7AuditFinding[] = [];
  const advisories: V7AuditFinding[] = [];
  for (const finding of input.audit.findings) {
    if (isV7BlockingFinding(finding, safetyGoalIds)) incomingBlockers.push(finding);
    else advisories.push(finding);
  }

  const invalidReason =
    expected === ""
      ? "Missing expected commit SHA for audit evaluation."
      : reviewed !== expected
        ? `Audit reviewed commit ${reviewed ? reviewed.slice(0, 8) : "(empty)"} does not match expected ${expected.slice(0, 8)}.`
        : !input.audit.workingTreeClean
          ? "Audit reported a dirty working tree."
          : input.audit.verdict === "insufficient_evidence"
            ? input.audit.summary.trim() || "Audit reported insufficient evidence."
            : undefined;

  if (invalidReason !== undefined) {
    const canMergeIncoming =
      expected !== "" && reviewed === expected && input.audit.workingTreeClean === true;
    let preservedLedger: readonly V7IssueLedgerItem[] = prevLedger;
    let preservedSeq = input.convergence.nextIssueSeq ?? prevLedger.length + 1;
    let newlyOpened: V7IssueLedgerItem[] = [];
    let stillOpen: V7IssueLedgerItem[] = [...prevOpenIssues];

    if (canMergeIncoming && incomingBlockers.length > 0) {
      const incomingWithFp = incomingBlockers.map((finding) => ({
        finding,
        fingerprint: computeV7FindingFingerprint(finding),
      }));
      const matched = new Set<number>();
      const merged: V7IssueLedgerItem[] = [];
      stillOpen = [];
      for (const prev of prevLedger) {
        if (prev.status !== "open") {
          merged.push(prev);
          continue;
        }
        const matchIdx = incomingWithFp.findIndex(
          (entry, idx) => !matched.has(idx) && entry.fingerprint === prev.fingerprint,
        );
        if (matchIdx !== -1) {
          matched.add(matchIdx);
          const matchedFinding = incomingWithFp[matchIdx]!.finding;
          const upgradedSafety =
            isV7ProtectedIssue(prev, safetyGoalIds) ||
            isV7ProtectedIssue(matchedFinding, safetyGoalIds);
          const upgradedCategory =
            prev.category === "safety_data" || matchedFinding.category === "safety_data"
              ? "safety_data"
              : prev.category;
          const updated: V7IssueLedgerItem = {
            ...prev,
            sourceFindingId: matchedFinding.id,
            severity: upgradedSafety ? "blocker" : prev.severity,
            category: upgradedCategory,
            safetyProtected: upgradedSafety,
            evidence: matchedFinding.evidence || prev.evidence,
            summary: matchedFinding.summary || prev.summary,
            lastSeenCycle: cycle,
            lastSeenSha: expected,
          };
          merged.push(updated);
          stillOpen.push(updated);
        } else {
          merged.push(prev);
          stillOpen.push(prev);
        }
      }
      for (let idx = 0; idx < incomingWithFp.length; idx += 1) {
        if (matched.has(idx)) continue;
        const { finding, fingerprint } = incomingWithFp[idx]!;
        const protectedItem = isV7ProtectedIssue(finding, safetyGoalIds);
        const item: V7IssueLedgerItem = {
          issueKey: formatV7IssueKey(preservedSeq),
          fingerprint,
          sourceFindingId: finding.id,
          severity: protectedItem ? "blocker" : finding.severity,
          category: finding.category,
          ...(finding.goalId !== undefined ? { goalId: finding.goalId } : {}),
          ...(finding.file !== undefined ? { file: finding.file } : {}),
          summary: finding.summary,
          evidence: finding.evidence,
          safetyProtected: protectedItem,
          status: "open",
          openedAtCycle: cycle,
          openedAtSha: expected,
          lastSeenCycle: cycle,
          lastSeenSha: expected,
          reworkAttempts: 0,
        };
        preservedSeq += 1;
        merged.push(item);
        newlyOpened.push(item);
      }
      preservedLedger = merged;
    }

    const openNow = preservedLedger.filter((item) => item.status === "open");
    const openFingerprints = uniqueSortedStrings(openNow.map((item) => item.fingerprint));
    const nextConv: V7ConvergenceState = {
      ...input.convergence,
      ...(canMergeIncoming
        ? {
            issueLedger: preservedLedger,
            nextIssueSeq: preservedSeq,
            lastBlockingIds: openFingerprints,
          }
        : {}),
      ...(expected !== "" ? { evidenceSupplementSha: expected } : {}),
    };

    if (expected === "" || prevSupplementSha === expected) {
      return {
        outcome: "stop_converged",
        blockers: openNow.length > 0 ? openNow.map(ledgerItemToV7Finding) : incomingBlockers,
        advisories,
        updatedGoals: input.goals,
        nextConvergence: nextConv,
        openIssues: openNow,
        closedThisRound: [],
        newlyOpenedThisRound: newlyOpened,
        stillOpenThisRound: stillOpen,
        madeProgress: false,
        stopReason: "evidence_supplement_exhausted",
        reason: `${invalidReason} Evidence supplement already exhausted for this commit.`,
      };
    }
    return {
      outcome: "supplement",
      blockers: openNow.length > 0 ? openNow.map(ledgerItemToV7Finding) : incomingBlockers,
      advisories,
      updatedGoals: input.goals,
      nextConvergence: nextConv,
      openIssues: openNow,
      closedThisRound: [],
      newlyOpenedThisRound: newlyOpened,
      stillOpenThisRound: stillOpen,
      madeProgress: false,
      reason: invalidReason,
    };
  }

  const sameSha = prevAuditSha !== "" && prevAuditSha === expected;
  const hasExplicitResolutions = (input.audit.issueResolutions?.length ?? 0) > 0;
  const resolutionByKey = new Map<string, V7IssueResolution>();
  for (const res of input.audit.issueResolutions ?? []) {
    const key = res.issueKey.trim().toUpperCase();
    if (key === "") continue;
    const existing = resolutionByKey.get(key);
    if (
      existing === undefined ||
      resolutionPrecedence(res.status) > resolutionPrecedence(existing.status)
    ) {
      resolutionByKey.set(key, res);
    } else if (
      existing.status === "closed" &&
      res.status === "closed" &&
      ((!hasSubstantiveSafetyClosureProof(existing) && hasSubstantiveSafetyClosureProof(res)) ||
        (!existing.note?.trim() && Boolean(res.note?.trim())))
    ) {
      resolutionByKey.set(key, res);
    }
  }

  const incomingWithFp = incomingBlockers.map((finding) => ({
    finding,
    fingerprint: computeV7FindingFingerprint(finding),
  }));
  const matchedIncomingIndices = new Set<number>();

  const nextLedger: V7IssueLedgerItem[] = [];
  const closedThisRound: V7IssueLedgerItem[] = [];
  const provenClosedThisRound: V7IssueLedgerItem[] = [];
  const stillOpenThisRound: V7IssueLedgerItem[] = [];
  const newlyOpenedThisRound: V7IssueLedgerItem[] = [];
  let needsSafetyClosureSupplement = false;
  const missingSafetyKeys: string[] = [];

  for (const prev of prevLedger) {
    if (prev.status !== "open") {
      nextLedger.push(prev);
      continue;
    }

    const explicit = resolutionByKey.get(prev.issueKey.toUpperCase());
    const matchedIdx = incomingWithFp.findIndex(
      (entry, idx) => !matchedIncomingIndices.has(idx) && entry.fingerprint === prev.fingerprint,
    );

    if (matchedIdx !== -1) {
      matchedIncomingIndices.add(matchedIdx);
      const matched = incomingWithFp[matchedIdx]!.finding;
      const upgradedSafety =
        prev.safetyProtected ||
        matched.safetyProtected ||
        prev.category === "safety_data" ||
        matched.category === "safety_data" ||
        isV7ProtectedIssue(prev, safetyGoalIds) ||
        isV7ProtectedIssue(matched, safetyGoalIds);
      const upgradedCategory =
        prev.category === "safety_data" || matched.category === "safety_data"
          ? "safety_data"
          : prev.category;
      const updated: V7IssueLedgerItem = {
        ...prev,
        sourceFindingId: matched.id,
        severity: upgradedSafety ? "blocker" : prev.severity,
        category: upgradedCategory,
        safetyProtected: upgradedSafety,
        evidence: matched.evidence || prev.evidence,
        summary: matched.summary || prev.summary,
        lastSeenCycle: cycle,
        lastSeenSha: expected,
        reworkAttempts: prev.reworkAttempts + 1,
      };
      nextLedger.push(updated);
      stillOpenThisRound.push(updated);
      continue;
    }

    const isProtected = isV7ProtectedIssue(prev, safetyGoalIds);
    const itemLastSha = normalizeV7Sha(prev.lastSeenSha ?? prev.openedAtSha);
    const itemSameSha = sameSha || (itemLastSha !== "" && itemLastSha === expected);
    const hasClosureProof = isProtected
      ? hasSubstantiveSafetyClosureProof(explicit)
      : Boolean(explicit?.note?.trim());

    if (explicit?.status === "closed") {
      if (itemSameSha || (isProtected && !hasClosureProof)) {
        if (!itemSameSha) {
          needsSafetyClosureSupplement = true;
          missingSafetyKeys.push(prev.issueKey);
        }
        const kept: V7IssueLedgerItem = {
          ...prev,
          safetyProtected: isProtected,
          lastSeenCycle: cycle,
          reworkAttempts: itemSameSha ? prev.reworkAttempts + 1 : prev.reworkAttempts,
        };
        nextLedger.push(kept);
        stillOpenThisRound.push(kept);
        continue;
      }
      const closureNote = formatV7ClosureNote(explicit);
      const closed: V7IssueLedgerItem = {
        ...prev,
        safetyProtected: isProtected,
        status: "closed",
        closedAtSha: expected,
        ...(closureNote !== undefined ? { closureNote } : {}),
      };
      nextLedger.push(closed);
      closedThisRound.push(closed);
      provenClosedThisRound.push(closed);
      continue;
    }

    if (explicit?.status === "still_open") {
      const updated: V7IssueLedgerItem = {
        ...prev,
        safetyProtected: isProtected,
        lastSeenCycle: cycle,
        lastSeenSha: expected,
        reworkAttempts: prev.reworkAttempts + 1,
        ...(explicit.note?.trim() ? { closureNote: explicit.note.trim() } : {}),
      };
      nextLedger.push(updated);
      stillOpenThisRound.push(updated);
      continue;
    }

    if (explicit?.status === "insufficient_evidence") {
      needsSafetyClosureSupplement = true;
      missingSafetyKeys.push(prev.issueKey);
      const kept: V7IssueLedgerItem = {
        ...prev,
        safetyProtected: isProtected,
        lastSeenCycle: cycle,
      };
      nextLedger.push(kept);
      stillOpenThisRound.push(kept);
      continue;
    }

    if (isProtected) {
      if (!itemSameSha) {
        needsSafetyClosureSupplement = true;
        missingSafetyKeys.push(prev.issueKey);
      }
      const kept: V7IssueLedgerItem = {
        ...prev,
        safetyProtected: true,
        lastSeenCycle: cycle,
        reworkAttempts: itemSameSha ? prev.reworkAttempts + 1 : prev.reworkAttempts,
      };
      nextLedger.push(kept);
      stillOpenThisRound.push(kept);
      continue;
    }

    if (!itemSameSha && (!hasExplicitResolutions || input.audit.verdict === "approved")) {
      const closed: V7IssueLedgerItem = {
        ...prev,
        status: "closed",
        closedAtSha: expected,
        closureNote: "Resolved in subsequent commit; no longer reported by independent audit.",
      };
      nextLedger.push(closed);
      closedThisRound.push(closed);
    } else {
      const kept: V7IssueLedgerItem = {
        ...prev,
        lastSeenCycle: cycle,
        reworkAttempts: prev.reworkAttempts + 1,
      };
      nextLedger.push(kept);
      stillOpenThisRound.push(kept);
    }
  }

  let nextSeq = input.convergence.nextIssueSeq ?? prevLedger.length + 1;
  for (let idx = 0; idx < incomingWithFp.length; idx += 1) {
    if (matchedIncomingIndices.has(idx)) continue;
    const { finding, fingerprint } = incomingWithFp[idx]!;
    const protectedItem = isV7ProtectedIssue(finding, safetyGoalIds);
    const item: V7IssueLedgerItem = {
      issueKey: formatV7IssueKey(nextSeq),
      fingerprint,
      sourceFindingId: finding.id,
      severity: protectedItem ? "blocker" : finding.severity,
      category: finding.category,
      ...(finding.goalId !== undefined ? { goalId: finding.goalId } : {}),
      ...(finding.file !== undefined ? { file: finding.file } : {}),
      summary: finding.summary,
      evidence: finding.evidence,
      safetyProtected: protectedItem,
      status: "open",
      openedAtCycle: cycle,
      openedAtSha: expected,
      lastSeenCycle: cycle,
      lastSeenSha: expected,
      reworkAttempts: 0,
    };
    nextSeq += 1;
    nextLedger.push(item);
    newlyOpenedThisRound.push(item);
  }

  const openIssues = nextLedger.filter((item) => item.status === "open");
  const blockers = openIssues.map(ledgerItemToV7Finding);
  const openFingerprintsForSupplement = uniqueSortedStrings(openIssues.map((i) => i.fingerprint));

  if (needsSafetyClosureSupplement && prevSupplementSha !== expected) {
    return {
      outcome: "supplement",
      blockers,
      advisories,
      updatedGoals: input.goals,
      nextConvergence: {
        ...input.convergence,
        issueLedger: nextLedger,
        nextIssueSeq: nextSeq,
        lastBlockingIds: openFingerprintsForSupplement,
        evidenceSupplementSha: expected,
      },
      openIssues,
      closedThisRound,
      newlyOpenedThisRound,
      stillOpenThisRound,
      madeProgress: false,
      reason: `Open protected issue(s) missing explicit closure evidence: ${missingSafetyKeys.join(", ")}.`,
    };
  }

  const confirmedSet = new Set(uniqueSortedStrings(input.audit.confirmedGoalIds));
  const missingSet = new Set(uniqueSortedStrings(input.audit.missingGoalIds));
  const blockedGoalIds = new Set(
    openIssues.map((issue) => issue.goalId?.trim() ?? "").filter((id) => id.length > 0),
  );
  const goalIdSet = new Set(input.goals.map((goal) => goal.goalId));

  const updatedGoals: V7GoalItem[] = input.goals.map((goal) => {
    if (missingSet.has(goal.goalId) || blockedGoalIds.has(goal.goalId)) {
      return {
        goalId: goal.goalId,
        description: goal.description,
        safetyProtected: goal.safetyProtected,
        status: "unverified",
      };
    }
    if (confirmedSet.has(goal.goalId)) {
      const summary = input.audit.summary.trim();
      return {
        goalId: goal.goalId,
        description: goal.description,
        safetyProtected: goal.safetyProtected,
        status: "verified",
        ...(summary !== "" ? { evidenceSummary: summary } : {}),
      };
    }
    return {
      goalId: goal.goalId,
      description: goal.description,
      safetyProtected: goal.safetyProtected,
      status: "unverified",
    };
  });

  const uncoveredGoalIds = uniqueSortedStrings([
    ...updatedGoals.filter((goal) => goal.status !== "verified").map((goal) => goal.goalId),
    ...[...missingSet].filter((id) => !goalIdSet.has(id)),
  ]);

  if (
    input.audit.verdict === "approved" &&
    openIssues.length === 0 &&
    uncoveredGoalIds.length === 0
  ) {
    return {
      outcome: "approved",
      blockers: [],
      advisories,
      updatedGoals,
      nextConvergence: {
        lastAuditSha: expected,
        lastBlockingIds: [],
        repeatedBlockingRounds: 0,
        auditCyclesCompleted: cycle,
        nextIssueSeq: nextSeq,
        issueLedger: nextLedger,
        strategySwitchesUsed,
        ...(input.convergence.evidenceSupplementSha !== undefined
          ? { evidenceSupplementSha: input.convergence.evidenceSupplementSha }
          : {}),
      },
      openIssues: [],
      closedThisRound,
      newlyOpenedThisRound: [],
      stillOpenThisRound: [],
      madeProgress: true,
      reason: input.audit.summary.trim() || `Commit ${expected.slice(0, 8)} approved.`,
    };
  }

  const openFingerprints =
    openIssues.length > 0 || uncoveredGoalIds.length > 0
      ? uniqueSortedStrings([
          ...openIssues.map((issue) => issue.fingerprint),
          ...uncoveredGoalIds.map((id) => `missing_goal:${id}`),
        ])
      : ["verdict:blocked_without_findings"];

  const hadPriorAudit = prevAuditSha !== "";
  const madeProgress =
    !sameSha &&
    hadPriorAudit &&
    (provenClosedThisRound.length > 0 ||
      (prevOpenIssues.length > 0 && openIssues.length < prevOpenIssues.length));

  const repeatedBlockingRounds = sameSha
    ? Math.max(1, input.convergence.repeatedBlockingRounds) + 1
    : !hadPriorAudit || madeProgress
      ? 0
      : input.convergence.repeatedBlockingRounds + 1;

  const hasRepeatedStuckIssue =
    !sameSha && stillOpenThisRound.some((issue) => issue.reworkAttempts >= 1);
  const shouldSwitchStrategy =
    !sameSha &&
    repeatedBlockingRounds < 2 &&
    strategySwitchesUsed < maxStrategySwitches &&
    (repeatedBlockingRounds === 1 || (hasRepeatedStuckIssue && provenClosedThisRound.length === 0));

  const parts: string[] = [];
  if (closedThisRound.length > 0) parts.push(`closed ${closedThisRound.length} prior issue(s)`);
  if (stillOpenThisRound.length > 0) parts.push(`${stillOpenThisRound.length} issue(s) still open`);
  if (newlyOpenedThisRound.length > 0) parts.push(`${newlyOpenedThisRound.length} new issue(s)`);
  if (uncoveredGoalIds.length > 0) {
    parts.push(`unconfirmed goal(s): ${uncoveredGoalIds.join(", ")}`);
  }
  if (parts.length === 0) parts.push(`audit verdict=${input.audit.verdict}`);
  const detail = parts.join("; ");

  const nextConvergence: V7ConvergenceState = {
    lastAuditSha: expected,
    lastBlockingIds: openFingerprints,
    repeatedBlockingRounds,
    auditCyclesCompleted: cycle,
    nextIssueSeq: nextSeq,
    issueLedger: nextLedger,
    strategySwitchesUsed: shouldSwitchStrategy ? strategySwitchesUsed + 1 : strategySwitchesUsed,
    ...(input.convergence.evidenceSupplementSha !== undefined
      ? { evidenceSupplementSha: input.convergence.evidenceSupplementSha }
      : {}),
  };

  if (repeatedBlockingRounds >= 2) {
    const stopReason: V7AuditStopReason = sameSha ? "same_sha_stalled" : "no_progress_stalled";
    return {
      outcome: "stop_converged",
      blockers,
      advisories,
      updatedGoals,
      nextConvergence,
      openIssues,
      closedThisRound,
      newlyOpenedThisRound,
      stillOpenThisRound,
      madeProgress,
      stopReason,
      reason: `Stalled after ${repeatedBlockingRounds} consecutive non-progressing audit rounds (${sameSha ? "same SHA" : "zero prior issues closed"}): ${detail}.`,
    };
  }

  if (shouldSwitchStrategy) {
    return {
      outcome: "switch_lead_strategy",
      blockers,
      advisories,
      updatedGoals,
      nextConvergence,
      openIssues,
      closedThisRound,
      newlyOpenedThisRound,
      stillOpenThisRound,
      madeProgress,
      reason: `Switching Lead strategy after stalled rework: ${detail}.`,
    };
  }

  return {
    outcome: "rework",
    blockers,
    advisories,
    updatedGoals,
    nextConvergence,
    openIssues,
    closedThisRound,
    newlyOpenedThisRound,
    stillOpenThisRound,
    madeProgress,
    reason: `Rework required: ${detail}.`,
  };
}

export function computeV7DeliveryOutcome(input: {
  readonly goals: readonly V7GoalItem[];
  readonly latestHostVerifiedSha?: string;
  readonly bestHostVerifiedSha?: string;
  readonly auditedApprovedSha?: string;
  readonly currentSha?: string;
  readonly openBlockers: readonly V7AuditFinding[];
  readonly delivered?: boolean;
}): {
  readonly outcome: V7DeliveryOutcome;
  readonly deliveredSha: string;
  readonly candidateSha: string;
  readonly allGoalsVerified: boolean;
  readonly openSafetyIds: readonly string[];
  readonly summary: string;
} {
  const latestHost = normalizeV7Sha(input.latestHostVerifiedSha);
  const bestHost = normalizeV7Sha(input.bestHostVerifiedSha);
  const audited = normalizeV7Sha(input.auditedApprovedSha);
  const current = normalizeV7Sha(input.currentSha);

  const safetyGoalIds = new Set(
    input.goals.filter((goal) => goal.safetyProtected).map((goal) => goal.goalId.trim()),
  );
  const blockingFindings = input.openBlockers.filter((finding) =>
    isV7BlockingFinding(finding, safetyGoalIds),
  );
  const openSafetyIds = uniqueSortedStrings(
    blockingFindings
      .filter((finding) => isV7ProtectedIssue(finding, safetyGoalIds))
      .map((finding) => finding.id),
  );

  const unverifiedGoals = input.goals.filter((goal) => goal.status !== "verified");
  const allGoalsVerified = input.goals.length > 0 && unverifiedGoals.length === 0;
  const targetSha = current || latestHost || bestHost;
  const verifiedHostSha = latestHost || bestHost;

  const isFullyVerified =
    allGoalsVerified &&
    openSafetyIds.length === 0 &&
    blockingFindings.length === 0 &&
    targetSha !== "" &&
    verifiedHostSha === targetSha &&
    audited === targetSha;

  if (isFullyVerified) {
    const verifiedSummary = `${input.delivered === true ? "Delivered" : "Verified"} all ${input.goals.length} target goal(s) at commit ${targetSha.slice(0, 8)} with passing host checks and independent audit.`;
    return {
      outcome: input.delivered === true ? "delivered" : "verified",
      deliveredSha: input.delivered === true ? targetSha : "",
      candidateSha: targetSha,
      allGoalsVerified: true,
      openSafetyIds: [],
      summary: verifiedSummary,
    };
  }

  const fallbackSha = bestHost || latestHost;
  const reasons: string[] = [];
  if (input.goals.length === 0) {
    reasons.push("no target repository goals verified");
  } else if (unverifiedGoals.length > 0) {
    reasons.push(`${unverifiedGoals.length}/${input.goals.length} goal(s) unverified`);
  }
  if (openSafetyIds.length > 0) {
    reasons.push(`${openSafetyIds.length} open safety finding(s)`);
  } else if (blockingFindings.length > 0) {
    reasons.push(`${blockingFindings.length} open blocker(s)`);
  }
  if (fallbackSha !== "" && audited !== fallbackSha) {
    reasons.push("audit approval missing for candidate commit");
  } else if (fallbackSha === "") {
    reasons.push("no host-verified commit available");
  }

  if (fallbackSha !== "") {
    const partialSummary = `Candidate commit ${fallbackSha.slice(0, 8)} preserved (not sealed): ${reasons.join("; ")}.`;
    return {
      outcome: "partial",
      deliveredSha: "",
      candidateSha: fallbackSha,
      allGoalsVerified,
      openSafetyIds,
      summary: partialSummary,
    };
  }

  const blockedSummary = `Blocked with no host-verified commit: ${reasons.join("; ")}.`;
  return {
    outcome: "blocked",
    deliveredSha: "",
    candidateSha: current,
    allGoalsVerified,
    openSafetyIds,
    summary: blockedSummary,
  };
}
