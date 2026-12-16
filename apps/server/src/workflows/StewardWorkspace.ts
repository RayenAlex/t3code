import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { WorkflowAgentError } from "./WorkflowAgents.ts";

export interface ForkStewardWorkspaceInput {
  readonly projectRoot: string;
  readonly worktreePath: string;
  readonly cleanSha: string;
  readonly runId: string;
  readonly epoch: number;
}

export interface ForkStewardWorkspaceResult {
  readonly worktreePath: string;
  readonly branch: string;
}

export interface StewardSnapshot {
  readonly sha: string;
  readonly clean: boolean;
  readonly projectRoot: string;
  readonly branch: string;
}

export interface VerifyStewardWorkspaceInput {
  readonly projectRoot: string;
  readonly worktreePath: string;
  readonly expectedBranch?: string | null | undefined;
  readonly abandoned?: ReadonlyArray<string> | undefined;
  readonly requireClean?: boolean | undefined;
}

export interface VerifiedStewardWorkspace extends StewardSnapshot {
  readonly worktreePath: string;
}

interface WorktreeRecord {
  readonly path: string;
  readonly bare: boolean;
  readonly prunable: boolean;
}

const FULL_COMMIT_SHA = /^[0-9a-f]{40,64}$/i;
const GIT_TIMEOUT = Duration.seconds(30);
const GIT_STATUS_MAX_BYTES = 256 * 1024;
const GIT_HARDENED_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;
const runtimeLayer = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  NodeCrypto.layer,
);

const failClosed = (reason: string) => new WorkflowAgentError({ reason });

const sanitizeSegment = (raw: string, maxLength: number, fallback: string): string => {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength);
  return cleaned.length > 0 ? cleaned : fallback;
};

const pathsOverlap = (pathService: Path.Path, left: string, right: string): boolean => {
  const leftToRight = pathService.relative(left, right);
  const rightToLeft = pathService.relative(right, left);
  const isSameOrInside = (relative: string) =>
    relative === "" || (!relative.startsWith("..") && !pathService.isAbsolute(relative));
  return isSameOrInside(leftToRight) || isSameOrInside(rightToLeft);
};

const isFilesystemRoot = (directory: string, pathService: Path.Path): boolean =>
  pathService.dirname(directory) === directory;

const runGit = Effect.fn("StewardWorkspace.runGit")(function* (input: {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly readOnly?: boolean;
  readonly maxOutputBytes?: number;
  readonly outputMode?: "error" | "truncate";
}) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      command: "git",
      args: [...GIT_HARDENED_ARGS, ...input.args],
      cwd: input.cwd,
      timeout: GIT_TIMEOUT,
      env:
        input.readOnly === true
          ? { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
          : { GIT_TERMINAL_PROMPT: "0" },
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      ...(input.outputMode === undefined ? {} : { outputMode: input.outputMode }),
    })
    .pipe(
      Effect.mapError((cause) =>
        failClosed(`Git command failed in ${input.cwd}: ${cause.message}`),
      ),
    );
  if (result.timedOut) {
    return yield* failClosed(`Git command timed out in ${input.cwd}.`);
  }
  return result;
});

const requireDirectoryRealPath = Effect.fn("StewardWorkspace.requireDirectoryRealPath")(function* (
  rawPath: string,
  label: string,
) {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return yield* failClosed(`${label} must be a non-empty directory path.`);
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const stat = yield* fileSystem
    .stat(trimmed)
    .pipe(Effect.mapError(() => failClosed(`${label} does not exist: ${trimmed}`)));
  if (stat.type !== "Directory") {
    return yield* failClosed(`${label} is not a directory: ${trimmed}`);
  }
  return yield* fileSystem
    .realPath(trimmed)
    .pipe(
      Effect.mapError(() => failClosed(`Could not resolve real path for ${label}: ${trimmed}`)),
    );
});

const readGitCommonDir = Effect.fn("StewardWorkspace.readGitCommonDir")(function* (
  cwd: string,
  label: string,
) {
  const pathService = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const common = yield* runGit({
    cwd,
    args: ["rev-parse", "--git-common-dir"],
    readOnly: true,
  });
  const trimmed = common.stdout.trim();
  if (common.code !== 0 || trimmed.length === 0) {
    return yield* failClosed(`${label} is not a Git repository: ${cwd}`);
  }
  const resolved = pathService.resolve(cwd, trimmed);
  return yield* fileSystem
    .realPath(resolved)
    .pipe(Effect.mapError(() => failClosed(`Could not resolve Git common dir for ${label}.`)));
});

