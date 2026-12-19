export type InvariantSeverity = "safety" | "functional";

export interface FrozenInvariant {
  readonly invariantId: string;
  readonly severity: InvariantSeverity;
  readonly statement: string;
  readonly scopeHint: string;
  readonly frozen: true;
}

export interface RequirementContract {
  readonly contractVersion: number;
  readonly goal: string;
  readonly nonGoals: readonly string[];
  readonly invariants: readonly FrozenInvariant[];
  readonly frozenAt: number;
  readonly frozenBy: "user" | "inherited_session";
}

export interface SliceRiskProfile {
  readonly touchesSecurity: boolean;
  readonly touchesPersistence: boolean;
  readonly touchesConcurrency: boolean;
  readonly touchesPublicApi: boolean;
}

export interface DeliverySlice {
  readonly sliceId: string;
  readonly title: string;
  readonly goal: string;
  readonly dependsOn: readonly string[];
  readonly allowedPaths: readonly string[];
  readonly risk: SliceRiskProfile;
  readonly requiresInitialAudit: boolean;
}

export type ObligationSource =
  | "contract"
  | "tla_ce"
  | "audit_counterexample"
  | "baseline_regression";

export type ObligationMethod =
  | "host_command"
  | "reproducible_test"
  | "independent_audit"
  | "human_signoff";

export type ObligationStatus =
  | "deferred"
  | "pending"
  | "passed"
  | "failed_product"
  | "missing_evidence"
  | "env_unavailable"
  | "stale";

export interface ObligationCommandSpec {
  readonly command: string;
  readonly cwdRelative?: string;
  readonly testFile?: string;
  readonly timeoutMs: number;
}

export interface VerificationObligation {
  readonly obligationId: string;
  readonly source: ObligationSource;
  readonly invariantId?: string;
  readonly safetyProtected: boolean;
  readonly ownerSliceId: string | "integration";
  readonly earliestStage: "slice" | "integration";
  readonly mustReverifyAtIntegration: boolean;
  readonly method: ObligationMethod;
  readonly commandSpec?: ObligationCommandSpec;
  readonly description: string;
  readonly status: ObligationStatus;
  readonly latestEvidenceId?: string;
}

export type EvidenceProducer =
  | "host_runner"
  | "independent_auditor"
  | "tla_tlc"
  | "tla_reasoning"
  | "human";

export type EvidenceVerdict = "pass" | "fail" | "inconclusive";

export interface TlcStats {
  readonly distinctStates: number;
  readonly generatedStates: number;
}

export interface VerificationEvidence {
  readonly evidenceId: string;
  readonly obligationId: string;
  readonly commitSha: string;
  readonly worktreeClean: boolean;
  readonly producer: EvidenceProducer;
  readonly verdict: EvidenceVerdict;
  readonly summary: string;
  readonly command?: string;
  readonly exitCode?: number;
  readonly outputDigest?: string;
  readonly reproTestPath?: string;
  readonly tlcStats?: TlcStats;
  readonly createdAt: number;
}

export type FailureClass =
  | "PRODUCT_VIOLATION"
  | "MISSING_OR_INVALID_EVIDENCE"
  | "STAGE_PRECONDITION_UNMET"
  | "ENVIRONMENT_FAILURE"
  | "PROTOCOL_SCHEMA_ERROR"
  | "CONFIRMED_REGRESSION"
  | "WORKFLOW_VERSION_DRIFT"
  | "USER_CONTROL_INTERRUPT";

export type FailureRoutingAction =
  | "targeted_fix"
  | "readonly_evidence_supplement"
  | "keep_deferred_or_replan"
  | "suspend_for_env_fix"
  | "schema_correction"
  | "archive_and_fix_regression"
  | "halt_version_drift"
  | "preempt_abort";

export interface FailureRouteDecision {
  readonly failureClass: FailureClass;
  readonly action: FailureRoutingAction;
  readonly chargesCoderBudget: boolean;
  readonly chargesDevClock: boolean;
  readonly allowsAutoRollback: boolean;
  readonly escalateToHuman: boolean;
  readonly allowedRecoveryChoices: readonly string[];
  readonly forbiddenRecoveryChoices: readonly string[];
  readonly summary: string;
}

export interface FailureRouteInput {
  readonly failureClass: FailureClass;
  readonly reason?: string;
  readonly coderAttemptsExhausted?: boolean;
  readonly evidenceRetriesUsed?: number;
  readonly schemaRetriesUsed?: number;
  readonly hasCycleUnresolved?: boolean;
  readonly regressionFixFailed?: boolean;
  readonly rollbackGatesSatisfied?: boolean;
}

export interface CompileVerificationPlanInput {
  readonly lockedBaselineCommands?: readonly LockedBaselineCommand[];
  readonly contract: RequirementContract;
  readonly slices: readonly DeliverySlice[];
  readonly obligations: readonly VerificationObligation[];
  readonly initialActiveSliceId?: string;
}

export type CompileVerificationPlanResult =
  | {
      readonly ok: true;
      readonly orderedSliceIds: readonly string[];
      readonly slices: readonly DeliverySlice[];
      readonly obligations: readonly VerificationObligation[];
    }
  | {
      readonly ok: false;
      readonly failureClass: "STAGE_PRECONDITION_UNMET" | "PROTOCOL_SCHEMA_ERROR";
      readonly errors: readonly string[];
    };

