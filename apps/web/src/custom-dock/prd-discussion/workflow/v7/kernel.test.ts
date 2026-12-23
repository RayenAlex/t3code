import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  discoverV7BaselineChecksOnDisk,
  extractV7FailureDiagnostic,
  formatV7AgentHostSummary,
  formatV7CompactHostSummary,
  parseV7TestStats,
  readV7GitDeltaOnDisk,
  readV7GitSnapshotOnDisk,
  runV7HostVerificationOnDisk,
  runV7PreflightOnDisk,
} from "./hostVerifier";
import {
  buildV7AlignBrief,
  buildV7AuditBrief,
  buildV7EvidenceVerifyBrief,
  buildV7LeadBrief,
  buildV7TriageBrief,
  computeV7DeliveryOutcome,
  computeV7FindingFingerprint,
  evaluateV7AuditCycle,
  formatV7LeadOpenIssuesGrouped,
  invalidateV7GoalsForNewCommit,
  normalizeV7Goals,
  waiveV7LedgerIssue,
  type V7AuditFinding,
  type V7ConvergenceState,
  type V7GoalItem,
  type V7HostCheckRun,
  type V7HostVerifyResult,
  type V7IssueLedgerItem,
  type V7PriorAuditReference,
} from "./kernel";

interface BuiltinFS {
  mkdtempSync(prefix: string): string;
  mkdirSync(target: string, options?: { recursive?: boolean }): void;
  writeFileSync(target: string, content: string, encoding?: "utf8"): void;
  readFileSync(target: string, encoding: "utf8"): string;
  chmodSync(target: string, mode: number): void;
  rmSync(target: string, options?: { recursive?: boolean; force?: boolean }): void;
}
interface BuiltinPath {
  join(...paths: string[]): string;
  dirname(target: string): string;
}
interface BuiltinOS {
  tmpdir(): string;
}
interface BuiltinChildProcess {
  execFileSync(
    command: string,
    args: string[],
    options: { cwd: string; encoding: "utf8"; env: Record<string, string | undefined> },
  ): string;
}

function loadBuiltin<T>(name: string): T {
  const loader = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  const mod = loader?.(name);
  if (!mod) throw new Error(`Builtin module ${name} unavailable`);
  return mod as T;
}

const fs = loadBuiltin<BuiltinFS>("node:fs");
const path = loadBuiltin<BuiltinPath>("node:path");
const os = loadBuiltin<BuiltinOS>("node:os");
const cp = loadBuiltin<BuiltinChildProcess>("node:child_process");

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";

const EMPTY_CONVERGENCE: V7ConvergenceState = {
  lastBlockingIds: [],
  repeatedBlockingRounds: 0,
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return cp
    .execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    })
    .trim();
}

function initGitRepo(files: Record<string, string>): { dir: string; baseSha: string } {
  const dir = makeTempDir("steward-v7-");
  git(dir, "init", "-b", "main");
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial commit");
  const baseSha = git(dir, "rev-parse", "HEAD");
  return { dir, baseSha };
}