const assertInsideWorkTree = Effect.fn("StewardWorkspace.assertInsideWorkTree")(function* (
  cwd: string,
  label: string,
) {
  const inside = yield* runGit({
    cwd,
    args: ["rev-parse", "--is-inside-work-tree"],
    readOnly: true,
  });
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return yield* failClosed(`${label} is not a Git worktree: ${cwd}`);
  }
});

const listRegisteredWorktrees = Effect.fn("StewardWorkspace.listRegisteredWorktrees")(function* (
  cwd: string,
) {
  const pathService = yield* Path.Path;
  const framed = yield* runGit({
    cwd,
    args: ["worktree", "list", "--porcelain", "-z"],
    readOnly: true,
  });
  // Pre-2.36 Git rejects `worktree list -z` with usage exit 129; retry line-framed porcelain output.
  const usedPlainFallback = framed.code === 129;
  const listed = usedPlainFallback
    ? yield* runGit({
        cwd,
        args: ["worktree", "list", "--porcelain"],
        readOnly: true,
      })
    : framed;
  if (listed.code !== 0 || listed.stdoutTruncated) {
    return yield* failClosed(`Git worktree isolation is unavailable for ${cwd}.`);
  }
  const stdout = usedPlainFallback
    ? listed.stdout.replaceAll("\r\n", "\n").replaceAll("\n", "\0")
    : listed.stdout;
  const records: Array<WorktreeRecord> = [];
  for (const record of stdout.split("\0\0")) {
    const [header, ...fields] = record.split("\0");
    if (!header?.startsWith("worktree ")) continue;
    const worktreePath = header.slice("worktree ".length);
    if (!pathService.isAbsolute(worktreePath)) continue;
    records.push({
      path: pathService.normalize(worktreePath),
      bare: fields.includes("bare"),
      prunable: fields.some((field) => field === "prunable" || field.startsWith("prunable ")),
    });
  }
  if (records.length === 0) {
    return yield* failClosed(`No Git worktrees are registered for ${cwd}.`);
  }
  return records;
});

const readStewardSnapshotCore = Effect.fn("StewardWorkspace.readStewardSnapshotCore")(function* (
  targetPath: string,
): Effect.fn.Return<
  StewardSnapshot,
  WorkflowAgentError,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const realTarget = yield* requireDirectoryRealPath(targetPath, "Workspace path");
  yield* assertInsideWorkTree(realTarget, "Workspace path");

  // Single status call pairs HEAD commit, branch name, and cleanliness atomically.
  const status = yield* runGit({
    cwd: realTarget,
    args: [
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ],
    readOnly: true,
    maxOutputBytes: GIT_STATUS_MAX_BYTES,
    outputMode: "truncate",
  });
  if (status.code !== 0) {
    return yield* failClosed(`Could not inspect Git status for ${realTarget}.`);
  }

  const lines = status.stdout.split("\n").filter((line) => line.length > 0);
  const oidLine = lines.find((line) => line.startsWith("# branch.oid "));
  const headLine = lines.find((line) => line.startsWith("# branch.head "));
  const sha = oidLine?.slice("# branch.oid ".length).trim().toLowerCase();
  if (sha === undefined || !FULL_COMMIT_SHA.test(sha)) {
    return yield* failClosed(`Workspace ${realTarget} has no committed HEAD SHA.`);
  }
  const rawHead = headLine?.slice("# branch.head ".length).trim();
  const branch = rawHead === undefined || rawHead === "(detached)" ? "" : rawHead;
  const clean = !status.stdoutTruncated && lines.every((line) => line.startsWith("# "));

  const worktrees = yield* listRegisteredWorktrees(realTarget);
  const mainEntry = worktrees[0]!;
  const projectRoot = yield* fileSystem
    .realPath(mainEntry.path)
    .pipe(Effect.mapError(() => failClosed(`Could not resolve project root for ${realTarget}.`)));

  return { sha, clean, projectRoot, branch };
});

