import type {
  FailureClass,
  LockedBaselineCommand,
  PlannedHostCheck,
  VerificationEvidence,
  VerificationObligation,
} from "./kernel";
import { buildHostVerifyCommandPlan } from "./kernel";

export interface HostPreflightResult {
  readonly ok: boolean;
  readonly failureClass?: FailureClass;
  readonly code?: string;
  readonly reason?: string;
  readonly remediation?: string;
  readonly projectRoot?: string;
  readonly branch?: string;
  readonly baseCommitSha?: string;
}

export interface HostGitSnapshot {
  readonly ok: boolean;
  readonly sha?: string;
  readonly branch?: string;
  readonly clean?: boolean;
  readonly error?: string;
}

export interface HostCommandRunResult {
  readonly checkId: string;
  readonly obligationId?: string;
  readonly label: string;
  readonly command: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdoutDigest: string;
  readonly summary: string;
  readonly testFile?: string;
}

export interface HostVerifyExecutionResult {
  readonly ok: boolean;
  readonly failureClass?: FailureClass;
  readonly reason?: string;
  readonly snapshot: HostGitSnapshot;
  readonly runs: readonly HostCommandRunResult[];
  readonly evidence: readonly VerificationEvidence[];
  readonly rejectedTestFiles: readonly { readonly path: string; readonly reason: string }[];
}

type NodeChildProcessLike = typeof import("node:child_process");

function runProcess(
  cp: NodeChildProcessLike,
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    encoding: "utf8";
    shell: false;
    env: Record<string, string | undefined>;
  },
  signal?: AbortSignal,
) {
  return new Promise<{
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error;
    timedOut: boolean;
  }>((resolve) => {
    signal?.throwIfAborted();
    const group = getBuiltinModule<NodePathLike>("node:path")?.sep === "/";
    const child = cp.spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: group,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let error: Error | undefined;
    let timedOut = false;
    const terminate = () => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeout);
    signal?.addEventListener("abort", terminate, { once: true });
    const append = (output: string, text: string) => {
      if (output.length + text.length > options.maxBuffer) {
        error = new Error("Host output limit exceeded");
        terminate();
        return output;
      }
      return output + text;
    };
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout = append(stdout, text);
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = append(stderr, text);
    });
    child.once("error", (cause) => {
      error = cause;
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", terminate);
      resolve({
        status: timedOut || signal?.aborted ? null : status,
        stdout,
        stderr,
        timedOut,
        ...(error ? { error } : {}),
      });
    });
  });
}

interface NodeCryptoLike {
  readonly createHash: (algorithm: string) => {
    update(data: string): { digest(encoding: "hex"): string };
  };
}

type NodeFsLike = typeof import("node:fs");
type NodePathLike = typeof import("node:path");

function getBuiltinModule<T>(specifier: string): T | undefined {
  const proc = globalThis.process as unknown as {
    readonly getBuiltinModule?: (name: string) => unknown;
  };
  if (typeof proc?.getBuiltinModule === "function") {
    return proc.getBuiltinModule(specifier) as T | undefined;
  }
  return undefined;
}

function digestOutput(text: string): string {
  const cryptoMod = getBuiltinModule<NodeCryptoLike>("node:crypto");
  if (cryptoMod) {
    return cryptoMod.createHash("sha256").update(text).digest("hex");
  }
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function summarizeOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  timedOut: boolean,
): string {
  if (timedOut) return "HOST_VERIFY_TIMEOUT";
  const combined = [stdout.trim(), stderr.trim()].filter((part) => part.length > 0).join("\n");
  if (combined === "") {
    return exitCode === 0 ? "EXIT_0" : `EXIT_${exitCode}`;
  }
  const lines = combined.split(/\r?\n/).slice(-6).join(" | ");
  const truncated = lines.length > 360 ? `${lines.slice(0, 359)}…` : lines;
  return exitCode === 0 ? `exit=0: ${truncated}` : `exit=${exitCode}: ${truncated}`;
}