function commitFiles(
  dir: string,
  writes: Record<string, string>,
  deletes: readonly string[] = [],
  message = "update",
): string {
  for (const [relPath, content] of Object.entries(writes)) {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  for (const relPath of deletes) {
    fs.rmSync(path.join(dir, relPath), { force: true });
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

function makeFinding(overrides: Partial<V7AuditFinding> = {}): V7AuditFinding {
  return {
    id: "f1",
    severity: "blocker",
    category: "requirement_gap",
    summary: "missing requirement",
    evidence: "line 10",
    safetyProtected: false,
    ...overrides,
  };
}

function makeLedgerIssue(overrides: Partial<V7IssueLedgerItem> = {}): V7IssueLedgerItem {
  return {
    issueKey: "ISS-01",
    fingerprint: "fp-1",
    sourceFindingId: "S1-01",
    severity: "blocker",
    category: "requirement_gap",
    goalId: "GOAL-01",
    file: "src/auth.ts",
    summary: "token leaked in logs",
    evidence: "line 10",
    safetyProtected: false,
    status: "open",
    openedAtCycle: 1,
    openedAtSha: SHA_A,
    lastSeenCycle: 1,
    reworkAttempts: 0,
    ...overrides,
  };
}

function makeRun(overrides: Partial<V7HostCheckRun> = {}): V7HostCheckRun {
  return {
    checkId: "typecheck",
    label: "Typecheck",
    command: "pnpm run typecheck",
    exitCode: 0,
    timedOut: false,
    stdoutDigest: "abc",
    summary: "exit=0: normal stdout tail",
    ...overrides,
  };
}

describe("v7 kernel: normalizeV7Goals & invalidation", () => {
  it("routes non-target_repository goals to excludedBoundaryNotes and deduplicates targets", () => {
    const result = normalizeV7Goals([
      { goalId: "g1", description: "implement API", safetyProtected: false },
      {
        goalId: "g1",
        description: "implement API duplicate",
        safetyProtected: true,
        scope: "target_repository",
      },
      { goalId: "g2", description: "deploy to prod host", scope: "host" },
      { goalId: "g3", description: "install global CLI", scope: "environment" },
      { goalId: " ", description: "empty id" },
      { goalId: "g4", description: " " },
    ]);

    expect(result.targetGoals).toEqual([
      {
        goalId: "g1",
        description: "implement API",
        safetyProtected: true,
        status: "pending",
      },
    ]);
    expect(result.excludedBoundaryNotes).toEqual([
      "[g2][host] deploy to prod host",
      "[g3][environment] install global CLI",
    ]);
  });

  it("resets goal verification status and drops stale evidence summaries on new commit", () => {
    const goals: V7GoalItem[] = [
      {
        goalId: "g1",
        description: "d1",
        safetyProtected: true,
        status: "verified",
        evidenceSummary: "old sha proof",
      },
      {
        goalId: "g2",
        description: "d2",
        safetyProtected: false,
        status: "unverified",
        evidenceSummary: "failed before",
      },
    ];
    expect(invalidateV7GoalsForNewCommit(goals)).toEqual([
      { goalId: "g1", description: "d1", safetyProtected: true, status: "pending" },
      { goalId: "g2", description: "d2", safetyProtected: false, status: "pending" },
    ]);
  });
});

describe("v7 kernel: evaluateV7AuditCycle", () => {
  const baseGoals: V7GoalItem[] = [
    { goalId: "g1", description: "goal 1", safetyProtected: true, status: "pending" },
    { goalId: "g2", description: "goal 2", safetyProtected: false, status: "pending" },
  ];

  it("approves clean matching SHA when all goals confirmed and only advisories exist", () => {
    const decision = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A.toUpperCase(),
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [
          makeFinding({
            id: "adv-1",
            severity: "advisory",
            category: "advisory",
            safetyProtected: false,
          }),
        ],
        summary: "all goals verified",
      },
    });

    expect(decision.outcome).toBe("approved");
    expect(decision.blockers).toHaveLength(0);
    expect(decision.advisories.map((f) => f.id)).toEqual(["adv-1"]);
    expect(decision.updatedGoals.every((g) => g.status === "verified")).toBe(true);
    expect(decision.nextConvergence.repeatedBlockingRounds).toBe(0);
  });

  it("treats safety_data and safetyProtected findings as blockers even if severity is advisory", () => {
    const decision = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [
          makeFinding({ id: "s1", severity: "advisory", category: "safety_data", goalId: "g1" }),
          makeFinding({
            id: "s2",
            severity: "advisory",
            category: "advisory",
            safetyProtected: true,
          }),
          makeFinding({
            id: "a1",
            severity: "advisory",
            category: "advisory",
            safetyProtected: false,
          }),
        ],
        summary: "looks ok except notes",
      },
    });

    expect(decision.outcome).toBe("rework");
    expect(decision.blockers.map((f) => f.id)).toEqual(["s1", "s2"]);
    expect(decision.advisories.map((f) => f.id)).toEqual(["a1"]);
    expect(decision.updatedGoals.find((g) => g.goalId === "g1")?.status).toBe("unverified");
    expect(decision.updatedGoals.find((g) => g.goalId === "g2")?.status).toBe("verified");
  });

  it("refuses blind approval when goals are not covered", () => {
    const decision = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g1"],
        missingGoalIds: ["g2"],
        findings: [],
        summary: "partial",
      },
    });

    expect(decision.outcome).toBe("rework");
    expect(decision.updatedGoals.find((g) => g.goalId === "g1")?.status).toBe("verified");
    expect(decision.updatedGoals.find((g) => g.goalId === "g2")?.status).toBe("unverified");
    expect(decision.nextConvergence.lastBlockingIds).toEqual(["missing_goal:g2"]);
  });

  it("allows supplement only once per expectedSha for mismatched/dirty/insufficient audits", () => {
    const first = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "insufficient_evidence",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: [],
        findings: [],
        summary: "missing diff",
      },
    });
    expect(first.outcome).toBe("supplement");
    expect(first.nextConvergence.evidenceSupplementSha).toBe(SHA_A);

    const second = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: first.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [],
        summary: "wrong sha",
      },
    });
    expect(second.outcome).toBe("stop_converged");

    const dirtyOnNewSha = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: second.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_B,
        workingTreeClean: false,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [],
        summary: "dirty tree",
      },
    });
    expect(dirtyOnNewSha.outcome).toBe("supplement");
    expect(dirtyOnNewSha.nextConvergence.evidenceSupplementSha).toBe(SHA_B);
  });

  it("distinguishes same-ID new issues from real stalls, pivots Lead strategy once, and stops on 2nd stalled round or same SHA", () => {
    const r1 = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g1", "g2"],
        findings: [
          makeFinding({
            id: "S2-01",
            goalId: "g1",
            file: "packages/shared/src/redaction.ts",
            summary: "refresh_token and auth_token leak in preview",
          }),
          makeFinding({
            id: "S3-01",
            goalId: "g2",
            file: "apps/api/src/sub/publish.ts",
            summary: "recovery journal deleted before SQLite commit",
          }),
        ],
        summary: "cycle 1 blockers",
      },
    });
    expect(r1.outcome).toBe("rework");
    expect(r1.nextConvergence.repeatedBlockingRounds).toBe(0);
    expect(r1.openIssues.map((i) => i.issueKey)).toEqual(["ISS-01", "ISS-02"]);

    const r2Progress = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: r1.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g1", "g2"],
        issueResolutions: [
          {
            issueKey: "ISS-01",
            status: "closed",
            note: "token suffix redacted",
            verificationEvidence: {
              target: "packages/shared/src/redaction.ts",
              check: "vp test run redaction.test.ts -t token-suffix",
              result: "refresh_token and auth_token masked in preview output",
            },
          },
          { issueKey: "ISS-02", status: "closed", note: "journal bound to SQLite commit" },
        ],
        findings: [
          makeFinding({
            id: "S2-01",
            goalId: "g1",
            file: "packages/shared/src/redaction.ts",
            summary: "x-api-key and subscription-key leak in preview",
          }),
          makeFinding({
            id: "S3-01",
            goalId: "g2",
            file: "apps/api/src/sub/publish.ts",
            summary: "double stale read after active write clears recovery log",
          }),
        ],
        summary: "prior issues fixed; deeper edge cases found",
      },
    });
    expect(r2Progress.outcome).toBe("rework");
    expect(r2Progress.madeProgress).toBe(true);
    expect(r2Progress.closedThisRound.map((i) => i.issueKey)).toEqual(["ISS-01", "ISS-02"]);
    expect(r2Progress.newlyOpenedThisRound.map((i) => i.issueKey)).toEqual(["ISS-03", "ISS-04"]);
    expect(r2Progress.nextConvergence.repeatedBlockingRounds).toBe(0);

    const r3StalledOnce = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_C,
      convergence: r2Progress.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_C,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g1", "g2"],
        issueResolutions: [
          { issueKey: "ISS-03", status: "still_open", note: "x-api-key still unredacted" },
          { issueKey: "ISS-04", status: "still_open", note: "stale read bug persists" },
        ],
        findings: [
          makeFinding({
            id: "S2-01",
            goalId: "g1",
            file: "packages/shared/src/redaction.ts",
            summary: "x-api-key and subscription-key leak in preview",
          }),
        ],
        summary: "still open after rework",
      },
    });
    expect(r3StalledOnce.outcome).toBe("switch_lead_strategy");
    expect(r3StalledOnce.madeProgress).toBe(false);
    expect(r3StalledOnce.nextConvergence.repeatedBlockingRounds).toBe(1);
    expect(r3StalledOnce.nextConvergence.strategySwitchesUsed).toBe(1);

    const SHA_D = "4444444444444444444444444444444444444444";
    const r4StalledTwice = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_D,
      convergence: r3StalledOnce.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_D,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g1", "g2"],
        issueResolutions: [
          { issueKey: "ISS-03", status: "still_open" },
          { issueKey: "ISS-04", status: "still_open" },
        ],
        findings: [],
        summary: "still no progress after strategy switch",
      },
    });
    expect(r4StalledTwice.outcome).toBe("stop_converged");
    expect(r4StalledTwice.stopReason).toBe("no_progress_stalled");
    expect(r4StalledTwice.nextConvergence.repeatedBlockingRounds).toBe(2);

    const sameSha = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: r2Progress.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g2"],
        missingGoalIds: [],
        findings: [makeFinding({ id: "b-new", summary: "different summary" })],
        summary: "same sha again",
      },
    });
    expect(sameSha.outcome).toBe("stop_converged");
    expect(sameSha.stopReason).toBe("same_sha_stalled");
  });

  it("hard-blocks unproven safety closure, preserves new issues across supplement, enforces waiver guardrails, and preserves ordered fingerprints", () => {
    const r1 = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g1", "g2"],
        findings: [
          makeFinding({
            id: "SEC-1",
            category: "safety_data",
            safetyProtected: false,
            goalId: "g1",
            file: "src/auth.ts",
            summary: "token leaked in logs",
          }),
          makeFinding({
            id: "REQ-2",
            category: "requirement_gap",
            safetyProtected: false,
            goalId: "g2",
            file: "src/sub.ts",
            summary: "synthetic unreachable fallback case",
          }),
        ],
        summary: "initial",
      },
    });
    expect(r1.openIssues).toHaveLength(2);
    expect(r1.openIssues[0]?.safetyProtected).toBe(true);

    const blindApproved = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: r1.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [],
        summary: "approved without closing ISS-01",
      },
    });
    expect(blindApproved.outcome).toBe("supplement");
    expect(
      blindApproved.nextConvergence.issueLedger?.some(
        (i) => i.issueKey === "ISS-01" && i.status === "open",
      ),
    ).toBe(true);

    const emptyProofSupplement = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: r1.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g2"],
        missingGoalIds: ["g1"],
        issueResolutions: [
          { issueKey: "ISS-01", status: "closed", note: "" },
          { issueKey: "ISS-02", status: "closed", note: "verified fixed" },
        ],
        findings: [
          makeFinding({
            id: "SEC-NEW",
            category: "safety_data",
            safetyProtected: true,
            goalId: "g1",
            file: "src/key.ts",
            summary: "api key leaked in query",
          }),
        ],
        summary: "missing closure proof for ISS-01 plus new SEC-NEW",
      },
    });
    expect(emptyProofSupplement.outcome).toBe("supplement");
    expect(
      emptyProofSupplement.nextConvergence.issueLedger?.some(
        (i) => i.issueKey === "ISS-03" && i.status === "open",
      ),
    ).toBe(true);

    const conflictingRes = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_C,
      convergence: r1.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_C,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        issueResolutions: [
          { issueKey: "ISS-01", status: "still_open", note: "still reproducible" },
          { issueKey: "ISS-01", status: "closed", note: "contradictory" },
          { issueKey: "ISS-02", status: "closed", note: "verified" },
        ],
        findings: [],
        summary: "conflicting resolutions",
      },
    });
    expect(conflictingRes.outcome).not.toBe("approved");
    expect(conflictingRes.openIssues.some((i) => i.issueKey === "ISS-01")).toBe(true);

    const rejectedSafetyWaive = waiveV7LedgerIssue({
      convergence: r1.nextConvergence,
      issueKey: "ISS-01",
      waiverReason: "attempt to waive safety issue",
      goals: baseGoals,
      allowedIssueKeys: ["ISS-01", "ISS-02"],
    });
    expect(rejectedSafetyWaive.waived).toBe(false);

    const rejectedEmptyReason = waiveV7LedgerIssue({
      convergence: r1.nextConvergence,
      issueKey: "ISS-02",
      waiverReason: "   ",
      goals: baseGoals,
      allowedIssueKeys: ["ISS-02"],
    });
    expect(rejectedEmptyReason.waived).toBe(false);

    const rejectedUnsubmitted = waiveV7LedgerIssue({
      convergence: r1.nextConvergence,
      issueKey: "ISS-02",
      waiverReason: "valid reason",
      goals: baseGoals,
      allowedIssueKeys: ["ISS-99"],
    });
    expect(rejectedUnsubmitted.waived).toBe(false);

    const acceptedNonSafetyWaive = waiveV7LedgerIssue({
      convergence: r1.nextConvergence,
      issueKey: "ISS-02",
      waiverReason: "Out-of-spec synthetic condition downgraded by Steward arbitration",
      goals: baseGoals,
      allowedIssueKeys: ["ISS-02"],
    });
    expect(acceptedNonSafetyWaive.waived).toBe(true);
    expect(
      acceptedNonSafetyWaive.convergence.issueLedger?.find((i) => i.issueKey === "ISS-02")?.status,
    ).toBe("waived");

    expect(computeV7FindingFingerprint(makeFinding({ summary: "a overwrites b" }))).not.toBe(
      computeV7FindingFingerprint(makeFinding({ summary: "b overwrites a" })),
    );

    const rejectedMissingAllowed = waiveV7LedgerIssue({
      convergence: r1.nextConvergence,
      issueKey: "ISS-02",
      waiverReason: "valid reason",
      goals: baseGoals,
      allowedIssueKeys: [],
    });
    expect(rejectedMissingAllowed.waived).toBe(false);
    expect(rejectedMissingAllowed.rejectedReason).toBe("missing_allowed_issue_keys");
  });

  it("blocks safety-goal-linked advisories, preserves blockers on insufficient_evidence, rejects trivial safety notes, and prevents same-SHA auto-close after supplement", () => {
    const advisoryOnSafetyGoal = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [
          makeFinding({
            id: "ADV-SEC",
            severity: "advisory",
            category: "requirement_gap",
            goalId: "g1",
            safetyProtected: false,
            file: "src/auth.ts",
            summary: "token redaction misses header case",
          }),
        ],
        summary: "approved except advisory on safety goal",
      },
    });
    expect(advisoryOnSafetyGoal.outcome).not.toBe("approved");
    expect(advisoryOnSafetyGoal.openIssues).toHaveLength(1);
    expect(advisoryOnSafetyGoal.openIssues[0]?.safetyProtected).toBe(true);
    expect(advisoryOnSafetyGoal.advisories).toHaveLength(0);

    const insufficientWithNewSafety = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "insufficient_evidence",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g1"],
        findings: [
          makeFinding({
            id: "SEC-IE",
            severity: "blocker",
            category: "requirement_gap",
            goalId: "g1",
            safetyProtected: false,
            file: "src/secret.ts",
            summary: "unverified secret scrub path",
          }),
        ],
        summary: "need evidence verification",
      },
    });
    expect(insufficientWithNewSafety.outcome).toBe("supplement");
    expect(insufficientWithNewSafety.nextConvergence.issueLedger).toHaveLength(1);
    expect(insufficientWithNewSafety.nextConvergence.nextIssueSeq).toBe(2);

    const trivialNoteSafetyClose = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: insufficientWithNewSafety.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        issueResolutions: [{ issueKey: "ISS-01", status: "closed", note: "ok" }],
        findings: [
          makeFinding({
            id: "REG-B",
            severity: "blocker",
            category: "regression",
            goalId: "g2",
            safetyProtected: false,
            file: "src/worker.ts",
            summary: "retry timer double-fires on cancel",
          }),
        ],
        summary: "trivial ok note plus new non-safety blocker at SHA_B",
      },
    });
    expect(trivialNoteSafetyClose.outcome).toBe("supplement");
    expect(
      trivialNoteSafetyClose.nextConvergence.issueLedger?.some(
        (i) => i.issueKey === "ISS-02" && i.lastSeenSha === SHA_B && i.status === "open",
      ),
    ).toBe(true);

    const postSupplementSameSha = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: trivialNoteSafetyClose.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        issueResolutions: [
          {
            issueKey: "ISS-01",
            status: "closed",
            verificationEvidence: {
              target: "src/secret.ts:scrub",
              check: "vp test run secret.test.ts",
              result: "all 6 header and body redaction assertions passed",
            },
          },
        ],
        findings: [],
        summary: "ISS-01 proven closed, ISS-02 omitted on same SHA_B",
      },
    });
    expect(postSupplementSameSha.outcome).not.toBe("approved");
    expect(postSupplementSameSha.closedThisRound.some((i) => i.issueKey === "ISS-01")).toBe(true);
    expect(postSupplementSameSha.openIssues.some((i) => i.issueKey === "ISS-02")).toBe(true);
  });

  it("records latestStillOpenNote and priorAuditRef, and never lets a prior audit reference approve a new SHA", () => {
    const opened = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g2", "g2"],
        missingGoalIds: ["g1"],
        findings: [
          makeFinding({ id: "S1-01", goalId: "g1", file: "src/auth.ts", summary: "token leaked" }),
        ],
        summary: "cycle 1",
      },
    });
    expect(opened.nextConvergence.priorAuditRef).toEqual({
      reviewedSha: SHA_A,
      confirmedGoalIds: ["g2"],
      missingGoalIds: ["g1"],
    });

    const stillOpen = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: opened.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g2"],
        missingGoalIds: ["g1"],
        issueResolutions: [
          { issueKey: "ISS-01", status: "still_open", note: "token still leaks from refresh path" },
        ],
        findings: [
          makeFinding({ id: "S2-01", goalId: "g2", file: "src/sub.ts", summary: "journal race" }),
        ],
        summary: "cycle 2",
      },
    });
    const stillOpenItem = stillOpen.nextConvergence.issueLedger?.find(
      (i) => i.issueKey === "ISS-01",
    );
    expect(stillOpenItem?.latestStillOpenNote).toBe("token still leaks from refresh path");
    expect(stillOpenItem?.closureNote).toBeUndefined();
    expect(stillOpen.nextConvergence.priorAuditRef).toEqual({
      reviewedSha: SHA_B,
      confirmedGoalIds: [],
      missingGoalIds: ["g1", "g2"],
    });

    const reReported = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_C,
      convergence: stillOpen.nextConvergence,
      audit: {
        verdict: "blocked",
        reviewedCommitSha: SHA_C,
        workingTreeClean: true,
        confirmedGoalIds: ["g2"],
        missingGoalIds: ["g1"],
        issueResolutions: [
          {
            issueKey: "ISS-01",
            status: "still_open",
            note: "refresh path fixed; query param still leaks",
          },
        ],
        findings: [
          makeFinding({ id: "S1-01", goalId: "g1", file: "src/auth.ts", summary: "token leaked" }),
        ],
        summary: "cycle 3",
      },
    });
    expect(
      reReported.nextConvergence.issueLedger?.find((i) => i.issueKey === "ISS-01")
        ?.latestStillOpenNote,
    ).toBe("refresh path fixed; query param still leaks");
    expect(reReported.nextConvergence.priorAuditRef?.reviewedSha).toBe(SHA_C);

    const mismatched = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_C,
      convergence: stillOpen.nextConvergence,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        findings: [],
        summary: "reviewed the wrong commit",
      },
    });
    expect(mismatched.nextConvergence.priorAuditRef).toEqual(
      stillOpen.nextConvergence.priorAuditRef,
    );

    const notApprovedByPriorRef = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_C,
      convergence: {
        ...EMPTY_CONVERGENCE,
        priorAuditRef: { reviewedSha: SHA_A, confirmedGoalIds: ["g1", "g2"], missingGoalIds: [] },
      },
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_C,
        workingTreeClean: true,
        confirmedGoalIds: [],
        missingGoalIds: ["g2"],
        findings: [],
        summary: "g2 regressed at the new commit",
      },
    });
    expect(notApprovedByPriorRef.outcome).toBe("rework");
    expect(notApprovedByPriorRef.updatedGoals.find((g) => g.goalId === "g2")?.status).toBe(
      "unverified",
    );
  });

  it("derives priorAuditRef from validated goals so blocked and out-of-scope goals are never reported verified", () => {
    const blockedDespiteClaim = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2", "G5", "g1"],
        missingGoalIds: [],
        findings: [
          makeFinding({ id: "S1-01", goalId: "g2", file: "src/sub.ts", summary: "journal race" }),
        ],
        summary: "claims every goal incl. an out-of-scope G5",
      },
    });
    expect(blockedDespiteClaim.outcome).toBe("rework");
    expect(blockedDespiteClaim.updatedGoals.find((g) => g.goalId === "g1")?.status).toBe(
      "verified",
    );
    expect(blockedDespiteClaim.updatedGoals.find((g) => g.goalId === "g2")?.status).toBe(
      "unverified",
    );
    expect(blockedDespiteClaim.nextConvergence.priorAuditRef).toEqual({
      reviewedSha: SHA_A,
      confirmedGoalIds: ["g1"],
      missingGoalIds: ["g2"],
    });

    const phantomMissing = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_A,
      convergence: EMPTY_CONVERGENCE,
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_A,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: ["G5"],
        findings: [],
        summary: "lists a goal that is not a frozen target",
      },
    });
    expect(phantomMissing.outcome).toBe("rework");
    expect(phantomMissing.nextConvergence.priorAuditRef).toEqual({
      reviewedSha: SHA_A,
      confirmedGoalIds: ["g1", "g2"],
      missingGoalIds: [],
    });

    const priorRef: V7PriorAuditReference = {
      reviewedSha: SHA_A,
      confirmedGoalIds: ["g2"],
      missingGoalIds: ["g1"],
    };
    const supplement = evaluateV7AuditCycle({
      goals: baseGoals,
      expectedSha: SHA_B,
      convergence: {
        ...EMPTY_CONVERGENCE,
        lastAuditSha: SHA_A,
        evidenceSupplementSha: SHA_A,
        priorAuditRef: priorRef,
        issueLedger: [
          makeLedgerIssue({
            issueKey: "ISS-01",
            safetyProtected: true,
            openedAtSha: SHA_A,
          }),
        ],
        nextIssueSeq: 2,
      },
      audit: {
        verdict: "approved",
        reviewedCommitSha: SHA_B,
        workingTreeClean: true,
        confirmedGoalIds: ["g1", "g2"],
        missingGoalIds: [],
        issueResolutions: [{ issueKey: "ISS-01", status: "closed", note: "ok" }],
        findings: [],
        summary: "claims approval with a trivial safety closure",
      },
    });
    expect(supplement.outcome).toBe("supplement");
    expect(supplement.nextConvergence.priorAuditRef).toEqual(priorRef);
    expect(supplement.updatedGoals.every((g) => g.status === "pending")).toBe(true);
  });
});

