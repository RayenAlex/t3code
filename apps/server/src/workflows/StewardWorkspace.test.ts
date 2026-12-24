import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  forkStewardWorkspace,
  readStewardSnapshot,
  verifyStewardWorkspace,
  verifyStewardWorkspaceCore,
} from "./StewardWorkspace.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

const testLayer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const git = Effect.fn("StewardWorkspace.test.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner.run({
    command: "git",
    args,
    cwd,
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Steward Test",
      GIT_AUTHOR_EMAIL: "steward@example.com",
      GIT_COMMITTER_NAME: "Steward Test",
      GIT_COMMITTER_EMAIL: "steward@example.com",
    },
  });
  assert.strictEqual(result.code, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
});

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-steward-ws-" });
      return yield* use(dir);
    }),
  );

const initRepo = Effect.fn("StewardWorkspace.test.initRepo")(function* (repoDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(repoDir, { recursive: true });
  yield* git(repoDir, ["init", "-b", "main"]);
  yield* fs.writeFileString(path.join(repoDir, "README.md"), "v1\n");
  yield* git(repoDir, ["add", "README.md"]);
  yield* git(repoDir, ["commit", "-m", "initial"]);
  return yield* git(repoDir, ["rev-parse", "HEAD"]);
});

it.live(
  "readStewardSnapshot reports sha, cleanliness, branch, and projectRoot across main and linked worktrees",
  () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = path.join(tmp, "repo");
        const sha1 = yield* initRepo(repo);
        const realRepo = yield* fs.realPath(repo);

        const cleanSnap = yield* readStewardSnapshot(repo);
        assert.deepStrictEqual(cleanSnap, {
          sha: sha1,
          clean: true,
          projectRoot: realRepo,
          branch: "main",
        });

        // Dirty untracked file marks clean = false without changing sha.
        yield* fs.writeFileString(path.join(repo, "untracked.txt"), "dirty\n");
        const dirtySnap = yield* readStewardSnapshot(repo);
        assert.strictEqual(dirtySnap.sha, sha1);
        assert.strictEqual(dirtySnap.clean, false);

        // Linked worktree resolves projectRoot back to main checkout.
        const linkedDir = path.join(tmp, "worktrees", "repo", "wt-0");
        yield* fs.makeDirectory(path.dirname(linkedDir), { recursive: true });
        yield* git(repo, ["worktree", "add", "-b", "feat/work", linkedDir, sha1]);
        const linkedSnap = yield* readStewardSnapshot(linkedDir);
        assert.deepStrictEqual(linkedSnap, {
          sha: sha1,
          clean: true,
          projectRoot: realRepo,
          branch: "feat/work",
        });

        // Detached HEAD reports empty branch string and remains readable.
        yield* git(linkedDir, ["checkout", "--detach", sha1]);
        const detachedSnap = yield* readStewardSnapshot(linkedDir);
        assert.strictEqual(detachedSnap.branch, "");
        assert.strictEqual(detachedSnap.sha, sha1);
        assert.strictEqual(detachedSnap.clean, true);
        assert.strictEqual(detachedSnap.projectRoot, realRepo);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "forkStewardWorkspace creates an isolated clean worktree from cleanSha without copying dirty state and satisfies existing_worktree constraints",
  () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = path.join(tmp, "repo");
        const baseSha = yield* initRepo(repo);
        const realRepo = yield* fs.realPath(repo);

        // Create an initial linked worktree under a managed-style sibling folder (<worktrees>/<repo>/<leaf>).
        const worktreesRepoDir = path.join(tmp, "worktrees", "repo");
        const oldWorktree = path.join(worktreesRepoDir, "old-epoch");
        yield* fs.makeDirectory(worktreesRepoDir, { recursive: true });
        yield* git(repo, ["worktree", "add", "-b", "steward/old", oldWorktree, baseSha]);

        // Advance old worktree with a verified clean commit, then pollute it heavily.
        yield* fs.writeFileString(path.join(oldWorktree, "README.md"), "clean-v2\n");
        yield* git(oldWorktree, ["add", "README.md"]);
        yield* git(oldWorktree, ["commit", "-m", "clean checkpoint"]);
        const cleanSha = yield* git(oldWorktree, ["rev-parse", "HEAD"]);

        // Contaminate old worktree with: a newer rogue commit, staged change, unstaged edit, and untracked file.
        yield* fs.writeFileString(path.join(oldWorktree, "rogue-committed.txt"), "rogue\n");
        yield* git(oldWorktree, ["add", "rogue-committed.txt"]);
        yield* git(oldWorktree, ["commit", "-m", "rogue write"]);
        yield* fs.writeFileString(path.join(oldWorktree, "staged.txt"), "staged\n");
        yield* git(oldWorktree, ["add", "staged.txt"]);
        yield* fs.writeFileString(path.join(oldWorktree, "README.md"), "dirty-edit\n");
        yield* fs.writeFileString(path.join(oldWorktree, "untracked-secret.txt"), "leak\n");

        const forked = yield* forkStewardWorkspace({
          projectRoot: repo,
          worktreePath: oldWorktree,
          cleanSha,
          runId: "run/with:unsafe..chars",
          epoch: 2,
        });

        const realOld = yield* fs.realPath(oldWorktree);
        const realNew = yield* fs.realPath(forked.worktreePath);
        const realWorktreesRepoDir = yield* fs.realPath(worktreesRepoDir);

        // Physically separate and preserves sibling managed worktree parent directory.
        assert.notStrictEqual(realNew, realOld);
        assert.notStrictEqual(realNew, realRepo);
        assert.strictEqual(path.dirname(realNew), realWorktreesRepoDir);
        assert.match(forked.branch, /^steward\/run-with-unsafe-chars-e2-[0-9a-f]{8}$/);

        // Verified clean at exact cleanSha, with ZERO leakage from dirty/rogue old worktree.
        const newSnap = yield* readStewardSnapshot(forked.worktreePath);
        assert.deepStrictEqual(newSnap, {
          sha: cleanSha,
          clean: true,
          projectRoot: realRepo,
          branch: forked.branch,
        });
        assert.strictEqual(
          yield* fs.readFileString(path.join(forked.worktreePath, "README.md")),
          "clean-v2\n",
        );
        assert.isFalse(yield* fs.exists(path.join(forked.worktreePath, "rogue-committed.txt")));
        assert.isFalse(yield* fs.exists(path.join(forked.worktreePath, "staged.txt")));
        assert.isFalse(yield* fs.exists(path.join(forked.worktreePath, "untracked-secret.txt")));

        // Old worktree stays untouched/abandoned (no reset, no merge-back, no deletion).
        assert.isTrue(yield* fs.exists(path.join(oldWorktree, "untracked-secret.txt")));
        assert.strictEqual(
          yield* fs.readFileString(path.join(oldWorktree, "README.md")),
          "dirty-edit\n",
        );

        // No upstream/merge tracking to old branch.
        const runner = yield* ProcessRunner.ProcessRunner;
        const upstream = yield* runner.run({
          command: "git",
          args: ["config", "--get", `branch.${forked.branch}.merge`],
          cwd: forked.worktreePath,
        });
        assert.notStrictEqual(upstream.code, 0);

        // Satisfies T3 existing_worktree constraint: registered in git worktree list of projectRoot.
        const listed = yield* git(repo, ["worktree", "list", "--porcelain", "-z"]);
        const registeredPaths = listed
          .split("\0\0")
          .map((record) => record.split("\0")[0] ?? "")
          .filter((header) => header.startsWith("worktree "))
          .map((header) => header.slice("worktree ".length));
        assert.include(registeredPaths, forked.worktreePath);

        // Forking from main checkout itself also allocates an isolated sibling outside projectRoot.
        const fromMain = yield* forkStewardWorkspace({
          projectRoot: repo,
          worktreePath: repo,
          cleanSha: baseSha,
          runId: "run-main",
          epoch: 1,
        });
        const realFromMain = yield* fs.realPath(fromMain.worktreePath);
        assert.notStrictEqual(realFromMain, realRepo);
        assert.isTrue(path.relative(realRepo, realFromMain).startsWith(".."));
        assert.strictEqual((yield* readStewardSnapshot(fromMain.worktreePath)).sha, baseSha);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live("fails closed when isolation is unavailable or inputs are invalid", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      // Non-git directory fails closed on both readStewardSnapshot and forkStewardWorkspace.
      const plainDir = path.join(tmp, "plain");
      yield* fs.makeDirectory(plainDir, { recursive: true });
      const plainSnapErr = yield* Effect.flip(readStewardSnapshot(plainDir));
      assert.match(plainSnapErr.reason, /not a Git worktree/);

      const fakeSha = "a".repeat(40);
      const plainForkErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: plainDir,
          worktreePath: plainDir,
          cleanSha: fakeSha,
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(plainForkErr.reason, /not a Git repository/);

      // Unborn repo (no commits yet) fails closed on readStewardSnapshot.
      const unbornDir = path.join(tmp, "unborn");
      yield* fs.makeDirectory(unbornDir, { recursive: true });
      yield* git(unbornDir, ["init", "-b", "main"]);
      const unbornErr = yield* Effect.flip(readStewardSnapshot(unbornDir));
      assert.match(unbornErr.reason, /no committed HEAD SHA/);

      // Valid repo: reject symbolic ref, short sha, missing sha, mismatched repo, invalid epoch.
      const repoA = path.join(tmp, "repo-a");
      const shaA = yield* initRepo(repoA);
      const repoB = path.join(tmp, "repo-b");
      yield* initRepo(repoB);

      const symbolicErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: "HEAD",
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(symbolicErr.reason, /full commit SHA/);

      const shortShaErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: shaA.slice(0, 7),
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(shortShaErr.reason, /full commit SHA/);

      const missingShaErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: "0".repeat(40),
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(missingShaErr.reason, /does not exist/);

      const crossRepoErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoB,
          cleanSha: shaA,
          runId: "run-1",
          epoch: 1,
        }),
      );
      assert.match(crossRepoErr.reason, /same Git repository/);

      const badEpochErr = yield* Effect.flip(
        forkStewardWorkspace({
          projectRoot: repoA,
          worktreePath: repoA,
          cleanSha: shaA,
          runId: "run-1",
          epoch: -1,
        }),
      );
      assert.match(badEpochErr.reason, /non-negative integer/);
    }),
  ).pipe(Effect.provide(testLayer)),
);