export interface PlanningRiskSignals {
  readonly touchesIrreversibleMigration?: boolean;
  readonly touchesPersistence?: boolean;
  readonly touchesConcurrency?: boolean;
  readonly touchesSecurity?: boolean;
}

export interface LockedBaselineCommand {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly cwdRelative?: string;
  readonly timeoutMs: number;
}

interface HostCheckBase {
  readonly id: string;
  readonly obligationId?: string;
  readonly label: string;
  readonly cwdRelative?: string;
  readonly timeoutMs: number;
}

export type PlannedHostCheck = HostCheckBase &
  (
    | {
        readonly kind: "baseline_command";
        readonly executable: string;
        readonly args: readonly string[];
      }
    | { readonly kind: "reproducible_test"; readonly testFile: string }
  );

export interface ControlledRollbackInput {
  readonly trigger: "switch_model" | "regression_check" | "explicit_human_rollback";
  readonly currentSha: string;
  readonly prevSha: string | null;
  readonly obligations: readonly VerificationObligation[];
  readonly evidenceLedger: readonly VerificationEvidence[];
  readonly archivedCurrentShaRef: string | null;
  readonly prevWorktreeClean: boolean;
}

export interface ControlledRollbackDecision {
  readonly allowRollback: boolean;
  readonly inheritLatestSha: boolean;
  readonly targetSha: string;
  readonly regressedObligationIds: readonly string[];
  readonly prevPassedCount: number;
  readonly currentPassedCount: number;
  readonly failureClass?: FailureClass;
  readonly reason: string;
}

export const V6_FAILURE_CLASSES: readonly FailureClass[] = [
  "PRODUCT_VIOLATION",
  "MISSING_OR_INVALID_EVIDENCE",
  "STAGE_PRECONDITION_UNMET",
  "ENVIRONMENT_FAILURE",
  "PROTOCOL_SCHEMA_ERROR",
  "CONFIRMED_REGRESSION",
  "WORKFLOW_VERSION_DRIFT",
  "USER_CONTROL_INTERRUPT",
];

export const V6_OBLIGATION_STATUSES: readonly ObligationStatus[] = [
  "deferred",
  "pending",
  "passed",
  "failed_product",
  "missing_evidence",
  "env_unavailable",
  "stale",
];

export function isHighRiskSlice(risk: SliceRiskProfile): boolean {
  return risk.touchesSecurity || risk.touchesPersistence || risk.touchesConcurrency;
}

export function deriveRequiresInitialAudit(
  slice: Pick<DeliverySlice, "risk" | "requiresInitialAudit">,
): boolean {
  return slice.requiresInitialAudit || isHighRiskSlice(slice.risk);
}

export function requiresPlanningChallengeOrTla(
  signals: PlanningRiskSignals,
  slices: readonly DeliverySlice[] = [],
): { readonly needed: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (
    signals.touchesIrreversibleMigration ||
    signals.touchesPersistence ||
    slices.some((s) => s.risk.touchesPersistence)
  ) {
    reasons.push("irreversible_migration_or_persistence");
  }
  if (signals.touchesConcurrency || slices.some((s) => s.risk.touchesConcurrency)) {
    reasons.push("concurrency_or_state_machine");
  }
  if (signals.touchesSecurity || slices.some((s) => s.risk.touchesSecurity)) {
    reasons.push("security_boundary");
  }
  return { needed: reasons.length > 0, reasons };
}

export function normalizeTlaEvidenceProducer(input: {
  readonly tlcExecuted: boolean;
  readonly distinctStates?: number;
  readonly generatedStates?: number;
}): { readonly producer: "tla_tlc" | "tla_reasoning"; readonly tlcStats?: TlcStats } {
  const distinct = input.distinctStates ?? 0;
  const generated = input.generatedStates ?? distinct;
  if (input.tlcExecuted && Number.isFinite(distinct) && distinct > 0) {
    return {
      producer: "tla_tlc",
      tlcStats: {
        distinctStates: Math.trunc(distinct),
        generatedStates: Math.max(Math.trunc(distinct), Math.trunc(generated)),
      },
    };
  }
  return { producer: "tla_reasoning" };
}