describe("v7 kernel: computeV7DeliveryOutcome", () => {
  const verifiedGoals: V7GoalItem[] = [
    { goalId: "g1", description: "d1", safetyProtected: true, status: "verified" },
  ];
  const mixedGoals: V7GoalItem[] = [
    { goalId: "g1", description: "d1", safetyProtected: true, status: "verified" },
    { goalId: "g2", description: "d2", safetyProtected: false, status: "unverified" },
  ];

  it("distinguishes delivered, verified, partial (candidateSha only, empty deliveredSha), and blocked", () => {
    expect(
      computeV7DeliveryOutcome({
        goals: verifiedGoals,
        latestHostVerifiedSha: SHA_A,
        bestHostVerifiedSha: SHA_A,
        auditedApprovedSha: SHA_A,
        openBlockers: [],
        delivered: true,
      }),
    ).toMatchObject({
      outcome: "delivered",
      deliveredSha: SHA_A,
      candidateSha: SHA_A,
      allGoalsVerified: true,
      openSafetyIds: [],
    });

    expect(
      computeV7DeliveryOutcome({
        goals: verifiedGoals,
        bestHostVerifiedSha: SHA_A,
        auditedApprovedSha: SHA_A,
        openBlockers: [],
      }),
    ).toMatchObject({
      outcome: "verified",
      deliveredSha: "",
      candidateSha: SHA_A,
      allGoalsVerified: true,
    });

    expect(
      computeV7DeliveryOutcome({
        goals: mixedGoals,
        bestHostVerifiedSha: SHA_A,
        auditedApprovedSha: SHA_A,
        openBlockers: [
          makeFinding({ id: "sec-1", category: "safety_data", safetyProtected: true }),
        ],
      }),
    ).toMatchObject({
      outcome: "partial",
      deliveredSha: "",
      candidateSha: SHA_A,
      allGoalsVerified: false,
      openSafetyIds: ["sec-1"],
    });

    expect(
      computeV7DeliveryOutcome({
        goals: verifiedGoals,
        currentSha: SHA_B,
        openBlockers: [],
      }),
    ).toMatchObject({
      outcome: "blocked",
      deliveredSha: "",
      candidateSha: SHA_B,
      allGoalsVerified: true,
    });
  });
});

describe("v7 hostVerifier", () => {
  it("runs preflight checks on git and non-git directories", async () => {
    const { dir, baseSha } = initGitRepo({ "README.md": "hello\n" });
    const ok = await runV7PreflightOnDisk({ projectPath: dir });
    expect(ok).toEqual({
      ok: true,
      projectRoot: dir,
      branch: "main",
      baseCommitSha: baseSha,
    });

    const nonGit = makeTempDir("steward-v7-nongit-");
    const bad = await runV7PreflightOnDisk({ projectPath: nonGit });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe("NOT_A_GIT_REPOSITORY");

    const missing = await runV7PreflightOnDisk({ projectPath: path.join(nonGit, "nope") });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("PROJECT_DIR_MISSING");
  });

  it("detects deleted test files, renamed-away test files, and modified test configs", async () => {
    const { dir, baseSha } = initGitRepo({
      "package.json": JSON.stringify({ name: "demo", scripts: { test: "node --test" } }),
      "vitest.config.ts": "export default {};\n",
      "tsconfig.app.json": "{}\n",
      "src/a.test.ts": "export const a = 1;\n",
      "src/b.spec.js": "export const b = 2;\n",
      "src/__tests__/helper.ts": "export const c = 3;\n",
      "src/move.test.ts": "export const m = 4;\n",
    });

    const headSha = commitFiles(
      dir,
      {
        "vitest.config.ts": "export default { test: {} };\n",
        "tsconfig.app.json": '{"compilerOptions":{}}\n',
        "src/moved.txt": "export const m = 4;\n",
        "src/new.ts": "export const n = 5;\n",
      },
      ["src/a.test.ts", "src/__tests__/helper.ts", "src/move.test.ts"],
      "delete tests and edit configs",
    );

    const snap = await readV7GitSnapshotOnDisk(dir, baseSha);
    expect(snap.baseCommitSha).toBe(baseSha);
    expect(snap.headSha).toBe(headSha);
    expect(snap.branch).toBe("main");
    expect(snap.clean).toBe(true);
    expect(snap.deletedTestFiles).toEqual([
      "src/__tests__/helper.ts",
      "src/a.test.ts",
      "src/move.test.ts",
    ]);
    expect(snap.modifiedTestConfigFiles).toEqual(["tsconfig.app.json", "vitest.config.ts"]);
    expect(snap.diffStat).toContain("changed");
  });

  it("discovers npm/pnpm scripts and ignores default npm placeholder test script", async () => {
    const npmDir = makeTempDir("steward-v7-npm-");
    fs.writeFileSync(
      path.join(npmDir, "package.json"),
      JSON.stringify({
        scripts: {
          typecheck: "tsc --noEmit",
          test: 'echo "Error: no test specified" && exit 1',
        },
      }),
    );
    expect(await discoverV7BaselineChecksOnDisk(npmDir)).toEqual([
      { id: "typecheck", label: "Typecheck", command: "npm run typecheck", timeoutMs: 120_000 },
    ]);

    const pnpmDir = makeTempDir("steward-v7-pnpm-");
    fs.writeFileSync(path.join(pnpmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.writeFileSync(
      path.join(pnpmDir, "package.json"),
      JSON.stringify({
        scripts: {
          "type-check": "tsc --noEmit",
          lint: "oxlint",
          test: "vitest run",
        },
      }),
    );
    expect(await discoverV7BaselineChecksOnDisk(pnpmDir)).toEqual([
      { id: "type-check", label: "Typecheck", command: "pnpm run type-check", timeoutMs: 120_000 },
      { id: "lint", label: "Lint", command: "pnpm run lint", timeoutMs: 120_000 },
      { id: "test", label: "Tests", command: "pnpm test", timeoutMs: 180_000 },
    ]);
  });

  it("enforces whitelist, clean tree, expectedSha, and test stats semantics", async () => {
    const { dir, baseSha } = initGitRepo({
      "ok.test.mjs":
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('passes', () => assert.equal(1 + 1, 2));\n",
      "skip-partial.test.mjs":
        "import test from 'node:test'; test('ok', () => {}); test('later', { skip: true }, () => {});\n",
      "skip-all.test.mjs":
        "import test from 'node:test'; test('skipped', { skip: true }, () => {});\n",
      "zero-vitest.test.mjs": "console.log('\\x1b[2m      Tests \\x1b[22m 0 passed (0)');\n",
      "mixed-zero.test.mjs":
        "console.log('apps/api test:  Tests  1 passed (1)\\napps/web test:  No test files found, exiting with code 1');\n",
      "ansi-vitest.test.mjs":
        "console.log('\\x1b[2m      Tests \\x1b[22m \\x1b[32m3 passed\\x1b[39m | \\x1b[33m1 skipped\\x1b[39m (4)');\n",
      "mutate.test.mjs":
        "import fs from 'node:fs'; import test from 'node:test'; test('mutates', () => fs.writeFileSync('side-effect.tmp', 'bad'));\n",
      "fail.test.mjs":
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('boom', () => assert.fail('nope'));\n",
    });

    const headSha = commitFiles(dir, { "src.txt": "v2\n" }, [], "touch src");

    const passRes = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "ok",
          label: "Passing node test",
          command: "node --test ok.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(passRes.ok).toBe(true);
    expect(passRes.runs[0]?.testStats).toEqual({
      collected: 1,
      passed: 1,
      skipped: 0,
      failed: 0,
      todo: 0,
    });

    const partialSkip = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "skip-partial",
          label: "Partial skip",
          command: "node --test skip-partial.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(partialSkip.ok).toBe(true);
    expect(partialSkip.warnings.some((w) => w.includes("skipped 1 test"))).toBe(true);

    const allSkipped = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "skip-all",
          label: "All skipped",
          command: "node --test skip-all.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(allSkipped.ok).toBe(false);
    expect(allSkipped.reason).toContain("skipped all");

    const zeroTests = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "zero-vitest",
          label: "Zero tests",
          command: "node --test zero-vitest.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(zeroTests.ok).toBe(false);
    expect(zeroTests.reason).toContain("collected 0 tests");
    expect(zeroTests.runs[0]?.testStats).toEqual({
      collected: 0,
      passed: 0,
      skipped: 0,
      failed: 0,
      todo: 0,
    });

    const mixedZero = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "mixed-zero",
          label: "Mixed workspace tests",
          command: "node --test mixed-zero.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(mixedZero.runs[0]?.exitCode).toBe(0);
    expect(mixedZero.ok).toBe(false);
    expect(mixedZero.reason).toBe(
      'check "Mixed workspace tests" reported no test files found in 1 workspace run(s); every workspace must run tests.',
    );
    expect(mixedZero.runs[0]?.testStats).toEqual({
      collected: 1,
      passed: 1,
      skipped: 0,
      failed: 0,
      todo: 0,
      zeroTestWorkspaces: 1,
    });
    expect(formatV7AgentHostSummary(mixedZero)).toContain(
      "tests: collected=1 passed=1 skipped=0 failed=0 zeroTestWorkspaces=1",
    );

    const ansiVitest = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "ansi-vitest",
          label: "ANSI Vitest output",
          command: "node --test ansi-vitest.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(ansiVitest.ok).toBe(true);
    expect(ansiVitest.runs[0]?.testStats).toEqual({
      collected: 4,
      passed: 3,
      skipped: 1,
      failed: 0,
      todo: 0,
    });
    expect(ansiVitest.warnings.some((w) => w.includes("skipped 1 test"))).toBe(true);

    const mutated = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "mutate",
          label: "Mutating test",
          command: "node --test mutate.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(mutated.ok).toBe(false);
    expect(mutated.reason).toContain("changed during host verification");
    fs.rmSync(path.join(dir, "side-effect.tmp"), { force: true });

    const failedTests = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "fail",
          label: "Failing test",
          command: "node --test fail.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(failedTests.ok).toBe(false);
    expect(failedTests.runs[0]?.failureDiagnostic).toContain(
      "$ node --test fail.test.mjs (cwd=.) -> exit 1",
    );
    expect(failedTests.runs[0]?.failureDiagnostic).toContain("AssertionError");
    expect(failedTests.runs[0]?.failureDiagnostic).toContain("nope");
    expect(failedTests.runs[0]?.failureDiagnostic).toMatch(/fail\.test\.mjs:1:\d+/);
    expect(failedTests.runs[0]?.failureDiagnostic?.length).toBeLessThanOrEqual(600);

    const badCmd = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [{ id: "sh", label: "Shell", command: "sh -c 'echo hi'", timeoutMs: 10_000 }],
    });
    expect(badCmd.ok).toBe(false);
    expect(badCmd.reason).toContain("whitelist");

    const injection = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "inj",
          label: "Injection",
          command: "node --test ok.test.mjs; echo pwn",
          timeoutMs: 10_000,
        },
      ],
    });
    expect(injection.ok).toBe(false);
    expect(injection.reason).toContain("Shell operator");

    const escapeDir = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "esc",
          label: "Escape",
          command: "node --test ok.test.mjs",
          cwdRelative: "..",
          timeoutMs: 10_000,
        },
      ],
    });
    expect(escapeDir.ok).toBe(false);
    expect(escapeDir.reason).toContain("Invalid cwdRelative");

    const wrongSha = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: SHA_A,
      checks: [
        {
          id: "ok",
          label: "Passing node test",
          command: "node --test ok.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(wrongSha.ok).toBe(false);
    expect(wrongSha.reason).toContain("does not match expected SHA");

    fs.writeFileSync(path.join(dir, "dirty.txt"), "uncommitted\n");
    const dirty = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        {
          id: "ok",
          label: "Passing node test",
          command: "node --test ok.test.mjs",
          timeoutMs: 30_000,
        },
      ],
    });
    expect(dirty.ok).toBe(false);
    expect(dirty.reason).toContain("uncommitted changes");
  });

  it("caps compact summary at 4500 chars while preserving all check codes, stats, warnings, and diffStat", () => {
    const hugeLines = Array.from(
      { length: 120 },
      (_, idx) => ` src/module-${idx}/very-long-file-name-${idx}.ts | 10 +++++-----`,
    );
    const hugeDiffStat = [
      ...hugeLines,
      " 120 files changed, 600 insertions(+), 600 deletions(-)",
    ].join("\n");
    const result: V7HostVerifyResult = {
      ok: false,
      reason: 'Check "test" reported 1 failed test(s).',
      snapshot: {
        baseCommitSha: SHA_A,
        headSha: SHA_B,
        branch: "main",
        clean: true,
        changedFiles: Array.from({ length: 120 }, (_, idx) => `src/file-${idx}.ts`),
        deletedTestFiles: ["src/old.test.ts"],
        modifiedTestConfigFiles: ["vitest.config.ts"],
        diffStat: hugeDiffStat,
      },
      runs: [
        {
          checkId: "typecheck",
          label: "Typecheck",
          command: "pnpm run typecheck",
          exitCode: 0,
          timedOut: false,
          stdoutDigest: "abc",
          summary: "x".repeat(600),
        },
        {
          checkId: "unit-tests",
          label: "Tests",
          command: "pnpm test",
          exitCode: 1,
          timedOut: false,
          stdoutDigest: "def",
          summary: "y".repeat(600),
          testStats: { collected: 25, passed: 22, skipped: 2, failed: 1, todo: 0 },
        },
      ],
      warnings: [
        "Deleted test files vs aaaaaaaa: src/old.test.ts",
        "Modified test/build config files vs aaaaaaaa: vitest.config.ts",
      ],
    };

    const text = formatV7CompactHostSummary(result);
    expect(text.length).toBeLessThanOrEqual(4500);
    expect(text).toContain("- typecheck: exit=0");
    expect(text).toContain(
      "- unit-tests: exit=1 [tests: collected=25, passed=22, skipped=2, failed=1]",
    );
    expect(text).toContain("Deleted test files vs aaaaaaaa: src/old.test.ts");
    expect(text).toContain("Modified test/build config files vs aaaaaaaa: vitest.config.ts");
    expect(text).toContain("120 files changed, 600 insertions(+), 600 deletions(-)");
  });
});