it.live(
  "verifyStewardWorkspace enforces linked worktree isolation, branch, repo, and abandoned symlink checks",
  () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoA = path.join(tmp, "repo-a");
        const shaA = yield* initRepo(repoA);
        const realRepoA = yield* fs.realPath(repoA);
        const repoB = path.join(tmp, "repo-b");
        const shaB = yield* initRepo(repoB);

        const wtA = path.join(tmp, "worktrees", "repo-a", "wt-a");
        const wtB = path.join(tmp, "worktrees", "repo-b", "wt-b");
        yield* fs.makeDirectory(path.dirname(wtA), { recursive: true });
        yield* fs.makeDirectory(path.dirname(wtB), { recursive: true });
        yield* git(repoA, ["worktree", "add", "-b", "chief-steward/run1", wtA, shaA]);
        yield* git(repoB, ["worktree", "add", "-b", "chief-steward/run1", wtB, shaB]);

        const repoALink = path.join(tmp, "repo-a-link");
        const wtALink = path.join(tmp, "wt-a-link");
        yield* fs.symlink(repoA, repoALink);
        yield* fs.symlink(wtA, wtALink);

        const verified = yield* verifyStewardWorkspace({
          projectRoot: repoALink,
          worktreePath: wtALink,
          expectedBranch: "chief-steward/run1",
          requireClean: true,
        });
        assert.strictEqual(verified.sha, shaA);
        assert.strictEqual(verified.clean, true);
        assert.strictEqual(verified.branch, "chief-steward/run1");
        assert.strictEqual(verified.projectRoot, realRepoA);
        assert.strictEqual(yield* fs.realPath(verified.worktreePath), yield* fs.realPath(wtA));

        yield* fs.writeFileString(path.join(wtA, "wip.txt"), "wip\n");
        const dirtyRejected = yield* Effect.flip(
          verifyStewardWorkspace({
            projectRoot: repoA,
            worktreePath: wtA,
            expectedBranch: "chief-steward/run1",
            requireClean: true,
          }),
        );
        assert.match(dirtyRejected.reason, /uncommitted changes/);
        const dirtyAllowed = yield* verifyStewardWorkspace({
          projectRoot: repoA,
          worktreePath: wtA,
          expectedBranch: "chief-steward/run1",
          requireClean: false,
        });
        assert.strictEqual(dirtyAllowed.clean, false);

        const mainErr = yield* Effect.flip(
          verifyStewardWorkspace({ projectRoot: repoA, worktreePath: repoA }),
        );
        assert.match(mainErr.reason, /isolated from projectRoot/);

        const subDir = path.join(wtA, "nested");
        yield* fs.makeDirectory(subDir, { recursive: true });
        const subErr = yield* Effect.flip(
          verifyStewardWorkspace({ projectRoot: repoA, worktreePath: subDir }),
        );
        assert.match(subErr.reason, /registered linked worktree/);

        const crossRepoErr = yield* Effect.flip(
          verifyStewardWorkspace({ projectRoot: repoA, worktreePath: wtB }),
        );
        assert.match(crossRepoErr.reason, /same Git repository/);

        const branchErr = yield* Effect.flip(
          verifyStewardWorkspace({
            projectRoot: repoA,
            worktreePath: wtA,
            expectedBranch: "chief-steward/other",
          }),
        );
        assert.match(branchErr.reason, /branch/);

        const abandonedErr = yield* Effect.flip(
          verifyStewardWorkspace({
            projectRoot: repoA,
            worktreePath: wtALink,
            abandoned: [wtA],
          }),
        );
        assert.match(abandonedErr.reason, /abandoned/);

        yield* git(wtA, ["checkout", "--detach", shaA]);
        const detachedErr = yield* Effect.flip(
          verifyStewardWorkspace({ projectRoot: repoA, worktreePath: wtA }),
        );
        assert.match(detachedErr.reason, /detached HEAD/);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "verifyStewardWorkspaceCore falls back to line-framed worktree list when pre-2.36 Git exits 129 on -z",
  () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realRunner = yield* ProcessRunner.ProcessRunner;
        const repo = path.join(tmp, "repo");
        const sha = yield* initRepo(repo);
        const realRepo = yield* fs.realPath(repo);
        const wt = path.join(tmp, "worktrees", "repo", "wt-old-git");
        yield* fs.makeDirectory(path.dirname(wt), { recursive: true });
        yield* git(repo, ["worktree", "add", "-b", "chief-steward/old-git", wt, sha]);

        const listCalls: Array<ReadonlyArray<string>> = [];
        const pre236Runner = Layer.succeed(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) => {
              const worktreeIdx = input.args.indexOf("worktree");
              if (
                input.command === "git" &&
                worktreeIdx >= 0 &&
                input.args[worktreeIdx + 1] === "list"
              ) {
                listCalls.push(input.args.slice(worktreeIdx));
                if (input.args.includes("-z")) {
                  return Effect.succeed({
                    stdout: "",
                    stderr: "error: unknown switch `z'\n",
                    code: ChildProcessSpawner.ExitCode(129),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  });
                }
              }
              return realRunner.run(input);
            },
          }),
        );

        const verified = yield* verifyStewardWorkspaceCore({
          projectRoot: repo,
          worktreePath: wt,
          expectedBranch: "chief-steward/old-git",
          requireClean: true,
        }).pipe(Effect.provide(pre236Runner));

        assert.strictEqual(verified.sha, sha);
        assert.strictEqual(verified.clean, true);
        assert.strictEqual(verified.branch, "chief-steward/old-git");
        assert.strictEqual(verified.projectRoot, realRepo);
        assert.strictEqual(yield* fs.realPath(verified.worktreePath), yield* fs.realPath(wt));
        assert.deepStrictEqual(listCalls, [
          ["worktree", "list", "--porcelain", "-z"],
          ["worktree", "list", "--porcelain"],
          ["worktree", "list", "--porcelain", "-z"],
          ["worktree", "list", "--porcelain"],
        ]);

        const nonUsageCalls: Array<ReadonlyArray<string>> = [];
        const failingRunner = Layer.succeed(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) => {
              const worktreeIdx = input.args.indexOf("worktree");
              if (
                input.command === "git" &&
                worktreeIdx >= 0 &&
                input.args[worktreeIdx + 1] === "list"
              ) {
                nonUsageCalls.push(input.args.slice(worktreeIdx));
                return Effect.succeed({
                  stdout: "",
                  stderr: "fatal: not a git repository\n",
                  code: ChildProcessSpawner.ExitCode(128),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                });
              }
              return realRunner.run(input);
            },
          }),
        );

        const err = yield* Effect.flip(
          verifyStewardWorkspaceCore({
            projectRoot: repo,
            worktreePath: wt,
            expectedBranch: "chief-steward/old-git",
          }).pipe(Effect.provide(failingRunner)),
        );
        assert.match(err.reason, /Git worktree isolation is unavailable/);
        assert.deepStrictEqual(nonUsageCalls, [["worktree", "list", "--porcelain", "-z"]]);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.effect(
  "WorkflowAgentThreads.start awaits async steward worktree binding and stewardContext reports ownership and activity",
  () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-local");
      const projectId = ProjectId.make("proj-1");
      const events = yield* PubSub.unbounded<{
        readonly threadId: ThreadId;
        readonly eventType: string;
        readonly sequence: number;
      }>();
      let sequence = 0;

      interface FakeThread {
        readonly projectId: ProjectId;
        worktreePath: string | null;
        branch: string | null;
        deletedAt: DateTime.Utc | null;
        activeRunId: RunId | null;
        workflowRun?: {
          readonly environmentId: EnvironmentId;
          readonly runId: string;
          readonly workflow: string;
          readonly step: string;
        };
        runStatus: "preparing" | "running" | "completed";
      }

      const threadsById = new Map<string, FakeThread>();
      const subscribed = yield* Deferred.make<void>();

      const layer = WorkflowAgentThreads.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(envId),
            } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
            Layer.succeed(WorkflowForge, unavailable),
            Layer.succeed(ThreadIssueService.ThreadIssueService, {
              link: () => Effect.void,
            } as unknown as ThreadIssueService.ThreadIssueService["Service"]),
            Layer.succeed(PeerLinks.PeerLinks, {} as PeerLinks.PeerLinks["Service"]),
            Layer.succeed(
              PeerMcpClient.PeerMcpClient,
              {} as PeerMcpClient.PeerMcpClient["Service"],
            ),
            Layer.succeed(ProjectService.ProjectService, {
              getById: (id: ProjectId) =>
                Effect.succeed(
                  id === projectId
                    ? Option.some({
                        id: projectId,
                        workspaceRoot: "/tmp/steward-project",
                        scripts: [],
                      })
                    : Option.none(),
                ),
            } as unknown as ProjectService.ProjectService["Service"]),
            Layer.succeed(ProviderRegistry.ProviderRegistry, {
              getProviders: Effect.succeed([]),
            } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            Layer.succeed(ServerSettings.ServerSettingsService, {
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            } as unknown as ServerSettings.ServerSettingsService["Service"]),
            Layer.succeed(ThreadLaunch.ThreadLaunchService, {
              launch: (input: ThreadLaunch.ThreadLaunchInput) =>
                Effect.sync(() => {
                  const threadId = input.threadId!;
                  const runId = RunId.make(`run-${threadId}`);
                  threadsById.set(threadId, {
                    projectId: input.projectId,
                    worktreePath: null,
                    branch: null,
                    deletedAt: null,
                    activeRunId: runId,
                    ...(input.workflowRun ? { workflowRun: input.workflowRun } : {}),
                    runStatus: "preparing",
                  });
                  return {
                    threadId,
                    resumed: false,
                    projection: {
                      thread: {
                        id: threadId,
                        projectId: input.projectId,
                        worktreePath: null,
                        branch: null,
                        deletedAt: null,
                      },
                      runs: [
                        {
                          id: runId,
                          userMessageId: input.initialMessage?.messageId,
                          status: "preparing",
                        },
                      ],
                    },
                  };
                }),
            } as unknown as ThreadLaunch.ThreadLaunchService["Service"]),
            Layer.succeed(ThreadManagement.ThreadManagementService, {
              getThreadEventSequence: () => Effect.sync(() => sequence),
              getThreadRecords: (threadId: ThreadId) =>
                Effect.sync(() => {
                  const entry = threadsById.get(threadId)!;
                  return {
                    thread: {
                      id: threadId,
                      projectId: entry.projectId,
                      worktreePath: entry.worktreePath,
                      branch: entry.branch,
                      deletedAt: entry.deletedAt,
                    },
                    runs: [
                      {
                        id: RunId.make(`run-${threadId}`),
                        status: entry.runStatus,
                      },
                    ],
                  };
                }),
              getThreadShell: (threadId: ThreadId) =>
                Effect.sync(() => {
                  const entry = threadsById.get(threadId);
                  if (!entry) return null;
                  return {
                    id: threadId,
                    projectId: entry.projectId,
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6.3-astra",
                    },
                    worktreePath: entry.worktreePath,
                    branch: entry.branch,
                    deletedAt: entry.deletedAt,
                    activeRunId: entry.activeRunId,
                    workflowRun: entry.workflowRun,
                  };
                }),
              streamStoredEventsFrom: (opts: {
                readonly threadId?: ThreadId;
                readonly afterSequence?: number;
                readonly eventType?: string;
              }) =>
                Stream.unwrap(
                  Effect.gen(function* () {
                    const sub = yield* PubSub.subscribe(events);
                    yield* Deferred.succeed(subscribed, undefined);
                    return Stream.fromSubscription(sub).pipe(
                      Stream.filter(
                        (ev) =>
                          (opts.threadId === undefined || ev.threadId === opts.threadId) &&
                          (opts.eventType === undefined || ev.eventType === opts.eventType) &&
                          (opts.afterSequence === undefined || ev.sequence > opts.afterSequence),
                      ),
                    );
                  }),
                ),
            } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents;
        const startFiber = yield* Effect.forkChild(
          agents.start({
            key: "run-1/build/implement-verify/1/0",
            steward: true,
            origin: {
              runId: "run-1",
              workflow: "chief-steward",
              step: "build/implement-verify/1",
            },
            title: "Steward build",
            prompt: "implement",
            outputSchema: undefined,
            model: { instanceId: "codex", model: "gpt-6.3-astra" },
            project: projectId,
            environment: undefined,
            thread: undefined,
            launch: {
              workspace: {
                type: "worktree",
                baseRef: "HEAD",
                branch: "chief-steward/run-1",
              },
            },
          }),
        );
        yield* Deferred.await(subscribed);
        const [launchedThreadId] = threadsById.keys();
        const entry = threadsById.get(launchedThreadId!)!;
        entry.worktreePath = "/tmp/steward-worktrees/run-1";
        entry.branch = "chief-steward/run-1";
        sequence += 1;
        yield* PubSub.publish(events, {
          threadId: ThreadId.make(launchedThreadId!),
          eventType: "thread.metadata-updated",
          sequence,
        });

        const turn = yield* Fiber.join(startFiber);
        assert.strictEqual(turn.worktreePath, "/tmp/steward-worktrees/run-1");

        const activeCtx = yield* agents.stewardContext!(projectId, turn.threadId);
        assert.strictEqual(activeCtx.threadPath, "/tmp/steward-worktrees/run-1");
        assert.strictEqual(activeCtx.threadBranch, "chief-steward/run-1");
        assert.strictEqual(activeCtx.threadRunId, "run-1");
        assert.strictEqual(activeCtx.threadActive, true);

        entry.activeRunId = null;
        entry.runStatus = "completed";
        const idleCtx = yield* agents.stewardContext!(projectId, turn.threadId);
        assert.strictEqual(idleCtx.threadActive, false);

        const foreignId = ThreadId.make("foreign-thread");
        threadsById.set(foreignId, {
          projectId,
          worktreePath: "/tmp/steward-worktrees/other",
          branch: "other",
          deletedAt: null,
          activeRunId: null,
          workflowRun: {
            environmentId: envId,
            runId: "run-1",
            workflow: "other-workflow",
            step: "build",
          },
          runStatus: "completed",
        });
        const foreignCtx = yield* agents.stewardContext!(projectId, foreignId);
        assert.strictEqual(foreignCtx.threadRunId, null);

        entry.deletedAt = yield* DateTime.now;
        const deletedErr = yield* Effect.flip(agents.stewardContext!(projectId, turn.threadId));
        assert.match(deletedErr.reason, /no longer exists/);

        const slowFiber = yield* Effect.forkChild(
          agents.start({
            key: "run-1/build/implement-verify/2/0",
            steward: true,
            origin: {
              runId: "run-1",
              workflow: "chief-steward",
              step: "build/implement-verify/2",
            },
            title: "Steward slow build",
            prompt: "implement",
            outputSchema: undefined,
            model: { instanceId: "codex", model: "gpt-6.3-astra" },
            project: projectId,
            environment: undefined,
            thread: undefined,
            launch: {
              workspace: {
                type: "worktree",
                baseRef: "HEAD",
                branch: "chief-steward/run-1-slow",
              },
            },
          }),
        );
        yield* TestClock.adjust("16 seconds");
        const slowTurn = yield* Fiber.join(slowFiber);
        assert.isUndefined(slowTurn.worktreePath);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
);
