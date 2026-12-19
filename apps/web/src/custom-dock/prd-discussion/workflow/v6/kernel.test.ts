import * as NodeBuffer from "node:buffer";
import * as NodeModule from "node:module";

import { it as effectIt } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CHIEF_STEWARD_WORKFLOW_SOURCE } from "../bundledWorkflow";
import {
  archiveCommitRefOnDisk,
  readHostGitSnapshotOnDisk,
  runHostPreflightCheckOnDisk,
  runHostVerificationOnDisk,
} from "./hostVerifier";
import {
  activateSliceObligations,
  allowedRecoveryChoicesForFailureClass,
  applyEvidenceToObligations,
  buildHostVerifyCommandPlan,
  canSealFromFacts,
  compileVerificationPlan,
  evaluateControlledRollback,
  invalidateStaleObligationsForNewCommit,
  missingEvidenceObligations,
  normalizeTlaEvidenceProducer,
  openSafetyObligations,
  pendingFixObligations,
  registerCounterexampleObligation,
  requiresPlanningChallengeOrTla,
  routeFailure,
  sliceReadyToCheckpoint,
  validateAdditionalTestFilePath,
  type DeliverySlice,
  type RequirementContract,
  type VerificationEvidence,
  type VerificationObligation,
} from "./kernel";

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SHA_FINAL = "9999999999999999999999999999999999999999";

class StewardTestStopError extends Schema.TaggedError<StewardTestStopError>()(
  "StewardTestStopError",
  {
    reason: Schema.String,
  },
) {}

interface BuiltinFS {
  chmodSync(path: string, mode: number): void;
  symlinkSync(target: string, path: string): void;
  mkdtempSync(prefix: string): string;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  writeFileSync(path: string, content: string): void;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}
interface BuiltinPath {
  join(...paths: string[]): string;
}
interface BuiltinOS {
  tmpdir(): string;
}
interface BuiltinChildProcess {
  spawnSync(
    command: string,
    args: string[],
    options: { cwd?: string; encoding?: string; env?: Record<string, string | undefined> },
  ): { status: number | null; stdout?: string; stderr?: string };
}

function builtin<T>(name: string): T {
  const loader = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  const mod = loader?.(name);
  if (!mod) throw new Error(`Builtin module ${name} unavailable`);
  return mod as T;
}

const nodeFS = builtin<BuiltinFS>("node:fs");
const nodePath = builtin<BuiltinPath>("node:path");
const nodeOS = builtin<BuiltinOS>("node:os");
const nodeChildProcess = builtin<BuiltinChildProcess>("node:child_process");

function makeTempDir(prefix: string): string {
  return nodeFS.mkdtempSync(nodePath.join(nodeOS.tmpdir(), prefix));
}