describe("v7 hostVerifier: workspace-aware test stats", () => {
  it("keeps only the last Tests line per workspace prefix and sums across workspaces", () => {
    expect(
      parseV7TestStats(
        [
          "apps/api test:  Tests  1 failed | 2 passed (3)",
          "packages/shared test:  Tests  12 passed (12)",
          "apps/api test:  Tests  903 passed (903)",
          "apps/api test:  Finished in 4s",
        ].join("\n"),
      ),
    ).toEqual({ collected: 915, passed: 915, skipped: 0, failed: 0, todo: 0 });
    expect(
      parseV7TestStats(
        "apps/web test:  Tests  10 passed | 2 skipped (12)\napps/api test:  Tests  3 passed (3)",
      ),
    ).toEqual({ collected: 15, passed: 13, skipped: 2, failed: 0, todo: 0 });
    expect(parseV7TestStats("apps/api test:  Tests  1 failed | 2 passed (3)")).toEqual({
      collected: 3,
      passed: 2,
      skipped: 0,
      failed: 1,
      todo: 0,
    });
  });

  it("keeps single-package Vitest, Jest, node --test, zero-test, and no-match semantics", () => {
    expect(
      parseV7TestStats(
        "      Tests  3 passed | 1 skipped (4)\n      Tests  1 failed | 2 passed (3)",
      ),
    ).toEqual({
      collected: 3,
      passed: 2,
      skipped: 0,
      failed: 1,
      todo: 0,
    });
    expect(parseV7TestStats("Tests:       2 passed, 1 skipped, 3 total")).toEqual({
      collected: 3,
      passed: 2,
      skipped: 1,
      failed: 0,
      todo: 0,
    });
    expect(parseV7TestStats("# tests 4\n# pass 3\n# fail 1\n# skipped 2")).toEqual({
      collected: 4,
      passed: 3,
      skipped: 2,
      failed: 1,
      todo: 0,
    });
    expect(parseV7TestStats("      Tests  0 passed (0)")).toEqual({
      collected: 0,
      passed: 0,
      skipped: 0,
      failed: 0,
      todo: 0,
    });
    expect(parseV7TestStats("No test files found, exiting with code 1")).toEqual({
      collected: 0,
      passed: 0,
      skipped: 0,
      failed: 0,
      todo: 0,
      zeroTestWorkspaces: 1,
    });
    expect(parseV7TestStats("build finished in 3s")).toBeUndefined();
  });

  it("requires a workspace separator prefix so test titles containing a Tests count are not summed", () => {
    const title = " ✓ src/foo.test.ts > Suite Tests 2 passed cases";
    expect(parseV7TestStats(title)).toBeUndefined();
    expect(parseV7TestStats("src/foo.test.ts > Suite Tests 2 passed cases")).toBeUndefined();
    expect(parseV7TestStats("> Suite Tests 2 passed cases")).toBeUndefined();

    const mixed = parseV7TestStats(
      [
        title,
        " ✓ src/bar.test.ts > handles: input Tests 2 passed cases",
        "packages/shared test:  Tests  12 passed (12)",
      ].join("\n"),
    );
    expect(mixed).toEqual({ collected: 12, passed: 12, skipped: 0, failed: 0, todo: 0 });

    expect(
      parseV7TestStats(
        [
          "@pkg/name:test:  Tests  3 passed (3)",
          "|@t3tools/web|  Tests  2 passed | 1 skipped (3)",
          `@t3tools/${"long-name-".repeat(9)}test:  Tests  99 passed (99)`,
        ].join("\n"),
      ),
    ).toEqual({ collected: 6, passed: 5, skipped: 1, failed: 0, todo: 0 });
  });

  it("rejects non-summary Tests lines, prefers prefixed workspace summaries, and never reports an unexplained total as 0 skipped", () => {
    for (const output of [
      "✓ example > suite: Tests 2 passed cases",
      "× example > suite: Tests 2 passed",
      " FAIL  src/foo.test.ts > suite: Tests 2 passed (2)",
      "Tests passed successfully",
      "Tests no tests",
      "info: Tests 2 passed in 1.2s",
      "Tests: handles the empty input",
    ]) {
      expect(parseV7TestStats(output), output).toBeUndefined();
    }

    expect(
      parseV7TestStats(
        [
          "api test:  Tests  2 passed (2)",
          "web test:  Tests  2 passed (2)",
          "      Tests  4 passed (4)",
        ].join("\n"),
      ),
    ).toEqual({ collected: 4, passed: 4, skipped: 0, failed: 0, todo: 0 });
    expect(parseV7TestStats("      Tests  4 passed (4)")).toEqual({
      collected: 4,
      passed: 4,
      skipped: 0,
      failed: 0,
      todo: 0,
    });

    expect(parseV7TestStats("      Tests  1 passed (3)")).toBeUndefined();
    expect(parseV7TestStats("      Tests  1 failed | 2 passed (4)")).toBeUndefined();
    expect(parseV7TestStats("Tests: 1 passed, 3 total")).toBeUndefined();
    expect(parseV7TestStats("      Tests  2 passed | 1 todo (3)")).toEqual({
      collected: 3,
      passed: 2,
      skipped: 0,
      failed: 0,
      todo: 1,
    });
  });

  it("keeps the zero-test signal of any workspace when other workspaces ran tests", () => {
    const onePassed = { collected: 1, passed: 1, skipped: 0, failed: 0, todo: 0 };
    expect(
      parseV7TestStats(
        "apps/api test:  Tests  1 passed (1)\napps/web test:  No test files found, exiting with code 1",
      ),
    ).toEqual({ ...onePassed, zeroTestWorkspaces: 1 });
    expect(
      parseV7TestStats(
        "No test files found, exiting with code 1\npackages/shared test:  Tests  1 passed (1)",
      ),
    ).toEqual({ ...onePassed, zeroTestWorkspaces: 1 });
    expect(
      parseV7TestStats("✓ example > handles No test files found\n      Tests  1 passed (1)"),
    ).toEqual(onePassed);
    expect(
      parseV7TestStats("api test:  Tests  1 passed (1)\nweb test:  Tests  0 passed (0)"),
    ).toEqual({ ...onePassed, zeroTestWorkspaces: 1 });
    expect(
      parseV7TestStats(
        "api test:  Tests  1 passed (1)\nweb test:  No test files found\nweb test:  Tests  0 passed (0)",
      ),
    ).toEqual({ ...onePassed, zeroTestWorkspaces: 1 });
    expect(parseV7TestStats("No test files found\n      Tests  1 passed (1)")).toEqual({
      ...onePassed,
      zeroTestWorkspaces: 1,
    });
    expect(parseV7TestStats("No tests found, exiting with code 1\n# tests 1\n# pass 1")).toEqual({
      ...onePassed,
      zeroTestWorkspaces: 1,
    });
    expect(
      parseV7TestStats(
        [
          "apps/a test:  No test files found, exiting with code 1",
          "apps/b test:  No test files found, exiting with code 1",
          "apps/c test:  Tests  1 passed (1)",
        ].join("\n"),
      ),
    ).toEqual({ ...onePassed, zeroTestWorkspaces: 2 });
    expect(
      parseV7TestStats(
        "apps/a test: No test files were skipped by name\napps/c test:  Tests  1 passed (1)",
      ),
    ).toEqual(onePassed);
  });
});