const forkStewardWorkspaceCore = Effect.fn("StewardWorkspace.forkStewardWorkspaceCore")(function* (
  input: ForkStewardWorkspaceInput,
): Effect.fn.Return<
  ForkStewardWorkspaceResult,
  WorkflowAgentError,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner | SecureRandom.SecureRandom
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const cleanSha = input.cleanSha.trim().toLowerCase();
  if (!FULL_COMMIT_SHA.test(cleanSha)) {
    return yield* failClosed("cleanSha must be a full commit SHA.");
  }
  if (input.runId.trim().length === 0) {
    return yield* failClosed("runId must be a non-empty string.");
  }
  if (!Number.isInteger(input.epoch) || input.epoch < 0) {
    return yield* failClosed("epoch must be a non-negative integer.");
  }

  const realProjectRoot = yield* requireDirectoryRealPath(input.projectRoot, "projectRoot");
  const realOldWorktree = yield* requireDirectoryRealPath(input.worktreePath, "worktreePath");
  const projectCommonDir = yield* readGitCommonDir(realProjectRoot, "projectRoot");
  yield* assertInsideWorkTree(realOldWorktree, "worktreePath");
  const oldCommonDir = yield* readGitCommonDir(realOldWorktree, "worktreePath");
  if (oldCommonDir !== projectCommonDir) {
    return yield* failClosed(
      "worktreePath does not belong to the same Git repository as projectRoot.",
    );
  }

  const existingWorktrees = yield* listRegisteredWorktrees(realProjectRoot);
  const mainRoot = yield* fileSystem
    .realPath(existingWorktrees[0]!.path)
    .pipe(
      Effect.mapError(() => failClosed(`Could not resolve main checkout for ${realProjectRoot}.`)),
    );

  // Confirm cleanSha resolves to an immutable commit object; never read from the old dirty tree.
  const verifiedCommit = yield* runGit({
    cwd: realProjectRoot,
    args: ["rev-parse", "--verify", "--quiet", `${cleanSha}^{commit}`],
    readOnly: true,
  });
  if (verifiedCommit.code !== 0 || verifiedCommit.stdout.trim().toLowerCase() !== cleanSha) {
    return yield* failClosed(
      `Verified clean commit ${cleanSha} does not exist in ${realProjectRoot}.`,
    );
  }
  const objectType = yield* runGit({
    cwd: realProjectRoot,
    args: ["cat-file", "-t", cleanSha],
    readOnly: true,
  });
  if (objectType.code !== 0 || objectType.stdout.trim() !== "commit") {
    return yield* failClosed(`Object ${cleanSha} in ${realProjectRoot} is not a commit.`);
  }

  const runSlug = sanitizeSegment(input.runId, 32, "run");
  const nonce = Hex.encode(yield* random.randomBytes(4));
  const branch = `steward/${runSlug}-e${input.epoch}-${nonce}`;
  const leaf = `steward-${runSlug}-e${input.epoch}-${nonce}`;

  // Preserve the managed sibling layout (<worktreesDir>/<repo>/<leaf>) when already in a worktree.
  const separateOldWorktree = !pathsOverlap(pathService, realProjectRoot, realOldWorktree);
  const candidateParent = separateOldWorktree
    ? pathService.dirname(realOldWorktree)
    : pathService.dirname(realProjectRoot);
  if (isFilesystemRoot(candidateParent, pathService)) {
    return yield* failClosed(
      `Cannot allocate an isolated worktree directory directly under filesystem root ${candidateParent}.`,
    );
  }
  const realParentDir = yield* requireDirectoryRealPath(
    candidateParent,
    "Worktree parent directory",
  );
  const folderName = separateOldWorktree
    ? leaf
    : `${sanitizeSegment(pathService.basename(realProjectRoot), 32, "repo")}-${leaf}`;
  const targetPath = pathService.join(realParentDir, folderName);

  if (
    pathsOverlap(pathService, targetPath, realProjectRoot) ||
    pathsOverlap(pathService, targetPath, realOldWorktree)
  ) {
    return yield* failClosed(
      `Allocated worktree path ${targetPath} overlaps with the existing checkout.`,
    );
  }
  const targetExists = yield* fileSystem
    .exists(targetPath)
    .pipe(Effect.mapError(() => failClosed(`Could not verify target path ${targetPath}.`)));
  if (targetExists) {
    return yield* failClosed(`Target worktree path already exists: ${targetPath}`);
  }

  const cleanupCreated = Effect.gen(function* () {
    yield* runGit({
      cwd: realProjectRoot,
      args: ["worktree", "remove", "--force", targetPath],
    }).pipe(Effect.ignore);
    yield* fileSystem.remove(targetPath, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* runGit({
      cwd: realProjectRoot,
      args: ["branch", "-D", branch],
    }).pipe(Effect.ignore);
  });

  const added = yield* runGit({
    cwd: realProjectRoot,
    args: ["worktree", "add", "--no-track", "-b", branch, targetPath, cleanSha],
  });
  if (added.code !== 0) {
    yield* cleanupCreated;
    return yield* failClosed(
      `Failed to create isolated worktree at ${targetPath} from ${cleanSha}: ${added.stderr.trim() || "git worktree add failed"}`,
    );
  }

  return yield* Effect.gen(function* () {
    const realTarget = yield* requireDirectoryRealPath(targetPath, "Created worktree");
    const registered = yield* listRegisteredWorktrees(realProjectRoot);
    let registeredPath: string | undefined;
    for (const candidate of registered) {
      if (candidate.bare || candidate.prunable) continue;
      const candidateReal = yield* fileSystem
        .realPath(candidate.path)
        .pipe(Effect.orElseSucceed(() => null));
      if (candidateReal === realTarget) {
        registeredPath = candidate.path;
        break;
      }
    }
    if (registeredPath === undefined) {
      return yield* failClosed(
        `Created worktree ${realTarget} is not registered in ${realProjectRoot}.`,
      );
    }
    const snapshot = yield* readStewardSnapshotCore(registeredPath);
    if (
      snapshot.sha !== cleanSha ||
      !snapshot.clean ||
      snapshot.branch !== branch ||
      snapshot.projectRoot !== mainRoot
    ) {
      return yield* failClosed(
        `Created worktree ${registeredPath} failed clean isolation verification.`,
      );
    }
    return { worktreePath: registeredPath, branch };
  }).pipe(Effect.tapError(() => cleanupCreated));
});

