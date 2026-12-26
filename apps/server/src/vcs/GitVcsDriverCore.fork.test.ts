import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeNonRepositoryHandle = () =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(128) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.encodeText(Stream.make("fatal: not a git repository")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const initRepoWithCommit = (
  cwd: string,
): Effect.Effect<
  { readonly initialBranch: string },
  GitCommandError | PlatformError.PlatformError,
  GitVcsDriver.GitVcsDriver | FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* fs.writeFileString(`${cwd}/README.md`, "# test\n");
    yield* git(cwd, ["add", "README.md"]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
    return { initialBranch: yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]) };
  });

const cloneBehindRemote = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* makeTmpDir();
  const remote = yield* makeTmpDir("git-vcs-driver-remote-");
  const updater = yield* makeTmpDir("git-vcs-driver-updater-");
  yield* git(cwd, ["init"]);
  yield* git(cwd, ["config", "user.email", "test@test.com"]);
  yield* git(cwd, ["config", "user.name", "Test"]);
  yield* fs.writeFileString(`${cwd}/README.md`, "# test\n");
  yield* git(cwd, ["add", "README.md"]);
  yield* git(cwd, ["commit", "-m", "initial commit"]);
  const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
  yield* git(remote, ["init", "--bare"]);
  yield* git(cwd, ["remote", "add", "origin", remote]);
  yield* git(cwd, ["push", "-u", "origin", initialBranch]);
  yield* git(updater, ["clone", remote, "."]);
  yield* git(updater, ["config", "user.email", "test@test.com"]);
  yield* git(updater, ["config", "user.name", "Test"]);
  yield* fs.writeFileString(`${updater}/remote.txt`, "remote\n");
  yield* git(updater, ["add", "remote.txt"]);
  yield* git(updater, ["commit", "-m", "remote commit"]);
  yield* git(updater, ["push", "origin", initialBranch]);
  return { cwd, remote, updater, initialBranch };
});

describe("pullCurrentBranch fork", () => {
  it.effect(
    "fails cleanly instead of merging a stale tracking ref when the remote upstream branch was deleted",
    () =>
      Effect.gen(function* () {
        const driver = yield* makeGitVcsDriverCore();
        const { cwd, remote, initialBranch } = yield* cloneBehindRemote;
        // Pull once so local origin/<branch> is populated and HEAD is in sync with local tracking ref.
        const initialPull = yield* driver.pullCurrentBranch(cwd);
        assert.equal(initialPull.status, "pulled");

        // Delete the upstream branch directly on the remote without pruning local origin/<branch>.
        yield* git(remote, [
          "--git-dir",
          remote,
          "update-ref",
          "-d",
          `refs/heads/${initialBranch}`,
        ]);
        // Confirm stale local remote-tracking ref still exists before pulling.
        const staleTracking = yield* git(cwd, [
          "rev-parse",
          "--verify",
          `refs/remotes/origin/${initialBranch}`,
        ]);
        assert.isAbove(staleTracking.trim().length, 0);

        const err = yield* Effect.flip(driver.pullCurrentBranch(cwd));
        assert.equal(err.operation, "GitVcsDriver.pullCurrentBranch.pull");
      }).pipe(Effect.provide(layerTest)),
  );
});