describe("v7 hostVerifier: agent host summary & failure diagnostic", () => {
  const cleanSnapshot = {
    baseCommitSha: SHA_A,
    headSha: SHA_B,
    branch: "main",
    clean: true,
    changedFiles: ["src/a.ts"],
    deletedTestFiles: ["src/old.test.ts"],
    modifiedTestConfigFiles: ["vitest.config.ts"],
    diffStat: " src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
  };

  it("emits a minimal PASS block: no normal stdout, no diffStat, warnings and integrity lists intact", () => {
    const skippedWarning =
      'Check "Tests" skipped 2 test(s) (22 passed); auditor should verify no required tests were skipped.';
    const result: V7HostVerifyResult = {
      ok: true,
      snapshot: cleanSnapshot,
      runs: [
        makeRun({ summary: "exit=0: normal stdout tail" }),
        makeRun({
          checkId: "test",
          label: "Tests",
          command: "pnpm test",
          summary: "exit=0: more stdout noise",
          testStats: { collected: 25, passed: 22, skipped: 2, failed: 0, todo: 0 },
        }),
      ],
      warnings: [skippedWarning],
    };

    const text = formatV7AgentHostSummary(result);
    expect(text).toBe(
      [
        `HOST PASS @ ${SHA_B} (base=aaaaaaaa, clean=true)`,
        "checks: typecheck=ok | test=ok",
        "tests: collected=25 passed=22 skipped=2 failed=0",
        "warnings:",
        `- ${skippedWarning}`,
        "deletedTestFiles: src/old.test.ts",
        "modifiedTestConfigFiles: vitest.config.ts",
      ].join("\n"),
    );
    expect(text).not.toContain("normal stdout tail");
    expect(text).not.toContain("stdout noise");
    expect(text).not.toContain("file changed");

    const noStats = formatV7AgentHostSummary({
      ok: true,
      snapshot: { ...cleanSnapshot, deletedTestFiles: [], modifiedTestConfigFiles: [] },
      runs: [makeRun()],
      warnings: [],
    });
    expect(noStats).toContain("tests: unknown");
    expect(noStats).not.toContain("warnings:");
  });

  it("reports FAIL with reason, per-check state, and failureDiagnostic (summary as fallback)", () => {
    const text = formatV7AgentHostSummary({
      ok: false,
      reason: 'Check "Typecheck" exited with code 2.',
      snapshot: { ...cleanSnapshot, clean: false },
      runs: [
        makeRun({
          exitCode: 2,
          failureDiagnostic:
            "$ pnpm run typecheck (cwd=.) -> exit 2\nsrc/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        }),
        makeRun({
          checkId: "test",
          label: "Tests",
          command: "pnpm test",
          exitCode: 1,
          summary: "exit=1: fallback tail",
        }),
      ],
      warnings: ["Deleted test files vs aaaaaaaa: src/old.test.ts"],
    });
    expect(text.split("\n")[0]).toBe(`HOST FAIL @ ${SHA_B} (base=aaaaaaaa, clean=false)`);
    expect(text).toContain('reason: Check "Typecheck" exited with code 2.');
    expect(text).toContain("checks: typecheck=FAIL | test=FAIL");
    expect(text).toContain(
      "failed typecheck:\n  $ pnpm run typecheck (cwd=.) -> exit 2\n  src/a.ts(12,5): error TS2322",
    );
    expect(text).toContain("failed test:\n  exit=1: fallback tail");
    expect(text).toContain("- Deleted test files vs aaaaaaaa: src/old.test.ts");
    const positions = [
      "tests:",
      "warnings:",
      "deletedTestFiles:",
      "modifiedTestConfigFiles:",
      "failed typecheck:",
      "failed test:",
    ].map((marker) => text.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    const precondition = formatV7AgentHostSummary({
      ok: false,
      reason: "Worktree has uncommitted changes; commit cleanly before verification.",
      snapshot: {
        ...cleanSnapshot,
        clean: false,
        deletedTestFiles: [],
        modifiedTestConfigFiles: [],
      },
      runs: [],
      warnings: [],
    });
    expect(precondition).toBe(
      `HOST FAIL @ ${SHA_B} (base=aaaaaaaa, clean=false)\nreason: Worktree has uncommitted changes; commit cleanly before verification.`,
    );
  });

  it("extracts the first key error with adjacent context, prefers specific errors, and degrades to head/tail lines", () => {
    const base = { command: "pnpm run typecheck", cwdRelative: "apps/web", stderr: "" };
    expect(
      extractV7FailureDiagnostic({ ...base, exitCode: 0, timedOut: false, stdout: "all good" }),
    ).toBeUndefined();

    expect(
      extractV7FailureDiagnostic({
        ...base,
        exitCode: 2,
        timedOut: false,
        stdout: [
          "> tsc --noEmit",
          "",
          "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
          "src/b.ts(30,1): error TS6133: 'x' is declared but its value is never read.",
          "src/b.ts(31,1): error TS6133: 'y' is declared but its value is never read.",
          "src/c.ts(9,1): error TS6133: 'z' is declared but its value is never read.",
          "src/d.ts(9,1): error TS6133: 'w' is declared but its value is never read.",
        ].join("\n"),
      }),
    ).toBe(
      [
        "$ pnpm run typecheck (cwd=apps/web) -> exit 2",
        "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/b.ts(30,1): error TS6133: 'x' is declared but its value is never read.",
        "src/b.ts(31,1): error TS6133: 'y' is declared but its value is never read.",
        "src/c.ts(9,1): error TS6133: 'z' is declared but its value is never read.",
      ].join("\n"),
    );

    expect(
      extractV7FailureDiagnostic({
        command: "pnpm test",
        exitCode: 1,
        timedOut: false,
        stdout: [
          "\u001b[2m RUN \u001b[22m v2.1.4 /repo",
          "⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
          " FAIL  src/redaction.test.ts > redacts tokens",
          "AssertionError: expected 'abc' to be '***'",
          " ❯ src/redaction.test.ts:12:19",
          "      10| render(token)",
          "      11| // next",
          "      12| expect(out).toBe('***')",
          "      13| })",
          "Test Files  1 failed (1)",
        ].join("\n"),
        stderr: " ELIFECYCLE  Command failed with exit code 1.",
      }),
    ).toBe(
      [
        "$ pnpm test (cwd=.) -> exit 1",
        "FAIL  src/redaction.test.ts > redacts tokens",
        "AssertionError: expected 'abc' to be '***'",
        "❯ src/redaction.test.ts:12:19",
        "10| render(token)",
      ].join("\n"),
    );

    expect(
      extractV7FailureDiagnostic({
        command: "pnpm test",
        exitCode: 1,
        timedOut: false,
        stdout: "log line\nError: expected rejection logged by the test\nmore log",
        stderr: " FAIL  src/b.test.ts > suite\nTypeError: x is not a function",
      }),
    ).toBe(
      "$ pnpm test (cwd=.) -> exit 1\nFAIL  src/b.test.ts > suite\nTypeError: x is not a function",
    );

    expect(
      extractV7FailureDiagnostic({
        command: "oxlint",
        exitCode: 1,
        timedOut: false,
        stdout: ["l1", "l2", "l3", "l4", "l5", "l6", "Found 3 warnings"].join("\n"),
        stderr: "",
      }),
    ).toBe("$ oxlint (cwd=.) -> exit 1\nl1\nl2\n...\nl5\nl6\nFound 3 warnings");
    expect(
      extractV7FailureDiagnostic({
        command: "oxlint",
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: " \n",
      }),
    ).toBe("$ oxlint (cwd=.) -> exit 1\n(no output)");
  });

  it("locates the project source line past node:internal and node_modules frames without dropping vendor-only locations", () => {
    expect(
      extractV7FailureDiagnostic({
        command: "node app.mjs",
        cwdRelative: "apps/web",
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: [
          "Error: Cannot find module './missing'",
          "Require stack:",
          "- /repo/src/boot.ts",
          "    at Module._resolveFilename (/repo/node_modules/mock-require/index.js:12:40)",
          "    at Module._load (/repo/node_modules/mock-require/index.js:30:18)",
          "    at Object.<anonymous> (/repo/src/boot.ts:7:1)",
          "    at node:internal/main/run_main_module:23:47",
        ].join("\n"),
      }),
    ).toBe(
      [
        "$ node app.mjs (cwd=apps/web) -> exit 1",
        "Error: Cannot find module './missing'",
        "Require stack:",
        "- /repo/src/boot.ts",
        "at Module._resolveFilename (/repo/node_modules/mock-require/index.js:12:40)",
        "at Object.<anonymous> (/repo/src/boot.ts:7:1)",
      ].join("\n"),
    );

    expect(
      extractV7FailureDiagnostic({
        command: "vp test run src/api.test.ts",
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: [
          "TypeError: x is not a function",
          "code: 'ERR_UNKNOWN'",
          "thrown at the call site below",
          "    at run (/repo/node_modules/vitest/dist/chunks/index.js:10:5)",
          "    at file:///repo/src/api.ts:42:11",
        ].join("\n"),
      }),
    ).toBe(
      [
        "$ vp test run src/api.test.ts (cwd=.) -> exit 1",
        "TypeError: x is not a function",
        "code: 'ERR_UNKNOWN'",
        "thrown at the call site below",
        "at run (/repo/node_modules/vitest/dist/chunks/index.js:10:5)",
        "at file:///repo/src/api.ts:42:11",
      ].join("\n"),
    );

    expect(
      extractV7FailureDiagnostic({
        command: "node build.mjs",
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: [
          "TypeError: x is not a function",
          "code: 'ERR_UNKNOWN'",
          "description: 'bad call'",
          "thrown at the call site below",
          "    at Object.<anonymous> (/repo/node_modules/foo/index.js:10:5)",
          "    at Object.<anonymous> (/repo/node_modules/bar/lib/util.js:20:5)",
        ].join("\n"),
      }),
    ).toBe(
      [
        "$ node build.mjs (cwd=.) -> exit 1",
        "TypeError: x is not a function",
        "code: 'ERR_UNKNOWN'",
        "description: 'bad call'",
        "thrown at the call site below",
        "at Object.<anonymous> (/repo/node_modules/foo/index.js:10:5)",
      ].join("\n"),
    );
  });

  it("reports TIMEOUT tails and spawn errors, and caps the diagnostic at 600 chars", () => {
    expect(
      extractV7FailureDiagnostic({
        command: "pnpm test",
        exitCode: 124,
        timedOut: true,
        stdout: " RUN  v1.0 /repo\n ✓ a.test.ts\n ❯ b.test.ts (hangs)\n",
        stderr: "",
      }),
    ).toBe("$ pnpm test (cwd=.) -> TIMEOUT\nRUN  v1.0 /repo\n✓ a.test.ts\n❯ b.test.ts (hangs)");

    const spawnFailure = extractV7FailureDiagnostic({
      command: "pnpm run typecheck",
      exitCode: 127,
      timedOut: false,
      stdout: "",
      stderr: "",
      spawnError: "spawn pnpm ENOENT",
    });
    expect(spawnFailure).toBe(
      "$ pnpm run typecheck (cwd=.) -> exit 127\nspawn_error: spawn pnpm ENOENT\n(no output)",
    );

    const capped = extractV7FailureDiagnostic({
      command: "node --test x.test.mjs",
      exitCode: 1,
      timedOut: false,
      stdout: ["not ok 1 - boom", ...Array.from({ length: 8 }, () => "x".repeat(400))].join("\n"),
      stderr: "",
    });
    expect(capped?.length).toBeLessThanOrEqual(600);
    expect(capped?.startsWith("$ node --test x.test.mjs (cwd=.) -> exit 1\nnot ok 1 - boom")).toBe(
      true,
    );
  });

  it("keeps the located source line intact by clipping context lines when the 600-char cap binds", () => {
    const contextLine = (idx: number) => `${idx} ${"x".repeat(197)}`;
    const diagnostic = extractV7FailureDiagnostic({
      command: "pnpm test",
      exitCode: 1,
      timedOut: false,
      stdout: [
        "AssertionError: expected 'abc' to be '***'",
        contextLine(1),
        contextLine(2),
        contextLine(3),
        "at src/foo.ts:21:9",
      ].join("\n"),
      stderr: "",
    });
    expect(diagnostic?.split("\n")).toEqual([
      "$ pnpm test (cwd=.) -> exit 1",
      "AssertionError: expected 'abc' to be '***'",
      expect.stringMatching(/^1 x+…$/),
      expect.stringMatching(/^2 x+…$/),
      expect.stringMatching(/^3 x+…$/),
      "at src/foo.ts:21:9",
    ]);
    expect(diagnostic?.length).toBeLessThanOrEqual(600);

    const withSpawnError = extractV7FailureDiagnostic({
      command: "node app.mjs",
      cwdRelative: "apps/web",
      exitCode: 127,
      timedOut: false,
      stdout: "",
      stderr: [
        `TypeError: ${"t".repeat(189)}`,
        contextLine(1),
        contextLine(2),
        contextLine(3),
        "at src/foo.ts:21:9",
      ].join("\n"),
      spawnError: "spawn node ENOENT",
    });
    expect(withSpawnError?.split("\n")).toEqual([
      "$ node app.mjs (cwd=apps/web) -> exit 127",
      "spawn_error: spawn node ENOENT",
      `TypeError: ${"t".repeat(189)}`,
      expect.stringMatching(/^1 x+…$/),
      expect.stringMatching(/^2 x+…$/),
      expect.stringMatching(/^3 x+…$/),
      "at src/foo.ts:21:9",
    ]);
    expect(withSpawnError?.length).toBeLessThanOrEqual(600);
  });

  it("keeps integrity facts ahead of failure details so the 2400-char Lead feedback clip cannot drop them", () => {
    const failedRun = (idx: number): V7HostCheckRun => ({
      ...makeRun({ checkId: `check-${idx}`, label: `Check ${idx}`, exitCode: 1 }),
      failureDiagnostic:
        extractV7FailureDiagnostic({
          command: `pnpm run check${idx}`,
          exitCode: 1,
          timedOut: false,
          stdout: [
            "Error: check failed",
            ...Array.from({ length: 3 }, (_, line) => `${line} ${"y".repeat(197)}`),
          ].join("\n"),
          stderr: "",
        }) ?? "",
    });
    const skippedWarning =
      'Check "Tests" skipped 2 test(s) (22 passed); auditor should verify no required tests were skipped.';
    const integrityFacts = [
      skippedWarning,
      "- Deleted test files vs aaaaaaaa: src/old.test.ts",
      "- Modified test/build config files vs aaaaaaaa: vitest.config.ts",
      "deletedTestFiles: src/old.test.ts",
      "modifiedTestConfigFiles: vitest.config.ts",
    ];
    const result: V7HostVerifyResult = {
      ok: false,
      reason: 'check "check-1" exited with code 1.',
      snapshot: cleanSnapshot,
      runs: [failedRun(1), failedRun(2), failedRun(3), failedRun(4)],
      warnings: [
        skippedWarning,
        "Deleted test files vs aaaaaaaa: src/old.test.ts",
        "Modified test/build config files vs aaaaaaaa: vitest.config.ts",
      ],
    };
    const leadContext = (summary: string) =>
      sectionOf(
        buildV7LeadBrief({
          ...LEAD_INPUT,
          mode: "full",
          openIssues: [],
          interjections: [],
          leadFeedback: `Host verification failed at ${SHA_B.slice(0, 8)}. Fix, re-run locally, commit cleanly:\n${summary}`,
        }),
        "context",
      );

    const summary = formatV7AgentHostSummary(result);
    expect(summary).toContain("failed check-4:");
    const context = leadContext(summary);
    expect(context).toContain("...(truncated)");
    expect(context).not.toContain("failed check-4:");
    for (const fact of integrityFacts) expect(context).toContain(fact);

    const deleted = Array.from(
      { length: 60 },
      (_, idx) => `src/legacy-${String(idx).padStart(2, "0")}.test.ts`,
    );
    const oversized = formatV7AgentHostSummary({
      ...result,
      snapshot: { ...cleanSnapshot, deletedTestFiles: deleted },
      warnings: [
        skippedWarning,
        `Deleted test files vs aaaaaaaa: ${deleted.join(", ")}`,
        "Modified test/build config files vs aaaaaaaa: vitest.config.ts",
      ],
    });
    const oversizedContext = leadContext(oversized);
    expect(oversizedContext).toContain("deletedTestFiles: src/legacy-00.test.ts");
    expect(oversizedContext).toContain("modifiedTestConfigFiles: vitest.config.ts");
    expect(oversizedContext).toContain("failed check-1:");
    expect(oversizedContext).toContain("...(truncated)");
  });
});

describe("v7 hostVerifier: git delta", () => {
  it("reads the real incremental delta between commits and refuses invalid or non-ancestor ranges", async () => {
    const { dir, baseSha } = initGitRepo({
      "src/a.ts": "export const a = 1;\n",
      "src/keep.test.ts": "export const k = 1;\n",
      "vitest.config.ts": "export default {};\n",
    });
    const first = commitFiles(
      dir,
      { "src/a.ts": "export const a = 2;\n", "src/added.ts": "export const n = 1;\n" },
      [],
      "first change",
    );
    const second = commitFiles(
      dir,
      { "vitest.config.ts": "export default { test: {} };\n" },
      ["src/keep.test.ts"],
      "second change",
    );

    const incremental = await readV7GitDeltaOnDisk(dir, first, second);
    expect(incremental).toMatchObject({
      fromSha: first,
      toSha: second,
      isAncestor: true,
      changedFiles: ["src/keep.test.ts", "vitest.config.ts"],
      deletedTestFiles: ["src/keep.test.ts"],
      modifiedTestConfigFiles: ["vitest.config.ts"],
    });
    expect(incremental.diffStat).toContain("2 files changed");

    const cumulative = await readV7GitDeltaOnDisk(dir, baseSha, second);
    expect(cumulative.isAncestor).toBe(true);
    expect(cumulative.changedFiles).toEqual([
      "src/a.ts",
      "src/added.ts",
      "src/keep.test.ts",
      "vitest.config.ts",
    ]);

    const empty = {
      changedFiles: [],
      deletedTestFiles: [],
      modifiedTestConfigFiles: [],
      diffStat: "",
    };
    expect(await readV7GitDeltaOnDisk(dir, second, first)).toEqual({
      fromSha: second,
      toSha: first,
      isAncestor: false,
      ...empty,
    });
    expect(await readV7GitDeltaOnDisk(dir, first, first)).toEqual({
      fromSha: first,
      toSha: first,
      isAncestor: false,
      ...empty,
    });
    expect(await readV7GitDeltaOnDisk(dir, "not-a-sha", second)).toEqual({
      fromSha: "not-a-sha",
      toSha: second,
      isAncestor: false,
      ...empty,
    });
    expect(await readV7GitDeltaOnDisk(path.join(dir, "missing"), first, second)).toMatchObject({
      isAncestor: false,
      ...empty,
    });
  });

  it("refuses to present an unreadable diff as a clean empty delta or baseline", async () => {
    const { dir, baseSha } = initGitRepo({
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { test: "node --test ok.test.mjs" },
      }),
      "ok.test.mjs": "import test from 'node:test'; test('passes', () => {});\n",
      "src/a.ts": "export const a = 1;\n",
      "src/keep.test.ts": "export const k = 1;\n",
    });
    const headSha = commitFiles(
      dir,
      { "src/a.ts": "export const a = 2;\n" },
      ["src/keep.test.ts"],
      "delete a test",
    );

    const baseTree = git(dir, "rev-parse", `${baseSha}^{tree}`);
    const objectPath = path.join(dir, ".git", "objects", baseTree.slice(0, 2), baseTree.slice(2));
    fs.chmodSync(objectPath, 0o644);
    fs.writeFileSync(objectPath, "not a zlib stream", "utf8");
    expect(git(dir, "merge-base", "--is-ancestor", baseSha, headSha)).toBe("");

    expect(await readV7GitDeltaOnDisk(dir, baseSha, headSha)).toEqual({
      fromSha: baseSha,
      toSha: headSha,
      isAncestor: false,
      changedFiles: [],
      deletedTestFiles: [],
      modifiedTestConfigFiles: [],
      diffStat: "",
      diffReadOk: false,
    });
    expect(await readV7GitSnapshotOnDisk(dir, baseSha)).toMatchObject({
      headSha,
      clean: true,
      changedFiles: [],
      deletedTestFiles: [],
      modifiedTestConfigFiles: [],
      diffReadOk: false,
    });

    const verified = await runV7HostVerificationOnDisk({
      worktreePath: dir,
      baseCommitSha: baseSha,
      expectedSha: headSha,
      checks: [
        { id: "test", label: "Tests", command: "node --test ok.test.mjs", timeoutMs: 30_000 },
      ],
    });
    expect(verified.ok).toBe(true);
    expect(verified.warnings).toEqual([
      `Baseline diff vs ${baseSha.slice(0, 8)} could not be read; deleted test files and modified test/build config files may be missing from this report.`,
    ]);
    expect(formatV7AgentHostSummary(verified)).toContain(
      `- Baseline diff vs ${baseSha.slice(0, 8)} could not be read`,
    );
  });
});

const BRIEF_GOALS: V7GoalItem[] = [
  {
    goalId: "GOAL-01",
    description: "redact secrets in preview output",
    safetyProtected: true,
    status: "verified",
  },
  {
    goalId: "GOAL-02",
    description: "keep recovery journal durable",
    safetyProtected: false,
    status: "unverified",
  },
];
const LONG_REQUIREMENT = Array.from(
  { length: 80 },
  (_, idx) =>
    `Requirement clause ${idx}: the subsystem must behave deterministically under load and report every failure.`,
).join("\n");
const BRIEF_ISSUES: V7IssueLedgerItem[] = [
  makeLedgerIssue({
    issueKey: "ISS-01",
    sourceFindingId: "S2-01",
    goalId: "GOAL-01",
    file: "src/redaction.ts",
    summary: "refresh_token leak in preview",
    evidence: "preview.ts:42 renders the token suffix unmasked",
    safetyProtected: true,
    reworkAttempts: 2,
    latestStillOpenNote: "x-api-key still unredacted at preview.ts:44",
  }),
  makeLedgerIssue({
    issueKey: "ISS-02",
    sourceFindingId: "S3-01",
    goalId: "GOAL-02",
    file: "src/publish.ts",
    summary: "recovery journal deleted before SQLite commit",
    evidence: "publish.ts:18 unlinks the journal first",
  }),
];
const LEAD_INPUT = {
  project: "/repo",
  baseRef: "main",
  baseCommitSha: SHA_A,
  requirement: LONG_REQUIREMENT,
  goals: BRIEF_GOALS,
  outOfScope: ["deploy to prod host", "[GOAL-03][host] install global CLI"],
};
const PRIOR_AUDIT_REF = {
  reviewedSha: SHA_B,
  confirmedGoalIds: ["GOAL-01"],
  missingGoalIds: ["GOAL-02"],
};

function sectionOf(brief: string, tag: string): string {
  const start = brief.indexOf(`<${tag}`);
  const end = brief.indexOf(`</${tag}>`, start);
  return start === -1 || end === -1 ? "" : brief.slice(start + tag.length + 2, end);
}

function expectSectionOrder(brief: string, tags: readonly string[]): void {
  const positions = tags.map((tag) => brief.indexOf(`<${tag}`));
  expect(
    positions.every((position) => position >= 0),
    tags.join(","),
  ).toBe(true);
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
}

describe("v7 kernel: lead brief", () => {
  it("groups open issues by goal and file while keeping every ISS-* entry and clipping long evidence", () => {
    const grouped = formatV7LeadOpenIssuesGrouped(
      [
        makeLedgerIssue({
          issueKey: "ISS-01",
          goalId: "GOAL-01",
          file: "src/redaction.ts",
          evidence: "e".repeat(1500),
        }),
        makeLedgerIssue({
          issueKey: "ISS-02",
          goalId: "GOAL-01",
          file: "./src/Redaction.ts:12",
          safetyProtected: true,
          evidence: "short",
        }),
        makeLedgerIssue({ issueKey: "ISS-03", goalId: "GOAL-02", file: "src/publish.ts" }),
      ],
      BRIEF_GOALS,
    );
    expect(grouped.startsWith('<issues open="3">')).toBe(true);
    expect(grouped.match(/\| File: /g)).toHaveLength(2);
    expect(grouped).toContain("[GOAL-01 [SAFETY]] | File: src/redaction.ts");
    expect(grouped).toContain(
      "- [ISS-01] ref=S1-01 | [SAFETY] blocker/requirement_gap | attempts=0",
    );
    expect(grouped).toContain(
      "- [ISS-02] ref=S1-01 | [SAFETY] blocker/requirement_gap | attempts=0",
    );
    expect(grouped).toContain(
      "[GOAL-02] | File: src/publish.ts\n- [ISS-03] ref=S1-01 | blocker/requirement_gap | attempts=0",
    );
    expect(grouped).toContain("e".repeat(1185));
    expect(grouped).not.toContain("e".repeat(1186));
    expect(grouped).not.toContain("redact secrets in preview output");
    expect(grouped).not.toContain("keep recovery journal durable");
    expect(formatV7LeadOpenIssuesGrouped([], BRIEF_GOALS)).toBe("");
  });

  it("states a goal description once across the whole brief when one safety goal has open issues in several files", () => {
    const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
    const twoFiles: V7IssueLedgerItem[] = [
      makeLedgerIssue({
        issueKey: "ISS-07",
        sourceFindingId: "S9-01",
        goalId: "GOAL-01",
        file: "src/redaction.ts",
        summary: "token suffix rendered unmasked",
        safetyProtected: true,
      }),
      makeLedgerIssue({
        issueKey: "ISS-08",
        sourceFindingId: "S9-02",
        goalId: "GOAL-01",
        file: "src/redaction.test.ts",
        summary: "regression test asserts the leaked value",
        safetyProtected: true,
      }),
    ];
    const inputs = { ...LEAD_INPUT, openIssues: twoFiles, interjections: [] };

    const delta = buildV7LeadBrief({ ...inputs, mode: "delta" });
    expect(delta).toContain("[GOAL-01 [SAFETY]] | File: src/redaction.ts\n- [ISS-07]");
    expect(delta).toContain("[GOAL-01 [SAFETY]] | File: src/redaction.test.ts\n- [ISS-08]");
    expect(occurrences(delta, "redact secrets in preview output")).toBe(1);
    expect(sectionOf(delta, "task")).toContain(
      "GOAL-01 [SAFETY]: redact secrets in preview output",
    );

    const full = buildV7LeadBrief({ ...inputs, mode: "full" });
    expect(occurrences(full, "redact secrets in preview output")).toBe(1);

    const verified = buildV7LeadBrief({ ...inputs, mode: "delta", priorAuditRef: PRIOR_AUDIT_REF });
    expect(occurrences(verified, "redact secrets in preview output")).toBe(0);
    expect(verified).toContain("[GOAL-01 [SAFETY]] | File: src/redaction.ts");
  });

  it("full mode pins task and issues on top and compresses the rework directive", () => {
    const full = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "full",
      openIssues: BRIEF_ISSUES,
      priorAuditRef: PRIOR_AUDIT_REF,
      interjections: ["Also handle the empty edge case"],
      leadFeedback: "Audit cycle 2 @ bbbbbbbb (0 closed, 2 open): journal race persists",
      handoff: "(blocked @ aaaaaaaa): stopped at the redaction helper",
    });
    expectSectionOrder(full, [
      "task",
      "issues",
      "rework",
      "interjections",
      "out_of_scope",
      "context",
      "exit",
    ]);
    expect(full).toContain(`<requirement>\n${LONG_REQUIREMENT}\n</requirement>`);
    expect(full).toContain("- GOAL-01 [SAFETY]: redact secrets in preview output");
    expect(full).toContain("- GOAL-02: keep recovery journal durable");
    expect(full).toContain("Own task decomposition, implementation, debugging");
    expect(full).toContain(
      "NEW USER DIRECTIVES (handle immediately):\n- Also handle the empty edge case",
    );
    expect(full).toContain("Steward feedback & context:\nAudit cycle 2 @ bbbbbbbb");
    expect(full).toContain(
      "Previous Lead handoff: (blocked @ aaaaaaaa): stopped at the redaction helper",
    );
    expect(full).toContain(
      "then return V7LeadReceipt { status: continue | ready_for_review | blocked",
    );

    const directive = sectionOf(full, "rework").trim();
    expect(directive.length).toBeLessThan(420);
    expect(directive).toContain(
      "invariant -> reachable states -> failure transition -> recovery -> observable result",
    );
    expect(directive).toContain("old-state compatible");
    expect(directive).toContain("Return `addressedIssues` per ISS-*");
    expect(directive).toContain("Never write ISS-* or commit SHAs into code comments");
    expect(directive).toContain("Name the state or transition missed before");

    const freshIssues = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "full",
      openIssues: [BRIEF_ISSUES[1]!],
      interjections: [],
    });
    expect(sectionOf(freshIssues, "rework").trim().length).toBeLessThan(340);
    expect(sectionOf(freshIssues, "rework")).not.toContain(
      "Name the state or transition missed before",
    );

    const clean = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "full",
      openIssues: [],
      interjections: [],
    });
    expect(clean).not.toContain("<issues");
    expect(clean).not.toContain("<rework>");
    expect(clean).not.toContain("<interjections>");
    expect(clean).not.toContain("<context>");
  });

  it("delta mode drops the requirement and role wall but keeps safety, scope, feedback, and prior-audit anchors", () => {
    const full = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "full",
      openIssues: BRIEF_ISSUES,
      interjections: [],
    });
    const delta = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "delta",
      openIssues: BRIEF_ISSUES,
      priorAuditRef: PRIOR_AUDIT_REF,
      interjections: [],
      leadFeedback: "Audit cycle 2 @ bbbbbbbb (0 closed, 2 open): journal race persists",
    });
    expect(delta.length).toBeLessThan(full.length / 2);
    expect(delta).not.toContain("Requirement clause 1");
    expect(delta).not.toContain("<requirement>");
    expect(delta).not.toContain("Own task decomposition");
    expectSectionOrder(delta, ["issues", "rework", "task", "out_of_scope", "context", "exit"]);
    expect(delta).toContain('<task mode="delta">');
    expect(delta).toContain("Unverified / focus goals: GOAL-02: keep recovery journal durable");
    expect(delta).toContain(
      "Previously verified @ bbbbbbbb (reference only; avoid unrelated edits): GOAL-01 [SAFETY]",
    );
    expect(delta).not.toContain("Frozen safety goals:");
    expect(delta).toContain(
      "<out_of_scope>\n- deploy to prod host\n- [GOAL-03][host] install global CLI\n</out_of_scope>",
    );
    expect(delta).toContain("- [ISS-01] ref=S2-01 | [SAFETY] blocker/requirement_gap | attempts=2");
    expect(delta).toContain("Latest audit check: x-api-key still unredacted at preview.ts:44");
    expect(delta).toContain("Steward feedback & context:\nAudit cycle 2 @ bbbbbbbb");
    expect(sectionOf(delta, "exit")).toContain("Commit cleanly, then return V7LeadReceipt.");

    const noPriorAudit = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "delta",
      openIssues: [],
      interjections: [],
    });
    expect(noPriorAudit).not.toContain("Previously verified @");
    expect(sectionOf(noPriorAudit, "task")).toContain(
      "Unverified / focus goals: GOAL-01 [SAFETY]: redact secrets in preview output; GOAL-02: keep recovery journal durable",
    );
  });

  it("leads delta turns with live counterexamples and lists each frozen goal exactly once", () => {
    const invalidated = invalidateV7GoalsForNewCommit([
      ...BRIEF_GOALS,
      {
        goalId: "GOAL-03",
        description: "never log raw credentials",
        safetyProtected: true,
        status: "verified",
      },
    ]);
    const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
    const leadFeedback = "Audit cycle 2 @ bbbbbbbb (0 closed, 2 open): journal race persists";

    const withPrior = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "delta",
      goals: invalidated,
      openIssues: BRIEF_ISSUES,
      priorAuditRef: PRIOR_AUDIT_REF,
      interjections: ["Handle the empty edge case first"],
      leadFeedback,
    });
    expectSectionOrder(withPrior, [
      "interjections",
      "issues",
      "rework",
      "task",
      "out_of_scope",
      "context",
      "exit",
    ]);
    expect(withPrior.indexOf("- [ISS-01]")).toBeLessThan(withPrior.indexOf('<task mode="delta">'));
    expect(withPrior).toContain("Steward feedback & context:\nAudit cycle 2 @ bbbbbbbb");
    const withPriorTask = sectionOf(withPrior, "task");
    expect(withPriorTask).toContain(
      "Unverified / focus goals: GOAL-02: keep recovery journal durable; GOAL-03 [SAFETY]: never log raw credentials",
    );
    expect(withPriorTask).toContain(
      "Previously verified @ bbbbbbbb (reference only; avoid unrelated edits): GOAL-01 [SAFETY]",
    );
    expect(withPriorTask).not.toContain("redact secrets in preview output");
    expect(occurrences(withPriorTask, "keep recovery journal durable")).toBe(1);
    expect(occurrences(withPriorTask, "never log raw credentials")).toBe(1);
    expect(occurrences(withPriorTask, "GOAL-01")).toBe(1);
    expect(withPriorTask).not.toContain("Remaining goals");

    const noPrior = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "delta",
      goals: invalidated,
      openIssues: BRIEF_ISSUES,
      interjections: [],
    });
    expectSectionOrder(noPrior, ["issues", "rework", "task", "out_of_scope", "exit"]);
    const noPriorTask = sectionOf(noPrior, "task");
    expect(noPriorTask).toContain(
      "Unverified / focus goals: GOAL-01 [SAFETY]: redact secrets in preview output; GOAL-02: keep recovery journal durable; GOAL-03 [SAFETY]: never log raw credentials",
    );
    expect(noPriorTask).not.toContain("Previously verified @");
    for (const description of [
      "redact secrets in preview output",
      "keep recovery journal durable",
      "never log raw credentials",
    ]) {
      expect(occurrences(noPriorTask, description)).toBe(1);
    }

    const cleanDelta = buildV7LeadBrief({
      ...LEAD_INPUT,
      mode: "delta",
      goals: invalidated,
      openIssues: [],
      priorAuditRef: PRIOR_AUDIT_REF,
      interjections: ["Also handle the empty edge case"],
    });
    expect(cleanDelta).not.toContain("<issues");
    expect(cleanDelta).not.toContain("<rework>");
    expectSectionOrder(cleanDelta, ["interjections", "task", "out_of_scope", "exit"]);
  });
});

