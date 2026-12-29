import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  GitCommandError,
  type GitCommandFailureReason,
  type GitRemoteAuthMetadata,
} from "@t3tools/contracts/git";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readHostCredentialConfig } from "../git/hostCredentialConfig.ts";
import { branchNameFromHeadRef } from "./gitRefs.ts";
import {
  buildSanitizedRemoteAuthMetadata,
  classifyRemoteAuthStage1,
  parseRemoteUrlForAuth,
} from "./gitRemoteAuthClassification.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  type GitVcsForkExecOptions as ExecuteGitOptions,
  makeFetchCooldownState,
  remoteInteractiveEnv,
  resolveRemoteTrackingRefsForPush,
} from "./GitVcsForkHelpers.ts";
import { gitConfigEnv } from "./VcsProcess.ts";

const FETCH_REMOTE_LOW_SPEED_BYTES_PER_SECOND = "1000";
const FETCH_REMOTE_LOW_SPEED_SECONDS = "30";

export interface GitVcsForkRemoteDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly commandSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly hostPlatform: NodeJS.Platform;
  readonly FETCH_REMOTE_TIMEOUT_MS: number;
  readonly cooldown: ReturnType<typeof makeFetchCooldownState>;
  readonly statusFetches: ReadonlyMap<
    string,
    {
      readonly state: {
        phase: "queued" | "running" | "claimed";
        readonly claimed: Deferred.Deferred<void>;
        readonly finished: Deferred.Deferred<boolean>;
      };
      readonly fiber: Fiber.Fiber<void, GitCommandError>;
    }
  >;
  readonly invalidateStatusRemoteCache: (input: {
    readonly gitCommonDir: string;
    readonly remoteName: string;
  }) => Effect.Effect<void>;
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly executeGitWithStableDiagnostics: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly runGitStdout: (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit?: boolean,
  ) => Effect.Effect<string, GitCommandError>;
  readonly readCurrentBranch: (
    operation: string,
    cwd: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly readCurrentUpstreamRef: (
    cwd: string,
    branch?: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly readConfigValue: (
    cwd: string,
    key: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly writeConfigValue: (input: {
    readonly cwd: string;
    readonly key: string;
    readonly value: string;
  }) => Effect.Effect<void, GitCommandError>;
  readonly readBranchBase: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveGitCommonDir: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly resolveConfiguredPushRemoteName: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolvePushDestination: (
    cwd: string,
    branch: string,
    hasUpstream: boolean,
  ) => Effect.Effect<
    {
      readonly remoteName: string;
      readonly branchName: string;
      readonly publishes: boolean;
      readonly upstream: {
        readonly remoteName: string;
        readonly branchName: string;
        readonly upstreamRef: string;
      } | null;
      readonly pushRemote: string | null;
    } | null,
    GitCommandError
  >;
  readonly pushesOnlyToFetchUrl: (
    cwd: string,
    remoteName: string,
  ) => Effect.Effect<boolean, GitCommandError>;
  readonly remoteBranchGone: (
    cwd: string,
    remoteName: string,
    branchName: string,
  ) => Effect.Effect<boolean>;
  readonly remoteRefContainsHead: (
    cwd: string,
    remoteRef: string,
    head: string,
  ) => Effect.Effect<boolean, GitCommandError>;
  readonly resolveBaseBranchForNoUpstream: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<{ readonly baseRef: string } | null, GitCommandError>;
  readonly recordPushedUpstream: (
    cwd: string,
    branch: string,
    remoteName: string,
    publishBranch: string,
  ) => Effect.Effect<boolean>;
  readonly resolvePublishBranchName: (branchName: string, remoteName: string) => string;
  readonly readStatusDetailsRemote: (
    cwd: string,
    options: { readonly includeAheadOfDefault?: boolean },
    forPush?: boolean,
  ) => Effect.Effect<
    {
      readonly branch: string | null;
      readonly aheadCount: number;
      readonly behindCount: number;
      readonly hasUpstream: boolean;
      readonly upstreamRef?: string | null | undefined;
    },
    GitCommandError
  >;
  readonly branchBaseConfigKey: (branch: string) => string;
  readonly gitCommandContext: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: readonly string[];
  }) => {
    readonly operation: string;
    readonly command: "git";
    readonly cwd: string;
    readonly argumentCount: number;
  };
  readonly classifyGitFailure: (stderr: string) => GitCommandFailureReason | null;
  readonly gitFailureDetail: (reason: GitCommandFailureReason | null) => string;
  readonly fetchFailureDetail: (stderr: string) => string | undefined;
  readonly pullFailureDetail: (stderr: string) => string;
  readonly isRefLockFailure: (stderr: string) => boolean;
  readonly isHttpTransferFailure: (stderr: string) => boolean;
  readonly isSshConnectionDrop: (stderr: string) => boolean;
}

