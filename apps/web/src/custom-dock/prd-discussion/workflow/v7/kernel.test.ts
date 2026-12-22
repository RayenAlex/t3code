import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  discoverV7BaselineChecksOnDisk,
  formatV7CompactHostSummary,
  readV7GitSnapshotOnDisk,
  runV7HostVerificationOnDisk,
  runV7PreflightOnDisk,
} from "./hostVerifier";
import {
  computeV7DeliveryOutcome,
  computeV7FindingFingerprint,
  evaluateV7AuditCycle,
  invalidateV7GoalsForNewCommit,
  normalizeV7Goals,
  waiveV7LedgerIssue,
  type V7AuditFinding,
  type V7ConvergenceState,
  type V7GoalItem,
  type V7HostVerifyResult,
} from "./kernel";

interface BuiltinFS {
  mkdtempSync(prefix: string): string;
  mkdirSync(target: string, options?: { recursive?: boolean }): void;
  writeFileSync(target: string, content: string, encoding?: "utf8"): void;
  readFileSync(target: string, encoding: "utf8"): string;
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
    });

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
          testStats: { collected: 25, passed: 22, skipped: 2, failed: 1 },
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