describe("v7 kernel: audit, triage, evidence, and align briefs", () => {
  const baseSnapshot = {
    changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
    deletedTestFiles: [],
    modifiedTestConfigFiles: [],
    diffStat:
      " src/a.ts | 2 +-\n src/b.ts | 4 ++--\n src/c.ts | 1 +\n 3 files changed, 7 insertions(+), 3 deletions(-)",
  };
  const delta = {
    fromSha: SHA_B,
    toSha: SHA_C,
    isAncestor: true,
    changedFiles: ["src/c.ts"],
    deletedTestFiles: [],
    modifiedTestConfigFiles: [],
    diffStat: " src/c.ts | 1 +\n 1 file changed, 1 insertion(+)",
  };
  const auditInput = {
    mode: "delta" as const,
    cycle: 3,
    currentSha: SHA_C,
    baseCommitSha: SHA_A,
    requirement: "Add rate limiting and mask secrets in preview output",
    rangeFromSha: SHA_B,
    goals: BRIEF_GOALS,
    outOfScope: ["deploy to prod host"],
    openIssues: [BRIEF_ISSUES[0]!],
    baseSnapshot,
    hostAgentSummary: `HOST PASS @ ${SHA_C} (base=aaaaaaaa, clean=true)\nchecks: test=ok`,
  };

  it("pins the audit contract on top, prefers the real delta file list, and states the host facts once", () => {
    const brief = buildV7AuditBrief({
      ...auditInput,
      delta,
      leadClaims: [{ issueKey: "ISS-01", fixSummary: "masked", testEvidence: "t" }],
    });
    expectSectionOrder(brief, [
      "audit",
      "range",
      "issues",
      "changes",
      "host_verify",
      "contract",
      "requirement",
      "references",
      "exit",
    ]);
    expect(brief.startsWith('<audit mode="delta">')).toBe(true);
    expect(sectionOf(brief, "audit")).toContain(
      "Resolve EVERY open ISS-* listed in the issues block below",
    );
    expect(sectionOf(brief, "audit")).toContain(
      "`verificationEvidence: { target, check, result }`",
    );
    expect(brief).toContain(
      `Incremental delta ${SHA_B}..${SHA_C} (ancestry verified); full baseline ${SHA_A}..${SHA_C}.`,
    );
    expect(brief).toContain(`<changes source="delta" range="${SHA_B}..${SHA_C}">`);
    expect(sectionOf(brief, "stat")).toContain("src/c.ts | 1 +\n 1 file changed, 1 insertion(+)");
    expect(brief).not.toContain("<files>");
    expect(sectionOf(brief, "changes")).not.toContain("src/a.ts");
    expect(sectionOf(brief, "changes")).not.toContain("WARNING:");
    expect(sectionOf(brief, "host_verify").trim()).toBe(
      `HOST PASS @ ${SHA_C} (base=aaaaaaaa, clean=true)\nchecks: test=ok`,
    );
    expect(brief.match(/HOST PASS/g)).toHaveLength(1);
    expect(sectionOf(brief, "contract")).toContain(
      "Frozen target goals:\n- GOAL-01 [SAFETY]: redact secrets in preview output",
    );
    expect(sectionOf(brief, "contract")).toContain(
      "Non-goals (out of scope):\n- deploy to prod host",
    );
    expect(sectionOf(brief, "exit")).toContain(
      "closing an [SAFETY] issue without `verificationEvidence: { target, check, result }` is rejected",
    );
  });

  it("falls back to the full baseline with a reason when the delta is missing, invalid, or touches tests/config", () => {
    const noDelta = buildV7AuditBrief(auditInput);
    expect(noDelta).toContain(
      `<changes source="baseline" reason="delta unavailable" range="${SHA_A}..${SHA_C}">`,
    );
    expect(noDelta).toContain(`Delta ${SHA_B}..${SHA_C} not used: delta unavailable.`);
    expect(sectionOf(noDelta, "changes")).toContain("src/a.ts | 2 +-");

    const notAncestor = buildV7AuditBrief({
      ...auditInput,
      delta: { ...delta, isAncestor: false, changedFiles: [], diffStat: "" },
    });
    expect(notAncestor).toContain('reason="delta is not an ancestor chain"');
    expect(sectionOf(notAncestor, "changes")).toContain(" src/b.ts | 4 ++--");

    const configTouched = buildV7AuditBrief({
      ...auditInput,
      delta: {
        ...delta,
        changedFiles: ["src/c.ts", "vitest.config.ts"],
        modifiedTestConfigFiles: ["vitest.config.ts"],
      },
    });
    expect(configTouched).toContain('reason="delta modified test/build config"');
    expect(sectionOf(configTouched, "changes")).toContain(
      "WARNING: MODIFIED TEST/BUILD CONFIG FILES (delta): vitest.config.ts",
    );

    const testsDeleted = buildV7AuditBrief({
      ...auditInput,
      delta,
      baseSnapshot: { ...baseSnapshot, deletedTestFiles: ["src/old.test.ts"] },
    });
    expect(testsDeleted).toContain('reason="baseline deleted test files"');
    expect(sectionOf(testsDeleted, "changes")).toContain(
      "WARNING: DELETED TEST FILES (baseline): src/old.test.ts",
    );

    const unreadableDelta = buildV7AuditBrief({
      ...auditInput,
      delta: {
        ...delta,
        isAncestor: false,
        changedFiles: [],
        deletedTestFiles: [],
        modifiedTestConfigFiles: [],
        diffStat: "",
        diffReadOk: false,
      },
    });
    expect(unreadableDelta).toContain('reason="delta diff read failed"');
    expect(unreadableDelta).toContain(`Delta ${SHA_B}..${SHA_C} not used: delta diff read failed.`);
    expect(sectionOf(unreadableDelta, "changes")).toContain("src/a.ts | 2 +-");
    expect(sectionOf(unreadableDelta, "changes")).not.toContain("WARNING:");
    expect(sectionOf(unreadableDelta, "range")).toContain("Full baseline range");

    const inconsistentDelta = buildV7AuditBrief({
      ...auditInput,
      delta: { ...delta, diffReadOk: false },
    });
    expect(inconsistentDelta).toContain('reason="delta diff read failed"');
    expect(sectionOf(inconsistentDelta, "stat")).toContain(
      "src/a.ts | 2 +-\n src/b.ts | 4 ++--\n src/c.ts | 1 +\n 3 files changed, 7 insertions(+), 3 deletions(-)",
    );
    expect(inconsistentDelta).not.toContain("1 file changed, 1 insertion(+)");

    const unreadableBaseline = buildV7AuditBrief({
      ...auditInput,
      delta,
      baseSnapshot: { ...baseSnapshot, diffReadOk: false },
    });
    expect(unreadableBaseline).toContain(`<changes source="delta" range="${SHA_B}..${SHA_C}">`);
    expect(sectionOf(unreadableBaseline, "changes")).toContain(
      `WARNING: BASELINE DIFF READ FAILED (${SHA_A}..${SHA_C}): git diff did not succeed`,
    );
  });

  it("falls back to the full file list when the diff stat abbreviates or renames paths", () => {
    const abbreviated = buildV7AuditBrief({
      ...auditInput,
      delta: {
        ...delta,
        changedFiles: ["packages/deep/nested/src/foo.ts"],
        diffStat:
          " .../deep/nested/src/foo.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
      },
    });
    expect(sectionOf(abbreviated, "files").trim()).toBe("- packages/deep/nested/src/foo.ts");
    expect(sectionOf(abbreviated, "stat").trim()).toBe(
      "1 file changed, 1 insertion(+), 1 deletion(-)",
    );
    expect(abbreviated).not.toContain(".../deep");

    const renamed = buildV7AuditBrief({
      ...auditInput,
      delta: {
        ...delta,
        changedFiles: ["old/a.ts", "old/b.ts"],
        diffStat: " old/{a.ts => b.ts} | 2 +-\n 1 file changed, 2 insertions(+), 2 deletions(-)",
      },
    });
    expect(sectionOf(renamed, "files").trim()).toBe("- old/a.ts\n- old/b.ts");
    expect(sectionOf(renamed, "stat").trim()).toBe(
      "1 file changed, 2 insertions(+), 2 deletions(-)",
    );
  });

  it("compresses Lead self-reports, filters closed history by relevance, and reduces oversized diff stats to the file list plus summary", () => {
    const closedHistory: V7IssueLedgerItem[] = [
      makeLedgerIssue({
        issueKey: "ISS-05",
        goalId: "GOAL-09",
        file: "src/z.ts",
        status: "closed",
        closedAtSha: SHA_A,
        summary: "unrelated",
      }),
      makeLedgerIssue({
        issueKey: "ISS-06",
        goalId: "GOAL-08",
        file: "src/y.ts",
        status: "waived",
        waiverReason: "out of spec",
        summary: "unrelated waived",
      }),
      makeLedgerIssue({
        issueKey: "ISS-02",
        goalId: "GOAL-01",
        file: "src/other.ts",
        status: "closed",
        closedAtSha: SHA_B,
        summary: "same goal",
      }),
      makeLedgerIssue({
        issueKey: "ISS-03",
        goalId: "GOAL-07",
        file: "src/redaction.ts",
        status: "closed",
        closedAtSha: SHA_B,
        summary: "same file",
      }),
    ];
    const brief = buildV7AuditBrief({
      ...auditInput,
      delta,
      ledger: closedHistory,
      leadClaims: [
        {
          issueKey: "ISS-01",
          fixSummary: "x".repeat(600),
          testEvidence: "redaction.test.ts -t token-suffix",
        },
        { issueKey: " ", fixSummary: "dropped" },
      ],
      evidenceNote: "FAILED [failed_goals(GOAL-02)]: journal proof missing",
    });
    const references = sectionOf(brief, "references");
    expect(references).toContain(
      '<lead_claims note="Lead self-report; reference only, verify independently">',
    );
    expect(references).toContain(
      `- [ISS-01] ${"x".repeat(145)} ...(truncated) | tests: redaction.test.ts -t token-suffix`,
    );
    expect(references).not.toContain("x".repeat(146));
    expect(references).not.toContain("dropped");
    expect(references).toContain('<closed_history note="do NOT reopen unless regressed">');
    expect(references).toContain(`- [ISS-02] CLOSED @ bbbbbbbb (src/other.ts): same goal`);
    expect(references).toContain(`- [ISS-03] CLOSED @ bbbbbbbb (src/redaction.ts): same file`);
    expect(references).toContain("Other closed/waived (details omitted): ISS-05, ISS-06");
    expect(references).toContain(
      "<evidence_verification>\nFAILED [failed_goals(GOAL-02)]: journal proof missing\n</evidence_verification>",
    );

    const hugeStat = [
      ...Array.from(
        { length: 60 },
        (_, idx) => ` src/module-${idx}/very-long-file-name-${idx}.ts | 10 +++++-----`,
      ),
      " 60 files changed, 600 insertions(+), 600 deletions(-)",
    ].join("\n");
    const clipped = buildV7AuditBrief({
      ...auditInput,
      baseSnapshot: { ...baseSnapshot, diffStat: hugeStat },
    });
    expect(sectionOf(clipped, "files").trim()).toBe("- src/a.ts\n- src/b.ts\n- src/c.ts");
    expect(sectionOf(clipped, "stat").trim()).toBe(
      "60 files changed, 600 insertions(+), 600 deletions(-)",
    );
  });

  it("anchors the auditor on the original requirement: full for an initial audit, clipped for a delta re-audit", () => {
    const { rangeFromSha: _recheckOnly, ...initialInput } = auditInput;
    const initial = buildV7AuditBrief({
      ...initialInput,
      mode: "initial",
      openIssues: [],
      requirement: LONG_REQUIREMENT,
    });
    expect(sectionOf(initial, "requirement").trim()).toBe(LONG_REQUIREMENT);
    expect(initial).toContain(
      "Non-goals (out of scope):\n- deploy to prod host\n<requirement>\nRequirement clause 0",
    );
    expectSectionOrder(initial, [
      "audit",
      "range",
      "changes",
      "host_verify",
      "contract",
      "requirement",
      "exit",
    ]);

    const reaudit = buildV7AuditBrief({ ...auditInput, delta, requirement: LONG_REQUIREMENT });
    const anchor = sectionOf(reaudit, "requirement").trim();
    expect(anchor).toBe(`${LONG_REQUIREMENT.slice(0, 1485)} ...(truncated)`);
    expect(anchor.length).toBe(1500);
    expect(reaudit).not.toContain("Requirement clause 79");
    expect(reaudit).toContain("...(truncated)\n</requirement>\n</contract>");

    const short = buildV7AuditBrief({
      ...auditInput,
      delta,
      requirement: `  ${"r".repeat(1500)}  `,
    });
    expect(sectionOf(short, "requirement").trim()).toBe("r".repeat(1500));

    const { baseSnapshot: _noBase, ...bareInput } = auditInput;
    const empty = buildV7AuditBrief({ ...bareInput, requirement: "  \n " });
    expect(empty).not.toContain("<requirement>");
    expect(empty).toContain("- deploy to prod host\n</contract>");
  });

  it("states each changed path once: the complete diff stat alone, or the file list plus its summary line", () => {
    const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
    const complete = buildV7AuditBrief({ ...auditInput, delta });
    expect(sectionOf(complete, "stat").trim()).toBe(
      "src/c.ts | 1 +\n 1 file changed, 1 insertion(+)",
    );
    expect(complete).not.toContain("<files>");
    expect(occurrences(complete, "src/c.ts")).toBe(1);

    const wide = {
      ...delta,
      changedFiles: ["src/c.ts", "src/d.ts"],
      diffStat: ` src/c.ts | 1200 ${"+".repeat(1200)}\n src/d.ts | 1 +\n 2 files changed, 1201 insertions(+)`,
    };
    const reduced = buildV7AuditBrief({ ...auditInput, delta: wide });
    expect(sectionOf(reduced, "files").trim()).toBe("- src/c.ts\n- src/d.ts");
    expect(sectionOf(reduced, "stat").trim()).toBe("2 files changed, 1201 insertions(+)");
    expect(reduced).not.toContain("+".repeat(40));
    expect(occurrences(reduced, "src/c.ts")).toBe(1);
    expect(occurrences(reduced, "src/d.ts")).toBe(1);

    const noStat = buildV7AuditBrief({
      ...auditInput,
      delta: { ...delta, changedFiles: ["src/e.ts"], diffStat: " \n  " },
    });
    expect(sectionOf(noStat, "files").trim()).toBe("- src/e.ts");
    expect(noStat).not.toContain("<stat>");

    const { baseSnapshot: _noBase, ...bareInput } = auditInput;
    expect(sectionOf(buildV7AuditBrief(bareInput), "changes")).toContain(
      "(no file list available)",
    );
  });

  it("uses the initial contract without issues and covers triage, evidence, and align briefs", () => {
    const { rangeFromSha: _recheckOnly, ...initialInput } = auditInput;
    const initial = buildV7AuditBrief({ ...initialInput, mode: "initial", openIssues: [] });
    expect(initial.startsWith('<audit mode="initial">')).toBe(true);
    expect(sectionOf(initial, "audit")).toContain("Report ONLY real, reachable security risks");
    expect(sectionOf(initial, "range")).toContain(`Full baseline range ${SHA_A}..${SHA_C}.`);
    expect(initial).not.toContain("<issues");
    expect(initial).not.toContain("not used:");
    expect(initial).not.toContain("<references>");

    const triage = buildV7TriageBrief({
      currentSha: SHA_C,
      requirement: "Add rate limiting and mask secrets in preview output",
      goals: BRIEF_GOALS,
      outOfScope: ["deploy to prod host"],
      disputedIssues: [BRIEF_ISSUES[1]!],
      leadObjections: [
        { issueKey: "ISS-02", reason: "out of spec", evidence: "requirement never asks for this" },
      ],
      hostAgentSummary: "HOST PASS @ cccccccc",
    });
    expect(triage).toContain(`Decide ONLY these issueKeys: ISS-02`);
    expect(triage).toContain("Lead objection: out of spec");
    expect(triage).toContain(
      "<contract>\nFrozen target goals:\n- GOAL-01 [SAFETY]: redact secrets in preview output\n- GOAL-02: keep recovery journal durable\nNon-goals (out of scope):\n- deploy to prod host\n<requirement>\nAdd rate limiting and mask secrets in preview output\n</requirement>\n</contract>",
    );
    expect(triage).toContain(
      "<disputes>\nGoal: GOAL-02 | File: src/publish.ts\n- [ISS-02] ref=S3-01",
    );
    expect(triage).toContain("<host_verify>\nHOST PASS @ cccccccc\n</host_verify>");
    expect(triage).not.toContain("ISS-01");
    expect(triage).toContain("downgrade_to_advisory");

    const { goalId: _g, file: _f, ...unanchoredIssue } = makeLedgerIssue({ issueKey: "ISS-04" });
    const unanchored = buildV7TriageBrief({
      currentSha: SHA_C,
      requirement: LONG_REQUIREMENT,
      goals: BRIEF_GOALS,
      outOfScope: [],
      disputedIssues: [unanchoredIssue],
      leadObjections: [],
      hostAgentSummary: "HOST PASS @ cccccccc",
    });
    expect(sectionOf(unanchored, "requirement")).toBe(
      `\n${LONG_REQUIREMENT.slice(0, 1485)} ...(truncated)\n`,
    );
    expect(unanchored).toContain("<disputes>\nGoal: (general) | File: (unspecified)\n- [ISS-04]");

    const evidence = buildV7EvidenceVerifyBrief({
      currentSha: SHA_C,
      goals: BRIEF_GOALS,
      openIssues: [BRIEF_ISSUES[0]!],
      auditReason: "Open protected issue(s) missing explicit closure evidence: ISS-01.",
      auditSummary: "need proof",
    });
    expect(evidence).toContain(
      "<goals_to_verify>\n- GOAL-01 [SAFETY]: redact secrets in preview output",
    );
    expect(evidence).toContain("- [ISS-01] ref=S2-01");
    expect(evidence).toContain("missing explicit closure evidence: ISS-01. | need proof");
    expect(evidence).toContain(`verifiedCommitSha exactly ${SHA_C}`);

    const align = buildV7AlignBrief({
      project: "/repo",
      requirement: "Add rate limiting",
      attachments: "Attached files: spec.md",
    });
    expect(align).toContain("Do NOT run a deep code audit, tests, or type checks");
    expect(align).toContain("<requirement>\nAdd rate limiting\n</requirement>");
    expect(align).toContain("<context>\nAttached files: spec.md\n</context>");
    expect(align).toContain("scope='target_repository'");
    expect(align).toContain("scope='host' or scope='environment'");
  });
});

describe("v7 inline bundling compatibility", () => {
  it("strips cleanly with bundledWorkflow regexes with no leftover import/export syntax", () => {
    const strip = (rawTs: string) =>
      rawTs
        .replace(/\r\n/g, "\n")
        .replace(/^\s*import\s+type\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*$/gm, "")
        .replace(/^\s*import\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*$/gm, "")
        .replace(/^\s*import\s+[^;\n]+from\s+["'][^"']+["'];?\s*$/gm, "")
        .replace(/^export\s+(?=(?:async|const|let|var|function|type|interface|class)\b)/gm, "")
        .trim();

    const dir = path.dirname(new URL(import.meta.url).pathname);
    const kernel = strip(fs.readFileSync(path.join(dir, "kernel.ts"), "utf8"));
    const verifier = strip(fs.readFileSync(path.join(dir, "hostVerifier.ts"), "utf8"));
    const combined = `${kernel}\n\n${verifier}`;
    expect(combined).not.toMatch(/^\s*(?:import|export)\s/m);
  });
});