function failedHostSnapshot(code: string, target?: string): HostGitSnapshot {
  return { ok: false, error: target ? `${code}:${target}` : code };
}

export async function readHostGitSnapshotOnDisk(
  targetDir: string,
  signal?: AbortSignal,
): Promise<HostGitSnapshot> {
  const cp = getBuiltinModule<NodeChildProcessLike>("node:child_process");
  const fs = getBuiltinModule<NodeFsLike>("node:fs");
  if (!cp || !fs) {
    return failedHostSnapshot("HOST_BUILTINS_UNAVAILABLE");
  }
  if (!targetDir || !fs.existsSync(targetDir)) {
    return failedHostSnapshot("DIR_NOT_FOUND", targetDir);
  }
  const res = await runProcess(
    cp,
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ],
    {
      cwd: targetDir,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      shell: false,
      env: { ...globalThis.process?.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    },
    signal,
  );
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      error: (res.stderr ?? res.error?.message ?? "git status failed").trim(),
    };
  }
  const lines = (res.stdout ?? "").split(/\r?\n/).filter((line) => line.length > 0);
  const oidLine = lines.find((line) => line.startsWith("# branch.oid "));
  const headLine = lines.find((line) => line.startsWith("# branch.head "));
  const sha = oidLine?.slice("# branch.oid ".length).trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
    return failedHostSnapshot("NO_COMMITTED_HEAD_SHA", targetDir);
  }
  const rawHead = headLine?.slice("# branch.head ".length).trim() ?? "";
  const branch = rawHead === "(detached)" ? "" : rawHead;
  const clean = lines.every((line) => line.startsWith("# "));
  return { ok: true, sha, branch, clean };
}

export async function runHostPreflightCheckOnDisk(
  projectPath: string,
  baseRef?: string,
  signal?: AbortSignal,
): Promise<HostPreflightResult> {
  const cp = getBuiltinModule<NodeChildProcessLike>("node:child_process");
  const fs = getBuiltinModule<NodeFsLike>("node:fs");
  if (!cp || !fs) {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      code: "HOST_RUNTIME_UNAVAILABLE",
      reason: "Host process builtins unavailable for preflight.",
      remediation: "Run on a local T3 Code server with Node.js builtin modules enabled.",
    };
  }
  const trimmed = projectPath.trim();
  if (trimmed === "" || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      code: "PROJECT_DIR_MISSING",
      reason: `Project directory does not exist: ${trimmed || "(empty)"}`,
      remediation: "Verify the project path exists on the host machine and re-run preflight.",
    };
  }
  const gitEnv = { ...globalThis.process?.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  const inside = await runProcess(
    cp,
    "git",
    ["rev-parse", "--is-inside-work-tree"],
    {
      cwd: trimmed,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 512 * 1024,
      shell: false,
      env: gitEnv,
    },
    signal,
  );
  if (inside.error || inside.status !== 0 || (inside.stdout ?? "").trim() !== "true") {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      code: "NOT_A_GIT_REPOSITORY",
      reason: `Target project is not a Git repository: ${trimmed}`,
      remediation:
        "Initialize Git (`git init && git commit`) or select a valid Git repository before starting Chief Steward.",
    };
  }
  const refToCheck =
    baseRef && baseRef.trim() !== "" ? `${baseRef.trim()}^{commit}` : "HEAD^{commit}";
  const rev = await runProcess(
    cp,
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", refToCheck],
    {
      cwd: trimmed,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 512 * 1024,
      shell: false,
      env: gitEnv,
    },
    signal,
  );
  const baseCommitSha = (rev.stdout ?? "").trim().toLowerCase();
  if (rev.error || rev.status !== 0 || !/^[0-9a-f]{40,64}$/i.test(baseCommitSha)) {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      code: "NO_VALID_BASELINE_COMMIT",
      reason: `No valid baseline commit found for ${baseRef || "HEAD"} in ${trimmed}.`,
      remediation: "Create at least one initial commit or select an existing branch as baseRef.",
    };
  }
  const worktrees = await runProcess(
    cp,
    "git",
    ["worktree", "list", "--porcelain"],
    {
      cwd: trimmed,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      shell: false,
      env: gitEnv,
    },
    signal,
  );
  if (worktrees.error || worktrees.status !== 0) {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      code: "WORKTREE_UNAVAILABLE",
      reason: `Git worktree isolation is unavailable in ${trimmed}.`,
      remediation: "Ensure Git >= 2.20 is installed and repository worktree metadata is healthy.",
    };
  }
  const branchRes = await runProcess(
    cp,
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    {
      cwd: trimmed,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 256 * 1024,
      shell: false,
      env: gitEnv,
    },
    signal,
  );
  const branch = (branchRes.stdout ?? "").trim();
  return {
    ok: true,
    projectRoot: trimmed,
    branch: branch === "HEAD" ? "" : branch,
    baseCommitSha,
  };
}