const canonicalPathCore = Effect.fn("StewardWorkspace.canonicalPathCore")(function* (
  rawPath: string,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "";
  return yield* fileSystem
    .realPath(trimmed)
    .pipe(Effect.orElseSucceed(() => pathService.normalize(pathService.resolve(trimmed))));
});

const isPathAbandonedCore = Effect.fn("StewardWorkspace.isPathAbandonedCore")(function* (
  targetPath: string,
  abandoned: ReadonlyArray<string>,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  if (abandoned.length === 0) return false;
  const pathService = yield* Path.Path;
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) return false;
  const canonicalTarget = yield* canonicalPathCore(trimmed);
  for (const entry of abandoned) {
    const trimmedEntry = entry.trim();
    if (trimmedEntry.length === 0) continue;
    if (trimmedEntry === trimmed || trimmedEntry === canonicalTarget) return true;
    const canonicalEntry = yield* canonicalPathCore(trimmedEntry);
    if (
      canonicalEntry.length > 0 &&
      canonicalTarget.length > 0 &&
      pathsOverlap(pathService, canonicalEntry, canonicalTarget)
    ) {
      return true;
    }
  }
  return false;
});

export const verifyStewardWorkspaceCore = Effect.fn("StewardWorkspace.verifyStewardWorkspaceCore")(
  function* (
    input: VerifyStewardWorkspaceInput,
  ): Effect.fn.Return<
    VerifiedStewardWorkspace,
    WorkflowAgentError,
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const realProjectRoot = yield* requireDirectoryRealPath(input.projectRoot, "projectRoot");
    const realTarget = yield* requireDirectoryRealPath(input.worktreePath, "worktreePath");
    if (pathsOverlap(pathService, realProjectRoot, realTarget)) {
      return yield* failClosed("Workspace path must be isolated from projectRoot.");
    }
    if (
      input.abandoned !== undefined &&
      ((yield* isPathAbandonedCore(input.worktreePath, input.abandoned)) ||
        (yield* isPathAbandonedCore(realTarget, input.abandoned)))
    ) {
      return yield* failClosed(`Workspace path has been abandoned: ${realTarget}`);
    }

    const projectCommonDir = yield* readGitCommonDir(realProjectRoot, "projectRoot");
    yield* assertInsideWorkTree(realTarget, "worktreePath");
    const targetCommonDir = yield* readGitCommonDir(realTarget, "worktreePath");
    if (targetCommonDir !== projectCommonDir) {
      return yield* failClosed(
        "worktreePath does not belong to the same Git repository as projectRoot.",
      );
    }

    const registered = yield* listRegisteredWorktrees(realProjectRoot);
    const mainRoot = yield* fileSystem
      .realPath(registered[0]!.path)
      .pipe(
        Effect.mapError(() =>
          failClosed(`Could not resolve main checkout for ${realProjectRoot}.`),
        ),
      );
    if (pathsOverlap(pathService, realTarget, mainRoot)) {
      return yield* failClosed(
        "Workspace path must be a linked Git worktree, not the main checkout.",
      );
    }

    let registeredPath: string | undefined;
    for (const candidate of registered.slice(1)) {
      if (candidate.bare || candidate.prunable) continue;
      const candidateReal = yield* fileSystem
        .realPath(candidate.path)
        .pipe(Effect.orElseSucceed(() => null));
      if (candidateReal === realTarget) {
        registeredPath = candidate.path;
        break;
      }
    }
    if (registeredPath === undefined) {
      return yield* failClosed(
        `Workspace ${realTarget} is not a registered linked worktree of ${realProjectRoot}.`,
      );
    }
    if (
      input.abandoned !== undefined &&
      (yield* isPathAbandonedCore(registeredPath, input.abandoned))
    ) {
      return yield* failClosed(`Workspace path has been abandoned: ${registeredPath}`);
    }

    const snapshot = yield* readStewardSnapshotCore(registeredPath);
    if (snapshot.projectRoot !== mainRoot) {
      return yield* failClosed(
        `Workspace ${registeredPath} resolved to an unexpected project root.`,
      );
    }
    if (snapshot.branch.length === 0) {
      return yield* failClosed(
        `Workspace ${registeredPath} has a detached HEAD; a named branch is required.`,
      );
    }
    const expectedBranch = input.expectedBranch?.trim();
    if (expectedBranch && snapshot.branch !== expectedBranch) {
      return yield* failClosed(
        `Workspace ${registeredPath} is on branch ${snapshot.branch}, expected ${expectedBranch}.`,
      );
    }
    if (input.requireClean === true && !snapshot.clean) {
      return yield* failClosed(`Workspace ${registeredPath} has uncommitted changes.`);
    }

    return { ...snapshot, worktreePath: registeredPath };
  },
);

