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

export interface V7AuditVerdict {
  readonly verdict: "approved" | "blocked" | "insufficient_evidence";
  readonly reviewedCommitSha: string;
  readonly workingTreeClean: boolean;
  readonly confirmedGoalIds: readonly string[];
  readonly missingGoalIds: readonly string[];
  readonly findings: readonly V7AuditFinding[];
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
}

export interface V7AuditCycleDecision {
  readonly outcome: "approved" | "rework" | "supplement" | "stop_converged";
  readonly blockers: readonly V7AuditFinding[];
  readonly advisories: readonly V7AuditFinding[];
  readonly updatedGoals: readonly V7GoalItem[];
  readonly nextConvergence: V7ConvergenceState;
  readonly reason: string;
}

function normalizeV7Sha(sha: string | undefined): string {
  return (sha ?? "").trim().toLowerCase();
}

function isV7BlockingFinding(finding: V7AuditFinding): boolean {
  return (
    finding.severity === "blocker" || finding.category === "safety_data" || finding.safetyProtected
  );
}

function uniqueSortedStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen].sort();
}

function sameV7IdSet(left: readonly string[], right: readonly string[]): boolean {
  const a = uniqueSortedStrings(left);
  const b = uniqueSortedStrings(right);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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

export function evaluateV7AuditCycle(input: {
  readonly goals: readonly V7GoalItem[];
  readonly audit: V7AuditVerdict;
  readonly expectedSha: string;
  readonly convergence: V7ConvergenceState;
}): V7AuditCycleDecision {
  const expected = normalizeV7Sha(input.expectedSha);
  const reviewed = normalizeV7Sha(input.audit.reviewedCommitSha);
  const prevAuditSha = normalizeV7Sha(input.convergence.lastAuditSha);
  const prevSupplementSha = normalizeV7Sha(input.convergence.evidenceSupplementSha);

  const blockers: V7AuditFinding[] = [];
  const advisories: V7AuditFinding[] = [];
  for (const finding of input.audit.findings) {
    if (isV7BlockingFinding(finding)) blockers.push(finding);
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
    if (expected === "" || prevSupplementSha === expected) {
      return {
        outcome: "stop_converged",
        blockers,
        advisories,
        updatedGoals: input.goals,
        nextConvergence: {
          ...input.convergence,
          ...(expected !== "" ? { evidenceSupplementSha: expected } : {}),
        },
        reason: `${invalidReason} Evidence supplement already exhausted for this commit.`,
      };
    }
    return {
      outcome: "supplement",
      blockers,
      advisories,
      updatedGoals: input.goals,
      nextConvergence: {
        ...input.convergence,
        evidenceSupplementSha: expected,
      },
      reason: invalidReason,
    };
  }

  const confirmedSet = new Set(uniqueSortedStrings(input.audit.confirmedGoalIds));
  const missingSet = new Set(uniqueSortedStrings(input.audit.missingGoalIds));
  const blockedGoalIds = new Set(
    blockers.map((finding) => finding.goalId?.trim() ?? "").filter((id) => id.length > 0),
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
    blockers.length === 0 &&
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
        ...(input.convergence.evidenceSupplementSha !== undefined
          ? { evidenceSupplementSha: input.convergence.evidenceSupplementSha }
          : {}),
      },
      reason: input.audit.summary.trim() || `Commit ${expected.slice(0, 8)} approved.`,
    };
  }

  const blockerIds = uniqueSortedStrings(blockers.map((finding) => finding.id));
  const trackingIds =
    blockerIds.length > 0 || uncoveredGoalIds.length > 0
      ? uniqueSortedStrings([...blockerIds, ...uncoveredGoalIds.map((id) => `missing_goal:${id}`)])
      : ["verdict:blocked_without_findings"];

  const sameSha = prevAuditSha !== "" && prevAuditSha === expected;
  const sameBlockingSet =
    input.convergence.lastBlockingIds.length > 0 &&
    sameV7IdSet(trackingIds, input.convergence.lastBlockingIds);
  const repeatedBlockingRounds =
    sameSha || sameBlockingSet ? input.convergence.repeatedBlockingRounds + 1 : 1;

  const parts: string[] = [];
  if (blockers.length > 0) parts.push(`${blockers.length} blocking finding(s)`);
  if (uncoveredGoalIds.length > 0) {
    parts.push(`unconfirmed goal(s): ${uncoveredGoalIds.join(", ")}`);
  }
  if (parts.length === 0) parts.push(`audit verdict=${input.audit.verdict}`);
  const detail = parts.join("; ");

  const nextConvergence: V7ConvergenceState = {
    lastAuditSha: expected,
    lastBlockingIds: trackingIds,
    repeatedBlockingRounds,
    ...(input.convergence.evidenceSupplementSha !== undefined
      ? { evidenceSupplementSha: input.convergence.evidenceSupplementSha }
      : {}),
  };

  if (repeatedBlockingRounds >= 2) {
    return {
      outcome: "stop_converged",
      blockers,
      advisories,
      updatedGoals,
      nextConvergence,
      reason: `Stopped after ${repeatedBlockingRounds} consecutive non-converging audit rounds (${sameSha ? "same SHA" : "unchanged blocking set"}): ${detail}.`,
    };
  }

  return {
    outcome: "rework",
    blockers,
    advisories,
    updatedGoals,
    nextConvergence,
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
  readonly allGoalsVerified: boolean;
  readonly openSafetyIds: readonly string[];
  readonly summary: string;
} {
  const latestHost = normalizeV7Sha(input.latestHostVerifiedSha);
  const bestHost = normalizeV7Sha(input.bestHostVerifiedSha);
  const auditedApproved = normalizeV7Sha(input.auditedApprovedSha);
  const current = normalizeV7Sha(input.currentSha);

  const openSafetyIds = uniqueSortedStrings(
    input.openBlockers
      .filter((finding) => finding.safetyProtected || finding.category === "safety_data")
      .map((finding) => finding.id),
  );
  const blockingCount = input.openBlockers.filter(isV7BlockingFinding).length;
  const allGoalsVerified =
    input.goals.length > 0 && input.goals.every((goal) => goal.status === "verified");
  const hasHostVerifiedApproved =
    auditedApproved !== "" && (latestHost === auditedApproved || bestHost === auditedApproved);

  if (
    allGoalsVerified &&
    openSafetyIds.length === 0 &&
    blockingCount === 0 &&
    hasHostVerifiedApproved
  ) {
    const outcome: V7DeliveryOutcome = input.delivered ? "delivered" : "verified";
    const verifiedSummary =
      outcome === "delivered"
        ? `Delivered verified commit ${auditedApproved.slice(0, 8)} with all ${input.goals.length} goal(s) verified.`
        : `Verified commit ${auditedApproved.slice(0, 8)} with all ${input.goals.length} goal(s) verified.`;
    return {
      outcome,
      deliveredSha: auditedApproved,
      allGoalsVerified: true,
      openSafetyIds: [],
      summary: verifiedSummary,
    };
  }

  const partialSha = bestHost || latestHost;
  if (partialSha !== "") {
    const reasons: string[] = [];
    if (!allGoalsVerified) {
      const pending = input.goals.filter((goal) => goal.status !== "verified").length;
      reasons.push(`${pending}/${input.goals.length} goal(s) unverified`);
    }
    if (openSafetyIds.length > 0) reasons.push(`${openSafetyIds.length} open safety finding(s)`);
    else if (blockingCount > 0) reasons.push(`${blockingCount} open blocker(s)`);
    if (!hasHostVerifiedApproved) reasons.push("audit approval missing for host-verified commit");
    const partialSummary = `Partial delivery at host-verified commit ${partialSha.slice(0, 8)}: ${reasons.join("; ")}.`;
    return {
      outcome: "partial",
      deliveredSha: partialSha,
      allGoalsVerified,
      openSafetyIds,
      summary: partialSummary,
    };
  }

  const blockedSummary = "Blocked: no commit passed host verification.";
  return {
    outcome: "blocked",
    deliveredSha: current,
    allGoalsVerified,
    openSafetyIds,
    summary: blockedSummary,
  };
}
