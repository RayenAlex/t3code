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
  readonly latestStillOpenNote?: string;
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
  readonly failureDiagnostic?: string;
  readonly testStats?: {
    readonly collected: number;
    readonly passed: number;
    readonly skipped: number;
    readonly failed: number;
    readonly todo: number;
    readonly zeroTestWorkspaces?: number;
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
  readonly diffReadOk?: boolean;
}

export interface V7HostVerifyResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly snapshot: V7GitDiffSummary;
  readonly runs: readonly V7HostCheckRun[];
  readonly warnings: readonly string[];
}

export interface V7PriorAuditReference {
  readonly reviewedSha: string;
  readonly confirmedGoalIds: readonly string[];
  readonly missingGoalIds: readonly string[];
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
  readonly priorAuditRef?: V7PriorAuditReference;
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

function formatV7StillOpenNote(resolution: V7IssueResolution | undefined): string | undefined {
  if (resolution?.status !== "still_open") return undefined;
  const note = resolution.note?.trim();
  return note ? note : undefined;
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
      const stillOpenNote = formatV7StillOpenNote(explicit);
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
        ...(stillOpenNote !== undefined ? { latestStillOpenNote: stillOpenNote } : {}),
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
      const stillOpenNote = formatV7StillOpenNote(explicit);
      const updated: V7IssueLedgerItem = {
        ...prev,
        safetyProtected: isProtected,
        lastSeenCycle: cycle,
        lastSeenSha: expected,
        reworkAttempts: prev.reworkAttempts + 1,
        ...(stillOpenNote !== undefined ? { latestStillOpenNote: stillOpenNote } : {}),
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

  const validatedPriorAuditRef: V7PriorAuditReference = {
    reviewedSha: expected,
    confirmedGoalIds: updatedGoals
      .filter((goal) => goal.status === "verified")
      .map((goal) => goal.goalId),
    missingGoalIds: updatedGoals
      .filter((goal) => goal.status !== "verified")
      .map((goal) => goal.goalId),
  };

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
        priorAuditRef: validatedPriorAuditRef,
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
    priorAuditRef: validatedPriorAuditRef,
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

export interface V7LeadIssueClaim {
  readonly issueKey: string;
  readonly fixSummary: string;
  readonly testEvidence?: string | undefined;
}

export interface V7LeadIssueDispute {
  readonly issueKey: string;
  readonly reason: string;
  readonly evidence: string;
}

export interface V7BriefDiffFacts {
  readonly changedFiles: readonly string[];
  readonly deletedTestFiles: readonly string[];
  readonly modifiedTestConfigFiles: readonly string[];
  readonly diffStat: string;
  readonly diffReadOk?: boolean;
}

export interface V7LeadBriefInput {
  readonly mode: "full" | "delta";
  readonly project: string;
  readonly baseRef: string;
  readonly baseCommitSha: string;
  readonly requirement: string;
  readonly goals: readonly V7GoalItem[];
  readonly outOfScope: readonly string[];
  readonly attachments?: string;
  readonly openIssues: readonly V7IssueLedgerItem[];
  readonly priorAuditRef?: V7PriorAuditReference;
  readonly interjections: readonly string[];
  readonly leadFeedback?: string;
  readonly handoff?: string;
}

export interface V7AuditBriefInput {
  readonly mode: "initial" | "delta";
  readonly cycle: number;
  readonly currentSha: string;
  readonly baseCommitSha: string;
  readonly requirement: string;
  readonly rangeFromSha?: string;
  readonly goals: readonly V7GoalItem[];
  readonly outOfScope: readonly string[];
  readonly openIssues: readonly V7IssueLedgerItem[];
  readonly delta?: V7BriefDiffFacts & { readonly isAncestor: boolean };
  readonly baseSnapshot?: V7BriefDiffFacts;
  readonly hostAgentSummary: string;
  readonly leadClaims?: readonly V7LeadIssueClaim[];
  readonly evidenceNote?: string;
  readonly ledger?: readonly V7IssueLedgerItem[];
}

export interface V7TriageBriefInput {
  readonly currentSha: string;
  readonly requirement: string;
  readonly goals: readonly V7GoalItem[];
  readonly outOfScope: readonly string[];
  readonly disputedIssues: readonly V7IssueLedgerItem[];
  readonly leadObjections: readonly V7LeadIssueDispute[];
  readonly hostAgentSummary: string;
}

export interface V7EvidenceVerifyBriefInput {
  readonly currentSha: string;
  readonly goals: readonly V7GoalItem[];
  readonly openIssues: readonly V7IssueLedgerItem[];
  readonly auditReason: string;
  readonly auditSummary: string;
}

export const V7_LEAD_MAX_DELTA_STREAK = 2;

const V7_BRIEF_EVIDENCE_MAX_CHARS = 1200;
const V7_BRIEF_FEEDBACK_MAX_CHARS = 2400;
const V7_BRIEF_DIFF_STAT_MAX_CHARS = 1200;
const V7_BRIEF_REQUIREMENT_CLIP_CHARS = 1500;
const V7_BRIEF_DIFF_FILES_MAX = 200;
const V7_BRIEF_REFERENCE_MAX_CHARS = 160;
const V7_BRIEF_CLOSED_HISTORY_MAX = 12;

const V7_LEAD_FULL_ROLE = [
  "You are the autonomous Tech Lead for chief-steward@7.",
  "Own task decomposition, implementation, debugging, local tests, and committing on your assigned worktree branch.",
  "Do NOT call delegate_task to ask other models to edit code; an independent heterogeneous audit runs separately afterward.",
].join("\n");
const V7_LEAD_DELTA_ROLE =
  "You are the autonomous Tech Lead for chief-steward@7; this message continues your current thread.";
const V7_LEAD_REWORK_DIRECTIVE =
  "Reproduce each counterexample, name the violated invariant, close the class (invariant -> reachable states -> failure transition -> recovery -> observable result; old-state compatible). Return `addressedIssues` per ISS-*; dispute out-of-spec items via `issueDisputes`. Never write ISS-* or commit SHAs into code comments.";
const V7_LEAD_REWORK_REPEAT_DIRECTIVE =
  "Name the state or transition missed before, then change the shared logic.";
const V7_LEAD_FULL_EXIT =
  "<exit>\nBefore ending this turn: leave the worktree clean and committed (or keep the clean HEAD when no code change is needed), then return V7LeadReceipt { status: continue | ready_for_review | blocked, commitSha, workingTreeClean, branch, worktreePath, summary, remaining[], nextAction?, completedGoalIds?, remainingGoalIds?, changedFiles?, selfChecks?, addressedIssues[]?, issueDisputes[]?, handoffNote?, blockerReason? }.\n</exit>";
const V7_LEAD_DELTA_EXIT = "<exit>\nCommit cleanly, then return V7LeadReceipt.</exit>";

const V7_AUDIT_DELTA_CONTRACT = [
  "1. Resolve EVERY open ISS-* listed in the issues block below through `issueResolutions` with status 'closed' | 'still_open' | 'insufficient_evidence'. Closing any [SAFETY] issue REQUIRES `verificationEvidence: { target, check, result }` with concrete observed proof.",
  "2. Audit the incremental change for regressions or incomplete fixes of the same vulnerability class.",
  "3. Open a new severity='blocker' only for a PROVEN, REACHABLE security leak, data corruption, or direct requirement violation; do NOT invent unreachable synthetic fault models or move goalposts. Put non-blocking suggestions in severity='advisory' / advisoryNotes.",
].join("\n");
const V7_AUDIT_INITIAL_CONTRACT =
  "Report ONLY real, reachable security risks, missed requirements, or objective regressions as severity='blocker'; style suggestions go in severity='advisory' category='advisory' and advisoryNotes. Read relevant code as needed.";
const V7_AUDIT_EXIT =
  "<exit>\nReturn reviewedCommitSha matching the commit above exactly, workingTreeClean, verdict approved | blocked | insufficient_evidence, confirmedGoalIds, missingGoalIds, findings, issueResolutions, and advisoryNotes. Every open ISS-* needs one issueResolutions entry; closing an [SAFETY] issue without `verificationEvidence: { target, check, result }` is rejected.\n</exit>";
const V7_TRIAGE_EXIT =
  "<ruling>\nuphold_blocker for ANY reproducible bug or direct requirement violation. Rule downgrade_to_advisory only when the finding demands an out-of-spec or unreachable synthetic condition not required by the frozen goals.\n</ruling>\n<exit>\nReturn { decisions: [{ issueKey, ruling: uphold_blocker | downgrade_to_advisory, rationale, fixGuidance? }], summary } for the listed issueKeys only.\n</exit>";

function clipV7BriefText(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 15))} ...(truncated)`;
}

function joinV7BriefSections(sections: readonly string[]): string {
  return sections.filter((section) => section.trim() !== "").join("\n\n");
}

function v7SafetyGoalIds(goals: readonly V7GoalItem[]): ReadonlySet<string> {
  return new Set(goals.filter((goal) => goal.safetyProtected).map((goal) => goal.goalId.trim()));
}

function formatV7GoalLabel(goal: V7GoalItem): string {
  return `${goal.goalId}${goal.safetyProtected ? " [SAFETY]" : ""}`;
}

function formatV7GoalLines(goals: readonly V7GoalItem[]): string {
  return goals.map((goal) => `- ${formatV7GoalLabel(goal)}: ${goal.description}`).join("\n");
}

function formatV7GoalIndex(goals: readonly V7GoalItem[]): string {
  return goals.length > 0
    ? goals.map((goal) => `${formatV7GoalLabel(goal)}: ${goal.description}`).join("; ")
    : "(none)";
}

function formatV7BulletList(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

function formatV7OutOfScopeSection(outOfScope: readonly string[]): string {
  const items = outOfScope.map((item) => item.trim()).filter((item) => item !== "");
  if (items.length === 0) return "";
  return `<out_of_scope>\n${formatV7BulletList(items)}\n</out_of_scope>`;
}

function formatV7InterjectionsSection(interjections: readonly string[]): string {
  const items = interjections.map((item) => item.trim()).filter((item) => item !== "");
  if (items.length === 0) return "";
  return `<interjections>\nNEW USER DIRECTIVES (handle immediately):\n${formatV7BulletList(items)}\n</interjections>`;
}

function formatV7LedgerIssueForBrief(
  item: V7IssueLedgerItem,
  safetyGoalIds: ReadonlySet<string>,
): string {
  return [
    `- [${item.issueKey}] ref=${item.sourceFindingId} | ${
      isV7ProtectedIssue(item, safetyGoalIds) ? "[SAFETY] " : ""
    }${item.severity}/${item.category} | attempts=${item.reworkAttempts}`,
    `  Summary: ${item.summary.trim()}`,
    `  Evidence: ${clipV7BriefText(item.evidence, V7_BRIEF_EVIDENCE_MAX_CHARS)}`,
    ...(item.latestStillOpenNote !== undefined
      ? [
          `  Latest audit check: ${clipV7BriefText(item.latestStillOpenNote, V7_BRIEF_REFERENCE_MAX_CHARS * 2)}`,
        ]
      : []),
  ].join("\n");
}

export function formatV7LeadOpenIssuesGrouped(
  openIssues: readonly V7IssueLedgerItem[],
  goals: readonly V7GoalItem[],
): string {
  if (openIssues.length === 0) return "";
  const goalById = new Map(goals.map((goal) => [goal.goalId, goal] as const));
  const safetyGoalIds = v7SafetyGoalIds(goals);
  const groups = new Map<string, V7IssueLedgerItem[]>();
  for (const item of openIssues) {
    const key = `${(item.goalId ?? "").trim()}\u0000${normalizeV7FileKey(item.file)}`;
    const bucket = groups.get(key);
    if (bucket !== undefined) bucket.push(item);
    else groups.set(key, [item]);
  }
  const blocks = [...groups.values()].map((items) => {
    const head = items[0]!;
    const goal = head.goalId !== undefined ? goalById.get(head.goalId.trim()) : undefined;
    const scope =
      goal !== undefined
        ? `[${formatV7GoalLabel(goal)}]`
        : `[Goal ${head.goalId?.trim() || "(general)"}]`;
    return [
      `${scope} | File: ${head.file?.trim() || "(unspecified)"}`,
      ...items.map((item) => formatV7LedgerIssueForBrief(item, safetyGoalIds)),
    ].join("\n");
  });
  return `<issues open="${openIssues.length}">\n${blocks.join("\n")}\n</issues>`;
}

function formatV7LeadFullTask(input: V7LeadBriefInput): string {
  return [
    "<task>",
    `Project: ${input.project}`,
    `Base ref: ${input.baseRef} (${input.baseCommitSha})`,
    "<requirement>",
    input.requirement.trim(),
    "</requirement>",
    "<goals>",
    formatV7GoalLines(input.goals),
    "</goals>",
    "</task>",
  ].join("\n");
}

function formatV7LeadDeltaTask(input: V7LeadBriefInput): string {
  const prior = input.priorAuditRef;
  const confirmed = new Set((prior?.confirmedGoalIds ?? []).map((goalId) => goalId.trim()));
  const focusGoals = input.goals.filter((goal) => !confirmed.has(goal.goalId.trim()));
  const verifiedGoals = input.goals.filter((goal) => confirmed.has(goal.goalId.trim()));
  return [
    '<task mode="delta">',
    `Project: ${input.project} | Base ref: ${input.baseRef} (${input.baseCommitSha.slice(0, 8)})`,
    `Unverified / focus goals: ${formatV7GoalIndex(focusGoals)}`,
    ...(prior
      ? [
          `Previously verified @ ${prior.reviewedSha.slice(0, 8)} (reference only; avoid unrelated edits): ${
            verifiedGoals.length > 0 ? verifiedGoals.map(formatV7GoalLabel).join(", ") : "(none)"
          }`,
        ]
      : []),
    "</task>",
  ].join("\n");
}

function formatV7LeadReworkDirective(openIssues: readonly V7IssueLedgerItem[]): string {
  if (openIssues.length === 0) return "";
  const repeated = openIssues.some((item) => item.reworkAttempts >= 1);
  const directive = [V7_LEAD_REWORK_DIRECTIVE, repeated ? V7_LEAD_REWORK_REPEAT_DIRECTIVE : ""]
    .filter((part) => part !== "")
    .join(" ");
  return `<rework>\n${directive}\n</rework>`;
}

function formatV7LeadContext(input: V7LeadBriefInput): string {
  const parts = [
    input.attachments?.trim() ? `Attachments:\n${input.attachments.trim()}` : "",
    input.leadFeedback?.trim()
      ? `Steward feedback & context:\n${clipV7BriefText(input.leadFeedback, V7_BRIEF_FEEDBACK_MAX_CHARS)}`
      : "",
    input.handoff?.trim() ? `Previous Lead handoff: ${input.handoff.trim()}` : "",
  ].filter((part) => part !== "");
  return parts.length === 0 ? "" : `<context>\n${parts.join("\n\n")}\n</context>`;
}

export function buildV7LeadBrief(input: V7LeadBriefInput): string {
  const delta = input.mode === "delta";
  const task = delta ? formatV7LeadDeltaTask(input) : formatV7LeadFullTask(input);
  const issues = formatV7LeadOpenIssuesGrouped(input.openIssues, input.goals);
  const rework = formatV7LeadReworkDirective(input.openIssues);
  const interjections = formatV7InterjectionsSection(input.interjections);
  return joinV7BriefSections([
    delta ? V7_LEAD_DELTA_ROLE : V7_LEAD_FULL_ROLE,
    ...(delta ? [interjections, issues, rework] : [task, issues, rework, interjections]),
    ...(delta ? [task] : []),
    formatV7OutOfScopeSection(input.outOfScope),
    formatV7LeadContext(input),
    delta ? V7_LEAD_DELTA_EXIT : V7_LEAD_FULL_EXIT,
  ]);
}

export interface V7AlignBriefInput {
  readonly project: string;
  readonly requirement: string;
  readonly attachments?: string;
}

export function buildV7AlignBrief(input: V7AlignBriefInput): string {
  const attachments = input.attachments?.trim() ?? "";
  return joinV7BriefSections([
    "You are Chief Steward v7 performing concise requirement alignment: decompose the requirement into verifiable goals and freeze boundaries.",
    "Exploration boundary: only split the requirement and freeze its boundaries. Do NOT run a deep code audit, tests, or type checks. Make at most a minimal read-only check, and only where the requirement is genuinely ambiguous.",
    `<task>\nProject: ${input.project}\n<requirement>\n${input.requirement.trim()}\n</requirement>\n</task>`,
    attachments ? `<context>\n${attachments}\n</context>` : "",
    "<exit>\nReturn { summary, goalPoints, outOfScope, assumptions, goals[] } where each goal is { goalId, description, safetyProtected, scope }.\nUse scope='target_repository' for changes inside the target repository. Use scope='host' or scope='environment' for notes about the host machine or environment; those are excluded from target goals and listed as boundaries.\n</exit>",
  ]);
}

interface V7ChangeSource {
  readonly source: "delta" | "baseline";
  readonly reason: string;
}

function resolveV7ChangeSource(input: V7AuditBriefInput): V7ChangeSource {
  const delta = input.delta;
  const base = input.baseSnapshot;
  if (!delta) return { source: "baseline", reason: "delta unavailable" };
  if (delta.diffReadOk === false) {
    return { source: "baseline", reason: "delta diff read failed" };
  }
  if (!delta.isAncestor) return { source: "baseline", reason: "delta is not an ancestor chain" };
  if (delta.deletedTestFiles.length > 0) {
    return { source: "baseline", reason: "delta deleted test files" };
  }
  if (delta.modifiedTestConfigFiles.length > 0) {
    return { source: "baseline", reason: "delta modified test/build config" };
  }
  if (base && base.deletedTestFiles.length > 0) {
    return { source: "baseline", reason: "baseline deleted test files" };
  }
  if (base && base.modifiedTestConfigFiles.length > 0) {
    return { source: "baseline", reason: "baseline modified test/build config" };
  }
  return { source: "delta", reason: "" };
}

function formatV7BriefFileList(files: readonly string[]): string {
  if (files.length === 0) return "(no files)";
  const shown = files.slice(0, V7_BRIEF_DIFF_FILES_MAX);
  const omitted = files.length - shown.length;
  return [
    ...shown.map((file) => `- ${file}`),
    ...(omitted > 0 ? [`...(${omitted} more files)`] : []),
  ].join("\n");
}

function formatV7IntegrityWarnings(
  label: string,
  deletedTestFiles: readonly string[],
  modifiedTestConfigFiles: readonly string[],
): string[] {
  return [
    ...(deletedTestFiles.length > 0
      ? [`WARNING: DELETED TEST FILES (${label}): ${deletedTestFiles.join(", ")}`]
      : []),
    ...(modifiedTestConfigFiles.length > 0
      ? [
          `WARNING: MODIFIED TEST/BUILD CONFIG FILES (${label}): ${modifiedTestConfigFiles.join(", ")}`,
        ]
      : []),
  ];
}

function formatV7AuditChangeFacts(facts: V7BriefDiffFacts | undefined): string {
  if (!facts) return "(no file list available)";
  const statLines = facts.diffStat
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  const fullStat = statLines.join("\n");
  const statIsComplete =
    fullStat !== "" &&
    fullStat.length <= V7_BRIEF_DIFF_STAT_MAX_CHARS &&
    facts.changedFiles.every((file) => fullStat.includes(file));
  if (statIsComplete) {
    return `<stat>\n${fullStat}\n</stat>`;
  }
  const summary = statLines[statLines.length - 1];
  return [
    `<files>\n${formatV7BriefFileList(facts.changedFiles)}\n</files>`,
    ...(summary !== undefined ? [`<stat>\n${summary}\n</stat>`] : []),
  ].join("\n");
}

function formatV7AuditChanges(input: V7AuditBriefInput): string {
  const info = resolveV7ChangeSource(input);
  const delta = input.delta;
  const base = input.baseSnapshot;
  const useDelta = info.source === "delta" && delta !== undefined;
  const facts = useDelta ? delta : base;
  const range = useDelta
    ? `${input.rangeFromSha ?? ""}..${input.currentSha}`
    : `${input.baseCommitSha}..${input.currentSha}`;
  const warnings = [
    ...(info.source === "delta"
      ? []
      : [
          ...formatV7IntegrityWarnings(
            "baseline",
            base?.deletedTestFiles ?? [],
            base?.modifiedTestConfigFiles ?? [],
          ),
          ...formatV7IntegrityWarnings(
            "delta",
            delta?.deletedTestFiles ?? [],
            delta?.modifiedTestConfigFiles ?? [],
          ),
        ]),
    ...(base?.diffReadOk === false
      ? [
          `WARNING: BASELINE DIFF READ FAILED (${input.baseCommitSha}..${input.currentSha}): git diff did not succeed, so deleted test files and modified test/build config files in this range cannot be verified.`,
        ]
      : []),
  ];
  return [
    `<changes source="${info.source}"${info.reason ? ` reason="${info.reason}"` : ""} range="${range}">`,
    formatV7AuditChangeFacts(facts),
    ...(warnings.length > 0 ? warnings : []),
    "</changes>",
  ].join("\n");
}

function formatV7AuditHeader(input: V7AuditBriefInput): string {
  const delta = input.mode === "delta";
  const title = delta
    ? `Independent CLOSURE & DELTA RE-AUDIT (cycle ${input.cycle}) for chief-steward@7 at commit ${input.currentSha}.`
    : `Independent initial code audit (cycle ${input.cycle}) for chief-steward@7 at commit ${input.currentSha}.`;
  return [
    `<audit mode="${input.mode}">`,
    title,
    "CONTRACT:",
    delta ? V7_AUDIT_DELTA_CONTRACT : V7_AUDIT_INITIAL_CONTRACT,
    "</audit>",
  ].join("\n");
}

function formatV7AuditRange(input: V7AuditBriefInput): string {
  const info = resolveV7ChangeSource(input);
  const baseline = `${input.baseCommitSha}..${input.currentSha}`;
  const incremental = `${input.rangeFromSha ?? ""}..${input.currentSha}`;
  return [
    "<range>",
    info.source === "delta"
      ? `Incremental delta ${incremental} (ancestry verified); full baseline ${baseline}.`
      : `Full baseline range ${baseline}.`,
    ...(info.source === "baseline" && input.rangeFromSha
      ? [`Delta ${incremental} not used: ${info.reason}.`]
      : []),
    "</range>",
  ].join("\n");
}

function formatV7AuditContractSection(input: V7AuditBriefInput): string {
  const nonGoals = input.outOfScope
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map((item) => `- ${item}`);
  const requirement =
    input.mode === "initial"
      ? input.requirement.trim()
      : clipV7BriefText(input.requirement, V7_BRIEF_REQUIREMENT_CLIP_CHARS);
  return [
    "<contract>",
    "Frozen target goals:",
    formatV7GoalLines(input.goals),
    "Non-goals (out of scope):",
    nonGoals.length > 0 ? nonGoals.join("\n") : "- (none declared)",
    ...(requirement !== "" ? ["<requirement>", requirement, "</requirement>"] : []),
    "</contract>",
  ].join("\n");
}

function formatV7LeadClaims(claims: readonly V7LeadIssueClaim[]): string {
  return claims
    .filter((claim) => claim.issueKey.trim() !== "")
    .map(
      (claim) =>
        `- [${claim.issueKey.trim()}] ${clipV7BriefText(claim.fixSummary, V7_BRIEF_REFERENCE_MAX_CHARS)} | tests: ${clipV7BriefText(claim.testEvidence?.trim() || "(not named)", V7_BRIEF_REFERENCE_MAX_CHARS)}`,
    )
    .join("\n");
}

function isV7ClosedIssueRelevantTo(
  item: V7IssueLedgerItem,
  openIssues: readonly V7IssueLedgerItem[],
): boolean {
  const goalId = (item.goalId ?? "").trim();
  const file = normalizeV7FileKey(item.file);
  return openIssues.some(
    (open) =>
      (goalId !== "" && open.goalId?.trim() === goalId) ||
      (file !== "" && normalizeV7FileKey(open.file) === file),
  );
}

function formatV7ClosedHistoryLine(item: V7IssueLedgerItem): string {
  const where = item.file?.trim() || "general";
  const summary = clipV7BriefText(item.summary, V7_BRIEF_REFERENCE_MAX_CHARS);
  return item.status === "waived"
    ? `- [${item.issueKey}] WAIVED (${where}): ${summary} (reason: ${clipV7BriefText(item.waiverReason ?? "arbitrated", V7_BRIEF_REFERENCE_MAX_CHARS)})`
    : `- [${item.issueKey}] CLOSED @ ${(item.closedAtSha ?? "").slice(0, 8)} (${where}): ${summary}`;
}

function formatV7AuditReferences(input: V7AuditBriefInput): string {
  const claims = formatV7LeadClaims(input.leadClaims ?? []);
  const closed = (input.ledger ?? []).filter(
    (item) => item.status === "closed" || item.status === "waived",
  );
  const relevant = closed
    .filter((item) => isV7ClosedIssueRelevantTo(item, input.openIssues))
    .slice(-V7_BRIEF_CLOSED_HISTORY_MAX);
  const rest = closed.filter((item) => !relevant.includes(item));
  const evidenceNote = input.evidenceNote?.trim() ?? "";
  const sections = [
    claims
      ? `<lead_claims note="Lead self-report; reference only, verify independently">\n${claims}\n</lead_claims>`
      : "",
    closed.length > 0
      ? [
          '<closed_history note="do NOT reopen unless regressed">',
          ...relevant.map(formatV7ClosedHistoryLine),
          ...(rest.length > 0
            ? [
                `Other closed/waived (details omitted): ${rest.map((item) => item.issueKey).join(", ")}`,
              ]
            : []),
          "</closed_history>",
        ].join("\n")
      : "",
    evidenceNote ? `<evidence_verification>\n${evidenceNote}\n</evidence_verification>` : "",
  ].filter((section) => section !== "");
  return sections.length === 0 ? "" : ["<references>", ...sections, "</references>"].join("\n");
}

export function buildV7AuditBrief(input: V7AuditBriefInput): string {
  return joinV7BriefSections([
    formatV7AuditHeader(input),
    formatV7AuditRange(input),
    formatV7LeadOpenIssuesGrouped(input.openIssues, input.goals),
    formatV7AuditChanges(input),
    `<host_verify>\n${input.hostAgentSummary.trim()}\n</host_verify>`,
    formatV7AuditContractSection(input),
    formatV7AuditReferences(input),
    V7_AUDIT_EXIT,
  ]);
}

export function buildV7TriageBrief(input: V7TriageBriefInput): string {
  const safetyGoalIds = v7SafetyGoalIds(input.goals);
  const disputes = input.disputedIssues.map((item) => {
    const objection = input.leadObjections.find(
      (dispute) => dispute.issueKey.trim().toUpperCase() === item.issueKey.toUpperCase(),
    );
    return [
      `Goal: ${item.goalId?.trim() || "(general)"} | File: ${item.file?.trim() || "(unspecified)"}`,
      formatV7LedgerIssueForBrief(item, safetyGoalIds),
      ...(objection
        ? [
            `  Lead objection: ${clipV7BriefText(objection.reason, V7_BRIEF_REFERENCE_MAX_CHARS * 2)}`,
            `  Lead evidence: ${clipV7BriefText(objection.evidence, V7_BRIEF_REFERENCE_MAX_CHARS * 2)}`,
          ]
        : []),
    ].join("\n");
  });
  const disputedKeys = input.disputedIssues.map((item) => item.issueKey).join(", ");
  const requirement = clipV7BriefText(input.requirement, V7_BRIEF_REQUIREMENT_CLIP_CHARS);
  return joinV7BriefSections([
    "You are the Chief Steward Arbiter resolving disputed non-safety audit issues (read-only; do NOT modify files).",
    `<arbitration commit="${input.currentSha}">\nDecide ONLY these issueKeys: ${disputedKeys || "(none)"}\n</arbitration>`,
    `<contract>\nFrozen target goals:\n${formatV7GoalLines(input.goals)}\nNon-goals (out of scope):\n${
      input.outOfScope.length > 0 ? formatV7BulletList(input.outOfScope) : "- (none declared)"
    }\n${requirement !== "" ? `<requirement>\n${requirement}\n</requirement>\n` : ""}</contract>`,
    disputes.length > 0 ? `<disputes>\n${disputes.join("\n")}\n</disputes>` : "",
    `<host_verify>\n${input.hostAgentSummary.trim()}\n</host_verify>`,
    V7_TRIAGE_EXIT,
  ]);
}

export function buildV7EvidenceVerifyBrief(input: V7EvidenceVerifyBriefInput): string {
  return joinV7BriefSections([
    `Read-only evidence verification at commit ${input.currentSha}. Do NOT modify files.`,
    `<goals_to_verify>\n${formatV7GoalLines(input.goals)}\n</goals_to_verify>`,
    formatV7LeadOpenIssuesGrouped(input.openIssues, input.goals),
    `<audit_note>\n${input.auditReason.trim()} | ${input.auditSummary.trim()}\n</audit_note>`,
    `<exit>\nReturn { verifiedCommitSha exactly ${input.currentSha}, workingTreeClean, passed, confirmedGoalIds, failedGoalIds, summary }. List every goal in confirmedGoalIds or failedGoalIds; for each open ISS-* state in summary whether its closure evidence holds, citing the file/line and test you observed.\n</exit>`,
  ]);
}