it.layer(layerTest)("GitVcsDriver fork remote and pull extensions", (it) => {
  it.effect(
    "drops stale background status fetch failures when foreground cooldownGen advances",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir("git-cooldowngen-local-");
          const bareRemote = yield* makeTmpDir("git-cooldowngen-bare-");
          yield* initRepoWithCommit(cwd);
          yield* git(bareRemote, ["init", "--bare", "--initial-branch=main", "--template="]);
          yield* git(cwd, ["push", bareRemote, "main:main"]);
          yield* git(cwd, ["remote", "add", "origin", bareRemote]);
          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["config", "branch.main.remote", "origin"]);
          yield* git(cwd, ["config", "branch.main.merge", "refs/heads/main"]);

          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const firstFetchStarted = yield* Deferred.make<void>();
          const releaseFirstFetch = yield* Deferred.make<void>();
          let fetchCalls = 0;

          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("fetch") &&
                command.args.includes("--no-write-fetch-head")
              ) {
                fetchCalls += 1;
                if (fetchCalls === 1) {
                  yield* Deferred.succeed(firstFetchStarted, undefined);
                  yield* Deferred.await(releaseFirstFetch);
                  return ChildProcessSpawner.makeHandle({
                    ...makeNonRepositoryHandle(),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
                    stderr: Stream.encodeText(Stream.make("fatal: Authentication failed")),
                  });
                }
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const bgFiber = yield* driver
            .statusDetailsRemote(cwd)
            .pipe(
              Effect.provideService(GitVcsDriver.AwaitStatusFetch, true),
              Effect.forkChild({ startImmediately: true }),
            );
          yield* Deferred.await(firstFetchStarted);
          yield* driver.bumpStatusRefreshCooldownGeneration(cwd, "origin");
          yield* Deferred.succeed(releaseFirstFetch, undefined);
          yield* Fiber.join(bgFiber);

          // Stale background failure (bgFetchGen < cooldownGen) must NOT poison statusRemoteRefreshFailures
          yield* driver
            .statusDetailsRemote(cwd)
            .pipe(Effect.provideService(GitVcsDriver.AwaitStatusFetch, true));
          assert.strictEqual(fetchCalls, 2);
        }),
      ),
  );

  it.effect(
    "CE-09: foreground fetchRemoteTrackingBranch success advances cooldownGen so in-flight stale background failure does not trigger false cooldown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir("git-ce09-fg-local-");
          const bareRemote = yield* makeTmpDir("git-ce09-fg-bare-");
          yield* initRepoWithCommit(cwd);
          yield* git(bareRemote, ["init", "--bare", "--initial-branch=main", "--template="]);
          yield* git(cwd, ["push", bareRemote, "main:main"]);
          yield* git(cwd, ["remote", "add", "origin", bareRemote]);
          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["config", "branch.main.remote", "origin"]);
          yield* git(cwd, ["config", "branch.main.merge", "refs/heads/main"]);

          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const bgFetchStarted = yield* Deferred.make<void>();
          const releaseBgFetch = yield* Deferred.make<void>();
          let backgroundFetches = 0;

          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("fetch") &&
                command.args.includes("--no-write-fetch-head")
              ) {
                backgroundFetches += 1;
                if (backgroundFetches === 1) {
                  yield* Deferred.succeed(bgFetchStarted, undefined);
                  yield* Deferred.await(releaseBgFetch);
                  return ChildProcessSpawner.makeHandle({
                    ...makeNonRepositoryHandle(),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
                    stderr: Stream.encodeText(Stream.make("fatal: Authentication failed")),
                  });
                }
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const bgFiber = yield* driver
            .statusDetailsRemote(cwd)
            .pipe(
              Effect.provideService(GitVcsDriver.AwaitStatusFetch, true),
              Effect.forkChild({ startImmediately: true }),
            );
          yield* Deferred.await(bgFetchStarted);

          // Real foreground authenticated fetch succeeds while bgFiber is in-flight -> advances cooldownGen
          yield* driver.fetchRemoteTrackingBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: "main",
          });

          yield* Deferred.succeed(releaseBgFetch, undefined);
          yield* Fiber.join(bgFiber);

          // Subsequent statusDetailsRemote must immediately re-fetch instead of hitting 30s..15m cooldown
          yield* driver
            .statusDetailsRemote(cwd)
            .pipe(Effect.provideService(GitVcsDriver.AwaitStatusFetch, true));
          assert.strictEqual(backgroundFetches, 2);
        }),
      ),
  );

  it.effect(
    "pullCurrentBranch rejects ref-lock retry drift, merges exact FETCH_HEAD SHA despite mutated upstream ref, and rejects post-fetch config drift",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pull-bind-" });
          const bareDir = path.join(tmp, "bare.git");
          const seedDir = path.join(tmp, "seed");
          const cwd = path.join(tmp, "local");

          const runRaw = (dir: string, args: ReadonlyArray<string>) =>
            Effect.scoped(
              delegate.spawn(ChildProcess.make("git", [...args], { cwd: dir })).pipe(
                Effect.flatMap((h) =>
                  Effect.all([Stream.decodeText(h.stdout).pipe(Stream.mkString), h.exitCode], {
                    concurrency: "unbounded",
                  }),
                ),
                Effect.map(([out]) => out.trim()),
              ),
            ).pipe(Effect.orDie);

          yield* runRaw(tmp, ["init", "--bare", "--initial-branch=main", bareDir]);
          yield* runRaw(tmp, ["clone", bareDir, seedDir]);
          yield* runRaw(seedDir, ["config", "user.name", "Tester"]);
          yield* runRaw(seedDir, ["config", "user.email", "tester@example.invalid"]);
          yield* fs.writeFileString(path.join(seedDir, "a.txt"), "base\n");
          yield* runRaw(seedDir, ["add", "a.txt"]);
          yield* runRaw(seedDir, ["commit", "-m", "base"]);
          yield* runRaw(seedDir, ["push", "-u", "origin", "main"]);
          yield* runRaw(tmp, ["clone", bareDir, cwd]);
          const baseSha = yield* runRaw(cwd, ["rev-parse", "HEAD"]);

          // Advance remote main to expectedSha, and create a separate rogue branch commit rogueSha
          yield* fs.writeFileString(path.join(seedDir, "a.txt"), "expected-main\n");
          yield* runRaw(seedDir, ["commit", "-am", "expected main"]);
          yield* runRaw(seedDir, ["push", "origin", "main"]);
          const expectedSha = yield* runRaw(seedDir, ["rev-parse", "HEAD"]);

          yield* runRaw(seedDir, ["checkout", "-b", "rogue", baseSha]);
          yield* fs.writeFileString(path.join(seedDir, "a.txt"), "rogue-branch\n");
          yield* runRaw(seedDir, ["commit", "-am", "rogue"]);
          yield* runRaw(seedDir, ["push", "origin", "rogue"]);
          const rogueSha = yield* runRaw(seedDir, ["rev-parse", "HEAD"]);

          // (1) Ref-lock retry rejects when branch.main.merge drifts before retry
          let firstFetchDrifted = false;
          const driftOnRefLockSpawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("fetch") &&
                !firstFetchDrifted
              ) {
                firstFetchDrifted = true;
                yield* runRaw(cwd, ["config", "branch.main.merge", "refs/heads/rogue"]);
                return yield* delegate.spawn(
                  ChildProcess.make(
                    process.execPath,
                    [
                      "-e",
                      "process.stderr.write('error: cannot lock ref \\'refs/remotes/origin/main\\': is at 0000\\n'); process.exit(1);",
                    ],
                    { cwd },
                  ),
                );
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driftDriver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, driftOnRefLockSpawner),
            Effect.provide(layerServerConfig),
          );
          const driftErr = yield* driftDriver
            .pullCurrentBranch(cwd, {
              expectedBranch: "main",
              expectedRemoteName: "origin",
              expectedUpstreamMergeRef: "refs/heads/main",
            })
            .pipe(Effect.flip);
          assert.include(driftErr.detail, "changed before retry");
          assert.strictEqual(yield* runRaw(cwd, ["rev-parse", "HEAD"]), baseSha);

          // Restore branch.main.merge back to refs/heads/main
          yield* runRaw(cwd, ["config", "branch.main.merge", "refs/heads/main"]);

          // (2) Whole-remote fetch merges exact FETCH_HEAD SHA even when refs/remotes/origin/main
          // (`@{upstream}`) is mutated to rogueSha right before merge
          const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerServerConfig));
          const pulled = yield* driver.pullCurrentBranch(cwd, {
            expectedBranch: "main",
            expectedRemoteName: "origin",
            expectedUpstreamMergeRef: "refs/heads/main",
            onBeforeLocalCheckout: runRaw(cwd, [
              "update-ref",
              "refs/remotes/origin/main",
              rogueSha,
            ]).pipe(Effect.asVoid),
          });
          assert.strictEqual(pulled.status, "pulled");
          assert.strictEqual(yield* runRaw(cwd, ["rev-parse", "HEAD"]), expectedSha);
          assert.notStrictEqual(yield* runRaw(cwd, ["rev-parse", "HEAD"]), rogueSha);

          // (3) Config drift during fetch rejects before merge
          yield* runRaw(cwd, ["reset", "--hard", baseSha]);
          let mutatedAfterFetch = false;
          const postFetchConfigDriftSpawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("fetch") &&
                !mutatedAfterFetch
              ) {
                mutatedAfterFetch = true;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: handle.exitCode.pipe(
                    Effect.tap(() =>
                      runRaw(cwd, ["config", "branch.main.merge", "refs/heads/rogue"]),
                    ),
                  ),
                });
              }
              return handle;
            }),
          );
          const postFetchDriftDriver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              postFetchConfigDriftSpawner,
            ),
            Effect.provide(layerServerConfig),
          );
          const postDriftErr = yield* postFetchDriftDriver.pullCurrentBranch(cwd).pipe(Effect.flip);
          assert.include(postDriftErr.detail, "changed during fetch");
          assert.strictEqual(yield* runRaw(cwd, ["rev-parse", "HEAD"]), baseSha);
        }),
      ),
  );

  it.effect(
    "pushCurrentBranch with overrideRemoteUrl pins source SHA before push and respects negative and custom fetch refspecs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-push-refspec-" });
          const bareDir = path.join(tmp, "bare.git");
          const cwd = path.join(tmp, "local");

          const runRaw = (dir: string, args: ReadonlyArray<string>) =>
            Effect.scoped(
              delegate.spawn(ChildProcess.make("git", [...args], { cwd: dir })).pipe(
                Effect.flatMap((h) =>
                  Effect.all([Stream.decodeText(h.stdout).pipe(Stream.mkString), h.exitCode], {
                    concurrency: "unbounded",
                  }),
                ),
                Effect.map(([out]) => out.trim()),
              ),
            ).pipe(Effect.orDie);

          yield* runRaw(tmp, ["init", "--bare", "--initial-branch=main", bareDir]);
          yield* runRaw(tmp, ["clone", bareDir, cwd]);
          yield* runRaw(cwd, ["config", "user.name", "Tester"]);
          yield* runRaw(cwd, ["config", "user.email", "tester@example.invalid"]);
          yield* fs.writeFileString(path.join(cwd, "f.txt"), "v1\n");
          yield* runRaw(cwd, ["add", "f.txt"]);
          yield* runRaw(cwd, ["commit", "-m", "v1"]);
          yield* runRaw(cwd, ["push", "-u", "origin", "main"]);

          // (1) Negative exclusion refspec `^refs/heads/main` must prevent updating refs/remotes/origin/main
          yield* runRaw(cwd, ["config", "--add", "remote.origin.fetch", "^refs/heads/main"]);
          yield* runRaw(cwd, ["update-ref", "-d", "refs/remotes/origin/main"]);
          yield* fs.writeFileString(path.join(cwd, "f.txt"), "v2\n");
          yield* runRaw(cwd, ["commit", "-am", "v2"]);
          const sha2 = yield* runRaw(cwd, ["rev-parse", "HEAD"]);

          const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerServerConfig));
          const negRes = yield* driver.pushCurrentBranch(cwd, null, {
            overrideRemoteUrl: bareDir,
          });
          assert.strictEqual(negRes.status, "pushed");
          assert.strictEqual(
            yield* runRaw(bareDir, ["--git-dir", bareDir, "rev-parse", "refs/heads/main"]),
            sha2,
          );
          assert.strictEqual(
            yield* runRaw(cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]),
            "",
          );

          // (2) Custom fetch mapping `+refs/heads/main:refs/remotes/custom/trunk` updates only mapped ref
          yield* runRaw(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
          yield* runRaw(cwd, [
            "config",
            "remote.origin.fetch",
            "+refs/heads/main:refs/remotes/custom/trunk",
          ]);
          yield* fs.writeFileString(path.join(cwd, "f.txt"), "v3\n");
          yield* runRaw(cwd, ["commit", "-am", "v3"]);
          const sha3 = yield* runRaw(cwd, ["rev-parse", "HEAD"]);
          yield* driver.pushCurrentBranch(cwd, null, { overrideRemoteUrl: bareDir });
          assert.strictEqual(
            yield* runRaw(cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/custom/trunk"]),
            sha3,
          );
          assert.strictEqual(
            yield* runRaw(cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]),
            "",
          );

          // (3) Source branch advances during push -> remote & tracking ref both reflect pinned pre-push SHA
          yield* runRaw(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
          yield* runRaw(cwd, [
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
          ]);
          yield* fs.writeFileString(path.join(cwd, "f.txt"), "v4\n");
          yield* runRaw(cwd, ["commit", "-am", "v4"]);
          const sha4 = yield* runRaw(cwd, ["rev-parse", "HEAD"]);

          let advancedDuringPush = false;
          let sha5 = "";
          const advanceDuringPushSpawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("push") &&
                !advancedDuringPush
              ) {
                advancedDuringPush = true;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: handle.exitCode.pipe(
                    Effect.tap(() =>
                      Effect.gen(function* () {
                        yield* fs.writeFileString(path.join(cwd, "f.txt"), "v5-unpushed\n");
                        yield* runRaw(cwd, ["commit", "-am", "v5 unpushed"]);
                        sha5 = yield* runRaw(cwd, ["rev-parse", "HEAD"]);
                      }),
                    ),
                  ),
                });
              }
              return handle;
            }),
          );
          const raceDriver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              advanceDuringPushSpawner,
            ),
            Effect.provide(layerServerConfig),
          );
          yield* raceDriver.pushCurrentBranch(cwd, null, { overrideRemoteUrl: bareDir });
          assert.isTrue(advancedDuringPush);
          assert.notStrictEqual(sha5, sha4);
          assert.strictEqual(
            yield* runRaw(bareDir, ["--git-dir", bareDir, "rev-parse", "refs/heads/main"]),
            sha4,
          );
          assert.strictEqual(yield* runRaw(cwd, ["rev-parse", "refs/remotes/origin/main"]), sha4);
          assert.strictEqual(yield* runRaw(cwd, ["rev-parse", "refs/heads/main"]), sha5);

          // (4) Short destination refspec (`remotes/origin/*`) normalizes to `refs/remotes/origin/*`,
          // and multiple matching positive fetch refspecs update only the first match.
          yield* runRaw(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
          yield* runRaw(cwd, [
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/*:remotes/origin/*",
          ]);
          yield* runRaw(cwd, [
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/main:refs/remotes/custom/second-match",
          ]);
          yield* runRaw(cwd, ["update-ref", "-d", "refs/remotes/origin/main"]);
          yield* fs.writeFileString(path.join(cwd, "f.txt"), "v6\n");
          yield* runRaw(cwd, ["commit", "-am", "v6"]);
          const sha6 = yield* runRaw(cwd, ["rev-parse", "HEAD"]);
          yield* driver.pushCurrentBranch(cwd, null, { overrideRemoteUrl: bareDir });
          assert.strictEqual(
            yield* runRaw(cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]),
            sha6,
          );
          const secondMatchRef = yield* runRaw(cwd, [
            "rev-parse",
            "--verify",
            "--quiet",
            "refs/remotes/custom/second-match",
          ]);
          assert.notStrictEqual(secondMatchRef, sha6);
        }),
      ),
  );

  it.effect(
    "pullCurrentBranch updates initialized submodules without initializing uninitialized ones when submodule.recurse=true",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pull-submodule-" });
          const subBare = path.join(tmp, "sub.git");
          const uninitSubBare = path.join(tmp, "sub-uninit.git");
          const parentBare = path.join(tmp, "parent.git");
          const subWork = path.join(tmp, "sub-work");
          const uninitSubWork = path.join(tmp, "sub-uninit-work");
          const parentWork = path.join(tmp, "parent-work");
          const client = path.join(tmp, "client");

          const runRaw = (dir: string, args: ReadonlyArray<string>) =>
            Effect.scoped(
              Effect.gen(function* () {
                const handle = yield* spawner.spawn(
                  ChildProcess.make("git", ["-c", "protocol.file.allow=always", ...args], {
                    cwd: dir,
                  }),
                );
                const stdout = yield* Stream.decodeText(handle.stdout).pipe(Stream.mkString);
                const exitCode = yield* handle.exitCode;
                assert.strictEqual(exitCode, 0, `git ${args.join(" ")} failed`);
                return stdout.trim();
              }),
            );

          yield* runRaw(tmp, ["init", "--bare", "-b", "main", subBare]);
          yield* runRaw(tmp, ["init", "--bare", "-b", "main", uninitSubBare]);
          yield* runRaw(tmp, ["init", "--bare", "-b", "main", parentBare]);

          yield* runRaw(tmp, ["clone", subBare, subWork]);
          yield* runRaw(subWork, ["config", "user.name", "Tester"]);
          yield* runRaw(subWork, ["config", "user.email", "tester@example.invalid"]);
          yield* fs.writeFileString(path.join(subWork, "sub.txt"), "v1\n");
          yield* runRaw(subWork, ["add", "sub.txt"]);
          yield* runRaw(subWork, ["commit", "-m", "sub v1"]);
          yield* runRaw(subWork, ["push", "origin", "HEAD:main"]);

          yield* runRaw(tmp, ["clone", uninitSubBare, uninitSubWork]);
          yield* runRaw(uninitSubWork, ["config", "user.name", "Tester"]);
          yield* runRaw(uninitSubWork, ["config", "user.email", "tester@example.invalid"]);
          yield* fs.writeFileString(path.join(uninitSubWork, "uninit.txt"), "u1\n");
          yield* runRaw(uninitSubWork, ["add", "uninit.txt"]);
          yield* runRaw(uninitSubWork, ["commit", "-m", "uninit v1"]);
          yield* runRaw(uninitSubWork, ["push", "origin", "HEAD:main"]);

          yield* runRaw(tmp, ["clone", parentBare, parentWork]);
          yield* runRaw(parentWork, ["config", "user.name", "Tester"]);
          yield* runRaw(parentWork, ["config", "user.email", "tester@example.invalid"]);
          yield* runRaw(parentWork, ["submodule", "add", subBare, "libs/sub"]);
          yield* runRaw(parentWork, ["submodule", "add", uninitSubBare, "libs/uninit"]);
          yield* runRaw(parentWork, ["commit", "-m", "add submodules"]);
          yield* runRaw(parentWork, ["push", "origin", "HEAD:main"]);

          // Clone parent and initialize only `libs/sub`, leaving `libs/uninit` uninitialized.
          yield* runRaw(tmp, ["clone", parentBare, client]);
          yield* runRaw(client, ["submodule", "update", "--init", "libs/sub"]);
          yield* runRaw(client, ["config", "submodule.recurse", "true"]);
          assert.strictEqual(
            yield* fs.readFileString(path.join(client, "libs/sub/sub.txt")),
            "v1\n",
          );
          assert.isFalse(yield* fs.exists(path.join(client, "libs/uninit/uninit.txt")));

          // Advance initialized submodule and parent on remote.
          yield* fs.writeFileString(path.join(subWork, "sub.txt"), "v2\n");
          yield* runRaw(subWork, ["commit", "-am", "sub v2"]);
          yield* runRaw(subWork, ["push", "origin", "HEAD:main"]);
          const subV2Sha = yield* runRaw(subWork, ["rev-parse", "HEAD"]);

          yield* runRaw(path.join(parentWork, "libs/sub"), ["pull", "--ff-only"]);
          yield* runRaw(parentWork, ["add", "libs/sub"]);
          yield* runRaw(parentWork, ["commit", "-m", "bump sub to v2"]);
          yield* runRaw(parentWork, ["push", "origin", "HEAD:main"]);
          const parentV2Sha = yield* runRaw(parentWork, ["rev-parse", "HEAD"]);

          const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerServerConfig));
          const pulled = yield* driver.pullCurrentBranch(client);
          assert.strictEqual(pulled.status, "pulled");
          assert.strictEqual(yield* runRaw(client, ["rev-parse", "HEAD"]), parentV2Sha);
          assert.strictEqual(
            yield* runRaw(path.join(client, "libs/sub"), ["rev-parse", "HEAD"]),
            subV2Sha,
          );
          assert.strictEqual(
            yield* fs.readFileString(path.join(client, "libs/sub/sub.txt")),
            "v2\n",
          );
          assert.isFalse(yield* fs.exists(path.join(client, "libs/uninit/uninit.txt")));
        }),
      ),
  );
});