export async function archiveCommitRefOnDisk(
  input: {
    readonly worktreePath: string;
    readonly runId: string;
    readonly stepLabel: string;
    readonly commitSha: string;
  },
  signal?: AbortSignal,
): Promise<{ readonly ok: boolean; readonly refName?: string; readonly error?: string }> {
  const cp = getBuiltinModule<NodeChildProcessLike>("node:child_process");
  if (!cp) {
    const code = "HOST_CHILD_PROCESS_UNAVAILABLE";
    return { ok: false, error: code };
  }
  const safeRun = input.runId.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32) || "run";
  const safeStep = input.stepLabel.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32) || "step";
  const refName = `refs/steward-archive/${safeRun}/${safeStep}`;
  const res = await runProcess(
    cp,
    "git",
    ["update-ref", refName, input.commitSha],
    {
      cwd: input.worktreePath,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 256 * 1024,
      shell: false,
      env: { ...globalThis.process?.env, GIT_TERMINAL_PROMPT: "0" },
    },
    signal,
  );
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      error: (res.stderr ?? res.error?.message ?? "git update-ref failed").trim(),
    };
  }
  return { ok: true, refName };
}

function isPathInsideRoot(pathMod: NodePathLike, root: string, candidate: string): boolean {
  const relative = pathMod.relative(root, candidate);
  return (
    relative === "" || (!pathMod.isAbsolute(relative) && relative.split(pathMod.sep)[0] !== "..")
  );
}

