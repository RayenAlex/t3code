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

export interface V7GitDeltaSummary {
  readonly fromSha: string;
  readonly toSha: string;
  readonly isAncestor: boolean;
  readonly changedFiles: readonly string[];
  readonly deletedTestFiles: readonly string[];
  readonly modifiedTestConfigFiles: readonly string[];
  readonly diffStat: string;
  readonly diffReadOk?: boolean;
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
  readonly todo: number;
  readonly zeroTestWorkspaces?: number;
}

interface V7ParsedCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly head: "npm" | "pnpm" | "vp" | "node" | "git";
}

const V7_SHA_RE = /^[0-9a-f]{40,64}$/i;
const V7_ANSI_RE = /\u001b\[[0-9;]*m/g;
const V7_ANY_ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const V7_MAX_SUMMARY_CHARS = 4500;
const V7_MAX_DIFF_STAT_CHARS = 1200;
const V7_AGENT_INTEGRITY_BUDGET_CHARS = 1600;
const V7_AGENT_DIAGNOSTIC_MAX_CHARS = 600;
const V7_AGENT_DIAGNOSTIC_HEADER_MAX_CHARS = 160;
const V7_AGENT_DIAGNOSTIC_LINE_MAX_CHARS = 200;
const V7_AGENT_DIAGNOSTIC_CONTEXT_LINES = 3;
const V7_AGENT_DIAGNOSTIC_LOCATION_LOOKAHEAD = 12;
const V7_PLAIN_VITEST_SUMMARY_RE = /^[ \t]*Tests[ \t]+([^\r\n]+)$/;
const V7_PREFIXED_VITEST_SUMMARY_RE = /^[ \t]*([^\r\n]{1,80}[:|])[ \t]+Tests[ \t]+([^\r\n]*)$/;
const V7_TEST_TITLE_MARK_RE = /[✓✗✖×❯>]|FAIL/;
const V7_VITEST_COUNTS_RE =
  /^\d+\s+(?:passed|failed|skipped|todo)(?:\s*\|\s*\d+\s+(?:passed|failed|skipped|todo))*(?:\s*\(\d+\))?$/;
const V7_PLAIN_NO_TEST_FILES_RE = /^[ \t]*(?:No test files found|no tests found)(?:[.,!:\s].*)?$/i;
const V7_PREFIXED_NO_TEST_FILES_RE =
  /^[ \t]*([^\r\n]{1,80}[:|])[ \t]+(?:No test files found|no tests found)(?:[.,!:\s].*)?$/i;
const V7_SPECIFIC_ERROR_LINE_RE =
  /(?:\berror\s+TS\d{4,}\b|\bFAIL\b|\bCannot find module\b|\bUnexpected token\b|\bTransform failed\b|\bFailed to resolve import\b)/;
const V7_ERROR_CLASS_LINE_RE = /\b[A-Za-z]*Error\b|\bnot ok\b/;
const V7_GENERIC_ERROR_LINE_RE = /\berror\s*:|\bELIFECYCLE\b|^[✖×]/i;
const V7_LOCATION_LINE_RE = /[\w@./\\-]+\.[A-Za-z0-9]+(?:\(\d+(?:,\d+)?\)|:\d+(?::\d+)?)(?![\w.])/;
const V7_NOISE_LINE_RE = /^(?:[\s⎯─━=\-*_#|]*|at\s.*)$/;
const V7_VENDOR_FRAME_RE = /node:internal|node_modules[\\/]/;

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

function parseV7Count(rawStats: string, kind: "passed" | "failed" | "skipped" | "todo"): number {
  return Number(rawStats.match(new RegExp(`(\\d+)\\s+${kind}\\b`))?.[1] ?? "0");
}

function parseV7RunnerCounts(rawStats: string, total: string | undefined): V7TestStats | undefined {
  const passed = parseV7Count(rawStats, "passed");
  const failed = parseV7Count(rawStats, "failed");
  const skipped = parseV7Count(rawStats, "skipped");
  const todo = parseV7Count(rawStats, "todo");
  const counted = passed + failed + skipped + todo;
  if (total !== undefined && Number(total) !== counted) return undefined;
  return {
    collected: total === undefined ? counted : Number(total),
    passed,
    skipped,
    failed,
    todo,
  };
}

function parseV7VitestCounts(rawStats: string): V7TestStats | undefined {
  if (!V7_VITEST_COUNTS_RE.test(rawStats)) return undefined;
  return parseV7RunnerCounts(rawStats, rawStats.match(/\((\d+)\)\s*$/)?.[1]);
}

function parseV7JestCounts(rawStats: string): V7TestStats | undefined {
  if (!/\d+\s+(?:passed|failed|skipped|todo)\b/.test(rawStats)) return undefined;
  return parseV7RunnerCounts(rawStats, rawStats.match(/(\d+)\s+total\b/)?.[1]);
}

function addV7TestStats(total: V7TestStats, next: V7TestStats): V7TestStats {
  const zeroTestWorkspaces = (total.zeroTestWorkspaces ?? 0) + (next.zeroTestWorkspaces ?? 0);
  return {
    collected: total.collected + next.collected,
    passed: total.passed + next.passed,
    skipped: total.skipped + next.skipped,
    failed: total.failed + next.failed,
    todo: total.todo + next.todo,
    ...(zeroTestWorkspaces > 0 ? { zeroTestWorkspaces } : {}),
  };
}

function collectV7VitestSummaries(
  clean: string,
): { readonly stats: V7TestStats; readonly zeroWorkspaceKeys: ReadonlySet<string> } | undefined {
  const prefixedByWorkspace = new Map<string, V7TestStats>();
  let plain: V7TestStats | undefined;
  for (const line of clean.split(/\r?\n/)) {
    const prefixed = V7_PREFIXED_VITEST_SUMMARY_RE.exec(line);
    if (prefixed !== null) {
      const prefix = prefixed[1]!.trim();
      const stats = V7_TEST_TITLE_MARK_RE.test(prefix)
        ? undefined
        : parseV7VitestCounts(prefixed[2]!.trim());
      if (stats) prefixedByWorkspace.set(prefix, stats);
      continue;
    }
    const plainMatch = V7_PLAIN_VITEST_SUMMARY_RE.exec(line);
    if (plainMatch === null) continue;
    const stats = parseV7VitestCounts(plainMatch[1]!.trim());
    if (stats) plain = stats;
  }
  if (prefixedByWorkspace.size > 0) {
    const zeroWorkspaceKeys = new Set<string>();
    for (const [prefix, stats] of prefixedByWorkspace) {
      if (stats.collected === 0) zeroWorkspaceKeys.add(prefix);
    }
    return {
      stats: [...prefixedByWorkspace.values()].reduce(addV7TestStats),
      zeroWorkspaceKeys,
    };
  }
  return plain ? { stats: plain, zeroWorkspaceKeys: new Set<string>() } : undefined;
}

function collectV7ZeroTestWorkspaceKeys(clean: string): Set<string> {
  const keys = new Set<string>();
  for (const line of clean.split(/\r?\n/)) {
    const prefixed = V7_PREFIXED_NO_TEST_FILES_RE.exec(line);
    if (prefixed !== null) {
      const prefix = prefixed[1]!.trim();
      if (!V7_TEST_TITLE_MARK_RE.test(prefix)) keys.add(prefix);
      continue;
    }
    if (V7_PLAIN_NO_TEST_FILES_RE.test(line)) {
      keys.add("");
    }
  }
  return keys;
}

export function parseV7TestStats(rawOutput: string): V7TestStats | undefined {
  const clean = rawOutput.replace(V7_ANSI_RE, "");
  const zeroKeys = collectV7ZeroTestWorkspaceKeys(clean);
  const withZero = (stats: V7TestStats, extraZeroKeys?: ReadonlySet<string>): V7TestStats => {
    const merged = new Set(zeroKeys);
    if (extraZeroKeys) {
      for (const key of extraZeroKeys) merged.add(key);
    }
    return merged.size > 0 ? { ...stats, zeroTestWorkspaces: merged.size } : stats;
  };

  const vitestResult = collectV7VitestSummaries(clean);
  if (vitestResult) return withZero(vitestResult.stats, vitestResult.zeroWorkspaceKeys);

  let jestStats: V7TestStats | undefined;
  for (const jestMatch of clean.matchAll(/^[ \t]*Tests:[ \t]+([^\r\n]+)$/gm)) {
    jestStats = parseV7JestCounts(jestMatch[1]!.trim()) ?? jestStats;
  }
  if (jestStats) return withZero(jestStats);

  const nodeTestsMatches = [...clean.matchAll(/^[ \t]*[ℹ#][ \t]*tests[ \t]+(\d+)\b/gm)];
  if (nodeTestsMatches.length > 0) {
    const lastIdx = nodeTestsMatches[nodeTestsMatches.length - 1]!.index ?? 0;
    const tail = clean.slice(lastIdx);
    const collected = Number(nodeTestsMatches[nodeTestsMatches.length - 1]![1]!);
    const passed = Number(tail.match(/^[ \t]*[ℹ#][ \t]*pass[ \t]+(\d+)\b/m)?.[1] ?? "0");
    const failed = Number(tail.match(/^[ \t]*[ℹ#][ \t]*fail[ \t]+(\d+)\b/m)?.[1] ?? "0");
    const skipped = Number(tail.match(/^[ \t]*[ℹ#][ \t]*skipped[ \t]+(\d+)\b/m)?.[1] ?? "0");
    return withZero({ collected, passed, skipped, failed, todo: 0 });
  }

  if (zeroKeys.size > 0) {
    return {
      collected: 0,
      passed: 0,
      skipped: 0,
      failed: 0,
      todo: 0,
      zeroTestWorkspaces: zeroKeys.size,
    };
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
  if ((run.testStats.zeroTestWorkspaces ?? 0) > 0) {
    return `check "${label}" reported no test files found in ${run.testStats.zeroTestWorkspaces} workspace run(s); every workspace must run tests.`;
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

interface V7RangeDiff {
  readonly ok: boolean;
  readonly changedFiles: readonly string[];
  readonly deletedTestFiles: readonly string[];
  readonly modifiedTestConfigFiles: readonly string[];
  readonly diffStat: string;
}

const V7_EMPTY_RANGE_DIFF: V7RangeDiff = {
  ok: true,
  changedFiles: [],
  deletedTestFiles: [],
  modifiedTestConfigFiles: [],
  diffStat: "",
};

const V7_UNREADABLE_RANGE_DIFF: V7RangeDiff = { ...V7_EMPTY_RANGE_DIFF, ok: false };

function parseV7NameStatus(stdout: string): Omit<V7RangeDiff, "ok" | "diffStat"> {
  const changedSet = new Set<string>();
  const deletedTestsSet = new Set<string>();
  const modifiedConfigsSet = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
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
  return {
    changedFiles: [...changedSet].sort(),
    deletedTestFiles: [...deletedTestsSet].sort(),
    modifiedTestConfigFiles: [...modifiedConfigsSet].sort(),
  };
}

function v7GitEnv(): Record<string, string | undefined> {
  return { ...globalThis.process?.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

async function readV7RangeDiff(
  cp: V7ChildProcessLike,
  pathMod: V7PathLike | undefined,
  cwd: string,
  range: string,
  signal?: AbortSignal,
): Promise<V7RangeDiff> {
  const env = v7GitEnv();
  const nameStatusRes = await runV7Process(
    cp,
    pathMod,
    "git",
    ["diff", "--name-status", "--find-renames", range],
    { cwd, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env },
    signal,
  );
  const statRes = await runV7Process(
    cp,
    pathMod,
    "git",
    ["diff", "--stat=120,80", range],
    { cwd, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, env },
    signal,
  );
  const nameStatusUsable = !nameStatusRes.error && nameStatusRes.status === 0;
  return {
    ok: nameStatusUsable,
    ...(nameStatusUsable
      ? parseV7NameStatus(nameStatusRes.stdout)
      : {
          changedFiles: [],
          deletedTestFiles: [],
          modifiedTestConfigFiles: [],
        }),
    diffStat: statRes.error || statRes.status !== 0 ? "" : statRes.stdout.trim(),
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
  const rangeDiff =
    effectiveBase === headSha
      ? V7_EMPTY_RANGE_DIFF
      : V7_SHA_RE.test(effectiveBase)
        ? await readV7RangeDiff(cp, pathMod, worktreePath, `${effectiveBase}..${headSha}`, signal)
        : V7_UNREADABLE_RANGE_DIFF;

  return {
    baseCommitSha: effectiveBase,
    headSha,
    branch,
    clean,
    changedFiles: rangeDiff.changedFiles,
    deletedTestFiles: rangeDiff.deletedTestFiles,
    modifiedTestConfigFiles: rangeDiff.modifiedTestConfigFiles,
    diffStat: rangeDiff.diffStat,
    ...(rangeDiff.ok ? {} : { diffReadOk: false }),
  };
}

export async function readV7GitDeltaOnDisk(
  worktreePath: string,
  fromSha: string,
  toSha: string,
  signal?: AbortSignal,
): Promise<V7GitDeltaSummary> {
  const from = (fromSha ?? "").trim().toLowerCase();
  const to = (toSha ?? "").trim().toLowerCase();
  const notAncestor: V7GitDeltaSummary = {
    fromSha: from,
    toSha: to,
    isAncestor: false,
    changedFiles: [],
    deletedTestFiles: [],
    modifiedTestConfigFiles: [],
    diffStat: "",
  };
  const cp = getV7BuiltinModule<V7ChildProcessLike>("node:child_process");
  const fs = getV7BuiltinModule<V7FsLike>("node:fs");
  const pathMod = getV7BuiltinModule<V7PathLike>("node:path");
  if (!cp || !fs || !pathMod || !worktreePath || !fs.existsSync(worktreePath)) {
    return notAncestor;
  }
  if (!V7_SHA_RE.test(from) || !V7_SHA_RE.test(to) || from === to) return notAncestor;
  const ancestor = await runV7Process(
    cp,
    pathMod,
    "git",
    ["merge-base", "--is-ancestor", from, to],
    { cwd: worktreePath, timeout: 30_000, maxBuffer: 256 * 1024, env: v7GitEnv() },
    signal,
  );
  if (ancestor.error || ancestor.status !== 0) return notAncestor;
  const { ok, ...diff } = await readV7RangeDiff(
    cp,
    pathMod,
    worktreePath,
    `${from}..${to}`,
    signal,
  );
  return ok ? { ...notAncestor, isAncestor: true, ...diff } : { ...notAncestor, diffReadOk: false };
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
  if (snapshot.diffReadOk === false) {
    warnings.push(
      `Baseline diff vs ${snapshot.baseCommitSha.slice(0, 8)} could not be read; deleted test files and modified test/build config files may be missing from this report.`,
    );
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
    const failureDiagnostic =
      exitCode !== 0 || timedOut
        ? extractV7FailureDiagnostic({
            command: item.check.command,
            cwdRelative: item.check.cwdRelative ?? ".",
            exitCode,
            timedOut,
            stdout: proc.stdout,
            stderr: proc.stderr,
            ...(proc.error ? { spawnError: proc.error.message } : {}),
          })
        : undefined;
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
      ...(failureDiagnostic !== undefined ? { failureDiagnostic } : {}),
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
  return ` [tests: collected=${stats.collected}, passed=${stats.passed}, skipped=${stats.skipped}, failed=${stats.failed}${
    stats.todo > 0 ? `, todo=${stats.todo}` : ""
  }${(stats.zeroTestWorkspaces ?? 0) > 0 ? `, zeroTestWorkspaces=${stats.zeroTestWorkspaces}` : ""}]`;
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

interface V7DiagnosticLine {
  readonly text: string;
  readonly mustKeep: boolean;
}

function isV7DiagnosticSignalLine(line: string): boolean {
  return line !== "" && (!V7_NOISE_LINE_RE.test(line) || V7_LOCATION_LINE_RE.test(line));
}

function splitV7DiagnosticLines(output: string): string[] {
  return output
    .replace(V7_ANY_ANSI_RE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(isV7DiagnosticSignalLine);
}

function clipV7DiagnosticLine(line: string): string {
  return clipV7Text(line, V7_AGENT_DIAGNOSTIC_LINE_MAX_CHARS);
}

function findV7KeyErrorExcerpt(
  lines: readonly string[],
  pattern: RegExp,
): readonly V7DiagnosticLine[] | undefined {
  const index = lines.findIndex((line) => pattern.test(line));
  if (index === -1) return undefined;
  const excerpt: V7DiagnosticLine[] = lines
    .slice(index, index + 1 + V7_AGENT_DIAGNOSTIC_CONTEXT_LINES)
    .map((text, offset) => ({ text, mustKeep: offset === 0 }));
  const window = lines.slice(index + 1, index + 1 + V7_AGENT_DIAGNOSTIC_LOCATION_LOOKAHEAD);
  const locations = window.filter((line) => V7_LOCATION_LINE_RE.test(line));
  const location = locations.find((line) => !V7_VENDOR_FRAME_RE.test(line)) ?? locations[0];
  if (location === undefined) return excerpt;
  const inExcerpt = excerpt.findIndex((line) => line.text === location);
  if (inExcerpt === -1) return [...excerpt, { text: location, mustKeep: true }];
  return excerpt.map((line, offset) => (offset === inExcerpt ? { ...line, mustKeep: true } : line));
}

function findV7FailureExcerpt(
  stdoutLines: readonly string[],
  stderrLines: readonly string[],
): readonly V7DiagnosticLine[] {
  for (const pattern of [
    V7_SPECIFIC_ERROR_LINE_RE,
    V7_ERROR_CLASS_LINE_RE,
    V7_GENERIC_ERROR_LINE_RE,
  ]) {
    const excerpt =
      findV7KeyErrorExcerpt(stdoutLines, pattern) ?? findV7KeyErrorExcerpt(stderrLines, pattern);
    if (excerpt !== undefined) return excerpt;
  }
  return formatV7DiagnosticHeadTail([...stderrLines, ...stdoutLines]).map((text) => ({
    text,
    mustKeep: false,
  }));
}

function formatV7DiagnosticHeadTail(lines: readonly string[]): readonly string[] {
  if (lines.length === 0) return ["(no output)"];
  return lines.length <= 5 ? lines : [...lines.slice(0, 2), "...", ...lines.slice(-3)];
}

function formatV7DiagnosticTails(
  stdoutLines: readonly string[],
  stderrLines: readonly string[],
): readonly string[] {
  const tails = [stdoutLines.slice(-4), stderrLines.slice(-4)].filter((part) => part.length > 0);
  return tails.length === 0 ? ["(no output)"] : tails.flat();
}

function fitV7SharedLineCap(lengths: readonly number[], budget: number): number {
  let remaining = budget;
  const sorted = [...lengths].sort((a, b) => a - b);
  for (let idx = 0; idx < sorted.length; idx += 1) {
    const share = Math.floor(remaining / (sorted.length - idx));
    if (sorted[idx]! > share) return share;
    remaining -= sorted[idx]!;
  }
  return Number.POSITIVE_INFINITY;
}

function assembleV7Diagnostic(header: string, lines: readonly V7DiagnosticLine[]): string {
  const clipped = lines.map((line) => ({
    text: clipV7DiagnosticLine(line.text),
    mustKeep: line.mustKeep,
  }));
  const whole = [header, ...clipped.map((line) => line.text)].join("\n");
  if (whole.length <= V7_AGENT_DIAGNOSTIC_MAX_CHARS) return whole;
  const pinnedChars = clipped.reduce(
    (sum, line) => sum + (line.mustKeep ? line.text.length : 0),
    0,
  );
  if (pinnedChars === 0) return clipV7Text(whole, V7_AGENT_DIAGNOSTIC_MAX_CHARS);
  const headerLine = clipV7Text(header, V7_AGENT_DIAGNOSTIC_HEADER_MAX_CHARS);
  const cap = fitV7SharedLineCap(
    clipped.filter((line) => !line.mustKeep).map((line) => line.text.length),
    V7_AGENT_DIAGNOSTIC_MAX_CHARS - headerLine.length - pinnedChars - clipped.length,
  );
  const kept = clipped
    .map((line) => (line.mustKeep ? line.text : clipV7Text(line.text, cap)))
    .filter((text) => text !== "");
  return clipV7Text([headerLine, ...kept].join("\n"), V7_AGENT_DIAGNOSTIC_MAX_CHARS);
}

export function extractV7FailureDiagnostic(input: {
  readonly command: string;
  readonly cwdRelative?: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnError?: string;
}): string | undefined {
  if (!input.timedOut && input.exitCode === 0) return undefined;
  const header = `$ ${input.command} (cwd=${input.cwdRelative?.trim() || "."}) -> ${
    input.timedOut ? "TIMEOUT" : `exit ${input.exitCode}`
  }`;
  const stdoutLines = splitV7DiagnosticLines(input.stdout ?? "");
  const stderrLines = splitV7DiagnosticLines(input.stderr ?? "");
  const body = input.timedOut
    ? formatV7DiagnosticTails(stdoutLines, stderrLines).map((text) => ({
        text,
        mustKeep: false,
      }))
    : findV7FailureExcerpt(stdoutLines, stderrLines);
  const spawnErrorLine = input.spawnError
    ? `spawn_error: ${clipV7Text(input.spawnError, 160)}`
    : undefined;
  return assembleV7Diagnostic(header, [
    ...(spawnErrorLine !== undefined ? [{ text: spawnErrorLine, mustKeep: false }] : []),
    ...body,
  ]);
}

function formatV7AgentCheckStates(runs: readonly V7HostCheckRun[]): string {
  return runs
    .map(
      (run) =>
        `${run.checkId}=${checkV7RunOutcome(run.checkId, run) === undefined ? "ok" : "FAIL"}`,
    )
    .join(" | ");
}

function formatV7AgentTestsLine(runs: readonly V7HostCheckRun[]): string {
  const stats = runs.flatMap((run) => (run.testStats ? [run.testStats] : []));
  if (stats.length === 0) return "tests: unknown";
  const total = stats.reduce(addV7TestStats);
  return `tests: collected=${total.collected} passed=${total.passed} skipped=${total.skipped} failed=${total.failed}${
    total.todo > 0 ? ` todo=${total.todo}` : ""
  }${(total.zeroTestWorkspaces ?? 0) > 0 ? ` zeroTestWorkspaces=${total.zeroTestWorkspaces}` : ""}`;
}

function formatV7AgentFailedRun(run: V7HostCheckRun): string {
  const detail = (run.failureDiagnostic ?? run.summary).trim() || "(no detail)";
  return [`failed ${run.checkId}:`, ...detail.split(/\r?\n/).map((line) => `  ${line}`)].join("\n");
}

function formatV7AgentIntegrityLines(result: V7HostVerifyResult): string[] {
  const { snapshot } = result;
  const lines = [
    ...(result.warnings.length > 0
      ? ["warnings:", ...result.warnings.map((warning) => `- ${warning}`)]
      : []),
    ...(snapshot.deletedTestFiles.length > 0
      ? [`deletedTestFiles: ${snapshot.deletedTestFiles.join(", ")}`]
      : []),
    ...(snapshot.modifiedTestConfigFiles.length > 0
      ? [`modifiedTestConfigFiles: ${snapshot.modifiedTestConfigFiles.join(", ")}`]
      : []),
  ];
  if (lines.join("\n").length <= V7_AGENT_INTEGRITY_BUDGET_CHARS) return lines;
  const cap = fitV7SharedLineCap(
    lines.map((line) => line.length),
    V7_AGENT_INTEGRITY_BUDGET_CHARS - lines.length,
  );
  return lines.map((line) => clipV7Text(line, cap)).filter((line) => line !== "");
}

export function formatV7AgentHostSummary(result: V7HostVerifyResult): string {
  const failedRuns = result.runs.filter((run) => checkV7RunOutcome(run.checkId, run) !== undefined);
  const baseShort = result.snapshot.baseCommitSha
    ? result.snapshot.baseCommitSha.slice(0, 8)
    : "(none)";
  return [
    `HOST ${result.ok ? "PASS" : "FAIL"} @ ${result.snapshot.headSha || "(none)"} (base=${baseShort}, clean=${result.snapshot.clean})`,
    ...(result.reason ? [`reason: ${result.reason}`] : []),
    ...(result.runs.length > 0
      ? [`checks: ${formatV7AgentCheckStates(result.runs)}`, formatV7AgentTestsLine(result.runs)]
      : []),
    ...formatV7AgentIntegrityLines(result),
    ...(!result.ok ? failedRuns.map(formatV7AgentFailedRun) : []),
  ].join("\n");
}
