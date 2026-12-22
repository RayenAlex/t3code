import type {
  V7BaselineCheck,
  V7GitDiffSummary,
  V7HostCheckRun,
  V7HostVerifyResult,
} from "./kernel";

export interface V7PreflightResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly projectRoot?: string;
  readonly branch?: string;
  readonly baseCommitSha?: string;
}

type V7ChildProcessLike = typeof import("node:child_process");
type V7FsLike = typeof import("node:fs");
type V7PathLike = typeof import("node:path");

interface V7CryptoLike {
  readonly createHash: (algorithm: string) => {
    update(data: string): { digest(encoding: "hex"): string };
  };
}

interface V7ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly error?: Error;
}

interface V7TestStats {
  readonly collected: number;
  readonly passed: number;
  readonly skipped: number;
  readonly failed: number;
}

interface V7ParsedCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly head: "npm" | "pnpm" | "vp" | "node" | "git";
}

const V7_SHA_RE = /^[0-9a-f]{40,64}$/i;
const V7_ANSI_RE = /\u001b\[[0-9;]*m/g;
const V7_MAX_SUMMARY_CHARS = 4500;
const V7_MAX_DIFF_STAT_CHARS = 1200;

function getV7BuiltinModule<T>(specifier: string): T | undefined {
  const proc = globalThis.process as unknown as {
    readonly getBuiltinModule?: (name: string) => unknown;
  };
  if (typeof proc?.getBuiltinModule === "function") {
    return proc.getBuiltinModule(specifier) as T | undefined;
  }
  return undefined;
}

function runV7Process(
  cp: V7ChildProcessLike,
  pathMod: V7PathLike | undefined,
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    env: Record<string, string | undefined>;
  },
  signal?: AbortSignal,
): Promise<V7ProcessResult> {
  return new Promise((resolve) => {
    signal?.throwIfAborted();
    const useGroup = pathMod?.sep === "/";
    const child = cp.spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: useGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let error: Error | undefined;
    let timedOut = false;
    const terminate = () => {
      if (!child.pid) return;
      try {
        if (useGroup) process.kill(-child.pid, "SIGKILL");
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

function digestV7Output(text: string): string {
  const cryptoMod = getV7BuiltinModule<V7CryptoLike>("node:crypto");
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

function clipV7Text(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

function summarizeV7CommandOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  timedOut: boolean,
): string {
  if (timedOut) return "HOST_VERIFY_TIMEOUT";
  const cleaned = [stdout.replace(V7_ANSI_RE, "").trim(), stderr.replace(V7_ANSI_RE, "").trim()]
    .filter((part) => part.length > 0)
    .join("\n");
  if (cleaned === "") {
    return exitCode === 0 ? "EXIT_0" : `EXIT_${exitCode}`;
  }
  const tail = cleaned.split(/\r?\n/).slice(-6).join(" | ");
  const clipped = clipV7Text(tail, 320);
  return `exit=${exitCode}: ${clipped}`;
}

function isV7PathInsideRoot(pathMod: V7PathLike, root: string, candidate: string): boolean {
  const relative = pathMod.relative(root, candidate);
  return (
    relative === "" || (!pathMod.isAbsolute(relative) && relative.split(pathMod.sep)[0] !== "..")
  );
}

function normalizeV7RepoPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isV7TestFilePath(filePath: string): boolean {
  const normalized = normalizeV7RepoPath(filePath).toLowerCase();
  if (/(?:^|\/)__tests__\//.test(normalized)) return true;
  return /(?:\.test\.|\.spec\.)[^/]+$/.test(normalized);
}

function isV7TestConfigFilePath(filePath: string): boolean {
  const normalized = normalizeV7RepoPath(filePath);
  const slashIdx = normalized.lastIndexOf("/");
  const base = (slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1)).toLowerCase();
  return (
    base === "package.json" ||
    base.startsWith("vitest.config.") ||
    base.startsWith("jest.config.") ||
    (base.startsWith("tsconfig") && base.endsWith(".json"))
  );
}

function tokenizeV7Command(
  raw: string,
):
  | { readonly ok: true; readonly tokens: string[] }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, reason: "Empty command." };
  if (/[\r\n\0]/.test(trimmed))
    return { ok: false, reason: "Control characters not allowed in command." };
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < trimmed.length) {
        current += trimmed[i + 1]!;
        i += 1;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "`" || ch === ">" || ch === "<") {
      return { ok: false, reason: `Shell operator "${ch}" is not allowed.` };
    }
    if (ch === "$" && trimmed[i + 1] === "(") {
      return { ok: false, reason: "Command substitution is not allowed." };
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return { ok: false, reason: "Unclosed quote in command." };
  if (inToken) tokens.push(current);
  if (tokens.length === 0) return { ok: false, reason: "Empty command." };
  return { ok: true, tokens };
}

function parseAllowedV7Command(
  raw: string,
):
  | { readonly ok: true; readonly parsed: V7ParsedCommand }
  | { readonly ok: false; readonly reason: string } {
  const tokenized = tokenizeV7Command(raw);
  if (!tokenized.ok) return tokenized;
  const [head, ...args] = tokenized.tokens;
  if (head === "npm" && ((args[0] === "run" && args.length >= 2) || args[0] === "test")) {
    return { ok: true, parsed: { executable: "npm", args, head: "npm" } };
  }
  if (head === "pnpm" && args.length >= 1) {
    return { ok: true, parsed: { executable: "pnpm", args, head: "pnpm" } };
  }
  if (head === "vp" && args.length >= 1) {
    return { ok: true, parsed: { executable: "vp", args, head: "vp" } };
  }
  if (head === "node" && args[0] === "--test") {
    return { ok: true, parsed: { executable: process.execPath, args, head: "node" } };
  }
  if (head === "git" && args[0] === "diff" && args[1] === "--check") {
    return { ok: true, parsed: { executable: "git", args, head: "git" } };
  }
  return { ok: false, reason: `Command is not in the host verifier whitelist: ${raw}` };
}

function resolveV7Executable(
  fs: V7FsLike,
  pathMod: V7PathLike,
  root: string,
  effectiveCwd: string,
  parsed: V7ParsedCommand,
): string {
  if (parsed.head !== "vp") return parsed.executable;
  let dir = effectiveCwd;
  while (true) {
    const candidate = pathMod.join(dir, "node_modules", ".bin", "vp");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    if (dir === root || pathMod.dirname(dir) === dir) break;
    dir = pathMod.dirname(dir);
  }
  return parsed.executable;
}

function parseV7TestStats(rawOutput: string): V7TestStats | undefined {
  const clean = rawOutput.replace(V7_ANSI_RE, "");

  const vitestMatches = [...clean.matchAll(/^[ \t]*Tests[ \t]+([^\r\n]+)$/gm)];
  if (vitestMatches.length > 0) {
    const line = vitestMatches[vitestMatches.length - 1]![1]!;
    const passed = Number(line.match(/(\d+)\s+passed\b/)?.[1] ?? "0");
    const failed = Number(line.match(/(\d+)\s+failed\b/)?.[1] ?? "0");
    const skipped = Number(line.match(/(\d+)\s+skipped\b/)?.[1] ?? "0");
    const totalMatch = line.match(/\((\d+)\)/);
    if (totalMatch || /\b(?:passed|failed|skipped)\b/.test(line)) {
      const sum = passed + failed + skipped;
      const collected = totalMatch ? Number(totalMatch[1]) : sum;
      return { collected, passed, skipped, failed };
    }
  }

  const jestMatches = [...clean.matchAll(/^[ \t]*Tests:[ \t]+([^\r\n]+)$/gm)];
  if (jestMatches.length > 0) {
    const line = jestMatches[jestMatches.length - 1]![1]!;
    const passed = Number(line.match(/(\d+)\s+passed\b/)?.[1] ?? "0");
    const failed = Number(line.match(/(\d+)\s+failed\b/)?.[1] ?? "0");
    const skipped = Number(line.match(/(\d+)\s+skipped\b/)?.[1] ?? "0");
    const totalMatch = line.match(/(\d+)\s+total\b/);
    const collected = totalMatch ? Number(totalMatch[1]) : passed + failed + skipped;
    return { collected, passed, skipped, failed };
  }

  const nodeTestsMatches = [...clean.matchAll(/^[ \t]*[ℹ#][ \t]*tests[ \t]+(\d+)\b/gm)];
  if (nodeTestsMatches.length > 0) {
    const lastIdx = nodeTestsMatches[nodeTestsMatches.length - 1]!.index ?? 0;
    const tail = clean.slice(lastIdx);
    const collected = Number(nodeTestsMatches[nodeTestsMatches.length - 1]![1]!);
    const passed = Number(tail.match(/^[ \t]*[ℹ#][ \t]*pass[ \t]+(\d+)\b/m)?.[1] ?? "0");
    const failed = Number(tail.match(/^[ \t]*[ℹ#][ \t]*fail[ \t]+(\d+)\b/m)?.[1] ?? "0");
    const skipped = Number(tail.match(/^[ \t]*[ℹ#][ \t]*skipped[ \t]+(\d+)\b/m)?.[1] ?? "0");
    return { collected, passed, skipped, failed };
  }

  if (/No test files found|no tests found/i.test(clean)) {
    return { collected: 0, passed: 0, skipped: 0, failed: 0 };
  }

  return undefined;
}

function checkV7RunOutcome(label: string, run: V7HostCheckRun): string | undefined {
  if (run.timedOut) return `check "${label}" timed out.`;
  if (run.exitCode !== 0) return `check "${label}" exited with code ${run.exitCode}.`;
  if (!run.testStats) return undefined;
  if (run.testStats.failed > 0) {
    return `check "${label}" reported ${run.testStats.failed} failed test(s).`;
  }
  if (run.testStats.collected === 0) {
    return `check "${label}" collected 0 tests.`;
  }
  if (run.testStats.passed === 0 && run.testStats.skipped > 0) {
    return `check "${label}" skipped all ${run.testStats.skipped} test(s) with 0 passed.`;
  }
  return undefined;
}

export async function runV7PreflightOnDisk(
  input: {
    readonly projectPath: string;
    readonly baseRef?: string;
  },
  signal?: AbortSignal,
): Promise<V7PreflightResult> {
  const cp = getV7BuiltinModule<V7ChildProcessLike>("node:child_process");
  const fs = getV7BuiltinModule<V7FsLike>("node:fs");
  const pathMod = getV7BuiltinModule<V7PathLike>("node:path");
  if (!cp || !fs) {
    return {
      ok: false,
      code: "HOST_RUNTIME_UNAVAILABLE",
      reason: "Host process builtins unavailable for preflight.",
    };
  }
  const trimmed = input.projectPath.trim();
  if (trimmed === "" || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    return {
      ok: false,
      code: "PROJECT_DIR_MISSING",
      reason: `Project directory does not exist: ${trimmed || "(empty)"}`,
    };
  }
  const gitEnv = { ...globalThis.process?.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  const inside = await runV7Process(
    cp,
    pathMod,
    "git",
    ["rev-parse", "--is-inside-work-tree"],
    { cwd: trimmed, timeout: 15_000, maxBuffer: 512 * 1024, env: gitEnv },
    signal,
  );
  if (inside.error || inside.status !== 0 || inside.stdout.trim() !== "true") {
    return {
      ok: false,
      code: "NOT_A_GIT_REPOSITORY",
      reason: `Target project is not a Git repository: ${trimmed}`,
    };
  }
  const refToCheck =
    input.baseRef && input.baseRef.trim() !== ""
      ? `${input.baseRef.trim()}^{commit}`
      : "HEAD^{commit}";
  const rev = await runV7Process(
    cp,
    pathMod,
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", refToCheck],
    { cwd: trimmed, timeout: 15_000, maxBuffer: 512 * 1024, env: gitEnv },
    signal,
  );
  const baseCommitSha = rev.stdout.trim().toLowerCase();
  if (rev.error || rev.status !== 0 || !V7_SHA_RE.test(baseCommitSha)) {
    return {
      ok: false,
      code: "NO_VALID_BASELINE_COMMIT",
      reason: `No valid baseline commit found for ${input.baseRef || "HEAD"} in ${trimmed}.`,
    };
  }
  const worktrees = await runV7Process(
    cp,
    pathMod,
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd: trimmed, timeout: 15_000, maxBuffer: 1024 * 1024, env: gitEnv },
    signal,
  );
  if (worktrees.error || worktrees.status !== 0) {
    return {
      ok: false,
      code: "WORKTREE_UNAVAILABLE",
      reason: `Git worktree isolation is unavailable in ${trimmed}.`,
    };
  }
  const branchRes = await runV7Process(
    cp,
    pathMod,
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { cwd: trimmed, timeout: 15_000, maxBuffer: 256 * 1024, env: gitEnv },
    signal,
  );
  const rawBranch = branchRes.stdout.trim();
  return {
    ok: true,
    projectRoot: trimmed,
    branch: rawBranch === "HEAD" ? "" : rawBranch,
    baseCommitSha,
  };
}

export async function readV7GitSnapshotOnDisk(
  worktreePath: string,
  baseCommitSha?: string,
  signal?: AbortSignal,
): Promise<V7GitDiffSummary> {
  const requestedBase = (baseCommitSha ?? "").trim().toLowerCase();
  const emptySummary: V7GitDiffSummary = {
    baseCommitSha: requestedBase,
    headSha: "",
    branch: "",
    clean: false,
    changedFiles: [],
    deletedTestFiles: [],
    modifiedTestConfigFiles: [],
    diffStat: "",
  };
  const cp = getV7BuiltinModule<V7ChildProcessLike>("node:child_process");
  const fs = getV7BuiltinModule<V7FsLike>("node:fs");
  const pathMod = getV7BuiltinModule<V7PathLike>("node:path");
  if (!cp || !fs || !worktreePath || !fs.existsSync(worktreePath)) {
    return emptySummary;
  }
  const gitEnv = { ...globalThis.process?.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  const statusRes = await runV7Process(
    cp,
    pathMod,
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
    { cwd: worktreePath, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, env: gitEnv },
    signal,
  );
  if (statusRes.error || statusRes.status !== 0) {
    return emptySummary;
  }
  const lines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  const oidLine = lines.find((line) => line.startsWith("# branch.oid "));
  const headLine = lines.find((line) => line.startsWith("# branch.head "));
  const headSha = oidLine?.slice("# branch.oid ".length).trim().toLowerCase() ?? "";
  if (!V7_SHA_RE.test(headSha)) {
    return emptySummary;
  }
  const rawHead = headLine?.slice("# branch.head ".length).trim() ?? "";
  const branch = rawHead === "(detached)" ? "" : rawHead;
  const clean = lines.every((line) => line.startsWith("# "));
  const effectiveBase = requestedBase !== "" ? requestedBase : headSha;

  const changedSet = new Set<string>();
  const deletedTestsSet = new Set<string>();
  const modifiedConfigsSet = new Set<string>();
  let diffStat = "";

  if (V7_SHA_RE.test(effectiveBase) && effectiveBase !== headSha) {
    const nameStatusRes = await runV7Process(
      cp,
      pathMod,
      "git",
      ["diff", "--name-status", "--find-renames", `${effectiveBase}..${headSha}`],
      { cwd: worktreePath, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env: gitEnv },
      signal,
    );
    if (!nameStatusRes.error && nameStatusRes.status === 0) {
      for (const rawLine of nameStatusRes.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line === "") continue;
        const fields = line.split("\t");
        const code = fields[0] ?? "";
        if (code.startsWith("R") && fields.length >= 3) {
          const oldPath = normalizeV7RepoPath(fields[1]!);
          const newPath = normalizeV7RepoPath(fields[2]!);
          changedSet.add(oldPath);
          changedSet.add(newPath);
          if (isV7TestFilePath(oldPath) && !isV7TestFilePath(newPath)) {
            deletedTestsSet.add(oldPath);
          }
          if (isV7TestConfigFilePath(oldPath)) modifiedConfigsSet.add(oldPath);
          if (isV7TestConfigFilePath(newPath)) modifiedConfigsSet.add(newPath);
        } else if (code.startsWith("C") && fields.length >= 3) {
          const newPath = normalizeV7RepoPath(fields[2]!);
          changedSet.add(newPath);
          if (isV7TestConfigFilePath(newPath)) modifiedConfigsSet.add(newPath);
        } else if (fields.length >= 2) {
          const filePath = normalizeV7RepoPath(fields[1]!);
          changedSet.add(filePath);
          if (code === "D" && isV7TestFilePath(filePath)) {
            deletedTestsSet.add(filePath);
          }
          if (isV7TestConfigFilePath(filePath)) {
            modifiedConfigsSet.add(filePath);
          }
        }
      }
    }

    const statRes = await runV7Process(
      cp,
      pathMod,
      "git",
      ["diff", "--stat=120,80", `${effectiveBase}..${headSha}`],
      { cwd: worktreePath, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, env: gitEnv },
      signal,
    );
    if (!statRes.error && statRes.status === 0) {
      diffStat = statRes.stdout.trim();
    }
  }

  return {
    baseCommitSha: effectiveBase,
    headSha,
    branch,
    clean,
    changedFiles: [...changedSet].sort(),
    deletedTestFiles: [...deletedTestsSet].sort(),
    modifiedTestConfigFiles: [...modifiedConfigsSet].sort(),
    diffStat,
  };
}

export async function discoverV7BaselineChecksOnDisk(
  worktreePath: string,
): Promise<readonly V7BaselineCheck[]> {
  const fs = getV7BuiltinModule<V7FsLike>("node:fs");
  const pathMod = getV7BuiltinModule<V7PathLike>("node:path");
  if (!fs || !pathMod || !worktreePath) return [];
  const manifestPath = pathMod.join(worktreePath, "package.json");
  if (!fs.existsSync(manifestPath)) return [];

  let pkg: {
    packageManager?: unknown;
    scripts?: Record<string, unknown>;
  };
  try {
    pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as typeof pkg;
  } catch {
    return [];
  }

  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : undefined;
  if (!scripts) return [];

  const usesPnpm =
    fs.existsSync(pathMod.join(worktreePath, "pnpm-lock.yaml")) ||
    (typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("pnpm@"));
  const pm = usesPnpm ? "pnpm" : "npm";
  const checks: V7BaselineCheck[] = [];

  const typecheckScript =
    typeof scripts.typecheck === "string" && scripts.typecheck.trim() !== ""
      ? "typecheck"
      : typeof scripts["type-check"] === "string" && scripts["type-check"].trim() !== ""
        ? "type-check"
        : undefined;
  if (typecheckScript) {
    const typecheckLabel = "Typecheck";
    checks.push({
      id: typecheckScript,
      label: typecheckLabel,
      command: `${pm} run ${typecheckScript}`,
      timeoutMs: 120_000,
    });
  }

  if (typeof scripts.lint === "string" && scripts.lint.trim() !== "") {
    const lintLabel = "Lint";
    checks.push({
      id: "lint",
      label: lintLabel,
      command: `${pm} run lint`,
      timeoutMs: 120_000,
    });
  }

  if (typeof scripts.test === "string") {
    const testBody = scripts.test.trim();
    if (testBody !== "" && !/no test specified/i.test(testBody)) {
      const testLabel = "Tests";
      checks.push({
        id: "test",
        label: testLabel,
        command: pm === "npm" ? "npm test" : `${pm} test`,
        timeoutMs: 180_000,
      });
    }
  }

  return checks;
}

export async function runV7HostVerificationOnDisk(
  input: {
    readonly worktreePath: string;
    readonly baseCommitSha: string;
    readonly expectedSha: string;
    readonly checks: readonly V7BaselineCheck[];
  },
  signal?: AbortSignal,
): Promise<V7HostVerifyResult> {
  const cp = getV7BuiltinModule<V7ChildProcessLike>("node:child_process");
  const fs = getV7BuiltinModule<V7FsLike>("node:fs");
  const pathMod = getV7BuiltinModule<V7PathLike>("node:path");
  const snapshot = await readV7GitSnapshotOnDisk(input.worktreePath, input.baseCommitSha, signal);
  const warnings: string[] = [];

  if (!cp || !fs || !pathMod) {
    return { ok: false, reason: "Host process runner unavailable.", snapshot, runs: [], warnings };
  }
  if (!V7_SHA_RE.test(snapshot.headSha)) {
    return {
      ok: false,
      reason: "Failed to read worktree HEAD commit SHA.",
      snapshot,
      runs: [],
      warnings,
    };
  }
  if (!snapshot.clean) {
    return {
      ok: false,
      reason: `Worktree ${input.worktreePath} has uncommitted changes; commit cleanly before verification.`,
      snapshot,
      runs: [],
      warnings,
    };
  }
  const expectedSha = input.expectedSha.trim().toLowerCase();
  if (!V7_SHA_RE.test(expectedSha) || snapshot.headSha !== expectedSha) {
    return {
      ok: false,
      reason: `Disk HEAD ${snapshot.headSha.slice(0, 8)} does not match expected SHA ${expectedSha.slice(0, 8) || "(invalid)"}.`,
      snapshot,
      runs: [],
      warnings,
    };
  }
  if (snapshot.deletedTestFiles.length > 0) {
    warnings.push(
      `Deleted test files vs ${snapshot.baseCommitSha.slice(0, 8)}: ${snapshot.deletedTestFiles.join(", ")}`,
    );
  }
  if (snapshot.modifiedTestConfigFiles.length > 0) {
    warnings.push(
      `Modified test/build config files vs ${snapshot.baseCommitSha.slice(0, 8)}: ${snapshot.modifiedTestConfigFiles.join(", ")}`,
    );
  }
  if (input.checks.length === 0) {
    return { ok: false, reason: "No baseline checks provided.", snapshot, runs: [], warnings };
  }

  const root = fs.realpathSync(input.worktreePath);
  const prepared: Array<{
    readonly check: V7BaselineCheck;
    readonly cwd: string;
    readonly executable: string;
    readonly args: readonly string[];
  }> = [];

  for (const check of input.checks) {
    const allowed = parseAllowedV7Command(check.command);
    if (!allowed.ok) {
      return { ok: false, reason: allowed.reason, snapshot, runs: [], warnings };
    }
    const rel = (check.cwdRelative ?? ".").trim() || ".";
    if (pathMod.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
      return {
        ok: false,
        reason: `Invalid cwdRelative "${rel}" for check "${check.id}".`,
        snapshot,
        runs: [],
        warnings,
      };
    }
    let cwd: string;
    try {
      cwd = fs.realpathSync(pathMod.resolve(root, rel));
      if (!isV7PathInsideRoot(pathMod, root, cwd) || !fs.statSync(cwd).isDirectory()) {
        return {
          ok: false,
          reason: `Check directory escapes worktree or is not a directory: ${rel}`,
          snapshot,
          runs: [],
          warnings,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `Missing or inaccessible check directory: ${rel}`,
        snapshot,
        runs: [],
        warnings,
      };
    }
    prepared.push({
      check,
      cwd,
      executable: resolveV7Executable(fs, pathMod, root, cwd, allowed.parsed),
      args: allowed.parsed.args,
    });
  }

  const runs: V7HostCheckRun[] = [];
  let failureReason: string | undefined;
  const runEnv = { ...globalThis.process?.env, CI: "1", GIT_TERMINAL_PROMPT: "0" };

  for (const item of prepared) {
    const proc = await runV7Process(
      cp,
      pathMod,
      item.executable,
      item.args,
      { cwd: item.cwd, timeout: item.check.timeoutMs, maxBuffer: 8 * 1024 * 1024, env: runEnv },
      signal,
    );
    const timedOut = proc.timedOut;
    const exitCode = timedOut ? 124 : proc.error ? 127 : (proc.status ?? 1);
    const combined = `${proc.stdout}\n${proc.stderr}${proc.error ? `\n${proc.error.message}` : ""}`;
    const testStats = parseV7TestStats(combined);
    const run: V7HostCheckRun = {
      checkId: item.check.id,
      label: item.check.label,
      command: item.check.command,
      exitCode,
      timedOut,
      stdoutDigest: digestV7Output(combined),
      summary: summarizeV7CommandOutput(
        proc.stdout,
        proc.stderr || (proc.error?.message ?? ""),
        exitCode,
        timedOut,
      ),
      ...(testStats !== undefined ? { testStats } : {}),
    };
    runs.push(run);

    const runFailure = checkV7RunOutcome(item.check.label, run);
    if (runFailure !== undefined && failureReason === undefined) {
      failureReason = runFailure;
    } else if (testStats !== undefined && testStats.skipped > 0 && runFailure === undefined) {
      warnings.push(
        `Check "${item.check.label}" skipped ${testStats.skipped} test(s) (${testStats.passed} passed); auditor should verify no required tests were skipped.`,
      );
    }
  }

  const finalSnapshot = await readV7GitSnapshotOnDisk(root, input.baseCommitSha, signal);
  if (
    !finalSnapshot.clean ||
    finalSnapshot.headSha !== snapshot.headSha ||
    finalSnapshot.branch !== snapshot.branch
  ) {
    return {
      ok: false,
      reason: "Git snapshot changed during host verification.",
      snapshot: finalSnapshot,
      runs,
      warnings,
    };
  }

  return {
    ok: failureReason === undefined,
    ...(failureReason !== undefined ? { reason: failureReason } : {}),
    snapshot,
    runs,
    warnings,
  };
}

function formatV7StatsInline(stats: V7HostCheckRun["testStats"]): string {
  if (!stats) return "";
  return ` [tests: collected=${stats.collected}, passed=${stats.passed}, skipped=${stats.skipped}, failed=${stats.failed}]`;
}

function compressV7DiffStat(diffStat: string, maxChars: number): string {
  const trimmed = diffStat.trim();
  if (trimmed === "") return "(no diff)";
  if (trimmed.length <= maxChars) return trimmed;
  const lines = trimmed.split(/\r?\n/);
  const summaryLine = lines[lines.length - 1] ?? "";
  if (summaryLine.length >= maxChars) return clipV7Text(summaryLine, maxChars);
  const reserve = summaryLine.length + 12;
  const headBudget = maxChars - reserve;
  if (headBudget <= 0) return summaryLine;
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]!;
    if (used + line.length + 1 > headBudget) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = lines.length - 1 - kept.length;
  if (omitted > 0) kept.push(`...(${omitted} more)`);
  kept.push(summaryLine);
  return kept.join("\n");
}

export function formatV7CompactHostSummary(result: V7HostVerifyResult): string {
  const headShort = result.snapshot.headSha ? result.snapshot.headSha.slice(0, 8) : "(none)";
  const baseShort = result.snapshot.baseCommitSha
    ? result.snapshot.baseCommitSha.slice(0, 8)
    : "(none)";

  const headerLines = [
    `HostVerify: ${result.ok ? "PASS" : "FAIL"} | head=${headShort} | base=${baseShort} | clean=${result.snapshot.clean}`,
  ];
  if (result.reason) {
    headerLines.push(`Reason: ${clipV7Text(result.reason, 220)}`);
  }

  const checkCoreLines = result.runs.map(
    (run) =>
      `- ${run.checkId}: exit=${run.exitCode}${run.timedOut ? " TIMEOUT" : ""}${formatV7StatsInline(run.testStats)}`,
  );
  const warningLines =
    result.warnings.length > 0
      ? [
          `Warnings (${result.warnings.length}):`,
          ...result.warnings.map((warning) => `- ${clipV7Text(warning, 240)}`),
        ]
      : [];

  const metaLines: string[] = [];
  if (result.snapshot.deletedTestFiles.length > 0) {
    metaLines.push(`DeletedTests: ${result.snapshot.deletedTestFiles.join(", ")}`);
  }
  if (result.snapshot.modifiedTestConfigFiles.length > 0) {
    metaLines.push(`ModifiedConfigs: ${result.snapshot.modifiedTestConfigFiles.join(", ")}`);
  }

  const diffStatCore = compressV7DiffStat(result.snapshot.diffStat, V7_MAX_DIFF_STAT_CHARS);
  const baseParts = [
    ...headerLines,
    `Checks (${result.runs.length}):`,
    ...checkCoreLines,
    ...warningLines,
    ...metaLines,
    `DiffStat:\n${diffStatCore}`,
  ];
  let baseText = baseParts.join("\n");

  if (baseText.length > V7_MAX_SUMMARY_CHARS) {
    const shorterWarnings =
      result.warnings.length > 0
        ? [
            `Warnings (${result.warnings.length}):`,
            ...result.warnings.map((warning) => `- ${clipV7Text(warning, 100)}`),
          ]
        : [];
    const tightStat = compressV7DiffStat(result.snapshot.diffStat, 240);
    baseText = [
      ...headerLines,
      `Checks (${result.runs.length}):`,
      ...checkCoreLines,
      ...shorterWarnings,
      ...metaLines.map((line) => clipV7Text(line, 180)),
      `DiffStat:\n${tightStat}`,
    ].join("\n");
    return clipV7Text(baseText, V7_MAX_SUMMARY_CHARS);
  }

  const remaining = V7_MAX_SUMMARY_CHARS - baseText.length;
  if (remaining > 80 && result.runs.length > 0) {
    const perRun = Math.min(180, Math.floor((remaining - 40) / result.runs.length));
    if (perRun >= 24) {
      const enrichedChecks = result.runs.map((run, idx) => {
        const core = checkCoreLines[idx]!;
        const detail = run.summary ? ` | ${clipV7Text(run.summary, perRun - 3)}` : "";
        return `${core}${detail}`;
      });
      const candidate = [
        ...headerLines,
        `Checks (${result.runs.length}):`,
        ...enrichedChecks,
        ...warningLines,
        ...metaLines,
        `DiffStat:\n${diffStatCore}`,
      ].join("\n");
      if (candidate.length <= V7_MAX_SUMMARY_CHARS) {
        baseText = candidate;
      }
    }
  }

  return clipV7Text(baseText, V7_MAX_SUMMARY_CHARS);
}