export const makeGitVcsForkRemoteOps = (deps: GitVcsForkRemoteDeps) => {
  const {
    fileSystem,
    path,
    commandSpawner,
    hostPlatform,
    FETCH_REMOTE_TIMEOUT_MS,
    cooldown,
    statusFetches,
    invalidateStatusRemoteCache,
    executeGit,
    executeGitWithStableDiagnostics,
    runGitStdout,
    readCurrentBranch,
    readCurrentUpstreamRef,
    readConfigValue,
    writeConfigValue,
    readBranchBase,
    resolveGitCommonDir,
    resolvePrimaryRemoteName,
    resolveConfiguredPushRemoteName,
    resolvePushDestination,
    pushesOnlyToFetchUrl,
    remoteBranchGone,
    remoteRefContainsHead,
    resolveBaseBranchForNoUpstream,
    recordPushedUpstream,
    resolvePublishBranchName,
    readStatusDetailsRemote,
    branchBaseConfigKey,
    gitCommandContext,
    classifyGitFailure,
    gitFailureDetail,
    fetchFailureDetail,
    pullFailureDetail,
    isRefLockFailure,
    isHttpTransferFailure,
    isSshConnectionDrop,
  } = deps;

  const readDefaultSshPublicKeyHint = Effect.fnUntraced(function* () {
    const hostEnv = yield* HostProcess.Environment;
    const homeDir = hostEnv.HOME ?? hostEnv.USERPROFILE;
    if (!homeDir) return undefined;
    for (const fileName of ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"] as const) {
      const fullPath = path.join(homeDir, ".ssh", fileName);
      const stat = yield* fileSystem.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
      if (!stat || stat.type !== "File" || stat.size > 4096n) continue;
      const content = yield* fileSystem
        .readFileString(fullPath)
        .pipe(Effect.orElseSucceed(() => ""));
      const firstLine = content.split(/\r?\n/)[0]?.trim() ?? "";
      if (firstLine.length > 0) {
        return {
          sshPublicKeyPath: `~/.ssh/${fileName}`,
          sshPublicKey: firstLine,
        } as const;
      }
    }
    return undefined;
  });

  const resolveRemoteAuthTarget: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteAuthTarget"] =
    Effect.fn("GitVcsDriver.resolveRemoteAuthTarget")(function* (input) {
      let remoteName = input.remoteName;
      if (!remoteName) {
        const branch = yield* readCurrentBranch(
          "GitVcsDriver.resolveRemoteAuthTarget.branch",
          input.cwd,
        ).pipe(Effect.orElseSucceed(() => null));
        if (branch) {
          if (input.direction === "push") {
            const hasUpstream =
              (yield* readCurrentUpstreamRef(input.cwd, branch).pipe(
                Effect.orElseSucceed(() => null),
              )) !== null;
            const destination = yield* resolvePushDestination(input.cwd, branch, hasUpstream).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (destination?.remoteName && destination.remoteName !== ".") {
              remoteName = destination.remoteName;
            }
            if (!remoteName) {
              const configuredPushRemote = yield* resolveConfiguredPushRemoteName(
                input.cwd,
                branch,
              ).pipe(Effect.orElseSucceed(() => null));
              if (configuredPushRemote && configuredPushRemote !== ".") {
                remoteName = configuredPushRemote;
              }
            }
          }
          if (!remoteName) {
            const branchRemote = yield* readConfigValue(input.cwd, `branch.${branch}.remote`).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (branchRemote && branchRemote !== ".") {
              remoteName = branchRemote;
            }
          }
        }
        if (!remoteName) {
          remoteName = yield* resolvePrimaryRemoteName(input.cwd).pipe(
            Effect.orElseSucceed(() => undefined),
          );
        }
      }
      if (!remoteName) return null;

      const getUrls = (args: ReadonlyArray<string>) =>
        executeGit("GitVcsDriver.resolveRemoteAuthTarget.getUrl", input.cwd, args, {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        }).pipe(
          Effect.map((result) =>
            result.exitCode === 0
              ? result.stdout
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter((line) => line.length > 0)
              : [],
          ),
          Effect.orElseSucceed(() => [] as string[]),
        );

      const effectiveUrls =
        input.direction === "push"
          ? yield* getUrls(["remote", "get-url", "--push", "--all", remoteName]).pipe(
              Effect.filterOrElse(
                (urls) => urls.length > 0,
                () => getUrls(["remote", "get-url", "--all", remoteName]),
              ),
            )
          : yield* getUrls(["remote", "get-url", "--all", remoteName]);

      const effectiveUrl = effectiveUrls[0];
      if (!effectiveUrl) return null;
      const multiPushUrl = input.direction === "push" && effectiveUrls.length > 1;
      const parsedUrl = parseRemoteUrlForAuth(effectiveUrl);
      if (!parsedUrl) return null;

      const getRawConfigUrls = (key: string) =>
        executeGit(
          "GitVcsDriver.resolveRemoteAuthTarget.rawConfig",
          input.cwd,
          ["config", "--get-all", key],
          { allowNonZeroExit: true, timeoutMs: 5_000 },
        ).pipe(
          Effect.map((result) =>
            result.exitCode === 0
              ? result.stdout
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter((line) => line.length > 0)
              : [],
          ),
          Effect.orElseSucceed(() => [] as string[]),
        );

      const [rawUrls, rawPushUrls, hostConfig] = yield* Effect.all(
        [
          getRawConfigUrls(`remote.${remoteName}.url`),
          input.direction === "push"
            ? getRawConfigUrls(`remote.${remoteName}.pushurl`)
            : Effect.succeed([] as string[]),
          readHostCredentialConfig(parsedUrl).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
          ),
        ],
        { concurrency: 3 },
      );

      const rawConfiguredUrls = [...new Set([...rawUrls, ...rawPushUrls, effectiveUrl])];
      return {
        remoteName,
        effectiveUrl,
        strippedUrl: parsedUrl.strippedUrl,
        rawConfiguredUrls,
        multiPushUrl,
        transport: parsedUrl.transport,
        host: parsedUrl.host,
        path: parsedUrl.path,
        normalizedPath: parsedUrl.normalizedPath,
        helperState: hostConfig.helperState,
        helperScope: hostConfig.helperScope,
      };
    });

  const bumpStatusRefreshCooldownGeneration: GitVcsDriver.GitVcsDriver["Service"]["bumpStatusRefreshCooldownGeneration"] =
    Effect.fn("GitVcsDriver.bumpStatusRefreshCooldownGeneration")(function* (cwd, remoteName) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd).pipe(Effect.orElseSucceed(() => null));
      if (!gitCommonDir) return;
      let resolvedRemote = remoteName;
      if (!resolvedRemote) {
        const branch = yield* readCurrentBranch("GitVcsDriver.bumpCooldown.branch", cwd).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (branch) {
          const branchRemote = yield* readConfigValue(cwd, `branch.${branch}.remote`).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (branchRemote && branchRemote !== ".") {
            resolvedRemote = branchRemote;
          }
        }
        if (!resolvedRemote) {
          resolvedRemote = yield* resolvePrimaryRemoteName(cwd).pipe(
            Effect.orElseSucceed(() => undefined),
          );
        }
      }
      if (!resolvedRemote) return;
      const key = `${gitCommonDir}\0${resolvedRemote}`;
      cooldown.bump(key);
      yield* invalidateStatusRemoteCache({ gitCommonDir, remoteName: resolvedRemote });
    });

  const buildRemoteAuthGitError = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly result: GitVcsDriver.ExecuteGitResult;
    readonly direction: "push" | "fetch";
    readonly remoteName?: string | undefined;
    readonly fallbackDetail?: string | undefined;
    readonly previousAttemptFailed?: boolean | undefined;
  }) {
    const resolvedTarget = yield* resolveRemoteAuthTarget({
      cwd: input.cwd,
      direction: input.direction,
      ...(input.remoteName ? { remoteName: input.remoteName } : {}),
    });
    const stage1 = classifyRemoteAuthStage1(input.result.stderr, input.direction, {
      multiPushUrl: resolvedTarget?.multiPushUrl ?? false,
    });
    const reason = stage1?.reason ?? classifyGitFailure(input.result.stderr);
    let remoteAuth: GitRemoteAuthMetadata | undefined;
    if (stage1 && resolvedTarget) {
      const parsedUrl = parseRemoteUrlForAuth(resolvedTarget.effectiveUrl);
      if (parsedUrl) {
        const hostConfig = yield* readHostCredentialConfig(parsedUrl).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
        );
        const sshKeyHint =
          stage1.kind === "ssh_publickey_denied" ? yield* readDefaultSshPublicKeyHint() : undefined;
        remoteAuth =
          buildSanitizedRemoteAuthMetadata({
            stage1,
            parsedUrl,
            hostConfig,
            remoteName: resolvedTarget.remoteName,
            ...(input.previousAttemptFailed ? { previousAttemptFailed: true } : {}),
            ...sshKeyHint,
          }) ?? undefined;
      }
    }
    const detail =
      stage1?.kind === "protected_branch"
        ? "The remote rejected the push because the target branch is protected."
        : stage1?.kind === "permission_denied"
          ? "The remote rejected the request because your account lacks write or repository permissions."
          : stage1?.kind === "ssh_publickey_denied"
            ? "Git could not authenticate with the remote using your SSH key. Check your SSH key or ssh-agent setup, then retry."
            : (input.fallbackDetail ?? gitFailureDetail(reason));
    return new GitCommandError({
      ...gitCommandContext({ operation: input.operation, cwd: input.cwd, args: input.args }),
      ...(reason === null ? {} : { reason }),
      detail,
      ...(remoteAuth ? { remoteAuth } : {}),
      ...(input.result.exitCode === null ? {} : { exitCode: input.result.exitCode }),
      stdoutLength: input.result.stdout.length,
      stderrLength: input.result.stderr.length,
    });
  });

  const executeRemotePushCommand = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    remoteName: string | undefined,
    execOptions?: GitVcsDriver.GitRemoteExecutionOptions,
  ) {
    const result = yield* executeGitWithStableDiagnostics(operation, cwd, args, {
      timeoutMs: execOptions?.timeoutMs ?? FETCH_REMOTE_TIMEOUT_MS,
      pushes: true,
      allowNonZeroExit: true,
      ...(execOptions?.gitArgsPrefix ? { gitArgsPrefix: execOptions.gitArgsPrefix } : {}),
      env: remoteInteractiveEnv(execOptions),
    });
    if (result.exitCode === 0) {
      if (!(yield* GitVcsDriver.BackgroundGitWork)) {
        yield* bumpStatusRefreshCooldownGeneration(cwd, remoteName).pipe(Effect.ignore);
      }
      return;
    }
    return yield* yield* buildRemoteAuthGitError({
      operation,
      cwd,
      args,
      result,
      direction: "push",
      remoteName,
      previousAttemptFailed: execOptions?.previousRemoteAuthAttemptFailed,
    });
  });

  const executeGitFetchWithRetry = Effect.fn("GitVcsDriver.executeGitFetchWithRetry")(function* (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions,
  ) {
    const hostEnv = yield* HostProcess.Environment;
    const lowSpeedLimitEnv = gitConfigEnv(
      { ...hostEnv, ...options.env },
      "http.lowSpeedLimit",
      FETCH_REMOTE_LOW_SPEED_BYTES_PER_SECOND,
      hostPlatform,
    );
    const stallBoundedEnv = {
      ...options.env,
      ...lowSpeedLimitEnv,
      ...gitConfigEnv(
        { ...hostEnv, ...options.env, ...lowSpeedLimitEnv },
        "http.lowSpeedTime",
        FETCH_REMOTE_LOW_SPEED_SECONDS,
        hostPlatform,
      ),
    };
    const run = (env: NodeJS.ProcessEnv) =>
      executeGitWithStableDiagnostics(operation, cwd, args, {
        ...options,
        env,
        allowNonZeroExit: true,
      });
    return yield* run(stallBoundedEnv).pipe(
      Effect.flatMap((result) => {
        if (result.exitCode === 0) return Effect.succeed(result);
        if (
          isRefLockFailure(result.stderr) ||
          isHttpTransferFailure(result.stderr) ||
          isSshConnectionDrop(result.stderr)
        ) {
          return run(options.env ?? {});
        }
        return Effect.succeed(result);
      }),
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      const args = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        input.overrideRemoteUrl ?? input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ];
      const result = yield* executeGitFetchWithRetry(
        "GitVcsDriver.fetchRemoteTrackingBranch",
        input.cwd,
        args,
        {
          timeoutMs: input.timeoutMs ?? FETCH_REMOTE_TIMEOUT_MS,
          ...(input.gitArgsPrefix ? { gitArgsPrefix: input.gitArgsPrefix } : {}),
          env: remoteInteractiveEnv(input),
        },
      );
      if (result.exitCode === 0) {
        if (!(yield* GitVcsDriver.BackgroundGitWork)) {
          yield* bumpStatusRefreshCooldownGeneration(input.cwd, input.remoteName).pipe(
            Effect.ignore,
          );
        }
        return;
      }
      return yield* yield* buildRemoteAuthGitError({
        operation: "GitVcsDriver.fetchRemoteTrackingBranch",
        cwd: input.cwd,
        args,
        result,
        direction: "fetch",
        remoteName: input.remoteName,
        fallbackDetail: fetchFailureDetail(result.stderr),
        previousAttemptFailed: input.previousRemoteAuthAttemptFailed,
      });
    });

  const resolvePinnedPushSource = Effect.fnUntraced(function* (
    cwd: string,
    source: string,
    options?: GitVcsDriver.GitRemoteExecutionOptions,
  ) {
    if (!options?.overrideRemoteUrl) {
      return { pushSource: source, pushedSha: null as string | null };
    }
    const pinnedSha = yield* runGitStdout(
      "GitVcsDriver.pushCurrentBranch.resolvePushSha",
      cwd,
      ["rev-parse", "--verify", "--quiet", `${source}^{commit}`],
      true,
    ).pipe(
      Effect.map((stdout) => stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
    if (!/^[0-9a-f]{40,64}$/i.test(pinnedSha)) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: `Could not resolve commit SHA for ${source}. Nothing was pushed.`,
      });
    }
    return { pushSource: pinnedSha, pushedSha: pinnedSha };
  });

  const syncRemoteTrackingAfterOverridePush = Effect.fnUntraced(function* (
    cwd: string,
    remoteName: string,
    remoteBranch: string,
    pushedSha: string | null,
    options?: GitVcsDriver.GitRemoteExecutionOptions,
  ) {
    if (!options?.overrideRemoteUrl || !pushedSha) return;
    if (!(yield* pushesOnlyToFetchUrl(cwd, remoteName).pipe(Effect.orElseSucceed(() => false)))) {
      return;
    }
    const fetchRefspecs = yield* runGitStdout(
      "GitVcsDriver.pushCurrentBranch.fetchRefspecs",
      cwd,
      ["config", "--get-all", `remote.${remoteName}.fetch`],
      true,
    ).pipe(
      Effect.map((stdout) =>
        stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      ),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
    const trackingRefs = resolveRemoteTrackingRefsForPush(remoteBranch, fetchRefspecs);
    for (const trackingRef of trackingRefs) {
      yield* runGitStdout(
        "GitVcsDriver.pushCurrentBranch.syncTrackingRef",
        cwd,
        ["update-ref", "--", trackingRef, pushedSha],
        true,
      ).pipe(Effect.ignore);
    }
  });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const details = yield* readStatusDetailsRemote(cwd, { includeAheadOfDefault: false }, true);
    if (options?.expectedBranch !== undefined && details.branch !== options.expectedBranch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: `${options.expectedBranch} is no longer checked out at ${cwd}. Nothing was pushed.`,
      });
    }
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    const source = details.branch ? `refs/heads/${details.branch}` : "HEAD";
    const requestedRemoteName = options?.remoteName || null;
    if (requestedRemoteName) {
      if (
        options?.expectedRemoteName !== undefined &&
        requestedRemoteName !== options.expectedRemoteName
      ) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "The push target remote changed before execution. Nothing was pushed.",
        });
      }
      const publishBranch = resolvePublishBranchName(branch, requestedRemoteName);
      if (
        options?.expectedPushBranch !== undefined &&
        publishBranch !== options.expectedPushBranch
      ) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "The push target branch changed before execution. Nothing was pushed.",
        });
      }
      const pushTarget = options?.overrideRemoteUrl ?? requestedRemoteName;
      const { pushSource, pushedSha } = yield* resolvePinnedPushSource(cwd, source, options);
      yield* executeRemotePushCommand(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        ["push", "--", pushTarget, `${pushSource}:refs/heads/${publishBranch}`],
        requestedRemoteName,
        options,
      );
      yield* syncRemoteTrackingAfterOverridePush(
        cwd,
        requestedRemoteName,
        publishBranch,
        pushedSha,
        options,
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${requestedRemoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, requestedRemoteName, publishBranch),
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    const destination = yield* resolvePushDestination(cwd, branch, details.hasUpstream);
    if (options?.expectedRemoteName !== undefined) {
      if (destination?.remoteName !== options.expectedRemoteName) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "The push target remote changed before execution. Nothing was pushed.",
        });
      }
    }
    if (options?.expectedPushBranch !== undefined) {
      if (destination?.branchName !== options.expectedPushBranch) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "The push target branch changed before execution. Nothing was pushed.",
        });
      }
    }
    if (hasNoLocalDelta && details.hasUpstream) {
      if (!destination?.pushRemote) {
        if (
          !destination ||
          (destination.upstream?.remoteName !== "." &&
            (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName)) &&
            (destination.publishes ||
              !(yield* remoteBranchGone(cwd, destination.remoteName, destination.branchName))))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          };
        }
      } else {
        const { pushRemote, branchName } = destination;
        const pushRemoteRef = `${pushRemote}/${branchName}`;
        const pushRemoteHasHead =
          (yield* pushesOnlyToFetchUrl(cwd, pushRemote)) &&
          (yield* fetchRemoteTrackingBranch({
            cwd,
            remoteName: pushRemote,
            remoteBranch: branchName,
            ...(options?.nonInteractive !== undefined
              ? { nonInteractive: options.nonInteractive }
              : {}),
            ...(options?.allowInteractiveCredentialHelper !== undefined
              ? { allowInteractiveCredentialHelper: options.allowInteractiveCredentialHelper }
              : {}),
            ...(options?.gitArgsPrefix ? { gitArgsPrefix: options.gitArgsPrefix } : {}),
            ...(options?.env ? { env: options.env } : {}),
            ...(options?.overrideRemoteUrl ? { overrideRemoteUrl: options.overrideRemoteUrl } : {}),
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          }).pipe(
            Effect.andThen(remoteRefContainsHead(cwd, pushRemoteRef, source)),
            Effect.orElseSucceed(() => false),
          ));
        if (pushRemoteHasHead) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            upstreamBranch: pushRemoteRef,
            pushRemote,
          };
        }
      }
    } else if (hasNoLocalDelta) {
      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (comparableBaseBranch) {
        if (!destination) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        if (
          (yield* remoteRefContainsHead(
            cwd,
            `${destination.remoteName}/${destination.branchName}`,
            source,
          )) &&
          (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName)) &&
          !(yield* remoteBranchGone(cwd, destination.remoteName, destination.branchName))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (
      !destination &&
      (!details.hasUpstream || (yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".")
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push because no git remote is configured for this repository.",
      });
    }

    if (destination?.publishes) {
      const { remoteName, branchName: publishBranch, upstream } = destination;
      if (upstream && (yield* readBranchBase(cwd, branch)) === null) {
        yield* writeConfigValue({
          cwd,
          key: branchBaseConfigKey(branch),
          value: upstream.branchName,
        });
        if (!(yield* readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`))) {
          yield* writeConfigValue({
            cwd,
            key: `branch.${branch}.t3-merge-base-ref`,
            value:
              upstream.remoteName === "."
                ? `refs/heads/${upstream.branchName}`
                : `refs/remotes/${upstream.upstreamRef}`,
          });
        }
      }
      const pushTarget = options?.overrideRemoteUrl ?? remoteName;
      const { pushSource, pushedSha } = yield* resolvePinnedPushSource(cwd, source, options);
      yield* executeRemotePushCommand(
        upstream
          ? "GitVcsDriver.pushCurrentBranch.pushOwnBranch"
          : "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        ["push", "--", pushTarget, `${pushSource}:refs/heads/${publishBranch}`],
        remoteName,
        options,
      );
      yield* syncRemoteTrackingAfterOverridePush(
        cwd,
        remoteName,
        publishBranch,
        pushedSha,
        options,
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${remoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, publishBranch),
      };
    }

    if (destination?.upstream) {
      const pushTarget = options?.overrideRemoteUrl ?? destination.remoteName;
      const { pushSource, pushedSha } = yield* resolvePinnedPushSource(cwd, source, options);
      yield* executeRemotePushCommand(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        ["push", "--", pushTarget, `${pushSource}:refs/heads/${destination.branchName}`],
        destination.remoteName,
        options,
      );
      yield* syncRemoteTrackingAfterOverridePush(
        cwd,
        destination.remoteName,
        destination.branchName,
        pushedSha,
        options,
      );
      return {
        status: "pushed" as const,
        branch,
        ...(destination.pushRemote
          ? {
              upstreamBranch: `${destination.remoteName}/${destination.branchName}`,
              pushRemote: destination.pushRemote,
            }
          : { upstreamBranch: destination.upstream.upstreamRef }),
        setUpstream: false,
      };
    }

    if (
      options?.expectedBranch !== undefined ||
      options?.expectedRemoteName !== undefined ||
      options?.expectedPushBranch !== undefined
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: `Could not resolve where to push ${options.expectedBranch ?? branch}. Nothing was pushed.`,
      });
    }
    yield* executeRemotePushCommand(
      "GitVcsDriver.pushCurrentBranch.push",
      cwd,
      ["push"],
      undefined,
      options,
    );
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd, execOptions) {
    const [refName, currentUpstreamRef] = yield* Effect.all(
      [
        readCurrentBranch("GitVcsDriver.pullCurrentBranch.branch", cwd),
        readCurrentUpstreamRef(cwd),
      ],
      { concurrency: 2 },
    );
    let upstreamRef = currentUpstreamRef;
    const [configuredRemote, mergeRefs] = refName
      ? yield* Effect.all([
          readConfigValue(cwd, `branch.${refName}.remote`),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.mergeRefs",
            cwd,
            ["config", "--get-all", `branch.${refName}.merge`],
            true,
          ).pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout).split("\n").filter(Boolean))),
        ])
      : ([null, [] as string[]] as const);
    const mergeRef = mergeRefs[0] ?? null;
    if (upstreamRef === null && refName) {
      const mergeBranch = mergeRef?.replace(/^refs\/heads\//, "");
      if (configuredRemote && mergeBranch) {
        upstreamRef = configuredRemote === "." ? mergeBranch : `${configuredRemote}/${mergeBranch}`;
      }
    }
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Cannot pull from detached HEAD.",
      });
    }
    if (execOptions?.expectedBranch !== undefined && refName !== execOptions.expectedBranch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: `${execOptions.expectedBranch} is no longer checked out at ${cwd}. Nothing was pulled.`,
      });
    }
    if (upstreamRef === null) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Current branch has no upstream configured. Push with upstream first.",
      });
    }
    const remote = configuredRemote;
    if (
      execOptions?.expectedRemoteName !== undefined &&
      remote !== execOptions.expectedRemoteName
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "The pull upstream remote changed before execution. Nothing was pulled.",
      });
    }
    if (
      execOptions?.expectedUpstreamMergeRef !== undefined &&
      mergeRef !== execOptions.expectedUpstreamMergeRef
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "The pull upstream branch changed before execution. Nothing was pulled.",
      });
    }
    let fetchedUpstreamOnly = false;
    if (remote) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const pending = statusFetches.get(`${gitCommonDir}\0${remote}`);
      if (pending) {
        const claimed = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (pending.state.phase !== "queued") return false;
            pending.state.phase = "claimed";
            yield* Effect.addFinalizer((exit) =>
              Deferred.succeed(
                pending.state.finished,
                Exit.isSuccess(exit) && !fetchedUpstreamOnly,
              ),
            );
            yield* Deferred.succeed(pending.state.claimed, undefined);
            return true;
          }),
        );
        if (!claimed) yield* Fiber.await(pending.fiber);
      }
    }
    const beforeSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.beforeSha",
      cwd,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    const fetchOptions: ExecuteGitOptions = {
      timeoutMs: execOptions?.timeoutMs ?? FETCH_REMOTE_TIMEOUT_MS,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
      ...(execOptions?.gitArgsPrefix ? { gitArgsPrefix: execOptions.gitArgsPrefix } : {}),
      env: remoteInteractiveEnv(execOptions),
    };

    const extractFetchedShaForMergeRef = (content: string, ref: string): string | null => {
      const normalized = ref.trim();
      if (normalized.length === 0) return null;
      const expectedPrefixes = normalized.startsWith("refs/heads/")
        ? [`branch '${normalized.slice("refs/heads/".length)}' of `, `'${normalized}' of `]
        : normalized.startsWith("refs/tags/")
          ? [`tag '${normalized.slice("refs/tags/".length)}' of `, `'${normalized}' of `]
          : normalized.startsWith("refs/")
            ? [`'${normalized}' of `]
            : [`branch '${normalized}' of `, `'${normalized}' of `];
      const matchedShas = new Set<string>();
      for (const line of content.split(/\r?\n/)) {
        if (line.length === 0) continue;
        const [oid = "", , desc = ""] = line.split("\t");
        if (!/^[0-9a-f]{40,64}$/i.test(oid)) continue;
        if (expectedPrefixes.some((prefix) => desc.startsWith(prefix))) {
          matchedShas.add(oid.toLowerCase());
        }
      }
      if (matchedShas.size !== 1) return null;
      return [...matchedShas][0] ?? null;
    };

    const readFetchHeadShaForMergeRef = Effect.fnUntraced(function* (ref: string | null) {
      if (!ref) return null;
      const fetchHeadPath = yield* runGitStdout(
        "GitVcsDriver.pullCurrentBranch.fetchHeadPath",
        cwd,
        ["rev-parse", "--git-path", "FETCH_HEAD"],
        true,
      ).pipe(
        Effect.map((stdout) => path.resolve(cwd, stdout.trim())),
        Effect.orElseSucceed(() => null),
      );
      if (!fetchHeadPath) return null;
      const fetchHeadContent = yield* fileSystem
        .readFileString(fetchHeadPath)
        .pipe(Effect.orElseSucceed(() => ""));
      return extractFetchedShaForMergeRef(fetchHeadContent, ref);
    });

    if (remote && remote !== ".") {
      const fetchTarget = execOptions?.overrideRemoteUrl ?? remote;
      const overrideFetchRefspecs = execOptions?.overrideRemoteUrl
        ? yield* runGitStdout(
            "GitVcsDriver.pullCurrentBranch.fetchRefspecs",
            cwd,
            ["config", "--get-all", `remote.${remote}.fetch`],
            true,
          ).pipe(
            Effect.map((stdout) =>
              stdout
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean),
            ),
            Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
          )
        : [];
      let fetchArgs: ReadonlyArray<string> = execOptions?.overrideRemoteUrl
        ? overrideFetchRefspecs.length > 0
          ? ["fetch", "--", fetchTarget, ...overrideFetchRefspecs]
          : mergeRef
            ? ((fetchedUpstreamOnly = true), ["fetch", "--", fetchTarget, mergeRef])
            : ["fetch", "--", fetchTarget]
        : ["fetch", "--", remote];
      let fetchResult = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pullCurrentBranch.fetch",
        cwd,
        fetchArgs,
        fetchOptions,
      );
      if (fetchResult.exitCode !== 0 && isRefLockFailure(fetchResult.stderr)) {
        const [retryRemote, retryMergeRefs, currentBranch, currentSha] = yield* Effect.all([
          readConfigValue(cwd, `branch.${refName}.remote`),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.mergeRefs",
            cwd,
            ["config", "--get-all", `branch.${refName}.merge`],
            true,
          ).pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout).split("\n").filter(Boolean))),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.currentBranch",
            cwd,
            ["symbolic-ref", "--quiet", "HEAD"],
            true,
          ).pipe(Effect.map(branchNameFromHeadRef)),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.currentSha",
            cwd,
            ["rev-parse", "--verify", "--quiet", "HEAD"],
            true,
          ).pipe(Effect.map((stdout) => stdout.trim())),
        ]);
        const [retryMergeRef] = retryMergeRefs;
        const targetDrifted =
          retryRemote !== remote ||
          retryMergeRef !== mergeRef ||
          currentBranch !== refName ||
          currentSha !== beforeSha;
        if (targetDrifted) {
          return yield* new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.pullCurrentBranch.pull",
              cwd,
              args: fetchArgs,
            }),
            detail: "The pull target changed before retry. Nothing was pulled.",
          });
        }
        if (retryRemote === remote && retryMergeRef && retryMergeRefs.length === 1) {
          fetchArgs = ["fetch", "--", fetchTarget, retryMergeRef];
          fetchedUpstreamOnly = true;
          fetchResult = yield* executeGitWithStableDiagnostics(
            "GitVcsDriver.pullCurrentBranch.fetch",
            cwd,
            fetchArgs,
            fetchOptions,
          );
        }
      }
      if (fetchResult.exitCode !== 0) {
        return yield* yield* buildRemoteAuthGitError({
          operation: "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          args: fetchArgs,
          result: fetchResult,
          direction: "fetch",
          remoteName: remote,
          fallbackDetail: pullFailureDetail(fetchResult.stderr),
          previousAttemptFailed: execOptions?.previousRemoteAuthAttemptFailed,
        });
      }
      if (!(yield* GitVcsDriver.BackgroundGitWork)) {
        yield* bumpStatusRefreshCooldownGeneration(cwd, remote).pipe(Effect.ignore);
      }

      let fetchedCommitSha = yield* readFetchHeadShaForMergeRef(mergeRef);
      if (fetchedCommitSha === null && !fetchedUpstreamOnly && mergeRef) {
        fetchedUpstreamOnly = true;
        const fallbackFetchArgs = ["fetch", "--", fetchTarget, mergeRef];
        const fallbackResult = yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.pullCurrentBranch.fetch",
          cwd,
          fallbackFetchArgs,
          fetchOptions,
        );
        if (fallbackResult.exitCode !== 0) {
          return yield* yield* buildRemoteAuthGitError({
            operation: "GitVcsDriver.pullCurrentBranch.pull",
            cwd,
            args: fallbackFetchArgs,
            result: fallbackResult,
            direction: "fetch",
            remoteName: remote,
            fallbackDetail: pullFailureDetail(fallbackResult.stderr),
            previousAttemptFailed: execOptions?.previousRemoteAuthAttemptFailed,
          });
        }
        fetchedCommitSha = yield* readFetchHeadShaForMergeRef(mergeRef);
      }

      if (!fetchedCommitSha) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pullCurrentBranch.pull",
            cwd,
            args: ["merge", "--ff-only"],
          }),
          detail:
            "Could not verify the fetched commit for the pinned upstream target. Nothing was pulled.",
        });
      }

      const [liveRemote, liveMergeRefs, liveBranch, liveHeadSha, verifiedFetchedCommit] =
        yield* Effect.all([
          readConfigValue(cwd, `branch.${refName}.remote`),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.liveMergeRefs",
            cwd,
            ["config", "--get-all", `branch.${refName}.merge`],
            true,
          ).pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout).split("\n").filter(Boolean))),
          readCurrentBranch("GitVcsDriver.pullCurrentBranch.liveBranch", cwd),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.liveHeadSha",
            cwd,
            ["rev-parse", "--verify", "--quiet", "HEAD"],
            true,
          ).pipe(Effect.map((stdout) => stdout.trim())),
          runGitStdout(
            "GitVcsDriver.pullCurrentBranch.verifyFetchedCommit",
            cwd,
            ["rev-parse", "--verify", "--quiet", `${fetchedCommitSha}^{commit}`],
            true,
          ).pipe(Effect.map((stdout) => stdout.trim())),
        ]);
      const [liveMergeRef = null] = liveMergeRefs;
      if (
        liveBranch !== refName ||
        liveHeadSha !== beforeSha ||
        liveRemote !== remote ||
        liveMergeRef !== mergeRef ||
        (mergeRefs.length === 1 && liveMergeRefs.length !== 1)
      ) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pullCurrentBranch.pull",
            cwd,
            args: ["merge", "--ff-only", fetchedCommitSha],
          }),
          detail:
            "The pull branch or upstream configuration changed during fetch. Nothing was pulled.",
        });
      }
      if (!/^[0-9a-f]{40,64}$/i.test(verifiedFetchedCommit)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pullCurrentBranch.pull",
            cwd,
            args: ["merge", "--ff-only", fetchedCommitSha],
          }),
          detail: "The fetched upstream commit could not be resolved locally. Nothing was pulled.",
        });
      }

      if (execOptions?.onBeforeLocalCheckout) {
        yield* execOptions.onBeforeLocalCheckout;
      }
      const mergeArgs = ["merge", "--ff-only", verifiedFetchedCommit];
      const mergeResult = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pullCurrentBranch.pull",
        cwd,
        mergeArgs,
        {
          timeoutMs: null,
          appendTruncationMarker: true,
          allowNonZeroExit: true,
        },
      );
      if (mergeResult.exitCode !== 0) {
        const reason = classifyGitFailure(mergeResult.stderr);
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pullCurrentBranch.pull",
            cwd,
            args: mergeArgs,
          }),
          ...(reason === null ? {} : { reason }),
          detail: pullFailureDetail(mergeResult.stderr),
          exitCode: mergeResult.exitCode,
          stdoutLength: mergeResult.stdout.length,
          stderrLength: mergeResult.stderr.length,
        });
      }
      const submoduleRecurse = yield* runGitStdout(
        "GitVcsDriver.pullCurrentBranch.submoduleRecurse",
        cwd,
        ["config", "--type=bool", "submodule.recurse"],
        true,
      ).pipe(
        Effect.map((stdout) => stdout.trim().toLowerCase() === "true"),
        Effect.orElseSucceed(() => false),
      );
      if (submoduleRecurse) {
        const submoduleUpdateArgs = ["submodule", "update", "--recursive"];
        const submoduleUpdateResult = yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          submoduleUpdateArgs,
          {
            timeoutMs: null,
            appendTruncationMarker: true,
            allowNonZeroExit: true,
            env: remoteInteractiveEnv(execOptions),
          },
        );
        if (submoduleUpdateResult.exitCode !== 0) {
          const reason = classifyGitFailure(submoduleUpdateResult.stderr);
          return yield* new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.pullCurrentBranch.pull",
              cwd,
              args: submoduleUpdateArgs,
            }),
            ...(reason === null ? {} : { reason }),
            detail: pullFailureDetail(submoduleUpdateResult.stderr),
            exitCode: submoduleUpdateResult.exitCode,
            stdoutLength: submoduleUpdateResult.stdout.length,
            stderrLength: submoduleUpdateResult.stderr.length,
          });
        }
      }
    } else {
      const options: ExecuteGitOptions = {
        timeoutMs: null,
        appendTruncationMarker: true,
        allowNonZeroExit: true,
        ...(execOptions?.gitArgsPrefix ? { gitArgsPrefix: execOptions.gitArgsPrefix } : {}),
        env: remoteInteractiveEnv(execOptions),
      };
      if (execOptions?.onBeforeLocalCheckout) {
        yield* execOptions.onBeforeLocalCheckout;
      }
      const args = ["pull", "--ff-only"];
      const result = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pullCurrentBranch.pull",
        cwd,
        args,
        options,
      );
      if (result.exitCode !== 0) {
        return yield* yield* buildRemoteAuthGitError({
          operation: "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          args,
          result,
          direction: "fetch",
          remoteName: remote ?? undefined,
          fallbackDetail: pullFailureDetail(result.stderr),
          previousAttemptFailed: execOptions?.previousRemoteAuthAttemptFailed,
        });
      }
      if (!(yield* GitVcsDriver.BackgroundGitWork)) {
        yield* bumpStatusRefreshCooldownGeneration(cwd, remote ?? undefined).pipe(Effect.ignore);
      }
    }
    const afterSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.afterSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    return {
      status:
        beforeSha.length > 0 && beforeSha === afterSha
          ? ("skipped_up_to_date" as const)
          : ("pulled" as const),
      refName,
      upstreamRef,
    };
  }, Effect.scoped);

  return {
    resolveRemoteAuthTarget,
    bumpStatusRefreshCooldownGeneration,
    pushCurrentBranch,
    pullCurrentBranch,
    fetchRemoteTrackingBranch,
    executeGitFetchWithRetry,
  };
};