const UNSAFE_PATH_CHAR_RE = /[;&|`$<>()\n\r\0"']/;
const TEST_FILE_PATTERN_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;

export function validateAdditionalTestFilePath(filePath: string): {
  readonly ok: boolean;
  readonly normalized?: string;
  readonly reason?: string;
} {
  const trimmed = filePath.trim().replace(/\\/g, "/");
  if (trimmed === "") {
    return { ok: false, reason: "Test file path must not be empty." };
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    return { ok: false, reason: `Test file path must be relative: ${trimmed}` };
  }
  if (UNSAFE_PATH_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: `Test file path contains forbidden shell characters: ${trimmed}` };
  }
  const segments = trimmed.split("/").filter((part) => part.length > 0);
  if (segments.some((part) => part === "..")) {
    return { ok: false, reason: `Test file path must not traverse parent directories: ${trimmed}` };
  }
  const normalized = segments.filter((part) => part !== ".").join("/");
  if (
    !TEST_FILE_PATTERN_RE.test(normalized) ||
    !/^[\w./ -]+$/.test(normalized) ||
    normalized.startsWith("-")
  ) {
    return { ok: false, reason: `Additional path must point to a test file: ${normalized}` };
  }
  return { ok: true, normalized };
}

function checkDirectory(raw = ".") {
  const path = raw.trim().replace(/\\/g, "/");
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path) || path.includes("\0")) return undefined;
  const parts = path.split("/").filter((part) => part && part !== ".");
  return parts.includes("..") ? undefined : parts.join("/") || ".";
}

function repositoryTestPath(file: string, directory?: string) {
  const cwd = checkDirectory(directory);
  const checked = validateAdditionalTestFilePath(file);
  if (!cwd || !checked.normalized) return undefined;
  return cwd === "." || checked.normalized.startsWith(`${cwd}/`)
    ? checked.normalized
    : `${cwd}/${checked.normalized}`;
}

const trustedChecks = new Map<string, readonly [string, ...string[]]>([
  ["node --test", ["node", "--test"]],
  ["vp test run", ["vp", "test", "run"]],
  ["npm test", ["npm", "test"]],
  ["npm run typecheck", ["npm", "run", "typecheck"]],
  ["npm run lint", ["npm", "run", "lint"]],
  ["git diff --check", ["git", "diff", "--check", "HEAD^", "HEAD"]],
]);

export function buildHostVerifyCommandPlan(input: {
  readonly lockedBaselineCommands: readonly LockedBaselineCommand[];
  readonly additionalTestFiles?: readonly string[];
  readonly reproducibleObligations?: readonly VerificationObligation[];
}): {
  readonly checks: readonly PlannedHostCheck[];
  readonly rejectedTestFiles: readonly { readonly path: string; readonly reason: string }[];
} {
  const checks: PlannedHostCheck[] = [];
  const rejectedTestFiles: { readonly path: string; readonly reason: string }[] = [];
  const seenTestFiles = new Set<string>();
  const defaultTimeout = 120_000;
  const timeout = (ms: number) =>
    Number.isFinite(ms) && ms > 0 ? Math.min(ms, defaultTimeout) : defaultTimeout;

  for (const baseline of input.lockedBaselineCommands) {
    const argv = trustedChecks.get(baseline.command);
    if (!argv || !checkDirectory(baseline.cwdRelative)) {
      rejectedTestFiles.push({ path: baseline.id, reason: "Unsupported baseline check" });
      continue;
    }
    checks.push({
      id: baseline.id,
      kind: "baseline_command",
      label: baseline.label,
      executable: argv[0],
      args: argv.slice(1),
      ...(baseline.cwdRelative !== undefined ? { cwdRelative: baseline.cwdRelative } : {}),
      timeoutMs: timeout(baseline.timeoutMs),
    });
  }

  for (const obligation of input.reproducibleObligations ?? []) {
    if (obligation.method !== "reproducible_test" && obligation.method !== "host_command") {
      continue;
    }
    const spec = obligation.commandSpec;
    if (!checkDirectory(spec?.cwdRelative)) {
      rejectedTestFiles.push({ path: obligation.obligationId, reason: "Invalid check directory" });
      continue;
    }
    if (spec?.testFile) {
      const testFile = repositoryTestPath(spec.testFile, spec.cwdRelative);
      if (!testFile) {
        rejectedTestFiles.push({
          path: spec.testFile,
          reason: "Invalid test file path.",
        });
        continue;
      }
      seenTestFiles.add(testFile);
      checks.push({
        id: `obl:${obligation.obligationId}`,
        obligationId: obligation.obligationId,
        kind: "reproducible_test",
        label: obligation.description,
        testFile,
        ...(spec.cwdRelative !== undefined ? { cwdRelative: spec.cwdRelative } : {}),
        timeoutMs: timeout(spec.timeoutMs),
      });
    } else if (
      obligation.method === "reproducible_test" ||
      obligation.source === "audit_counterexample" ||
      obligation.source === "tla_ce"
    ) {
      rejectedTestFiles.push({
        path: obligation.obligationId,
        reason: "Missing targeted test file",
      });
    } else if (spec?.command) {
      const argv = trustedChecks.get(spec.command);
      if (!argv) {
        rejectedTestFiles.push({ path: obligation.obligationId, reason: "Unsupported host check" });
        continue;
      }
      checks.push({
        id: `obl:${obligation.obligationId}`,
        obligationId: obligation.obligationId,
        kind: "baseline_command",
        label: obligation.description,
        executable: argv[0],
        args: argv.slice(1),
        ...(spec.cwdRelative !== undefined ? { cwdRelative: spec.cwdRelative } : {}),
        timeoutMs: timeout(spec.timeoutMs),
      });
    } else if (!checks.some((check) => check.obligationId === undefined)) {
      rejectedTestFiles.push({ path: obligation.obligationId, reason: "No locked baseline" });
    }
  }

  for (const rawFile of input.additionalTestFiles ?? []) {
    const checked = validateAdditionalTestFilePath(rawFile);
    if (!checked.ok || !checked.normalized) {
      rejectedTestFiles.push({
        path: rawFile,
        reason: checked.reason ?? "Invalid test file path.",
      });
      continue;
    }
    if (seenTestFiles.has(checked.normalized)) continue;
    seenTestFiles.add(checked.normalized);
    checks.push({
      id: `extra-test:${checked.normalized}`,
      kind: "reproducible_test",
      label: `reproducible_test:${checked.normalized}`,
      testFile: checked.normalized,
      timeoutMs: defaultTimeout,
    });
  }

  return {
    checks: checks.map((check) => ({
      ...check,
      cwdRelative: checkDirectory(check.cwdRelative) ?? ".",
    })),
    rejectedTestFiles,
  };
}

export function compileVerificationPlan(
  input: CompileVerificationPlanInput,
): CompileVerificationPlanResult {
  const errors: string[] = [];
  if (input.slices.length === 0) {
    return {
      ok: false,
      failureClass: "PROTOCOL_SCHEMA_ERROR",
      errors: ["At least one delivery slice is required."],
    };
  }

  const sliceById = new Map<string, DeliverySlice>();
  for (const slice of input.slices) {
    const id = slice.sliceId.trim();
    if (id === "" || id.toLowerCase() === "integration") {
      errors.push(`Invalid sliceId "${slice.sliceId}".`);
      continue;
    }
    if (sliceById.has(id)) {
      errors.push(`Duplicate sliceId "${id}".`);
      continue;
    }
    sliceById.set(id, {
      ...slice,
      sliceId: id,
      requiresInitialAudit: deriveRequiresInitialAudit(slice),
    });
  }

  for (const slice of sliceById.values()) {
    for (const dep of slice.dependsOn) {
      if (dep === slice.sliceId) {
        errors.push(`Slice "${slice.sliceId}" cannot depend on itself.`);
      } else if (!sliceById.has(dep)) {
        errors.push(`Slice "${slice.sliceId}" depends on unknown slice "${dep}".`);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, failureClass: "STAGE_PRECONDITION_UNMET", errors };
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of sliceById.keys()) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const slice of sliceById.values()) {
    for (const dep of slice.dependsOn) {
      inDegree.set(slice.sliceId, (inDegree.get(slice.sliceId) ?? 0) + 1);
      dependents.get(dep)!.push(slice.sliceId);
    }
  }

  const queue: string[] = [];
  for (const slice of input.slices) {
    if ((inDegree.get(slice.sliceId) ?? 0) === 0) {
      queue.push(slice.sliceId);
    }
  }

  const orderedSliceIds: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    orderedSliceIds.push(current);
    for (const next of dependents.get(current) ?? []) {
      const remaining = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
      }
    }
  }

  if (orderedSliceIds.length !== sliceById.size) {
    const cycleMembers = [...sliceById.keys()].filter((id) => !orderedSliceIds.includes(id));
    return {
      ok: false,
      failureClass: "STAGE_PRECONDITION_UNMET",
      errors: [`Cyclic slice dependency detected involving: ${cycleMembers.join(", ")}.`],
    };
  }

  const invariantById = new Map(
    input.contract.invariants.map((inv) => [inv.invariantId, inv] as const),
  );
  const seenObligationIds = new Set<string>();
  const activeSliceId = input.initialActiveSliceId ?? orderedSliceIds[0]!;
  const compiledObligations: VerificationObligation[] = [];

  for (const obl of input.obligations) {
    const id = obl.obligationId.trim();
    if (id === "") {
      errors.push("Obligation must have a non-empty obligationId.");
      continue;
    }
    if (seenObligationIds.has(id)) {
      errors.push(`Duplicate obligationId "${id}".`);
      continue;
    }
    seenObligationIds.add(id);
    const owner = sliceById.get(obl.ownerSliceId);
    if (
      obl.method === "human_signoff" ||
      (obl.method === "independent_audit" &&
        obl.earliestStage === "slice" &&
        (!owner || !deriveRequiresInitialAudit(owner))) ||
      ((obl.source === "audit_counterexample" || obl.source === "tla_ce") &&
        obl.method !== "reproducible_test")
    ) {
      errors.push(`No evidence producer for "${id}".`);
    }

    if (obl.ownerSliceId !== "integration" && !sliceById.has(obl.ownerSliceId)) {
      errors.push(`Obligation "${id}" references unknown ownerSliceId "${obl.ownerSliceId}".`);
      continue;
    }
    if (obl.ownerSliceId === "integration" && obl.earliestStage !== "integration") {
      errors.push(
        `Obligation "${id}" owned by "integration" must have earliestStage "integration".`,
      );
      continue;
    }
    const linkedInvariant =
      obl.invariantId !== undefined ? invariantById.get(obl.invariantId) : undefined;
    if (obl.invariantId !== undefined && linkedInvariant === undefined) {
      errors.push(`Obligation "${id}" references unknown invariantId "${obl.invariantId}".`);
      continue;
    }

    const safetyProtected = obl.safetyProtected || linkedInvariant?.severity === "safety";
    const isInitiallyActive = obl.earliestStage === "slice" && obl.ownerSliceId === activeSliceId;
    const status: ObligationStatus = isInitiallyActive ? "pending" : "deferred";

    const spec = obl.commandSpec;
    const testFile = spec?.testFile && repositoryTestPath(spec.testFile, spec.cwdRelative);
    compiledObligations.push({
      ...obl,
      ...(spec && testFile ? { commandSpec: { ...spec, testFile } } : {}),
      obligationId: id,
      safetyProtected,
      mustReverifyAtIntegration: obl.mustReverifyAtIntegration || safetyProtected,
      status,
    });
  }

  if (errors.length > 0) {
    return { ok: false, failureClass: "STAGE_PRECONDITION_UNMET", errors };
  }

  const plan = buildHostVerifyCommandPlan({
    lockedBaselineCommands: input.lockedBaselineCommands ?? [],
    reproducibleObligations: compiledObligations,
  });
  if (
    plan.rejectedTestFiles.length ||
    !plan.checks.length ||
    (!input.lockedBaselineCommands?.length &&
      orderedSliceIds.some(
        (id) =>
          !compiledObligations.some(
            (item) =>
              item.ownerSliceId === id &&
              item.earliestStage === "slice" &&
              (item.method === "host_command" || item.method === "reproducible_test"),
          ),
      ))
  ) {
    return {
      ok: false,
      failureClass: "STAGE_PRECONDITION_UNMET",
      errors: [
        "Each slice requires executable host checks.",
        ...plan.rejectedTestFiles.map((item) => `${item.path}: ${item.reason}`),
      ],
    };
  }
  const orderedSlices = orderedSliceIds.map((id) => sliceById.get(id)!);
  return {
    ok: true,
    orderedSliceIds,
    slices: orderedSlices,
    obligations: compiledObligations,
  };
}

export function activateSliceObligations(
  obligations: readonly VerificationObligation[],
  stageTarget: string | "integration",
  evidenceLedger: readonly VerificationEvidence[] = [],
  currentSha?: string,
): readonly VerificationObligation[] {
  const evidenceById = new Map(evidenceLedger.map((ev) => [ev.evidenceId, ev] as const));

  if (stageTarget === "integration") {
    return obligations.map((obl) => {
      if (obl.status === "deferred") {
        return { ...obl, status: "pending" };
      }
      if (obl.status === "passed" && (obl.mustReverifyAtIntegration || obl.safetyProtected)) {
        const latest = obl.latestEvidenceId ? evidenceById.get(obl.latestEvidenceId) : undefined;
        const alreadyVerifiedAtSha =
          currentSha !== undefined &&
          latest !== undefined &&
          latest.verdict === "pass" &&
          latest.commitSha === currentSha &&
          latest.worktreeClean === true;
        if (!alreadyVerifiedAtSha) {
          return { ...obl, status: "pending" };
        }
      }
      if (obl.status === "stale") {
        return { ...obl, status: "pending" };
      }
      return obl;
    });
  }

  return obligations.map((obl) => {
    if (obl.ownerSliceId === stageTarget && obl.earliestStage === "slice") {
      if (obl.status === "deferred" || obl.status === "stale") {
        return { ...obl, status: "pending" };
      }
    }
    return obl;
  });
}

function matchesProducer(obl: VerificationObligation, evidence: VerificationEvidence) {
  if (evidence.obligationId !== obl.obligationId) return false;
  if (obl.method === "independent_audit") return evidence.producer === "independent_auditor";
  if (obl.method === "human_signoff") return false;
  if (evidence.producer !== "host_runner" || evidence.exitCode !== 0) return false;
  if (obl.method === "host_command" && !obl.commandSpec?.testFile) return true;
  const path = repositoryTestPath(obl.commandSpec?.testFile ?? "", obl.commandSpec?.cwdRelative);
  return path !== undefined && path === evidence.reproTestPath;
}

export function applyEvidenceToObligations(input: {
  readonly obligations: readonly VerificationObligation[];
  readonly evidenceLedger: readonly VerificationEvidence[];
  readonly incoming: readonly VerificationEvidence[];
  readonly targetSha: string;
}): {
  readonly obligations: readonly VerificationObligation[];
  readonly evidenceLedger: readonly VerificationEvidence[];
} {
  const nextLedger = [...input.evidenceLedger, ...input.incoming];
  const latestByObligation = new Map<string, VerificationEvidence>();
  for (const ev of input.incoming) {
    latestByObligation.set(ev.obligationId, ev);
  }

  const nextObligations = input.obligations.map((obl) => {
    const ev = latestByObligation.get(obl.obligationId);
    if (ev === undefined) return obl;
    if (obl.status === "deferred") {
      return obl;
    }

    if (ev.verdict === "pass") {
      if (
        ev.commitSha === input.targetSha &&
        ev.worktreeClean === true &&
        matchesProducer(obl, ev)
      ) {
        return {
          ...obl,
          status: "passed" as const,
          latestEvidenceId: ev.evidenceId,
        };
      }
      return {
        ...obl,
        status: "missing_evidence" as const,
        latestEvidenceId: ev.evidenceId,
      };
    }

    if (ev.verdict === "fail") {
      return {
        ...obl,
        status: "failed_product" as const,
        latestEvidenceId: ev.evidenceId,
      };
    }

    return {
      ...obl,
      status: "missing_evidence" as const,
      latestEvidenceId: ev.evidenceId,
    };
  });

  return {
    obligations: nextObligations,
    evidenceLedger: nextLedger,
  };
}

export function invalidateStaleObligationsForNewCommit(input: {
  readonly obligations: readonly VerificationObligation[];
  readonly evidenceLedger: readonly VerificationEvidence[];
  readonly newSha: string;
  readonly affectedSliceIds?: readonly string[];
}): readonly VerificationObligation[] {
  const evidenceById = new Map(input.evidenceLedger.map((ev) => [ev.evidenceId, ev] as const));
  const affected =
    input.affectedSliceIds !== undefined ? new Set(input.affectedSliceIds) : undefined;

  return input.obligations.map((obl) => {
    if (obl.status === "deferred") return obl;
    const isAffected =
      affected === undefined ||
      obl.ownerSliceId === "integration" ||
      affected.has(obl.ownerSliceId);
    if (!isAffected) return obl;

    if (obl.status === "failed_product") {
      return { ...obl, status: "pending" };
    }
    if (obl.status === "passed") {
      const latest = obl.latestEvidenceId ? evidenceById.get(obl.latestEvidenceId) : undefined;
      if (!latest || latest.commitSha !== input.newSha || !latest.worktreeClean) {
        return { ...obl, status: "stale" };
      }
    }
    return obl;
  });
}

export function markObligationsEnvUnavailable(
  obligations: readonly VerificationObligation[],
  sliceId?: string,
): readonly VerificationObligation[] {
  return obligations.map((obl) => {
    if (obl.status !== "pending") return obl;
    if (sliceId !== undefined && obl.ownerSliceId !== sliceId) return obl;
    return { ...obl, status: "env_unavailable" };
  });
}

export function recoverObligationsFromEnvUnavailable(
  obligations: readonly VerificationObligation[],
  sliceId?: string,
): readonly VerificationObligation[] {
  return obligations.map((obl) => {
    if (obl.status !== "env_unavailable") return obl;
    if (sliceId !== undefined && obl.ownerSliceId !== sliceId) return obl;
    return { ...obl, status: "pending" };
  });
}

export function registerCounterexampleObligation(input: {
  readonly contract: RequirementContract;
  readonly obligations: readonly VerificationObligation[];
  readonly obligationId: string;
  readonly invariantId?: string;
  readonly ownerSliceId: string | "integration";
  readonly description: string;
  readonly reproTestPath?: string;
  readonly command?: string;
  readonly safetyProtected?: boolean;
  readonly timeoutMs?: number;
  readonly evidenceId?: string;
}): {
  readonly contract: RequirementContract;
  readonly obligations: readonly VerificationObligation[];
  readonly added: VerificationObligation;
} {
  const invariant =
    input.invariantId !== undefined
      ? input.contract.invariants.find((item) => item.invariantId === input.invariantId)
      : undefined;
  if (input.invariantId !== undefined && invariant === undefined) {
    throw new Error(`Unknown frozen invariantId "${input.invariantId}".`);
  }

  const safetyProtected = invariant?.severity === "safety" || input.safetyProtected === true;
  const earliestStage = input.ownerSliceId === "integration" ? "integration" : "slice";
  const newObligation: VerificationObligation = {
    obligationId: input.obligationId,
    source: "audit_counterexample",
    ...(input.invariantId !== undefined ? { invariantId: input.invariantId } : {}),
    safetyProtected,
    ownerSliceId: input.ownerSliceId,
    earliestStage,
    mustReverifyAtIntegration: true,
    method: "reproducible_test",
    ...(input.reproTestPath || input.command
      ? {
          commandSpec: {
            command: input.command ?? "",
            ...(input.reproTestPath ? { testFile: input.reproTestPath } : {}),
            timeoutMs: input.timeoutMs ?? 120_000,
          },
        }
      : {}),
    description: input.description,
    status: "failed_product",
    ...(input.evidenceId !== undefined ? { latestEvidenceId: input.evidenceId } : {}),
  };

  const existingIdx = input.obligations.findIndex(
    (item) => item.obligationId === input.obligationId,
  );
  const nextObligations =
    existingIdx >= 0
      ? input.obligations.map((item, idx) => (idx === existingIdx ? newObligation : item))
      : [...input.obligations, newObligation];

  return {
    contract: input.contract,
    obligations: nextObligations,
    added: newObligation,
  };
}

export function allowedRecoveryChoicesForFailureClass(
  failureClass: FailureClass,
): readonly string[] {
  switch (failureClass) {
    case "PRODUCT_VIOLATION":
      return ["retry_same", "switch_model", "human_takeover", "abort"];
    case "MISSING_OR_INVALID_EVIDENCE":
      return ["retry_evidence_verify", "retry_check", "switch_auditor", "abort"];
    case "STAGE_PRECONDITION_UNMET":
      return ["retry_same", "abort"];
    case "ENVIRONMENT_FAILURE":
      return ["retry_preflight", "abort"];
    case "PROTOCOL_SCHEMA_ERROR":
      return ["retry_same", "switch_auditor", "abort"];
    case "CONFIRMED_REGRESSION":
      return ["retry_same", "retry_reset", "continue_without_reset", "switch_model", "abort"];
    case "WORKFLOW_VERSION_DRIFT":
      return ["abort"];
    case "USER_CONTROL_INTERRUPT":
      return ["abort"];
  }
}

const ALL_KNOWN_RECOVERY_CHOICES = [
  "retry_same",
  "retry_preflight",
  "retry_evidence_verify",
  "retry_reset",
  "continue_without_reset",
  "retry_check",
  "reimplement",
  "switch_model",
  "switch_auditor",
  "human_takeover",
  "deliver_completed_slices",
  "waive_non_safety",
  "abort",
] as const;

export function routeFailure(input: FailureRouteInput): FailureRouteDecision {
  const allowed = allowedRecoveryChoicesForFailureClass(input.failureClass);
  const allowedSet = new Set(allowed);
  const forbidden = ALL_KNOWN_RECOVERY_CHOICES.filter((c) => !allowedSet.has(c));
  const buildDecision = (
    action: FailureRoutingAction,
    flags: {
      readonly chargesCoderBudget: boolean;
      readonly chargesDevClock: boolean;
      readonly allowsAutoRollback: boolean;
      readonly escalateToHuman: boolean;
    },
  ): FailureRouteDecision => ({
    failureClass: input.failureClass,
    action,
    chargesCoderBudget: flags.chargesCoderBudget,
    chargesDevClock: flags.chargesDevClock,
    allowsAutoRollback: flags.allowsAutoRollback,
    escalateToHuman: flags.escalateToHuman,
    allowedRecoveryChoices: allowed,
    forbiddenRecoveryChoices: forbidden,
    summary: input.reason ?? `${input.failureClass}:${action}`,
  });

  switch (input.failureClass) {
    case "PRODUCT_VIOLATION":
      return buildDecision("targeted_fix", {
        chargesCoderBudget: true,
        chargesDevClock: true,
        allowsAutoRollback: false,
        escalateToHuman: input.coderAttemptsExhausted === true,
      });
    case "MISSING_OR_INVALID_EVIDENCE":
      return buildDecision("readonly_evidence_supplement", {
        chargesCoderBudget: false,
        chargesDevClock: false,
        allowsAutoRollback: false,
        escalateToHuman: (input.evidenceRetriesUsed ?? 0) >= 1,
      });
    case "STAGE_PRECONDITION_UNMET":
      return buildDecision("keep_deferred_or_replan", {
        chargesCoderBudget: false,
        chargesDevClock: false,
        allowsAutoRollback: false,
        escalateToHuman: input.hasCycleUnresolved === true,
      });
    case "ENVIRONMENT_FAILURE":
      return buildDecision("suspend_for_env_fix", {
        chargesCoderBudget: false,
        chargesDevClock: false,
        allowsAutoRollback: false,
        escalateToHuman: true,
      });
    case "PROTOCOL_SCHEMA_ERROR":
      return buildDecision("schema_correction", {
        chargesCoderBudget: false,
        chargesDevClock: false,
        allowsAutoRollback: false,
        escalateToHuman: (input.schemaRetriesUsed ?? 0) >= 2,
      });
    case "CONFIRMED_REGRESSION":
      return buildDecision("archive_and_fix_regression", {
        chargesCoderBudget: true,
        chargesDevClock: true,
        allowsAutoRollback: input.rollbackGatesSatisfied === true,
        escalateToHuman: input.regressionFixFailed === true,
      });
    case "WORKFLOW_VERSION_DRIFT":
      return buildDecision("halt_version_drift", {
        chargesCoderBudget: false,
        chargesDevClock: false,
        allowsAutoRollback: false,
        escalateToHuman: true,
      });
    case "USER_CONTROL_INTERRUPT":
      return buildDecision("preempt_abort", {
        chargesCoderBudget: false,
        chargesDevClock: false,
        allowsAutoRollback: false,
        escalateToHuman: false,
      });
  }
}

export function evaluateControlledRollback(
  input: ControlledRollbackInput,
): ControlledRollbackDecision {
  if (input.trigger === "switch_model") {
    return {
      allowRollback: false,
      inheritLatestSha: true,
      targetSha: input.currentSha,
      regressedObligationIds: [],
      prevPassedCount: 0,
      currentPassedCount: 0,
      reason: "switch_model inherits latest valid commit by default; never auto-resets.",
    };
  }

  if (input.prevSha === null || input.prevSha === "" || input.prevSha === input.currentSha) {
    return {
      allowRollback: false,
      inheritLatestSha: true,
      targetSha: input.currentSha,
      regressedObligationIds: [],
      prevPassedCount: 0,
      currentPassedCount: 0,
      reason: "No distinct previous baseline commit available for rollback comparison.",
    };
  }

  const latestVerdictForSha = (
    obligationId: string,
    sha: string,
  ): VerificationEvidence | undefined => {
    for (let i = input.evidenceLedger.length - 1; i >= 0; i -= 1) {
      const ev = input.evidenceLedger[i]!;
      if (ev.obligationId === obligationId && ev.commitSha === sha) {
        return ev;
      }
    }
    return undefined;
  };

  const activeObligations = input.obligations.filter((o) => o.status !== "deferred");
  const regressedObligationIds: string[] = [];
  let prevPassedCount = 0;
  let currentPassedCount = 0;

  for (const obl of activeObligations) {
    const prevEv = latestVerdictForSha(obl.obligationId, input.prevSha);
    const currEv = latestVerdictForSha(obl.obligationId, input.currentSha);
    const prevCleanPass = prevEv?.verdict === "pass" && prevEv.worktreeClean === true;
    const currCleanPass = currEv?.verdict === "pass" && currEv.worktreeClean === true;
    if (prevCleanPass) prevPassedCount += 1;
    if (currCleanPass) currentPassedCount += 1;
    if (prevCleanPass && currEv?.verdict === "fail") {
      regressedObligationIds.push(obl.obligationId);
    }
  }

  const hasEmpiricalRegression = regressedObligationIds.length > 0;
  const archivedSafely =
    input.archivedCurrentShaRef !== null &&
    input.archivedCurrentShaRef.startsWith("refs/steward-archive/");
  const prevStrictlyBetter = input.prevWorktreeClean && prevPassedCount > currentPassedCount;

  if (hasEmpiricalRegression && archivedSafely && prevStrictlyBetter) {
    return {
      allowRollback: true,
      inheritLatestSha: false,
      targetSha: input.prevSha,
      regressedObligationIds,
      prevPassedCount,
      currentPassedCount,
      failureClass: "CONFIRMED_REGRESSION",
      reason: `Confirmed regression on ${regressedObligationIds.join(", ")}; current commit archived to ${input.archivedCurrentShaRef} and previous commit passed strictly more obligations (${prevPassedCount} > ${currentPassedCount}).`,
    };
  }

  const missingGates: string[] = [];
  if (!hasEmpiricalRegression) missingGates.push("no_empirical_regression");
  if (!archivedSafely) missingGates.push("current_commit_not_archived");
  if (!prevStrictlyBetter) missingGates.push("previous_commit_not_strictly_better");

  return {
    allowRollback: false,
    inheritLatestSha: true,
    targetSha: input.currentSha,
    regressedObligationIds,
    prevPassedCount,
    currentPassedCount,
    ...(hasEmpiricalRegression ? { failureClass: "CONFIRMED_REGRESSION" as const } : {}),
    reason: `Rollback blocked (${missingGates.join(", ")}); inheriting latest commit ${input.currentSha}.`,
  };
}

export function openSafetyObligations(
  obligations: readonly VerificationObligation[],
): readonly VerificationObligation[] {
  return obligations.filter((obl) => obl.safetyProtected && obl.status !== "passed");
}

export function pendingFixObligations(
  obligations: readonly VerificationObligation[],
  sliceId?: string,
): readonly VerificationObligation[] {
  return obligations.filter(
    (obl) =>
      obl.status === "failed_product" && (sliceId === undefined || obl.ownerSliceId === sliceId),
  );
}

export function missingEvidenceObligations(
  obligations: readonly VerificationObligation[],
  sliceId?: string,
): readonly VerificationObligation[] {
  return obligations.filter(
    (obl) =>
      obl.status === "missing_evidence" && (sliceId === undefined || obl.ownerSliceId === sliceId),
  );
}

export function sliceReadyToCheckpoint(input: {
  readonly obligations: readonly VerificationObligation[];
  readonly evidenceLedger: readonly VerificationEvidence[];
  readonly sliceId: string;
  readonly currentSha: string;
}): {
  readonly ready: boolean;
  readonly blockingObligationIds: readonly string[];
  readonly deferredCount: number;
} {
  const evidenceById = new Map(input.evidenceLedger.map((ev) => [ev.evidenceId, ev] as const));
  const blockingObligationIds: string[] = [];
  let deferredCount = 0;

  for (const obl of input.obligations) {
    if (obl.status === "deferred" && obl.ownerSliceId !== input.sliceId) {
      deferredCount += 1;
      continue;
    }
    if (obl.ownerSliceId !== input.sliceId || obl.earliestStage !== "slice") {
      continue;
    }
    const ev = obl.latestEvidenceId ? evidenceById.get(obl.latestEvidenceId) : undefined;
    const valid =
      obl.status === "passed" &&
      ev !== undefined &&
      matchesProducer(obl, ev) &&
      ev.verdict === "pass" &&
      ev.commitSha === input.currentSha &&
      ev.worktreeClean === true;
    if (!valid) {
      blockingObligationIds.push(obl.obligationId);
    }
  }

  return {
    ready: blockingObligationIds.length === 0,
    blockingObligationIds,
    deferredCount,
  };
}

export function canSealFromFacts(input: {
  readonly obligations: readonly VerificationObligation[];
  readonly evidenceLedger: readonly VerificationEvidence[];
  readonly finalSha: string;
  readonly worktreeClean: boolean;
}): {
  readonly ok: boolean;
  readonly reasons: readonly string[];
} {
  const reasons: string[] = [];
  if (!input.worktreeClean) {
    reasons.push("Final worktree must be clean before sealing.");
  }
  if (!input.finalSha || input.finalSha.trim() === "") {
    reasons.push("Final commit SHA is missing.");
  }

  const evidenceById = new Map(input.evidenceLedger.map((ev) => [ev.evidenceId, ev] as const));

  for (const obl of input.obligations) {
    if (obl.status !== "passed") {
      reasons.push(`Obligation ${obl.obligationId} is not passed (status: ${obl.status}).`);
      continue;
    }
    const ev = obl.latestEvidenceId ? evidenceById.get(obl.latestEvidenceId) : undefined;
    if (!ev || ev.verdict !== "pass" || !ev.worktreeClean || !matchesProducer(obl, ev)) {
      reasons.push(`Obligation ${obl.obligationId} lacks clean passing evidence.`);
      continue;
    }
    if (
      (obl.safetyProtected ||
        obl.mustReverifyAtIntegration ||
        obl.ownerSliceId === "integration") &&
      ev.commitSha !== input.finalSha
    ) {
      reasons.push(
        `Obligation ${obl.obligationId} is bound to stale SHA ${ev.commitSha.slice(0, 8)} instead of final SHA ${input.finalSha.slice(0, 8)}.`,
      );
    }
  }

  const hasFinalIndependentAuditPass = input.evidenceLedger.some(
    (ev) =>
      ev.producer === "independent_auditor" &&
      ev.obligationId === "INTEGRATION-INDEPENDENT-AUDIT" &&
      ev.verdict === "pass" &&
      ev.commitSha === input.finalSha &&
      ev.worktreeClean === true,
  );
  if (!hasFinalIndependentAuditPass) {
    reasons.push(
      `Missing independent_auditor pass evidence for final SHA ${input.finalSha.slice(0, 8)}.`,
    );
  }

  return {
    ok: reasons.length === 0,
    reasons,
  };
}