function runGit(cwd: string, args: readonly string[]): string {
  const res = nodeChildProcess.spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function makeContract(): RequirementContract {
  return {
    contractVersion: 1,
    goal: "Deliver safe Tailscale node lifecycle management",
    nonGoals: ["Do not alter unrelated billing flows"],
    invariants: [
      {
        invariantId: "INV-SEC-01",
        severity: "safety",
        statement: "An expired delete request must never modify or delete a replacement node.",
        scopeHint: "Node deletion and identity reuse across migration",
        frozen: true,
      },
      {
        invariantId: "INV-FUNC-01",
        severity: "functional",
        statement: "Nodes list reflects active cluster topology.",
        scopeHint: "Topology query",
        frozen: true,
      },
    ],
    frozenAt: 1_700_000_000_000,
    frozenBy: "user",
  };
}

function makeSlices(): readonly DeliverySlice[] {
  return [
    {
      sliceId: "S1",
      title: "Core store & identity",
      goal: "Implement node store with immutable identity guard",
      dependsOn: [],
      allowedPaths: ["src/store/"],
      risk: {
        touchesSecurity: true,
        touchesPersistence: true,
        touchesConcurrency: false,
        touchesPublicApi: false,
      },
      requiresInitialAudit: false,
    },
    {
      sliceId: "S2",
      title: "API wiring",
      goal: "Wire read/write endpoints",
      dependsOn: ["S1"],
      allowedPaths: ["src/api/"],
      risk: {
        touchesSecurity: false,
        touchesPersistence: false,
        touchesConcurrency: false,
        touchesPublicApi: true,
      },
      requiresInitialAudit: false,
    },
    {
      sliceId: "S3",
      title: "Migration & reconciliation",
      goal: "Migrate legacy records and reconcile concurrent deletes",
      dependsOn: ["S1", "S2"],
      allowedPaths: ["src/migrate/"],
      risk: {
        touchesSecurity: false,
        touchesPersistence: true,
        touchesConcurrency: true,
        touchesPublicApi: false,
      },
      requiresInitialAudit: true,
    },
  ];
}

describe("chief-steward@6 pure kernel, host verifier, and R01-R12 regressions", () => {
  it("R01: host preflight rejects non-Git directory at step 0 with ENVIRONMENT_FAILURE", async () => {
    const dir = makeTempDir("t3-v6-r01-nongit-");
    try {
      const res = await runHostPreflightCheckOnDisk(dir);
      expect(res.ok).toBe(false);
      expect(res.failureClass).toBe("ENVIRONMENT_FAILURE");
      expect(res.code).toBe("NOT_A_GIT_REPOSITORY");
    } finally {
      nodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R02: ENVIRONMENT_FAILURE routes without coder budget, dev clock, rollback, or switch_model", () => {
    const decision = routeFailure({
      failureClass: "ENVIRONMENT_FAILURE",
      reason: "worktree unavailable",
    });
    expect(decision.action).toBe("suspend_for_env_fix");
    expect(decision.chargesCoderBudget).toBe(false);
    expect(decision.chargesDevClock).toBe(false);
    expect(decision.allowsAutoRollback).toBe(false);
    expect(decision.escalateToHuman).toBe(true);
    expect(decision.allowedRecoveryChoices).toEqual(["retry_preflight", "abort"]);
    expect(decision.forbiddenRecoveryChoices).toContain("switch_model");
    expect(decision.forbiddenRecoveryChoices).toContain("reimplement");
    expect(allowedRecoveryChoicesForFailureClass("ENVIRONMENT_FAILURE")).toEqual([
      "retry_preflight",
      "abort",
    ]);
  });

  it("R03: fixing 3 of 4 safety obligations closes 3 independently and targets only the remaining 1", () => {
    const contract = makeContract();
    const slices = makeSlices().slice(0, 1);
    const obligations: VerificationObligation[] = [1, 2, 3, 4].map((n) => ({
      obligationId: `OBL-SEC-${n}`,
      source: "contract",
      invariantId: "INV-SEC-01",
      safetyProtected: true,
      ownerSliceId: "S1",
      earliestStage: "slice",
      mustReverifyAtIntegration: true,
      method: "reproducible_test",
      commandSpec: { command: "", testFile: `tests/${n}.test.mjs`, timeoutMs: 10000 },
      description: `Safety requirement ${n}`,
      status: "failed_product",
    }));

    const compiled = compileVerificationPlan({
      contract,
      slices,
      obligations,
      lockedBaselineCommands: [
        { id: "test", label: "test", command: "node --test", timeoutMs: 10000 },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const evidence: VerificationEvidence[] = [
      {
        evidenceId: "ev-1",
        obligationId: "OBL-SEC-1",
        reproTestPath: "tests/1.test.mjs",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "ok",
        exitCode: 0,
        createdAt: 100,
      },
      {
        evidenceId: "ev-2",
        obligationId: "OBL-SEC-2",
        reproTestPath: "tests/2.test.mjs",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "ok",
        exitCode: 0,
        createdAt: 101,
      },
      {
        evidenceId: "ev-3",
        obligationId: "OBL-SEC-3",
        reproTestPath: "tests/3.test.mjs",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "ok",
        exitCode: 0,
        createdAt: 102,
      },
      {
        evidenceId: "ev-4",
        obligationId: "OBL-SEC-4",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "fail",
        summary: "still fails on replay",
        exitCode: 1,
        createdAt: 103,
      },
    ];

    const updated = applyEvidenceToObligations({
      obligations: compiled.obligations,
      evidenceLedger: [],
      incoming: evidence,
      targetSha: SHA_2,
    });

    expect(
      updated.obligations.filter((o) => o.status === "passed").map((o) => o.obligationId),
    ).toEqual(["OBL-SEC-1", "OBL-SEC-2", "OBL-SEC-3"]);
    expect(pendingFixObligations(updated.obligations, "S1").map((o) => o.obligationId)).toEqual([
      "OBL-SEC-4",
    ]);
    expect(openSafetyObligations(updated.obligations).map((o) => o.obligationId)).toEqual([
      "OBL-SEC-4",
    ]);
  });

  it("R04: missing or stale evidence routes to read-only supplement with zero coder rework budget", () => {
    const contract = makeContract();
    const slices = makeSlices().slice(0, 1);
    const obligations: VerificationObligation[] = [1, 2, 3].map((n) => ({
      obligationId: `OBL-EVID-${n}`,
      source: "contract",
      invariantId: "INV-SEC-01",
      safetyProtected: true,
      ownerSliceId: "S1",
      earliestStage: "slice",
      mustReverifyAtIntegration: true,
      method: "independent_audit",
      description: `Evidence check ${n}`,
      status: "pending",
    }));
    const compiled = compileVerificationPlan({
      contract,
      slices,
      obligations,
      lockedBaselineCommands: [
        { id: "test", label: "test", command: "node --test", timeoutMs: 10000 },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const incoming: VerificationEvidence[] = [
      {
        evidenceId: "ev-m1",
        obligationId: "OBL-EVID-1",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "independent_auditor",
        verdict: "inconclusive",
        summary: "missing command reference",
        createdAt: 10,
      },
      {
        evidenceId: "ev-m2",
        obligationId: "OBL-EVID-2",
        commitSha: SHA_1,
        worktreeClean: true,
        producer: "independent_auditor",
        verdict: "pass",
        summary: "stale commit SHA",
        createdAt: 11,
      },
      {
        evidenceId: "ev-m3",
        obligationId: "OBL-EVID-3",
        commitSha: SHA_2,
        worktreeClean: false,
        producer: "independent_auditor",
        verdict: "pass",
        summary: "dirty worktree",
        createdAt: 12,
      },
    ];

    const applied = applyEvidenceToObligations({
      obligations: compiled.obligations,
      evidenceLedger: [],
      incoming,
      targetSha: SHA_2,
    });
    expect(
      missingEvidenceObligations(applied.obligations, "S1").map((o) => o.obligationId),
    ).toEqual(["OBL-EVID-1", "OBL-EVID-2", "OBL-EVID-3"]);
    expect(pendingFixObligations(applied.obligations, "S1")).toEqual([]);

    const route = routeFailure({
      failureClass: "MISSING_OR_INVALID_EVIDENCE",
      evidenceRetriesUsed: 0,
    });
    expect(route.action).toBe("readonly_evidence_supplement");
    expect(route.chargesCoderBudget).toBe(false);
    expect(route.chargesDevClock).toBe(false);
    expect(route.allowsAutoRollback).toBe(false);
    expect(route.escalateToHuman).toBe(false);
    expect(route.forbiddenRecoveryChoices).toContain("switch_model");
    expect(route.forbiddenRecoveryChoices).toContain("reimplement");
  });

  it("R05: new real counterexample under same frozen invariant keeps invariant immutable and continues blocking", () => {
    const contract = makeContract();
    const initialObligations: VerificationObligation[] = [
      {
        obligationId: "OBL-INV-SEC-01-AUTOINC",
        source: "contract",
        invariantId: "INV-SEC-01",
        safetyProtected: true,
        ownerSliceId: "S1",
        earliestStage: "slice",
        mustReverifyAtIntegration: true,
        method: "reproducible_test",
        description: "Initial suggestion passed",
        commandSpec: { command: "", testFile: "tests/auto.test.mjs", timeoutMs: 10000 },
        status: "passed",
        latestEvidenceId: "ev-init",
      },
    ];
    const ledger: VerificationEvidence[] = [
      {
        evidenceId: "ev-init",
        obligationId: "OBL-INV-SEC-01-AUTOINC",
        commitSha: SHA_1,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "autoincrement check passed",
        reproTestPath: "tests/auto.test.mjs",
        exitCode: 0,
        createdAt: 50,
      },
    ];

    const registered = registerCounterexampleObligation({
      contract,
      obligations: initialObligations,
      obligationId: "OBL-INV-SEC-01-CE-MIGRATE",
      invariantId: "INV-SEC-01",
      ownerSliceId: "S1",
      description: "Re-import after table recreation reuses identity and allows stale delete",
      reproTestPath: "tests/identity-reuse-migrate.test.ts",
    });

    expect(registered.contract.invariants).toEqual(contract.invariants);
    expect(registered.added.safetyProtected).toBe(true);
    expect(registered.added.status).toBe("failed_product");
    expect(registered.added.method).toBe("reproducible_test");
    expect(registered.obligations).toHaveLength(2);

    const checkpoint = sliceReadyToCheckpoint({
      obligations: registered.obligations,
      evidenceLedger: ledger,
      sliceId: "S1",
      currentSha: SHA_1,
    });
    expect(checkpoint.ready).toBe(false);
    expect(checkpoint.blockingObligationIds).toEqual(["OBL-INV-SEC-01-CE-MIGRATE"]);
  });

  it("R06: switch_model strictly inherits latest commit; rollback requires all 3 empirical gates", () => {
    const obligations: VerificationObligation[] = [
      {
        obligationId: "OBL-1",
        source: "contract",
        safetyProtected: true,
        ownerSliceId: "S1",
        earliestStage: "slice",
        mustReverifyAtIntegration: true,
        method: "reproducible_test",
        description: "Check 1",
        status: "failed_product",
      },
      {
        obligationId: "OBL-2",
        source: "contract",
        safetyProtected: false,
        ownerSliceId: "S1",
        earliestStage: "slice",
        mustReverifyAtIntegration: false,
        method: "reproducible_test",
        description: "Check 2",
        status: "passed",
      },
    ];
    const ledger: VerificationEvidence[] = [
      {
        evidenceId: "p1",
        obligationId: "OBL-1",
        commitSha: SHA_1,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "passed on sha1",
        exitCode: 0,
        createdAt: 1,
      },
      {
        evidenceId: "p2",
        obligationId: "OBL-2",
        commitSha: SHA_1,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "passed on sha1",
        exitCode: 0,
        createdAt: 2,
      },
      {
        evidenceId: "c1",
        obligationId: "OBL-1",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "fail",
        summary: "regressed on sha2",
        exitCode: 1,
        createdAt: 3,
      },
      {
        evidenceId: "c2",
        obligationId: "OBL-2",
        commitSha: SHA_2,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "passed on sha2",
        exitCode: 0,
        createdAt: 4,
      },
    ];

    const switchDecision = evaluateControlledRollback({
      trigger: "switch_model",
      currentSha: SHA_2,
      prevSha: SHA_1,
      obligations,
      evidenceLedger: ledger,
      archivedCurrentShaRef: "refs/steward-archive/run1/s1",
      prevWorktreeClean: true,
    });
    expect(switchDecision.allowRollback).toBe(false);
    expect(switchDecision.inheritLatestSha).toBe(true);
    expect(switchDecision.targetSha).toBe(SHA_2);

    const unarchivedDecision = evaluateControlledRollback({
      trigger: "regression_check",
      currentSha: SHA_2,
      prevSha: SHA_1,
      obligations,
      evidenceLedger: ledger,
      archivedCurrentShaRef: null,
      prevWorktreeClean: true,
    });
    expect(unarchivedDecision.allowRollback).toBe(false);
    expect(unarchivedDecision.failureClass).toBe("CONFIRMED_REGRESSION");

    const dirtyPrevDecision = evaluateControlledRollback({
      trigger: "regression_check",
      currentSha: SHA_2,
      prevSha: SHA_1,
      obligations,
      evidenceLedger: ledger,
      archivedCurrentShaRef: "refs/steward-archive/run1/s1",
      prevWorktreeClean: false,
    });
    expect(dirtyPrevDecision.allowRollback).toBe(false);

    const allThreeGates = evaluateControlledRollback({
      trigger: "regression_check",
      currentSha: SHA_2,
      prevSha: SHA_1,
      obligations,
      evidenceLedger: ledger,
      archivedCurrentShaRef: "refs/steward-archive/run1/s1",
      prevWorktreeClean: true,
    });
    expect(allThreeGates.allowRollback).toBe(true);
    expect(allThreeGates.targetSha).toBe(SHA_1);
    expect(allThreeGates.regressedObligationIds).toEqual(["OBL-1"]);
  });

  it("R07 & R08: S1 enforces only CE-01..02 while CE-03..09 stay deferred, then auto-activate on S3 without loss", () => {
    const contract = makeContract();
    const slices = makeSlices();
    const ceObligations: VerificationObligation[] = [
      ...["CE-01", "CE-02"].map((id): VerificationObligation => ({
        obligationId: `OBL-${id}`,
        source: "tla_ce",
        invariantId: "INV-SEC-01",
        safetyProtected: true,
        ownerSliceId: "S1",
        earliestStage: "slice",
        mustReverifyAtIntegration: true,
        method: "reproducible_test",
        description: `S1 counterexample ${id}`,
        commandSpec: { command: "", testFile: `tests/${id}.test.mjs`, timeoutMs: 10000 },
        status: "deferred",
      })),
      ...["CE-03", "CE-04", "CE-05", "CE-06", "CE-07", "CE-08", "CE-09"].map(
        (id): VerificationObligation => ({
          obligationId: `OBL-${id}`,
          source: "tla_ce",
          invariantId: "INV-SEC-01",
          safetyProtected: true,
          ownerSliceId: "S3",
          earliestStage: "slice",
          mustReverifyAtIntegration: true,
          method: "reproducible_test",
          description: `S3 counterexample ${id}`,
          commandSpec: { command: "", testFile: `tests/${id}.test.mjs`, timeoutMs: 10000 },
          status: "deferred",
        }),
      ),
    ];

    const compiled = compileVerificationPlan({
      contract,
      slices,
      obligations: ceObligations,
      lockedBaselineCommands: [
        { id: "test", label: "test", command: "node --test", timeoutMs: 10000 },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(compiled.orderedSliceIds).toEqual(["S1", "S2", "S3"]);
    expect(compiled.slices[0]!.requiresInitialAudit).toBe(true);
    expect(compiled.slices[1]!.requiresInitialAudit).toBe(false);

    expect(
      compiled.obligations.filter((o) => o.status === "pending").map((o) => o.obligationId),
    ).toEqual(["OBL-CE-01", "OBL-CE-02"]);
    expect(
      compiled.obligations.filter((o) => o.status === "deferred").map((o) => o.obligationId),
    ).toEqual([
      "OBL-CE-03",
      "OBL-CE-04",
      "OBL-CE-05",
      "OBL-CE-06",
      "OBL-CE-07",
      "OBL-CE-08",
      "OBL-CE-09",
    ]);

    const afterS1 = applyEvidenceToObligations({
      obligations: compiled.obligations,
      evidenceLedger: [],
      incoming: ["OBL-CE-01", "OBL-CE-02"].map((id, i) => ({
        evidenceId: `ev-s1-${i}`,
        reproTestPath: `tests/${id.slice(4)}.test.mjs`,
        obligationId: id,
        commitSha: SHA_1,
        worktreeClean: true,
        producer: "host_runner" as const,
        verdict: "pass" as const,
        summary: "passed in S1",
        exitCode: 0,
        createdAt: 10 + i,
      })),
      targetSha: SHA_1,
    });

    const s1Ready = sliceReadyToCheckpoint({
      obligations: afterS1.obligations,
      evidenceLedger: afterS1.evidenceLedger,
      sliceId: "S1",
      currentSha: SHA_1,
    });
    expect(s1Ready.ready).toBe(true);
    expect(s1Ready.deferredCount).toBe(7);

    // R08: Advance to S3 -> all 7 CE-03..09 auto-activate to pending
    const onS3 = activateSliceObligations(afterS1.obligations, "S3", afterS1.evidenceLedger, SHA_2);
    const s3Pending = onS3.filter((o) => o.ownerSliceId === "S3" && o.status === "pending");
    expect(s3Pending.map((o) => o.obligationId)).toEqual([
      "OBL-CE-03",
      "OBL-CE-04",
      "OBL-CE-05",
      "OBL-CE-06",
      "OBL-CE-07",
      "OBL-CE-08",
      "OBL-CE-09",
    ]);

    const s3Blocked = sliceReadyToCheckpoint({
      obligations: onS3,
      evidenceLedger: afterS1.evidenceLedger,
      sliceId: "S3",
      currentSha: SHA_2,
    });
    expect(s3Blocked.ready).toBe(false);
    expect(s3Blocked.blockingObligationIds).toHaveLength(7);

    // Cyclic DAG must be statically rejected with STAGE_PRECONDITION_UNMET
    const cyclic = compileVerificationPlan({
      contract,
      slices: [
        { ...slices[0]!, dependsOn: ["S2"] },
        { ...slices[1]!, dependsOn: ["S1"] },
      ],
      obligations: [],
    });
    expect(cyclic.ok).toBe(false);
    if (!cyclic.ok) {
      expect(cyclic.failureClass).toBe("STAGE_PRECONDITION_UNMET");
    }
  });

  it("R09: canSealFromFacts rejects stale slice SHA evidence and requires finalSha proof plus final independent audit", () => {
    const obligations: VerificationObligation[] = [
      {
        obligationId: "OBL-S1-SEC",
        source: "contract",
        invariantId: "INV-SEC-01",
        safetyProtected: true,
        ownerSliceId: "S1",
        earliestStage: "slice",
        mustReverifyAtIntegration: true,
        method: "reproducible_test",
        description: "Safety invariant",
        commandSpec: { command: "", testFile: "tests/safety.test.mjs", timeoutMs: 10000 },
        status: "passed",
        latestEvidenceId: "ev-old-sha",
      },
    ];
    const oldLedger: VerificationEvidence[] = [
      {
        evidenceId: "ev-old-sha",
        reproTestPath: "tests/safety.test.mjs",
        obligationId: "OBL-S1-SEC",
        commitSha: SHA_1,
        worktreeClean: true,
        producer: "host_runner",
        verdict: "pass",
        summary: "passed on old slice commit",
        exitCode: 0,
        createdAt: 1,
      },
      {
        evidenceId: "ev-final-audit",
        obligationId: "INTEGRATION-INDEPENDENT-AUDIT",
        commitSha: SHA_FINAL,
        worktreeClean: true,
        producer: "independent_auditor",
        verdict: "pass",
        summary: "integration audit ok",
        createdAt: 2,
      },
    ];

    const staleAttempt = canSealFromFacts({
      obligations,
      evidenceLedger: oldLedger,
      finalSha: SHA_FINAL,
      worktreeClean: true,
    });
    expect(staleAttempt.ok).toBe(false);
    expect(staleAttempt.reasons.join(" ")).toContain("stale SHA");

    const invalidated = invalidateStaleObligationsForNewCommit({
      obligations,
      evidenceLedger: oldLedger,
      newSha: SHA_FINAL,
    });
    expect(invalidated[0]!.status).toBe("stale");

    const activatedForIntegration = activateSliceObligations(
      invalidated,
      "integration",
      oldLedger,
      SHA_FINAL,
    );
    expect(activatedForIntegration[0]!.status).toBe("pending");

    const reverified = applyEvidenceToObligations({
      obligations: activatedForIntegration,
      evidenceLedger: oldLedger,
      incoming: [
        {
          evidenceId: "ev-final-host",
          reproTestPath: "tests/safety.test.mjs",
          obligationId: "OBL-S1-SEC",
          commitSha: SHA_FINAL,
          worktreeClean: true,
          producer: "host_runner",
          verdict: "pass",
          summary: "verified on finalSha",
          exitCode: 0,
          createdAt: 3,
        },
      ],
      targetSha: SHA_FINAL,
    });

    const dirtyAttempt = canSealFromFacts({
      obligations: reverified.obligations,
      evidenceLedger: reverified.evidenceLedger,
      finalSha: SHA_FINAL,
      worktreeClean: false,
    });
    expect(dirtyAttempt.ok).toBe(false);

    const validSeal = canSealFromFacts({
      obligations: reverified.obligations,
      evidenceLedger: reverified.evidenceLedger,
      finalSha: SHA_FINAL,
      worktreeClean: true,
    });
    expect(validSeal.ok).toBe(true);
  });

  it("enforces user decisions: risk-triggered challenge/TLA+ distinction and host command path sanitization", () => {
    const lowRisk = requiresPlanningChallengeOrTla(
      { touchesConcurrency: false, touchesPersistence: false, touchesSecurity: false },
      [makeSlices()[1]!],
    );
    expect(lowRisk.needed).toBe(false);

    const highRisk = requiresPlanningChallengeOrTla({ touchesSecurity: true }, []);
    expect(highRisk.needed).toBe(true);
    expect(highRisk.reasons).toContain("security_boundary");

    expect(normalizeTlaEvidenceProducer({ tlcExecuted: true, distinctStates: 420 })).toEqual({
      producer: "tla_tlc",
      tlcStats: { distinctStates: 420, generatedStates: 420 },
    });
    expect(normalizeTlaEvidenceProducer({ tlcExecuted: false, distinctStates: 420 })).toEqual({
      producer: "tla_reasoning",
    });
    expect(normalizeTlaEvidenceProducer({ tlcExecuted: true, distinctStates: 0 })).toEqual({
      producer: "tla_reasoning",
    });

    expect(validateAdditionalTestFilePath("tests/identity-reuse.test.ts").ok).toBe(true);
    expect(validateAdditionalTestFilePath("../escape.test.ts").ok).toBe(false);
    expect(validateAdditionalTestFilePath("/abs/path.test.ts").ok).toBe(false);
    expect(validateAdditionalTestFilePath("tests/ok.test.ts; rm -rf /").ok).toBe(false);
    expect(validateAdditionalTestFilePath("src/index.ts").ok).toBe(false);

    const plan = buildHostVerifyCommandPlan({
      lockedBaselineCommands: [
        { id: "base", label: "baseline", command: "node -e 'process.exit(0)'", timeoutMs: 10_000 },
        { id: "allowed", label: "baseline", command: "node --test", timeoutMs: 10_000 },
      ],
      additionalTestFiles: ["tests/repro.test.mjs", "../bad.test.mjs"],
    });
    expect(plan.checks).toHaveLength(2);
    expect(plan.checks[1]).toMatchObject({
      kind: "reproducible_test",
      testFile: "tests/repro.test.mjs",
    });
    expect(plan.rejectedTestFiles).toHaveLength(2);
  });

  it("rejects unreachable evidence producers, escaped paths, timed out checks and post-check edits", async () => {
    const home = makeTempDir("t3-v6-guards-");
    const worktreePath = nodePath.join(home, "repo");
    const contract = makeContract();
    const obligation = registerCounterexampleObligation({
      contract,
      obligations: [],
      ownerSliceId: "S2",
      obligationId: "probe",
      description: "probe",
      reproTestPath: "probe.test.mjs",
    }).added;
    const lockedBaselineCommands = [
      { id: "base", label: "base", command: "node --test", timeoutMs: 10000 },
    ];
    for (const method of ["human_signoff", "independent_audit"] as const) {
      expect(
        compileVerificationPlan({
          contract,
          slices: makeSlices(),
          lockedBaselineCommands,
          obligations: [{ ...obligation, source: "contract", method }],
        }).ok,
      ).toBe(false);
    }
    try {
      nodeFS.mkdirSync(worktreePath);
      runGit(worktreePath, ["init", "-b", "main"]);
      nodeFS.writeFileSync(nodePath.join(home, "external.test.mjs"), "");
      nodeFS.symlinkSync("..", nodePath.join(worktreePath, "outside"));
      nodeFS.symlinkSync("../external.test.mjs", nodePath.join(worktreePath, "escaped.test.mjs"));
      nodeFS.writeFileSync(
        nodePath.join(worktreePath, "hang.test.mjs"),
        "await new Promise(() => setInterval(() => {}, 1000));",
      );
      nodeFS.writeFileSync(
        nodePath.join(worktreePath, "mutate.test.mjs"),
        "import {writeFileSync} from 'node:fs'; writeFileSync('dirty','changed');",
      );
      runGit(worktreePath, ["add", "."]);
      runGit(worktreePath, ["commit", "-m", "fixture"]);
      const verify = (testFile: string, cwdRelative = ".", timeoutMs = 10000) =>
        runHostVerificationOnDisk({
          worktreePath,
          lockedBaselineCommands: [],
          obligations: [
            { ...obligation, commandSpec: { command: "", testFile, cwdRelative, timeoutMs } },
          ],
        });
      for (const result of [
        await verify("external.test.mjs", "outside"),
        await verify("escaped.test.mjs"),
        await verify("external.test.mjs", ".."),
      ]) {
        expect(result).toMatchObject({
          ok: false,
          runs: [],
          evidence: [],
          failureClass: "MISSING_OR_INVALID_EVIDENCE",
        });
      }
      expect((await verify("hang.test.mjs", ".", 100)).runs[0]?.timedOut).toBe(true);
      expect(await verify("mutate.test.mjs")).toMatchObject({
        ok: false,
        snapshot: { clean: false },
        evidence: [],
      });

      const apiDir = nodePath.join(worktreePath, "apps", "api");
      const binDir = nodePath.join(apiDir, "node_modules", ".bin");
      const testDir = nodePath.join(apiDir, "test");
      nodeFS.mkdirSync(binDir, { recursive: true });
      nodeFS.mkdirSync(testDir, { recursive: true });
      nodeFS.writeFileSync(
        nodePath.join(apiDir, "package.json"),
        JSON.stringify({ name: "@sample/api", scripts: { test: "vitest run" } }),
      );
      const vitestStub = nodePath.join(binDir, "vitest");
      nodeFS.writeFileSync(
        vitestStub,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "run" || !args[1] || !fs.existsSync(args[1])) {
  console.error("bad args:", JSON.stringify(args), "cwd:", process.cwd());
  process.exit(2);
}
console.log("VITEST_OK:" + args[1]);
`,
      );
      nodeFS.chmodSync(vitestStub, 0o755);
      const shadow = nodePath.join(apiDir, "apps", "api", "test");
      nodeFS.mkdirSync(shadow, { recursive: true });
      nodeFS.writeFileSync(nodePath.join(shadow, "redaction.test.ts"), "");
      const rootBin = nodePath.join(worktreePath, "node_modules", ".bin");
      nodeFS.mkdirSync(rootBin, { recursive: true });
      nodeFS.writeFileSync(nodePath.join(rootBin, "vp"), "#!/bin/sh\nexit 2\n");
      nodeFS.chmodSync(nodePath.join(rootBin, "vp"), 0o755);
      nodeFS.writeFileSync(nodePath.join(testDir, "other.test.js"), "");
      const worker = nodePath.join(worktreePath, "apps", "worker");
      nodeFS.mkdirSync(worker);
      nodeFS.writeFileSync(
        nodePath.join(worker, "package.json"),
        JSON.stringify({ scripts: { test: "jest" } }),
      );
      nodeFS.writeFileSync(nodePath.join(worker, "worker.test.ts"), "");
      nodeFS.writeFileSync(
        nodePath.join(testDir, "redaction.test.ts"),
        "export const ok = true;\n",
      );
      runGit(worktreePath, ["add", "."]);
      runGit(worktreePath, ["commit", "-m", "add monorepo api vitest fixture"]);

      const monorepoPass = await verify("apps/api/test/redaction.test.ts", "apps/api");
      expect(monorepoPass).toMatchObject({
        ok: true,
        runs: [{ exitCode: 0 }],
        evidence: [{ obligationId: "probe", verdict: "pass" }],
      });
      expect(monorepoPass.runs[0]?.summary).toContain("VITEST_OK:test/redaction.test.ts");
      expect(await verify("test/other.test.js", "./apps/api/")).toMatchObject({
        ok: true,
        runs: [{ summary: expect.stringContaining("VITEST_OK:test/other.test.js") }],
        evidence: [{ reproTestPath: "apps/api/test/other.test.js" }],
      });
      expect(await verify("outside/missing.test.ts")).toMatchObject({
        failureClass: "MISSING_OR_INVALID_EVIDENCE",
        evidence: [],
      });
      expect(await verify("apps/worker/worker.test.ts")).toMatchObject({
        failureClass: "ENVIRONMENT_FAILURE",
        runs: [],
        evidence: [],
      });

      const monorepoNoCwdPass = await verify("apps/api/test/redaction.test.ts");
      expect(monorepoNoCwdPass).toMatchObject({
        ok: true,
        runs: [{ exitCode: 0 }],
        evidence: [{ obligationId: "probe", verdict: "pass" }],
      });

      const missingOnDisk = await verify("apps/api/test/does-not-exist.test.ts", "apps/api");
      expect(missingOnDisk).toMatchObject({
        ok: false,
        failureClass: "PRODUCT_VIOLATION",
        runs: [],
        evidence: [{ obligationId: "probe", verdict: "fail" }],
      });
      expect(
        pendingFixObligations(
          applyEvidenceToObligations({
            obligations: [
              {
                ...obligation,
                status: "pending",
                commandSpec: {
                  command: "",
                  testFile: "apps/api/test/does-not-exist.test.ts",
                  timeoutMs: 10000,
                },
              },
            ],
            evidenceLedger: [],
            incoming: missingOnDisk.evidence,
            targetSha: missingOnDisk.snapshot.sha!,
          }).obligations,
          "S2",
        ).map((item) => item.obligationId),
      ).toEqual(["probe"]);
    } finally {
      nodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  effectIt.live(
    "R12: bundled chief-steward@6 runs real host verifier, catches identity reuse in high-risk initial audit, solidifies counterexample, and seals finalSha",
    () =>
      Effect.gen(function* () {
        const repoDir = makeTempDir("t3-v6-r12-repo-");
        try {
          runGit(repoDir, ["init", "-b", "main"]);
          nodeFS.mkdirSync(nodePath.join(repoDir, "src"), { recursive: true });
          nodeFS.mkdirSync(nodePath.join(repoDir, "tests"), { recursive: true });
          nodeFS.writeFileSync(
            nodePath.join(repoDir, "src", "store.mjs"),
            `export function createStore() {
  let seq = 0;
  const rows = new Map();
  return {
    add(name) { const id = ++seq; rows.set(id, { id, name }); return id; },
    remove(id) { rows.delete(id); },
    get(id) { return rows.get(id); },
  };
}\n`,
          );
          nodeFS.writeFileSync(
            nodePath.join(repoDir, "tests", "baseline.test.mjs"),
            `import assert from "node:assert/strict";
import { createStore } from "../src/store.mjs";
const s = createStore();
const id = s.add("alpha");
assert.equal(s.get(id).name, "alpha");
`,
          );
          runGit(repoDir, ["add", "."]);
          runGit(repoDir, ["commit", "-m", "initial baseline"]);

          // Verify archiveCommitRefOnDisk and readHostGitSnapshotOnDisk work on real repo
          const initSnap = yield* Effect.promise(() => readHostGitSnapshotOnDisk(repoDir));
          expect(initSnap.ok).toBe(true);
          expect(initSnap.clean).toBe(true);
          const archived = yield* Effect.promise(() =>
            archiveCommitRefOnDisk({
              worktreePath: repoDir,
              runId: "r12-run",
              stepLabel: "s1-check",
              commitSha: initSnap.sha!,
            }),
          );
          const missing = registerCounterexampleObligation({
            contract: makeContract(),
            obligations: [],
            obligationId: "CE",
            ownerSliceId: "S1",
            description: "Requires targeted test",
          }).added;
          for (const baseline of [
            [],
            [{ id: "base", label: "base", command: "node --test", timeoutMs: 10000 }],
          ]) {
            const check = yield* Effect.promise(() =>
              runHostVerificationOnDisk({
                worktreePath: repoDir,
                lockedBaselineCommands: baseline,
                obligations: [missing],
              }),
            );
            expect(check).toMatchObject({
              ok: false,
              failureClass: "MISSING_OR_INVALID_EVIDENCE",
              evidence: [],
            });
          }
          const empty = yield* Effect.promise(() =>
            runHostVerificationOnDisk({
              worktreePath: repoDir,
              lockedBaselineCommands: [],
              obligations: [],
            }),
          );
          expect(empty.ok).toBe(false);
          expect(archived.ok).toBe(true);
          expect(archived.refName).toBe("refs/steward-archive/r12-run/s1-check");

          // Load bundled chief-steward@6 via NodeModule.stripTypeScriptTypes
          const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
            mode: "strip",
          });
          const g = globalThis as Record<string, unknown>;
          const prevGlobals = {
            T3: g.T3,
            Effect: g.Effect,
            Schema: g.Schema,
            Option: g.Option,
            Duration: g.Duration,
          };

          const stepLog: string[] = [];
          const agentCalls: string[] = [];
          const stewardOps: Array<{
            readonly step: string;
            readonly op: string;
            readonly sha?: string;
          }> = [];
          let sha1 = "";
          let sha2 = "";
          let sliceImplCount = 0;

          g.Effect = Effect;
          g.Schema = Schema;
          g.Option = Option;
          g.Duration = Duration;
          g.T3 = {
            workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
              name,
              ...options,
              body,
            }),
            step: Object.assign(
              (name: string, _options: unknown, code: Effect.Effect<unknown>) => {
                stepLog.push(name);
                return code;
              },
              {
                try: (name: string, _options: unknown, code: Effect.Effect<unknown>) => {
                  stepLog.push(name);
                  return Effect.map(code, (value) => ({ outcome: "done", value }));
                },
              },
            ),
            agent: Object.assign(() => Effect.die("unexpected agent"), {
              try: (name: string) => {
                agentCalls.push(name);
                if (name.startsWith("align/brief/")) {
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "thr-align" },
                    value: {
                      summary: "Prevent expired delete from removing replacement node",
                      goalPoints: ["Keep node identity unique across delete/recreate"],
                      assumptions: [],
                      outOfScope: ["UI styling"],
                      invariants: [
                        {
                          invariantId: "INV-SEC-01",
                          severity: "safety",
                          statement: "Expired delete request must not delete replacement node.",
                          scopeHint: "Node identity lifecycle",
                        },
                      ],
                      scopeSignals: {
                        estimatedFiles: 2,
                        crossModule: false,
                        touchesAuthOrSecurity: true,
                        touchesConcurrencyOrStateMachine: false,
                        touchesBillingOrMigration: false,
                        touchesPublicContract: false,
                      },
                      rationale: "Focused safety invariant",
                    },
                  });
                }
                if (name.startsWith("design/proposal/")) {
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "thr-plan" },
                    value: {
                      headline: "Single high-risk security slice",
                      highlights: [
                        { title: "Identity token", detail: "Use unique generation token" },
                      ],
                      slices: [
                        {
                          sliceId: "S1",
                          title: "Identity safe delete",
                          goal: "Guard node deletion by unique identity token",
                          dependsOn: [],
                          allowedPaths: ["src/", "tests/"],
                          risk: {
                            touchesSecurity: true,
                            touchesPersistence: false,
                            touchesConcurrency: false,
                            touchesPublicApi: false,
                          },
                          requiresInitialAudit: true,
                        },
                      ],
                      obligations: [
                        {
                          obligationId: "OBL-BASE-1",
                          source: "baseline_regression",
                          invariantId: "INV-SEC-01",
                          safetyProtected: true,
                          ownerSliceId: "S1",
                          earliestStage: "slice",
                          mustReverifyAtIntegration: true,
                          method: "host_command",
                          description: "Baseline unit tests pass",
                        },
                        {
                          obligationId: "review",
                          source: "contract",
                          safetyProtected: true,
                          ownerSliceId: "S1",
                          earliestStage: "slice",
                          mustReverifyAtIntegration: true,
                          method: "independent_audit",
                          description: "review identity",
                        },
                      ],
                    },
                  });
                }
                if (name.startsWith("design/tla/")) {
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "thr-tla" },
                    value: {
                      tlcExecuted: false,
                      summary: "Targeted security reasoning check",
                      counterexamples: [],
                    },
                  });
                }
                if (name.startsWith("build/slice/S1/implement/")) {
                  sliceImplCount += 1;
                  if (sliceImplCount === 1) {
                    // Buggy first implementation: baseline tests pass, but identity reuse vulnerability exists!
                    nodeFS.writeFileSync(
                      nodePath.join(repoDir, "src", "store.mjs"),
                      `export function createStore() {
  const rows = new Map();
  return {
    add(name) { const id = 1; rows.set(id, { id, name }); return id; },
    remove(id) { rows.delete(id); },
    get(id) { return rows.get(id); },
  };
}\n`,
                    );
                    runGit(repoDir, ["add", "."]);
                    runGit(repoDir, ["commit", "-m", "buggy identity reuse"]);
                    sha1 = runGit(repoDir, ["rev-parse", "HEAD"]);
                    return Effect.succeed({
                      outcome: "done",
                      thread: { threadId: "thr-coder-1" },
                      value: {
                        commitSha: sha1,
                        workingTreeClean: true,
                        branch: "main",
                        worktreePath: repoDir,
                        summary: "Initial slice implementation",
                      },
                    });
                  }
                  // Targeted fix commit: fix bug AND add reproducible counterexample test!
                  nodeFS.writeFileSync(
                    nodePath.join(repoDir, "src", "store.mjs"),
                    `export function createStore() {
  let generation = 0;
  const rows = new Map();
  return {
    add(name) { const id = \`node-\${++generation}\`; rows.set(id, { id, name }); return id; },
    remove(id) { rows.delete(id); },
    get(id) { return rows.get(id); },
  };
}\n`,
                  );
                  nodeFS.writeFileSync(
                    nodePath.join(repoDir, "tests", "identity-reuse.test.mjs"),
                    `import assert from "node:assert/strict";
import { createStore } from "../src/store.mjs";
const s = createStore();
const oldId = s.add("old");
s.remove(oldId);
const newId = s.add("replacement");
s.remove(oldId);
assert.equal(s.get(newId)?.name, "replacement");
`,
                  );
                  runGit(repoDir, ["add", "."]);
                  runGit(repoDir, ["commit", "-m", "fix identity reuse with reproducible test"]);
                  sha2 = runGit(repoDir, ["rev-parse", "HEAD"]);
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "thr-coder-2" },
                    value: {
                      commitSha: sha2,
                      workingTreeClean: true,
                      branch: "main",
                      worktreePath: repoDir,
                      summary: "Fixed identity reuse with unique generation tokens",
                      additionalTestFiles: ["tests/identity-reuse.test.mjs"],
                    },
                  });
                }
                if (name.startsWith("build/slice/S1/evidence-verify/")) {
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "supplement" },
                    value: {
                      verifiedCommitSha: sha2,
                      workingTreeClean: true,
                      passed: true,
                      summary: "checked",
                      confirmedObligationIds: name.endsWith("/2") ? [] : ["review"],
                      failedObligationIds: [],
                    },
                  });
                }
                if (name === "build/slice/S1/spec-audit/2") {
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "audit2" },
                    value: {
                      reviewedCommitSha: sha2,
                      workingTreeClean: true,
                      verdict: "insufficient_evidence",
                      summary: "missing proof",
                      findings: [],
                      missingEvidenceObligationIds: ["review"],
                      confirmedObligationIds: [],
                      failedObligationIds: [],
                    },
                  });
                }
                if (name.startsWith("build/slice/S1/spec-audit/")) {
                  // High-risk first independent audit catches identity reuse even though baseline test passed!
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "thr-auditor-1" },
                    value: {
                      reviewedCommitSha: sha1,
                      workingTreeClean: true,
                      confirmedObligationIds: [],
                      failedObligationIds: [],
                      verdict: "blocked",
                      summary: "Detected identity reuse vulnerability on delete/recreate",
                      findings: [
                        {
                          id: "ID-REUSE-1",
                          invariantId: "INV-SEC-01",
                          category: "safety_data",
                          severity: "blocker",
                          status: "open",
                          safetyProtected: true,
                          summary: "Deleting stale node id removes replacement node",
                          evidence: "add() reuses id=1 after remove(1)",
                          reproTestPath: "tests/identity-reuse.test.mjs",
                        },
                      ],
                    },
                  });
                }
                if (name.startsWith("build/integration/spec-audit/")) {
                  return Effect.succeed({
                    outcome: "done",
                    thread: { threadId: "thr-auditor-final" },
                    value: {
                      reviewedCommitSha: sha2,
                      workingTreeClean: true,
                      confirmedObligationIds: ["OBL-BASE-1", "OBL-AUDIT-S1-ID-REUSE-1", "review"],
                      failedObligationIds: [],
                      verdict: "approved",
                      summary:
                        "Final integration audit passed with reproducible identity test verified",
                      findings: [],
                      blockingFindings: [],
                    },
                  });
                }
                return Effect.die(`Unexpected agent step: ${name}`);
              },
            }),
            ask: (name: string) => {
              stepLog.push(`ask:${name}`);
              if (name.startsWith("align/confirm/")) {
                return Effect.succeedSome({ choice: "confirm" });
              }
              if (name.startsWith("decision/")) return Effect.succeedSome({ choice: "approve" });
              if (name.includes("recover/build/slice/S1/evidence-verify/"))
                return Effect.succeedSome({ choice: "retry_evidence_verify" });
              if (name.startsWith("signoff/")) {
                return Effect.succeedSome({ choice: "accept_local" });
              }
              return Effect.succeedSome({ choice: "abort" });
            },
            wait: () => Effect.succeedNone,
            steward: (step: string, request: { readonly op: string; readonly sha?: string }) => {
              stewardOps.push({
                step,
                op: request.op,
                ...(request.sha ? { sha: request.sha } : {}),
              });
              return Effect.succeed({
                messages: [],
                mode: "continue",
                degraded: false,
                worktreePath: repoDir,
                sealed: request.op === "seal",
                sealedSha: request.sha,
              });
            },
            stop: (reason: string) => Effect.fail(new StewardTestStopError({ reason })),
            title: () => Effect.void,
            tags: () => Effect.void,
          };

          try {
            const modUrl = `data:text/javascript;base64,${NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64")}`;
            const evaluated = (yield* Effect.promise(() => import(/* @vite-ignore */ modUrl))) as {
              readonly default: ReadonlyArray<{
                readonly name: string;
                readonly version: number;
                readonly body: (
                  payload: unknown,
                  run: { readonly id: string },
                ) => Effect.Effect<
                  { readonly version: number; readonly deliveredSha: string },
                  StewardTestStopError
                >;
              }>;
            };
            const v6Def = evaluated.default.find(
              (def) => def.name === "chief-steward" && def.version === 6,
            );
            expect(v6Def).toBeDefined();

            const result = yield* v6Def!.body(
              {
                requirement: "Prevent expired delete from deleting replacement node",
                project: repoDir,
                lockedBaselineCommands: [
                  {
                    id: "baseline-node",
                    label: "Baseline tests",
                    command: "node --test",
                    timeoutMs: 30_000,
                  },
                ],
              },
              { id: "run-r12-e2e" },
            );

            expect(result.version).toBe(6);
            expect(result.deliveredSha).toBe(sha2);
            // Proves step 0 preflight ran before any LLM call
            expect(stepLog[0]).toBe("preflight/workspace/0");
            expect(stepLog).toContain("ask:decision/1");
            expect(agentCalls.filter((name) => name.includes("/evidence-verify/"))).toEqual([
              "build/slice/S1/evidence-verify/2",
              "build/slice/S1/evidence-verify/3",
            ]);
            expect(agentCalls.filter((c) => c.startsWith("build/slice/S1/spec-audit/"))).toEqual([
              "build/slice/S1/spec-audit/1",
              "build/slice/S1/spec-audit/2",
            ]);
            expect(agentCalls.filter((c) => c.startsWith("build/slice/S1/implement/"))).toEqual([
              "build/slice/S1/implement/1",
              "build/slice/S1/implement/2",
            ]);
            expect(stepLog).toContain("build/slice/S1/host-verify/1");
            expect(stepLog).toContain("build/slice/S1/host-verify/2");
            expect(stepLog).toContain("build/integration/host-verify/1");
            expect(stewardOps).toContainEqual({
              step: "steward/slice/S1/host-verify/2",
              op: "recordHostVerify",
              sha: sha2,
            });
            expect(stewardOps).toContainEqual({
              step: "steward/integration/host-verify/1",
              op: "recordHostVerify",
              sha: sha2,
            });
            expect(stewardOps).toContainEqual({
              step: "report/deliver/1",
              op: "seal",
              sha: sha2,
            });
          } finally {
            g.T3 = prevGlobals.T3;
            g.Effect = prevGlobals.Effect;
            g.Schema = prevGlobals.Schema;
            g.Option = prevGlobals.Option;
            g.Duration = prevGlobals.Duration;
          }
        } finally {
          nodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      }),
  );

  effectIt.live(
    "R01 (e2e): bundled chief-steward@6 intercepts non-Git directory at Step 0 with zero LLM calls",
    () =>
      Effect.gen(function* () {
        const nonGitDir = makeTempDir("t3-v6-r01-nongit-e2e-");
        try {
          const strippedJs = NodeModule.stripTypeScriptTypes(CHIEF_STEWARD_WORKFLOW_SOURCE, {
            mode: "strip",
          });
          const g = globalThis as Record<string, unknown>;
          const prevGlobals = {
            T3: g.T3,
            Effect: g.Effect,
            Schema: g.Schema,
            Option: g.Option,
            Duration: g.Duration,
          };
          const agentCalls: string[] = [];
          const asks: Array<{ readonly name: string; readonly options: Record<string, unknown> }> =
            [];
          let stopReason: string | null = null;

          g.Effect = Effect;
          g.Schema = Schema;
          g.Option = Option;
          g.Duration = Duration;
          g.T3 = {
            workflow: (name: string, options: Record<string, unknown>, body: unknown) => ({
              name,
              ...options,
              body,
            }),
            title: () => Effect.void,
            tags: () => Effect.void,
            step: Object.assign(
              (_name: string, _options: unknown, code: Effect.Effect<unknown>) => code,
              {
                try: (_name: string, _options: unknown, code: Effect.Effect<unknown>) =>
                  Effect.map(code, (value) => ({ outcome: "done", value })),
              },
            ),
            agent: Object.assign(
              (name: string) => {
                agentCalls.push(name);
                return Effect.die("R01 must not invoke any LLM agent before preflight passes");
              },
              {
                try: (name: string) => {
                  agentCalls.push(name);
                  return Effect.die("R01 must not invoke any LLM agent before preflight passes");
                },
              },
            ),
            ask: (name: string, options: Record<string, unknown>) => {
              asks.push({ name, options });
              return Effect.succeedSome({ choice: "abort" });
            },
            steward: () =>
              Effect.succeed({
                messages: [],
                mode: "continue",
                degraded: false,
              }),
            stop: (reason: string) => {
              stopReason = reason;
              return Effect.fail(new StewardTestStopError({ reason }));
            },
          };

          try {
            const encoded = NodeBuffer.Buffer.from(strippedJs, "utf8").toString("base64");
            const evaluated = (yield* Effect.promise(
              () => import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`),
            )) as {
              readonly default: ReadonlyArray<{
                readonly name: string;
                readonly version: number;
                readonly body: (
                  input: unknown,
                  ctx: unknown,
                ) => Effect.Effect<unknown, StewardTestStopError>;
              }>;
            };
            const v6Def = evaluated.default.find(
              (def) => def.name === "chief-steward" && def.version === 6,
            );
            expect(v6Def).toBeDefined();

            const exit = yield* Effect.exit(
              v6Def!.body({ requirement: "Add tags", project: nonGitDir }, { id: "run-r01-e2e" }),
            );
            expect(exit._tag).toBe("Failure");
            expect(agentCalls).toEqual([]);
            expect(asks).toHaveLength(1);
            expect(asks[0]!.name).toBe("recover/preflight/workspace/1");
            expect(asks[0]!.options.choices).toEqual(["retry_preflight", "abort"]);
            const askData = asks[0]!.options.data as {
              readonly failureClass?: string;
              readonly allowedActions?: readonly string[];
            };
            expect(askData.failureClass).toBe("ENVIRONMENT_FAILURE");
            expect(askData.allowedActions).toEqual(["retry_preflight", "abort"]);
            expect(stopReason).toContain("USER_CONTROL_INTERRUPT");
          } finally {
            g.T3 = prevGlobals.T3;
            g.Effect = prevGlobals.Effect;
            g.Schema = prevGlobals.Schema;
            g.Option = prevGlobals.Option;
            g.Duration = prevGlobals.Duration;
          }
        } finally {
          nodeFS.rmSync(nonGitDir, { recursive: true, force: true });
        }
      }),
  );
});