function findNearestPackageDir(
  fs: NodeFsLike,
  pathMod: NodePathLike,
  root: string,
  filePath: string,
): string {
  let cursor = pathMod.dirname(filePath);
  while (isPathInsideRoot(pathMod, root, cursor)) {
    try {
      if (fs.statSync(pathMod.join(cursor, "package.json")).isFile()) {
        return cursor;
      }
    } catch {
      // continue walking up to root
    }
    const parent = pathMod.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return root;
}

type ExecutableCheck = PlannedHostCheck & {
  readonly executable: string;
  readonly args: readonly string[];
};

function resolveTrustedTestRunner(
  fs: NodeFsLike,
  pathMod: NodePathLike,
  root: string,
  effectiveCwd: string,
  relTestFile: string,
  check: Extract<PlannedHostCheck, { kind: "reproducible_test" }>,
): ExecutableCheck | undefined {
  const withArgs = (executable: string, args: readonly string[]): ExecutableCheck => ({
    ...check,
    executable,
    args,
  });
  const binCandidates: readonly (readonly [string, readonly string[]])[] = [
    ["vp", ["test", "run", relTestFile]],
    ["vitest", ["run", relTestFile]],
    ["jest", ["--runInBand", "--runTestsByPath", relTestFile]],
  ];
  let preferred: string | undefined;
  const manifest = pathMod.join(effectiveCwd, "package.json");
  if (fs.existsSync(manifest)) {
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8")) as { scripts?: { test?: unknown } };
    const script = pkg.scripts?.test;
    if (typeof script === "string") {
      preferred = script.trim().match(/^(vp|vitest|jest)(?:\s|$)/)?.[1];
      if (/^node\s+--test(?:\s|$)/.test(script)) return withArgs("node", ["--test", relTestFile]);
    }
  }
  for (let dir = effectiveCwd; ; dir = pathMod.dirname(dir)) {
    for (const [binName, args] of binCandidates) {
      if (preferred && preferred !== binName) continue;
      const candidate = pathMod.join(dir, "node_modules", ".bin", binName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
        return withArgs(candidate, args);
    }
    if (dir === root || pathMod.dirname(dir) === dir) break;
  }
  return !preferred && /\.[cm]?js$/.test(relTestFile)
    ? withArgs("node", ["--test", relTestFile])
    : undefined;
}

async function executePlannedCheck(
  cp: NodeChildProcessLike,
  cwd: string,
  check: ExecutableCheck,
  signal?: AbortSignal,
): Promise<HostCommandRunResult> {
  const env = { ...globalThis.process?.env, CI: "1", GIT_TERMINAL_PROMPT: "0" };

  const res = await runProcess(
    cp,
    check.executable === "node" ? process.execPath : check.executable,
    check.args,
    {
      cwd,
      encoding: "utf8",
      timeout: check.timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      shell: false,
      env,
    },
    signal,
  );

  const timedOut = res.timedOut;
  const exitCode = timedOut ? 124 : res.error ? 127 : (res.status ?? 1);
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? (res.error ? res.error.message : "");
  const commandText = [check.executable, ...check.args].join(" ");

  return {
    checkId: check.id,
    ...(check.obligationId !== undefined ? { obligationId: check.obligationId } : {}),
    label: check.label,
    command: commandText,
    exitCode,
    timedOut,
    stdoutDigest: digestOutput(`${stdout}\n${stderr}`),
    summary: summarizeOutput(stdout, stderr, exitCode, timedOut),
    ...(check.kind === "reproducible_test" ? { testFile: check.testFile } : {}),
  };
}

export async function runHostVerificationOnDisk(
  input: {
    readonly worktreePath: string;
    readonly expectedSha?: string;
    readonly lockedBaselineCommands: readonly LockedBaselineCommand[];
    readonly additionalTestFiles?: readonly string[];
    readonly obligations: readonly VerificationObligation[];
    readonly nowMs?: number;
  },
  signal?: AbortSignal,
): Promise<HostVerifyExecutionResult> {
  const cp = getBuiltinModule<NodeChildProcessLike>("node:child_process");
  const pathMod = getBuiltinModule<NodePathLike>("node:path");
  const nowMs = input.nowMs ?? Date.now();
  const fs = getBuiltinModule<NodeFsLike>("node:fs");
  const snapshot = await readHostGitSnapshotOnDisk(input.worktreePath, signal);

  if (!cp || !fs || !pathMod) {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      reason: "Host process runner unavailable.",
      snapshot,
      runs: [],
      evidence: [],
      rejectedTestFiles: [],
    };
  }

  if (!snapshot.ok || !snapshot.sha) {
    return {
      ok: false,
      failureClass: "ENVIRONMENT_FAILURE",
      reason: snapshot.error ?? "Failed to inspect worktree Git snapshot.",
      snapshot,
      runs: [],
      evidence: [],
      rejectedTestFiles: [],
    };
  }

  if (!snapshot.clean) {
    return {
      ok: false,
      failureClass: "MISSING_OR_INVALID_EVIDENCE",
      reason: `Worktree ${input.worktreePath} has uncommitted changes; commit cleanly before verification.`,
      snapshot,
      runs: [],
      evidence: [],
      rejectedTestFiles: [],
    };
  }

  if (input.expectedSha && input.expectedSha.trim().toLowerCase() !== snapshot.sha) {
    return {
      ok: false,
      failureClass: "MISSING_OR_INVALID_EVIDENCE",
      reason: `Disk HEAD ${snapshot.sha.slice(0, 8)} does not match expected SHA ${input.expectedSha.slice(0, 8)}.`,
      snapshot,
      runs: [],
      evidence: [],
      rejectedTestFiles: [],
    };
  }

  const plan = buildHostVerifyCommandPlan({
    lockedBaselineCommands: input.lockedBaselineCommands,
    ...(input.additionalTestFiles !== undefined
      ? { additionalTestFiles: input.additionalTestFiles }
      : {}),
    reproducibleObligations: input.obligations,
  });

  const runs: HostCommandRunResult[] = [];
  const invalid = (reason: string, actual = snapshot): HostVerifyExecutionResult => ({
    ok: false,
    failureClass: "MISSING_OR_INVALID_EVIDENCE",
    reason,
    snapshot: actual,
    runs,
    evidence: [],
    rejectedTestFiles: plan.rejectedTestFiles,
  });
  if (!plan.checks.length || plan.rejectedTestFiles.length) {
    return invalid(plan.rejectedTestFiles[0]?.reason ?? "No executable checks");
  }
  const root = fs.realpathSync(input.worktreePath);
  const resolveInside = (base: string, targetPath: string) => {
    if (pathMod.isAbsolute(targetPath) || targetPath.split(/[\\/]/).includes("..")) {
      return undefined;
    }
    const target = fs.realpathSync(pathMod.resolve(base, targetPath));
    return isPathInsideRoot(pathMod, root, target) ? target : undefined;
  };
  const evidence: VerificationEvidence[] = [];
  const missingFiles: string[] = [];
  let allBaselinePassed = true;
  let baselineSummary = "Baseline host checks passed.";
  let baselineDigest = "";
  let baselineExitCode = 0;

  for (const check of plan.checks) {
    let baseCwd: string | undefined;
    try {
      baseCwd = resolveInside(root, check.cwdRelative ?? ".");
      if (!baseCwd || !fs.statSync(baseCwd).isDirectory())
        return invalid("Invalid check directory");
    } catch {
      return invalid(`Missing or inaccessible check path: ${check.id}`);
    }

    let effectiveCwd = baseCwd;
    let effectiveCheck: ExecutableCheck;
    if (check.kind === "baseline_command") {
      effectiveCheck = check;
    } else {
      const candidate = pathMod.resolve(root, check.testFile);
      let resolvedFile: string;
      try {
        resolvedFile = fs.realpathSync(candidate);
        if (
          !isPathInsideRoot(pathMod, baseCwd, resolvedFile) ||
          !fs.statSync(resolvedFile).isFile()
        ) {
          return invalid("Invalid test file");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          return invalid(`Inaccessible test: ${check.testFile}`);
        let ancestor = candidate;
        while (!fs.existsSync(ancestor)) {
          if (
            fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink() ||
            ancestor === root
          )
            return invalid("Invalid test path");
          ancestor = pathMod.dirname(ancestor);
        }
        if (!isPathInsideRoot(pathMod, baseCwd, fs.realpathSync(ancestor)))
          return invalid("Invalid test directory");
        const missingMsg = `Missing test file "${check.testFile}" for ${check.obligationId ?? check.id}`;
        missingFiles.push(missingMsg);
        if (check.obligationId !== undefined) {
          evidence.push({
            evidenceId: `ev:${check.obligationId}:${snapshot.sha.slice(0, 8)}:${nowMs}:${runs.length}`,
            obligationId: check.obligationId,
            commitSha: snapshot.sha,
            worktreeClean: snapshot.clean,
            producer: "host_runner",
            verdict: "fail",
            summary: missingMsg,
            reproTestPath: check.testFile,
            createdAt: nowMs,
          });
        }
        continue;
      }

      try {
        effectiveCwd =
          baseCwd === root ? findNearestPackageDir(fs, pathMod, root, resolvedFile) : baseCwd;
        const relative = pathMod.relative(effectiveCwd, resolvedFile).split(pathMod.sep).join("/");
        if (relative.startsWith("-")) return invalid("Invalid test argument");
        const runner = resolveTrustedTestRunner(fs, pathMod, root, effectiveCwd, relative, check);
        if (!runner)
          return {
            ...invalid(`No supported local test runner for ${check.testFile}`),
            failureClass: "ENVIRONMENT_FAILURE",
          };
        effectiveCheck = runner;
      } catch {
        return {
          ...invalid(`Cannot resolve test runner for ${check.testFile}`),
          failureClass: "ENVIRONMENT_FAILURE",
        };
      }
    }

    const run = await executePlannedCheck(cp, effectiveCwd, effectiveCheck, signal);
    runs.push(run);
    if (run.exitCode === 127 || run.timedOut)
      return { ...invalid(run.summary), failureClass: "ENVIRONMENT_FAILURE" };
    if (check.obligationId !== undefined) {
      evidence.push({
        evidenceId: `ev:${check.obligationId}:${snapshot.sha.slice(0, 8)}:${nowMs}:${runs.length}`,
        obligationId: check.obligationId,
        commitSha: snapshot.sha,
        worktreeClean: snapshot.clean,
        producer: "host_runner",
        verdict: run.exitCode === 0 ? "pass" : "fail",
        summary: run.summary,
        command: run.command,
        exitCode: run.exitCode,
        outputDigest: run.stdoutDigest,
        ...(run.testFile !== undefined ? { reproTestPath: run.testFile } : {}),
        createdAt: nowMs,
      });
    } else if (run.exitCode !== 0) {
      allBaselinePassed = false;
      baselineExitCode = run.exitCode;
      baselineSummary = `${check.label}: ${run.summary}`;
      baselineDigest = run.stdoutDigest;
    } else if (baselineDigest === "") {
      baselineDigest = run.stdoutDigest;
    }
  }

  const finalSnapshot = await readHostGitSnapshotOnDisk(root, signal);
  if (
    !finalSnapshot.clean ||
    finalSnapshot.sha !== snapshot.sha ||
    finalSnapshot.branch !== snapshot.branch
  ) {
    return invalid("Git snapshot changed during verification", finalSnapshot);
  }
  const coveredIds = new Set(evidence.map((ev) => ev.obligationId));
  for (const obl of input.obligations) {
    if (obl.method !== "host_command" && obl.method !== "reproducible_test") continue;
    if (coveredIds.has(obl.obligationId)) continue;
    if (obl.method !== "host_command" || !runs.some((run) => !run.obligationId && !run.testFile)) {
      return invalid(`Missing execution: ${obl.obligationId}`);
    }
    evidence.push({
      evidenceId: `ev:${obl.obligationId}:${snapshot.sha.slice(0, 8)}:${nowMs}:baseline`,
      obligationId: obl.obligationId,
      commitSha: snapshot.sha,
      worktreeClean: snapshot.clean,
      producer: "host_runner",
      verdict: allBaselinePassed ? "pass" : "fail",
      summary: baselineSummary,
      exitCode: baselineExitCode,
      outputDigest: baselineDigest || digestOutput(baselineSummary),
      createdAt: nowMs,
    });
  }

  const failure = missingFiles[0] ?? runs.find((run) => run.exitCode !== 0)?.summary;
  return {
    ok: failure === undefined,
    ...(failure !== undefined
      ? { failureClass: "PRODUCT_VIOLATION" as const, reason: failure }
      : {}),
    snapshot,
    runs,
    evidence,
    rejectedTestFiles: plan.rejectedTestFiles,
  };
}