const isStewardWorkspacePathMatchCore = Effect.fn(
  "StewardWorkspace.isStewardWorkspacePathMatchCore",
)(function* (
  left: string,
  right: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const trimmedLeft = left.trim();
  const trimmedRight = right.trim();
  if (trimmedLeft.length === 0 || trimmedRight.length === 0) return false;
  if (trimmedLeft === trimmedRight) return true;
  const [canonicalLeft, canonicalRight] = yield* Effect.all([
    canonicalPathCore(trimmedLeft),
    canonicalPathCore(trimmedRight),
  ]);
  return canonicalLeft.length > 0 && canonicalLeft === canonicalRight;
});

const stewardQuarantinePathsCore = Effect.fn("StewardWorkspace.stewardQuarantinePathsCore")(
  function* (
    rawPath: string,
  ): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return [];
    const canonical = yield* canonicalPathCore(trimmed);
    return canonical.length > 0 && canonical !== trimmed ? [trimmed, canonical] : [trimmed];
  },
);

export const readStewardSnapshot = (
  path: string,
): Effect.Effect<StewardSnapshot, WorkflowAgentError> =>
  readStewardSnapshotCore(path).pipe(Effect.provide(runtimeLayer));

export const verifyStewardWorkspace = (
  input: VerifyStewardWorkspaceInput,
): Effect.Effect<VerifiedStewardWorkspace, WorkflowAgentError> =>
  verifyStewardWorkspaceCore(input).pipe(Effect.provide(runtimeLayer));

export const resolveStewardCanonicalPath = (path: string): Effect.Effect<string> =>
  canonicalPathCore(path).pipe(Effect.provide(runtimeLayer));

export const isStewardWorkspacePathMatch = (left: string, right: string): Effect.Effect<boolean> =>
  isStewardWorkspacePathMatchCore(left, right).pipe(Effect.provide(runtimeLayer));

export const isStewardPathAbandoned = (
  targetPath: string,
  abandoned: ReadonlyArray<string>,
): Effect.Effect<boolean> =>
  isPathAbandonedCore(targetPath, abandoned).pipe(Effect.provide(runtimeLayer));

export const stewardQuarantinePaths = (rawPath: string): Effect.Effect<ReadonlyArray<string>> =>
  stewardQuarantinePathsCore(rawPath).pipe(Effect.provide(runtimeLayer));

export const forkStewardWorkspace = (
  input: ForkStewardWorkspaceInput,
): Effect.Effect<ForkStewardWorkspaceResult, WorkflowAgentError> =>
  forkStewardWorkspaceCore(input).pipe(Effect.provide(runtimeLayer));
